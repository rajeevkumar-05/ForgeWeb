import test from 'node:test';
import assert from 'node:assert/strict';
import {frontendQueryParameters} from '../generation/query-parameters.ts';
import {backendContractIssues} from '../generation/route-contract-check.ts';
import {withFrontendContract} from '../generation/frontend-contract.ts';
import {backendImplementationPrompt} from '../generation/master-prompt.ts';
import type {ApplicationSchema} from '../generation/application-schema.ts';
import type {MasterSpecification} from '../domain.ts';

// Offline: static analysis of TypeScript and Python source; no model request is made.
const schema={version:'1',models:{Task:{fields:{id:{type:'integer'},title:{type:'string'}}}},routes:[
  {method:'GET',path:'/api/tasks',responseModel:'Task',responseArray:true,successStatus:200},
  {method:'GET',path:'/api/logs',responseModel:'Task',responseArray:true,successStatus:200},
],workflows:[{name:'Read',steps:['/api/tasks','/api/logs'].map(path=>({method:'GET',path,expectedStatus:200,assertions:[{pointer:'',exists:true}]}))}]} as unknown as ApplicationSchema;
const api={path:'frontend/src/lib/api.ts',content:`import {contractRoute0,contractRoute1} from './contracts';
export const api={
  async getTasks(filters?:{status?:string;query?:string}){
    const queryParams:Record<string,string|undefined>={};
    if(filters?.status)queryParams.status=filters.status;
    if(filters?.query)queryParams['q']=filters.query.trim();
    return contractRoute0({},undefined,queryParams);
  },
  getLogs:(page:number,all:boolean)=>contractRoute1({},undefined,all?{}:{page,...{size:20}}),
};
function unrelated(){const queryParams:Record<string,string>={};queryParams.other='x';return queryParams;}`};
const query={'GET /api/tasks':['status','q'],'GET /api/logs':['page','size']};

test('query names are read from the calls that send them, not from unrelated code',()=>{
  assert.deepEqual(frontendQueryParameters([api],schema),query);
  assert.deepEqual(frontendQueryParameters([{path:'frontend/src/lib/contracts.ts',content:'contractRoute0({},undefined,{x:1})'}],schema),{});
  assert.deepEqual(frontendQueryParameters([{path:'frontend/src/lib/api.ts',content:'contractRoute0({},undefined,'}],schema),{});
  assert.deepEqual(frontendQueryParameters([api],undefined),{});
});

test('the backend prompt lists the names, and says nothing when there are none',()=>{
  const spec={productName:'x',prompt:'x',requirements:[],architecture:{backend:{modules:[]},data:{rules:[]},frontend:{pages:[]},security:[]}} as unknown as MasterSpecification;
  const files=[{path:'shared/application-schema.json',content:JSON.stringify(schema)},api];
  const prompt=backendImplementationPrompt(withFrontendContract(spec,files),true);
  assert.ok(prompt.includes('"queryParameters":{"GET /api/tasks":["status","q"]'));assert.match(prompt,/Declare every one under that same name/);
  assert.doesNotMatch(backendImplementationPrompt(withFrontendContract(spec,files.slice(0,1)),true),/queryParameters/);
});

test('a route that ignores a query name the frontend sends is rejected, as in the live rebuild',async()=>{
  const run=(parameters:string,before='')=>backendContractIssues('backend/app/api/routes.py',[{path:'backend/app/api/routes.py',content:`from typing import Annotated, Optional\nfrom fastapi import APIRouter, Depends, Query, Request\nfrom app.schemas.generated_contracts import Task\nfrom app.services.application_service import get_service\nrouter = APIRouter(prefix="/api")\n${before}\n@router.get("/tasks", response_model=list[Task])\ndef list_tasks(${parameters}):\n    return []\n\n@router.get("/logs", response_model=list[Task])\ndef list_logs(page: int = 1, size: int = 20):\n    return []\n`}],schema,query);
  assert.deepEqual(await run('status: Optional[str] = Query(None), query: Optional[str] = Query(None), service=Depends(get_service)'),['routes.py: GET /api/tasks ignores the query parameter(s) q that the frontend sends; declare each one under exactly that name (or with Query(alias=...)) and apply it']);
  for(const accepted of ['status: str | None = None, q: str | None = None','status: Annotated[Optional[str], Query()] = None, query: Annotated[Optional[str], Query(alias="q")] = None','status: Optional[str] = None, query: Optional[str] = Query(None, alias="q")'])assert.deepEqual(await run(accepted),[],accepted);
  // What cannot be known statically is not judged: a wrong rejection costs a paid retry.
  for(const unknown of ['request: Request','filters=Depends(task_filters)'])assert.deepEqual(await run(unknown),[],unknown);
  assert.deepEqual(await run('extra=Depends(search)','def search(status: str | None = None, q: str | None = None):\n    return q\n'),[],'a dependency in the same file is followed');
});
