import {digest,ApiError} from '../lib.ts';
import type {MasterSpecification} from '../domain.ts';
import {GenerationEvidence} from '../providers/generation-evidence.ts';
import {validateApplicationSchema,generateSchemaBindings} from './application-schema.ts';
type File={path:string;content:string;requirementIds:string[]};
/** Object keys a model uses for path values kept beside the template instead of inside it. */
const PATH_VALUES=['pathParams','path_params','pathParameters'];
/**
 * Rewrites unambiguous variations to the supported shape, so an otherwise valid
 * schema is not rejected at the cost of a paid retry. Path values listed beside a
 * template ({path:"/api/x/{id}",pathParams:{id:"{{id}}"}}) are put into the path, only
 * when they fill every placeholder exactly. A GET route without parameters that no step
 * calls gets a step of its own, placed after the first successful POST so that it reads
 * saved data; the verifier still validates its response model and restart persistence.
 *
 * A status-only step (for example "invalid input -> 422" or "deleted -> 404") whose
 * `assertions` key is missing means exactly the same as `assertions: []`, which the
 * validator and the Docker verifier already accept. Filling it in avoids rejecting
 * an otherwise valid schema and paying for a retry. Any other shape, including a
 * present but non-array value, is left for the validator to reject.
 */
export function normalizeWorkflowSteps(content:string):string{
 let schema:unknown;
 try{schema=JSON.parse(content);}catch{return content;}
 const workflows=(schema as {workflows?:unknown})?.workflows;
 if(!Array.isArray(workflows))return content;
 let changed=false;
 for(const workflow of workflows){
  const steps=(workflow as {steps?:unknown})?.steps;
  if(!Array.isArray(steps))continue;
  for(const step of steps)if(step&&typeof step==='object'&&!Array.isArray(step)&&!('assertions' in step)){(step as Record<string,unknown>).assertions=[];changed=true;}
  for(const step of steps)if(step&&typeof step==='object'&&!Array.isArray(step)&&inlinePathValues(step as Record<string,unknown>))changed=true;
 }
 if(addMissingReads(schema as Record<string,unknown>,workflows))changed=true;
 return changed?JSON.stringify(schema,null,2):content;
}
function addMissingReads(schema:Record<string,unknown>,workflows:unknown[]):boolean{
 type Step={method?:unknown;path?:unknown;expectedStatus?:unknown};
 const lists=workflows.map(workflow=>(workflow as {steps?:unknown})?.steps).filter((steps):steps is Step[]=>Array.isArray(steps)&&steps.every(step=>step&&typeof step==='object'));
 if(!Array.isArray(schema.routes)||!lists.length||lists.length!==workflows.length)return false;
 const success=(step:Step)=>Number(step.expectedStatus)>=200&&Number(step.expectedStatus)<300;
 const called=new Set(lists.flat().filter(step=>step.method==='GET'&&success(step)).map(step=>String(step.path).split('?')[0]));
 const missing=schema.routes.filter((route):route is {path:string;successStatus:number}=>route&&typeof route==='object'&&route.method==='GET'&&typeof route.path==='string'&&!/[{:?]/.test(route.path)&&Number.isInteger(route.successStatus)&&!called.has(route.path));
 if(!missing.length)return false;
 const created=(step:Step)=>step.method==='POST'&&success(step);
 // With no successful step anywhere there is no real workflow to complete.
 const target=lists.find(steps=>steps.some(created))??lists.find(steps=>steps.some(success));
 if(!target)return false;
 const position=target.findIndex(created);
 target.splice(position<0?target.length:position+1,0,...missing.map(route=>({method:'GET',path:route.path,expectedStatus:route.successStatus,assertions:[]})));
 return true;
}
function inlinePathValues(step:Record<string,unknown>):boolean{
 const names=PATH_VALUES.filter(name=>name in step),values=step[names[0]];
 if(names.length!==1||typeof step.path!=='string'||!values||typeof values!=='object'||Array.isArray(values))return false;
 const given=values as Record<string,unknown>,placeholder=/(?<!\{)\{([A-Za-z][A-Za-z0-9_]*)\}(?!\})/g;
 const wanted=[...step.path.matchAll(placeholder)].map(match=>match[1]);
 const usable=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)||typeof value==='string'&&/^(?:\{\{[A-Za-z][A-Za-z0-9_]*\}\}|[A-Za-z0-9_-]{1,80})$/.test(value);
 if(!wanted.length||new Set(wanted).size!==Object.keys(given).length||!wanted.every(name=>Object.hasOwn(given,name)&&usable(given[name])))return false;
 step.path=step.path.replace(placeholder,(_match,name:string)=>String(given[name]));delete step[names[0]];return true;
}
const MAX_SCHEMA_REPAIRS=2;
export async function generateSchemaStage(spec:MasterSpecification,request:(prompt:string,path:string,budget:number)=>Promise<{files:File[]}>,evidence:GenerationEvidence,progress?:(text:string)=>Promise<void>):Promise<File[]>{
 const path='shared/application-schema.json',requirements=spec.requirements.map(value=>value.id);
 const approvedRoutes=spec.architecture.backend.routes?.filter(route=>!/^GET\s+\/health\s*$/i.test(route));
 const input={projectId:spec.projectId,product:spec.productName,prompt:spec.prompt,requirements:spec.requirements,routes:approvedRoutes??[]};
 const key='application-schema-v1:'+digest(JSON.stringify(input));let file=await evidence.cachedFile(key);
 if(!file){
  const prompt=[
   'Before generating source, define the SINGLE authoritative application schema and independent executable API workflows. Return exactly one files entry at shared/application-schema.json whose content is JSON, not code. Use only the supported schema below; never invent additional keys. Preserve approved routes, fields, units and requirements. No login/external integrations unless approved. Every mutation needs a successful test step, and workflows must assert returned/persisted values, not just status. Include invalid-input rejection cases and cleanup steps. Every workflow starts with an empty database, and its expected values must follow from its own requests; expect a fixed text only when a requirement or an enum gives it. ID path templates in routes use {id}; workflow captures use {{variable}}. Keep the schema concise.',
   `Shape: {version:"1",models:{ModelName:{fields:{field:{type:"string"|"integer"|"number"|"boolean"|"model"|"array",model?:"Name",items?:{type:"string"|"integer"|"number"|"boolean"|"model",model?:"Name"},required?:boolean,nullable?:boolean,enum?:[primitive],minimum?:number,maximum?:number,minLength?:number,maxLength?:number,format?:"date"|"date-time"|"email"}}}},routes:[{method:"GET"|"POST"|"PUT"|"PATCH"|"DELETE",path:"/api/items/{id}",requestModel?:"Name",responseModel?:"Name",responseArray?:boolean,successStatus:200}],workflows:[{name:"CRUD",steps:[{method:"POST",path:"/api/items",body:{name:"QA"},expectedStatus:201,assertions:[{pointer:"/name",equals:"QA"},{pointer:"/id",exists:true}],capture:{id:"/id"}},{method:"GET",path:"/api/items/{{id}}",expectedStatus:200,assertions:[{pointer:"/name",equals:"QA"}]}]}]}. required defaults true. Use distinct write/read models. Each route must be covered, each mutation by a success step; captured variables must exist before use. Request models contain only fields the UI submits; persisted IDs/timestamps belong in response models. All assertions use RFC6901 JSON pointers. Only standard JSON primitive literal values. Avoid arbitrary unions/generics/inheritance: this supported contract subset must describe the whole requested application or stop explicitly.`,
   JSON.stringify(input),`Attach these requirement IDs: ${JSON.stringify(requirements)}`
  ].join('\n\n');
  const contentIssue=(candidate:File):string|undefined=>{try{validateApplicationSchema(JSON.parse(candidate.content),approvedRoutes);return undefined;}catch(error){return error instanceof ApiError?error.message:'Schema content is not valid JSON.';}};
  const accept=(response:{files:File[]}):File=>{
   if(response.files?.length!==1||response.files[0]?.path!==path)throw new ApiError(422,'APPLICATION_SCHEMA_INVALID','The schema stage must return one canonical schema file.');
   // The schema implements the whole specification, so unknown IDs are dropped, not paid for again.
   const mapped=response.files[0].requirementIds?.filter(id=>requirements.includes(id))??[],candidate={...response.files[0],requirementIds:mapped};
   if(!mapped.length)throw new ApiError(422,'APPLICATION_SCHEMA_INVALID','Schema requirement mapping is invalid.');
   return {...candidate,content:normalizeWorkflowSteps(candidate.content)};
  };
  file=accept(await request(prompt,path,6000));
  // Bounded retries with the validator's exact reason; the last rejection stops
  // before any source file is requested.
  for(let repair=0;;repair++){
   const issue=contentIssue(file);
   if(!issue)break;
   await evidence.record({event:'application_schema_rejected',attempt:repair+1,reason:issue,rejectedFile:file}).catch(()=>undefined);
   if(repair===MAX_SCHEMA_REPAIRS)throw new ApiError(422,'APPLICATION_SCHEMA_INVALID',`${issue} (after ${repair} corrected attempts). No implementation was requested.`);
   await progress?.(`Repairing ${path} only (${issue.slice(0,160)}).`);
   file=accept(await request(`${prompt}\n\nTHE PREVIOUS SCHEMA WAS REJECTED: ${issue} Write each step's path as the finished path with the captured variable inside it, for example "/api/items/{{id}}" for the route /api/items/{id}; never add a separate key for path values. A literal ID is allowed only in a step that expects an error status. Return the complete corrected schema.`,path,6000));
  }
  await evidence.cacheFile(key,file);if(!await evidence.cachedFile(key))throw new ApiError(503,'FRONTEND_CHECKPOINT_FAILED','The canonical schema could not be safely saved. No code generation was started.');
 }
 const schema=validateApplicationSchema(JSON.parse(file.content),approvedRoutes);
 return [file,...generateSchemaBindings(schema).map(binding=>({...binding,requirementIds:requirements}))];
}
