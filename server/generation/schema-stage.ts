import {digest,ApiError} from '../lib.ts';
import type {MasterSpecification} from '../domain.ts';
import {GenerationEvidence} from '../providers/generation-evidence.ts';
import {validateApplicationSchema,generateSchemaBindings} from './application-schema.ts';
type File={path:string;content:string;requirementIds:string[]};
/**
 * A status-only step (for example "invalid input -> 422" or "deleted -> 404") whose
 * `assertions` key is missing means exactly the same as `assertions: []`, which the
 * validator and the Docker verifier already accept. Filling it in avoids rejecting
 * an otherwise valid schema and paying for a retry. Any other shape, including a
 * present but non-array value, is left for the validator to reject.
 */
export function withDefaultAssertions(content:string):string{
 let schema:unknown;
 try{schema=JSON.parse(content);}catch{return content;}
 const workflows=(schema as {workflows?:unknown})?.workflows;
 if(!Array.isArray(workflows))return content;
 let changed=false;
 for(const workflow of workflows){
  const steps=(workflow as {steps?:unknown})?.steps;
  if(!Array.isArray(steps))continue;
  for(const step of steps)if(step&&typeof step==='object'&&!Array.isArray(step)&&!('assertions' in step)){(step as Record<string,unknown>).assertions=[];changed=true;}
 }
 return changed?JSON.stringify(schema,null,2):content;
}
export async function generateSchemaStage(spec:MasterSpecification,request:(prompt:string,path:string,budget:number)=>Promise<{files:File[]}>,evidence:GenerationEvidence):Promise<File[]>{
 const path='shared/application-schema.json',requirements=spec.requirements.map(value=>value.id);
 const approvedRoutes=spec.architecture.backend.routes?.filter(route=>!/^GET\s+\/health\s*$/i.test(route));
 const input={projectId:spec.projectId,product:spec.productName,prompt:spec.prompt,requirements:spec.requirements,routes:approvedRoutes??[]};
 const key='application-schema-v1:'+digest(JSON.stringify(input));let file=await evidence.cachedFile(key);
 if(!file){
  const prompt=[
   'Before generating source, define the SINGLE authoritative application schema and independent executable API workflows. Return exactly one files entry at shared/application-schema.json whose content is JSON, not code. Use only the supported schema below; never invent additional keys. Preserve approved routes, fields, units and requirements. No login/external integrations unless approved. Every mutation needs a successful test step, and workflows must assert returned/persisted values, not just status. Include invalid-input rejection cases and cleanup steps. ID path templates in routes use {id}; workflow captures use {{variable}}. Keep the schema concise.',
   `Shape: {version:"1",models:{ModelName:{fields:{field:{type:"string"|"integer"|"number"|"boolean"|"model"|"array",model?:"Name",items?:{type:"string"|"integer"|"number"|"boolean"|"model",model?:"Name"},required?:boolean,nullable?:boolean,enum?:[primitive],minimum?:number,maximum?:number,minLength?:number,maxLength?:number,format?:"date"|"date-time"|"email"}}}},routes:[{method:"GET"|"POST"|"PUT"|"PATCH"|"DELETE",path:"/api/items/{id}",requestModel?:"Name",responseModel?:"Name",responseArray?:boolean,successStatus:200}],workflows:[{name:"CRUD",steps:[{method:"POST",path:"/api/items",body:{name:"QA"},expectedStatus:201,assertions:[{pointer:"/name",equals:"QA"},{pointer:"/id",exists:true}],capture:{id:"/id"}},{method:"GET",path:"/api/items/{{id}}",expectedStatus:200,assertions:[{pointer:"/name",equals:"QA"}]}]}]}. required defaults true. Use distinct write/read models. Each route must be covered, each mutation by a success step; captured variables must exist before use. Request models contain only fields the UI submits; persisted IDs/timestamps belong in response models. All assertions use RFC6901 JSON pointers. Only standard JSON primitive literal values. Avoid arbitrary unions/generics/inheritance: this supported contract subset must describe the whole requested application or stop explicitly.`,
   JSON.stringify(input),`Attach these requirement IDs: ${JSON.stringify(requirements)}`
  ].join('\n\n');
  const contentIssue=(candidate:File):string|undefined=>{try{validateApplicationSchema(JSON.parse(candidate.content),approvedRoutes);return undefined;}catch(error){return error instanceof ApiError?error.message:'Schema content is not valid JSON.';}};
  const accept=(response:{files:File[]}):File=>{
   if(response.files?.length!==1||response.files[0]?.path!==path)throw new ApiError(422,'APPLICATION_SCHEMA_INVALID','The schema stage must return one canonical schema file.');
   const candidate=response.files[0];
   if(!candidate.requirementIds?.length||!candidate.requirementIds.every(id=>requirements.includes(id)))throw new ApiError(422,'APPLICATION_SCHEMA_INVALID','Schema requirement mapping is invalid.');
   return {...candidate,content:withDefaultAssertions(candidate.content)};
  };
  file=accept(await request(prompt,path,6000));
  // One bounded retry with the validator's exact reason; a second rejection stops
  // before any source file is requested.
  const issue=contentIssue(file);
  if(issue){
   await evidence.record({event:'application_schema_rejected',reason:issue,rejectedFile:file}).catch(()=>undefined);
   file=accept(await request(`${prompt}\n\nTHE PREVIOUS SCHEMA WAS REJECTED: ${issue} Every workflow step must use exactly a declared route: use the same {id} path template filled by a {{captured}} variable, never a literal ID or an undeclared path. Return the complete corrected schema.`,path,6000));
   const second=contentIssue(file);
   if(second){await evidence.record({event:'application_schema_rejected',reason:second,rejectedFile:file}).catch(()=>undefined);throw new ApiError(422,'APPLICATION_SCHEMA_INVALID',`${second} (after one corrected attempt). No implementation was requested.`);}
  }
  await evidence.cacheFile(key,file);if(!await evidence.cachedFile(key))throw new ApiError(503,'FRONTEND_CHECKPOINT_FAILED','The canonical schema could not be safely saved. No code generation was started.');
 }
 const schema=validateApplicationSchema(JSON.parse(file.content),approvedRoutes);
 return [file,...generateSchemaBindings(schema).map(binding=>({...binding,requirementIds:requirements}))];
}
