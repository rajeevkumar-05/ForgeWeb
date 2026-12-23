import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {GeneratedFile} from '../domain.ts';
import {productRename,renameProduct,writtenLike} from '../generation/product-rename.ts';
import {applyEditPatch,type EditPatch} from '../generation/project-edit.ts';
import {ProjectWorkspaceService} from '../project-workspace.ts';
import type {ApplicationGenerationProvider} from '../providers/generation-provider.ts';
import {JsonStore} from '../store.ts';
import {BuildWorkflow} from '../workflow.ts';

test('a request that only renames the application is recognised, everything else goes to the editor',()=>{
  for(const [prompt,name] of [
    ['replace classtrack with studenttrack','StudentTrack'],['Replace ClassTrack with StudentTrack.','StudentTrack'],['rename the app to Student Hub','Student Hub'],
    ['Please change the app name from "Class Track" to "EduBook 2"','EduBook 2'],['change the name of the website to edu hub','Edu Hub'],['rename class-track as CLASSBOOK everywhere','CLASSBOOK'],['replace classtrack with studenttrack only','StudentTrack'],['Rename ClassTrack to Task Desk everywhere, please.','Task Desk'],
    ['replace classtrack with studenttrack and make the header blue',undefined],['replace the save button with a submit button',undefined],['rename the Students page to Learners',undefined],
    ['change the app to dark mode',undefined],['replace ClassTrack with ClassTrack',undefined],["rename ClassTrack to O'Brien",undefined],['change ClassTrack color to red',undefined],
  ] as const)assert.equal(productRename(prompt,'ClassTrack'),name,prompt);
  assert.equal(productRename('rename Notes to Memos','Notes'),undefined,'an ordinary word may also be a heading or a type');
  for(const [present,typed,written] of [['ClassTrack','classbook','ClassBook'],['SpendWise','moneywise','MoneyWise'],['VerveTask Studio','fun studio','Fun Studio'],['ClassTrack','iLearn','iLearn'],['spendwise','moneywise','moneywise']])assert.equal(writtenLike(present,typed),written);
});

const file=(path:string,content:string)=>({path,content,digest:'',requirementIds:['REQ-001']}) as GeneratedFile;
test('only the shown name changes, not identifiers, packages, paths or tested answers',()=>{
  const files=[file('index.html','<title>ClassTrack</title>'),file('frontend/src/App.tsx',"import {ClassTrackLogo} from './ClassTrackLogo';\nconst key='ClassTrack_theme',link='https://x.test/ClassTrack';\nexport default ()=><b title=\"CLASSTRACK\">ClassTrack’s list • ClassTrack</b>;"),file('package.json','{"name":"classtrack-frontend"}'),file('backend/app/main.py','title="ClassTrack API"'),file('shared/application-schema.json','{}')];
  const result=renameProduct(files,'ClassTrack','StudentTrack'),content=(path:string)=>result.files.find(item=>item.path===path)!.content;
  assert.equal(content('index.html'),'<title>StudentTrack</title>');assert.equal(result.places,5);
  assert.equal(content('frontend/src/App.tsx'),"import {ClassTrackLogo} from './ClassTrackLogo';\nconst key='ClassTrack_theme',link='https://x.test/ClassTrack';\nexport default ()=><b title=\"STUDENTTRACK\">StudentTrack’s list • StudentTrack</b>;");
  assert.equal(content('package.json'),files[2].content);assert.deepEqual(result.modifiedFiles,['index.html','frontend/src/App.tsx','backend/app/main.py']);
  const tested=renameProduct([...files.slice(0,4),file('shared/application-schema.json','{"equals":"ClassTrack"}')],'ClassTrack','StudentTrack');
  assert.deepEqual(tested.modifiedFiles,['index.html','frontend/src/App.tsx'],'the backend keeps an answer that the contract tests');
});

test('index.html accepts a new title but keeps what starts the page',()=>{
  const html='<!doctype html><html><head><title>Old</title></head><body><div id="root"></div><script type="module" src="/frontend/src/main.tsx"></script></body></html>';
  const change=(before:string,after:string,path='index.html')=>applyEditPatch([file('index.html',html),file('package.json','{"name":"x"}')],{status:'edited',message:'',edits:[{path,before,after}]},[]).files[0].content;
  assert.match(change('<title>Old</title>','<title>New</title>'),/<title>New<\/title>/);
  assert.throws(()=>change('<title>Old</title>','<title>New</title><script src="https://x.test/a.js"></script>'),/scripts, links and root element stay/);
  assert.throws(()=>change('id="root"','id="app"'),/scripts, links and root element stay/);
  assert.throws(()=>change('"x"','"y"','package.json'),/cannot be edited \(package\.json\)\. Only these files can be edited: .*index\.html/);
});

test('a rename needs no AI request and can be restored; a refused AI change is asked for again with the reason',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'product-rename-')),store=new JsonStore(directory);await store.initialize();
  try{
    const workflow=new BuildWorkflow(store,0,undefined,undefined,true),build=await workflow.create('Build a client portal called ClientDesk for project tracking.');
    const wait=async(status:string)=>{for(let i=0;i<2000;i++){const view=workflow.get(build.id);if(view.status===status)return;if(view.status==='failed')throw new Error(view.error?.message);await new Promise(resolve=>setTimeout(resolve,5));}throw new Error('Timeout');};
    await wait('awaiting_confirmation');await workflow.confirm(build.id);await wait('completed');
    const prompts:string[]=[],answers:Array<(preview:string)=>EditPatch>=[];
    const editor={edit:async(_spec:unknown,request:{prompt:string;files:GeneratedFile[]})=>{prompts.push(request.prompt);return answers.shift()!(request.files.find(item=>item.path==='frontend/preview.html')!.content);}} as unknown as ApplicationGenerationProvider;
    const service=new ProjectWorkspaceService(store,editor);let compiled=0;service.setCompiler(async()=>{compiled++;return {id:'compile',name:'Compile',status:'passed',evidence:'fixture'};});
    const before=service.get(build.projectId),old=before.specification!.productName;
    await store.mutate(state=>{state.specifications[before.project.currentSpecificationId!].productName='ClientDesk';state.projects[build.projectId].name='ClientDesk';for(const item of Object.values(state.versionFiles[before.currentVersion!.id]))item.content=item.content.replaceAll(old,'ClientDesk');});
    const renamed=await service.edit(build.projectId,'replace clientdesk with customerdesk');
    assert.equal(prompts.length,0,'nothing was paid for');assert.equal(compiled,1,'the renamed application is still checked');
    assert.equal(renamed.workspace.project.name,'CustomerDesk');assert.equal(renamed.workspace.specification!.productName,'CustomerDesk');assert.match(renamed.phases.join(),/Renamed ClientDesk to CustomerDesk without an AI request/);
    assert.ok(renamed.modifiedFiles.includes('index.html'));assert.ok(!renamed.workspace.files.some(item=>/\bClientDesk\b/.test(item.content)&&item.path!=='package.json'));
    const first=await service.restore(build.projectId,before.currentVersion!.id);assert.equal(first.project.name,'ClientDesk');
    assert.equal((await service.restore(build.projectId,renamed.workspace.currentVersion!.id)).project.name,'CustomerDesk');

    // The live case: the editor also wanted a file it may not change.
    const wording=(preview:string):EditPatch=>({status:'edited',message:'',edits:[{path:'frontend/preview.html',before:preview,after:`${preview}<!-- wording -->`}]});
    answers.push(preview=>({...wording(preview),edits:[...wording(preview).edits,{path:'package.json',before:'"name"',after:'"title"'}]}),wording);
    const saved=await service.edit(build.projectId,'Change the welcome wording.');
    assert.equal(saved.workspace.currentVersion!.versionNumber,3);assert.equal(prompts.length,2);assert.match(prompts[1],/rejected and nothing changed: .*cannot be edited \(package\.json\)/);
    // A frontend change without its preview used to end here as well.
    prompts.length=0;const source=saved.workspace.files.find(item=>item.path==='frontend/src/App.tsx')!.content;
    answers.push(()=>({status:'edited',message:'',edits:[{path:'frontend/src/App.tsx',before:source,after:`${source}\n// wording\n`}]}),preview=>({status:'edited',message:'',edits:[{path:'frontend/src/App.tsx',before:source,after:`${source}\n// wording\n`},...wording(preview).edits]}));
    assert.equal((await service.edit(build.projectId,'Change the page wording once more.')).workspace.currentVersion!.versionNumber,4);assert.match(prompts[1],/must update the self-contained preview too/);
    // A question is for the user, and the same refusal is not paid for again and again.
    prompts.length=0;answers.push(()=>({status:'needs_context',message:'Which text do you mean?',edits:[]}));
    await assert.rejects(service.edit(build.projectId,'Change the text.'),/Which text do you mean/);assert.equal(prompts.length,1);
    prompts.length=0;for(let index=0;index<5;index++)answers.push(()=>({status:'edited',message:'',edits:[{path:'package.json',before:'"name"',after:'"title"'}]}));
    await assert.rejects(service.edit(build.projectId,'Change the package wording.'),{code:'EDIT_INVALID_PATCH'});assert.equal(prompts.length,2);
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});
