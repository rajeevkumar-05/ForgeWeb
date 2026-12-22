import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProjectRuntime,redactStorage} from '../project-runtime.ts';
import type {ProjectWorkspaceService} from '../project-workspace.ts';

const workspace={get(){return {currentVersion:{id:'version-1'}};}} as unknown as ProjectWorkspaceService;
test('storage viewer masks credentials recursively and bounds long values',()=>{
 assert.deepEqual(redactStorage({name:'Demo',password:'private',nested:{apiKey:'private',token:'private'},note:'gsk_abc123'}),{name:'Demo',password:'[redacted]',nested:{apiKey:'[redacted]',token:'[redacted]'},note:'[redacted]'});
 assert.equal((redactStorage('x'.repeat(5000)) as string).length,2000);
});
test('runtime defaults to stopped and storage rejects invalid paging and injected names before Docker',async()=>{
 const runtime=new ProjectRuntime(workspace,'.forgeweb-data');
 assert.equal((await runtime.status('project')).status,'stopped');
 assert.equal((await runtime.status('project')).url,undefined);
 for(const [collection,offset] of [["x';DROP TABLE records;--",0],['records',-1],['records',NaN],['records',1.5]] as Array<[string,number]>)await assert.rejects(runtime.storage('project',collection,offset),/Invalid collection or page offset/);
});

test('a stopped Docker is reported before any paid request, with what to do',async()=>{
  const {ProjectRuntime}=await import('../project-runtime.ts');
  let ready:(()=>Promise<void>)|undefined;
  const runtime=new ProjectRuntime({setCompiler:(_compiler:unknown,check:()=>Promise<void>)=>{ready=check;}} as never,'unused',{}) as unknown as {docker:(args:string[])=>Promise<string>};
  runtime.docker=async()=>{throw new Error('failed to connect to the docker API');};
  await assert.rejects(ready!(),(error:Error&{code:string})=>{assert.equal(error.code,'VALIDATOR_UNAVAILABLE');assert.match(error.message,/Start Docker/);assert.match(error.message,/no paid model request/);return true;});
  const commands:string[]=[];runtime.docker=async args=>{commands.push(args.slice(0,3).join(' '));return '';};
  await ready!();
  assert.deepEqual(commands,['version --format {{.Server.Version}}','volume inspect forgeweb-runtime-node-deps-v1','volume inspect forgeweb-runtime-python-deps-v1']);
});

test('an isolated check that times out is repeated once locally before it counts as a failure',async()=>{
  const {ProjectRuntime}=await import('../project-runtime.ts');const {ApiError}=await import('../lib.ts');
  const directory=await mkdtemp(join(tmpdir(),'runtime-timeout-'));
  try{
    type Check={status:string;evidence:string};
    let compile:((files:unknown[])=>Promise<Check>)|undefined;
    const runtime=new ProjectRuntime({setCompiler:(compiler:typeof compile)=>{compile=compiler;}} as never,directory,{}) as unknown as {docker:(args:string[],timeout?:number)=>Promise<string>};
    const verify=async(backend:(run:number)=>string|Error)=>{
      const limits:Array<[string,number|undefined]>=[];let runs=0;
      runtime.docker=async(args,timeout)=>{
        if(args[0]!=='run'||!args.includes('python:3.12-slim'))return '';
        limits.push([args[args.indexOf('timeout')+1],timeout]);const result=backend(++runs);if(result instanceof Error)throw result;return result;
      };
      const check=await compile!([{path:'frontend/src/main.tsx',content:'',digest:'',requirementIds:[]}]);return {check,limits};
    };
    const timeout=()=>new ApiError(503,'RUNTIME_TIMEOUT','Docker run failed or timed out. ');
    const recovered=await verify(run=>run===1?timeout():'FORGEWEB_BACKEND_EVIDENCE {}');
    assert.equal(recovered.check.status,'passed',recovered.check.evidence);
    assert.deepEqual(recovered.limits,[['60',70_000],['120',130_000]]);
    const stuck=await verify(timeout);
    assert.equal(stuck.check.status,'failed');assert.equal(stuck.limits.length,2,'it does not loop');
    assert.match(stuck.check.evidence,/The backend check did not finish within 60 seconds, nor within 120 seconds on a second run/);
    const broken=await verify(()=>new ApiError(503,'RUNTIME_DOCKER_FAILED','Docker run failed or timed out. ImportError: x'));
    assert.equal(broken.limits.length,1,'a real error is reported at once');assert.match(broken.check.evidence,/ImportError/);
    const refused=()=>new ApiError(503,'RUNTIME_NOT_STARTED','Docker run failed or timed out. port is already allocated');
    assert.equal((await verify(run=>run===1?refused():'FORGEWEB_BACKEND_EVIDENCE {}')).check.status,'passed','a container that did not start is started again');
    await assert.rejects(verify(refused),{code:'VALIDATOR_UNAVAILABLE'},'Docker trouble is never reported as an error in the source');
  }finally{await rm(directory,{recursive:true,force:true});}
});
