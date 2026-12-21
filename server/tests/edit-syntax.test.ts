import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {healStringLineBreaks,inlineScriptIssues} from '../generation/source-syntax.ts';
import {applyEditPatch,editPrompt} from '../generation/project-edit.ts';
import {frontendSourceIssues} from '../generation/frontend-quality.ts';
import {JsonStore} from '../store.ts';
import {BuildWorkflow} from '../workflow.ts';
import {ProjectWorkspaceService} from '../project-workspace.ts';
import type {ApplicationGenerationProvider} from '../providers/generation-provider.ts';

// Offline: the editor is a local function; no model request is made.
const PAGE='frontend/src/pages/Page.tsx';
const file=(path:string,content:string)=>({path,content,digest:'x',requirementIds:[]});

test('a source \\n that arrives as a real line break inside a string is written back, as in the live CSV edit',()=>{
  const files=[file(PAGE,'export function Page(){\n  // here\n  return <main/>;\n}')];
  // JSON with the newline escaped once, exactly what a model sends by mistake.
  const patch=JSON.parse(`{"status":"edited","message":"","edits":[{"path":"${PAGE}","before":"  // here","after":"  const csv = [rows.join(\\"\\n\\"), '\\r\\n'].join('');"}]}`);
  const result=applyEditPatch(files,patch,[]).files[0];
  assert.match(result.content,/rows\.join\("\\n"\), '\\n'\]/);
  assert.notEqual(result.digest,'x');
  assert.deepEqual(frontendSourceIssues([result]).filter(issue=>issue.startsWith(PAGE)),[]);
});

test('valid source and other syntax errors are left exactly as they are',()=>{
  const valid='const a = `one\ntwo`;\nconst b = <p title="one\ntwo">it\'s\nfine</p>;\n// don\'t\n';
  assert.equal(healStringLineBreaks(PAGE,valid),valid);
  for(const broken of ['const a = "x\nconst b = (;\n','export function (){\n'])assert.equal(healStringLineBreaks(PAGE,broken),broken);
  assert.equal(healStringLineBreaks('backend/app/main.py','x = "a\n"'),'x = "a\n"');
});

test('preview scripts are healed and checked; data blocks and external scripts are ignored',()=>{
  const preview='frontend/preview.html',html=(script:string)=>`<main>a "quoted\ntext"</main><script>${script}</script><script type="application/json">{"a":1}</script>`;
  assert.equal(healStringLineBreaks(preview,html("const csv = rows.join('\n');")),html("const csv = rows.join('\\n');"));
  assert.deepEqual(inlineScriptIssues(preview,html('const ok = 1;')),[]);
  assert.match(inlineScriptIssues(preview,html('const ok = 1;\nfunction (')).join(),/^frontend\/preview\.html: inline script could not be parsed\. .* at: function \($/);
});

test('syntax errors name the line and a mismatched replacement names the file and text',()=>{
  const issue=frontendSourceIssues([file(PAGE,'export function Page(){\n  const broken = (;\n}')]).find(item=>item.includes('could not be parsed'))!;
  assert.match(issue,/^frontend\/src\/pages\/Page\.tsx: frontend JSX could not be parsed\. .*\(2:\d+\) at: const broken = \(;$/);
  assert.throws(()=>applyEditPatch([file(PAGE,'a a')],{status:'edited',message:'',edits:[{path:PAGE,before:'a',after:'b'}]},[]),/Page\.tsx: before matches 2 places instead of exactly one: "a"/);
  const prompt=editPrompt({productName:'x',requirements:[],architecture:{backend:{routes:[]}}} as never,{prompt:'x',files:[],context:{paths:[],snippets:[]}});
  assert.ok(prompt.includes('such as \\n inside a quoted string as \\\\n in the JSON'));
});

test('a mismatched replacement is corrected with the exact reason, within the same attempt limit',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'edit-syntax-'));const store=new JsonStore(dir);await store.initialize();
  try{
    const workflow=new BuildWorkflow(store,0,undefined,undefined,true);const build=await workflow.create('Build a client portal for project tracking.');
    const wait=async(status:string)=>{for(let i=0;i<2000;i++){const view=workflow.get(build.id);if(view.status===status)return;if(view.status==='failed')throw new Error(view.error?.message);await new Promise(resolve=>setTimeout(resolve,5));}throw new Error('Timeout');};
    await wait('awaiting_confirmation');await workflow.confirm(build.id);await wait('completed');
    const prompts:string[]=[];let mismatches=1;
    const editor={edit:async(_spec:unknown,request:{prompt:string;files:Array<{path:string;content:string}>})=>{prompts.push(request.prompt);const preview=request.files.find(item=>item.path==='frontend/preview.html')!.content;return {status:'edited',message:'',edits:[{path:'frontend/preview.html',before:mismatches-->0?'not in the file':preview,after:`${preview}<!-- done -->`}]};}} as unknown as ApplicationGenerationProvider;
    const service=new ProjectWorkspaceService(store,editor);service.setCompiler(async()=>({id:'compile',name:'Compile',status:'passed',evidence:'fixture'}));
    const saved=await service.edit(build.projectId,'Change the preview wording.');
    assert.equal(saved.workspace.currentVersion!.versionNumber,2);assert.equal(prompts.length,2);
    assert.match(prompts[1],/previous edits were rejected and nothing changed: .*preview\.html: before matches 0 places.*"not in the file"/);
    // A mismatch that is never corrected stops; it does not loop.
    prompts.length=0;mismatches=99;
    await assert.rejects(service.edit(build.projectId,'Change the preview wording again.'),{code:'EDIT_STALE_PATCH'});
    assert.equal(prompts.length,2);assert.equal(service.get(build.projectId).currentVersion!.versionNumber,2);
  }finally{store.close();await rm(dir,{recursive:true,force:true});}
});
