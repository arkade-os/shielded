import {EsploraProvider,RestIndexerProvider,isVtxoSpent,timelockToSequence,type DefaultVtxo,type EventSourceFactory,type ExplorerTransaction,type GetVtxosOptions,type IndexerProvider,type PaginationOptions,type SubscriptionResponse,type SubscriptionFilter,type SubscriptionEvent,type SubscriptionHeartbeat,type VirtualCoin,type Wallet} from '@arkade-os/sdk';
import {hex} from '@scure/base';
import {privateInterval} from '../shielded/network-privacy.ts';

/** A wallet that can name its own plain boarding addresses, which no build has ever shown. */
export interface OwnBoardingWallet {ownBoardingAddresses():Promise<string[]>}
type BoardingScript=Pick<DefaultVtxo.Script,'pkScript'|'options'|'onchainAddress'>;
/**
 * The boarding addresses a private transport may answer on the device: `scripts` without every one a person can have been given. That is a delegated executor watch, in `handed`,
 * and any script a receive address resolves to: a stored one, in `receive`, which the SDK lists as boarding too once its operator key is retired, and one with the receive script's own exit delay.
 * Opening a wallet reads what is left out here from the explorer, one address after another. Read `scripts` first, so an address handed out between the reads is in a later list rather than missing from it.
 */
export const ownBoardingOf=(wallet:Pick<Wallet,'network'>&{offchainTapscript:Pick<DefaultVtxo.Script,'options'>},scripts:readonly BoardingScript[],receive:readonly {script:string}[],handed:readonly {script:Pick<BoardingScript,'onchainAddress'>}[]):string[]=>{
 const delay=(script:Pick<BoardingScript,'options'>)=>timelockToSequence(script.options.csvTimelock),receiving=new Set(receive.map(contract=>contract.script)),given=new Set(handed.map(watch=>watch.script.onchainAddress(wallet.network)));
 return scripts.filter(script=>delay(script)!==delay(wallet.offchainTapscript)&&!receiving.has(hex.encode(script.pkScript))).map(script=>script.onchainAddress(wallet.network)).filter(address=>!given.has(address));
};
const ownBoarding=new Set<OwnBoardingWallet>();
/** Registers `wallet` so that a private transport answers explorer reads of its own plain boarding addresses on the device: the SDK reads each one before the wallet reports ready and polls it every minute, and no build has ever shown one. Call it before the contract manager starts. */
export function answerOwnBoarding(wallet:OwnBoardingWallet):()=>void{ownBoarding.add(wallet);void retireOwn();return()=>{ownBoarding.delete(wallet);};}
const watching=new Set<Map<string,()=>void>>();
/** The SDK starts watching a wallet's boarding addresses while that wallet is still being created, so a watch can predate the registration that would have answered it here; each one left running would poll the explorer for the session. */
const retireOwn=async()=>{
 const own=await answeredHere();
 for(const live of watching)for(const [address,stop] of live)if(own.has(address)){live.delete(address);stop();}
};
export const answeredHere=async():Promise<ReadonlySet<string>>=>{
 const own=new Set<string>();
 for(const wallet of ownBoarding)try{for(const address of await wallet.ownBoardingAddresses())own.add(address);}
 catch{/* a set this device cannot name leaves every address to the explorer */}
 return own;
};

export const ISOLATED_RETRY_MS=2_000,ISOLATED_RETRY_CAP_MS=60_000,ISOLATED_RETRIES=6;
/** A gap this snapshot cannot describe: only the SDK's own reset re-reads far enough back to close it. */
export class MissedScriptEvent extends Error {}

export class AsyncQueue<T> implements AsyncIterableIterator<T> {
 private values:T[]=[];private waiters:{resolve:(value:IteratorResult<T>)=>void;reject:(error:unknown)=>void}[]=[];private done=false;private error:unknown;
 constructor(private onClose:()=>void=()=>{}){}
 [Symbol.asyncIterator](){return this;}
 push(value:T){if(this.done)return;const waiter=this.waiters.shift();if(waiter)waiter.resolve({done:false,value});else if(this.values.length>=256)this.fail(new Error('Native stream consumer fell behind'));else this.values.push(value);}
 next():Promise<IteratorResult<T>>{if(this.values.length)return Promise.resolve({done:false,value:this.values.shift()!});if(this.done)return this.error?Promise.reject(this.error):Promise.resolve({done:true,value:undefined});return new Promise((resolve,reject)=>this.waiters.push({resolve,reject}));}
 end(){if(this.done)return;this.done=true;this.values=[];this.onClose();for(const waiter of this.waiters.splice(0))if(this.error)waiter.reject(this.error);else waiter.resolve({done:true,value:undefined});}
 fail(error:unknown){if(this.done)return;this.error=error;this.end();}
 async return():Promise<IteratorResult<T>>{this.end();return {done:true,value:undefined};}
}
const pageOf=<T>(items:T[],opts?:PaginationOptions)=>{
 if(opts?.pageIndex===undefined&&opts?.pageSize===undefined)return {items};
 const requested=opts?.pageIndex??1,size=opts?.pageSize??500;if(!Number.isSafeInteger(requested)||requested<0||!Number.isSafeInteger(size)||size<=0)throw new Error('Invalid native pagination');
 const index=Math.max(1,requested),total=Math.ceil(items.length/size);
 return {items:items.slice((index-1)*size,index*size),page:{current:index,next:Math.min(index+1,total),total}};
};
const mapItems=async<T,R>(items:T[],read:(item:T)=>Promise<R>)=>{const results:R[]=new Array(items.length);let next=0;await Promise.all(Array.from({length:Math.min(4,items.length)},async()=>{for(;;){const index=next++;if(index>=items.length)return;results[index]=await read(items[index]!);}}));return results;};
let streamReservations=0,polling=0;const pollWaiters:(()=>void)[]=[];
const pollRead=async<T>(signal:AbortSignal,read:()=>Promise<T>):Promise<T|undefined>=>{if(polling>=4)await new Promise<void>(resolve=>pollWaiters.push(resolve));else polling++;try{return signal.aborted?undefined:await read();}finally{const next=pollWaiters.shift();if(next)next();else polling--;}};
const pollDelay=(signal:AbortSignal,ms:number)=>new Promise<void>(resolve=>{const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);resolve();},timer=setTimeout(done,ms);if(signal.aborted)done();else signal.addEventListener('abort',done,{once:true});});
const outpointOf=(coin:{txid:string;vout:number})=>coin.txid+':'+coin.vout;
const fingerprint=(coin:VirtualCoin)=>JSON.stringify(coin,(_key,value)=>typeof value==='bigint'?String(value):value);
interface Tracked {coin:VirtualCoin;gen:number}
type Snapshots=Map<string,Map<string,Tracked>>;
let folds=0;
const settledRank=(coin:VirtualCoin)=>(coin.isSwept?4:0)+(coin.isUnrolled?2:0)+(isVtxoSpent(coin)?1:0);
// A read is only as fresh as the moment it started, so a stream event that landed since then wins, and a coin never walks back from spent or swept to unspent.
const supersedes=(held:Tracked|undefined,coin:VirtualCoin,gen:number)=>held!==undefined&&(held.gen>gen||settledRank(held.coin)>settledRank(coin));
const foldInto=(known:Map<string,Tracked>,key:string,coin:VirtualCoin,gen:number)=>{if(!supersedes(known.get(key),coin,gen))known.set(key,{coin,gen});};
// Keeps a streamed script's snapshot current. Spent and swept coins are kept rather than dropped: the indexer still returns them, so dropping one would re-announce it and would disarm the lost-coin check.
const absorb=(snapshots:Snapshots,script:string,event:SubscriptionResponse)=>{
 const known=snapshots.get(script);if(!known)return;
 for(const coin of [...event.newVtxos,...event.spentVtxos,...event.sweptVtxos])foldInto(known,outpointOf(coin),coin,++folds);
};
export const isolatedBackoff=(attempt:number)=>privateInterval(Math.min(ISOLATED_RETRY_MS*2**attempt,ISOLATED_RETRY_CAP_MS));
interface LogicalStream {queue:AsyncQueue<SubscriptionResponse>;attach:(script:string,id:string|null)=>void;detach:(script:string)=>void}
interface LogicalSubscription {entries:Map<string,string|null>;streams:Set<LogicalStream>;tail:Promise<unknown>;closed:boolean}
export class IsolatedIndexerProvider extends RestIndexerProvider {
 private base:IndexerProvider;private subscriptions=new Map<string,LogicalSubscription>();
 constructor(url:string,eventSource?:EventSourceFactory,base?:IndexerProvider,private pollMs=20_000,private streams=32){super(url,{eventSource});this.base=base??new RestIndexerProvider(url,{eventSource});}
 override async getVtxos(opts?:GetVtxosOptions):ReturnType<IndexerProvider['getVtxos']>{
  if(opts?.scripts&&opts?.outpoints)throw new Error('scripts and outpoints are mutually exclusive options');
  const items=opts?.scripts??opts?.outpoints;
  if(!items?.length)return this.base.getVtxos(opts);
  const rows=(await mapItems(items as (string|{txid:string;vout:number})[],async item=>{
   const vtxos:VirtualCoin[]=[];let pageIndex=1;
   for(;;){
    const result=await this.base.getVtxos({...opts,pageIndex,pageSize:100,...(typeof item==='string'?{scripts:[item]}:{outpoints:[item]})} as GetVtxosOptions);
    vtxos.push(...result.vtxos);const page=result.page;
    if(!page)return vtxos;
    if(page.current!==pageIndex||!Number.isSafeInteger(page.total)||page.total<0||!Number.isSafeInteger(page.next)||page.next<0)throw new Error('Invalid isolated indexer page');
    if(page.current>=page.total){if(page.current>page.total&&result.vtxos.length)throw new Error('Invalid isolated indexer page');return vtxos;}
    if(page.next!==page.current+1)throw new Error('Invalid isolated indexer page');
    pageIndex=page.next;
   }
  })).flat();
  const unique=[...new Map(rows.map(coin=>[coin.txid+':'+coin.vout,coin])).values()].sort((a,b)=>a.txid.localeCompare(b.txid)||a.vout-b.vout),result=pageOf(unique,opts);
  return {vtxos:result.items,...(result.page?{page:result.page}:{})};
 }
 override async getUtxos(opts:Parameters<RestIndexerProvider['getUtxos']>[0]):ReturnType<RestIndexerProvider['getUtxos']>{
  if(opts.scripts||!opts.outpoints?.length||!this.base.getUtxos)throw new Error('Private boarding spend checks require explicit outpoints');
  const items=[...new Map(opts.outpoints.map(o=>[outpointOf(o),o])).values()];
  const rows=(await mapItems(items,async item=>{
   const {utxos,page}=await this.base.getUtxos!({outpoints:[item]});
   if(utxos.length>1||utxos.some(row=>outpointOf(row)!==outpointOf(item))||page&&page.current<page.total)throw new Error('Invalid isolated boarding spend');
   return utxos;
  })).flat().sort((a,b)=>a.txid.localeCompare(b.txid)||a.vout-b.vout);
  const result=pageOf(rows,opts);
  return {utxos:result.items,...(result.page?{page:result.page}:{})};
 }
 override async getVirtualTxs(txids:string[],opts?:PaginationOptions):ReturnType<IndexerProvider['getVirtualTxs']>{
  if(txids.length<=1)return this.base.getVirtualTxs(txids,opts);
  const rows=(await mapItems([...new Set(txids)],id=>this.base.getVirtualTxs([id]))).flatMap(result=>result.txs),result=pageOf([...new Set(rows)].sort(),opts);
  return {txs:result.items,...(result.page?{page:result.page}:{})};
 }
 override async subscribeForScripts(scripts:string[],existingId?:string,signal?:AbortSignal):Promise<string>{
  if(signal?.aborted)throw signal.reason??new DOMException('Subscription cancelled','AbortError');
  if(!scripts.length||scripts.some(script=>typeof script!=='string'||!script))throw new Error('Native subscriptions need scripts');
  const id=existingId??crypto.randomUUID(),record=existingId?this.subscriptions.get(id):{entries:new Map(),streams:new Set<LogicalStream>(),tail:Promise.resolve(),closed:false};
  if(!record||record.closed)throw new Error('Native subscription not found');this.subscriptions.set(id,record);
  const update=record.tail.catch(()=>{}).then(async()=>{
   const added:string[]=[];let failure:unknown;
   const cancelled=()=>record.closed||signal?.aborted?{reason:signal?.reason??new DOMException('Subscription cancelled','AbortError') as unknown}:undefined;
   try{
    const stop=cancelled();if(stop)throw stop.reason;
    // Four at a time: a registration that fails stops the others starting, and one that lands after the failure gives its reservation back here rather than in the rollback.
    await mapItems([...new Set(scripts)].filter(script=>!record.entries.has(script)),async script=>{
     if(failure!==undefined)return;
     const early=cancelled();if(early){failure??=early.reason;return;}
     let remote:string|null=null;
     if(streamReservations<this.streams){streamReservations++;try{remote=await this.base.subscribeForScripts([script],undefined,signal);}catch(error){streamReservations--;failure??=error;return;}}
     const late=cancelled();
     if(late||failure!==undefined){if(remote){streamReservations--;await this.base.unsubscribeForScripts(remote).catch(()=>{});}if(late)failure??=late.reason;return;}
     record.entries.set(script,remote);added.push(script);for(const stream of record.streams)stream.attach(script,remote);
    });
    if(failure!==undefined)throw failure;
   }catch(error){
    for(const script of added){const remote=record.entries.get(script);record.entries.delete(script);for(const stream of record.streams)stream.detach(script);if(remote){streamReservations--;await this.base.unsubscribeForScripts(remote).catch(()=>{});}}
    if(!existingId){record.closed=true;this.subscriptions.delete(id);}throw error;
   }
  });
  record.tail=update;await update;return id;
 }
 override getSubscription(id:string,signal:AbortSignal):AsyncIterableIterator<SubscriptionResponse>{
  const record=this.subscriptions.get(id);if(!record||record.closed)throw new Error('Native subscription not found');
  for(const previous of [...record.streams])previous.queue.end();
  const controllers=new Map<string,AbortController>(),iterators=new Map<string,AsyncIterableIterator<SubscriptionResponse>>(),snapshots:Snapshots=new Map();
  const stop=()=>{signal.removeEventListener('abort',stop);for(const script of [...controllers.keys()])stream.detach(script);record.streams.delete(stream);queue.end();};
  const queue=new AsyncQueue<SubscriptionResponse>(stop);
  const stream:LogicalStream={queue,detach:script=>{controllers.get(script)?.abort();controllers.delete(script);snapshots.delete(script);const iterator=iterators.get(script);iterators.delete(script);void iterator?.return?.().catch(()=>{});},attach:(script,remote)=>{
   if(signal.aborted||controllers.has(script))return;
   const controller=new AbortController();controllers.set(script,controller);
   const live=()=>!controller.signal.aborted&&!signal.aborted;
   let catching:Promise<void>|undefined,owed=false;
   // A recovery read owes a gap, so exhausting its budget hands the stream to the SDK. A seed read owes none — the SDK has just read every script itself — so it leaves the script without a baseline, which is what the no-snapshot guard catches at the first real failure.
   const catchUp=async(from:number)=>{
    for(let tries=from;;tries++){
     try{const caught=await this.readScript(script,controller.signal,snapshots);if(!live())return;if(caught&&owed)queue.push(caught);owed=false;return;}
     catch(error){
      if(!live())return;
      if(error instanceof MissedScriptEvent)return void queue.fail(error);
      if(tries>=ISOLATED_RETRIES){if(owed)queue.fail(error);return;}
      await pollDelay(controller.signal,isolatedBackoff(tries));
     }
    }
   };
   void (async()=>{
    // One script's transport failure backs that script off alone; the siblings keep streaming. Only an undescribable gap or an exhausted budget fails the logical stream, which is what makes the SDK reset and re-read.
    for(let attempt=0;;attempt++){
     const recovering=attempt>0;
     if(recovering){await pollDelay(controller.signal,isolatedBackoff(attempt-1));if(!live())return;}
     if(remote!==null&&recovering&&!snapshots.has(script))return void queue.fail(new MissedScriptEvent('An isolated stream has no snapshot to catch up against; catch up before reconnecting'));
     let failure:unknown;
     try{
      const iterator=remote===null?this.pollScript(script,controller.signal,snapshots,()=>{attempt=0;}):this.base.getSubscription(remote,controller.signal);iterators.set(script,iterator);
      // Reopened before the re-read, so an event landing during the read arrives on the stream instead of in a gap; the snapshot keeps the overlap from being announced twice.
      if(remote!==null){if(recovering)owed=true;catching??=catchUp(attempt).finally(()=>{catching=undefined;});}
      for await(const event of iterator){if(!live())return;absorb(snapshots,script,event);queue.push(event);attempt=0;}
     }catch(error){failure=error;}
     if(!live())return;
     if(failure instanceof MissedScriptEvent||attempt>=ISOLATED_RETRIES)return void queue.fail(failure??new Error('An isolated subscription closed; catch up before reconnecting'));
    }
   })();
  }};
  record.streams.add(stream);if(signal.aborted)stop();else{signal.addEventListener('abort',stop,{once:true});for(const [script,remote] of record.entries)stream.attach(script,remote);}
  return queue;
 }
 override async unsubscribeForScripts(id:string,scripts?:string[]):Promise<void>{
  const record=this.subscriptions.get(id);if(!record)return;
  if(!scripts){record.closed=true;this.subscriptions.delete(id);}
  await record.tail.catch(()=>{});
  const selected=scripts??[...record.entries.keys()];
  await Promise.all(selected.map(async script=>{if(!record.entries.has(script))return;const remote=record.entries.get(script);record.entries.delete(script);for(const stream of record.streams)stream.detach(script);if(remote){streamReservations--;await this.base.unsubscribeForScripts(remote);}}));
  if(!record.entries.size){record.closed=true;this.subscriptions.delete(id);for(const stream of [...record.streams])stream.queue.end();}
 }
 override getFilteredSubscription(_filter:SubscriptionFilter,_signal:AbortSignal):AsyncIterableIterator<SubscriptionEvent|SubscriptionHeartbeat>{throw new Error('Native privacy uses individual script subscriptions, not global filters');}
 /** One script's own state, as the delta against the last snapshot this stream kept for it. */
 private async readScript(script:string,signal:AbortSignal,snapshots:Snapshots):Promise<SubscriptionResponse|undefined>{
  const began=folds;
  const result=await pollRead(signal,()=>this.getVtxos({scripts:[script]}));if(signal.aborted||!result)return undefined;
  const current=new Map(result.vtxos.map(coin=>[outpointOf(coin),coin])),previous=snapshots.get(script);
  if(previous&&[...previous.keys()].some(key=>!current.has(key)))throw new MissedScriptEvent('An isolated snapshot lost a coin; catch up before reconnecting');
  const changed=result.vtxos.filter(coin=>{const held=previous?.get(outpointOf(coin));return supersedes(held,coin,began)?false:!held||fingerprint(held.coin)!==fingerprint(coin);});
  if(signal.aborted)return undefined;
  if(previous)for(const [key,coin] of current)foldInto(previous,key,coin,began);
  else snapshots.set(script,new Map([...current].map(([key,coin])=>[key,{coin,gen:began}])));
  // SDK watchers consume removals from spentVtxos; keep the actual swept/unrolled flags.
  return changed.length?{scripts:[script],newVtxos:changed.filter(coin=>!isVtxoSpent(coin)&&!coin.isSwept&&!coin.isUnrolled),spentVtxos:changed.filter(coin=>isVtxoSpent(coin)||coin.isUnrolled||coin.isSwept),sweptVtxos:changed.filter(coin=>coin.isSwept)}:undefined;
 }
 private async* pollScript(script:string,signal:AbortSignal,snapshots:Snapshots,onRead:()=>void):AsyncIterableIterator<SubscriptionResponse>{
  while(!signal.aborted){
   const event=await this.readScript(script,signal,snapshots);
   if(signal.aborted)return;
   onRead();
   if(event)yield event;
   await pollDelay(signal,this.pollMs*(1+Math.random()/4));
  }
 }
 retire(){for(const record of this.subscriptions.values()){record.closed=true;for(const remote of record.entries.values())if(remote)streamReservations--;record.entries.clear();for(const stream of [...record.streams])stream.queue.fail(new Error('Native network generation retired'));}this.subscriptions.clear();}
}
export class IsolatedOnchainProvider extends EsploraProvider {
 constructor(url:string,pollMs?:number){
  super(url,pollMs===undefined?{forcePolling:true}:{forcePolling:true,pollingInterval:pollMs});
  // The SDK re-reads this every round; its own class field would shadow an accessor declared on this class.
  if(pollMs!==undefined)Object.defineProperty(this,'pollingInterval',{get:()=>privateInterval(pollMs)});
 }
 override async getCoins(address:string):ReturnType<EsploraProvider['getCoins']>{return (await answeredHere()).has(address)?[]:super.getCoins(address);}
 override async getTransactions(address:string):ReturnType<EsploraProvider['getTransactions']>{return (await answeredHere()).has(address)?[]:super.getTransactions(address);}
 override async watchAddresses(addresses:string[],callback:(txs:ExplorerTransaction[])=>void):Promise<()=>void>{
  const live=new Map<string,()=>void>(),own=await answeredHere();
  try{for(const address of new Set(addresses))if(!own.has(address))live.set(address,await super.watchAddresses([address],callback));}
  catch(error){for(const stop of live.values())stop();throw error;}
  watching.add(live);void retireOwn();
  return ()=>{watching.delete(live);for(const stop of live.values())stop();};
 }
}
