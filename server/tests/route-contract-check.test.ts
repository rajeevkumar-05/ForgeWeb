import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {backendContractIssues} from '../generation/route-contract-check.ts';
import {generateSchemaBindings} from '../generation/application-schema.ts';
import {applyEditPatch,editPrompt} from '../generation/project-edit.ts';
import {schemaWorkflowVerification} from '../generation/schema-workflow-verification.ts';
import {GeminiGenerationProvider} from '../providers/generation-provider.ts';
import {applicationSchemaFixture} from './fixtures/application-schema.ts';
import type {ApplicationSchema} from '../generation/application-schema.ts';
import type {MasterSpecification} from '../domain.ts';

// Offline: static Python AST checks, a mocked Gemini fetch, and (when
// FORGEWEB_RUN_CONTAINER_TESTS=1) the real verifier in a network-disabled container.
const execute=promisify(execFile);
const schema=applicationSchemaFixture as unknown as ApplicationSchema;
const contracts={path:'backend/app/schemas/contracts.py',content:'from pydantic import BaseModel\nfrom app.schemas.generated_contracts import Item, ItemWrite\n\nclass ItemList(BaseModel):\n    items: list[Item]\n'};
const routes=(body:string)=>({path:'backend/app/api/routes.py',content:`from fastapi import APIRouter, Depends, status\nfrom app.schemas.generated_contracts import Item, ItemWrite\nfrom app.schemas.contracts import ItemList\nfrom app.services.application_service import service, current_user\n\n${body}`});
const good=`router = APIRouter(prefix="/api")

@router.post("/items", response_model=Item, status_code=status.HTTP_201_CREATED)
def create_item(payload: ItemWrite, user=Depends(current_user)) -> Item:
    return service.create(payload)

@router.get("/items", response_model=list[Item])
def list_items(limit: int = 50, search: str | None = None):
    return service.list()

@router.delete("/items/{id}", status_code=204)
def delete_item(id: int) -> None:
    service.delete(id)
`;
const main=(include:string)=>({path:'backend/app/main.py',content:`from fastapi import FastAPI\nfrom app.api.routes import router\n\napp = FastAPI()\n${include}\n`});
const check=(target:{path:string;content:string},...before:Array<{path:string;content:string}>)=>backendContractIssues(target.path,[contracts,...before,target],schema);

test('correct routes and router wiring pass, with the /api prefix on the router or on include_router',async()=>{
  assert.deepEqual(await check(routes(good)),[]);
  assert.deepEqual(await check(main('app.include_router(router)'),routes(good)),[]);
  const relative=routes(good.replace('APIRouter(prefix="/api")','APIRouter()'));
  assert.deepEqual(await check(relative),[],'routes.py alone cannot know the include prefix');
  assert.deepEqual(await check(main('app.include_router(router, prefix="/api")'),relative),[]);
  assert.deepEqual(await check(contracts),[]);
  assert.deepEqual(await check({path:contracts.path,content:'from app.schemas import generated_contracts\nItem = generated_contracts.Item\n'}),[],'re-exporting the canonical class is allowed');
});

test('each way a backend file breaks the canonical routes is reported with the fix',async()=>{
  const cases:Array<[string,string,RegExp]>=[
    ['renamed path parameter',good.replace('/items/{id}','/items/{item_id}').replace('(id: int)','(item_id: int)'),/canonical route DELETE \/api\/items\/\{id\} is not declared \(found DELETE \/api\/items\/\{item_id\}\)/],
    ['default 200 instead of 201',good.replace(', status_code=status.HTTP_201_CREATED',''),/POST \/api\/items must declare status_code=201, not 200/],
    ['non-canonical response wrapper',good.replace('response_model=list[Item]','response_model=ItemList'),/GET \/api\/items declares response model ItemList; the canonical response is list\[Item\]/],
    ['no response model at all',good.replace(', response_model=list[Item]',''),/GET \/api\/items must declare response_model=list\[Item\]/],
    ['untyped request body',good.replace('payload: ItemWrite','payload: dict'),/POST \/api\/items takes the request body as dict; annotate it ItemWrite/],
  ];
  for(const [label,body,expected] of cases){
    const issues=await check(routes(body));
    assert.equal(issues.length,1,`${label}: ${issues.join(' | ')}`);
    assert.match(issues[0],expected,label);
  }
  const relative=routes(good.replace('APIRouter(prefix="/api")','APIRouter()'));
  assert.match((await check(main('app.include_router(router)'),relative)).join(),/include_router prefix '' does not serve the canonical paths; include the router with prefix '\/api'/);
  assert.match((await check(main('app.add_middleware(object)'),routes(good))).join(),/include the router from app\.api\.routes/);
});

test('canonical model names cannot be rebound or aliased in any backend module',async()=>{
  for(const [content,expected] of [
    ['from app.models.domain import ItemRecord\nItem = ItemRecord\n',/rebinds canonical model name Item/],
    ['from app.models.domain import ItemRecord as Item\n',/imports app\.models\.domain\.ItemRecord as canonical model name Item|imports ItemRecord as canonical model name Item/],
  ] as const){
    const issues=await check({path:'backend/app/services/application_service.py',content});
    assert.equal(issues.length,1,issues.join(' | '));assert.match(issues[0],expected);
  }
});

test('repairs and follow-up edits cannot rewrite the generated bindings of a schema-first project',()=>{
  const bindings=generateSchemaBindings(schema).map(binding=>({...binding,digest:'x',requirementIds:['REQ-1']}));
  const files=[{path:'shared/application-schema.json',content:JSON.stringify(schema),digest:'x',requirementIds:['REQ-1']},...bindings,{path:'backend/app/api/routes.py',content:'VALUE = 1\n',digest:'x',requirementIds:['REQ-1']}];
  for(const binding of bindings)assert.throws(()=>applyEditPatch(files,{status:'edited',message:'align',edits:[{path:binding.path,before:binding.content,after:`${binding.content}\n# aligned to routes\n`}]},['REQ-1']),(error:Error&{code:string})=>{assert.equal(error.code,'EDIT_INVALID_PATCH');assert.match(error.message,/generated from shared\/application-schema\.json/);return true;});
  assert.equal(applyEditPatch(files,{status:'edited',message:'fix',edits:[{path:'backend/app/api/routes.py',before:'VALUE = 1',after:'VALUE = 2'}]},['REQ-1']).modifiedFiles[0],'backend/app/api/routes.py','the files that import the bindings stay editable');
  assert.match(editPrompt({productName:'P',requirements:[],architecture:{backend:{routes:[]}}} as unknown as MasterSpecification,{prompt:'fix',files,context:{paths:[],snippets:[]}}),/Never edit frontend\/src\/lib\/contracts\.ts or backend\/app\/schemas\/generated_contracts\.py/);
});

test('routes that cannot be resolved statically are not judged, so no paid retry is wasted on a guess',async()=>{
  assert.deepEqual(await check(routes(`router = APIRouter()\nfor path in ("/api/items",):\n    router.add_api_route(path, service.list, methods=["GET"])\n`)),[]);
  assert.deepEqual(await check(routes(good.replace('APIRouter(prefix="/api")','APIRouter(prefix=settings.prefix)'))),[]);
  assert.deepEqual(await check(routes(good.replace('response_model=list[Item]','response_model=list[Annotated[Item, "x"]] if True else None'))),[]);
  assert.deepEqual(await backendContractIssues('backend/app/api/routes.py',[routes('router = APIRouter()\n')],undefined),[],'legacy builds without a canonical schema are not checked');
});

test('every static rule matches a failure of the real canonical verifier, and the accepted backend passes it',{skip:process.env.FORGEWEB_RUN_CONTAINER_TESTS!=='1'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'route-contract-'));
  try{
    await mkdir(join(root,'shared'),{recursive:true});await writeFile(join(root,'shared/application-schema.json'),JSON.stringify(schema));
    for(const binding of generateSchemaBindings(schema)){await mkdir(dirname(join(root,binding.path)),{recursive:true});await writeFile(join(root,binding.path),binding.content);}
    await mkdir(join(root,'backend/app/api'),{recursive:true});await writeFile(join(root,'backend/app/schemas/contracts.py'),contracts.content);
    const runnable=`import os, sqlite3\nfrom fastapi import APIRouter, Response, status\nfrom app.schemas.generated_contracts import Item, ItemWrite\nfrom app.schemas.contracts import ItemList\n\nrouter = APIRouter(prefix="/api")\n\ndef db():\n    c = sqlite3.connect(os.environ["APP_DATABASE_PATH"]); c.row_factory = sqlite3.Row\n    c.execute("CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)"); return c\n\n@router.post("/items", response_model=Item, status_code=status.HTTP_201_CREATED)\ndef create_item(payload: ItemWrite) -> Item:\n    c = db()\n    with c: key = c.execute("INSERT INTO items(name) VALUES(?)", (payload.name,)).lastrowid\n    c.close(); return {"id": key, "name": payload.name}\n\n@router.get("/items", response_model=list[Item])\ndef list_items(limit: int = 50):\n    c = db(); rows = [dict(row) for row in c.execute("SELECT id, name FROM items")]; c.close(); return rows\n\n@router.delete("/items/{id}", status_code=204)\ndef delete_item(id: int):\n    c = db()\n    with c: c.execute("DELETE FROM items WHERE id=?", (id,))\n    c.close(); return Response(status_code=204)\n`;
    const verify=async(routeSource:string,include='app.include_router(router)')=>{
      await writeFile(join(root,'backend/app/api/routes.py'),routeSource);await writeFile(join(root,'backend/app/main.py'),main(include).content);
      const args=['run','--rm','--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','512m','--pids-limit','128','--tmpfs','/tmp:rw,noexec,nosuid,size=128m','--mount',`type=bind,src=${root},dst=/app,readonly`,'--mount','type=volume,src=forgeweb-runtime-python-deps-v1,dst=/deps,readonly','-e','PYTHONPATH=/deps:/app/backend','-e','PYTHONDONTWRITEBYTECODE=1','-w','/app/backend','python:3.12-slim','timeout','45','python','-c',schemaWorkflowVerification];
      try{const result=await execute('docker',args,{timeout:60000,windowsHide:true});return result.stdout.includes('"status": "passed"')?'passed':result.stdout;}catch(error){return String((error as {stderr?:string}).stderr);}
    };
    const staticIssues=async(routeSource:string,include='app.include_router(router)')=>[...await check(routes(routeSource)),...await check(main(include),routes(routeSource))];
    assert.deepEqual(await staticIssues(runnable),[]);assert.equal(await verify(runnable),'passed');
    const relative=runnable.replace('APIRouter(prefix="/api")','APIRouter()');
    assert.deepEqual(await staticIssues(relative,'app.include_router(router, prefix="/api")'),[]);assert.equal(await verify(relative,'app.include_router(router, prefix="/api")'),'passed');
    for(const [label,source,include,verifier] of [
      ['renamed path parameter',runnable.replace('/items/{id}','/items/{item_id}').replace('(id: int)','(item_id: int)').replace('(id,)','(item_id,)'),undefined,/Canonical route\/method missing: DELETE \/api\/items\/\{id\}/],
      ['default 200 instead of 201',runnable.replace(', status_code=status.HTTP_201_CREATED',''),undefined,/Canonical success status missing/],
      ['non-canonical response wrapper',runnable.replace('response_model=list[Item]','response_model=ItemList'),undefined,/Response model disagrees with canonical binding: \/api\/items/],
      ['no response model',runnable.replace(', response_model=list[Item]',''),undefined,/Response model disagrees with canonical binding: \/api\/items/],
      ['untyped request body',runnable.replace('payload: ItemWrite','payload: dict').replace('payload.name','payload["name"]').replace('payload.name','payload["name"]'),undefined,/Request model disagrees with canonical binding: \/api\/items/],
      ['router included without the /api prefix',relative,'app.include_router(router)',/Canonical route\/method missing/],
    ] as const){
      assert.equal((await staticIssues(source,include)).length>0,true,`${label}: the static check must reject it`);
      assert.match(await verify(source,include),verifier,`${label}: the final verifier fails it the same way`);
    }
  }finally{await rm(root,{recursive:true,force:true});}
});

test('Gemini retries only routes.py with the exact contract violation, then accepts the corrected file',async(t)=>{
  const order=['backend/app/models/domain.py','backend/app/schemas/contracts.py','backend/app/services/application_service.py','backend/app/api/routes.py','backend/app/main.py'];
  const spec={productName:'Probe',prompt:'probe',requirements:[{id:'REQ-1',title:'t',description:'d',acceptanceCriteria:[],priority:'P0'}],architecture:{backend:{modules:[],routes:[]},data:{rules:[]},frontend:{pages:[]}},implementationContext:{frontendTypes:{},applicationSchema:schema}} as unknown as MasterSpecification;
  const prompts:string[]=[];let routeCalls=0;
  t.mock.method(globalThis,'fetch',async(_url:string,init:RequestInit)=>{
    const request=JSON.parse(init.body as string);
    const path=request.generationConfig.responseJsonSchema.properties.files.items.properties.path.enum[0];
    prompts.push(request.contents[0].parts[0].text);
    const content=path.endsWith('routes.py')?routes(routeCalls++===0?good.replace(', status_code=status.HTTP_201_CREATED',''):good).content:path.endsWith('main.py')?main('app.include_router(router)').content:path.endsWith('contracts.py')?contracts.content:path.endsWith('application_service.py')?'service = None\n\ndef current_user():\n    return None\n':'VALUE = 1\n';
    return new Response(JSON.stringify({usageMetadata:{promptTokenCount:10,candidatesTokenCount:10},candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({files:[{path,content,requirementIds:['REQ-1']}]})}]}}]}));
  });
  const result=await new GeminiGenerationProvider('key').generateBackendManifest(spec);
  assert.deepEqual(result.files.map(file=>file.path),order);
  assert.equal(routeCalls,2,'only routes.py was requested again');
  assert.equal(prompts.length,6);
  assert.match(prompts[4],/breaks the canonical API contract.*POST \/api\/items must declare status_code=201, not 200/);
  assert.match(result.files[3].content,/HTTP_201_CREATED/);
});

test('a literal route declared after a parameter route that swallows it is reported',async()=>{
  const read=(path:string,name:string)=>`@router.get("${path}")\ndef ${name}(id: str = ""):\n    return {}\n\n`;
  const schemaRoutes={models:{},routes:[{method:'GET',path:'/api/tasks/{id}',successStatus:200},{method:'GET',path:'/api/tasks/metrics',successStatus:200}]} as unknown as ApplicationSchema;
  const run=(body:string)=>backendContractIssues('backend/app/api/routes.py',[{path:'backend/app/api/routes.py',content:`from fastapi import APIRouter\nrouter = APIRouter(prefix="/api")\n\n${body}`}],schemaRoutes);
  assert.deepEqual(await run(read('/tasks/{id}','one')+read('/tasks/metrics','metrics')),['routes.py: GET /api/tasks/metrics is declared after GET /api/tasks/{id}, which already matches it; declare /api/tasks/metrics first']);
  assert.deepEqual(await run(read('/tasks/metrics','metrics')+read('/tasks/{id}','one')),[]);
  assert.deepEqual(await run(read('/tasks/{id:int}','one')+read('/tasks/metrics','metrics')),[],'a typed convertor does not match the literal');
});

test('the Docker verifier reads a literal route as itself, not as a parameter value',{skip:process.env.FORGEWEB_RUN_CONTAINER_TESTS!=='1'},async()=>{
  const start=schemaWorkflowVerification.indexOf('def matching_route('),end=schemaWorkflowVerification.indexOf('def equal_json(');assert.ok(start>0&&end>start);
  const code=`import re\nfrom urllib.parse import urlsplit\nroutes=[{'method':'GET','path':'/api/tasks/{id}'},{'method':'GET','path':'/api/tasks/metrics'}]\n${schemaWorkflowVerification.slice(start,end)}\nprint(matching_route('GET','/api/tasks/metrics')['path'],matching_route('GET','/api/tasks/7')['path'])`;
  const {stdout}=await execute('docker',['run','--rm','--network','none','python:3.12-slim','python','-c',code],{timeout:60000});
  assert.equal(stdout.trim(),'/api/tasks/metrics /api/tasks/{id}');
});
