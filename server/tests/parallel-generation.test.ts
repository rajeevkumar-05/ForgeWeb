import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {MasterSpecification} from '../domain.ts';
import {StopSignal,runFileGraph} from '../generation/file-graph.ts';
import {frontendFilePaths,frontendPagePaths,generateFrontendPages} from '../generation/page-generation.ts';
import {stylesheetClassNames} from '../generation/style-coverage.ts';
import {PREVIEW_STYLE_SLOT,STYLE_CLASS_NAMES,completeStylesheet,inlinePreviewStyles,missingStyleClasses} from '../generation/style-vocabulary.ts';
import {viewContractIssues} from '../generation/view-contract.ts';
import {GenerationEvidence} from '../providers/generation-evidence.ts';
import {GeminiGenerationProvider} from '../providers/generation-provider.ts';
import {geminiModelConfiguration} from '../providers/model-registry.ts';
import {currentUsage,emptyUsage,recordModelCall,reserveModelCall,withUsage} from '../providers/usage.ts';
import {JsonStore} from '../store.ts';
import {BuildWorkflow} from '../workflow.ts';
import {frontendFileFixture} from './fixtures/frontend-files.ts';

const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));

test('files start as soon as their dependencies are ready, within the limit, and running files are awaited after a failure',async()=>{
  const log:string[]=[];let active=0,peak=0;
  const task=(path:string,after:string[],ms=5,fail=false)=>({path,after,run:async()=>{log.push(path);peak=Math.max(peak,++active);await pause(ms);active--;if(fail)throw new Error(`${path} failed`);log.push(`${path} done`);}});
  await runFileGraph([task('a',[]),task('b',['a']),task('c',[]),task('d',['b','c'])],2);
  assert.equal(peak,2);assert.deepEqual(log.slice(0,2),['a','c'],'c does not wait for a');assert.ok(log.indexOf('d')>log.indexOf('b done')&&log.indexOf('d')>log.indexOf('c done'));
  log.length=0;peak=0;await runFileGraph([task('a',[]),task('b',[]),task('c',['a'])],1);
  assert.deepEqual(log,['a','a done','b','b done','c','c done'],'a limit of one keeps the list order');
  log.length=0;const stop=new StopSignal();
  await assert.rejects(runFileGraph([task('bad',[],5,true),task('slow',[],40),task('later',['slow'])],4,stop),/bad failed/);
  assert.deepEqual(log,['bad','slow','slow done'],'the paid answer is kept and nothing new starts');assert.match(String(stop.error),/bad failed/);
  await assert.rejects(stop.wait(new Promise(()=>undefined)),/bad failed/,'a file that waits for one that never starts is released');
  await assert.rejects(runFileGraph([task('x',['missing'])],2),/no start for x/);
});

test('a stylesheet always ends up with every agreed class, and the preview shows that stylesheet',()=>{
  const css=':root{--color-bg:#111}\n.app-shell{color:red}',complete=completeStylesheet(css);
  assert.ok(complete.startsWith(css),'the generated design is untouched');
  assert.deepEqual(missingStyleClasses(complete),[]);assert.equal(completeStylesheet(complete),complete);
  assert.doesNotMatch(complete.slice(css.length),/\.app-shell\{|--color-bg:/,'only missing names are added');
  assert.deepEqual([...new Set(stylesheetClassNames(complete))].sort(),[...STYLE_CLASS_NAMES].sort());
  const html=`<!doctype html><html><head>${PREVIEW_STYLE_SLOT}</head><body></body></html>`,priced='.price::before{content:"$&"}';
  assert.match(inlinePreviewStyles(html,priced),/<style id="app-styles">\n\.price::before\{content:"\$&"\}\n<\/style><\/head>/);
  assert.match(inlinePreviewStyles(html.replace(PREVIEW_STYLE_SLOT,''),priced),/\$&"\}\n<\/style>\n<\/head>/,'a missing slot is added');
});

test('the page contract contains types only and names every page',()=>{
  const good="import type {ReactNode} from 'react';\nimport type {Item} from './contracts';\nexport type View='home'|'menu';\nexport interface ShellProps {children: ReactNode}\nexport interface Page1Props {item: Item}\nexport interface Page2Props {onClose: () => void}";
  assert.deepEqual(viewContractIssues(good,['Home','Menu']),[]);
  assert.match(viewContractIssues(good,['Home','Menu','About']).join(),/does not export Page3Props/);
  assert.match(viewContractIssues(good+'\nexport const start=1;',['Home','Menu']).join(),/other than types/);
  assert.match(viewContractIssues(good.replace('./contracts','./api'),['Home','Menu']).join(),/imports \.\/api/);
});

async function specification():Promise<MasterSpecification>{
  const dir=await mkdtemp(join(tmpdir(),'parallel-spec-')),store=new JsonStore(dir);
  try{
    await store.initialize();const workflow=new BuildWorkflow(store,0,undefined,undefined,true),build=await workflow.create('Build a cafe website with menu and reservations.');
    for(let index=0;index<1000;index++){const view=workflow.get(build.id);if(view.status==='awaiting_confirmation'){const spec=structuredClone(view.specification!);spec.architecture.backend.routes=undefined;spec.architecture.frontend.pages=['Home','Menu','Reservations'];spec.productName='Cafe Fixture';return spec;}await pause(5);}
    throw new Error('Fixture timeout');
  }finally{store.close();await rm(dir,{recursive:true,force:true});}
}
const BACKEND:Record<string,string>={
  'backend/app/models/domain.py':'from app.schemas.generated_contracts import Item\n',
  'backend/app/schemas/contracts.py':'from app.schemas.generated_contracts import Item, ItemWrite\n',
  'backend/app/services/application_service.py':"from app.repositories.application_repository import repository\ndef create(body):\n    with repository.transaction(write=True) as tx:\n        record = {'id': tx.next_id('items'), **body.model_dump()}\n        tx.save('items', record)\n        return record\ndef items():\n    return repository.list('items')\ndef remove(item_id):\n    repository.delete(item_id, 'items')\n",
  'backend/app/api/routes.py':"from fastapi import APIRouter\nfrom app.schemas.generated_contracts import Item, ItemWrite\nfrom app.services import application_service as service\nrouter = APIRouter()\n@router.post('/api/items', response_model=Item, status_code=201)\ndef create(body: ItemWrite):\n    return service.create(body)\n@router.get('/api/items', response_model=list[Item])\ndef items():\n    return service.items()\n@router.delete('/api/items/{id}', status_code=204)\ndef remove(id: int):\n    service.remove(id)\n",
  'backend/app/main.py':"from fastapi import FastAPI\nfrom app.api.routes import router\napp = FastAPI()\napp.include_router(router)\n@app.get('/health')\ndef health():\n    return {'status': 'ok'}\n",
};
/** Answers like Gemini, after a short delay, and records how many requests overlapped. */
function gemini(spec:MasterSpecification,change:(path:string,content:string)=>string|Promise<string>=(_path,content)=>content){
  const state={requests:[] as string[],prompts:{} as Record<string,string>,active:0,peak:0};
  const fetcher=async(_url:string,init:RequestInit)=>{
    const body=JSON.parse(init.body as string),path=body.generationConfig.responseJsonSchema.properties.files.items.properties.path.enum[0] as string;
    state.requests.push(path);state.prompts[path]=body.contents[0].parts[0].text;state.peak=Math.max(state.peak,++state.active);
    try{await pause(30);const content=await change(path,BACKEND[path]??frontendFileFixture(path,frontendPagePaths(spec),spec.productName));
      return new Response(JSON.stringify({usageMetadata:{promptTokenCount:100,candidatesTokenCount:50},candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({files:[{path,content,requirementIds:[spec.requirements[0].id]}]})}]}}]}));
    }finally{state.active--;}
  };
  return {state,fetcher};
}

test('frontend and backend are written side by side into one valid application',async(t)=>{
  const dir=await mkdtemp(join(tmpdir(),'parallel-build-'));
  try{
    const spec=await specification(),progress:string[]=[],saved=new Set<string>();
    // After the schema, eight files depend on nothing else. Each answer waits until all eight were asked for.
    const {state,fetcher}=gemini(spec,async(path,content)=>{for(let wait=0;path!=='shared/application-schema.json'&&state.peak<8&&wait<2000;wait++)await pause(10);return content;});
    t.mock.method(globalThis,'fetch',fetcher);
    const provider=new GeminiGenerationProvider('key','gemini-3.8-flash',new GenerationEvidence(dir),{staged:true,parallel:12});
    const files=await provider.generate(spec,async text=>{progress.push(text);},async accepted=>{for(const file of accepted)saved.add(file.path);});
    const generated=[...frontendFilePaths(spec),...Object.keys(BACKEND)];
    assert.deepEqual([...state.requests].sort(),['shared/application-schema.json',...generated].sort(),'one request per file');
    assert.equal(state.requests[0],'shared/application-schema.json');
    assert.ok(state.peak>=8,`only ${state.peak} requests overlapped`);
    for(const path of generated){assert.ok(files.some(file=>file.path===path),path);assert.ok(saved.has(path),`${path} was saved`);}
    assert.match(progress.join('\n'),/\d+ of 17 files ready\. Writing \d+ at the same time: /);assert.match(progress.at(-1)!,/^17 of 17 files ready\.$/);
    assert.match(files.find(file=>file.path==='frontend/preview.html')!.content,/\.app-header\{margin:0\}/);
    assert.match(state.prompts['backend/app/main.py'],/ROUTER CONVENTION/);for(const path of ['backend/app/services/application_service.py','backend/app/api/routes.py'])assert.match(state.prompts[path],/API SCENARIOS: [\s\S]*"expectedStatus"/);for(const path of ['backend/app/main.py','backend/app/models/domain.py'])assert.doesNotMatch(state.prompts[path],/API SCENARIOS/);assert.match(state.prompts['backend/app/main.py'],/STARTUP: [\s\S]*do not import app\.services/);
    // Same files from the saved copies: nothing is requested, whatever order they finished in.
    state.requests.length=0;await new GeminiGenerationProvider('key','gemini-3.8-flash',new GenerationEvidence(dir),{staged:true,parallel:12}).generate(spec);
    assert.deepEqual(state.requests,[]);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('a failed file stops new requests on both sides, keeps what was running, and a resumed build asks only for the rest',async(t)=>{
  const dir=await mkdtemp(join(tmpdir(),'parallel-resume-'));
  try{
    const spec=await specification(),shell='frontend/src/components/Shell.tsx';let broken=true;
    const {state,fetcher}=gemini(spec,(path,content)=>broken&&path===shell?content.replace('className="app-header"','className="unknown-class"'):content);
    t.mock.method(globalThis,'fetch',fetcher);
    const provider=()=>new GeminiGenerationProvider('key','gemini-3.8-flash',new GenerationEvidence(dir),{staged:true,parallel:12});
    await assert.rejects(provider().generate(spec),{code:'MODEL_FRONTEND_FILE_INVALID'});
    assert.equal(state.requests.filter(path=>path===shell).length,3);
    const paid=new Set(state.requests);broken=false;state.requests.length=0;
    await provider().generate(spec);
    assert.ok(state.requests.includes(shell));
    assert.deepEqual(state.requests.filter(path=>path!==shell&&paid.has(path)),[],'no accepted file is bought twice');
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('views that ignore the agreements are corrected on their own',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'parallel-agreements-'));
  try{
    const spec=await specification(),pages=frontendPagePaths(spec),prompts:Record<string,string[]>={};
    const wrong:Record<string,[(content:string)=>string,RegExp]>={
      [pages[0]]:[content=>content.replaceAll('Page1Props','HomeProps'),/must take Page1Props/],
      [pages[1]]:[content=>content.replace('export default ','export ').replace('<main','<main data-x={String(contractRoute1({},undefined,{q:"a"}))}').replace(/^/,"import {contractRoute1} from '../lib/contracts';\n"),/default export.*sends q to GET \/api\/items, which api\.ts does not/],
      'frontend/src/App.tsx':[content=>content.replace(/import View2.*\n/,'').replace(/<View2[^>]*><\/View2>|<View2[^>]*\/>/,''),/must import and render \.\/pages\/Page2_Menu/],
    };
    await generateFrontendPages(spec,async(prompt,path)=>{(prompts[path]??=[]).push(prompt);const content=frontendFileFixture(path,pages,spec.productName);return {files:[{path,content:wrong[path]&&prompts[path].length===1?wrong[path][0](content):content,requirementIds:[spec.requirements[0].id]}]};},new GenerationEvidence(dir),undefined,undefined,{parallel:8});
    for(const [path,[,reason]] of Object.entries(wrong)){assert.equal(prompts[path].length,2,path);assert.match(prompts[path][1].split('WAS REJECTED:')[1],reason);}
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('requests that run together never exceed the build budget together',async()=>{
  const totals=emptyUsage();let active=0,peak=0;
  await withUsage(totals,async()=>{
    const call=async(used:number)=>{const {cap,release}=await reserveModelCall(8_000,'Gemini',10);peak=Math.max(peak,++active);await pause(10);active--;recordModelCall({provider:'g',model:'gemini-3.8-flash',task:'frontend',status:'ok',latencyMs:1,inputTokens:10,outputTokens:Math.min(used,cap)});release();return cap;};
    const caps=await Promise.all([call(8_000),call(3_000),call(5_000),call(4_000)]);
    assert.deepEqual(caps.slice(0,3),[8_000,8_000,8_000]);assert.equal(caps[3],4_000,'the last request may use only what is left');assert.ok(currentUsage()!.outputTokens<=20_000);
  },undefined,20_000,0);
  assert.equal(peak,2,'two requests of 8,000 fit into 20,000; the third waits');
  await assert.rejects(withUsage(emptyUsage(),()=>reserveModelCall(8_000,'Gemini',500),undefined,0,100),{code:'GENERATION_BUDGET_EXCEEDED'});
});

test('a short rate limit is waited out when requests run in parallel, and stays an error otherwise',async(t)=>{
  let calls=0;const limited=()=>new Response(JSON.stringify({error:{status:'RESOURCE_EXHAUSTED',details:[{retryDelay:'0.1s'}]}}),{status:429});
  t.mock.method(globalThis,'fetch',async()=>++calls===1?limited():new Response(JSON.stringify({candidates:[{finishReason:'STOP',content:{parts:[{text:'{"status":"needs_context","message":"ok","edits":[]}'}]}}]})));
  const spec={productName:'Probe',prompt:'probe',requirements:[],architecture:{backend:{modules:[],routes:[]},data:{rules:[]},frontend:{pages:[]}}} as unknown as MasterSpecification,edit={prompt:'Change',files:[],context:{paths:[],snippets:[]}};
  assert.equal((await new GeminiGenerationProvider('key','gemini-3.8-flash',undefined,{parallel:4}).edit(spec,edit as never)).status,'needs_context');assert.equal(calls,2);
  calls=0;await assert.rejects(new GeminiGenerationProvider('key').edit(spec,edit as never),/status 429/);assert.equal(calls,1);
  assert.equal(geminiModelConfiguration({}).parallel,12);assert.equal(geminiModelConfiguration({FORGEWEB_PARALLEL_REQUESTS:'1'}).parallel,1);assert.equal(geminiModelConfiguration({FORGEWEB_PARALLEL_REQUESTS:'many'}).parallel,12);
});

test('a build that waits for the service corrects unusable answers by itself and never buys a finished file again',async(t)=>{
  const dir=await mkdtemp(join(tmpdir(),'resilient-build-'));
  try{
    const spec=await specification(),shell='frontend/src/components/Shell.tsx',app='frontend/src/App.tsx',routes='backend/app/api/routes.py',service='backend/app/services/application_service.py',domain='backend/app/models/domain.py',page=frontendPagePaths(spec)[0];
    // The model keeps using a class name without a style, and domain.py arrives after contracts.py.
    const {state,fetcher}=gemini(spec,async(path,content)=>{if(path===domain)await pause(120);return path===shell?content.replace('className="app-header"','className="app-header unknown-class"'):content;});
    const answer=(finishReason:string,text?:string)=>new Response(JSON.stringify({usageMetadata:{promptTokenCount:100,candidatesTokenCount:50},candidates:[{finishReason,content:{parts:text===undefined?[]:[{text}]}}]}));
    const first:Record<string,()=>Response>={
      [routes]:()=>answer('MAX_TOKENS','{"files":[{"path":"backend/app/api/rou'),
      [service]:()=>answer('STOP','{"files":[]}'),
      [app]:()=>answer('RECITATION'),
    };
    t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
      const path=JSON.parse(init.body as string).generationConfig.responseJsonSchema.properties.files.items.properties.path.enum[0] as string,reply=first[path];
      if(reply){delete first[path];state.requests.push(path);return reply();}
      const response=await fetcher(url,init);if(path!==page)return response;
      const body=await response.json() as {candidates:Array<{content:{parts:Array<{text:string}>}}>},part=body.candidates[0].content.parts[0],manifest=JSON.parse(part.text);manifest.files[0].requirementIds.push('REQ-999');part.text=JSON.stringify(manifest);return new Response(JSON.stringify(body));
    });
    const provider=()=>new GeminiGenerationProvider('key','gemini-3.8-flash',new GenerationEvidence(dir),{staged:true,parallel:12,waitMs:60_000});
    assert.equal(provider().continuesFromSavedFiles,true);
    const files=await provider().generate(spec);
    const count=(path:string)=>state.requests.filter(item=>item===path).length;
    assert.deepEqual([routes,service,app].map(count),[2,2,2],'each unusable answer is asked for once more');
    assert.equal(count(shell),2,'one correction for looks, then the working file is kept');
    assert.match(files.find(file=>file.path===shell)!.content,/unknown-class/);
    assert.equal(count(page),1);assert.deepEqual(files.find(file=>file.path===page)!.requirementIds,[spec.requirements[0].id],'an unknown requirement ID is dropped');
    state.requests.length=0;await provider().generate(spec);
    assert.deepEqual(state.requests,[],'saved files are found again although domain.py finished last');
  }finally{await rm(dir,{recursive:true,force:true});}
});
