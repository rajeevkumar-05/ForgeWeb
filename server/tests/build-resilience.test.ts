import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {GeneratedFile,MasterSpecification} from '../domain.ts';
import {ApiError} from '../lib.ts';
import type {EditPatch} from '../generation/project-edit.ts';
import {EVIDENCE_LIMIT,failureEvidence,failureSummary} from '../generation/failure-evidence.ts';
import {redactText} from '../project-runtime.ts';
import {affectedPaths} from '../generation/repair-loop.ts';
import {classifyHttpFailure} from '../providers/errors.ts';
import {GeminiGenerationProvider,createGenerationProviderFromEnv,type ApplicationGenerationProvider} from '../providers/generation-provider.ts';
import {DEFAULT_FALLBACK_MODEL,geminiModelConfiguration} from '../providers/model-registry.ts';
import {ServicePauses} from '../providers/patience.ts';
import {emptyUsage,withUsage} from '../providers/usage.ts';
import {JsonStore} from '../store.ts';
import {BuildWorkflow,generateDeterministicFiles} from '../workflow.ts';

const OWN='gemini-3.8-flash',BACKUP=DEFAULT_FALLBACK_MODEL;
const spec={productName:'Probe',prompt:'probe',requirements:[],architecture:{backend:{modules:[],routes:[]},data:{rules:[]},frontend:{pages:[]}}} as unknown as MasterSpecification;
const change={prompt:'Change',files:[],context:{paths:[],snippets:[]}} as never;
const answer=()=>new Response(JSON.stringify({candidates:[{finishReason:'STOP',content:{parts:[{text:'{"status":"needs_context","message":"ok","edits":[]}'}]}}]}));
const refusal=(status:number,message:string,retryDelay?:string)=>new Response(JSON.stringify({error:{status:status===429?'RESOURCE_EXHAUSTED':'UNAVAILABLE',message,details:retryDelay?[{retryDelay}]:[]}}),{status});
const patient=(waitMs=60_000)=>new GeminiGenerationProvider('key',OWN,undefined,{parallel:12,waitMs,fallbackModel:BACKUP});
/** Answers per model and records which models were asked. */
function serve(t:{mock:{method:(object:object,name:string,implementation:unknown)=>unknown}},reply:(model:string,call:number)=>Response):string[]{
  const asked:string[]=[];
  t.mock.method(globalThis,'fetch',async(url:string)=>{const model=/models\/([^:]+):/.exec(String(url))![1];asked.push(model);return reply(model,asked.length);});
  return asked;
}

test('requests share one pause, use the backup model only for longer ones, and return to their own model',()=>{
  let now=0;const pauses=new ServicePauses(BACKUP,()=>now);
  assert.deepEqual(pauses.next(OWN),{model:OWN,waitMs:0});
  pauses.failed(OWN,'overloaded',0);assert.deepEqual(pauses.next(OWN),{model:OWN,waitMs:2_000},'a hiccup is waited out');
  pauses.failed(OWN,'overloaded',-1);assert.equal(pauses.next(OWN).waitMs,2_000,'requests refused together count once');
  now=2_000;pauses.failed(OWN,'overloaded',2_000);assert.deepEqual(pauses.next(OWN),{model:BACKUP,waitMs:0},'a longer pause is bridged');
  now=14_000;assert.deepEqual(pauses.next(OWN),{model:OWN,waitMs:0});
  pauses.succeeded(OWN,14_000);pauses.failed(OWN,'overloaded',14_000);assert.equal(pauses.next(OWN).waitMs,2_000,'a success starts the count again');
  now=20_000;pauses.failed(OWN,'rate_limited',20_000,42_000);assert.equal(pauses.next(OWN).model,BACKUP);
  pauses.failed(BACKUP,'rate_limited',20_000,30_000);assert.deepEqual(pauses.next(OWN),{model:BACKUP,waitMs:30_000},'both limited: the earlier one');
  now=62_000;assert.deepEqual(pauses.next(OWN),{model:OWN,waitMs:0});
  pauses.failed(OWN,'network',62_000);pauses.failed(OWN,'network',64_000);pauses.failed(OWN,'network',66_000);
  assert.equal(pauses.next(OWN).model,OWN,'without a connection another model does not help');
  pauses.withoutFallback();pauses.failed(OWN,'quota',70_000,50_000);assert.deepEqual(pauses.next(OWN),{model:OWN,waitMs:50_000});
});

test('a limited model hands its files to the backup model, and both calls are recorded',async(t)=>{
  const asked=serve(t,model=>model===OWN?refusal(429,'You exceeded your current quota'):answer()),usage=emptyUsage(),provider=patient();
  await withUsage(usage,async()=>{assert.equal((await provider.edit(spec,change)).status,'needs_context');assert.equal((await provider.edit(spec,change)).status,'needs_context');});
  assert.deepEqual(asked,[OWN,BACKUP,BACKUP],'the limited model is not asked again during its pause');
  assert.equal(usage.calls,3);assert.equal(usage.failedCalls,1);
});

test('a refused backup model is dropped, and the build reports the limit of its own model',async(t)=>{
  const asked=serve(t,model=>model===OWN?refusal(429,'You exceeded your current quota','60s'):refusal(404,'model not found'));
  await assert.rejects(patient(3_000).edit(spec,change),{code:'GEMINI_QUOTA_EXHAUSTED'});
  assert.deepEqual(asked,[OWN,BACKUP]);
});

test('a lost connection is waited out, while a rejected key and used-up credits stop at once',async(t)=>{
  let calls=0;const notices:string[]=[];
  t.mock.method(globalThis,'fetch',async()=>{if(++calls===1)throw new TypeError('fetch failed',{cause:{code:'EHOSTUNREACH'}});return answer();});
  assert.ok(await patient().plan('probe',spec,async detail=>{notices.push(detail);}));
  assert.equal(calls,2);assert.match(notices.join(),/Gemini is busy\. The build continues by itself in 2 seconds; finished files are kept/);
  const depleted='Your prepayment credits are depleted. Please go to AI Studio to manage your billing.';
  assert.equal(classifyHttpFailure(429,depleted),'permission');
  for(const [status,message] of [[401,'API key not valid'],[429,depleted]] as const){
    calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;return refusal(status,message);});
    await assert.rejects(patient().edit(spec,change));assert.equal(calls,1,message);
  }
});

test('only a Gemini-only setup waits; the backup model can be changed or switched off',()=>{
  assert.equal(geminiModelConfiguration({}).fallbackModel,BACKUP);
  assert.equal(geminiModelConfiguration({FORGEWEB_GEMINI_FALLBACK_MODEL:'none'}).fallbackModel,undefined);
  assert.equal(geminiModelConfiguration({FORGEWEB_GEMINI_FALLBACK_MODEL:'gemini-3.5-flash'}).fallbackModel,'gemini-3.5-flash');
  assert.equal(geminiModelConfiguration({FORGEWEB_GEMINI_MODEL:BACKUP}).fallbackModel,undefined,'a model is no backup for itself');
  assert.throws(()=>geminiModelConfiguration({FORGEWEB_GEMINI_FALLBACK_MODEL:'../x'}));
  const provider=createGenerationProviderFromEnv({GEMINI_API_KEY:'offline-test-key',FORGEWEB_AI_PROVIDER:'gemini'} as never) as GeminiGenerationProvider;
  assert.equal((provider as unknown as {waitMs:number}).waitMs,300_000);
});

async function wait(workflow:BuildWorkflow,id:string,statuses:string[]){for(let index=0;index<2_000;index++){const view=workflow.get(id);if(statuses.includes(view.status))return view;await new Promise(resolve=>setTimeout(resolve,5));}throw new Error('Fixture timeout');}
async function approved(run:(store:JsonStore,buildId:string)=>Promise<void>){
  const directory=await mkdtemp(join(tmpdir(),'forgeweb-resilience-')),store=new JsonStore(directory);await store.initialize();
  try{
    const initial=new BuildWorkflow(store,0,undefined,undefined,true),created=await initial.create('Build a task list with a dashboard and search.'),proposal=await wait(initial,created.id,['awaiting_confirmation']);
    await store.mutate(state=>{state.specifications[proposal.specification!.id].generator={mode:'ai',provider:'google-gemini',model:'offline',message:'Fixture only'};});
    await run(store,created.id);
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
}
const fake=(extra:Partial<ApplicationGenerationProvider>&Record<string,unknown>)=>({id:'google-gemini',mode:'ai',model:'offline',async plan(){throw new Error('Unexpected planning call');},async generate(input:MasterSpecification){return generateDeterministicFiles(input);},...extra}) as unknown as ApplicationGenerationProvider;
const passing=async()=>({id:'verify',name:'Isolated frontend and backend verification',status:'passed' as const,evidence:'Fixture'});

test('a build continues once by itself after a file stayed unusable, and stops as resumable after that',async()=>{
  for(const failures of [1,2])await approved(async(store,buildId)=>{
    let calls=0;const workflow=new BuildWorkflow(store,0,fake({staged:true,continuesFromSavedFiles:true,async generate(input:MasterSpecification){if(++calls<=failures)throw new ApiError(422,'MODEL_FRONTEND_FILE_INVALID','App.tsx was rejected 3 times');return generateDeterministicFiles(input);}}));
    workflow.workspace.setCompiler(passing);await workflow.confirm(buildId);
    const view=await wait(workflow,buildId,['completed','failed']);
    assert.equal(calls,2);assert.equal(view.status,failures===1?'completed':'failed',view.error?.message);
    if(failures===2){assert.equal(view.error?.code,'MODEL_FRONTEND_FILE_INVALID');assert.equal(view.error?.resumable,true);}
  });
  await approved(async(store,buildId)=>{
    let calls=0;const workflow=new BuildWorkflow(store,0,fake({staged:true,continuesFromSavedFiles:true,async generate(){calls++;throw new ApiError(502,'GEMINI_AUTH_FAILED','Gemini generation failed with status 401');}}));
    await workflow.confirm(buildId);assert.equal((await wait(workflow,buildId,['completed','failed'])).status,'failed');assert.equal(calls,1,'a rejected key is not tried again');
  });
});

test('a repair that does not fit the file is asked for again with the reason',()=>approved(async(store,buildId)=>{
  const prompts:string[]=[];
  const provider=fake({async edit(_input:MasterSpecification,request:{prompt:string;files:GeneratedFile[]}):Promise<EditPatch>{
    prompts.push(request.prompt);const before=request.files.find(file=>file.path==='frontend/preview.html')!.content;
    return {status:'edited',message:'fixture',edits:[{path:'frontend/preview.html',before:prompts.length===1?'text that is not in the file':before,after:`${before}<!-- repaired -->`}]};
  }});
  const workflow=new BuildWorkflow(store,0,provider);
  workflow.workspace.setCompiler(async files=>({id:'verify',name:'Isolated frontend and backend verification',status:files.find(file=>file.path==='frontend/preview.html')!.content.includes('repaired')?'passed':'failed',evidence:'frontend/preview.html: missing data-action handler'}));
  await workflow.confirm(buildId);const view=await wait(workflow,buildId,['completed','failed']);
  assert.equal(view.status,'completed',view.error?.message);assert.equal(prompts.length,2);
  assert.match(prompts[1],/The previous repair could not be applied: .*Copy every `before` text exactly/);assert.doesNotMatch(prompts[0],/could not be applied/);
  assert.deepEqual(view.repairs?.map(repair=>repair.status),['no_change','repaired']);
}));

test('a failed backend check keeps the cause and the application files, not the library calls above them',()=>{
  const library=Array.from({length:40},(_,index)=>`  File "/deps/starlette/middleware/layer_${index}.py", line ${index}, in __call__\n    await self.app(scope, receive, send)\n          ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^`).join('\n');
  const text=`Docker run failed or timed out. Traceback (most recent call last):\n${library}\n  File "/app/backend/app/services/application_service.py", line 146, in create_task\n    return TaskResponse(\n  File "/deps/pydantic/main.py", line 253, in __init__\n    validated_self = validate(data)\npydantic_core._pydantic_core.ValidationError: 1 validation error for TaskResponse\ncreated_at\n  Input should be a valid string`;
  const kept=failureEvidence(text);
  assert.ok(text.length>4_000&&kept.length<600);assert.match(kept,/^Docker run failed or timed out\. Traceback[\s\S]*application_service\.py", line 146[\s\S]*created_at\n  Input should be a valid string$/);assert.doesNotMatch(kept,/\/deps\//);
  const files=['backend/app/services/application_service.py','backend/app/api/routes.py','backend/app/main.py','frontend/src/App.tsx'].map(path=>({path,content:'x',digest:'',requirementIds:[]})) as GeneratedFile[];
  assert.deepEqual(affectedPaths(kept,files),['backend/app/services/application_service.py']);
  const sentence=failureSummary('Isolated check',kept);
  assert.equal(sentence,'Isolated check failed in backend/app/services/application_service.py, line 146: pydantic_core._pydantic_core.ValidationError: 1 validation error for TaskResponse created_at Input should be a valid string','the page shows one readable sentence');
  assert.equal(failureSummary('Isolated check','frontend/src/App.tsx(3,4): error TS2304'),'frontend/src/App.tsx(3,4): error TS2304');
  const outside=failureEvidence(`Traceback (most recent call last):\n${library}\nRuntimeError: no application frame`);
  assert.deepEqual(affectedPaths(outside,files),['backend/app/services/application_service.py','backend/app/api/routes.py','backend/app/main.py'],'the backend files are sent even when none is named');
  const pytest=failureEvidence(`____ test_create ____\n${'    setup line\n'.repeat(300)}>       assert response.status_code == 201\nE       assert 500 == 201\n/app/backend/tests/test_api.py:12: AssertionError\nFAILED tests/test_api.py::test_create - assert 500 == 201`);
  assert.match(pytest,/E {7}assert 500 == 201[\s\S]*FAILED tests\/test_api\.py/);assert.doesNotMatch(pytest,/setup line/);
  assert.equal(failureEvidence(`frontend/src/App.tsx(3,4): error TS2304\n${'x'.repeat(EVIDENCE_LIMIT*2)}`).length,EVIDENCE_LIMIT,'compiler output keeps its beginning');
});

test('files the editor asks for are sent with its next attempt',()=>approved(async(store,buildId)=>{
  const prompts:string[]=[];
  const provider=fake({async edit(_input:MasterSpecification,request:{prompt:string;files:GeneratedFile[]}):Promise<EditPatch>{
    prompts.push(request.prompt);if(prompts.length===1)return {status:'needs_context',message:'Please supply backend/app/main.py.',edits:[]};
    const before=request.files.find(file=>file.path==='frontend/preview.html')!.content;return {status:'edited',message:'fixture',edits:[{path:'frontend/preview.html',before,after:`${before}<!-- repaired -->`}]};
  }});
  const workflow=new BuildWorkflow(store,0,provider);
  workflow.workspace.setCompiler(async files=>({id:'verify',name:'Isolated frontend and backend verification',status:files.find(file=>file.path==='frontend/preview.html')!.content.includes('repaired')?'passed':'failed',evidence:'frontend/preview.html: wrong health answer'}));
  await workflow.confirm(buildId);const view=await wait(workflow,buildId,['completed','failed']);
  assert.equal(view.status,'completed',view.error?.message);assert.equal(prompts.length,2);
  assert.match(prompts[1],/Affected files[^\n]*backend\/app\/main\.py/);assert.doesNotMatch(prompts[0],/Affected files[^\n]*main\.py/);
}));

test('the end of a long error is kept, because that is where the cause is',()=>{
  const library=Array.from({length:60},(_,index)=>`  File "/deps/starlette/layer_${index}.py", line ${index}, in __call__\n    await self.app(scope, receive, send)`).join('\n');
  const text=`Traceback (most recent call last):\n${library}\n  File "/app/backend/app/main.py", line 12, in lifespan\n    application_service.ensure_seed_data()\nAttributeError: 'ApplicationService' object has no attribute 'ensure_seed_data'`;
  assert.ok(text.length>4_000);assert.match(failureEvidence(redactText(text)),/main\.py", line 12[\s\S]*no attribute 'ensure_seed_data'$/);
  assert.equal(redactText('api_key=abc123 AIza'+'x'.repeat(30)),'api_key=[redacted] [redacted]');
});

test('a repair receives whole files, and a change that breaks the source is refused before it is saved',()=>approved(async(store,buildId)=>{
  const path='backend/app/services/application_service.py',requests:Array<{prompt:string;whole:boolean;paths:string[]}>=[];let longest=0;
  const provider=fake({
    async edit(_input:MasterSpecification,request:{prompt:string;files:GeneratedFile[];context:{snippets:Array<{path:string;content:string}>}}):Promise<EditPatch>{
      const file=request.files.find(item=>item.path===path)!,sent=request.context.snippets.find(item=>item.path===path)?.content;
      requests.push({prompt:request.prompt,whole:sent===file.content,paths:request.context.snippets.map(item=>item.path)});longest=Math.max(longest,file.content.length);
      const before='REPAIR_MARK = 0',after=requests.length===1?'REPAIR_MARK = 1\n    lateCount=1,':'REPAIR_MARK = 1';
      return {status:'edited',message:'fixture',edits:[{path,before,after}]};
    }});
  const generate=provider.generate!.bind(provider);
  provider.generate=async(...input:Parameters<typeof generate>)=>(await generate(...input)).map(file=>file.path===path?{...file,content:`${file.content.trimEnd()}\n${Array.from({length:500},(_,index)=>`# filler line ${index} of a long file`).join('\n')}\nREPAIR_MARK = 0\n`}:file);
  const workflow=new BuildWorkflow(store,0,provider);const checked:string[]=[];
  workflow.workspace.setCompiler(async files=>{const content=files.find(file=>file.path===path)!.content;checked.push(content);return {id:'verify',name:'Isolated frontend and backend verification',status:content.includes('REPAIR_MARK = 1')?'passed':'failed',evidence:`Traceback (most recent call last):\n  File "/app/${path}", line 400, in run\nValueError: mark`};});
  await workflow.confirm(buildId);const view=await wait(workflow,buildId,['completed','failed']);
  assert.equal(view.status,'completed',view.error?.message);assert.ok(longest>12_000);assert.equal(requests.length,2);
  assert.ok(requests.every(request=>request.whole),'the file is never cut');assert.ok(requests[0].paths.includes('backend/app/main.py'),'its neighbours are sent too');
  assert.match(requests[1].prompt,/would break the source: .*invalid Python syntax/);
  assert.ok(checked.every(content=>!content.includes('lateCount')),'the broken version never reaches the files or the check');
}));
