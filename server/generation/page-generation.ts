import {parse} from '@babel/parser';
import {ApiError,digest} from '../lib.ts';
import type {MasterSpecification} from '../domain.ts';
import {GenerationEvidence} from '../providers/generation-evidence.ts';
import {frontendImplementationPrompt,FORGEWEB_MASTER_GENERATION_PROMPT} from './master-prompt.ts';
import {fileDependencyContext} from './file-context.ts';
import {generateSchemaStage} from './schema-stage.ts';
import {frontendSourceIssues} from './frontend-quality.ts';
import {definedStylesheetClasses,undefinedClassIssues} from './style-coverage.ts';
import {frontendToolchainIssues} from './frontend-toolchain.ts';
import {schemaClientIssues} from './schema-client-check.ts';
import {frontendStyleSupport} from './style-support.ts';
import {hasLightCreamSurface,requestsLightCream,reusesLegacyWorkspace} from './design-diversity.ts';
type File={path:string;content:string;requirementIds:string[]};
/** Corrections of one file before the build stops as resumable. */
const MAX_FILE_REPAIRS=2;
type Request=(prompt:string,path:string,budget:number)=>Promise<{files:File[]}>;
// Source paths ("src/pages/DashboardPage.tsx", "TaskList.tsx") and route paths ("/tasks/:id")
// that planners attach to page names. "Tasks/Projects" and "../Home" are not matched.
const PAGE_NAME_PATHS=/(?:[\w.-]+[\\/])+[\w.-]+\.[jt]sx?\b|\b[\w-]+\.[jt]sx\b|(?<![\w.])\/[\w/:{}.-]*/gi;
/** Component name for an approved page: its words without attached file or route paths. */
function pageComponentName(name:string):string{
 const clean=(value:string)=>value.replace(/[^a-z0-9]/gi,'').slice(0,40);
 const words=clean(name.replace(PAGE_NAME_PATHS,' '));
 if(words)return words;
 // The name is only a path: use its file name without the extension.
 const last=name.match(PAGE_NAME_PATHS)?.at(-1)?.split(/[\\/]/).filter(Boolean).at(-1)?.replace(/\.[jt]sx?$/i,'')??'';
 return clean(last)||'View';
}
export function frontendPagePaths(spec:MasterSpecification):string[]{
 const pages=spec.architecture.frontend.pages;
 if(!pages.length||pages.length>12)throw new ApiError(422,'FRONTEND_PAGE_LIMIT','Approve between one and twelve frontend pages before generation.');
 return pages.map((name,index)=>`frontend/src/pages/Page${index+1}_${pageComponentName(name)}.tsx`);
}
function valid(file:File,path:string,requirements:Set<string>):boolean{
 if(!file||file.path!==path||typeof file.content!=='string'||!file.content.trim()||file.content.length>180000||!Array.isArray(file.requirementIds)||!file.requirementIds.length||!file.requirementIds.every(id=>requirements.has(id)))return false;
 try{if(/\.tsx?$/.test(path))parse(file.content,{sourceType:'module',plugins:['typescript','jsx']});if(path==='package.json')JSON.parse(file.content);}catch{return false;}return true;
}
export function showsProductName(html:string,productName:string):boolean{
 const text=html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,'').replace(/<[^>]+>/g,' ').replace(/\s+/g,'').toLowerCase();
 return text.includes(productName.replace(/\s+/g,'').toLowerCase());
}
export function hasDefaultExport(source:string):boolean{return /export\s+default\s|export\s*\{[^}]*\bas\s+default\b/.test(source);}
/** The same preview rules the final application assembly enforces, as specific reasons. */
export function previewIssues(html:string,productName:string,prompt=''):string[]{
 return [
  !/^\s*<!doctype html>/i.test(html)&&'missing <!doctype html>',
  !/<(?:header|nav)[\s>]/i.test(html)&&'missing a <header> or <nav>',
  !/<main[\s>]/i.test(html)&&'missing <main>',
  !/<\/html>/i.test(html)&&'missing closing </html>',
  !/<script[\s>]/i.test(html)&&'missing an inline <script>',
  !/data-action\s*=/i.test(html)&&'interactive controls must carry data-action attributes',
  /href\s*=\s*["']#["']/i.test(html)&&'contains dead href="#" links',
  /<script\b[^>]*\bsrc\s*=/i.test(html)&&'loads an external script',
  /<link\b[^>]*\brel\s*=\s*["']?stylesheet/i.test(html)&&'loads an external stylesheet',
  !showsProductName(html,productName)&&`does not show the approved product name "${productName}"`,
  reusesLegacyWorkspace(html)&&'copies the wording of an old ForgeWeb dashboard ("Keep every … moving.", "Live workspace · Preview data"); write copy for this product',
  requestsLightCream(prompt)&&!hasLightCreamSurface(html)&&'does not use the light cream page background the customer asked for',
 ].filter((issue):issue is string=>Boolean(issue));
}
/** What package.json needs for the final application check, which cannot correct it any more. */
function packageIssues(file:File):string[]{
 const manifest=JSON.parse(file.content) as {scripts?:Record<string,string>;dependencies?:Record<string,string>;devDependencies?:Record<string,string>};
 return [
  ...frontendToolchainIssues([file]),
  ...['dev','build','test'].filter(script=>!manifest.scripts?.[script]).map(script=>`package.json is missing the ${script} script`),
  ...(manifest.dependencies?.react||manifest.devDependencies?.react?[]:['package.json does not include React']),
 ];
}
/** The styles.css rule of the final assembly: Tailwind directives need a supported Tailwind 3 in package.json. */
function styleIssues(files:File[]):string[]{
 try{frontendStyleSupport(files,[]);return [];}catch(error){return [`${error instanceof Error?error.message:'Unsupported stylesheet.'} Write plain CSS without @tailwind or @apply.`];}
}
function rejectionReason(response:{files:File[]},path:string,requirements:Set<string>,accepted:File[],spec:MasterSpecification):string|undefined{
 if(!Array.isArray(response.files)||response.files.length!==1||response.files[0]?.path!==path)return `expected exactly one file at ${path}`;
 const file=response.files[0];
 if(!valid(file,path,requirements))return 'incomplete, unparseable or missing valid requirement IDs';
 if(path==='frontend/preview.html'){const issues=previewIssues(file.content,spec.productName,spec.prompt);return issues.length?`preview ${issues.join('; ')}`:undefined;}
 // A rule that is only checked after the last file cannot be corrected: resuming reuses
 // the accepted files and fails again. Every rule about one file is therefore checked here.
 if(path==='package.json'||path.endsWith('styles.css')){const issues=path==='package.json'?packageIssues(file):styleIssues([...accepted,file]);return issues.length?issues.join('; '):undefined;}
 if(!/\.tsx?$/.test(path))return undefined;
 const issues=[...frontendSourceIssues([...accepted,file]).filter(issue=>issue.startsWith(`${path}:`)),...undefinedClassIssues([...accepted,file],path)];
 if(path.endsWith('/App.tsx')&&!hasDefaultExport(file.content))issues.push('App.tsx must have a default export of the application component');
 if(path.endsWith('/lib/api.ts'))issues.push(...schemaClientIssues([...accepted,file]).filter(issue=>!issue.includes('.ts')));
 return issues.length?issues.join('; '):undefined;
}
export async function generateFrontendPages(spec:MasterSpecification,request:Request,evidence:GenerationEvidence,progress?:(text:string)=>Promise<void>,checkpoint?:(files:File[])=>Promise<void>):Promise<{files:File[]}>{
 const pages=frontendPagePaths(spec),paths=['package.json','frontend/src/lib/api.ts','frontend/src/styles.css','frontend/src/components/Shell.tsx',...pages,'frontend/src/App.tsx','frontend/src/main.tsx','INTERACTIONS.md','frontend/preview.html'];
 const files:File[]=await generateSchemaStage(spec,request,evidence),requirements=new Set(spec.requirements.map(r=>r.id)),brief=frontendImplementationPrompt(spec);
 await checkpoint?.([...files]);
 // files also holds the schema and its bindings, so progress counts positions in paths.
 for(const [position,path] of paths.entries()){
  const dependencies=fileDependencyContext(files,path.endsWith('preview.html')?'frontend/src/App.tsx':path);
  // Cache identity includes the approved brief, exact dependency bodies, and plan.
  // Requests contain signatures only; metadata bookkeeping never invalidates it.
  const key='frontend-pages-v1:'+digest(JSON.stringify({project:spec.projectId,policy:FORGEWEB_MASTER_GENERATION_PROMPT,brief,paths,path,dependencies:files.map(f=>[f.path,digest(f.content)])}));
  const cached=await evidence.cachedFile(key);
  if(cached&&!rejectionReason({files:[cached]},path,requirements,files,spec)){files.push(cached);await checkpoint?.([...files]);await progress?.(`Reusing checked frontend ${position+1}/${paths.length}: ${path}.`);continue;}
  const index=pages.indexOf(path),budget=path.endsWith('preview.html')?8000:6000;
  await evidence.record({event:'frontend_context_size',path,sourceCharacters:files.reduce((sum,file)=>sum+file.content.length,0),sentDependencyCharacters:dependencies.reduce((sum,file)=>sum+file.content.length,0)});
  const requestBrief=path.endsWith('styles.css')?[
   'Generate exactly one complete plain CSS stylesheet, not React, HTML, JavaScript, Tailwind output or a whole application. Return JSON containing only the requested file. Use a compact shared design system with variables, responsive sidebar/navigation, forms, tables/cards, buttons, validation/empty states, visible keyboard focus, and reduced-motion support. Aim for 6000-10000 characters of CSS; do not reproduce an entire design export or add redundant variants. Close every rule. Pages and behavior are generated separately.',
   'The React files generated after this stylesheet may use ONLY the class names it defines. Define reusable classes for the app shell (header, navigation, main, footer), page headers, cards, grids, tables, form fields and field errors, button variants, a badge for each enum value in the schema, modal and drawer, alert banners, loading spinner, empty state, and an sr-only utility.',
   JSON.stringify({productName:spec.productName,customerPrompt:spec.prompt,visualDirection:spec.architecture.frontend.visualDirection,pages:spec.architecture.frontend.pages,requirementIds:[...requirements]})
  ].join('\n\n'):frontendImplementationPrompt(spec,true,true);
  // The dependency summary of styles.css keeps colours and variables, not its selectors,
  // so React files are given the exact class list they are checked against.
  const stylesheetClasses=path.endsWith('.tsx')?definedStylesheetClasses(files):undefined;
  const prompt=[requestBrief,`STAGED OVERRIDE: Return ONLY ${path}; all other files are generated separately. Approved paths: ${JSON.stringify(paths)}. Shared state, cart and navigation belong to App/Shell; pages use explicit props and the shared API module. Do not inline other pages. ${index>=0?'Implement only approved page '+JSON.stringify(spec.architecture.frontend.pages[index])+'.':''}`,
   ...(stylesheetClasses?[`STYLESHEET: frontend/src/styles.css is already generated and frozen. It defines only these classes: ${JSON.stringify(stylesheetClasses)}. Every className must use only these names; a file that uses any other class is rejected because nothing styles it. For one-off layout, use an inline style attribute.`]:[]),
   'The canonical schema and deterministic frontend/src/lib/contracts.ts below are frozen. Import their types/constants into api.ts and pages; never regenerate duplicate DTOs or independent enum values. All API requests MUST call generated contractRouteN helpers (index N matches CONTRACT_ROUTES), with params object, typed body or undefined, optional query object, optional AbortSignal. No fetch/XMLHttpRequest/axios/WebSocket outside contracts.ts. api.ts may wrap helpers for domain naming, errors and formatting and re-export imported types. Do not edit generated contracts. Independent workflows will execute after generation.',
   path.endsWith('/lib/api.ts')?'Freeze categorical choices in this shared API module as explicit literal unions/enums and exported constants when the UI restricts choices. Do not use an unconstrained string alias for a restricted enum. Request/response fields, units and error shapes are the immutable handoff to Python.':'UI categorical choices must come from the shared API module or real server metadata; never invent a different local enum. Preserve existing dependency exports and types.',
   ...(path.endsWith('preview.html')?[`PREVIEW CHECKS: the file is rejected unless it starts with <!doctype html>, has a <header> or <nav>, a <main> and a closing </html>, shows the product name "${spec.productName}", keeps its script and styles inline, has no href="#", and puts a data-action attribute on every button, link and input that does something.`]:[]),
   ...(path.endsWith('.tsx')?['CONTROL CHECKS: every <button> needs an onClick, or type="submit" inside a <form onSubmit> (or form="form-id" naming that form when the button is outside it). Every <select> needs onChange. Every input, select and textarea needs a <label htmlFor> or an aria-label.']:[]),
   'Use public stable images, never credential-bearing or signed URLs. Preserve the exact dependency exports below. Omitted function bodies already exist; do not recreate them. Preview is a separate concise self-contained HTML document with real scripted navigation and interactions; actual full-stack behavior is provided by React and FastAPI.',JSON.stringify(dependencies)].join('\n\n');
  await progress?.(`Generating frontend ${position+1}/${paths.length}: ${path}.`);
  let response=await request(prompt,path,budget);
  // Bounded retries of THIS file only, with the exact rejection reason and the rejected
  // source. Accepted files are never re-requested; the last rejection stops with a resumable error.
  for(let repair=0;;repair++){
   const rejection=rejectionReason(response,path,requirements,files,spec);
   if(!rejection)break;
   const rejected=response.files?.[0]?.path===path&&typeof response.files[0].content==='string'?response.files[0].content:undefined;
   await evidence.record({event:'frontend_file_rejected',path,attempt:repair+1,reason:rejection,source:rejected}).catch(()=>undefined);
   if(repair===MAX_FILE_REPAIRS)throw new ApiError(422,'MODEL_FRONTEND_FILE_INVALID',`${path} was rejected ${repair+1} times (${rejection.slice(0,300)}). Earlier checkpoints are retained; retry resumes here.`);
   await progress?.(`Repairing ${path} only (${rejection.slice(0,160)}). Earlier files are kept.`);
   response=await request(`${prompt}\n\nTHE PREVIOUS ${path} WAS REJECTED: ${rejection}. Return the complete corrected ${path} only, with every listed requirement ID it implements.${rejected&&rejected.length<=60_000?` Keep everything else in it. Previous source: ${JSON.stringify(rejected)}`:''}`,path,budget);
  }
  const file=response.files[0];await evidence.cacheFile(key,file);
  const saved=await evidence.cachedFile(key);
  if(!saved||digest(saved.content)!==digest(file.content))throw new ApiError(503,'FRONTEND_CHECKPOINT_FAILED',`${path} could not be safely checkpointed. Generation stopped to prevent paying for later files without recovery.`);
  files.push(file);
  await checkpoint?.([...files]);
 }
 return {files};
}
