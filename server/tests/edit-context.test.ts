import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EDIT_CONTEXT_CHARACTERS,selectEditContext} from '../generation/edit-context.ts';
import {digest} from '../lib.ts';
import {JsonStore} from '../store.ts';
import {BuildWorkflow} from '../workflow.ts';
import {ProjectWorkspaceService} from '../project-workspace.ts';
import type {ApplicationGenerationProvider} from '../providers/generation-provider.ts';

const file=(path:string,content:string)=>({path,content,digest:digest(content),requirementIds:['REQ-001']});
// A small task app with the same layout as TaskPulse Flow.
const project=()=>[
  file('frontend/src/App.tsx',"import {Shell} from './components/Shell';\nimport {TasksPage} from './pages/Page1_TasksPage';\nimport {ActivityDrawer} from './pages/Page2_ActivityDrawer';\nexport default function App(){return <Shell><TasksPage/><ActivityDrawer/></Shell>;}"),
  file('frontend/src/components/Shell.tsx','export function Shell({children}:{children:unknown}){return <div><header className="app-header">TaskPulse</header><main>{children as never}</main></div>;}'),
  file('frontend/src/pages/Page1_TasksPage.tsx',"import {listTasks,type Task} from '../lib/api';\nexport function TasksPage(){const [tasks]=useTasks(listTasks);return <table aria-label=\"Task list\">{tasks.map((task:Task)=><tr key={task.id}><td>{task.title}</td></tr>)}</table>;}"),
  file('frontend/src/pages/Page2_ActivityDrawer.tsx',"export function ActivityDrawer(){return <aside aria-label=\"Activity\">Recent activity entries</aside>;}"),
  file('frontend/src/lib/api.ts',"import {contractRoute0} from './contracts';\nexport type Task={id:number;title:string};\nexport const listTasks=()=>contractRoute0({},undefined);"),
  file('frontend/src/lib/contracts.ts',"export const contractRoute0=(params:object,body:unknown)=>fetch('/api/tasks');"),
  file('frontend/src/styles.css','.app-header{background:#fff}'),
  file('frontend/preview.html','<!doctype html><html><body><header>TaskPulse</header><main>Task list preview</main></body></html>'),
  file('backend/app/api/routes.py',"from fastapi import APIRouter\nfrom app.services.application_service import service\nrouter = APIRouter()\n@router.get('/api/tasks')\ndef list_tasks():\n    return service.list_tasks()\n"),
  file('backend/app/services/application_service.py',"class TaskService:\n    def list_tasks(self):\n        return []\n    def create_task(self, title):\n        if not title.strip():\n            raise ValueError('blank title')\nservice = TaskService()\n"),
  file('backend/app/main.py',"from fastapi import FastAPI\nfrom app.api.routes import router\napp = FastAPI()\napp.include_router(router)\n"),
  file('.env','GEMINI_API_KEY=not-sent'),
];

test('without Graphify, the best-matching file, its code-map neighbours and the preview are sent whole',()=>{
  const files=project(),context=selectEditContext(files,'Add CSV export of the task list');
  assert.equal(context.paths[0],'frontend/src/pages/Page1_TasksPage.tsx','the task list page matches by name and content');
  assert.equal(context.paths[1],'frontend/preview.html','a frontend edit must also change the preview');
  assert.ok(context.paths.includes('frontend/src/lib/api.ts'),'imported by the page');
  assert.ok(context.paths.includes('frontend/src/App.tsx'),'imports the page');
  assert.ok(!context.paths.includes('frontend/src/pages/Page2_ActivityDrawer.tsx'));
  assert.ok(!context.paths.includes('.env'));
  for(const snippet of context.snippets)assert.equal(snippet.content,files.find(item=>item.path===snippet.path)!.content,`${snippet.path} is sent whole`);
  assert.equal(context.characters,context.snippets.reduce((sum,snippet)=>sum+snippet.content.length,0));
  assert.equal(EDIT_CONTEXT_CHARACTERS,120_000);
});

test('the export keyword does not count as a match; with no match the React entry and its imports are sent',()=>{
  const context=selectEditContext(project(),'Add CSV export');
  assert.equal(context.paths[0],'frontend/src/App.tsx');
  assert.deepEqual(context.paths.slice(1,3),['frontend/preview.html','frontend/src/components/Shell.tsx']);
});

test('named files take priority; the preview is added only for frontend files',()=>{
  assert.deepEqual(selectEditContext(project(),'Fix backend/app/api/routes.py so the task list is sorted').paths,['backend/app/api/routes.py']);
  assert.deepEqual(selectEditContext(project(),'Add a CSV button to frontend/src/components/Shell.tsx').paths,['frontend/src/components/Shell.tsx','frontend/preview.html']);
});

test('a request about the backend selects backend files only, and a visual request starts with the stylesheet',()=>{
  const backend=selectEditContext(project(),'Reject a blank task title in the backend');
  assert.equal(backend.paths[0],'backend/app/services/application_service.py');
  assert.ok(backend.paths.every(path=>path.startsWith('backend/')),backend.paths.join());
  const visual=selectEditContext(project(),'Change the header background colour to dark blue');
  assert.deepEqual(visual.paths.slice(0,2),['frontend/src/styles.css','frontend/preview.html']);
  assert.ok(visual.paths.includes('frontend/src/components/Shell.tsx'),'the header lives in the shell');
});

test('a ready Graphify index keeps its selection; without matching symbols static matching is used',()=>{
  const graph={nodesData:[{id:'drawer',label:'ActivityDrawer',source_file:'frontend/src/pages/Page2_ActivityDrawer.tsx'}],linksData:[]};
  assert.deepEqual(selectEditContext(project(),'Add CSV export to the ActivityDrawer',graph).paths,['frontend/src/pages/Page2_ActivityDrawer.tsx','frontend/preview.html']);
  assert.equal(selectEditContext(project(),'Add CSV export of the task list',{nodesData:[],linksData:[]}).paths[0],'frontend/src/pages/Page1_TasksPage.tsx');
});

test('the budget sends whole files only, except the best match and the preview, whose space is kept',()=>{
  const files=project().map(item=>item.path==='frontend/src/pages/Page1_TasksPage.tsx'?{...item,content:item.content+'\n// task list '.repeat(200)}:item);
  const page=files.find(item=>item.path==='frontend/src/pages/Page1_TasksPage.tsx')!,preview=files.find(item=>item.path==='frontend/preview.html')!;
  const tight=selectEditContext(files,'Add CSV export of the task list',undefined,1000);
  assert.deepEqual(tight.paths,['frontend/src/pages/Page1_TasksPage.tsx','frontend/preview.html']);
  assert.equal(tight.snippets[0].content,page.content.slice(0,1000-preview.content.length),'the page is shortened to leave room for the preview');
  assert.equal(tight.snippets[1].content,preview.content);
  assert.equal(tight.characters,1000);
  // Room for the page, the preview and the 143-character api.ts, but not the 237-character App.tsx.
  const roomy=selectEditContext(files,'Add CSV export of the task list',undefined,page.content.length+preview.content.length+160);
  assert.ok(roomy.paths.includes('frontend/src/lib/api.ts')&&!roomy.paths.includes('frontend/src/App.tsx'),roomy.paths.join());
  assert.ok(roomy.snippets.every(snippet=>snippet.content===files.find(item=>item.path===snippet.path)!.content));
});

test('an AI edit sends the selected files whole to the editor',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'edit-context-'));const store=new JsonStore(dir);await store.initialize();
  try{
    const workflow=new BuildWorkflow(store,0,undefined,undefined,true);const build=await workflow.create('Build a client portal for project tracking.');
    const wait=async(status:string)=>{for(let i=0;i<2000;i++){const view=workflow.get(build.id);if(view.status===status)return;if(view.status==='failed')throw new Error(view.error?.message);await new Promise(r=>setTimeout(r,5));}throw new Error('Timeout');};
    await wait('awaiting_confirmation');await workflow.confirm(build.id);await wait('completed');
    const requests:Array<{paths:string[];snippets:Array<{path:string;content:string}>}>=[];
    const editor={edit:async(_spec:unknown,request:{context:{paths:string[];snippets:Array<{path:string;content:string}>}})=>{requests.push(request.context);return {status:'needs_context',message:'fixture',edits:[]};}} as unknown as ApplicationGenerationProvider;
    const service=new ProjectWorkspaceService(store,editor);service.setCompiler(async()=>({id:'compile',name:'Compile',status:'passed',evidence:'fixture'}));
    service.graphify.ensure=async()=>({status:'warning',message:'Graphify is not installed',sourceHash:'x',nodesData:[],linksData:[]});
    const files=service.get(build.projectId).files;
    await assert.rejects(service.edit(build.projectId,'Add CSV export of the project list in frontend/src/App.tsx'),{code:'EDIT_NEEDS_CONTEXT'});
    assert.deepEqual(requests[0].paths,['frontend/src/App.tsx','frontend/preview.html']);
    for(const snippet of requests[0].snippets)assert.equal(snippet.content,files.find(item=>item.path===snippet.path)!.content);
  }finally{store.close();await rm(dir,{recursive:true,force:true});}
});

test('the edit prompt states the preview rule and lists the classes the stylesheet defines',async()=>{
  const {editPrompt}=await import('../generation/project-edit.ts');
  const files=project(),spec={productName:'TaskPulse',requirements:[],architecture:{backend:{routes:[]}}} as never;
  const prompt=editPrompt(spec,{prompt:'Add CSV export',files,context:{paths:[],snippets:[]}});
  assert.match(prompt,/a frontend change without a preview change is rejected/);
  assert.match(prompt,/defines only these CSS classes: app-header\./);
});

test('an edit may not add undefined classes, but gaps the project already had are not held against it',async()=>{
  const {addedUndefinedClassIssues}=await import('../generation/style-coverage.ts');
  const styles='frontend/src/styles.css',page='frontend/src/pages/Page.tsx';
  const view=(classes:string)=>({path:page,content:`export function Page(){return <main className="${classes}"/>;}`});
  const before=[{path:styles,content:'.button{color:red}'},view('button old-gap')];
  assert.deepEqual(addedUndefinedClassIssues(before,[before[0],view('button old-gap')],[page]),[]);
  assert.match(addedUndefinedClassIssues(before,[before[0],view('button old-gap export-button')],[page]).join(),/Page\.tsx: .*does not define: export-button\./);
  assert.deepEqual(addedUndefinedClassIssues(before,[{path:styles,content:'.button{color:red}.export-button{color:blue}'},view('button old-gap export-button')],[page]),[]);
  assert.match(addedUndefinedClassIssues(before,[{path:styles,content:'.other{color:red}'},view('button old-gap')],[page]).join(),/define: button\./,'removing a rule still in use is a new gap');
});

test('a request with two parts that names both layers gets the files for each part, as in the failed live edit',()=>{
  const files=[...project(),file('frontend/src/pages/Page3_Search.tsx','export function Search(){return <label>Search task text<input/></label>;}')];
  const {paths}=selectEditContext(files,'Fix the task search: the page sends "q" but the backend reads "query". Also make the sidebar\'s New Task button fit inside the sidebar on desktop.');
  for(const expected of ['frontend/src/pages/Page3_Search.tsx','backend/app/api/routes.py','frontend/src/components/Shell.tsx','frontend/src/styles.css','frontend/preview.html'])assert.ok(paths.includes(expected),`${expected} in ${paths.join()}`);
});

test('files the editor names as missing are sent once, then the edit is applied',async()=>{
  const {missingContextPaths}=await import('../generation/edit-context.ts');
  const files=project(),sent={snippets:[{path:'frontend/src/App.tsx',content:files[0].content},{path:'frontend/src/styles.css',content:'shortened'}]};
  assert.deepEqual(missingContextPaths(files,"Need 'frontend/src/styles.css', frontend/src/App.tsx, frontend/src/None.tsx and .env",sent),['frontend/src/styles.css'],'unknown and already sent files are not asked for again');
  const dir=await mkdtemp(join(tmpdir(),'edit-missing-'));const store=new JsonStore(dir);await store.initialize();
  try{
    const workflow=new BuildWorkflow(store,0,undefined,undefined,true);const build=await workflow.create('Build a client portal for project tracking.');
    const wait=async(status:string)=>{for(let i=0;i<2000;i++){const view=workflow.get(build.id);if(view.status===status)return;if(view.status==='failed')throw new Error(view.error?.message);await new Promise(r=>setTimeout(r,5));}throw new Error('Timeout');};
    await wait('awaiting_confirmation');await workflow.confirm(build.id);await wait('completed');
    const sentPaths:string[][]=[];let always=false;
    const editor={edit:async(_spec:unknown,request:{files:Array<{path:string;content:string}>;context:{paths:string[]}})=>{
      sentPaths.push(request.context.paths);
      if(always||sentPaths.length===1)return {status:'needs_context',message:"The source for 'frontend/src/main.tsx' was not provided.",edits:[]};
      const preview=request.files.find(item=>item.path==='frontend/preview.html')!.content;return {status:'edited',message:'',edits:[{path:'frontend/preview.html',before:preview,after:`${preview}<!-- done -->`}]};
    }} as unknown as ApplicationGenerationProvider;
    const service=new ProjectWorkspaceService(store,editor);service.setCompiler(async()=>({id:'compile',name:'Compile',status:'passed',evidence:'fixture'}));
    const prompt='Change frontend/src/App.tsx wording';
    const saved=await service.edit(build.projectId,prompt);
    assert.equal(saved.workspace.currentVersion!.versionNumber,2);assert.equal(sentPaths.length,2);
    assert.ok(!sentPaths[0].includes('frontend/src/main.tsx'));assert.equal(sentPaths[1][0],'frontend/src/main.tsx');assert.ok(sentPaths[1].includes('frontend/src/App.tsx'),'the first files are kept');
    always=true;sentPaths.length=0;
    await assert.rejects(service.edit(build.projectId,prompt),{code:'EDIT_NEEDS_CONTEXT'});assert.equal(sentPaths.length,2,'it does not keep asking');
  }finally{store.close();await rm(dir,{recursive:true,force:true});}
});
