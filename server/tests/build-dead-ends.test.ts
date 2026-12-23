// Every way a finished build used to stop although its application could still be corrected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {GeneratedFile,MasterSpecification} from '../domain.ts';
import {ApiError,digest} from '../lib.ts';
import {failureSummary} from '../generation/failure-evidence.ts';
import type {EditPatch,EditRequest} from '../generation/project-edit.ts';
import {affectedPaths,CONTRACT,repairContext,sameFailure,scenarioCorrectionIssue} from '../generation/repair-loop.ts';
import {classifyApiError} from '../providers/errors.ts';
import type {ApplicationGenerationProvider} from '../providers/generation-provider.ts';
import {pythonCheckerUnavailable,validatePythonSyntax} from '../python-validation.ts';
import {JsonStore} from '../store.ts';
import {BuildWorkflow,generateDeterministicFiles} from '../workflow.ts';

const SERVICE='backend/app/services/application_service.py',NAME='Isolated frontend and backend verification';
const schema={version:'1',models:{Export:{fields:{version:{type:'string'},total:{type:'integer'}}}},routes:[{method:'POST',path:'/api/tasks/export',responseModel:'Export',successStatus:200}],
  workflows:[{name:'Lifecycle',steps:[{method:'POST',path:'/api/tasks/export',body:{title:'Plan',done:true},expectedStatus:200,assertions:[{pointer:'/version',equals:'1'},{pointer:'/total',equals:2},{pointer:'/done',equals:true},{pointer:'/title',equals:'Plan'}]}]}]};
const failing=(pointer:string)=>`Docker run failed or timed out. Traceback (most recent call last):\nAssertionError: Independent value assertion failed: ${pointer}. POST /api/tasks/export (step 1 of 1 in the API scenario "Lifecycle") answered HTTP 200 with {"version": "1.0"}. The contract shared/application-schema.json says that the response field at JSON pointer ${pointer} must be "1", but it is "1.0".`;
async function wait(workflow:BuildWorkflow,id:string,statuses:string[]){for(let index=0;index<2_000;index++){const view=workflow.get(id);if(statuses.includes(view.status))return view;await new Promise(resolve=>setTimeout(resolve,5));}throw new Error('Fixture timeout');}
async function workspace(run:(store:JsonStore)=>Promise<void>){const directory=await mkdtemp(join(tmpdir(),'forgeweb-dead-end-')),store=new JsonStore(directory);await store.initialize();try{await run(store);}finally{store.close();await rm(directory,{recursive:true,force:true});}}
const approved=(run:(store:JsonStore,buildId:string)=>Promise<void>)=>workspace(async store=>{
  const initial=new BuildWorkflow(store,0,undefined,undefined,true),created=await initial.create('Build a task list with a dashboard and search.'),proposal=await wait(initial,created.id,['awaiting_confirmation']);
  await store.mutate(state=>{state.specifications[proposal.specification!.id].generator={mode:'ai',provider:'google-gemini',model:'offline',message:'Fixture only'};});
  await run(store,created.id);
});
/** The sample application with a contract and one marked value in its service. */
const application=(input:MasterSpecification,value='1.0')=>{
  const files=generateDeterministicFiles(input).map(file=>file.path===SERVICE?{...file,content:`${file.content.trimEnd()}\nEXPORT_VERSION = "${value}"\n`}:file);
  const content=JSON.stringify(schema);return [...files,{path:CONTRACT,content,digest:digest(content),requirementIds:files[0].requirementIds}];
};
const provider=(edit:(request:EditRequest,call:number)=>EditPatch,extra:Record<string,unknown>={})=>{let calls=0;return {id:'google-gemini',mode:'ai',model:'offline',async plan(){throw new Error('Unexpected planning call');},async generate(input:MasterSpecification){return application(input);},async edit(_input:MasterSpecification,request:EditRequest){return edit(request,++calls);},...extra} as unknown as ApplicationGenerationProvider;};
const change=(path:string,before:string,after:string):EditPatch=>({status:'edited',message:'fixture',edits:[{path,before,after}]});
const service=(files:GeneratedFile[])=>files.find(file=>file.path===SERVICE)!.content;

test('the VeloTask failure: a question about the evidence is answered and the build finishes',()=>approved(async(store,buildId)=>{
  const requests:EditRequest[]=[];
  const workflow=new BuildWorkflow(store,0,provider((request,call)=>{requests.push(request);return call===1?{status:'needs_context',message:'Please provide the specification for the /version endpoint.',edits:[]}:change(SERVICE,'EXPORT_VERSION = "1.0"','EXPORT_VERSION = "1"');}));
  workflow.workspace.setCompiler(async files=>({id:'verify',name:NAME,status:service(files).includes('EXPORT_VERSION = "1"')?'passed':'failed',evidence:failing('/version')}));
  await workflow.confirm(buildId);const view=await wait(workflow,buildId,['completed','failed']);
  assert.equal(view.status,'completed',view.error?.message);assert.deepEqual(view.repairs?.map(repair=>repair.status),['no_change','repaired']);
  assert.match(requests[0].prompt,/must be "1", but it is "1\.0"/);assert.match(requests[0].prompt,/JSON pointer such as \/version is a field of the response body, not a URL/);
  assert.match(requests[1].prompt,/asked for more information instead of repairing: "Please provide.*There is nothing more to supply/);
  const sent=new Map(requests[0].context.snippets.map(file=>[file.path,file.content]));
  assert.equal(sent.get(CONTRACT),JSON.stringify(schema),'the contract with its scenarios is sent');assert.match(sent.get(SERVICE)!,/EXPORT_VERSION = "1\.0"/);
  assert.ok(sent.has('backend/app/api/routes.py')&&sent.has('backend/app/main.py'));
  assert.doesNotMatch(requests[0].prompt.match(/Affected files[^\n]*/)![0],/application-schema/,'the contract is evidence, not a file to repair');
}));

test('repairs go on while each one solves a problem, and stop within a fixed number of requests',()=>approved(async(store,buildId)=>{
  for(const problems of [5,99]){
    let calls=0;
    const workflow=new BuildWorkflow(store,0,provider(request=>{calls++;const now=/EXPORT_VERSION = "([^"]+)"/.exec(service(request.files))![0];return change(SERVICE,now,`EXPORT_VERSION = "fixed ${'i'.repeat(calls)}"`);}));
    workflow.workspace.setCompiler(async files=>{const fixed=/fixed (i+)/.exec(service(files))?.[1].length??0;return {id:'verify',name:NAME,status:fixed>=problems?'passed':'failed',evidence:`backend/app/main.py: problem ${'x'.repeat(fixed+1)}`};});
    if(problems===5)await workflow.confirm(buildId);else{await store.mutate(state=>{const build=state.builds[buildId];build.status='failed';build.repairs=[];state.projects[build.projectId].status='failed';});await workflow.retry(buildId);}
    const view=await wait(workflow,buildId,['completed','failed']);
    assert.equal(view.status,problems===5?'completed':'failed',view.error?.message);assert.equal(calls,problems===5?5:7,'three changes for one failure, at most seven requests in total');
  }
}));

test('a complete application with a wrong part is repaired instead of ending the build',()=>approved(async(store,buildId)=>{
  // Every file was accepted on its own, so this used to fail again on every resume.
  const broken=(files:GeneratedFile[])=>files.map(file=>file.path==='frontend/preview.html'?{...file,content:file.content.replace('</main>','<a href="#">Help</a></main>')}:file);
  const prompts:string[]=[];
  const workflow=new BuildWorkflow(store,0,provider(request=>{prompts.push(request.prompt);return change('frontend/preview.html','<a href="#">Help</a>','');},{staged:true,continuesFromSavedFiles:true,async generate(input:MasterSpecification){return broken(generateDeterministicFiles(input));}}));
  workflow.workspace.setCompiler(async()=>({id:'verify',name:NAME,status:'passed',evidence:'Fixture'}));
  await workflow.confirm(buildId);const view=await wait(workflow,buildId,['completed','failed']);
  assert.equal(view.status,'completed',view.error?.message);assert.equal(prompts.length,1);assert.match(prompts[0],/Affected files[^\n]*frontend\/preview\.html/);
}));

test('an unreadable plan is asked for once more; a rejected key is not',()=>workspace(async store=>{
  for(const [code,message,expected] of [['MODEL_INVALID_JSON','The model returned invalid JSON.',2],['GEMINI_AUTH_FAILED','Gemini generation failed with status 401',1]] as const){
    let plans=0;const workflow=new BuildWorkflow(store,0,provider(()=>change('','',''),{continuesFromSavedFiles:true,async plan(){plans++;throw new ApiError(502,code,message);}}));
    const created=await workflow.create(`Build a reading journal, ${code}.`);assert.equal((await wait(workflow,created.id,['awaiting_confirmation','failed'])).status,'failed');assert.equal(plans,expected,code);
  }
  assert.equal(classifyApiError(new ApiError(422,'APPLICATION_SCHEMA_INVALID','Invalid route.')),'invalid_output','a rejected contract is written again instead of ending the build');
}));

test('only an impossible number or text of the failing scenario may be corrected, and never silently',async()=>{
  const before=JSON.stringify(schema),after=(mutate:(copy:any)=>void)=>{const copy=structuredClone(schema);mutate(copy);return JSON.stringify(copy);};
  const assertion=(index:number,value:unknown)=>after(copy=>{copy.workflows[0].steps[0].assertions[index].equals=value;});
  assert.equal(scenarioCorrectionIssue(before,assertion(1,1),failing('/total')),undefined);
  assert.equal(scenarioCorrectionIssue(before,assertion(0,'1.0'),failing('/version')),undefined);
  assert.match(scenarioCorrectionIssue(before,assertion(1,1),failing('/version'))!,/named in the evidence/);
  assert.match(scenarioCorrectionIssue(before,assertion(2,false),failing('/done'))!,/Only a number or a text/);
  assert.match(scenarioCorrectionIssue(before,assertion(3,'Other'),failing('/title'))!,/no request of the scenario contains/);
  assert.match(scenarioCorrectionIssue(before,after(copy=>{copy.workflows[0].steps[0].assertions[1].equals=1;copy.routes[0].successStatus=201;}),failing('/total'))!,/Nothing but the expected value/);
  assert.match(scenarioCorrectionIssue(before,after(copy=>{copy.workflows[0].steps[0].assertions.splice(1,1);}),failing('/total'))!,/Nothing but the expected value|Only/);
  assert.match(scenarioCorrectionIssue(before,'{',failing('/total'))!,/valid JSON/);
  await approved(async(store,buildId)=>{
    const prompts:string[]=[];let calls=0;
    const workflow=new BuildWorkflow(store,0,provider((request,call)=>{prompts.push(request.prompt);calls=call;return call===1?change(SERVICE,'EXPORT_VERSION = "1.0"','EXPORT_VERSION = "2.0"'):change(CONTRACT,'"pointer":"/version","equals":"1"','"pointer":"/version","equals":"2.0"');}));
    workflow.workspace.setCompiler(async files=>({id:'verify',name:NAME,status:files.find(file=>file.path===CONTRACT)!.content.includes('"equals":"2.0"')?'passed':'failed',evidence:failing('/version')}));
    await workflow.confirm(buildId);const view=await wait(workflow,buildId,['completed','failed']);
    assert.equal(view.status,'completed',view.error?.message);assert.equal(calls,2);
    assert.doesNotMatch(prompts[0],/correct that one "equals" value/,'the application is corrected first');assert.match(prompts[1],/correct that one "equals" value/);
    assert.ok(view.reviewFindings.some(finding=>finding.severity==='warning'&&/Check this result by hand/.test(finding.message)));
  });
});

test('evidence names the right files, and the page shows it as a sentence',()=>{
  const file=(path:string,content='x')=>({path,content,digest:'',requirementIds:[]}) as GeneratedFile;
  const files=[file(CONTRACT),file(SERVICE),file('backend/app/api/routes.py'),file('frontend/src/lib/contracts.ts'),file('frontend/src/lib/api.ts'),file('frontend/src/components/Card.tsx'),file('frontend/src/pages/Home.tsx',"import {Card} from '../components/Card';\nimport './Home.css';")];
  assert.deepEqual(affectedPaths(failing('/version'),files),[SERVICE,'backend/app/api/routes.py']);
  assert.deepEqual(repairContext(files,['frontend/src/pages/Home.tsx']).paths,['frontend/src/pages/Home.tsx','frontend/src/lib/contracts.ts','frontend/src/lib/api.ts','frontend/src/components/Card.tsx']);
  assert.match(failureSummary(NAME,failing('/version')),/^Independent value assertion failed: \/version\. POST \/api\/tasks\/export/);
  assert.ok(sameFailure('id 0f8fad5b-d9cb-469f-a165-70867728950e at 12:01','id 7c9e6679-7425-40de-944b-e07fc1f90ae7 at 12:09'));assert.ok(!sameFailure('/version is wrong','/total is wrong'));
});

test('a Python checker that does not answer never counts as a mistake in the source',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'forgeweb-python-')),counter=join(directory,'calls.txt'),script=join(directory,'python.mjs');
  try{
    // Fails on the first call and answers "no problems" on the second one, like a waking WSL.
    await writeFile(script,`import fs from 'node:fs';const calls=fs.existsSync(${JSON.stringify(counter)})?1:0;fs.writeFileSync(${JSON.stringify(counter)},'x');if(!calls)process.exit(1);process.stdin.resume();process.stdin.on('end',()=>console.log('[]'));`);
    const file={path:SERVICE,content:'VALUE = 1\n',digest:'',requirementIds:[]} as GeneratedFile;
    const slow=await validatePythonSyntax([file],`"${process.execPath}" "${script}"`);
    assert.equal(slow.status,'passed',slow.evidence);
    const missing=await validatePythonSyntax([file],join(directory,'no-python-here'));
    assert.equal(missing.status,'failed');assert.ok(pythonCheckerUnavailable(missing.evidence),missing.evidence);
    assert.ok(!pythonCheckerUnavailable('backend/app/main.py:3: invalid Python syntax: unexpected indent'));
  }finally{await rm(directory,{recursive:true,force:true});}
});
