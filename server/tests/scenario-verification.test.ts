// Valid applications the verifier used to refuse, and what it now says about invalid ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {generateSchemaBindings,validateApplicationSchema} from '../generation/application-schema.ts';
import {backendVerification} from '../generation/backend-verification.ts';
import {failureEvidence} from '../generation/failure-evidence.ts';
import {schemaWorkflowVerification} from '../generation/schema-workflow-verification.ts';

type Result={code:number;output:string};
async function verify(contract:unknown,main:string,scripts:string[]):Promise<Result[]>{
  const root=await mkdtemp(join(tmpdir(),'scenario-')),schema=validateApplicationSchema(contract);
  try{
    const files={'shared/application-schema.json':JSON.stringify(schema),'backend/app/main.py':main,'backend/tests/test_api.py':'def test_ready():\n    assert True\n',...Object.fromEntries(generateSchemaBindings(schema).map(file=>[file.path,file.content]))};
    for(const [path,content] of Object.entries(files)){await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),content);}
    const args=['run','--rm','--network','none','--read-only','--memory','512m','--pids-limit','128','--tmpfs','/tmp:rw,noexec,nosuid,size=128m','--mount',`type=bind,src=${root},dst=/app,readonly`,'--mount','type=volume,src=forgeweb-runtime-python-deps-v1,dst=/deps,readonly','-e','PYTHONPATH=/deps:/app/backend','-e','PYTHONDONTWRITEBYTECODE=1','-w','/app/backend','python:3.12-slim','timeout','45','python','-c'];
    return await Promise.all(scripts.map(script=>new Promise<Result>(resolve=>execFile('docker',[...args,script],{timeout:60_000,windowsHide:true},(error,stdout,stderr)=>resolve({code:error?1:0,output:stdout+stderr})))));
  }finally{await rm(root,{recursive:true,force:true});}
}
const text={type:'string'},whole={type:'integer'},decimal={type:'number'};
const start="from fastapi import FastAPI\nfrom app.schemas.generated_contracts import *\napp=FastAPI()\n@app.get('/health')\ndef health(): return {'status':'ok'}\n";
const calculator={version:'1',models:{Sum:{fields:{left:decimal,right:decimal}},Result:{fields:{result:decimal}}},routes:[{method:'POST',path:'/api/sum',requestModel:'Sum',responseModel:'Result',successStatus:200}],
  workflows:[{name:'Add',steps:[{method:'POST',path:'/api/sum',body:{left:0.1,right:0.2},expectedStatus:200,assertions:[{pointer:'/result',equals:0.3}]}]}]};
const steps=[{method:'POST',path:'/api/notes',body:{title:'QA'},expectedStatus:201,assertions:[{pointer:'/title',equals:'QA'}]},{method:'GET',path:'/api/stats',expectedStatus:200,assertions:[{pointer:'/total',equals:1},{pointer:'/version',equals:'1'}]},{method:'GET',path:'/api/stats',expectedStatus:200,assertions:[]}];
const notes={version:'1',models:{NoteWrite:{fields:{title:{...text,minLength:1}}},Note:{fields:{id:whole,title:text}},Stats:{fields:{total:whole,version:text,generatedAt:{...text,format:'date-time'}}}},routes:[{method:'POST',path:'/api/notes',requestModel:'NoteWrite',responseModel:'Note',successStatus:201},{method:'GET',path:'/api/stats',responseModel:'Stats',successStatus:200}],workflows:[{name:'First',steps},{name:'Second',steps}]};
const notesApp=`${start}import os,sqlite3
from datetime import datetime,timezone
def connection(): return sqlite3.connect(os.environ['APP_DATABASE_PATH'])
with connection() as db: db.execute('CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)')
@app.post('/api/notes',response_model=Note,status_code=201)
def create(body:NoteWrite):
    with connection() as db: key=db.execute('INSERT INTO notes(title) VALUES(?)',(body.title,)).lastrowid
    return {'id':key,'title':body.title}
@app.get('/api/stats',response_model=Stats)
def stats():
    with connection() as db: total=db.execute('SELECT COUNT(*) FROM notes').fetchone()[0]
    return {'total':total,'version':'1','generatedAt':datetime.now(timezone.utc).isoformat()}
`;

test('valid applications pass, and a wrong one is described completely',{skip:process.env.FORGEWEB_RUN_CONTAINER_TESTS!=='1'},async()=>{
  const sum="@app.post('/api/sum',response_model=Result)\ndef add(body:Sum): return {'result':body.left+body.right}\n";
  const [calculated,counted]=await Promise.all([
    // No GET route at all: there is nothing to list and nothing to read again.
    verify(calculator,start+sum,[schemaWorkflowVerification,backendVerification]),
    // Both scenarios count from an empty database, and the answer contains the current time.
    verify(notes,notesApp,[schemaWorkflowVerification]),
  ]);
  for(const result of [...calculated,...counted]){assert.equal(result.code,0,result.output);}
  assert.match(counted[0].output,/"status": "passed", "workflows": 2/);
  const [[wrong],[loose],[lost]]=await Promise.all([
    verify(notes,notesApp.replace("'total':total,'version':'1'","'total':total+1,'version':'1.0'"),[schemaWorkflowVerification]),
    verify(calculator,start+sum.replace('body:Sum','body:dict').replace('body.left+body.right',"body['left']+body['right']"),[schemaWorkflowVerification]),
    verify(notes,notesApp.replace("'version':'1'","'version':'1' if total else '0'").replace("SELECT COUNT(*) FROM notes').fetchone()[0]","SELECT COUNT(*) FROM notes').fetchone()[0] if app.state.__dict__['_state'].setdefault('warm',True) and MEMORY else 0").replace('def connection()','MEMORY=[]\ndef connection()').replace("    return {'id':key","    MEMORY.append(key)\n    return {'id':key"),[schemaWorkflowVerification]),
  ]);
  const evidence=failureEvidence(wrong.output);assert.equal(wrong.code,1);
  assert.match(evidence,/GET \/api\/stats \(step 2 of 3 in the API scenario "First"\) answered HTTP 200 with \{"total": 2/);
  assert.match(evidence,/JSON pointer \/total must be 1, but it is 2/);assert.match(evidence,/JSON pointer \/version must be "1", but it is "1\.0"/,'both problems are reported at once');
  assert.match(failureEvidence(loose.output),/Request model disagrees with canonical binding: \/api\/sum\. POST \/api\/sum: /);
  assert.equal(lost.code,1);assert.match(failureEvidence(lost.output),/Restart persistence value assertion failed: \/total[\s\S]*must be saved in SQLite, not in memory/);
});
