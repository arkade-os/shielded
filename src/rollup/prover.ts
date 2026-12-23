import {execFile,fork,type ChildProcess} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import * as snarkjs from 'snarkjs';
import {toCircuitInput} from '../../packages/protocol/src/rollup/client.ts';
import type {SnarkProof} from './covenant.ts';

export interface CircuitArtifacts {wasm:string;zkey:string}
export interface RollupProver {prove(input:Record<string,unknown>,expected:readonly bigint[]):Promise<SnarkProof>;
 /** Computes one witness and throws it away, so the first proof of a circuit is not the slow one. Without a running program it does nothing. */
 warm?(input:Record<string,unknown>):Promise<void>}
/** One circuit's witness step in a program that stays running, one request at a time. */
export interface WitnessProgram {calculate(input:string,output:string):Promise<void>;restart():void;close():void}

const same=(signals:readonly string[],expected:readonly bigint[])=>signals.length===expected.length&&signals.every((signal,i)=>BigInt(signal)===expected[i]);
const cli=join(dirname(createRequire(import.meta.url).resolve('snarkjs')),'cli.cjs');
/** Far above the slowest proof measured (a 40.7 s join batch through the snarkjs CLI), and still a bound: a renewal, a listing and a follow all wait for the tick a proof runs in. */
export const CHILD_LIMIT_MS=15*60_000;
export const runChild=async(file:string,args:string[],limitMs=CHILD_LIMIT_MS,signal?:AbortSignal)=>{
 try{await promisify(execFile)(file,args,{maxBuffer:16*1024*1024,windowsHide:true,timeout:limitMs,killSignal:'SIGKILL',...(signal?{signal}:{})});}
 catch(error){if((error as {killed?:boolean}).killed)throw new Error(`${file} was stopped after ${Math.round(limitMs/1000)} s without finishing.`);throw error;}
};
export const WITNESS_LIMIT_MS=60_000;
/** How long a program that owes nothing more is given to go before the request it lost falls back to the command line. */
const EXIT_LIMIT_MS=5_000;
const WORKER=fileURLToPath(new URL('./witness-worker.mjs',import.meta.url));
const scratch=async<T>(prefix:string,work:(file:(name:string)=>string)=>Promise<T>):Promise<T>=>{
 const dir=await mkdtemp(join(tmpdir(),prefix));
 try{return await work(name=>join(dir,name));}finally{await rm(dir,{recursive:true,force:true});}
};

/** Keeps one circuit compiled in a forked program. A request that answers late, errors or loses its program ends that program and is then done once by the command line, whose error is the one the caller sees; the next request forks again. */
export function createWitnessProgram(wasm:string,worker=WORKER,fallback=runChild,limitMs=WITNESS_LIMIT_MS):WitnessProgram {
 let child:ChildProcess|undefined,closed=false,requests=0;const ending=new AbortController();
 // A child that never started, or one the system will not signal, still answers every request through the command line.
 const ended=(c:ChildProcess)=>new Promise<void>(resolve=>{
  if(c.exitCode!==null||c.signalCode!==null||!c.pid)return resolve();
  const done=()=>{clearTimeout(timer);c.off('exit',done);c.off('close',done);c.unref();resolve();};
  const timer=setTimeout(done,EXIT_LIMIT_MS);
  c.on('exit',done);c.on('close',done);c.ref();c.kill('SIGKILL');
 });
 // The program's own errors are the program's, however many it has and whoever is waiting: a request only ever hears the first.
 const start=()=>{const c=fork(worker,[wasm,cli],{execArgv:[],stdio:['ignore','ignore','inherit','ipc']});c.on('error',()=>{});return c;};
 const stop=()=>{const c=child;child=undefined;if(c)void ended(c);};
 const ask=(c:ChildProcess,input:string,output:string)=>new Promise<void>((resolve,reject)=>{
  const id=++requests;
  const settle=(error?:Error)=>{clearTimeout(timer);c.off('message',onMessage);c.off('exit',onGone);c.off('error',onGone);error?reject(error):resolve();};
  const onMessage=(m:{id?:number;error?:string})=>{if(m?.id===id)settle(m.error?new Error(m.error):undefined);};
  const onGone=()=>settle(new Error('The witness program stopped before it answered.'));
  const timer=setTimeout(()=>settle(new Error(`The witness program did not answer within ${limitMs/1000} s.`)),limitMs);
  c.on('message',onMessage);c.once('exit',onGone);c.once('error',onGone);
  c.send({id,input,output});
 });
 return {
  async calculate(input,output){
   if(closed)throw new Error('The witness program is closed.');
   // Unreferenced while idle, so a tool or a test that made a prover still exits on its own.
   const c=child??=start();
   c.unref();c.channel?.ref();
   let failed:Error|undefined;
   try{await ask(c,input,output);}catch(error){failed=error as Error;}finally{c.channel?.unref();}
   if(!failed)return;
   if(child===c)child=undefined;
   // The command line writes the same witness file, so the program must be gone before it starts.
   await ended(c);
   if(closed)throw failed;
   console.warn(`[rollup] The witness program of ${basename(wasm)} was lost (${failed.message}); the command line does this request.`);
   // The command line loads the circuit first, so it has the limit of any proving process and not the program's.
   await fallback(process.execPath,[cli,'wtns','calculate',wasm,input,output],undefined,ending.signal);
  },
  restart:stop,
  close(){closed=true;ending.abort();stop();},
 };
}

/**
 * The snarkjs CLI, or its witness step plus the rapidsnark binary when one is configured; both must reproduce the
 * expected public signals. Proving runs in child processes so a batch never stalls the operator's HTTP signing round.
 */
export function createRollupProver(artifacts:CircuitArtifacts,rapidsnark?:string,run=runChild,witness?:WitnessProgram,signal?:AbortSignal):RollupProver {
 const child=(file:string,args:string[])=>run(file,args,undefined,signal);
 const calculate=(input:string,output:string)=>witness?witness.calculate(input,output):child(process.execPath,[cli,'wtns','calculate',artifacts.wasm,input,output]);
 return {
  prove:(input,expected)=>scratch('rollup-prove-',async file=>{
   await writeFile(file('input.json'),JSON.stringify(toCircuitInput(input)));
   let answered=false;
   try{
    if(rapidsnark){
     await calculate(file('input.json'),file('witness.wtns'));answered=true;
     await child(rapidsnark,[artifacts.zkey,file('witness.wtns'),file('proof.json'),file('public.json')]);
    }else await child(process.execPath,[cli,'groth16','fullprove',file('input.json'),artifacts.wasm,artifacts.zkey,file('proof.json'),file('public.json')]);
    const [proof,publicSignals]=await Promise.all(['proof.json','public.json'].map(async name=>JSON.parse(await readFile(file(name),'utf8'))));
    if(!same(publicSignals,expected))throw new Error('Proof public signals differ from the expected statement.');
    return {pi_a:proof.pi_a,pi_b:proof.pi_b,pi_c:proof.pi_c};
   // A program whose answer no later step would take cannot be trusted with the next statement either.
   }catch(error){if(answered)witness?.restart();throw error;}
  }),
  warm:async input=>{if(witness)await scratch('rollup-warm-',async file=>{await writeFile(file('input.json'),JSON.stringify(toCircuitInput(input)));await witness.calculate(file('input.json'),file('witness.wtns'));});},
 };
}

export async function verifyRollupProof(vkey:unknown,publics:readonly bigint[],proof:SnarkProof):Promise<boolean> {
 return snarkjs.groth16.verify(vkey,publics.map(String),proof);
}
