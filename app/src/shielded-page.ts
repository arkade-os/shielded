import {FetchError,isRetryableProviderError,TxType,type Activity,type PaymentHandle,type PaymentRequest,type PaymentRouter,type RouteQuote,type WebAuthnClient} from '@arkade-os/sdk';
import {bytesToHex} from '@noble/hashes/utils.js';
import {base64urlnopad} from '@scure/base';
import {parseMasterSecret} from '../../packages/protocol/src/wallet-keys.ts';
import {createPasskeySeed,passkeyFailure,restorePasskeySeed,type PasskeyOutcome,type PasskeySeed,type PasskeyWordCount} from '../../packages/protocol/src/passkey.ts';
import type {ShieldedNoteRepository,SentRecord} from '../../src/shielded/repository.ts';
import {epochIdle} from '../../src/shielded/epoch-sync.ts';
import {rateLimitHolding,rateLimitHoldingMs} from '../../src/shielded/network-privacy.ts';
import {shieldedSteps,type ShieldedWallet} from '../../src/shielded/wallet.ts';
import {poolEdgePage,rejected,type ArkCoin} from '../../src/shielded/pool.ts';
import {NoteShortfall,bitcoinTarget,linkAmountRefusal} from '../../src/shielded/rails.ts';
import {isShieldedHandle,watchHandle,type StepState} from '../../src/shielded/handle.ts';
import {noRailErrorText,pausedErrorText,satsText,swapRefundText,swapTimeLine} from './rollup-client.ts';
import {restoreNativeStorage} from './native-storage.ts';
import {BACKED_UP} from './native-setup-journal.ts';
import {passkeyRecord,savePasskey,passkeyRecordOf,type PasskeyRecord} from './passkey-record.ts';
export {PASSKEY,passkeyRecord,passkeyRecordOf,type PasskeyRecord} from './passkey-record.ts';
import {ASSET_METADATA_KEY,assetText} from './wallet-assets.ts';
import {LOCKED,lockedRecordOf} from './locked-wallet.ts';

export {BACKED_UP};
export const DEVICE_ONLY='shielded-passkey-device-only-v1',EMPTY_RESTORE_DISMISSED='shielded-empty-restore-dismissed-v1',SECRET='shielded-rollup-wallet-secret-v1',SENT='shielded-rollup-sent-v1',BORN='shielded-rollup-wallet-born-v1',CREATED='shielded-rollup-wallet-created-v1';
export type PageStorage=Pick<Storage,'getItem'|'setItem'|'removeItem'|'key'|'length'>;
function fetchErrorText(error:unknown){
 if(!(error instanceof FetchError))return;
 if(!['GET','HEAD'].includes((error.method??'GET').toUpperCase()))return 'The wallet service request did not finish. Its outcome may be unknown. Check its status before trying again.';
 let url:URL|undefined;try{url=new URL(error.url??'');}catch{}
 const service=url?.hostname.startsWith('mempool.')||url?.pathname.includes('/api/address/')?'Bitcoin explorer':url?.pathname.includes('/v1/indexer/')?'Wallet indexer':'Wallet service';
 const causes:Record<string,string>={
  'Tor connection failed':'The Tor connection failed.',
  'private TLS verification failed':'The service failed secure connection verification.',
  'private TLS handshake failed':'The service connection failed while it was being secured.',
  'private TLS connection failed':'The service connection was lost before it was secured.',
  'private HTTP handshake failed':'The service connection failed.',
  'private HTTP request failed; outcome may be unknown':'The service connection was interrupted.',
  'private request timed out; outcome may be unknown':'The service timed out.',
  'Native network generation is retired or paused':'The connection was paused.',
 };
 const cause=typeof error.cause==='string'?error.cause:error.cause instanceof Error?error.cause.message:'';
 // Arti's error-kind wording only: no digits or colons, so no address or URL rides along.
 const kind=/^Tor connection failed: ([a-zA-Z][a-zA-Z ,.()/-]{0,99})$/.exec(cause)?.[1]?.replace(/\.$/,'');
 const reason=Object.hasOwn(causes,cause)?causes[cause]:kind?`The Tor connection failed (${kind}).`:undefined;
 return `${service} could not be reached. Wallet data may be out of date.${reason?' '+reason:''}`;
}
export const errorText=(error:unknown)=>pausedErrorText(error)??swapRefundText(error)??noRailErrorText(error)??fetchErrorText(error)??(error instanceof Error?error.message:typeof error==='string'?error:'The action failed.');
// Bounded: an error's cause can point back up its own chain, and the walk must still end.
const inChain=(error:unknown,found:(e:{release?:unknown})=>boolean)=>{for(let e=error,depth=0;typeof e==='object'&&e!==null&&depth<16;e=(e as {cause?:unknown}).cause,depth++)if(found(e as {release?:unknown}))return true;return false;};
/** May still land unless proven otherwise once the payment exists (`started`): only the wallet's released verdict (ReservationFailure.release) proves nothing went in, and an unreleased one anywhere means it may have. */
export const outcomeUnknown=(error:unknown,started:boolean)=>rejected(error,'outcome-unknown')||error instanceof FetchError&&!['GET','HEAD'].includes((error.method??'GET').toUpperCase())||inChain(error,e=>e.release===false)||started&&!swapRefundText(error)&&!inChain(error,e=>e.release===true);
export const failedSend=(error:unknown,started:boolean)=>{const unknown=outcomeUnknown(error,started);return {unknown,error:errorText(error),...(unknown&&rejected(error,'outcome-unknown')?{own:true}:{})};};
export const OFFLINE_TEXT='Can’t reach the wallet’s servers. Check your connection.';
/** Reads only: a write that failed this way may still have landed, so it keeps errorText's words. */
// The three strings are Chromium's, Safari's and Firefox's own messages for a fetch that got no response, so they are matched whole.
export const readErrorText=(error:unknown)=>error instanceof Error&&!(error instanceof FetchError)&&(error as {status?:unknown}).status===undefined&&/^(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.)$/.test(error.message)?OFFLINE_TEXT:errorText(error);
export const activityReceived=(item:Activity)=>item.amount!==0?item.amount>0:item.txs.at(-1)?.type===TxType.TxReceived;
export const historyDirection=(item:Activity):'in'|'out'|'own'=>item.intent?.kind==='shield'||item.intent?.kind==='merge'||item.intent?.kind==='self-send'?'own':activityReceived(item)?'in':'out';
export type WalletTab='home'|'activity'|'receive'|'send';
// Only Activity mounts the full list. Its sheet stays mounted through dismissal.
// The dock keeps a three-row Home preview behind the payment sheets.
export function activityRowsForView(rows:readonly Activity[],tab:WalletTab,docked:boolean){
 if(tab==='activity')return rows;
 return docked||tab==='home'?rows.slice(0,3):[];
}
export function pageActivityHistory(history:Activity[],lightning:Activity[]){
 const fundingKey=(amount:number,txid:unknown)=>typeof txid==='string'&&Number.isFinite(amount)?`${amount}:${txid}`:'';
 const index=new Map<string,{receipt:Activity|undefined;withdrawals:number}>();
 for(const receipt of lightning){
  const intent=receipt.intent;
  if(intent?.kind!=='onchain-swap'&&!(intent?.kind==='lightning-send'&&intent.outcome==='paid'))continue;
  const key=fundingKey(receipt.amount,intent.metadata?.fundingTxid);
  if(!key)continue;
  const entry=index.get(key);
  if(entry)entry.receipt=undefined;
  else index.set(key,{receipt,withdrawals:0});
 }
 // Count both sides before merging. Several transactions in one withdrawal may name the same funding.
 const candidates=history.map(row=>{
  if(!index.size||row.intent?.kind!=='unshield'||activityReceived(row))return;
  let candidate,count=0;
  for(const txid of new Set(row.txs.map(tx=>tx.key.arkTxid))){
   const entry=index.get(fundingKey(row.amount,txid));
   if(!entry)continue;
   entry.withdrawals++;candidate=entry;count++;
  }
  return count===1?candidate:undefined;
 });
 const rows=history.map((row,i)=>{
  const entry=candidates[i],receipt=entry?.withdrawals===1?entry.receipt:undefined;
  if(!receipt)return row;
  const paid=receipt.intent!,{to:_swap,...own}=row.intent!.metadata??{};
  return {...row,...(paid.kind==='onchain-swap'?{id:receipt.id,settled:receipt.settled}:{}),intent:{...paid,metadata:{...own,...paid.metadata}}};
 });
 const extra=lightning.filter(row=>row.intent?.kind!=='lightning-send'&&(row.intent?.kind!=='onchain-swap'||!index.get(fundingKey(row.amount,row.intent.metadata?.fundingTxid))?.withdrawals));
 return [...rows,...extra].sort((a,b)=>b.createdAt-a.createdAt);
}

/** The funded panel reads the last step off the same Activity row that shows it, so both say the same words. */
export const pageSwapLine=(rows:readonly Activity[],quoteId:unknown,now=Date.now())=>{
 const row=typeof quoteId==='string'?rows.find(entry=>entry.id===`shielded-bitcoin:send:${quoteId}`):undefined;
 return row?.intent?.kind==='onchain-swap'&&row.intent.outcome==='pending'?swapTimeLine(row.intent.metadata??{},now):undefined;
};

export type ActivityNotice={id:string;text:string;detail:string;received:boolean;more:number};
export type ActivitySeen={ids:ReadonlySet<string>;sources:number};
/** The newest money movement these rows added, for a toast. `sources` flags the history readers that have answered; the first answer from any of them seeds silently, so startup, restore and a late Lightning start never announce old history. */
export function pageActivityNotice(rows:readonly Activity[],seen:ActivitySeen|undefined,sources:number,label=(assetId:string,amount:bigint)=>assetText(amount,assetId)):{seen:ActivitySeen;notice?:ActivityNotice}{
 const ids=new Set(seen?.ids??[]);for(const row of rows)ids.add(row.id);
 if(!seen||seen.sources!==sources)return {seen:{ids,sources}};
 const fresh=rows.filter(row=>!seen.ids.has(row.id)&&row.amount!==0&&historyDirection(row)!=='own'&&row.intent?.metadata?.stage!=='boarding'&&row.intent?.outcome!=='refunded').sort((a,b)=>b.createdAt-a.createdAt);
 const newest=fresh[0];if(!newest)return {seen:{ids,sources}};
 const pendingBitcoin=newest.intent?.kind==='onchain-swap'&&!newest.settled;
 const received=historyDirection(newest)==='in',asset=newest.txs.at(-1)?.assets?.[0];
 return {seen:{ids,sources},notice:{id:newest.id,received,more:fresh.length-1,
  text:`${pendingBitcoin?'Sending':received?'Received':newest.intent?.kind==='unshield'?'Withdrew':'Sent'} ${asset?label(asset.assetId,asset.amount<0n?-asset.amount:asset.amount):satsText(Math.abs(newest.amount))}`,
  detail:pendingBitcoin?'Awaiting Bitcoin confirmation':newest.settled?'':received?'Arriving; not settled yet':'Not settled yet'}};
}

export function pageCache(source:ShieldedNoteRepository){
 let closed=false;
 const writes=new Set<Promise<void>>();
 const repository:ShieldedNoteRepository={
  version:source.version,getAccount:token=>source.getAccount(token),clear:()=>source.clear(),[Symbol.asyncDispose]:()=>source[Symbol.asyncDispose](),
  saveAccount(token,snapshot){
   if(closed)return Promise.reject(new Error('The wallet cache was closed for restoration.'));
   const write=Promise.resolve().then(()=>source.saveAccount(token,snapshot));writes.add(write);
   void write.then(()=>writes.delete(write),()=>writes.delete(write));return write;
  },
 };
 return {repository,close(){closed=true;},async drain(){await Promise.allSettled([...writes]);}};
}

export const PAGE_BUSY_MS=30_000,PAGE_BUSY_MAX_MS=300_000,PAGE_READ_ATTEMPTS=5;
const PAGE_BUSY_LEAD='Showing your saved balance. The wallet’s servers are busy; trying again within ';
// A bound, not a countdown: the text is written once at the refusal and nothing re-renders it while the pause runs down.
export const pageBusyText=(ms:number)=>`${PAGE_BUSY_LEAD}${ms<=60_000?'a minute':`${Math.ceil(ms/60_000)} minutes`}.`;
export const isPageBusy=(text:string)=>text.startsWith(PAGE_BUSY_LEAD);
/** An explicit status names its own outcome, so a 403 is never read off someone else's cooldown; only a statusless failure falls back to the message and to the transport's record of a 429. */
const pageRateLimited=(error:unknown)=>{
 const status=(error as {status?:number})?.status;
 if(typeof status==='number')return status===429;
 return error instanceof Error&&/\b429\b|too many requests/i.test(error.message)||rateLimitHoldingMs()>0;
};
/** Busy and failure kept apart before any join: a joined string cannot be classified, and whichever reader published first would decide for the rest. */
export const pageReadErrors=(errors:Readonly<Record<string,string|undefined>>)=>{
 const messages=Object.values(errors).filter((text):text is string=>!!text);
 return {busy:messages.find(isPageBusy)??'',error:[...new Set(messages.filter(text=>!isPageBusy(text)))].join(' ')};
};
/** One pause for every page read, because the CDN's limit counts this address across all its hosts: a per-reader ladder answers one refusal with five. */
function pageBusyGate(){
 let until=0,delay=0,epoch=0;
 const gate={
  get waitingMs(){return Math.max(0,until-Date.now());},
  get epoch(){return epoch;},
  refuse(){
   epoch++;delay=Math.min(delay?delay*2:PAGE_BUSY_MS,PAGE_BUSY_MAX_MS);
   until=Math.max(until,Date.now()+Math.max(rateLimitHoldingMs(),Math.round(delay*(1+Math.random()/4))));
   return gate.waitingMs;
  },
  // Only a read begun after the refusal: one already in flight proves nothing about the pause it landed in.
  pass(at:number){if(at===epoch){until=0;delay=0;}},
  async wait(signal:AbortSignal){
   for(let ms=gate.waitingMs;ms>0&&!signal.aborted;ms=gate.waitingMs)await new Promise<void>(resolve=>{
    const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);resolve();},timer=setTimeout(done,ms);
    signal.addEventListener('abort',done,{once:true});if(signal.aborted)done();
   });
  },
 };
 return gate;
}
type PageBusyGate=ReturnType<typeof pageBusyGate>;

type PageRetry={delayMs?:number;attempts?:number;gate?:PageBusyGate;fromStore?:boolean;onError?:(error:unknown)=>void;onBusy?:(ms:number)=>void;onTerminal?:(error:unknown)=>void;shouldRetry?:()=>boolean};
function retryablePageError(error:unknown){
 if(!(error instanceof Error))return false;
 if(poolEdgePage(error))return true;
 const status=(error as Error&{status?:number}).status;
 if(status!==undefined)return status===408||status===429||status>=500;
 // A sealed read whose three relay attempts brought nothing is as transient as a 5xx; outcome-unknown stays final, since the pool may have run it.
 return isRetryableProviderError(error)||rateLimitHolding()||rejected(error,'unavailable')||/^The pool did not answer \((?:5\d\d|network error)\)\.$/.test(error.message);
}
export async function retryPageRead<T>(read:()=>Promise<T>,signal:AbortSignal,options:PageRetry={}):Promise<T|undefined>{
 // Unbounded by default: the startup readers are single-flight on a 60 s-capped ladder, so their load is already paced.
 const limit=options.attempts??Infinity;
 for(let attempt=0;!signal.aborted;attempt++){
  await options.gate?.wait(signal);
  if(signal.aborted)return;
  const began=options.gate?.epoch??0;
  // A read served from the store never reached the network, so its success says nothing about the pause.
  try{const value=await read();if(!options.fromStore)options.gate?.pass(began);return signal.aborted?undefined:value;}
  catch(error){
   if(signal.aborted)return;
   const busy=!!options.gate&&pageRateLimited(error);
   if(busy)options.onBusy?.(options.gate!.refuse());else options.onError?.(error);
   const retry=(busy||retryablePageError(error))&&attempt+1<limit&&options.shouldRetry?.()!==false;
   if(signal.aborted)return;
   if(!retry){if(!busy)options.onTerminal?.(error);throw error;}
   // A busy pause is the gate's wait at the top of the loop; the ladder below is for everything else.
   if(busy)continue;
   await new Promise<void>(resolve=>{
    const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);resolve();};
    const timer=setTimeout(done,Math.min((options.delayMs??5000)*2**Math.min(attempt,4),60_000)*(1+Math.random()/4));
    signal.addEventListener('abort',done,{once:true});if(signal.aborted)done();
   });
  }
 }
}

export function pageClose<A extends unknown[],T>(close:(...args:A)=>Promise<T>){
 let completed:Promise<T>|undefined;
 return(...args:A)=>completed??=Promise.resolve().then(()=>close(...args)).catch(error=>{completed=undefined;throw error;});
}

export function pageActions(changed:()=>void){
 const pending=new Set<PaymentHandle>();
 return {get busy(){return pending.size>0;},track(handle:PaymentHandle){
  if(pending.has(handle))return;
  pending.add(handle);changed();
  const finish=()=>{pending.delete(handle);changed();};
  void Promise.resolve().then(()=>handle.settled({timeoutMs:30*60_000})).then(finish,finish);
 }};
}

export function openPageWallet<P,W extends {dispose():Promise<void>}>(prepare:()=>Promise<P>,create:(prepared:P,signal:AbortSignal)=>Promise<W>,disposeWallet:(wallet:W)=>Promise<void>=wallet=>wallet.dispose(),retry:PageRetry={}){
 let cancelled=false,wallet:W|undefined;
 const controller=new AbortController();
 const dispose=pageClose(()=>disposeWallet(wallet!));
 const ready=(async()=>{
  const prepared=await prepare();if(cancelled)return;
  await retryPageRead(async()=>{wallet=await create(prepared,controller.signal);return wallet;},controller.signal,retry);
  if(cancelled){if(wallet)await dispose();return;}
  return wallet;
 })();
 const close=pageClose(async()=>{await ready.catch(()=>{});if(wallet)await dispose();return wallet;});
 return {ready,active:()=>!cancelled,close(){
  cancelled=true;controller.abort();
  return close();
 }};
}

export type PageLightning<C,S,L>={companion:C;swaps:S;lnurl:L};
export async function startPageLightning<C extends {dispose():Promise<void>},S extends AsyncDisposable,L extends {dispose():Promise<void>}>(o:{pairing:Promise<C>;swaps:(companion:C,signal:AbortSignal)=>Promise<S>;lnurl:(companion:C,swaps:Promise<S>,signal:AbortSignal)=>Promise<L>;onLnurl?:(lnurl:L)=>void;signal:AbortSignal;active:()=>boolean;handOver:(parts:PageLightning<C,S,L>)=>void;report:(error:unknown)=>void}){
 let companion:C|undefined,swaps:S|undefined,lnurl:L|undefined,pendingSwaps:Promise<S>|undefined,pendingLnurl:Promise<L>|undefined;
 const waitFor=<T,>(work:Promise<T>)=>new Promise<T>((resolve,reject)=>{
  if(o.signal.aborted){reject(new Error('Lightning start was cancelled'));return;}
  const stopped=()=>reject(new Error('Lightning start was cancelled'));
  o.signal.addEventListener('abort',stopped,{once:true});
  work.then(value=>{o.signal.removeEventListener('abort',stopped);resolve(value);},error=>{o.signal.removeEventListener('abort',stopped);reject(error);});
 });
 try{
  companion=await waitFor(o.pairing);
  if(o.active()){
   pendingSwaps=o.swaps(companion,o.signal);pendingSwaps.catch(()=>{});
   pendingLnurl=o.lnurl(companion,pendingSwaps,o.signal);
   lnurl=await waitFor(pendingLnurl);
    if(o.active())o.onLnurl?.(lnurl);
   if(o.active()){
     swaps=await waitFor(pendingSwaps);
     if(o.active()){const parts={companion,swaps,lnurl};o.handOver(parts);return parts;}
   }
  }
 }catch(error){
  if(!o.signal.aborted&&o.active())o.report(new Error(errorText(error)||'The action failed.'));
  if(o.signal.aborted&&!companion)void o.pairing.then(value=>value.dispose(),()=>{}).catch(()=>{});
  if(o.signal.aborted&&!lnurl)void pendingLnurl?.then(value=>value.dispose(),()=>{}).catch(()=>{});
 }
 // No hand-over, so this start still owns them; swaps and the address service both run on the companion, so it goes last.
 try{await lnurl?.dispose();}catch{}
 let shutdownTimer:ReturnType<typeof setTimeout>|undefined;
 try{
  const pending=pendingSwaps?.then(async service=>{if(swaps!==service)await service[Symbol.asyncDispose]();},()=>{}).catch(()=>{});
  if(pending)await Promise.race([pending,new Promise(resolve=>{shutdownTimer=setTimeout(resolve,1500);})]);
 }finally{if(shutdownTimer)clearTimeout(shutdownTimer);}
 try{await swaps?.[Symbol.asyncDispose]();}catch{}
 try{await companion?.dispose();}catch{}
 return;
}

/** `network` is true on a reader's first round and on a forced request; otherwise a reader may answer from the store a sync has just filled. */
export function pageRefresh<T extends Record<string,unknown>>(readers:{[K in keyof T]:(network:boolean)=>Promise<T[K]>},publish:(values:Partial<T>,errors:Partial<Record<keyof T,string>>)=>void,options:{retry?:boolean;delayMs?:number;stored?:readonly (keyof T)[]}={}){
 let closed=false;const controller=new AbortController(),gate=pageBusyGate(),stored=new Set(options.stored??[]);
 const values:Partial<T>={},errors:Partial<Record<keyof T,string>>={};
 const reads=(Object.keys(readers) as (keyof T)[]).map(key=>{
  let queued=false,running:Promise<void>|undefined,live=true;
  const report=(error:unknown)=>{if(closed)return;errors[key]=readErrorText(error);publish({...values},{...errors});};
  const busy=(ms:number)=>{if(closed)return;errors[key]=pageBusyText(ms);publish({...values},{...errors});};
  const request=(network=false)=>{
   if(closed)return;queued=true;live||=network;
   running??=Promise.resolve().then(async()=>{
    while(queued&&!closed){
     queued=false;const round=live;live=false;
     try{
      const value=options.retry?await retryPageRead(()=>readers[key](round),controller.signal,{delayMs:options.delayMs,attempts:PAGE_READ_ATTEMPTS,gate,fromStore:!round&&stored.has(key),onError:report,onBusy:busy}):await readers[key](round);
      if(closed)return;values[key]=value;delete errors[key];publish({...values},{...errors});
     }catch(error){if(!options.retry)report(error);}
    }
   }).finally(()=>{running=undefined;if(queued&&!closed)request();});
  };
  return {request,drain:()=>running};
 });
 return {
  get waitingMs(){return gate.waitingMs;},
  request(network=false){for(const read of reads)read.request(network);return Promise.all(reads.map(read=>read.drain())).then(()=>undefined);},
  async close(){closed=true;controller.abort();await Promise.all(reads.map(read=>read.drain()));},
 };
}

export async function disposeAfterPageReads(wallet:object,refreshes:WeakMap<object,{close:()=>Promise<void>}>,dispose:()=>Promise<void>){
 const owned=refreshes.get(wallet);await owned?.close();
 await dispose();
}

export async function importLegacySent(wallet:Pick<ShieldedWallet,'account'|'recordSent'|'save'|'repositoryError'>,storage:Pick<Storage,'getItem'|'removeItem'>,current:()=>boolean){
 const raw=storage.getItem(SENT);if(!raw)return;
 const stored=JSON.parse(raw) as Record<string,SentRecord|string>;
 const entries=Object.entries(stored).map(([nullifier,value]):[bigint,SentRecord]=>{
  const record=typeof value==='string'?{to:value}:value;
  if(!record||typeof record.to!=='string')throw new Error('The saved payment log could not be read.');
  return [BigInt(nullifier),record];
 });
 wallet.recordSent(entries);
 await epochIdle(wallet.account,()=>wallet.save());
 if(!wallet.repositoryError&&current()&&storage.getItem(SENT)===raw)storage.removeItem(SENT);
}

export const WALLET_EXISTS='A wallet already exists in this browser. Reload to open it.';
export const POOL_WAIT_MS=5000;
/** The pool restarts on every deploy, so a page opened meanwhile asks again until it is ready instead of waiting for a reload. */
export async function readUntilReady<T extends {phase?:string}>(read:()=>Promise<T|undefined>,signal:AbortSignal,o:{onAnswer:(status:T)=>void;stopped?:()=>boolean}):Promise<T|undefined>{
 for(;;){
  const status=await read();
  if(!status||signal.aborted||o.stopped?.())return;
  o.onAnswer(status);
  if(status.phase==='ready')return status;
  if(signal.aborted||o.stopped?.())return;
  await new Promise<void>(resolve=>{const timer=setTimeout(done,POOL_WAIT_MS);function done(){clearTimeout(timer);signal.removeEventListener('abort',done);resolve();}signal.addEventListener('abort',done);});
  if(signal.aborted||o.stopped?.())return;
 }
}
export const poolWaitLine=(phase?:string)=>phase===undefined||phase==='ready'?undefined:phase==='blocked'?'The pool is stopped, so your wallet can’t open yet. It checks every 5 seconds and opens when the pool is back.':'The pool is starting. Your wallet opens when it is ready.';
// retryPageRead's ladder: 5 s doubling to a 60 s cap, plus up to 25% jitter.
export const OPEN_RETRY_LINE='Can’t reach the wallet’s servers. The wallet keeps trying, at most about a minute apart.';
/** A stored wallet that cannot open yet: a startup error, or a pool that answers but is not ready while readUntilReady waits for it. */
export const earlyPhraseOffered=(o:{secret:string;restoring:boolean;error:string;phase?:string})=>!!o.secret&&!o.restoring&&(!!o.error||(o.phase!==undefined&&o.phase!=='ready'));
export const passkeyUserName=(at:number)=>`Shielded wallet · ${new Date(at).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'})}`;
/** A browser that reports no PRF returns no PRF result at create, which the SDK calls 'unknown', not 'unsupported': no fallback, only an orphan passkey. */
export const offersPasskeys=(prf:'yes'|'no'|'unknown'|undefined)=>prf!==undefined&&prf!=='no';
/** `deviceOnly` is what the authenticator said of the passkey: '1' device-only, '0' may sync, absent unknown. */
export function createPageWallet(storage:PageStorage,seed?:PasskeySeed,deviceOnly?:boolean){
 if(storage.getItem(SECRET)||lockedRecordOf(storage))throw new Error(WALLET_EXISTS);
 const secret=bytesToHex(seed?.master??crypto.getRandomValues(new Uint8Array(32)));
 storage.setItem(BORN,'new');storage.setItem(CREATED,String(Date.now()));savePasskey(storage,seed&&passkeyRecord(seed));if(deviceOnly===undefined)storage.removeItem(DEVICE_ONLY);else storage.setItem(DEVICE_ONLY,deviceOnly?'1':'0');storage.setItem(SECRET,secret);
 return secret;
}
export async function createPasskeyPageWallet(storage:PageStorage,o:{rpId:string;wordCount:PasskeyWordCount;client?:WebAuthnClient;eligible?:()=>boolean|undefined}){
 // Checked before the prompt as well, so a wallet another tab made never costs an orphan passkey.
 if(storage.getItem(SECRET)||lockedRecordOf(storage))throw new Error(WALLET_EXISTS);
 const at=Date.now();
 return passkeyWallet(storage,await createPasskeySeed({rpId:o.rpId,userName:passkeyUserName(at),createdAt:at,wordCount:o.wordCount,client:o.client}),o.eligible);
}
function passkeyWallet(storage:PageStorage,seed:PasskeySeed,eligible?:()=>boolean|undefined){
 try{
  if(storage.getItem(SECRET)||lockedRecordOf(storage))throw new Error(`${WALLET_EXISTS} You can delete the passkey it made in your passkey settings.`);
  const known=eligible?.();
  return {secret:createPageWallet(storage,seed,known===undefined?undefined:!known),words:seed.words};
 }finally{seed.master.fill(0);}
}
/** The credential a create left behind when only its confirming prompt was cancelled; that passkey works, so the wallet can finish with it. */
export function passkeyConfirmable(error:unknown):Uint8Array|undefined {
 const e=error as {name?:unknown;cause?:{name?:unknown};credentialId?:unknown}|undefined;
 return e?.name==='PasskeyUnconfirmed'&&e.cause?.name==='PasskeyCancelled'&&e.credentialId instanceof Uint8Array?e.credentialId:undefined;
}
/** Finishes that create with one prompt bound to its credential, so it cannot compare this output with the create-time one: PasskeyUnconfirmed does not carry it.
 * The wallet is keyed to this prompt's output; if a later prompt answers differently, the recovery phrase the wallet shows is the way back. */
export async function confirmPasskeyPageWallet(storage:PageStorage,o:{rpId:string;credentialId:Uint8Array;wordCount:PasskeyWordCount;client?:WebAuthnClient;eligible?:()=>boolean|undefined}){
 if(storage.getItem(SECRET)||lockedRecordOf(storage))throw new Error(WALLET_EXISTS);
 return passkeyWallet(storage,await restorePasskeySeed({rpId:o.rpId,credentialId:o.credentialId,wordCount:o.wordCount,client:o.client}),o.eligible);
}
export async function restorePasskeyPageWallet(o:Parameters<typeof restorePageWallet>[1]&{rpId:string;client?:WebAuthnClient}){
 const seed=await restorePasskeySeed({rpId:o.rpId,client:o.client});
 try{
  if(o.storage.getItem(SECRET)||lockedRecordOf(o.storage))throw new Error(WALLET_EXISTS);
  await restorePageWallet(bytesToHex(seed.master),{...o,passkey:passkeyRecord(seed),refuseExisting:true});
 }finally{seed.master.fill(0);}
}
/** WebAuthn authenticator data: flags at byte 32, BE (may sync) is bit 3. Undefined when the data is too short to say. */
export const backupEligible=(data:Uint8Array)=>data.length<37?undefined:(data[32]!&0x08)!==0;
/** The browser's own credentials, reporting each created passkey's BE flag; what passes through is untouched. */
export function flaggingClient(seen:(eligible:boolean|undefined)=>void):WebAuthnClient {
 return {
  create:async options=>{const made=await navigator.credentials.create(options),data=(made as {response?:{getAuthenticatorData?:()=>ArrayBuffer}}|null)?.response?.getAuthenticatorData?.();seen(data?backupEligible(new Uint8Array(data)):undefined);return made;},
  get:options=>navigator.credentials.get(options),
 };
}
/** A passkey restore keeps the passkey record and, having no birthday, no creation date; a create writes both. */
export const passkeyRestored=(storage:Pick<Storage,'getItem'>)=>!!passkeyRecordOf(storage)&&!storage.getItem(CREATED);
/** Twelve words cannot be read back from their stretched secret, so they come from the wallet's own passkey again, checked against that secret. */
export async function passkeyWords(storage:Pick<Storage,'getItem'>,o:{rpId:string;client?:WebAuthnClient}){
 const record=passkeyRecordOf(storage),secret=storage.getItem(SECRET);
 if(!record||!secret)throw new Error('This wallet was not made with a passkey.');
 const seed=await restorePasskeySeed({rpId:o.rpId,credentialId:base64urlnopad.decode(record.credentialId),wordCount:record.words,client:o.client});
 try{
  if(bytesToHex(seed.master)!==secret)throw new Error('That passkey does not open this wallet.');
  return seed.words;
 }finally{seed.master.fill(0);}
}
export const PASSKEY_STEPS:Record<PasskeyOutcome,string>={
 cancelled:'The passkey request ended before it finished, so nothing was saved. Try again, or use a recovery phrase.',
 unavailable:'This device’s passkeys cannot create a wallet key. Create or restore a wallet with a recovery phrase instead.',
 unconfirmed:'The passkey was made but could not be used, so no wallet was created. Create a wallet with a recovery phrase instead.',
 uncounted:'That passkey did not say how many recovery words its wallet has, so no wallet was restored. Restore with your recovery phrase, or with the device that created the passkey.',
 fallback:'This passkey can’t make wallet keys on this device, so no wallet was created. Create a wallet with a recovery phrase instead.',
};
const RESTORE_UNAVAILABLE='This passkey can’t make wallet keys on this device. Restore the wallet with its recovery phrase instead.';
/** Only a cancel offers the passkey again: a retry of the others would make another passkey that fails the same way. */
export function passkeyNextStep(error:unknown,mode:'create'|'restore'='create'){
 const failure=passkeyFailure(error),name=(error as {userName?:unknown})?.userName;
 return failure&&{retry:failure.outcome==='cancelled',message:(mode==='restore'&&failure.outcome==='unavailable'?RESTORE_UNAVAILABLE:PASSKEY_STEPS[failure.outcome])+(failure.credentialId?` You can delete the passkey ${typeof name==='string'?`“${name}”`:'it made'} in your passkey settings.`:'')};
}
/** A failed restore never makes passkeys unavailable: the user can still create one. */
export function passkeyFailureView(error:unknown,mode:'create'|'restore'){
 const step=passkeyNextStep(error,mode);
 return {message:step?.message,disablePasskeys:mode==='create'&&!!step&&!step.retry};
}

export async function restorePageWallet(phrase:string,o:{cache:ReturnType<typeof pageCache>;storage:PageStorage;stop:()=>Promise<void>;reload:()=>void;born?:{token:string;batches:number;at:number};passkey?:PasskeyRecord;refuseExisting?:boolean;typed?:boolean}){
 const parsed=bytesToHex(parseMasterSecret(phrase));
 const guard=()=>{if(o.refuseExisting&&(o.storage.getItem(SECRET)||lockedRecordOf(o.storage)))throw new Error(WALLET_EXISTS);};
 o.cache.close();await o.stop();await o.cache.drain();guard();
 // Someone who just typed the phrase holds it; any other restore must not inherit an earlier wallet's flag.
 const reload=()=>{if(o.typed)o.storage.setItem(BACKED_UP,'1');else o.storage.removeItem(BACKED_UP);o.storage.removeItem(EMPTY_RESTORE_DISMISSED);o.storage.removeItem(DEVICE_ONLY);o.reload();};
 const nativeRestore=restoreNativeStorage(o.storage,parsed,o.born,o.passkey);
 if(nativeRestore){await nativeRestore;await o.cache.repository.clear();reload();return;}
 await o.cache.repository.clear();guard();
 savePasskey(o.storage,o.passkey);o.storage.setItem(SECRET,parsed);o.storage.removeItem(LOCKED);
 for(let i=o.storage.length-1;i>=0;i--){const key=o.storage.key(i);if(key?.startsWith(BORN)||key?.startsWith(ASSET_METADATA_KEY))o.storage.removeItem(key);}
 if(o.born){o.storage.setItem(`${BORN}:${o.born.token}`,String(o.born.batches));o.storage.setItem(CREATED,String(o.born.at));}else o.storage.removeItem(CREATED);
 o.storage.removeItem(SENT);reload();
}

/** `unknown` is the run's verdict on a failure; without one (a handle the wallet started) nothing proves the payment did not go in. */
export type SheetState=StepState&{unknown?:boolean;retries?:boolean};
export function pageSheet(render:(state:SheetState|undefined)=>void){
 type Owner={current:()=>boolean;update:(change:(current:StepState)=>StepState)=>void;fail:(error:unknown,unknown?:boolean,retries?:boolean)=>void;dismiss:()=>void;attach:(off:()=>void)=>void};
 let generation=0,session=0,active:Owner|undefined,state:SheetState|undefined,owned=false,deferred:{handle:PaymentHandle;title:string;done:boolean}[]=[];
 const watched=new WeakMap<PaymentHandle,Owner>(),announced=new WeakMap<PaymentHandle,string>();
 // Only the newest that has not succeeded: a running or failed one is watched (so announce's empty rejection handler is deliberate: a failure stays not-done).
 function flush(){const last=deferred.findLast(entry=>!entry.done);deferred=[];if(last)api.watch(last.handle,last.title,true);}
 function begin(title:string):Owner{
  let off=()=>{},dismissed=false,verdict:boolean|undefined,retries=false;active?.attach(()=>{});const mine=++generation;
  // Kept apart from the state: a handle's watcher replaces the state wholesale and knows nothing of the run's proof.
  const publish=(next:StepState,terminal:boolean)=>{if(dismissed&&!terminal)return;state=verdict===undefined?next:{...next,unknown:verdict,...(retries?{retries}:{})};render(state);};
  const update=(change:(current:StepState)=>StepState)=>{
   if(mine!==generation)return;
   const next=change(state??{title,steps:['Start','Done'],current:0});
   publish(next,!!next.done||!!next.error);
  };
  state=undefined;
  const owner:Owner={current:()=>mine===generation,update,fail:(error:unknown,unknown?:boolean,retry=false)=>{verdict=unknown;retries=retry;update(s=>({...s,error:errorText(error)}));},
   dismiss(){if(mine!==generation)return;dismissed=true;state=undefined;render(undefined);if(!owned)flush();},
   attach(next){off();off=next;}};
  active=owner;
  return owner;
 }
 const api={
  begin,
  session(){const mine=session;return ()=>mine===session;},
  /** While a user action owns the sheet, a wallet-announced handle waits: run() watches it if it is its own, release() otherwise. */
  announce(next:PaymentHandle,title:string,userOwned:boolean){
   if(!userOwned){api.watch(next,title,true);return;}
   owned=true;announced.set(next,title);
   const entry={handle:next,title,done:false};deferred.push(entry);
   void Promise.resolve().then(()=>next.settled()).then(()=>{entry.done=true;},()=>{});
  },
  /** The user action that owned the sheet has ended: a deferred handle shows once nothing else is on the sheet. */
  release(){owned=false;if(state===undefined)flush();},
  /** `wallet`: the wallet started it, so no run() owns its failure. */
  watch(next:PaymentHandle,title:string,wallet=false){
   const previous=watched.get(next);if(previous)return previous;
   deferred=deferred.filter(entry=>entry.handle!==next);
   title=announced.get(next)??title;
   const selected=begin(title);watched.set(next,selected);
   selected.attach(watchHandle(next,title,s=>selected.update(()=>s)));
   // StepState keeps only the message, and a handle the wallet started (auto-shield) has no run() to word its failure.
   // Of those, only a proven not-sent auto-shield releases its coins and is retried (RETRY_MS); an unresolved one stays out until reopen.
   // Both shields the wallet starts by itself carry the deposit steps, and both are begun again by their own pass; a Lightning payout's names its record, not its rail.
   if(isShieldedHandle(next))void next.settled().catch(error=>{if(pausedErrorText(error))selected.fail(error);else if(wallet&&!outcomeUnknown(error,true))selected.fail(error,false,next.steps===shieldedSteps.shield);});
   // A swap that ended without paying reports a failed step with the SDK's own words, and past its funding no run() is left to word it: the bar says what the panel says.
   else void next.settled().catch(error=>{if(swapRefundText(error))selected.fail(error,false);});
   return selected;
  },
  clear(){active?.dismiss();},
  stop(){generation++;session++;active?.attach(()=>{});active=undefined;state=undefined;deferred=[];},
 };
 return api;
}

export async function paymentStage(handle:PaymentHandle){
 const settled=handle.settled().then(()=>'settled' as const);
 let timer:ReturnType<typeof setTimeout>|undefined;
 let unsubscribe:(()=>void)|undefined;
 const funded=new Promise<'funded'>((resolve,reject)=>{
  timer=setTimeout(()=>reject(new Error('settle timeout')),30*60_000);
  unsubscribe=handle.subscribe(({status,result})=>{
   if(status==='sent'&&result?.railId==='onchain-swap'&&result.swapId&&/^[0-9a-f]{64}$/.test(result.txid??''))resolve('funded');
  });
 });
 try{return await Promise.race([settled,funded]);}finally{clearTimeout(timer);unsubscribe?.();}
}

export const readsArkCoins=(rail:string)=>!['shielded','shielded-withdraw','lnurl-shielded','lnurl-arkade','lightning','lnurl-lightning','onchain-swap'].includes(rail);
export async function runPageAction(sheet:ReturnType<typeof pageSheet>,title:string,start:()=>Promise<PaymentHandle|undefined>,options:{live?:()=>boolean;settled?:()=>void;funded?:()=>void;failed?:(error:unknown)=>void;finished?:()=>void}={}){
 const current=sheet.session(),live=()=>current()&&(options.live?.()??true);
 let handle:PaymentHandle|undefined,owner:ReturnType<typeof sheet.begin>|undefined;
 try{
  handle=await start();
  if(!handle||!live())return false;
  owner=sheet.watch(handle,title);
  if(await paymentStage(handle)==='funded'){options.funded?.();return false;}
  options.settled?.();
  return true;
 }catch(error){
  if(live()){
   (owner??sheet.begin(title)).fail(error,outcomeUnknown(error,!!handle));
   options.failed?.(error);
  }
  return false;
 }finally{
  options.finished?.();
  if(live())sheet.release();
 }
}

type QuoteFunds={token?:string;notes:readonly {nullifier:bigint;asset:bigint;amount:bigint}[];inFlight:ReadonlySet<bigint>;unchecked?:boolean};
export function pageQuoteFunds(read:()=>QuoteFunds,invalidate:()=>void){
 const ordered=(rows:unknown[][])=>rows.map(row=>JSON.stringify(row)).sort();
 const fingerprint=(coins:readonly ArkCoin[])=>{
  const funds=read();
  return JSON.stringify([funds.token,!!funds.unchecked,ordered(funds.notes.map(note=>[String(note.nullifier),String(note.asset),String(note.amount)])),[...funds.inFlight].map(String).sort(),
   ordered(coins.map(coin=>[coin.txid,coin.vout,coin.value,coin.expiresAt,ordered((coin.assets??[]).map(asset=>[asset.assetId,String(asset.amount)]))]))]);
 };
 let revision=0,coins:readonly ArkCoin[]=[],key=fingerprint(coins);
 return {get revision(){return revision;},update(nextCoins=coins){
  const next=fingerprint(nextCoins);coins=nextCoins;
  if(next!==key){key=next;revision++;invalidate();}return revision;
 }};
}

type QuoteContext={wallet:object;revision:number;key:string};
// Kept with the review step: a double activation of Review must not land on its Send in the quote's first moment.
export const QUOTE_SETTLE_MS=500;
export const settledAfter=(at:number,now:number)=>now-at>=QUOTE_SETTLE_MS;
export function pageQuotes(render:()=>void,now:()=>number=()=>performance.now()){
 let generation=0,selected:{context:QuoteContext;quote?:RouteQuote;error?:string;needs?:number;pending?:boolean;at?:number;expired?:RouteQuote}|undefined;
 const matches=(a:QuoteContext,b:QuoteContext)=>a.wallet===b.wallet&&a.revision===b.revision&&a.key===b.key;
 let expiry:ReturnType<typeof setTimeout>|undefined;const clear=()=>{generation++;selected=undefined;clearTimeout(expiry);};
 return {
  clear,
  // Dismissing the sheet stops pending lookups. A reviewed quote may already be awaiting a final balance check.
  invalidate(context:QuoteContext,reviewOpen=true){
   if(selected&&(!matches(selected.context,context)||(!reviewOpen&&selected.pending)))clear();
  },
  read(context:QuoteContext):{quote?:RouteQuote;error?:string;needs?:number;pending?:boolean;expired?:RouteQuote}{return selected&&matches(selected.context,context)?selected:{};},
  confirmable(context:QuoteContext){return !!selected?.quote&&matches(selected.context,context)&&now()-selected.at!>=QUOTE_SETTLE_MS;},
  load(context:QuoteContext,route:(assertCurrent:()=>void)=>Promise<RouteQuote>){
   const mine=++generation;clearTimeout(expiry);selected={context,pending:true};render();
   // Don't request a quote for a discarded payment, even if startup or rail selection finishes later.
   const assertCurrent=()=>{if(mine!==generation)throw new Error('Payment review cancelled.');};
   void Promise.resolve().then(()=>{assertCurrent();return route(assertCurrent);}).then(quote=>{if(mine===generation){selected={context,quote,at:now()};render();
    const expires=(quote.meta as {expiresAt?:number}|undefined)?.expiresAt,wait=expires===undefined?NaN:expires*1000-Date.now();
    if(wait<2**31-1)expiry=setTimeout(()=>{if(mine===generation){selected={context,error:'The fee and total have expired. Review again for current ones.',expired:quote};render();}},Math.max(0,wait));}},error=>{if(mine===generation){selected={context,error:errorText(error),...(error instanceof NoteShortfall?{needs:error.total}:{})};render();}});
   return()=>{if(mine===generation)clear();};
  },
  async send(context:QuoteContext,quote:RouteQuote){
   if(!selected||!matches(selected.context,context)||selected.quote!==quote)throw new Error('Something changed after you reviewed this payment. Review it again.');
   const expires=(quote.meta as {expiresAt?:number}|undefined)?.expiresAt;
   if(expires!==undefined&&(!Number.isFinite(expires)||expires*1000<=Date.now()))throw new Error('This quote expired. Review the payment again.');
   clear();return quote.send();
  },
 };
}
/** `typed` is what stands in the form: the request can already name one leg of that link, which no longer carries its amount. */
export async function pagePaymentRoute(router:PaymentRouter,request:PaymentRequest,assertCurrent?:()=>void,typed=request.raw){
 const asksAnother=linkAmountRefusal(typed,request.amount,request.assets?.length);
 if(asksAnother)throw asksAnother;
 if(!bitcoinTarget(request.raw))return router.route(request);
 const [best]=await router.options(request,{disabled:['onchain']});
 assertCurrent?.();
 if(!best)throw new Error('Bitcoin swaps are unavailable. Reconnect and review again.');
 return best.quote();
}
export async function pageQuoteRoute<T>(route:()=>Promise<T>,pending:()=>Promise<unknown>|undefined,assertCurrent?:()=>void){
 // Any error, not only "no rail": a Bitcoin address fails differently before Lightning attaches, and route() only reads.
 try{return await route();}
 catch(error){
  assertCurrent?.();
  const start=pending();if(!start)throw error;
  await start.catch(()=>{});
  assertCurrent?.();return route();
 }
}

/** "Try again" after a failed pull redoes that pull's private sync; the error it returns is what the notice keeps. */
export async function retryReads(o:{sync?:()=>Promise<unknown>;refresh:()=>Promise<void>}){
 let error='';
 if(o.sync)try{await o.sync();}catch(cause){error=readErrorText(cause);}
 await o.refresh().catch(()=>{});
 return error;
}

// `started` plays the handle's part in run(): before it, nothing of the renewal exists yet.
export async function renewPageCoins(renew:(started:()=>void)=>Promise<string|undefined>,sheet:ReturnType<typeof pageSheet>){
 const title='Renewing your coins',current=sheet.session();let started=false,owner:ReturnType<typeof sheet.begin>|undefined;
 const claim=()=>{
  const claimed=sheet.begin(title);
  claimed.update(()=>({title,steps:['Join the next batch swap','Renewed'],current:0}));
  return claimed;
 };
 try{
  const txid=await renew(()=>{started=true;if(current())owner=claim();});
  if(!txid){owner?.dismiss();return undefined;}
  if(current())(owner??claim()).update(s=>({...s,current:1,done:true}));
  return txid;
 }catch(error){if(current())(owner??claim()).fail(error,outcomeUnknown(error,started));throw error;}
}
