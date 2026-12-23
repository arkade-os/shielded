import assert from 'node:assert/strict';
import {test} from 'node:test';
import {rollupApi,poolApiOf} from '../src/shielded/pool.ts';
import {isPrivatePoolApi,markPrivateFetch} from '../src/shielded/network-privacy.ts';
import {NATIVE_GRACE_MS,beforeNativeMutation,makeNativeMutationJournal,reconcileJournal,reconcileNativeJournal,type JournalWallet} from '../src/native/mutations.ts';
import {PRIVATE_GRACE_MS} from '../src/shielded/private-transport.ts';
import {ROLLUP_FIELD} from '../packages/protocol/src/rollup/constants.ts';

const origin='https://pool.test',id='a'.repeat(32),other='b'.repeat(32);
const body=(submission=id,nullifiers=['17'],coin?:{txid:string;vout:number})=>JSON.stringify({id:submission,slot:{nullifiers},proof:{pi_a:['proof']},...(coin?{coin}:{})});
const mutation=(submission=id,nullifiers=['17'])=>({url:origin+'/api/rollup/spends',method:'POST',body:body(submission,nullifiers)});
const storage=()=>{const rows=new Map<string,string>();return {rows,getItem:(key:string)=>rows.get(key)??null,setItem:(key:string,value:string)=>{rows.set(key,value);},removeItem:(key:string)=>{rows.delete(key);}};};

test('private pool mutation errors never retry while private reads and browser writes retain retry behavior',async()=>{
 for(const status of [undefined,503]){
  let calls=0;
  const fetcher=markPrivateFetch((async()=>{calls++;if(status) return new Response('',{status});throw new Error('lost');}) as typeof fetch);
  await assert.rejects(rollupApi('/spends',{id},fetcher,0,origin));
  assert.equal(calls,1);
 }
 for(const [privateMode,write] of [[true,false],[false,true]] as const){
  let calls=0;
  const raw=(async()=>{if(++calls===1)throw new Error('lost');return Response.json({ok:true});}) as typeof fetch;
  const fetcher=privateMode?markPrivateFetch(raw):raw;
  assert.deepEqual(await rollupApi(write?'/spends':'/status',write?{id}:undefined,fetcher,0,origin),{ok:true});
  assert.equal(calls,2);
 }
 assert.equal(isPrivatePoolApi(poolApiOf(origin,markPrivateFetch((async()=>Response.json({})) as typeof fetch))),true);
 assert.equal(isPrivatePoolApi(poolApiOf(origin,(async()=>Response.json({})) as typeof fetch)),false);
});

test('a private admission rate limit is returned without a second dispatch',async()=>{
 let calls=0;
 const fetcher=markPrivateFetch((async()=>{calls++;return Response.json({error:'busy'},{status:429,headers:{'Retry-After':'0'}});}) as typeof fetch);
 await assert.rejects(rollupApi('/spends',{id},fetcher,0,'https://private-limit.test'),(error:{status?:number})=>error.status===429);
 assert.equal(calls,1);
});

test('a pool mutation is durable before dispatch and reload rejects uncertain replay or conflicting inputs',()=>{
 const persisted=storage(),journal=makeNativeMutationJournal(persisted);
 journal.beforeNativeMutation(mutation());
 assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n]);
 assert.ok([...persisted.rows.values()].some(value=>value.includes('proof')));
 const reloaded=makeNativeMutationJournal(persisted);
 assert.throws(()=>reloaded.beforeNativeMutation(mutation()),/uncertain|reserved/i);
 assert.throws(()=>reloaded.beforeNativeMutation(mutation(id,['99'])),/uncertain|reserved/i);
 assert.throws(()=>reloaded.beforeNativeMutation(mutation(other)),/reserved/i);
 reloaded.beforeNativeMutation(mutation(other,['23']));
 assert.deepEqual(reloaded.pendingPoolNullifiers(origin),[17n,23n]);
 assert.deepEqual(reloaded.pendingPoolNullifiers('https://other.test'),[]);
});

test('a failed durable write prevents dispatch and does not create an in-memory-only reservation',()=>{
 const journal=makeNativeMutationJournal({getItem:()=>null,setItem:()=>{throw new Error('quota');},removeItem:()=>{}});
 assert.throws(()=>journal.beforeNativeMutation(mutation()),/quota/);
 assert.deepEqual(journal.pendingPoolNullifiers(origin),[]);
});

test('uncertain deposits reserve the same coin across differently named submissions',()=>{
 const persisted=storage(),journal=makeNativeMutationJournal(persisted),coin={txid:'c'.repeat(64),vout:1};
 journal.beforeNativeMutation({...mutation(id,['17']),body:body(id,['17'],coin)});
 assert.deepEqual(makeNativeMutationJournal(persisted).pendingPoolOutpoints(origin),[`${coin.txid}:1`]);
 assert.deepEqual(journal.pendingPoolOutpoints('https://other.test'),[]);
 assert.throws(()=>journal.beforeNativeMutation({...mutation(other,['23']),body:body(other,['23'],coin)}),/reserved/i);
});

test('network errors, nonterminal states, malformed terminal evidence and a 404 inside the grace retain reservations',async()=>{
 for(const response of [new Response(UNKNOWN,{status:404}),Response.json({status:'pending'}),Response.json({status:'signing'}),Response.json({status:'included'}),Response.json({status:'dropped',reason:42})]){
  const journal=makeNativeMutationJournal(storage());journal.beforeNativeMutation(mutation());
  await journal.reconcileNativeMutations((async()=>response) as typeof fetch,origin);
  assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n]);
 }
 const journal=makeNativeMutationJournal(storage());journal.beforeNativeMutation(mutation());
 await journal.reconcileNativeMutations((async()=>{throw new Error('lost');}) as typeof fetch,origin);
 assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n]);
});

const UNKNOWN=JSON.stringify({error:'Unknown spend; it may have expired or the server restarted.'});
const lost=(journal:ReturnType<typeof makeNativeMutationJournal>,answer=UNKNOWN)=>journal.reconcileNativeMutations((async()=>new Response(answer,{status:404})) as typeof fetch,origin);
test('a 404 inside the grace keeps a spend reserved, and past it releases',async()=>{
 const coin={txid:'c'.repeat(64),vout:1};
 let at=1_000_000;const journal=makeNativeMutationJournal(storage(),{graceMs:180_000,now:()=>at});
 journal.beforeNativeMutation({...mutation(),body:body(id,['17'],coin)});
 at+=179_999;await lost(journal);
 assert.deepEqual([journal.pendingPoolNullifiers(origin),journal.pendingPoolOutpoints(origin)],[[17n],[`${coin.txid}:1`]]);
 at+=2;await lost(journal);
 assert.deepEqual([journal.pendingPoolNullifiers(origin),journal.pendingPoolOutpoints(origin)],[[],[]]);
});

test('a 404 that is not the pool\'s own answer releases nothing and is no answer about the payment',async()=>{
 for(const page of ['','404 page not found','<html>Not Found</html>','{}','null','{"error":404}']){
  let at=1_000_000;const journal=makeNativeMutationJournal(storage(),{graceMs:180_000,now:()=>at});
  journal.beforeNativeMutation(mutation());at+=180_001;
  assert.deepEqual([...(await lost(journal,page)).gone],[],page);
  assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n],page);
  assert.deepEqual([...(await lost(journal)).gone],[id],'and the pool\'s own still does both');
  assert.deepEqual(journal.pendingPoolNullifiers(origin),[]);
 }
});

test('a 404 after the pool stops tracking leaves the entry pending',async()=>{
 let at=1_000_000;const journal=makeNativeMutationJournal(storage(),{graceMs:180_000,now:()=>at});
 journal.beforeNativeMutation(mutation());
 at+=3_600_001;await lost(journal,UNKNOWN);
 assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n]);
});

test('with the browser grace, a 404 releases until 45 minutes after the POST and keeps the entry from then on',async()=>{
 for(const [age,left] of [[2_699_999,[]],[2_700_000,[17n]]] as const){
  let at=1_000_000;const journal=makeNativeMutationJournal(storage(),{graceMs:PRIVATE_GRACE_MS,now:()=>at});
  journal.beforeNativeMutation(mutation());
  at+=age;await lost(journal,UNKNOWN);
  assert.deepEqual(journal.pendingPoolNullifiers(origin),left,String(age));
 }
});

test('a journal built without a grace never releases on a 404',async t=>{
 let at=1_000_000;t.mock.method(Date,'now',()=>at);
 const journal=makeNativeMutationJournal(storage());journal.beforeNativeMutation(mutation());
 for(const later of [300_001,3_599_999]){at=1_000_000+later;await lost(journal,UNKNOWN);assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n],String(later));}
});

const COIN={txid:'c'.repeat(64),vout:1},OUTPOINT=`${COIN.txid}:1`;
const shield=()=>({...mutation(),body:body(id,['17'],COIN)});
const unknownFetch=(async()=>new Response(UNKNOWN,{status:404})) as typeof fetch;
const NATIVE_BOUND=3_600_000+NATIVE_GRACE_MS;

test('Cloudflare\'s edge limit answers in front of the pool, so it retires the reservation the pool never saw',()=>{
 for(const edge of ['error code: 1015','<html>error code: 1015</html>']){
  const journal=makeNativeMutationJournal(storage()),request=mutation();journal.beforeNativeMutation(request);
  journal.observeNativeResponse({...request,status:429,body:edge,requestBody:body(id,['99'])});
  assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n],edge);
  journal.observeNativeResponse({...request,status:429,body:edge,requestBody:request.body});
  assert.deepEqual(journal.pendingPoolNullifiers(origin),[],edge);
 }
});

test('a 429 with no recognised refusal may have been forwarded, so it stays reserved',()=>{
 for(const unknown of ['','null','{}','[]','Too Many Requests','{"error":"error code: 1015 from upstream"}']){
  const journal=makeNativeMutationJournal(storage()),request=mutation();journal.beforeNativeMutation(request);
  journal.observeNativeResponse({...request,status:429,body:unknown,requestBody:request.body});
  assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n],unknown);
 }
});

test('the native journal carries a grace its own direct posts fit inside, and reconciles on it',async t=>{
 const persisted=storage();Object.defineProperty(globalThis,'localStorage',{value:persisted,configurable:true});
 let at=1_000_000;t.mock.method(Date,'now',()=>at);
 try{
  beforeNativeMutation(mutation());
  at+=NATIVE_GRACE_MS;assert.equal(await reconcileNativeJournal(unknownFetch,origin),true);
  at+=1;assert.equal(await reconcileNativeJournal(unknownFetch,origin),false);
  assert.deepEqual(makeNativeMutationJournal(persisted).pendingPoolNullifiers(origin),[]);
 }finally{Reflect.deleteProperty(globalThis,'localStorage');}
});

const deposit=(verdict:boolean|undefined,count=140):JournalWallet=>({settledNullifiers:()=>false,settledDeposit:async()=>verdict,batchCount:()=>count});
test('a shield the pool never admitted clears on its coin alone, hours later, with a pool that never batches again',async()=>{
 let at=1_000_000;const journal=makeNativeMutationJournal(storage(),{graceMs:NATIVE_GRACE_MS,now:()=>at});
 journal.beforeNativeMutation(shield());
 at+=8*3_600_000;
 assert.equal(await reconcileJournal(journal,unknownFetch,origin,deposit(false)),false);
 assert.deepEqual([journal.pendingPoolNullifiers(origin),journal.pendingPoolOutpoints(origin)],[[],[]]);
});

test('a shield stays reserved while the pool could still admit it, and past that goes whatever its coin says',async()=>{
 for(const [age,verdict,left] of [[NATIVE_BOUND,false,[OUTPOINT]],[NATIVE_BOUND,undefined,[OUTPOINT]],[NATIVE_BOUND,true,[]],[NATIVE_BOUND+1,undefined,[]],[NATIVE_BOUND+1,false,[]]] as const){
  let at=1_000_000;const journal=makeNativeMutationJournal(storage(),{graceMs:NATIVE_GRACE_MS,now:()=>at});
  journal.beforeNativeMutation(shield());
  at+=age;
  await reconcileJournal(journal,unknownFetch,origin,deposit(verdict,140));
  await reconcileJournal(journal,unknownFetch,origin,deposit(verdict,141));
  assert.deepEqual(journal.pendingPoolOutpoints(origin),left,`${age} ${verdict}`);
 }
});

test('a coin this wallet cannot read at all still ages out, and never stops the pass',async()=>{
 let at=1_000_000;const journal=makeNativeMutationJournal(storage(),{graceMs:NATIVE_GRACE_MS,now:()=>at});
 journal.beforeNativeMutation(shield());journal.beforeNativeMutation(mutation(other,['23']));
 const unreadable:JournalWallet={settledNullifiers:()=>false,settledDeposit:async()=>{throw new Error('the indexer is unreachable');},batchCount:()=>140};
 at+=NATIVE_BOUND;
 assert.equal(await reconcileJournal(journal,unknownFetch,origin,unreadable),true);
 assert.deepEqual(journal.pendingPoolOutpoints(origin),[OUTPOINT]);
 at+=1;
 await reconcileJournal(journal,unknownFetch,origin,unreadable);
 assert.deepEqual([journal.pendingPoolOutpoints(origin),journal.pendingPoolNullifiers(origin)],[[],[23n]],'the payment beside it keeps its own rule');
});

test('a shield is judged by its coin, never by the nullifier history no deposit of ours appears in',async()=>{
 let at=1_000_000,asked=0;const journal=makeNativeMutationJournal(storage(),{graceMs:NATIVE_GRACE_MS,now:()=>at});
 journal.beforeNativeMutation(shield());
 at+=NATIVE_BOUND;
 await reconcileJournal(journal,unknownFetch,origin,{settledNullifiers:()=>{asked++;return false;},settledDeposit:async()=>undefined,batchCount:()=>1});
 assert.deepEqual([asked,journal.pendingPoolOutpoints(origin)],[0,[OUTPOINT]]);
});

test('the reader\'s own release frees a shield past its grace and never a payment',()=>{
 let at=1_000_000;const journal=makeNativeMutationJournal(storage(),{graceMs:NATIVE_GRACE_MS,now:()=>at});
 journal.beforeNativeMutation(shield());journal.beforeNativeMutation(mutation(other,['23']));
 assert.deepEqual(journal.forceRelease(origin),{released:0,payments:1,waiting:1},'a shield still within its grace may be in flight');
 at+=NATIVE_GRACE_MS;
 assert.deepEqual(journal.forceRelease(origin),{released:1,payments:1,waiting:0});
 assert.deepEqual([journal.pendingPoolOutpoints(origin),journal.pendingPoolNullifiers(origin)],[[],[23n]],'the shield goes while the pool could still admit it; the payment stays');
 at+=NATIVE_BOUND+1;
 assert.deepEqual(journal.forceRelease(origin),{released:0,payments:1,waiting:0},'past the window the payment is still the settle rule\'s to free, for its count proof');
 assert.deepEqual(journal.pendingPoolNullifiers(origin),[23n]);
});

test('the banner can count what a release would free before anyone presses it, and counting frees nothing',()=>{
 let at=1_000_000;const journal=makeNativeMutationJournal(storage(),{graceMs:NATIVE_GRACE_MS,now:()=>at});
 journal.beforeNativeMutation(shield());journal.beforeNativeMutation(mutation(other,['23']));
 assert.equal(journal.releasable(origin),0,'a shield within its grace is not offered');
 at+=NATIVE_GRACE_MS;
 assert.equal(journal.releasable(origin),1);assert.equal(journal.releasable('https://other.test'),0);
 assert.deepEqual(journal.pendingPoolOutpoints(origin),[OUTPOINT]);
 assert.deepEqual(journal.forceRelease(origin).released,1,'the count is what the release then frees');
 assert.equal(journal.releasable(origin),0,'and never a payment');
});

test('a payment is left to the settle rule the reader cannot stand in for',()=>{
 for(const age of [0,NATIVE_BOUND,NATIVE_BOUND+1,24*3_600_000]){
  let at=1_000_000;const journal=makeNativeMutationJournal(storage(),{graceMs:NATIVE_GRACE_MS,now:()=>at});
  journal.beforeNativeMutation(mutation());
  at+=age;
  assert.deepEqual(journal.forceRelease(origin),{released:0,payments:1,waiting:0},String(age));
  assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n],String(age));
 }
});

test('the reader\'s release leaves another origin alone and reports nothing to free',()=>{
 const journal=makeNativeMutationJournal(storage(),{graceMs:NATIVE_GRACE_MS}),elsewhere='https://other.test';
 journal.beforeNativeMutation({...mutation(other,['23']),url:elsewhere+'/api/rollup/spends'});
 assert.deepEqual(journal.forceRelease(origin),{released:0,payments:0,waiting:0});
 assert.deepEqual(journal.pendingPoolNullifiers(elsewhere),[23n]);
});

const settle=(journal:ReturnType<typeof makeNativeMutationJournal>,verdict:boolean|undefined,count=0)=>journal.settleLandedMutations(origin,()=>verdict,count,new Set([id]));
const BOUND=3_600_000+PRIVATE_GRACE_MS;
test('a landed nullifier settles its journal entry at once',()=>{
 const journal=makeNativeMutationJournal(storage(),{graceMs:PRIVATE_GRACE_MS}),elsewhere='https://other.test',asked:bigint[][]=[];
 journal.beforeNativeMutation(mutation());journal.beforeNativeMutation({...mutation(other,['23']),url:elsewhere+'/api/rollup/spends'});
 journal.settleLandedMutations(origin,nullifiers=>{asked.push([...nullifiers]);return true;},0,new Set());
 assert.deepEqual([asked,journal.pendingPoolNullifiers(origin),journal.pendingPoolNullifiers(elsewhere)],[[[17n]],[],[23n]]);
});

test('an unlanded entry is released only once the pool can no longer admit it and has batched since it was first judged',()=>{
 for(const [age,left] of [[BOUND,[17n]],[BOUND+1,[]]] as const){
  let at=1_000_000;const persisted=storage(),journal=()=>makeNativeMutationJournal(persisted,{graceMs:PRIVATE_GRACE_MS,now:()=>at});
  journal().beforeNativeMutation(mutation());settle(journal(),false,140);
  at+=age;settle(journal(),false,141);
  assert.deepEqual(journal().pendingPoolNullifiers(origin),left,String(age));
 }
});

test('a stalled pool, whose count never passes the one an entry was first judged at, keeps it past the bound, and a landing still releases it at once',()=>{
 let at=1_000_000;const journal=makeNativeMutationJournal(storage(),{graceMs:PRIVATE_GRACE_MS,now:()=>at});
 journal.beforeNativeMutation(mutation());settle(journal,false,140);
 for(const age of [BOUND+1,24*3_600_000]){at=1_000_000+age;settle(journal,false,140);assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n],String(age));}
 settle(journal,true,140);assert.deepEqual(journal.pendingPoolNullifiers(origin),[]);
});

test('past the bound a payment stays reserved for as long as the pool still holds it or does not say, and goes once the pool has dropped it or no longer knows it',async()=>{
 const holds:[string,()=>Response][]=[['pending',()=>Response.json({status:'pending'})],['signing',()=>Response.json({status:'signing',arkTx:'x'})],['busy',()=>new Response('',{status:503})],['unreadable',()=>new Response('<html>')],['a page on the way',()=>new Response('Not Found',{status:404})],['lost',()=>{throw new Error('lost');}]];
 for(const [answer,gone] of [['dropped',()=>Response.json({status:'dropped',reason:'x'})],['unknown',()=>new Response(UNKNOWN,{status:404})]] as [string,()=>Response][]){
  let at=1_000_000,count=140;const journal=makeNativeMutationJournal(storage(),{graceMs:PRIVATE_GRACE_MS,now:()=>at}),wallet:JournalWallet={settledNullifiers:()=>false,settledDeposit:async()=>undefined,batchCount:()=>count};
  const round=(reply:()=>Response)=>reconcileJournal(journal,(async()=>reply()) as typeof fetch,origin,wallet);
  journal.beforeNativeMutation(mutation());await round(holds[0]![1]);at+=BOUND+1;count++;
  for(const [name,reply] of holds)assert.equal(await round(reply),true,name);
  assert.equal(await round(gone),false,answer);
 }
});

test('a new genesis on the same origin, whose count restarts below an entry\'s mark, releases it past the bound and keeps it at or below',()=>{
 for(const [age,left] of [[BOUND,[17n]],[BOUND+1,[]]] as const){
  let at=1_000_000;const journal=makeNativeMutationJournal(storage(),{graceMs:PRIVATE_GRACE_MS,now:()=>at});
  journal.beforeNativeMutation(mutation());settle(journal,false,140);
  at+=age;settle(journal,false,3);
  assert.deepEqual(journal.pendingPoolNullifiers(origin),left,String(age));
 }
});

test('an entry\'s first judgment marks the count and keeps it, even past the bound, and a pass that changes nothing or has no whole count writes nothing',()=>{
 let at=1_000_000,writes=0;const persisted=storage(),journal=makeNativeMutationJournal({...persisted,setItem:(key:string,value:string)=>{writes++;persisted.setItem(key,value);}},{graceMs:PRIVATE_GRACE_MS,now:()=>at});
 journal.beforeNativeMutation(mutation());at+=BOUND+1;settle(journal,false,NaN);settle(journal,false,140);
 assert.deepEqual([journal.pendingPoolNullifiers(origin),JSON.parse([...persisted.rows.values()][0]!).entries[0].batchAt,writes],[[17n],140,2]);
 settle(journal,false,140);settle(journal,undefined,141);assert.equal(writes,2);
 settle(journal,false,141);assert.deepEqual([journal.pendingPoolNullifiers(origin),writes],[[],3]);
});

test('a wallet that has not caught up settles nothing and marks nothing',()=>{
 let at=1_000_000;const journal=makeNativeMutationJournal(storage(),{graceMs:PRIVATE_GRACE_MS,now:()=>at});
 journal.beforeNativeMutation(mutation());
 at+=BOUND+1;settle(journal,undefined,140);settle(journal,false,141);
 assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n]);
});

test('a stored entry loads with no count mark, as an older build wrote it, or with a whole one, and any other mark makes the journal invalid',()=>{
 const persisted=storage();makeNativeMutationJournal(persisted).beforeNativeMutation(mutation());
 const [key,raw]=[...persisted.rows][0]!,stored=JSON.parse(raw),marked=(batchAt:unknown)=>{persisted.rows.set(key,JSON.stringify({...stored,entries:[{...stored.entries[0],batchAt}]}));return makeNativeMutationJournal(persisted);};
 assert.equal('batchAt' in stored.entries[0],false);assert.deepEqual(makeNativeMutationJournal(persisted).pendingPoolNullifiers(origin),[17n]);
 for(const batchAt of [0,140])assert.deepEqual(marked(batchAt).pendingPoolNullifiers(origin),[17n],String(batchAt));
 for(const batchAt of [-1,1.5,'140',null,2**53])assert.throws(()=>marked(batchAt).pendingPoolNullifiers(origin),/journal is invalid/,String(batchAt));
});

test('a journal built with no grace settles nothing',t=>{
 let at=1_000_000;t.mock.method(Date,'now',()=>at);
 const journal=makeNativeMutationJournal(storage());journal.beforeNativeMutation(mutation());
 at+=3_600_001+PRIVATE_GRACE_MS;settle(journal,true);
 assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n]);
});

test('only a matching definitive status response retires a reservation durably',async()=>{
 for(const answer of [{status:'included',txid:'d'.repeat(64),batch:1},{status:'included',txid:'d'.repeat(64)}]){
  const persisted=storage(),journal=makeNativeMutationJournal(persisted);journal.beforeNativeMutation(mutation());
  journal.observeNativeResponse({url:'https://other.test/api/rollup/spends/'+id,method:'GET',status:200,body:JSON.stringify(answer)});
  assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n]);
  await journal.reconcileNativeMutations((async(url)=>{assert.equal(String(url),origin+'/api/rollup/spends/'+id);return Response.json(answer);}) as typeof fetch,origin);
  assert.deepEqual(makeNativeMutationJournal(persisted).pendingPoolNullifiers(origin),[]);
 }
});

test('journal reconciliation caps concurrent reads and preserves failed outcomes',async()=>{
 const journal=makeNativeMutationJournal(storage());let active=0,maximum=0;
 for(let n=1;n<=9;n++)journal.beforeNativeMutation(mutation(n.toString(16).padStart(32,'0'),[String(n)]));
 const result=await journal.reconcileNativeMutations((async input=>{
  active++;maximum=Math.max(maximum,active);await new Promise(resolve=>setTimeout(resolve,1));active--;
  if(String(input).endsWith('9'))throw new Error('unknown');
  return Response.json({status:'included',txid:'d'.repeat(64)});
 }) as typeof fetch,origin);
 assert.equal(maximum,4);assert.deepEqual(result,{pending:1,gone:new Set()});assert.deepEqual(journal.pendingPoolNullifiers(origin),[9n]);
});

test('startup reconciliation expires hung reads and leaves every unresolved input reserved',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const journal=makeNativeMutationJournal(storage()),signals:AbortSignal[]=[],releases:((response:Response)=>void)[]=[];
 for(let n=1;n<=9;n++)journal.beforeNativeMutation(mutation(n.toString(16).padStart(32,'0'),[String(n)]));
 const pending=journal.reconcileNativeMutations((async(_input,init)=>{signals.push(init!.signal!);return new Promise<Response>(resolve=>{releases.push(resolve);});}) as typeof fetch,origin);
 try{assert.equal(signals.length,4);}finally{t.mock.timers.tick(10_000);}
 assert.deepEqual(await pending,{pending:9,gone:new Set()});assert.ok(signals.every(signal=>signal.aborted));
 for(const release of releases)release(Response.json({status:'included',txid:'d'.repeat(64)}));await Promise.resolve();await Promise.resolve();
 assert.equal(signals.length,4);
 assert.deepEqual(journal.pendingPoolNullifiers(origin),[1n,2n,3n,4n,5n,6n,7n,8n,9n]);
});

test('reads that use up every round do not keep a later payment from being asked about',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const journal=makeNativeMutationJournal(storage()),ids=Array.from({length:5},(_,n)=>(n+1).toString(16).padStart(32,'0'));
 ids.forEach((id,n)=>journal.beforeNativeMutation(mutation(id,[String(n+1)])));
 const round=async(draw:number)=>{
  t.mock.method(Math,'random',()=>draw);
  const result=journal.reconcileNativeMutations((input=>String(input).endsWith(ids[4]!)?Promise.resolve(Response.json({status:'dropped'})):new Promise<Response>(()=>{})) as typeof fetch,origin);
  await new Promise(resolve=>setImmediate(resolve));t.mock.timers.tick(10_000);return (await result).gone;
 };
 assert.deepEqual(await round(0),new Set());assert.deepEqual(await round(.9),new Set([ids[4]]));
});

test('a dropped deposit remains reserved across restart until its abandoned batch is included',async()=>{
 const persisted=storage(),coin={txid:'c'.repeat(64),vout:1},request={...mutation(),body:body(id,['17'],coin)};
 const journal=makeNativeMutationJournal(persisted);journal.beforeNativeMutation(request);
 const dropped={status:'dropped',reason:'The network kept refusing the batch with this deposit.'};
 journal.observeNativeResponse({url:origin+'/api/rollup/spends/'+id,method:'GET',status:200,body:JSON.stringify(dropped)});
 const reloaded=makeNativeMutationJournal(persisted);
 assert.deepEqual(reloaded.pendingPoolNullifiers(origin),[17n]);
 assert.deepEqual(reloaded.pendingPoolOutpoints(origin),[`${coin.txid}:1`]);
 assert.throws(()=>reloaded.beforeNativeMutation(request),/uncertain|reserved/i);
 assert.throws(()=>reloaded.beforeNativeMutation(mutation(other)),/reserved/i);
 assert.throws(()=>reloaded.beforeNativeMutation({...mutation(other,['23']),body:body(other,['23'],coin)}),/reserved/i);
 assert.deepEqual(await reloaded.reconcileNativeMutations((async()=>Response.json(dropped)) as typeof fetch,origin),{pending:1,gone:new Set([id])});
 const afterRestart=makeNativeMutationJournal(persisted);
 assert.deepEqual(await afterRestart.reconcileNativeMutations((async()=>Response.json({status:'included',batch:0,txid:'d'.repeat(64)})) as typeof fetch,origin),{pending:0,gone:new Set()});
 assert.deepEqual(afterRestart.pendingPoolNullifiers(origin),[]);
 assert.deepEqual(afterRestart.pendingPoolOutpoints(origin),[]);
});

test('malformed stored journals fail closed and unrelated HTTP never touches storage',()=>{
 const persisted=storage(),journal=makeNativeMutationJournal(persisted);journal.beforeNativeMutation(mutation());
 const key=[...persisted.rows.keys()][0]!;persisted.rows.set(key,'{"v":1,"entries":[{}]}');
 assert.throws(()=>makeNativeMutationJournal(persisted).pendingPoolNullifiers(origin),/journal/i);
 const unavailable=makeNativeMutationJournal({getItem:()=>{throw new Error('unavailable');},setItem:()=>{},removeItem:()=>{}});
 unavailable.beforeNativeMutation({url:origin+'/api/rollup/status',method:'GET'});
 unavailable.observeNativeResponse({url:origin+'/api/rollup/status',method:'GET',status:200,body:'{}'});
});

test('invalid input identities or outpoints fail before a journal entry can be sent',()=>{
 for(const value of [{id:[id],slot:{nullifiers:['17']}},{id,slot:{nullifiers:['01']}},{id,slot:{nullifiers:[]}},{id,slot:{nullifiers:['0']}},{id,slot:{nullifiers:['17','17']}},{id,slot:{nullifiers:[String(ROLLUP_FIELD)]}},{id,slot:{nullifiers:['17']},coin:{txid:'c'.repeat(64),vout:-1}}]){
  const persisted=storage(),journal=makeNativeMutationJournal(persisted);
  assert.throws(()=>journal.beforeNativeMutation({...mutation(),body:JSON.stringify(value)}),/journal/i);
  assert.equal(persisted.rows.size,0);
 }
});

test('source-proven admission refusals retire only the exact request that was refused',()=>{
 for(const [status,answer] of [[429,{code:'admission-rate-limit',error:'Too many requests from this address; try again in a minute.'}],[400,{code:'stale-anchor',error:'Rebuild against the current root.'}],[400,{code:'fee-missing',error:'Pay the fee.'}],[400,{error:'Malformed Groth16 proof.'}]] as const){
  const persisted=storage(),journal=makeNativeMutationJournal(persisted),request=mutation();journal.beforeNativeMutation(request);
  journal.observeNativeResponse({...request,status,body:JSON.stringify(answer),requestBody:body(id,['99'])});
  assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n]);
  journal.observeNativeResponse({...request,status,body:JSON.stringify(answer),requestBody:request.body});
  assert.deepEqual(journal.pendingPoolNullifiers(origin),[]);
  journal.beforeNativeMutation(request);
 }
});

test('generic 400, double-spend, unknown codes, mismatched status and 5xx remain uncertain',()=>{
 for(const [status,answer] of [[400,{error:'Disk write failed.'}],[400,{code:'double-spend',error:'Already pending.'}],[400,{code:'new-code',error:'Unknown.'}],[429,{code:'stale-anchor',error:'Wrong status.'}],[429,{code:'admission-rate-limit',error:'Proxy busy.'}],[503,{code:'fee-missing',error:'May have reached the operator.'}]] as const){
  const journal=makeNativeMutationJournal(storage()),request=mutation();journal.beforeNativeMutation(request);
  journal.observeNativeResponse({...request,status,body:JSON.stringify(answer),requestBody:request.body});
  assert.deepEqual(journal.pendingPoolNullifiers(origin),[17n]);
 }
});

test('a complete fee-refused group releases its local members while unrelated payments remain held',()=>{
 const journal=makeNativeMutationJournal(storage()),group=(submission:string,nf:string)=>({url:origin+'/api/rollup/spends',method:'POST',body:JSON.stringify({id:submission,slot:{nullifiers:[nf],groupId:'41',groupSize:2}})});
 const first=group(id,'17'),last=group(other,'23');journal.beforeNativeMutation(first);journal.beforeNativeMutation(last);journal.beforeNativeMutation(mutation('c'.repeat(32),['29']));
 journal.observeNativeResponse({...last,status:400,requestBody:last.body,body:JSON.stringify({code:'fee-missing',error:'Missing deposit fee.'})});
 assert.deepEqual(journal.pendingPoolNullifiers(origin),[29n]);
});
