import {existsSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import type {RestIndexerProvider,VtxoScript} from '@arkade-os/sdk';
import type {RollupArchive} from './epoch-operator.ts';
import {writeSnapshot} from './epoch-snapshot.ts';
import {carriedReserves,flushRollupIntent,leftoverRenewal,renewedRollupPool,RENEWAL_CHUNK,rollupPoolPoints,rollupRenewalDue,sameRollupPoint,type renewRollupPool} from './renewal.ts';

type Pending={intentId:string;head:{txid:string;vout:number};reserves?:string[];flushed?:true};
type Coins=Pick<RollupArchive,'head'|'reserves'>;
type Request=Pick<Parameters<typeof renewRollupPool>[0],'archive'|'reserves'|'signal'|'onIntent'|'onBatchFailed'>;

export function openRollupRenewalJournal(o:{
 directory:string;signal:AbortSignal;arkUrl:string;token:string;pool:Pick<VtxoScript,'pkScript'>;
 indexer:Pick<RestIndexerProvider,'getVtxos'|'getVirtualTxs'>;
 archive():RollupArchive;relocate(coins:Coins):Promise<unknown>;log(message:string):void;
 renewal?:{beforeMs:number;run(request:Request):ReturnType<typeof renewRollupPool>};
}){
 const {signal}=o,path=join(o.directory,'renewal.json');
 const pending=()=>existsSync(path);
 // close() aborts this opening before releasing the pool lock. A late result must never touch its successor's file.
 const record=(intent:Pending)=>{signal.throwIfAborted();writeSnapshot(path,Buffer.from(JSON.stringify(intent)));};
 const clear=()=>{signal.throwIfAborted();rmSync(path,{force:true});};
 const adopt=async(moved:Coins)=>{
  signal.throwIfAborted();
  await o.relocate({head:moved.head,reserves:{...o.archive().reserves,...moved.reserves}});
  clear();
 };
 const renew=async(reserves:string[],previous?:Pending)=>{
  signal.throwIfAborted();
  if(!o.renewal)throw new Error('Pool renewal is not configured.');
  const archive=o.archive(),{txid,vout}=archive.head;
  if(previous ? !sameRollupPoint(archive.head,previous.head) : pending())throw new Error('Pool renewal state changed.');
  const save=(intentId:string,flushed?:true)=>{
   if(typeof intentId!=='string'||!intentId.trim()||intentId.trim()===previous?.intentId.trim())throw new Error('Invalid renewal intent ID.');
   record({intentId,head:{txid,vout},reserves,flushed});
  };
  const moved=await o.renewal.run({signal,archive,reserves,onIntent:save,onBatchFailed:id=>save(id,true)});
  await adopt(moved);
  o.log(`renewed the head and ${reserves.length} reserve(s) into round ${moved.commitment}, head ${moved.head.txid}`);
 };
 const retry=async(intent:Pending,archive:RollupArchive)=>{
  if(o.renewal){
   const ids=intent.reserves===undefined?Object.keys(archive.reserves):intent.reserves;
   if(!Array.isArray(ids)||ids.length>RENEWAL_CHUNK||(!ids.length&&Object.keys(archive.reserves).length)||new Set(ids).size!==ids.length||
    ids.some(id=>typeof id!=='string'||!Object.hasOwn(archive.reserves,id)))throw new Error('Invalid pending renewal reserves.');
   const outpoints=rollupPoolPoints(archive),{vtxos}=await o.indexer.getVtxos({outpoints});
   signal.throwIfAborted();
   const expected=new Set(outpoints.map(p=>`${p.txid}:${p.vout}`));
   if(expected.size!==outpoints.length||vtxos.some(c=>c.isSpent||c.settledBy||c.isSwept||c.isUnrolled||!expected.delete(`${c.txid}:${c.vout}`)))
    throw new Error('Cannot verify the live pool inputs for renewal.');
   const required=rollupPoolPoints({head:archive.head,reserves:carriedReserves(archive.reserves,ids)});
   // arkd rejects a second claim on the same head. Only an accepted renewal can replace the saved ID.
   if(rollupRenewalDue(required,vtxos,o.renewal.beforeMs,Date.now())){
    await renew(ids,intent);
    return ids;
   }
  }
  throw new Error('No matching batch was observed for the pending renewal. Keeping the intent for retry.');
 };
 const settle=async()=>{
  signal.throwIfAborted();
  if(!pending())return;
  const intent:Pending=JSON.parse(readFileSync(path,'utf8')),archive=o.archive();
  const {txid,vout}=intent.head;
  if(typeof txid!=='string'||!/^[0-9a-f]{64}$/.test(txid)||!Number.isInteger(vout)||vout<0||vout>0xffffffff)throw new Error('Invalid pending renewal outpoint.');
  if(!sameRollupPoint(archive.head,intent.head)){clear();return;}
  const readHead=async()=>{
   const {vtxos}=await o.indexer.getVtxos({outpoints:[intent.head]});
   signal.throwIfAborted();
   return vtxos.find(c=>sameRollupPoint(c,intent.head));
  };
  let coin=await readHead(),next=leftoverRenewal(intent,archive.head,coin);
  if(next==='flush'){
   if(typeof intent.intentId!=='string'||!intent.intentId.trim())throw new Error('Invalid pending renewal intent ID.');
   const outcome=await flushRollupIntent({arkUrl:o.arkUrl,intentId:intent.intentId,topics:rollupPoolPoints(archive).map(c=>`${c.txid}:${c.vout}`),signal});
   if(outcome==='flushed'){intent.flushed=true;record(intent);}
   o.log(`interrupted renewal intent ${intent.intentId}: ${outcome}`);
   coin=await readHead();
   next=leftoverRenewal(intent,archive.head,coin);
   if(next==='flush')return retry(intent,archive);
  }
  if(next==='moved')throw new Error('The pool head was spent outside this operator, which cannot follow that yet.');
  if(next==='adopt'){
   const moved=await renewedRollupPool(o.indexer,o.pool,o.token,{head:archive.head,reserves:carriedReserves(archive.reserves,intent.reserves)},coin!.settledBy!);
   await adopt(moved);
   o.log('adopted the head an interrupted renewal created');
  }else clear();
 };
 return {pending,record,adopt,settle,renew:(ids:string[])=>renew(ids)};
}
