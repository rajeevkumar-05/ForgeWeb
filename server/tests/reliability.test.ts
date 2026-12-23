import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {JsonStore} from '../store.ts';
import {BuildWorkflow,generateDeterministicFiles,workflowOptionsFromEnv} from '../workflow.ts';
import {GeminiGenerationProvider,type ApplicationGenerationProvider} from '../providers/generation-provider.ts';
import {CircuitBreaker,classifyHttpFailure,retryAfterMs} from '../providers/errors.ts';
import {emptyUsage,withUsage} from '../providers/usage.ts';
import {geminiModelConfiguration} from '../providers/model-registry.ts';
import {affectedPaths} from '../generation/repair-loop.ts';
import {pythonTimeoutMs,resolvePythonLauncher} from '../python-launcher.ts';
import type {GeneratedFile,MasterSpecification} from '../domain.ts';
import type {EditPatch} from '../generation/project-edit.ts';

const spec={productName:'Probe',prompt:'probe',requirements:[{id:'REQ-1',title:'t',description:'d',acceptanceCriteria:[],priority:'P0'}],architecture:{backend:{modules:[],routes:[]},data:{rules:[]},frontend:{pages:[]}}} as unknown as MasterSpecification;
const ok=(text:object,usage={promptTokenCount:100,candidatesTokenCount:40,thoughtsTokenCount:10})=>new Response(JSON.stringify({usageMetadata:usage,candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(text)}]}}]}));
const editRequest={prompt:'Change the headline',files:[],context:{paths:[],snippets:[]}};
const patch={status:'needs_context',message:'fixture',edits:[]};
const plan={productName:'Probe',productKind:'generic',summary:'s',roles:[],entities:[],requirements:[],frontendPages:[],frontendComponents:[],visualDirection:'',designFingerprint:'',navigationPattern:'',interactionMap:[],backendModules:[],apiRoutes:[],dataRules:[],security:[]};

async function wait(workflow:BuildWorkflow,id:string,statuses:string[]){for(let i=0;i<2000;i++){const view=workflow.get(id);if(statuses.includes(view.status))return view;await new Promise(resolve=>setTimeout(resolve,5));}throw Error(`Build timeout: ${workflow.get(id).status}`);}

test('HTTP failures are classified so permanent errors are never retried and quotas wait',()=>{
  assert.equal(classifyHttpFailure(401),'auth');
  assert.equal(classifyHttpFailure(400,'{"error":{"message":"API key not valid. Please pass a valid API key."}}'),'auth');
  assert.equal(classifyHttpFailure(403),'permission');
  assert.equal(classifyHttpFailure(404),'model_not_found');
  assert.equal(classifyHttpFailure(429,'{"error":{"status":"RESOURCE_EXHAUSTED","message":"You exceeded your current quota"}}'),'quota');
  assert.equal(classifyHttpFailure(429,'slow down'),'rate_limited');
  assert.equal(classifyHttpFailure(503),'overloaded');
  assert.equal(classifyHttpFailure(504),'timeout');
  assert.equal(retryAfterMs('12'),12_000);
  assert.equal(retryAfterMs(null,'{"details":[{"retryDelay":"7s"}]}'),7_000);
});

test('circuit breaker opens on permanent, quota and repeated transient failures and recovers',()=>{
  let now=1_000_000;const breaker=new CircuitBreaker(()=>now);
  breaker.check('x');
  breaker.failure('overloaded','503');breaker.check('x');
  breaker.failure('overloaded','503');assert.throws(()=>breaker.check('x'),{code:'PROVIDER_CIRCUIT_OPEN'});
  now+=31_000;breaker.check('x');breaker.success();
  breaker.failure('rate_limited','429',5_000);assert.throws(()=>breaker.check('x'));now+=5_001;breaker.check('x');
  breaker.failure('auth','401');now+=9*60_000;assert.throws(()=>breaker.check('x'),/paused/);now+=61_000;breaker.check('x');
});

test('Gemini authentication failure is reported once with an action and never retried',async(t)=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return new Response(JSON.stringify({error:{status:'UNAUTHENTICATED',message:'API key not valid'}}),{status:401});});
  const provider=new GeminiGenerationProvider('AIzaInvalidKeyForTests-0000000000');
  await assert.rejects(provider.edit(spec,editRequest),(error:Error&{code:string})=>{assert.equal(error.code,'GEMINI_AUTH_FAILED');assert.match(error.message,/Check the Gemini API key/);assert.doesNotMatch(error.message,/AIzaInvalid/);return true;});
  await assert.rejects(provider.edit(spec,editRequest),{code:'PROVIDER_CIRCUIT_OPEN'});
  assert.equal(calls,1,'An invalid key must not be sent again');
  assert.equal(provider.health()[0].available,false);
});

test('Gemini rate limit honours Retry-After and an unsupported model is explained',async(t)=>{
  let status=429;let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return new Response(JSON.stringify({error:{status:status===429?'RESOURCE_EXHAUSTED':'NOT_FOUND'}}),{status,headers:{'retry-after':'30'}});});
  const limited=new GeminiGenerationProvider('key-1');
  await assert.rejects(limited.edit(spec,editRequest),{code:'GEMINI_QUOTA_EXHAUSTED'});
  assert.match(limited.health()[0].pausedUntil!,/T/);
  status=404;
  const missing=new GeminiGenerationProvider('key-2','gemini-unknown-model');
  await assert.rejects(missing.edit(spec,editRequest),(error:Error&{code:string})=>{assert.equal(error.code,'GEMINI_MODEL_NOT_FOUND');assert.match(error.message,/verify-gemini/);return true;});
  assert.equal(calls,2);
});

test('per-build usage records tokens and the output budget stops the next paid call',async(t)=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return ok(patch);});
  const provider=new GeminiGenerationProvider('key','gemini-4-hydrogen');
  const totals=emptyUsage();
  await withUsage(totals,()=>provider.edit(spec,editRequest),undefined,1_074);
  assert.equal(totals.calls,1);assert.equal(totals.inputTokens,100);assert.equal(totals.outputTokens,50,'thinking tokens are billed as output');assert.equal(totals.thinkingTokens,10);
  assert.equal(totals.lastModel,'gemini-4-hydrogen');assert.equal(totals.lastTask,'edit');
  assert.ok(totals.estimatedCostUsd!>0);
  await withUsage(totals,()=>provider.edit(spec,editRequest),undefined,1_074);
  await assert.rejects(withUsage(totals,()=>provider.edit(spec,editRequest),undefined,1_074),{code:'GENERATION_BUDGET_EXCEEDED'});
  assert.equal(calls,2,'No request is sent once the budget is spent');
});

test('one Gemini model serves every task unless a validated override is configured',()=>{
  assert.deepEqual(geminiModelConfiguration({FORGEWEB_GEMINI_MODEL:'gemini-4-hydrogen'}).models,{});
  assert.deepEqual(geminiModelConfiguration({FORGEWEB_GEMINI_MODEL:'gemini-4-hydrogen',GEMINI_MODEL_REPAIR:'gemini-4-neon',GEMINI_MODEL_EDIT:'gemini-4-hydrogen'}).models,{repair:'gemini-4-neon'});
  assert.throws(()=>geminiModelConfiguration({FORGEWEB_GEMINI_MODEL:'Gemini 4; rm'}),/model ID/);
  assert.equal(geminiModelConfiguration({FORGEWEB_GEMINI_TIMEOUT_SECONDS:'60'}).timeoutMs,60_000);
  const provider=new GeminiGenerationProvider('key','gemini-4-hydrogen',undefined,{models:{repair:'gemini-4-neon'}});
  assert.equal(provider.modelFor('planning'),'gemini-4-hydrogen');assert.equal(provider.modelFor('repair'),'gemini-4-neon');
  assert.deepEqual(workflowOptionsFromEnv({FORGEWEB_MAX_CONCURRENT_BUILDS:'1',FORGEWEB_MAX_OUTPUT_TOKENS_PER_BUILD:'5000'}),{maxConcurrentBuilds:1,maxOutputTokensPerBuild:5000,maxRepairAttempts:undefined});
});

test('validator evidence maps to generated files, including container and traceback paths',()=>{
  const files=['frontend/src/App.tsx','backend/app/main.py','backend/app/api/routes.py'].map(path=>({path,content:'',digest:'x',requirementIds:[]}));
  assert.deepEqual(affectedPaths('frontend/src/App.tsx(12,5): error TS2304\n  File "/app/backend/app/api/routes.py", line 4\nsrc/App.tsx:3',files),['frontend/src/App.tsx','backend/app/api/routes.py']);
  assert.deepEqual(affectedPaths('File "app/main.py", line 1',files),['backend/app/main.py']);
  assert.deepEqual(affectedPaths('nothing useful',files),[]);
});

test('WSL Python checks get a longer timeout; native Python keeps its default',()=>{
  assert.equal(pythonTimeoutMs(resolvePythonLauncher('python',()=>false),10_000,{}),10_000);
  assert.equal(pythonTimeoutMs(resolvePythonLauncher('wsl.exe -d Ubuntu --exec python3',()=>false),10_000,{}),45_000);
  assert.equal(pythonTimeoutMs(resolvePythonLauncher('python',()=>false),10_000,{FORGEWEB_PYTHON_TIMEOUT_MS:'20000'}),20_000);
});

async function approvedAiBuild(prompt='Build a notes application with SQLite storage.'){
  const directory=await mkdtemp(join(tmpdir(),'forgeweb-reliability-'));const store=new JsonStore(directory);await store.initialize();
  const initial=new BuildWorkflow(store,0,undefined,undefined,true);const created=await initial.create(prompt);const proposal=await wait(initial,created.id,['awaiting_confirmation']);
  await store.mutate(state=>{state.specifications[proposal.specification!.id].generator={mode:'ai',provider:'openai',model:'offline',message:'Fixture only'};});
  return {directory,store,buildId:created.id};
}
const previewPatch=(files:GeneratedFile[],marker:string):EditPatch=>{const preview=files.find(file=>file.path==='frontend/preview.html')!.content;return {status:'edited',message:'fixture',edits:[{path:'frontend/preview.html',before:preview,after:`${preview}<!-- ${marker} -->`}]};};

test('a failed validation is repaired in place using only the failing evidence and affected files',async()=>{
  const {directory,store,buildId}=await approvedAiBuild();
  try{
    const prompts:string[]=[];let generations=0;
    const provider:ApplicationGenerationProvider={id:'openai',mode:'ai',model:'offline',async plan(){throw Error('Unexpected planning call');},async generate(input){generations++;return generateDeterministicFiles(input);},async edit(_input,request){prompts.push(request.prompt);return previewPatch(request.files,'repaired');}};
    const workflow=new BuildWorkflow(store,0,provider);let executions=0;
    workflow.workspace.setCompiler(async files=>{executions++;const repaired=files.find(file=>file.path==='frontend/preview.html')!.content.includes('repaired');return {id:'verify',name:'Isolated frontend and backend verification',status:repaired?'passed':'failed',evidence:repaired?'ok':'frontend/preview.html: missing data-action handler'};});
    await workflow.confirm(buildId);const done=await wait(workflow,buildId,['completed','failed']);
    assert.equal(done.status,'completed',done.error?.message);
    assert.equal(generations,1,'Repair must not regenerate the application');
    assert.equal(executions,2);assert.equal(prompts.length,1);
    assert.match(prompts[0],/missing data-action handler/);assert.match(prompts[0],/frontend\/preview\.html/);
    assert.equal(done.repairs?.[0].status,'repaired');assert.deepEqual(done.repairs?.[0].modifiedFiles,['frontend/preview.html']);
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});

test('repair stops after three attempts, keeps generated files and never creates a ready version',async()=>{
  const {directory,store,buildId}=await approvedAiBuild();
  try{
    let edits=0;
    const provider:ApplicationGenerationProvider={id:'openai',mode:'ai',model:'offline',async plan(){throw Error('Unexpected');},async generate(input){return generateDeterministicFiles(input);},async edit(_input,request){edits++;return previewPatch(request.files,`attempt-${edits}`);}};
    const workflow=new BuildWorkflow(store,0,provider);let executions=0;
    workflow.workspace.setCompiler(async()=>{executions++;return {id:'verify',name:'Isolated frontend and backend verification',status:'failed',evidence:'backend/app/main.py: still broken'};});
    await workflow.confirm(buildId);const failed=await wait(workflow,buildId,['completed','failed']);
    assert.equal(failed.status,'failed');assert.equal(failed.error?.code,'FULL_STACK_VERIFICATION_FAILED');
    assert.equal(edits,3);assert.equal(executions,4);assert.equal(failed.repairs?.length,3);
    assert.ok(failed.filePaths.length>0);assert.equal(failed.project.currentVersionId,undefined);
    assert.equal(failed.error?.resumable,true);
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});

test('a build repair that changes nothing is reported and not paid for again',async()=>{
  const {directory,store,buildId}=await approvedAiBuild();
  try{
    const prompts:string[]=[];
    const provider:ApplicationGenerationProvider={id:'openai',mode:'ai',model:'offline',async plan(){throw Error('Unexpected');},async generate(input){return generateDeterministicFiles(input);},async edit(_input,request){prompts.push(request.prompt);return {status:'needs_context',message:'routes.py is needed to fix the response model',edits:[]};}};
    const workflow=new BuildWorkflow(store,0,provider);let executions=0;
    workflow.workspace.setCompiler(async()=>{executions++;return {id:'verify',name:'Isolated frontend and backend verification',status:'failed',evidence:'AssertionError: Response model disagrees with canonical binding: /api/tasks'};});
    await workflow.confirm(buildId);const failed=await wait(workflow,buildId,['completed','failed']);
    assert.equal(failed.error?.code,'FULL_STACK_VERIFICATION_FAILED');
    assert.equal(prompts.length,3,'a question is answered twice, then the build stops asking');
    assert.equal(new Set(prompts).size,3,'no request was sent a second time unchanged');
    assert.doesNotMatch(prompts[0],/asked for more information/);assert.match(prompts[1],/asked for more information instead of repairing: "routes\.py is needed/);
    assert.equal(executions,1,'nothing changed, so validation was not re-run');
    assert.deepEqual(failed.repairs?.map(repair=>repair.status),['no_change','no_change','no_change']);
    assert.match(failed.repairs![0].message,/routes\.py is needed.*The next request answers this/);
    assert.match(failed.repairs![2].message,/routes\.py is needed.*No file changed\. The same failure was sent 3 times without a usable repair, so it is not paid for again/);
    assert.equal(failed.error?.resumable,true);
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});

test('a build repair whose change leaves the same failure is reported as not fixed and the next attempt is told',async()=>{
  const {directory,store,buildId}=await approvedAiBuild();
  try{
    const prompts:string[]=[];
    const provider:ApplicationGenerationProvider={id:'openai',mode:'ai',model:'offline',async plan(){throw Error('Unexpected');},async generate(input){return generateDeterministicFiles(input);},async edit(_input,request){prompts.push(request.prompt);return previewPatch(request.files,`attempt-${prompts.length}`);}};
    const workflow=new BuildWorkflow(store,0,provider,undefined,false,{maxRepairAttempts:2});
    workflow.workspace.setCompiler(async()=>({id:'verify',name:'Isolated frontend and backend verification',status:'failed',evidence:'backend/app/main.py: still broken'}));
    await workflow.confirm(buildId);const failed=await wait(workflow,buildId,['completed','failed']);
    assert.deepEqual(failed.repairs?.map(repair=>repair.status),['failed','failed']);
    assert.match(failed.repairs![0].message,/Changed frontend\/preview\.html, but Isolated frontend and backend verification still fails with the same evidence/);
    assert.doesNotMatch(prompts[0],/previous repair attempt/);
    assert.match(prompts[1],/The previous repair attempt changed frontend\/preview\.html, but this check still fails with exactly the same evidence/);
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});

test('a follow-up edit repair that changes nothing is not repeated and the reason is reported',async()=>{
  const {directory,store,buildId}=await approvedAiBuild();
  try{
    const requests:string[]=[];
    const provider:ApplicationGenerationProvider={id:'openai',mode:'ai',model:'offline',async plan(){throw Error('Unexpected');},async generate(input){return generateDeterministicFiles(input);},async edit(_input,request){requests.push(request.prompt);return /Repair the generated application/.test(request.prompt)?{status:'needs_context',message:'Need the API module',edits:[]}:previewPatch(request.files,'first');}};
    const workflow=new BuildWorkflow(store,0,provider,undefined,false,{maxRepairAttempts:0});
    let editing=false;
    workflow.workspace.setCompiler(async()=>({id:'verify',name:'Compiler',status:editing?'failed':'passed',evidence:'frontend/preview.html: compile error'}));
    await workflow.confirm(buildId);const built=await wait(workflow,buildId,['completed','failed']);assert.equal(built.status,'completed',built.error?.message);
    editing=true;
    await assert.rejects(workflow.workspace.edit(built.projectId,'Change the hero headline to Welcome back.'),(error:Error&{code:string})=>{assert.equal(error.code,'EDIT_VALIDATION_FAILED');assert.match(error.message,/made no change \(Need the API module\); it was not repeated/);return true;});
    assert.equal(requests.length,2,'the change request plus one repair; the unchanged repair was not sent again');
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});

test('follow-up AI edits are repaired once, saved as a version and remembered as requirements',async()=>{
  const {directory,store,buildId}=await approvedAiBuild();
  try{
    const requests:string[]=[];
    const provider:ApplicationGenerationProvider={id:'openai',mode:'ai',model:'offline',async plan(){throw Error('Unexpected');},async generate(input){return generateDeterministicFiles(input);},async edit(_input,request){requests.push(request.prompt);return previewPatch(request.files,/Repair the generated application/.test(request.prompt)?'fixed':'first');}};
    const workflow=new BuildWorkflow(store,0,provider,undefined,false,{maxRepairAttempts:0});
    let compileFixed=false;
    workflow.workspace.setCompiler(async files=>({id:'verify',name:'Compiler',status:!compileFixed||files.find(file=>file.path==='frontend/preview.html')!.content.includes('fixed')?'passed':'failed',evidence:'frontend/preview.html: compile error'}));
    await workflow.confirm(buildId);const built=await wait(workflow,buildId,['completed','failed']);assert.equal(built.status,'completed',built.error?.message);
    compileFixed=true;
    const result=await workflow.workspace.edit(built.projectId,'Change the hero headline to Welcome back.');
    assert.equal(requests.length,2,'one change request plus one targeted repair');
    assert.equal(result.workspace.currentVersion!.versionNumber,2);
    assert.match(result.phases[1],/2 editor call\(s\).*1 targeted repair/);
    const specification=result.workspace.specification!;
    assert.equal(specification.changeHistory?.length,1);
    assert.ok(specification.requirements.some(requirement=>requirement.id==='REQ-CHG-001'));
    await workflow.workspace.edit(built.projectId,'Make the footer text say Thanks for visiting.');
    assert.match(requests.at(-1)!,/Earlier accepted changes in this project/);
    assert.match(requests.at(-1)!,/Welcome back/);
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});

test('a double-submitted prompt returns the same build and capacity limits block extra builds',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'forgeweb-capacity-'));const store=new JsonStore(directory);await store.initialize();
  try{
    const planner=new BuildWorkflow(store,20,undefined,undefined,true);
    const [first,second]=await Promise.all([planner.create('Build a notes application with SQLite storage.'),planner.create('Build a notes application with SQLite storage.')]);
    assert.equal(first.id,second.id);
    const other=await planner.create('Build a recipe catalogue with SQLite storage.');
    await wait(planner,first.id,['awaiting_confirmation']);await wait(planner,other.id,['awaiting_confirmation']);
    for(const id of [first.id,other.id])await store.mutate(state=>{state.specifications[state.builds[id].specificationId!].generator={mode:'ai',provider:'openai',model:'offline',message:'Fixture'};});
    let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
    const provider:ApplicationGenerationProvider={id:'openai',mode:'ai',model:'offline',async plan(){throw Error('Unexpected');},async generate(input){await gate;return generateDeterministicFiles(input);}};
    const workflow=new BuildWorkflow(store,0,provider,undefined,false,{maxConcurrentBuilds:1,maxRepairAttempts:0});
    workflow.workspace.setCompiler(async()=>({id:'verify',name:'Compiler',status:'passed',evidence:'ok'}));
    await workflow.confirm(first.id);
    await assert.rejects(workflow.confirm(other.id),{code:'BUILD_CAPACITY_REACHED'});
    assert.equal(workflow.generationStatus().activeBuilds,1);
    release();await wait(workflow,first.id,['completed','failed']);
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});

test('a proposal that failed before approval can be resumed by re-planning its saved prompt',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'forgeweb-replan-'));const store=new JsonStore(directory);await store.initialize();
  try{
    let attempts=0;
    const provider:ApplicationGenerationProvider={id:'openai',mode:'ai',model:'offline',async plan(){attempts++;if(attempts===1)throw Error('Provider briefly unavailable');return plan as never;},async generate(){throw Error('Unexpected');}};
    const workflow=new BuildWorkflow(store,0,provider);
    const created=await workflow.create('Design a community event planning platform for neighbourhood volunteers.');
    const failed=await wait(workflow,created.id,['failed']);assert.match(failed.error!.message,/briefly unavailable/);
    await workflow.retry(created.id);
    const proposal=await wait(workflow,created.id,['awaiting_confirmation','failed']);
    assert.equal(proposal.status,'awaiting_confirmation',proposal.error?.message);assert.equal(attempts,2);
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});

test('generated paths cannot escape the project root, including Windows drive letters',async()=>{
  const {safePath}=await import('../lib.ts');
  for(const path of ['../x','a/../../b','C:/Windows/x','c:\\temp\\x','a\0b',''])assert.throws(()=>safePath(path),{code:'UNSAFE_PATH'},path);
  assert.equal(safePath('/frontend/src/App.tsx'),'frontend/src/App.tsx');
  assert.equal(safePath('backend\\app\\main.py'),'backend/app/main.py');
});

test('no paid generation, repair or edit request is made while the validator is unavailable',async()=>{
  const {directory,store,buildId}=await approvedAiBuild();
  try{
    let generations=0,edits=0,ready=false,readyChecks=0,passes=false;
    const provider:ApplicationGenerationProvider={id:'openai',mode:'ai',model:'offline',async plan(){throw Error('Unexpected planning call');},async generate(input){generations++;return generateDeterministicFiles(input);},async edit(_input,request){edits++;return previewPatch(request.files,`edit-${edits}`);}};
    const workflow=new BuildWorkflow(store,0,provider);
    const unavailable=()=>Object.assign(new Error('Docker is not ready'),{status:503,code:'VALIDATOR_UNAVAILABLE'});
    workflow.workspace.setCompiler(async()=>({id:'verify',name:'Isolated frontend and backend verification',status:passes?'passed':'failed',evidence:'frontend/preview.html: broken'}),async()=>{readyChecks++;if(!ready)throw unavailable();});
    await workflow.confirm(buildId);let view=await wait(workflow,buildId,['completed','failed']);
    assert.equal(view.status,'failed');assert.equal(generations,0,'generation waits for the validator');assert.equal(edits,0);
    // Docker stops after generation: the failed check must not be sent to the model as broken source.
    workflow.workspace.setCompiler(async()=>{ready=false;return {id:'verify',name:'Isolated frontend and backend verification',status:'failed',evidence:'Docker run failed'};},async()=>{if(!ready)throw unavailable();});
    ready=true;await workflow.retry(buildId);view=await wait(workflow,buildId,['completed','failed']);
    assert.equal(view.status,'failed');assert.equal(generations,1);assert.equal(edits,0,'an unavailable validator is not repaired by the model');
    // Once it is back, the same build completes and follow-up edits check it too.
    passes=true;workflow.workspace.setCompiler(async()=>({id:'verify',name:'Isolated frontend and backend verification',status:'passed',evidence:'ok'}),async()=>{if(!ready)throw unavailable();});
    ready=true;await workflow.retry(buildId);view=await wait(workflow,buildId,['completed','failed']);assert.equal(view.status,'completed',view.error?.message);
    ready=false;await assert.rejects(workflow.workspace.edit(view.projectId,'Change the preview wording.'),{code:'VALIDATOR_UNAVAILABLE'});assert.equal(edits,0,'the edit request was not sent');
    assert.ok(readyChecks>0);
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});

test('a resumed build keeps a paid repair when the repaired files now pass, instead of buying it again',async()=>{
  const {directory,store,buildId}=await approvedAiBuild();
  try{
    let generations=0,edits=0,slow=true;
    const provider:ApplicationGenerationProvider={id:'openai',mode:'ai',model:'offline',async plan(){throw Error('Unexpected');},async generate(input){generations++;return generateDeterministicFiles(input);},async edit(_input,request){edits++;return edits===1?previewPatch(request.files,'repaired'):{status:'needs_context',message:'Nothing to fix',edits:[]};}};
    const workflow=new BuildWorkflow(store,0,provider);
    const isRepaired=(files:GeneratedFile[])=>files.find(file=>file.path==='frontend/preview.html')!.content.includes('repaired');
    // The repair is right, but the machine is too slow to confirm it, as in the live rebuild.
    workflow.workspace.setCompiler(async files=>({id:'verify',name:'Isolated frontend and backend verification',status:isRepaired(files)&&!slow?'passed':'failed',evidence:isRepaired(files)?'The backend check did not finish':'frontend/preview.html: broken'}));
    await workflow.confirm(buildId);let view=await wait(workflow,buildId,['completed','failed']);
    assert.equal(view.status,'failed');assert.equal(generations,1);const paid=edits;assert.equal(paid,4,'the repair and one question with two answers');
    slow=false;await workflow.retry(buildId);view=await wait(workflow,buildId,['completed','failed']);
    assert.equal(view.status,'completed',view.error?.message);
    assert.equal(generations,1,'nothing was generated again');assert.equal(edits,paid,'the repair was not bought again');
    assert.ok(isRepaired(store.read().versionFiles[store.read().projects[view.projectId].currentVersionId!]));
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});
