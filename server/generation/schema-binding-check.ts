import {validateApplicationSchema,generateSchemaBindings} from './application-schema.ts';
export function schemaBindingIssues(files:Array<{path:string;content:string}>):string[]{
 const schema=files.find(file=>file.path==='shared/application-schema.json');if(!schema)return [];
 try{const contract=validateApplicationSchema(JSON.parse(schema.content));const expected=generateSchemaBindings(contract);
  return expected.flatMap(binding=>files.find(file=>file.path===binding.path)?.content===binding.content?[]:[`${binding.path}: missing or modified canonical binding; regenerate it from shared/application-schema.json.`]);
 }catch(error){return [error instanceof Error?error.message:'Invalid canonical application schema.'];}
}

/**
 * Generated backend source must import canonical request/response models from
 * app.schemas.generated_contracts, never declare its own class with the same name:
 * a duplicate makes FastAPI's OpenAPI disagree with the canonical binding.
 */
export function canonicalModelRedefinitions(content:string,modelNames:string[]):string[]{
 return modelNames.filter(name=>new RegExp(`^\\s*class\\s+${name}\\s*[(:]`,'m').test(content));
}
