import type {GeneratedFile,MasterSpecification} from '../domain.ts';
import {ApiError,digest,safePath} from '../lib.ts';
import {definedStylesheetClasses} from './style-coverage.ts';
import {healStringLineBreaks} from './source-syntax.ts';
export type EditContext={paths:string[];snippets:Array<{path:string;content:string}>};
export type EditRequest={prompt:string;files:GeneratedFile[];context:EditContext};
export type EditPatch={status:'edited'|'needs_context';message:string;edits:Array<{path:string;before:string;after:string}>};
export const editSchema={type:'object',properties:{status:{type:'string',enum:['edited','needs_context']},message:{type:'string'},edits:{type:'array',items:{type:'object',properties:{path:{type:'string'},before:{type:'string'},after:{type:'string'}},required:['path','before','after'],additionalProperties:false}}},required:['status','message','edits'],additionalProperties:false};
const CANONICAL_BINDINGS=['frontend/src/lib/contracts.ts','backend/app/schemas/generated_contracts.py'];
const editable=(path:string)=>/^(index\.html|README\.md|frontend\/src\/[\w/.-]+\.(?:tsx?|jsx?|css)|frontend\/preview\.html|backend\/(?:app|tests)\/[\w/.-]+\.py|shared\/api-contract\.json|INTERACTIONS\.md)$/.test(path)&&!path.split('/').some(part=>part==='..'||part==='node_modules'||part.startsWith('.'));
export function editPrompt(spec:MasterSpecification,request:EditRequest):string{
 const classes=definedStylesheetClasses(request.files);
 return ['Edit the existing customer application, not ForgeWeb. Implement the requested behavior; never substitute a restyled template. Preserve unrelated behavior, API boundaries, authentication and persistent data. Do not claim tests passed.',
 'Return exact string replacements in edits. For an existing file, before must match exactly once in its current source. Empty before is permitted ONLY to create a new source file. No file deletions, environment/credential files, database files or package/toolchain changes. Use only supplied source; if it is insufficient, return needs_context with an explanation and no edits. Return edited only for actual behavioral/source changes, never empty or no-op edits. The edits are JSON strings: write a source escape such as \\n inside a quoted string as \\\\n in the JSON, never as a real line break. Keep changes small and contract-matched across React and FastAPI. If any file under frontend/src changes, also edit frontend/preview.html to match in the same response; a frontend change without a preview change is rejected.',
 EDITABLE_FILES,
 ...(request.files.some(f=>f.path==='shared/application-schema.json')?[`Never edit ${CANONICAL_BINDINGS.join(' or ')}: they are generated from shared/application-schema.json. Fix the files that import them.`]:[]),
 ...(classes?.length?[`frontend/src/styles.css defines only these CSS classes: ${classes.join(' ')}. New or changed className values must use them, reuse the file's existing ones, or come with a matching rule added to frontend/src/styles.css; an undefined new class is rejected.`]:[]),
 JSON.stringify({product:spec.productName,request:request.prompt,requirements:spec.requirements.map(r=>({id:r.id,title:r.title})),apiRoutes:spec.architecture.backend.routes,files:request.files.map(f=>({path:f.path,digest:f.digest,characters:f.content.length})),source:request.context.snippets})].join('\n\n');
}
/** Said to the editor before it answers and again when it chose another file. */
export const EDITABLE_FILES='Only these files can be edited: frontend/src/**, frontend/preview.html, index.html (its text and title only), backend/app/**, backend/tests/**, shared/api-contract.json, INTERACTIONS.md and README.md. Leave every other file, such as package.json, REQUIREMENTS.md and ARCHITECTURE.md, as it is.';
/** What makes the page start: its scripts, links and root element. An edit of index.html keeps it. */
const pageStart=(html:string)=>(html.match(/<(?:script|link|base|iframe|object|embed)\b[^>]*>|<meta[^>]*http-equiv[^>]*>|id="root"|\son\w+\s*=|javascript:/gi)??[]).join('\n');
/** `extraPaths`: files outside the editable set that the caller checks itself. */
export function applyEditPatch(files:GeneratedFile[],raw:unknown,requirementIds:string[],extraPaths:string[]=[]):{files:GeneratedFile[];modifiedFiles:string[]}{
 if(!raw||typeof raw!=='object')throw new ApiError(422,'EDIT_INVALID_PATCH','The editor returned an invalid patch; no files changed.');
 const patch=raw as EditPatch;
 if(patch.status==='needs_context')throw new ApiError(422,'EDIT_NEEDS_CONTEXT',typeof patch.message==='string'?patch.message.slice(0,500):'More source context is required; no files changed.');
 if(patch.status!=='edited'||!Array.isArray(patch.edits)||patch.edits.length===0||patch.edits.length>12)throw new ApiError(422,'EDIT_INVALID_PATCH',`The editor returned ${Array.isArray(patch.edits)?patch.edits.length:'no'} edits; a change needs between 1 and 12 edits in at most eight files.`);
 const candidate=structuredClone(files),modified=new Set<string>();let bytes=0;
 for(const operation of patch.edits){
  if(!operation||typeof operation.path!=='string'||typeof operation.before!=='string'||typeof operation.after!=='string'||safePath(operation.path)!==operation.path||!editable(operation.path)&&!extraPaths.includes(operation.path))throw new ApiError(422,'EDIT_INVALID_PATCH',`The editor targeted a file that cannot be edited${typeof operation?.path==='string'?` (${operation.path.slice(0,120)})`:''}. ${EDITABLE_FILES}`);
  bytes+=Buffer.byteLength(operation.before)+Buffer.byteLength(operation.after);if(bytes>180000)throw new ApiError(422,'EDIT_INVALID_PATCH','The edit exceeds the supported patch size.');
  // The bindings are derived from shared/application-schema.json. An edited binding could
  // make the backend agree with itself instead of the schema, so it is refused here.
  if(CANONICAL_BINDINGS.includes(operation.path)&&files.some(f=>f.path==='shared/application-schema.json'))throw new ApiError(422,'EDIT_INVALID_PATCH',`${operation.path} is generated from shared/application-schema.json and cannot be edited; change the files that import it instead.`);
  const file=candidate.find(f=>f.path===operation.path);
  if(file){const matches=operation.before?file.content.split(operation.before).length-1:0;if(operation.before===operation.after||matches!==1)throw new ApiError(422,'EDIT_STALE_PATCH',`The replacement is ambiguous, stale or unchanged; no files changed. ${operation.path}: ${!operation.before?'before is empty but the file exists':operation.before===operation.after?'before and after are identical':`before matches ${matches} places instead of exactly one`}: ${JSON.stringify(operation.before.slice(0,200))}`);file.content=file.content.replace(operation.before,()=>operation.after);if(!file.content.trim())throw new ApiError(422,'EDIT_INVALID_PATCH','Removing whole source files is not supported.');file.digest=digest(file.content);}
  else{if(operation.before||!operation.after.trim())throw new ApiError(422,'EDIT_INVALID_PATCH','New files must have empty before and nonempty source.');candidate.push({path:operation.path,content:operation.after,digest:digest(operation.after),requirementIds});}
  modified.add(operation.path);
 }
 const page=(list:GeneratedFile[])=>pageStart(list.find(file=>file.path==='index.html')?.content??'');
 if(modified.has('index.html')&&page(files)!==page(candidate))throw new ApiError(422,'EDIT_INVALID_PATCH','Only the text and the title of index.html may change; its scripts, links and root element stay as they are.');
 for(const file of candidate)if(modified.has(file.path)){const healed=healStringLineBreaks(file.path,file.content);if(healed!==file.content){file.content=healed;file.digest=digest(healed);}}
 if(modified.size>8)throw new ApiError(422,'EDIT_INVALID_PATCH','Edit at most eight files at once.');return {files:candidate,modifiedFiles:[...modified]};
}
