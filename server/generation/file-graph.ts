/** Shared by everything that writes files of one build: after the first failure nothing new is requested. */
export class StopSignal{
 error:unknown=undefined;
 private readonly halted=deferred<never>();
 halt(error:unknown):void{if(this.error===undefined){this.error=error;this.halted.reject(error);}}
 /** Waits for a value of another file, which may never be written once the build has stopped. */
 wait<T>(value:Promise<T>):Promise<T>{return Promise.race([value,this.halted.promise]);}
}
export type FileTask={path:string;after:string[];run:()=>Promise<void>};

/**
 * Runs each task as soon as the files it builds on are finished, at most `limit` at a time,
 * in list order when several are ready. After a failure no task is started, but running ones
 * are awaited: their answers are paid for, and saving them lets a resumed build reuse them.
 */
export async function runFileGraph(tasks:FileTask[],limit:number,stop=new StopSignal()):Promise<void>{
 const done=new Set<string>(),waiting=[...tasks],running=new Map<string,Promise<void>>();
 for(;;){
  for(let index=0;stop.error===undefined&&index<waiting.length&&running.size<limit;){
   const task=waiting[index];
   if(!task.after.every(path=>done.has(path))){index++;continue;}
   waiting.splice(index,1);
   running.set(task.path,task.run().then(()=>{done.add(task.path);},error=>{stop.halt(error);}).then(()=>{running.delete(task.path);}));
  }
  if(!running.size)break;
  await Promise.race(running.values());
 }
 if(stop.error!==undefined)throw stop.error;
 if(waiting.length)throw new Error(`Generation order has no start for ${waiting.map(task=>task.path).join(', ')}.`);
}

export type Deferred<T>={promise:Promise<T>;resolve:(value:T)=>void;reject:(error:unknown)=>void};
export function deferred<T>():Deferred<T>{
 let resolve!:(value:T)=>void,reject!:(error:unknown)=>void;
 const promise=new Promise<T>((accept,refuse)=>{resolve=accept;reject=refuse;});
 // A failure is reported by the task that caused it, also when nobody waits for this value.
 promise.catch(()=>undefined);
 return {promise,resolve,reject};
}
