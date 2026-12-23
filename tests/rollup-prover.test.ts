import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {after,test} from 'node:test';
import {toCircuitInput} from '../packages/protocol/src/rollup/client.ts';
import {createRollupProver,createWitnessProgram,runChild,verifyRollupProof,WITNESS_LIMIT_MS} from '../src/rollup/prover.ts';

const toy=(name:string)=>join('tests','fixtures','rollup-toy',name);
const fixture=JSON.parse(readFileSync('tools/vm/testdata/rollup-covenant-snarkjs.json','utf8')) as {clientKey:unknown};
after(async()=>{await (globalThis as {curve_bn128?:{terminate():Promise<void>}}).curve_bn128?.terminate();});
const cli=join(dirname(createRequire(import.meta.url).resolve('snarkjs')),'cli.cjs');
const stub=join('tests','fixtures','witness-stub.mjs');
const toyInput={pub:9n,nf0:0n,nf1:0n,deposit:0n,withdraw:0n,boundaryAsset:0n,destination:0n,w:3n};
const gone=(pid:string)=>{try{process.kill(Number(pid),0);return false;}catch{return true;}};
/** A scratch directory with the toy circuit's input and an empty program log. */
const bench=(t:{after(fn:()=>void):void})=>{
 const dir=mkdtempSync(join(tmpdir(),'rollup-witness-'));t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:10}));
 const file=(name:string)=>join(dir,name);
 writeFileSync(file('input.json'),JSON.stringify(toCircuitInput(toyInput)));writeFileSync(file('log.txt'),'');
 return {file,log:file('log.txt'),lines:()=>readFileSync(file('log.txt'),'utf8').split('\n').filter(Boolean)};
};

test('the prover proves in a child process and refuses a proof of other public signals',async()=>{
 const calls:string[][]=[];
 const prover=createRollupProver({wasm:toy('covenant-client.wasm'),zkey:toy('covenant-client.zkey')},undefined,(file,args)=>{calls.push(args);return runChild(file,args);});
 const input={pub:9n,nf0:0n,nf1:0n,deposit:0n,withdraw:0n,boundaryAsset:0n,destination:0n,w:3n};
 const proof=await prover.prove(input,[9n,0n,0n,0n,0n,0n,0n]);
 assert.deepEqual(calls.map(args=>args.slice(1,3)),[['groth16','fullprove']]);
 assert.equal(await verifyRollupProof(fixture.clientKey,[9n,0n,0n,0n,0n,0n,0n],proof),true);
 await assert.rejects(prover.prove(input,[9n,1n,0n,0n,0n,0n,0n]),/public signals differ/);
});

test('a proving child that does not finish is stopped at its time limit, or when its caller gives up',async()=>{
 await assert.rejects(runChild(process.execPath,['-e','setInterval(()=>{},1000)'],400),/stopped after/);
 const giveUp=new AbortController(),left=runChild(process.execPath,['-e','setInterval(()=>{},1000)'],30_000,giveUp.signal);
 setTimeout(()=>giveUp.abort(),200);
 await assert.rejects(left,{name:'AbortError'});
});

test('a witness program that stays running writes the bytes the command line writes, request after request',async t=>{
 const {file}=bench(t),program=createWitnessProgram(toy('covenant-client.wasm'),undefined,async()=>{throw new Error('the command line ran');});
 t.after(()=>program.close());
 await runChild(process.execPath,[cli,'wtns','calculate',toy('covenant-client.wasm'),file('input.json'),file('cli.wtns')]);
 const want=readFileSync(file('cli.wtns'));
 for(let i=0;i<3;i++){
  await program.calculate(file('input.json'),file(`warm${i}.wtns`));
  assert.deepEqual(readFileSync(file(`warm${i}.wtns`)),want,`request ${i}`);
 }
});

test('a program that dies or answers an error still answers through the command line, says so, and leaves no process',async t=>{
 const warn=t.mock.method(console,'warn',()=>{});
 for(const mode of ['dead','error']){
  const {file,log,lines}=bench(t),calls:string[][]=[];
  const program=createWitnessProgram(`${mode}|${log}`,stub,async(_f,args)=>{calls.push(args);writeFileSync(args[5]!,mode);},WITNESS_LIMIT_MS);
  await program.calculate(file('input.json'),file('one.wtns'));
  await program.calculate(file('input.json'),file('two.wtns'));
  assert.deepEqual([readFileSync(file('one.wtns'),'utf8'),readFileSync(file('two.wtns'),'utf8')],[mode,mode],`${mode}: both requests are answered`);
  assert.deepEqual(calls.map(args=>args.slice(1,3)),[['wtns','calculate'],['wtns','calculate']],`${mode}: by the command line`);
  assert.deepEqual(lines().map(gone),[true,true],`${mode}: each request started a program, and none is left`);
  program.close();
 }
 assert.deepEqual(warn.mock.calls.map(c=>/witness program/.test(String(c.arguments[0]))),[true,true,true,true],'every loss is in the log');
});

test('a request a running program never answers is answered by the command line within the time limit, and the next one by a fresh program',async t=>{
 const {file,log,lines}=bench(t),calls:string[][]=[],limits:unknown[]=[];
 const program=createWitnessProgram(`once|${log}`,stub,async(_f,args,limit)=>{calls.push(args);limits.push(limit);writeFileSync(args[5]!,'command line');},8000);
 t.after(()=>program.close());
 await program.calculate(file('input.json'),file('one.wtns'));
 assert.deepEqual([calls.length,lines().length],[0,1],'the running program answered the first request itself');
 await program.calculate(file('input.json'),file('two.wtns'));
 assert.deepEqual([calls.length,readFileSync(file('two.wtns'),'utf8')],[1,'command line'],'the request it owed was done once by the command line');
 assert.deepEqual(limits,[undefined],'which has the time of any proving process, not the program\'s');
 assert.deepEqual(lines().map(gone),[true],'and the program that owed it is gone');
 await program.calculate(file('input.json'),file('three.wtns'));
 assert.deepEqual([calls.length,lines().length],[1,2],'the next request is answered by a fresh program');
});

test('a proof whose public signals differ ends the running program, and the next proof starts a fresh one',async t=>{
 const {file,log,lines}=bench(t);
 const program=createWitnessProgram(`fine|${log}`,stub,async()=>{throw new Error('the command line ran');},WITNESS_LIMIT_MS);
 t.after(()=>program.close());
 const points={pi_a:['1','2','1'],pi_b:[['1','2'],['3','4'],['1','0']],pi_c:['1','2','1']};
 const prover=createRollupProver({wasm:file('circuit.wasm'),zkey:file('circuit.zkey')},'rapidsnark',async(_f,args)=>{
  writeFileSync(args[2]!,JSON.stringify(points));writeFileSync(args[3]!,JSON.stringify(['9']));
 },program);
 await assert.rejects(prover.prove(toyInput,[1n]),/public signals differ/);
 for(let i=0;i<100&&!gone(lines()[0]!);i++)await new Promise(r=>setTimeout(r,20));
 assert.deepEqual(lines().map(gone),[true],'the program that answered for another statement is gone');
 assert.deepEqual(await prover.prove(toyInput,[9n]),points,'the next proof is served by a fresh program');
 assert.equal(lines().length,2);
});

test('a program whose witness the proof step will not take is replaced before the next proof',async t=>{
 const {file,log,lines}=bench(t);
 const program=createWitnessProgram(`fine|${log}`,stub,async()=>{throw new Error('the command line ran');},WITNESS_LIMIT_MS);
 t.after(()=>program.close());
 const points={pi_a:['1','2','1'],pi_b:[['1','2'],['3','4'],['1','0']],pi_c:['1','2','1']};
 let refuse=true;
 const prover=createRollupProver({wasm:file('circuit.wasm'),zkey:file('circuit.zkey')},'rapidsnark',async(_f,args)=>{
  if(refuse)throw new Error('the witness file is not a witness');
  writeFileSync(args[2]!,JSON.stringify(points));writeFileSync(args[3]!,JSON.stringify(['9']));
 },program);
 await assert.rejects(prover.prove(toyInput,[9n]),/not a witness/);
 for(let i=0;i<100&&!gone(lines()[0]!);i++)await new Promise(r=>setTimeout(r,20));
 assert.deepEqual(lines().map(gone),[true],'the program whose witness was refused is gone');
 refuse=false;
 assert.deepEqual(await prover.prove(toyInput,[9n]),points,'the next proof is served by a fresh program');
 assert.equal(lines().length,2);
});

test('a program killed while it waits costs one request to the command line, and the next starts a fresh program',async t=>{
 const {file,log,lines}=bench(t),calls:string[][]=[];
 const program=createWitnessProgram(`fine|${log}`,stub,async(_f,args)=>{calls.push(args);writeFileSync(args[5]!,'command line');},WITNESS_LIMIT_MS);
 t.after(()=>program.close());
 await program.calculate(file('input.json'),file('one.wtns'));
 assert.deepEqual([lines().length,calls.length],[1,0],'the first request was answered by the program');
 process.kill(Number(lines()[0]!));
 for(let i=0;i<200&&!gone(lines()[0]!);i++)await new Promise(r=>setTimeout(r,20));
 await program.calculate(file('input.json'),file('two.wtns'));
 assert.deepEqual([calls.length,readFileSync(file('two.wtns'),'utf8')],[1,'command line'],'the request that met the dead program was done by the command line');
 await program.calculate(file('input.json'),file('three.wtns'));
 assert.deepEqual([calls.length,lines().length],[1,2],'and the one after it by a fresh program');
});

test('a program that cannot be started is answered by the command line, and the caller stays up',async t=>{
 const {file,log,lines}=bench(t),calls:string[][]=[];
 const program=createWitnessProgram(`fine|${log}`,stub,async(_f,args)=>{calls.push(args);writeFileSync(args[5]!,'command line');},3000);
 t.after(()=>program.close());
 const real=process.execPath;
 let first:Promise<void>;
 try{process.execPath=join(dirname(real),'no-such-node.exe');first=program.calculate(file('input.json'),file('one.wtns'));}finally{process.execPath=real;}
 await first;
 assert.deepEqual([readFileSync(file('one.wtns'),'utf8'),calls.length,lines().length],['command line',1,0],'the command line answered, and no program ever ran');
 await program.calculate(file('input.json'),file('two.wtns'));
 assert.deepEqual([calls.length,lines().length],[1,1],'the next request starts a program');
});

test('two requests that meet a program which died while idle are both answered, and the caller stays up',async t=>{
 const {file,log,lines}=bench(t),calls:string[][]=[];
 const program=createWitnessProgram(`fine|${log}`,stub,async(_f,args)=>{calls.push(args);writeFileSync(args[5]!,'command line');},3000);
 t.after(()=>program.close());
 await program.calculate(file('input.json'),file('one.wtns'));
 process.kill(Number(lines()[0]!));
 for(let i=0;i<200&&!gone(lines()[0]!);i++)await new Promise(r=>setTimeout(r,20));
 await new Promise(r=>setTimeout(r,250));
 await Promise.all([program.calculate(file('input.json'),file('a.wtns')),program.calculate(file('input.json'),file('b.wtns'))]);
 assert.deepEqual([readFileSync(file('a.wtns'),'utf8'),readFileSync(file('b.wtns'),'utf8')],['command line','command line'],'both requests are answered');
 assert.equal(calls.length,2);
 await program.calculate(file('input.json'),file('three.wtns'));
 assert.deepEqual([calls.length,lines().length],[2,2],'and the next request is answered by a fresh program');
});

test('a warm-up computes one witness and proves nothing',async t=>{
 const {file,log,lines}=bench(t),calls:string[][]=[];
 const program=createWitnessProgram(`fine|${log}`,stub,async()=>{throw new Error('the command line ran');},WITNESS_LIMIT_MS);
 t.after(()=>program.close());
 const prover=createRollupProver({wasm:file('circuit.wasm'),zkey:file('circuit.zkey')},'rapidsnark',async(_f,args)=>{calls.push(args);},program);
 await prover.warm!(toyInput);
 assert.deepEqual([lines().length,calls.length],[1,0],'one program answered one witness, and nothing was proved');
 await createRollupProver({wasm:file('circuit.wasm'),zkey:file('circuit.zkey')},'rapidsnark',async()=>{throw new Error('nothing runs');}).warm!(toyInput);
});

test('every child a proof starts is given the signal that ends its pool',async t=>{
 const {file}=bench(t),{signal}=new AbortController(),given:boolean[]=[];
 const run:typeof runChild=async(_f,args,_l,ending)=>{given.push(ending===signal);if(args[1]!=='wtns')throw new Error('far enough');};
 for(const rapidsnark of [undefined,'rapidsnark'])await assert.rejects(createRollupProver({wasm:file('circuit.wasm'),zkey:file('circuit.zkey')},rapidsnark,run,undefined,signal).prove(toyInput,[9n]),/far enough/);
 assert.deepEqual(given,[true,true,true],'the whole proof, then a witness step and a proof step');
});

test('closing a program also ends the command line that stands in for it',async t=>{
 const {file,log}=bench(t);t.mock.method(console,'warn',()=>{});
 let begin!:(signal:AbortSignal)=>void;const running=new Promise<AbortSignal>(resolve=>{begin=resolve;});
 const program=createWitnessProgram(`dead|${log}`,stub,async(_f,_a,_l,signal)=>{begin(signal!);await new Promise((_,reject)=>signal!.addEventListener('abort',()=>reject(signal!.reason)));},WITNESS_LIMIT_MS);
 const lost=assert.rejects(program.calculate(file('input.json'),file('one.wtns')),{name:'AbortError'}),signal=await running;
 program.close();await lost;
 assert.equal(signal.aborted,true);
});

test('a closed program starts nothing and falls back to nothing',async t=>{
 const {file,log,lines}=bench(t);
 const program=createWitnessProgram(`error|${log}`,stub,async()=>{throw new Error('the command line ran');},WITNESS_LIMIT_MS);
 await assert.rejects(program.calculate(file('input.json'),file('one.wtns')),/the command line ran/);
 program.close();
 await assert.rejects(program.calculate(file('input.json'),file('two.wtns')),/closed/);
 assert.deepEqual(lines().map(gone),[true],'the one program it started is gone, and close started none');
});
