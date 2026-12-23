import assert from 'node:assert/strict';
import test from 'node:test';
import {EsploraProvider,RestIndexerProvider,type SubscriptionResponse,type VirtualCoin} from '@arkade-os/sdk';
import {AsyncQueue,ISOLATED_RETRIES,ISOLATED_RETRY_CAP_MS,ISOLATED_RETRY_MS,IsolatedIndexerProvider,IsolatedOnchainProvider,answerOwnBoarding,ownBoardingOf,type OwnBoardingWallet} from '../src/native/providers.ts';
import {bindNativeProvider} from '../src/native/transport.ts';
import {NativeBridge,type NativeBackend} from '../src/native/transport.ts';
import {NativePolicy} from '../src/native/policy.ts';

const coin=(txid:string,vout=0)=>({txid,vout,script:'script'} as VirtualCoin);
const on=(script:string,txid:string)=>({...coin(txid),script,isSpent:false,isSwept:false,isUnrolled:false} as VirtualCoin);
/** Runs every timer at once and keeps the delays, so a backoff schedule is assertable instead of waited out. */
const instantTimers=(t:{mock:{method:typeof import('node:test').mock.method}})=>{
 const delays:number[]=[],timer=globalThis.setTimeout;
 t.mock.method(globalThis,'setTimeout',((run:()=>void,ms:number)=>{delays.push(ms);return timer(run,0);}) as never);
 return {delays,backoffs:()=>delays.filter(ms=>ms>=ISOLATED_RETRY_MS)};
};
const settle=async()=>{for(let i=0;i<40;i++)await new Promise(resolve=>setImmediate(resolve));};
// A macrotask per round, so a backoff timer gets its turn even when it is mocked to fire at once.
const waitUntil=async(ready:()=>boolean,rounds=400)=>{for(let i=0;i<rounds&&!ready();i++)await new Promise(resolve=>setTimeout(resolve,1));return ready();};
const nextFor=async(stream:AsyncIterableIterator<SubscriptionResponse>,script:string,pick:(event:SubscriptionResponse)=>boolean)=>{
 for(let round=0;round<400;round++){
  const next=await stream.next();
  assert.equal(next.done,false,'the logical stream closed instead of isolating one script');
  if(next.value!.scripts[0]===script&&pick(next.value!))return next.value!;
 }
 throw new Error(`no matching ${script} event`);
};
test('retired provider rejects later calls and internal continuation before another dispatch',async()=>{
 let generation=1,dispatches=0,release!:()=>void;
 const check=()=>{if(generation!==1)throw new Error('provider generation retired');};
 const provider=bindNativeProvider({serverUrl:'https://ark.example',async pages(){
  void this.serverUrl;dispatches++;await new Promise<void>(resolve=>{release=resolve;});
  void this.serverUrl;dispatches++;
 },getSubscription(){return {async next(){dispatches++;return {done:false,value:1};},async return(){return {done:true,value:undefined};},[Symbol.asyncIterator](){return this;}};}},check);
 const pending=provider.pages();await new Promise(r=>setTimeout(r,0));generation=2;release();await assert.rejects(pending,/retired/);assert.equal(dispatches,1);
 assert.throws(()=>provider.pages(),/retired/);assert.equal(dispatches,1);
});
test('session-bound iterators reject later next calls while cleanup remains callable',async()=>{
 let live=true,reads=0,closed=0;
 const provider=bindNativeProvider({getSubscription(){return {async next(){reads++;return {done:false,value:1};},async return(){closed++;return {done:true,value:undefined};},[Symbol.asyncIterator](){return this;}};},async unsubscribeForScripts(){closed++;}},()=>{if(!live)throw new Error('retired');});
 const iterator=provider.getSubscription();assert.equal((await iterator.next()).value,1);live=false;
 await assert.rejects(iterator.next(),/retired/);assert.equal(reads,1);
 await iterator.return();await provider.unsubscribeForScripts();assert.ok(closed>=2);
});
test('an actual SDK indexer retry cannot dispatch through a resumed generation',async()=>{
 let generation=1,dispatches=0;const original=globalThis.fetch;
 const api:NativeBackend={invoke:async(command)=>{
  if(command==='native_scope')return {id:'scope',generation};
  if(command==='native_http'){dispatches++;generation=3;bridge.acceptStatus({phase:'ready',generation});return {generation:1,status:503,headers:[],bodyBase64:'e30='};}
 },channel:()=>({})};
 const policy=new NativePolicy('https://pool.example');policy.registerArk('https://ark.example','https://ark.example');const bridge=new NativeBridge(api,policy);bridge.acceptStatus({phase:'ready',generation});
 const provider=new RestIndexerProvider(bridge.sessionUrl('https://ark.example'));globalThis.fetch=(input,init)=>bridge.fetch(input,init);
 try{await assert.rejects(provider.getVtxos({scripts:['aa']}));assert.equal(dispatches,1);}finally{globalThis.fetch=original;}
});
test('isolated indexer drains each item and paginates the merged unique result',async()=>{
 const calls:any[]=[],base=new RestIndexerProvider('https://ark.example');
 base.getVtxos=async opts=>{calls.push(opts);return {vtxos:opts?.scripts?.[0]==='a'?[coin('a'),coin('b')]:[coin('b'),coin('c')]};};
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,base);
 assert.deepEqual(await p.getVtxos({scripts:['a','b'],pageIndex:2,pageSize:2}),{vtxos:[coin('c')],page:{current:2,next:2,total:2}});
 assert.equal(calls.length,2);assert.ok(calls.every(c=>c.scripts.length===1&&c.pageIndex===1&&c.pageSize===100));
 for(const pageIndex of [0,1])assert.deepEqual(await p.getVtxos({scripts:['a','b'],pageIndex,pageSize:2}),{vtxos:[coin('a'),coin('b')],page:{current:1,next:2,total:2}});
 assert.deepEqual(await p.getVtxos({scripts:['a','b'],pageIndex:3,pageSize:2}),{vtxos:[],page:{current:3,next:2,total:2}});
});

test('installed SDK splits transaction and boarding lookups before dispatch',async t=>{
 const a='ab'.repeat(32),b='bc'.repeat(32),indexer='https://ark.example',p=new IsolatedIndexerProvider(indexer),policy=new NativePolicy('https://pool.example');
 policy.registerArk(indexer,indexer);
 const calls:string[]=[];
 t.mock.method(globalThis,'fetch',async(input:RequestInfo|URL)=>{
  const url=new URL(String(input));assert.equal(policy.classify(url.href).purpose,'indexer');calls.push(url.searchParams.toString());
  if(url.pathname==='/v1/indexer/virtualTxs')return Response.json({txs:[url.searchParams.get('txids')]});
  assert.equal(url.pathname,'/v1/indexer/utxos');
  const [txid,vout]=url.searchParams.get('outpoints')!.split(':');
  return Response.json({utxos:[{outpoint:{txid,vout:Number(vout)},amount:'1000',script:'aa',spend:{txid:'ef'.repeat(32)}}]});
 });
 assert.deepEqual((await p.getVirtualTxs([b,a,b])).txs,[a,b]);
 const outpoints=[{txid:b,vout:1},{txid:a,vout:2},{txid:b,vout:1}];
 const {utxos,page}=await p.getUtxos({outpoints,pageIndex:2,pageSize:1});
 assert.deepEqual(utxos.map(({txid,vout})=>({txid,vout})),[outpoints[0]]);assert.deepEqual(page,{current:2,next:2,total:2});
 assert.deepEqual(calls.sort(),[`outpoints=${a}%3A2`,`outpoints=${b}%3A1`,`txids=${a}`,`txids=${b}`]);
 await assert.rejects(p.getUtxos({scripts:['aa']}));assert.equal(calls.length,4);
});
test('boarding checks reject replies for a different outpoint or with multiple spends',async()=>{
 const item={txid:'ab'.repeat(32),vout:1},coin={...item,value:1000,script:'aa',spentBy:'cd'.repeat(32)};
 const base=new RestIndexerProvider('https://ark.example'),provider=new IsolatedIndexerProvider('https://ark.example',undefined,base);
 for(const utxos of [[{...coin,vout:2}],[coin,coin]]){
  base.getUtxos=async()=>({utxos});
  await assert.rejects(provider.getUtxos({outpoints:[item]}),/Invalid isolated boarding spend/);
 }
 base.getUtxos=async()=>({utxos:[]});assert.deepEqual(await provider.getUtxos({outpoints:[item]}),{utxos:[]});
});
test('isolated reads accept Arkd empty pages through the installed SDK',async()=>{
 const original=globalThis.fetch,calls:URL[]=[],p=new IsolatedIndexerProvider('https://ark.example');
 globalThis.fetch=async input=>{calls.push(new URL(String(input)));return Response.json({vtxos:[],page:{current:1,next:0,total:0}});};
 try{
  for(const selector of [{scripts:['empty']},{outpoints:[{txid:'a'.repeat(64),vout:0}]}]){
   assert.deepEqual(await p.getVtxos(selector),{vtxos:[]});
   assert.deepEqual(await p.getVtxos({...selector,pageIndex:0,pageSize:2}),{vtxos:[],page:{current:1,next:0,total:0}});
  }
  assert.equal(calls.length,4);assert.ok(calls.every(url=>url.searchParams.get('page.index')==='1'&&url.searchParams.get('page.size')==='100'));
 }finally{globalThis.fetch=original;}
});

test('isolated reads drain Arkd page counts through the installed SDK',async()=>{
 const original=globalThis.fetch,all=Array.from({length:106},(_,n)=>({outpoint:{txid:n.toString(16).padStart(64,'0'),vout:0},createdAt:'1',expiresAt:null,amount:'1',script:'aa',isPreconfirmed:false,isSwept:false,isUnrolled:false,isSpent:false,commitmentTxids:[]}));
 try{
  for(const selector of [{scripts:['aa']},{outpoints:[{txid:'a'.repeat(64),vout:0}]}]){
   const calls:URL[]=[];globalThis.fetch=async input=>{const url=new URL(String(input)),index=Math.max(1,Number(url.searchParams.get('page.index')));calls.push(url);return Response.json({vtxos:all.slice((index-1)*100,index*100),page:{current:index,next:Math.min(index+1,2),total:2}});};
   const result=await new IsolatedIndexerProvider('https://ark.example').getVtxos({...selector,spendableOnly:true});
   assert.deepEqual(result.vtxos.map(v=>v.txid),all.map(v=>v.outpoint.txid));
   assert.deepEqual(calls.map(url=>url.searchParams.get('page.index')),['1','2']);
   assert.ok(calls.every(url=>url.searchParams.getAll('scripts').length+url.searchParams.getAll('outpoints').length===1&&url.searchParams.get('page.size')==='100'&&url.searchParams.get('spendableOnly')==='true'));
  }
 }finally{globalThis.fetch=original;}
});

test('isolated reads follow short server pages for single and multiple selectors',async()=>{
 for(const scripts of [['a'],['a','b']]){
  const calls:any[]=[],base=new RestIndexerProvider('https://ark.example'),all=Array.from({length:106},(_,n)=>coin('a'+String(n).padStart(3,'0')));
  base.getVtxos=async opts=>{calls.push(opts);const index=opts?.pageIndex??1;return opts?.scripts?.[0]==='a'?{vtxos:all.slice((index-1)*100,index*100),page:{current:index,next:Math.min(index+1,2),total:2}}:{vtxos:[coin('b')]};};
  const p=new IsolatedIndexerProvider('https://ark.example',undefined,base),result=await p.getVtxos({scripts});
  assert.deepEqual(result.vtxos.map(v=>v.txid),[...all.map(v=>v.txid),...(scripts.length===2?['b']:[])]);
  assert.ok(calls.every(call=>call.scripts.length===1&&call.pageSize===100));
  assert.deepEqual(calls.filter(call=>call.scripts[0]==='a').map(call=>call.pageIndex),[1,2]);
 }
});

test('isolated reads reject pagination that cannot advance without repeating a request',async()=>{
 for(const page of [{current:2,next:3,total:3},{current:1,next:1,total:2},{current:1,next:3,total:2},{current:1,next:3,total:3},{current:1,next:0,total:-1},{current:1,next:0.5,total:1},{current:1,next:1,total:1.5}]){
  let calls=0;const base=new RestIndexerProvider('https://ark.example');base.getVtxos=async()=>{calls++;return {vtxos:[coin('a')],page};};
  await assert.rejects(new IsolatedIndexerProvider('https://ark.example',undefined,base).getVtxos({scripts:['a']}),/page/i);assert.equal(calls,1);
 }
});
test('isolated reads accept terminal pages whose next marker is omitted or reset',async()=>{
 for(const {page,items} of [{page:{current:1,next:0,total:0},items:[]},{page:{current:1,next:2,total:1},items:[coin('a')]},{page:{current:1,next:0,total:1},items:[coin('a')]}]){
  const base=new RestIndexerProvider('https://ark.example');base.getVtxos=async()=>({vtxos:items,page});
  assert.deepEqual((await new IsolatedIndexerProvider('https://ark.example',undefined,base).getVtxos({scripts:['a']})).vtxos,items);
 }
});
test('isolated reads accept an empty terminal page after the server result shrinks',async()=>{
 const calls:number[]=[],base=new RestIndexerProvider('https://ark.example');
 base.getVtxos=async opts=>{calls.push(opts!.pageIndex!);return opts!.pageIndex===1?{vtxos:[coin('a')],page:{current:1,next:2,total:2}}:{vtxos:[],page:{current:2,next:1,total:1}};};
 assert.deepEqual((await new IsolatedIndexerProvider('https://ark.example',undefined,base).getVtxos({scripts:['a']})).vtxos,[coin('a')]);assert.deepEqual(calls,[1,2]);
});
test('a live logical subscription receives scripts added later on separate server ids',async()=>{
 const subscribed:any[]=[],removed:string[]=[],sources=new Map<string,AsyncQueue<SubscriptionResponse>>(),base=new RestIndexerProvider('https://ark.example');
 // Stubbed so the seed read answers here: a real one leaves the SDK's own 250 ms indexer retry arming timers that no teardown can cancel.
 base.getVtxos=async()=>({vtxos:[]});
 base.subscribeForScripts=async(scripts,existing)=>{subscribed.push({scripts,existing});const id='remote-'+scripts[0];sources.set(id,new AsyncQueue());return id;};
 base.unsubscribeForScripts=async id=>{removed.push(id);sources.get(id)?.end();};
 base.getSubscription=(id,signal)=>{const source=sources.get(id)!;signal.addEventListener('abort',()=>source.end(),{once:true});return source;};
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,base),id=await p.subscribeForScripts(['a']),abort=new AbortController(),iterator=p.getSubscription(id,abort.signal);
 const a=iterator.next();await p.subscribeForScripts(['a','b'],id);sources.get('remote-b')!.push({scripts:['b'],newVtxos:[],spentVtxos:[],sweptVtxos:[]});
 assert.deepEqual((await a).value?.scripts,['b']);assert.ok(subscribed.every(c=>c.scripts.length===1&&c.existing===undefined));
 await p.unsubscribeForScripts(id,['a']);assert.deepEqual(removed,['remote-a']);
 await iterator.return?.();assert.equal(abort.signal.aborted,false);await p.unsubscribeForScripts(id);assert.deepEqual(removed,['remote-a','remote-b']);
});
test('an aborted subscription creation cleans up its late server id, whatever the reason was',async()=>{
 for(const reason of [undefined,false]){
  let release!:(id:string)=>void;const removed:string[]=[],base=new RestIndexerProvider('https://ark.example');
  base.subscribeForScripts=()=>new Promise(r=>{release=r;});base.unsubscribeForScripts=async id=>{removed.push(id);};
  const p=new IsolatedIndexerProvider('https://ark.example',undefined,base),abort=new AbortController(),pending=p.subscribeForScripts(['a'],undefined,abort.signal);
  await new Promise(r=>setTimeout(r,0));abort.abort(reason);release('late');await assert.rejects(pending,error=>error===abort.signal.reason);assert.deepEqual(removed,['late']);
 }
});
test('retiring a logical stream rejects an already waiting next call',async()=>{
 const base=new RestIndexerProvider('https://ark.example');base.getVtxos=async()=>({vtxos:[]});base.subscribeForScripts=async()=> 'remote';base.getSubscription=(_id,signal)=>{const queue=new AsyncQueue<SubscriptionResponse>();signal.addEventListener('abort',()=>queue.end(),{once:true});return queue;};
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,base),id=await p.subscribeForScripts(['a']),stream=p.getSubscription(id,new AbortController().signal),next=stream.next();p.retire();await assert.rejects(next,/retired/i);
});
test('a large multi-item read limits concurrent requests',async()=>{
 let active=0,maximum=0;const base=new RestIndexerProvider('https://ark.example');base.getVtxos=async()=>{active++;maximum=Math.max(maximum,active);await new Promise(r=>setTimeout(r,1));active--;return {vtxos:[]};};
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,base);await p.getVtxos({scripts:Array.from({length:30},(_,i)=>String(i))});assert.equal(maximum,4);
});
test('ninety watched scripts preserve per-item receive and spend events beyond the stream budget',async()=>{
 const scripts=Array.from({length:90},(_,i)=>'s'+i),subscriptions:string[][]=[],reads:string[][]=[],base=new RestIndexerProvider('https://ark.example');let spent=false,swept=false;
 base.subscribeForScripts=async(items)=>{subscriptions.push(items);return 'remote-'+items[0];};base.unsubscribeForScripts=async()=>{};
 base.getSubscription=(_id,signal)=>{const q=new AsyncQueue<SubscriptionResponse>();signal.addEventListener('abort',()=>q.end(),{once:true});return q;};
 base.getVtxos=async opts=>{const items=opts!.scripts!;reads.push(items);return {vtxos:[{...coin(items[0]!),script:items[0]!,isSpent:spent&&items[0]==='s69',isSwept:swept&&items[0]==='s70',isUnrolled:false,assets:[{assetId:'asset',amount:4n}]}]};};
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,base,2),id=await p.subscribeForScripts(scripts),abort=new AbortController(),stream=p.getSubscription(id,abort.signal),received=new Set<string>();
 while(received.size<58){const event=await stream.next();assert.equal(event.done,false);for(const c of event.value!.newVtxos)received.add(c.script);}
 assert.equal(subscriptions.length,32);assert.ok(subscriptions.every(items=>items.length===1));assert.ok(received.has('s69'));
 spent=true;const changed=await stream.next();assert.equal(changed.value?.spentVtxos[0]?.script,'s69');swept=true;const sweep=await stream.next();assert.equal(sweep.value?.sweptVtxos[0]?.script,'s70');assert.equal(sweep.value?.spentVtxos[0]?.isSwept,true);
 assert.ok(reads.every(items=>items.length===1));abort.abort();p.retire();
});
test('an indexer provider built with no stream reservations polls every script instead of subscribing',async()=>{
 const base=new RestIndexerProvider('https://ark.example'),polled=new Map<string,SubscriptionResponse>();
 base.subscribeForScripts=async()=>{throw new Error('a stream was reserved');};
 base.getVtxos=async opts=>{const script=opts!.scripts![0]!;return {vtxos:[{...coin('t'+script),script,isSpent:false,isSwept:false,isUnrolled:false}]};};
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,base,20_000,0),abort=new AbortController(),stream=p.getSubscription(await p.subscribeForScripts(['a','b']),abort.signal);
 while(polled.size<2){const event=(await stream.next()).value!;polled.set(event.scripts[0]!,event);}
 for(const script of ['a','b'])assert.deepEqual(polled.get(script)!.newVtxos.map(c=>c.script),[script]);
 abort.abort();p.retire();
 const subscribed:string[][]=[],streaming=new RestIndexerProvider('https://ark.example');
 streaming.subscribeForScripts=async scripts=>{subscribed.push(scripts);return 'remote-1';};streaming.unsubscribeForScripts=async()=>{};
 const q=new IsolatedIndexerProvider('https://ark.example',undefined,streaming);await q.unsubscribeForScripts(await q.subscribeForScripts(['a']));
 assert.deepEqual(subscribed,[['a']],'the three-argument default still reserves a stream');
});
test('script subscriptions register four at a time, and a refusal or an ended signal registers none and keeps every reservation',async()=>{
 let active=0,maximum=0,refuse='';const opened:string[]=[],removed:string[]=[],base=new RestIndexerProvider('https://ark.example');
 base.getVtxos=async()=>({vtxos:[]});
 base.subscribeForScripts=async scripts=>{
  active++;maximum=Math.max(maximum,active);await new Promise(r=>setTimeout(r,1));active--;
  if(scripts[0]===refuse)throw new Error('the indexer refused this script');
  opened.push('remote-'+scripts[0]);return 'remote-'+scripts[0];
 };
 base.unsubscribeForScripts=async id=>{removed.push(id);};
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,base,20_000,12),scripts=Array.from({length:12},(_,i)=>'s'+i);
 refuse='s7';
 await assert.rejects(p.subscribeForScripts(scripts),/refused this script/);
 assert.equal(maximum,4,'four registrations run side by side');
 assert.deepEqual([...removed].sort(),[...opened].sort(),'a refusal leaves no server subscription behind');
 refuse='';opened.length=0;removed.length=0;
 const id=await p.subscribeForScripts(scripts);
 assert.equal(opened.length,12,'every reservation the refused round took is free again, so the whole budget is available');
 await p.unsubscribeForScripts(id);
 assert.deepEqual([...removed].sort(),[...opened].sort());
 const abort=new AbortController(),stopAt='s3';
 opened.length=0;removed.length=0;
 base.subscribeForScripts=async scripts=>{if(scripts[0]===stopAt)abort.abort();await new Promise(r=>setTimeout(r,1));opened.push('remote-'+scripts[0]);return 'remote-'+scripts[0];};
 await assert.rejects(p.subscribeForScripts(scripts,undefined,abort.signal),{name:'AbortError'});
 assert.deepEqual([...removed].sort(),[...opened].sort(),'a signal that ends mid-round leaves no server subscription behind either');
 opened.length=0;removed.length=0;
 const again=await p.subscribeForScripts(scripts);
 assert.equal(opened.length,12,'and every reservation it took is free again');
 await p.unsubscribeForScripts(again);
});
const streamFixture=(coins:Map<string,VirtualCoin[]>,read?:(script:string)=>void)=>{
 const opens=new Map<string,number>(),open=new Map<string,AsyncQueue<SubscriptionResponse>>(),base=new RestIndexerProvider('https://ark.example');
 base.getVtxos=async opts=>{const script=opts!.scripts![0]!;read?.(script);return {vtxos:coins.get(script)??[]};};
 base.subscribeForScripts=async scripts=>'remote-'+scripts[0];
 base.unsubscribeForScripts=async()=>{};
 base.getSubscription=(id,signal)=>{
  opens.set(id,(opens.get(id)??0)+1);
  const queue=new AsyncQueue<SubscriptionResponse>();open.set(id,queue);
  signal.addEventListener('abort',()=>queue.end(),{once:true});return queue;
 };
 return {base,opens,on:(id:string)=>open.get(id)!};
};
test('a refused script stream reports the coin that landed while it backed off, and its sibling stays open',async t=>{
 const timers=instantTimers(t),coins=new Map<string,VirtualCoin[]>([['ark',[]],['other',[on('other','b0')]]]);
 const f=streamFixture(coins),p=new IsolatedIndexerProvider('https://ark.example',undefined,f.base),abort=new AbortController();
 const stream=p.getSubscription(await p.subscribeForScripts(['ark','other']),abort.signal);
 try{
  f.on('remote-other').push({scripts:['other'],newVtxos:[on('other','b0')],spentVtxos:[],sweptVtxos:[]});
  await nextFor(stream,'other',event=>event.newVtxos.some(c=>c.txid==='b0'));
  // The exit refuses only this script's stream; the faucet deposit lands while it is down.
  f.on('remote-ark').fail(new Error('429 Too Many Requests'));
  coins.set('ark',[on('ark','deposit')]);
  const caught=await nextFor(stream,'ark',event=>event.newVtxos.some(c=>c.txid==='deposit'));
  assert.deepEqual(caught.spentVtxos,[]);
  coins.set('other',[on('other','b0'),on('other','b1')]);
  f.on('remote-other').push({scripts:['other'],newVtxos:[on('other','b1')],spentVtxos:[],sweptVtxos:[]});
  await nextFor(stream,'other',event=>event.newVtxos.some(c=>c.txid==='b1'));
  assert.equal(f.opens.get('remote-other'),1,'the sibling stream was never reopened, so it was never torn down');
  assert.equal(f.opens.get('remote-ark'),2);
  assert.ok(timers.backoffs().length>=1,'the refused script backed off before resuming');
 }finally{abort.abort();p.retire();}
});
test('a catch-up read that keeps failing is owed on the same budget, never swallowed',async t=>{
 const timers=instantTimers(t),coins=new Map<string,VirtualCoin[]>([['ark',[]]]);
 let refuse=false,reads=0;
 const f=streamFixture(coins,()=>{reads++;if(refuse)throw new Error('429 Too Many Requests');});
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,f.base),abort=new AbortController();
 const stream=p.getSubscription(await p.subscribeForScripts(['ark']),abort.signal);
 try{
  assert.ok(await waitUntil(()=>reads===1),'the seed read gave it a baseline');
  refuse=true;
  f.on('remote-ark').fail(new Error('the stream dropped'));
  await assert.rejects(stream.next(),/429 Too Many Requests/);
  assert.ok(timers.backoffs().length>=ISOLATED_RETRIES,'the owed read retried on the backoff before the stream was handed over');
 }finally{abort.abort();p.retire();}
});
test('a stream spend is not walked back by an older catch-up read still in flight',async t=>{
 instantTimers(t);
 const unspent=on('ark','x'),spent={...unspent,isSpent:true,spentBy:'ab'.repeat(32)} as VirtualCoin;
 const coins=new Map<string,VirtualCoin[]>([['ark',[unspent]]]);
 let reads=0,hold:(()=>void)|undefined;
 const f=streamFixture(coins,()=>{reads++;});
 const inner=f.base.getVtxos.bind(f.base);
 f.base.getVtxos=async opts=>{const result=await inner(opts);if(reads===2)await new Promise<void>(resolve=>{hold=resolve;});return result;};
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,f.base),abort=new AbortController();
 const stream=p.getSubscription(await p.subscribeForScripts(['ark']),abort.signal),seen:SubscriptionResponse[]=[];
 void (async()=>{try{for await(const event of stream)seen.push(event);}catch{}})();
 try{
  assert.ok(await waitUntil(()=>reads===1),'the seed read recorded the coin unspent');
  f.on('remote-ark').fail(new Error('429 Too Many Requests'));
  assert.ok(await waitUntil(()=>hold!==undefined),'the catch-up read is in flight with the older view');
  coins.set('ark',[spent]);
  f.on('remote-ark').push({scripts:['ark'],newVtxos:[],spentVtxos:[spent],sweptVtxos:[]});
  assert.ok(await waitUntil(()=>seen.some(e=>e.spentVtxos.some(c=>c.txid==='x'))),'the stream spend was announced');
  hold?.();await settle();
  assert.equal(seen.filter(e=>e.spentVtxos.some(c=>c.txid==='x')).length,1,'the spend was announced once');
  assert.ok(!seen.some(e=>e.newVtxos.some(c=>c.txid==='x')),'the older read never walked it back to unspent');
 }finally{abort.abort();p.retire();}
});
test('a stream that resumes to a read missing a coin it had reported is handed to the SDK',async t=>{
 instantTimers(t);
 const coins=new Map<string,VirtualCoin[]>([['ark',[on('ark','x')]]]);
 const f=streamFixture(coins),p=new IsolatedIndexerProvider('https://ark.example',undefined,f.base),abort=new AbortController();
 const stream=p.getSubscription(await p.subscribeForScripts(['ark']),abort.signal);
 try{
  f.on('remote-ark').push({scripts:['ark'],newVtxos:[on('ark','x')],spentVtxos:[],sweptVtxos:[]});
  await nextFor(stream,'ark',event=>event.newVtxos.some(c=>c.txid==='x'));
  coins.set('ark',[]);
  f.on('remote-ark').fail(new Error('429 Too Many Requests'));
  await assert.rejects(nextFor(stream,'ark',()=>false),/lost a coin/);
 }finally{abort.abort();p.retire();}
});
test('a stream whose seed read never answered is handed to the SDK instead of resuming unchecked',async t=>{
 instantTimers(t);
 const f=streamFixture(new Map(),()=>{throw new Error('403 through this exit');});
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,f.base),abort=new AbortController();
 const stream=p.getSubscription(await p.subscribeForScripts(['ark']),abort.signal);
 try{
  await settle();
  f.on('remote-ark').fail(new Error('429 Too Many Requests'));
  await assert.rejects(stream.next(),/no snapshot to catch up against/);
  assert.equal(f.opens.get('remote-ark'),1,'it never resumed on an unchecked snapshot');
 }finally{abort.abort();p.retire();}
});
test('an event on the reopened stream during the catch-up read is delivered, not lost in the gap',async t=>{
 instantTimers(t);
 const coins=new Map<string,VirtualCoin[]>([['ark',[]]]);let hold:(()=>void)|undefined,reads=0;
 const f=streamFixture(coins),base=f.base,inner=base.getVtxos.bind(base);
 base.getVtxos=async opts=>{if(++reads>1)await new Promise<void>(resolve=>{hold=resolve;});return inner(opts);};
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,base),abort=new AbortController();
 const stream=p.getSubscription(await p.subscribeForScripts(['ark']),abort.signal);
 try{
  assert.ok(await waitUntil(()=>reads===1));
  f.on('remote-ark').fail(new Error('429 Too Many Requests'));
  assert.ok(await waitUntil(()=>f.opens.get('remote-ark')===2),'the stream reopened');
  assert.ok(await waitUntil(()=>hold!==undefined),'the catch-up read was issued after the reopen and is still pending');
  f.on('remote-ark').push({scripts:['ark'],newVtxos:[on('ark','mid')],spentVtxos:[],sweptVtxos:[]});
  await nextFor(stream,'ark',event=>event.newVtxos.some(c=>c.txid==='mid'));
  hold?.();
 }finally{abort.abort();p.retire();}
});
test('a polled script spends its budget on consecutive failures only, not on failures split by good reads',async t=>{
 const timers=instantTimers(t),base=new RestIndexerProvider('https://ark.example');
 let reads=0,coins:VirtualCoin[]=[];
 base.getVtxos=async()=>{reads++;if(reads%2===0)throw new Error('403 through this exit');coins=[...coins,on('ark','c'+reads)];return {vtxos:coins};};
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,base,1,0),abort=new AbortController();
 const stream=p.getSubscription(await p.subscribeForScripts(['ark']),abort.signal);
 try{
  for(let n=0;n<ISOLATED_RETRIES*2;n++)assert.equal((await stream.next()).done,false,'the budget closed a stream whose failures were not consecutive');
  const backoffs=timers.backoffs();
  assert.ok(backoffs.length>=ISOLATED_RETRIES,`more failures than the budget (${backoffs.length}), yet the stream stayed open`);
  assert.ok(backoffs.every(ms=>ms<=ISOLATED_RETRY_MS*1.25),'a good read restarts the backoff at its floor');
 }finally{abort.abort();p.retire();}
});
test('a refused polled script reports the coin from its backoff without disturbing the other poll',async t=>{
 const timers=instantTimers(t),coins=new Map<string,VirtualCoin[]>([['ark',[]],['other',[on('other','b0')]]]);
 let refuse=true;const base=new RestIndexerProvider('https://ark.example');
 base.getVtxos=async opts=>{const script=opts!.scripts![0]!;if(script==='ark'&&refuse)throw new Error('403 through this exit');return {vtxos:coins.get(script)??[]};};
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,base,1,0),abort=new AbortController();
 const stream=p.getSubscription(await p.subscribeForScripts(['ark','other']),abort.signal);
 try{
  await nextFor(stream,'other',event=>event.newVtxos.some(c=>c.txid==='b0'));
  coins.set('ark',[on('ark','deposit')]);refuse=false;
  const caught=await nextFor(stream,'ark',event=>event.newVtxos.some(c=>c.txid==='deposit'));
  assert.deepEqual(caught.sweptVtxos,[]);
  coins.set('other',[on('other','b0'),on('other','b1')]);
  await nextFor(stream,'other',event=>event.newVtxos.some(c=>c.txid==='b1'));
  assert.ok(timers.backoffs().length>=1,'the refused poll backed off instead of failing the logical stream');
 }finally{abort.abort();p.retire();}
});
test('a script that never recovers is handed to the SDK after a bounded, growing, jittered backoff',async t=>{
 const timers=instantTimers(t),base=new RestIndexerProvider('https://ark.example');
 let reads=0;base.getVtxos=async()=>{reads++;throw new Error('403 through this exit');};
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,base,1,0),abort=new AbortController();
 const stream=p.getSubscription(await p.subscribeForScripts(['ark']),abort.signal);
 try{
  await assert.rejects(stream.next(),/403 through this exit/);
  const backoffs=timers.backoffs();
  assert.equal(backoffs.length,ISOLATED_RETRIES,'the budget is bounded');
  assert.equal(reads,ISOLATED_RETRIES+1);
  assert.ok(backoffs.every((ms,index)=>ms<=ISOLATED_RETRY_CAP_MS*1.25&&ms>=Math.min(ISOLATED_RETRY_MS*2**index,ISOLATED_RETRY_CAP_MS)),backoffs.join());
  assert.ok(backoffs[1]!>backoffs[0]!&&backoffs.some(ms=>ms%ISOLATED_RETRY_MS!==0),'growing and jittered');
 }finally{abort.abort();p.retire();}
});
test('a snapshot that lost a coin is handed to the SDK rather than retried, since no read can describe the gap',async t=>{
 const timers=instantTimers(t),base=new RestIndexerProvider('https://ark.example');
 let reads=0;base.getVtxos=async()=>{reads++;return {vtxos:reads===1?[on('ark','gone')]:[]};};
 const p=new IsolatedIndexerProvider('https://ark.example',undefined,base,1,0),abort=new AbortController();
 const stream=p.getSubscription(await p.subscribeForScripts(['ark']),abort.signal);
 try{
  assert.deepEqual((await stream.next()).value?.newVtxos.map((c:VirtualCoin)=>c.txid),['gone']);
  await assert.rejects(stream.next(),/lost a coin/);
  assert.equal(timers.backoffs().length,0,'an undescribable gap is not retried in isolation');
 }finally{abort.abort();p.retire();}
});
test('an isolated onchain provider without a poll interval keeps the SDK default, and one with it re-randomizes every read',()=>{
 const url='https://chain.example/api',plain=new IsolatedOnchainProvider(url),slow=new IsolatedOnchainProvider(url,60_000),reads=Array.from({length:20},()=>slow.pollingInterval);
 assert.equal(plain.pollingInterval,15_000);assert.ok('value' in Object.getOwnPropertyDescriptor(plain,'pollingInterval')!,'no getter is installed without a poll interval');
 assert.ok(reads.every(ms=>ms>=60_000&&ms<=75_000)&&new Set(reads).size>1,reads.join());
 assert.deepEqual([plain.forcePolling,slow.forcePolling],[true,true]);
});
test("the SDK's own poll loop schedules every round on a freshly drawn interval",async t=>{
 const armed:{ms:number;run:()=>void}[]=[],stats={tx_count:0,funded_txo_count:0,spent_txo_count:0},flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
 t.mock.method(console,'warn',()=>{});
 t.mock.method(globalThis,'setTimeout',((run:()=>void,ms:number)=>armed.push({ms,run})) as never);
 t.mock.method(globalThis,'fetch',(async(url:string)=>Response.json(url.endsWith('/txs')?[]:url.endsWith('/blocks')?[{id:'00',height:1,mediantime:1}]:{chain_stats:stats,mempool_stats:stats})) as never);
 const stop=await new IsolatedOnchainProvider('https://chain.example/api',60_000).watchAddresses(['a'],()=>{});
 for(let round=0;round<6;round++){await flush();armed[round]!.run();}
 await flush();stop();
 const delays=armed.map(timer=>timer.ms);
 assert.equal(delays.length,7);assert.ok(delays.every(ms=>ms>=60_000&&ms<=75_000)&&new Set(delays).size>1,delays.join());
});
const boardingWallet=(own:()=>string[],handed:string[]=[]):OwnBoardingWallet=>{
 const after=(value:bigint)=>({csvTimelock:{value,type:'seconds'}}) as never;
 return {ownBoardingAddresses:async()=>ownBoardingOf({network:'mutinynet' as never,offchainTapscript:{options:after(2048n)}},
  [...own(),...handed].map(address=>({pkScript:new TextEncoder().encode(address),options:after(604672n),onchainAddress:()=>address})),[],
  handed.map(address=>({script:{onchainAddress:()=>address}})))};
};
const addressReads=(t:{mock:{method:typeof import('node:test').mock.method}})=>{
 const asked:string[]=[];
 t.mock.method(EsploraProvider.prototype,'getCoins',(async(address:string)=>{asked.push('coins '+address);return [];}) as never);
 t.mock.method(EsploraProvider.prototype,'getTransactions',(async(address:string)=>{asked.push('txs '+address);return [];}) as never);
 return asked;
};
test('a private transport answers a wallet\'s own plain boarding addresses on the device and asks the explorer for every other address',async t=>{
 const asked=addressReads(t),off=answerOwnBoarding(boardingWallet(()=>['own'],['handed']));
 try{
  const p=new IsolatedOnchainProvider('https://chain.example/api');
  assert.deepEqual(await p.getCoins('own'),[]);assert.deepEqual(await p.getTransactions('own'),[]);
  assert.deepEqual(asked,[],'nothing left the device for an address no build has shown');
  await p.getCoins('handed');await p.getTransactions('other');
  assert.deepEqual(asked,['coins handed','txs other'],'the address a person is handed, and any other, still reach the explorer');
 }finally{off();}
});
test('an address the wallet derives later is answered on the device from the read after it appears, and a closed wallet hides nothing',async t=>{
 const asked=addressReads(t);let band=['own'];
 const off=answerOwnBoarding(boardingWallet(()=>band));
 try{
  const p=new IsolatedOnchainProvider('https://chain.example/api');
  await p.getCoins('later');assert.deepEqual(asked,['coins later']);
  band=['own','later'];
  await p.getCoins('later');assert.deepEqual(asked,['coins later']);
  off();
  await p.getCoins('later');assert.deepEqual(asked,['coins later','coins later']);
 }finally{off();}
});
test('a boarding set this device cannot read leaves every address to the explorer',async t=>{
 const asked=addressReads(t);
 const off=answerOwnBoarding({ownBoardingAddresses:async()=>{throw new Error('the contract store is closed');}});
 try{await new IsolatedOnchainProvider('https://chain.example/api').getCoins('own');assert.deepEqual(asked,['coins own']);}finally{off();}
});
test('a private transport watches no own plain boarding address and keeps watching the one a person is handed',async()=>{
 const original=EsploraProvider.prototype.watchAddresses,calls:string[][]=[];
 EsploraProvider.prototype.watchAddresses=async addresses=>{calls.push(addresses);return ()=>{};};
 const off=answerOwnBoarding(boardingWallet(()=>['own','second'],['handed']));
 try{
  await new IsolatedOnchainProvider('https://chain.example/api').watchAddresses(['own','handed','second','other'],()=>{});
  assert.deepEqual(calls,[['handed'],['other']]);
 }finally{off();EsploraProvider.prototype.watchAddresses=original;}
});
test('a watch the SDK began before its wallet registered is retired the moment that wallet claims the address',async()=>{
 const original=EsploraProvider.prototype.watchAddresses,calls:string[][]=[],closed:string[]=[];
 EsploraProvider.prototype.watchAddresses=async addresses=>{calls.push(addresses);return ()=>{closed.push(...addresses);};};
 let off=()=>{};
 try{
  const stop=await new IsolatedOnchainProvider('https://chain.example/api').watchAddresses(['companion','other'],()=>{});
  assert.deepEqual(calls,[['companion'],['other']],'nothing names the address yet, so the explorer is asked');
  off=answerOwnBoarding(boardingWallet(()=>['companion']));
  await settle();
  assert.deepEqual(closed,['companion'],'and the poll on it ends as soon as the wallet that owns it is there');
  stop();
  assert.deepEqual(closed,['companion','other'],'the caller\'s own stop still releases the rest, each once');
 }finally{off();EsploraProvider.prototype.watchAddresses=original;}
});
test('native onchain watches split addresses and release every watch',async()=>{
 const original=EsploraProvider.prototype.watchAddresses,calls:string[][]=[],closed:string[]=[];
 EsploraProvider.prototype.watchAddresses=async addresses=>{calls.push(addresses);return ()=>{closed.push(...addresses);};};
 try{const p=new IsolatedOnchainProvider('https://chain.example/api'),stop=await p.watchAddresses(['a','b','a'],()=>{});assert.equal(p.forcePolling,true);assert.deepEqual(calls,[['a'],['b']]);stop();assert.deepEqual(closed,['a','b']);}finally{EsploraProvider.prototype.watchAddresses=original;}
});
