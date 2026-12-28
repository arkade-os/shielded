import {existsSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import type {RestIndexerProvider,VtxoScript} from '@arkade-os/sdk';
import type {RollupArchive} from './epoch-operator.ts';
import {writeSnapshot} from './epoch-snapshot.ts';
import {carriedReserves,flushRollupIntent,leftoverRenewal,renewedRollupPool,rollupPoolPoints,sameRollupPoint} from './renewal.ts';

type Pending={intentId:string;head:{txid:string;vout:number};reserves?:string[];flushed?:true};
type Coins=Pick<RollupArchive,'head'|'reserves'>;

export function openRollupRenewalJournal(o:{
 directory:string;signal:AbortSignal;arkUrl:string;token:string;pool:Pick<VtxoScript,'pkScript'>;
 indexer:Pick<RestIndexerProvider,'getVtxos'|'getVirtualTxs'>;
 archive():RollupArchive;relocate(coins:Coins):Promise<unknown>;log(message:string):void;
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
 const settle=async()=>{
  signal.throwIfAborted();
  if(!pending())return;
  const intent:Pending=JSON.parse(readFileSync(path,'utf8')),archive=o.archive();
  const {txid,vout}=intent.head;
  if(typeof txid!=='string'||!/^[0-9a-f]{64}$/.test(txid)||!Number.isInteger(vout)||vout<0||vout>0xffffffff)throw new Error('Invalid pending renewal outpoint.');
  if(!sameRollupPoint(archive.head,intent.head))return clear();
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
   if(next==='flush')throw new Error('No matching batch was observed for the pending renewal. Keeping the intent for retry.');
  }
  if(next==='moved')throw new Error('The pool head was spent outside this operator, which cannot follow that yet.');
  if(next==='adopt'){
   const moved=await renewedRollupPool(o.indexer,o.pool,o.token,{head:archive.head,reserves:carriedReserves(archive.reserves,intent.reserves)},coin!.settledBy!);
   await adopt(moved);
   o.log('adopted the head an interrupted renewal created');
  }else clear();
 };
 return {pending,record,adopt,settle};
}
