import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sourceClassNames,stylesheetClassNames,undefinedClassIssues} from '../generation/style-coverage.ts';
import {generateFrontendPages} from '../generation/page-generation.ts';
import {GenerationEvidence} from '../providers/generation-evidence.ts';
import type {MasterSpecification} from '../domain.ts';
import {frontendFileFixture} from './fixtures/frontend-files.ts';

const STYLES='frontend/src/styles.css',SHELL='frontend/src/components/Shell.tsx';
// Shape of the TaskPulse Flow stylesheet: classes, a URL and comments that must not count.
const css=`/* .commented-out {} */
:root{--primary:#0d9488}
.app-layout{display:grid}.brand-navbar{background:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'/>")}
.nav-tab.active,.nav-tab:hover{color:var(--primary)}
.btn{padding:.5rem 1rem;transition:opacity .2s}.btn-primary{background:var(--primary)}
.badge-priority-high{color:#e11d48}
@media (max-width:640px){.nav-center{display:none}}`;

test('stylesheet classes come from selectors, not comments, URLs or numbers',()=>{
  assert.deepEqual(stylesheetClassNames(css).sort(),['active','app-layout','badge-priority-high','brand-navbar','btn','btn-primary','nav-center','nav-tab']);
});

test('only whole static class names in className are judged',()=>{
  const source=`export function Shell({activeTab,task,errors,cls}:any){
    const local='not-in-classname';
    return <div className="app-layout  unknown-shell">
      <nav className={\`nav-tab \${activeTab==='tasks'?'active':''}\`}>x</nav>
      <span className={\`badge-priority \${priorityClass(task.priority)}\`}/>
      <span className={\`status-pill status-\${task.status.toLowerCase()}\`}/>
      <span className={\`priority-\${task.priority}-chip\`}/>
      <input className={'form-input '+(errors.title?'has-error':'')}/>
      <b className={errors.title&&'field-error'}/>
      <i className={cls??'fallback-icon'}/>
      <p className={['btn',errors.x?'btn-danger':null].filter(Boolean).join(' ')}/>
      <p className={['joined','word'].join('')}/>
      <p className={cls}/><p className={styles.card}/><p className={helper('not-a-class')}/>
    </div>}`;
  assert.deepEqual(sourceClassNames(source).sort(),['active','app-layout','badge-priority','btn','btn-danger','fallback-icon','field-error','form-input','has-error','nav-tab','status-pill','unknown-shell']);
  assert.deepEqual(sourceClassNames('export const Broken=(<div className="x"'),[],'unparseable source is left to the parse check');
});

test('undefined classes are reported per file; Tailwind or imported CSS is not judged',()=>{
  const shell={path:SHELL,content:'export const Shell=()=><header className="brand-navbar app-header"><span className="sr-only">Menu</span></header>;'};
  const [issue,...rest]=undefinedClassIssues([{path:STYLES,content:css},shell],SHELL);
  assert.equal(rest.length,0);
  assert.match(issue,/^frontend\/src\/components\/Shell\.tsx: className uses 2 classes that frontend\/src\/styles\.css does not define: app-header, sr-only\./);
  assert.deepEqual(undefinedClassIssues([{path:STYLES,content:css+'.app-header{}.sr-only{}'},shell],SHELL),[]);
  assert.deepEqual(undefinedClassIssues([{path:STYLES,content:css},{path:'frontend/src/components/Shell.css',content:'.app-header{}.sr-only{}'},shell],SHELL),[],'other generated stylesheets count');
  assert.deepEqual(undefinedClassIssues([{path:STYLES,content:'@tailwind base;\n@tailwind utilities;'},shell],SHELL),[]);
  assert.deepEqual(undefinedClassIssues([{path:STYLES,content:'@import "./theme.css";'+css},shell],SHELL),[]);
  assert.deepEqual(undefinedClassIssues([shell],SHELL),[],'nothing to compare before styles.css exists');
});

const spec={projectId:'project_style',productName:'TaskPulse Fixture',prompt:'Build a task app',requirements:[{id:'REQ-001',title:'Tasks',description:'Manage tasks',priority:'P0'}],roles:[],entities:[],
  architecture:{frontend:{pages:['Dashboard'],components:[],visualDirection:'clean'},backend:{modules:[]},data:{rules:[]},security:[]}} as unknown as MasterSpecification;
const body=(path:string,shell:string)=>path===SHELL?shell:frontendFileFixture(path,['frontend/src/pages/Page1_Dashboard.tsx'],'TaskPulse Fixture');
const shellWith=(markup:string)=>`import type {ShellProps} from '../lib/view-contract';\nexport default function Shell({onOpen}: ShellProps){return ${markup};}`;
const respond=(path:string,shell:string)=>({files:[{path,content:body(path,shell),requirementIds:['REQ-001']}]});

test('a generated file with undefined classes is retried once with the class list and the exact names',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'style-coverage-'));
  try{
    const prompts:Record<string,string[]>={};
    const shells=[shellWith('<header className="app-header brand-navbar"><nav className="app-nav active">Tasks</nav></header>'),shellWith('<header className="app-header" style={{gap:8}}><nav className="app-nav active">Tasks</nav></header>')];
    const result=await generateFrontendPages(spec,async(prompt,path)=>{(prompts[path]??=[]).push(prompt);return respond(path,shells[(prompts[path].length-1)%2]);},new GenerationEvidence(dir));
    assert.equal(prompts[SHELL].length,2,'one retry of Shell.tsx only');
    assert.match(prompts[SHELL][0],/STYLESHEET: frontend\/src\/styles\.css is written at the same time and defines exactly these classes[\s\S]*app-nav-item \(one navigation button\)/);
    assert.match(prompts[SHELL][1],/THE PREVIOUS frontend\/src\/components\/Shell\.tsx WAS REJECTED: .*does not define: brand-navbar\./);
    assert.match(prompts[STYLES][0],/use ONLY the class names below[\s\S]*app-nav-item \(one navigation button\)/);
    assert.ok(Object.entries(prompts).every(([path,list])=>path===SHELL||list.length===1),'accepted files are not requested again');
    assert.equal(result.files.find(file=>file.path===SHELL)?.content,shells[1]);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('a third response with undefined classes stops the build as resumable, before later files are paid for',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'style-coverage-stop-'));
  try{
    const seen:string[]=[];
    await assert.rejects(generateFrontendPages(spec,async(_prompt,path)=>{seen.push(path);return respond(path,shellWith('<header className="brand-navbar">x</header>'));},new GenerationEvidence(dir)),
      (error:{code?:string;message?:string})=>error.code==='MODEL_FRONTEND_FILE_INVALID'&&/Shell\.tsx was rejected 3 times .*brand-navbar/.test(error.message??'')&&/retry resumes here/.test(error.message??''));
    assert.deepEqual(seen.filter(path=>path===SHELL).length,3);
    assert.ok(!seen.some(path=>path.includes('/pages/')),'no page is requested after Shell.tsx fails');
  }finally{await rm(dir,{recursive:true,force:true});}
});
