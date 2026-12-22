import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {epochCircuitUrls} from '../src/shielded/epoch-pool.ts';
import type {RollupPoolStatus} from '../src/shielded/pool.ts';

const answers=new Map<string,()=>Response>(),page:string[]=[],pageInit:(RequestInit|undefined)[]=[];
Object.defineProperty(globalThis,'fetch',{value:(input:RequestInfo|URL,init?:RequestInit)=>{
 const url=String(input);page.push(url);pageInit.push(init);
 const answer=answers.get(url);
 return answer?Promise.resolve(answer()):Promise.resolve(new Response('missing',{status:404}));
},writable:true,configurable:true});

Object.defineProperty(globalThis,'__SHIELDED_NATIVE__',{value:{version:1,poolOrigin:'https://shielded.mutinynet.arkade.sh'},configurable:true});
const native=await import('../src/native/index.ts');
const {BUNDLED_PROVING_DIGESTS,bundledProvingFetch}=native;
native.installNativeTransport();

const sha=(bytes:Uint8Array|string)=>createHash('sha256').update(bytes).digest('hex');
const spendWasm=BUNDLED_PROVING_DIGESTS['epoch-spend.wasm']!;
function counted(){
 const asked:string[]=[];
 const network:typeof fetch=async input=>{asked.push(String(input));return new Response('from the pool');};
 return {asked,network};
}

test('the four bundled digests are the ones the pinned manifest names, and nothing else',()=>{
 const circuits=JSON.parse(readFileSync('rollup-keys/genesis-4.json','utf8')).circuits as Record<string,{files:Record<string,string>}>;
 const pinned=['epoch-spend','epoch-join'].flatMap(circuit=>['wasm','zkey'].map(kind=>[`${circuit}.${kind}`,circuits[circuit]!.files[`${circuit}.${kind}`]!]));
 assert.deepEqual(BUNDLED_PROVING_DIGESTS,Object.fromEntries(pinned));
});

test('a bundled digest is read from the package and asks no server, whatever replaced the page fetch',async()=>{
 const {asked,network}=counted();
 page.length=0;
 answers.set('/proving/'+spendWasm+'.bin',()=>new Response('the staged circuit'));
 const response=await bundledProvingFetch(network)('/api/rollup/proving/epoch-spend.wasm?v='+spendWasm);
 assert.equal(await response.text(),'the staged circuit');
 assert.deepEqual(page,['/proving/'+spendWasm+'.bin']);
 assert.deepEqual(asked,[],'nothing left the device');
 assert.equal(globalThis.fetch,native.nativeFetch,'the page fetch was captured before the native transport replaced it');
});

test('another pool\'s digest, a bare path and a path that only looks like a digest go where they go today',async()=>{
 const other='c'.repeat(64);
 for(const url of ['/api/rollup/proving/epoch-spend.wasm?v='+other,'/api/rollup/proving/epoch-spend.wasm','/api/rollup/proving/'+spendWasm+'.wasm?v='+spendWasm,'/api/rollup/status']){
  const {asked,network}=counted();
  page.length=0;
  assert.equal(await (await bundledProvingFetch(network)(url)).text(),'from the pool',url);
  assert.deepEqual(asked,[url],url);
  assert.deepEqual(page,[],url);
 }
});

test('a damaged bundled file still proves, through the server, with one extra request',async()=>{
 const bytes=new TextEncoder().encode('a small circuit stands in for the real one');
 const digests={'epoch-spend.wasm':sha(bytes)},url='/api/rollup/proving/epoch-spend.wasm?v='+digests['epoch-spend.wasm'];
 const asked:RequestCache[]=[];
 const served:typeof fetch=async(_input,init)=>{asked.push(init!.cache!);return new Response(bytes);};
 page.length=0;
 answers.set('/proving/'+digests['epoch-spend.wasm']+'.bin',()=>new Response('damaged'));
 const {loadProvingFile}=await import('../src/shielded/prover.ts');
 assert.deepEqual(await loadProvingFile(url,'auto',bundledProvingFetch(served,digests)),bytes);
 assert.deepEqual(page,['/proving/'+digests['epoch-spend.wasm']+'.bin'],'the package answered once');
 assert.deepEqual(asked,['reload'],'the one retry went to the server, which answered the published bytes');
});

test('the page hands the prover and the send-tab prefetch a package-aware fetcher',()=>{
 const wallet=readFileSync('app/src/RollupWallet.tsx','utf8');
 assert.match(wallet,/const \[provingFetch\]=useState\(\(\)=>sessionFetch&&bundledProvingFetch\(sessionFetch\)\);/);
 assert.ok(wallet.includes("if(tab==='send')prefetchProvingKeys(pool,'spend','',provingFetch);"),'opening Send reads the package');
 assert.ok(wallet.includes('prover:browserProver(()=>poolRef.current??status,privateFetch?bundledProvingFetch(privateFetch):PRIVATE?.fetch)'),'and so does the proof itself');
});

test('opening Send loads both circuit files of a spend from the package and asks the server for nothing',async()=>{
 const wasm=new TextEncoder().encode('a circuit'),zkey=new TextEncoder().encode('a proving key');
 const digests={'epoch-spend.wasm':sha(wasm),'epoch-spend.zkey':sha(zkey)};
 const {asked,network}=counted();
 page.length=0;
 answers.set('/proving/'+digests['epoch-spend.wasm']+'.bin',()=>new Response(wasm));
 answers.set('/proving/'+digests['epoch-spend.zkey']+'.bin',()=>new Response(zkey));
 const {loadProvingFile,prefetchProvingKeys}=await import('../src/shielded/prover.ts');
 const status={proving:{spend:{wasm:digests['epoch-spend.wasm'],zkey:digests['epoch-spend.zkey']}}} as RollupPoolStatus;
 const fetcher=bundledProvingFetch(network,digests),packaged=[digests['epoch-spend.wasm'],digests['epoch-spend.zkey']].map(digest=>'/proving/'+digest+'.bin').sort();
 prefetchProvingKeys(status,'spend','',fetcher);
 assert.deepEqual([...page].sort(),packaged,'opening Send alone starts both reads');
 const urls=epochCircuitUrls('spend',status.proving!);
 assert.deepEqual(await Promise.all([loadProvingFile(urls.wasm,'auto',fetcher),loadProvingFile(urls.zkey,'auto',fetcher)]),[wasm,zkey]);
 assert.deepEqual(asked,[],'a send makes no request for a proving file');
 assert.deepEqual(page.sort(),packaged,'and the payment reads neither a second time');
});

test('a package file whose body cannot be read is asked for once, and the payment goes on through the server',async()=>{
 const bytes=new TextEncoder().encode('the published circuit');
 const digests={'epoch-join.wasm':sha(bytes)},url='/api/rollup/proving/epoch-join.wasm?v='+digests['epoch-join.wasm'];
 const asked:string[]=[];
 const served:typeof fetch=async input=>{asked.push(String(input));return new Response(bytes);};
 page.length=0;
 answers.set('/proving/'+digests['epoch-join.wasm']+'.bin',()=>new Response(new ReadableStream({start(controller){controller.error(new Error('the package could not be read'));}})));
 const {loadProvingFile}=await import('../src/shielded/prover.ts');
 assert.deepEqual(await loadProvingFile(url,'auto',bundledProvingFetch(served,digests)),bytes);
 assert.deepEqual(page,['/proving/'+digests['epoch-join.wasm']+'.bin'],'the package answered once');
 assert.deepEqual(asked,[url],'and the server once');
});

test('a page that refuses to answer for the package sends the request to the server',async()=>{
 const digests={'epoch-join.wasm':'e'.repeat(64)},url='/api/rollup/proving/epoch-join.wasm?v='+digests['epoch-join.wasm'];
 const {asked,network}=counted();
 page.length=0;
 answers.set('/proving/'+digests['epoch-join.wasm']+'.bin',()=>{throw new Error('the package handler failed');});
 assert.equal(await (await bundledProvingFetch(network,digests)(url)).text(),'from the pool');
 assert.deepEqual([page.length,asked],[1,[url]]);
});

test('a package read carries the deadline of the attempt that asked for it',async()=>{
 const controller=new AbortController(),{asked,network}=counted();
 page.length=0;pageInit.length=0;
 answers.set('/proving/'+spendWasm+'.bin',()=>new Response('the staged circuit'));
 await bundledProvingFetch(network)('/api/rollup/proving/epoch-spend.wasm?v='+spendWasm,{priority:'low',signal:controller.signal});
 assert.equal(pageInit[0]?.signal,controller.signal,'a read of the package that never answers is given up on with the attempt');
 assert.deepEqual(asked,[]);
});

test('a missing package file falls back to the server rather than failing the payment',async()=>{
 const digests={'epoch-join.zkey':'d'.repeat(64)},url='/api/rollup/proving/epoch-join.zkey?v='+digests['epoch-join.zkey'];
 const {asked,network}=counted();
 page.length=0;
 assert.equal(await (await bundledProvingFetch(network,digests)(url)).text(),'from the pool');
 assert.deepEqual([page.length,asked],[1,[url]]);
});
