import {EmulatorPacket,Extension,Transaction,type Identity} from '@arkade-os/sdk';
import {base64,hex} from '@scure/base';
import {RawWitness} from '@scure/btc-signer';
import type {OwnedNote} from '../../packages/protocol/src/rollup/account.ts';
import {CARRIER_FREE_SATS,carrierFeeOf,depositFeeOf,parseDepositFee,type DepositFee,type DepositFeeSchedule} from '../../packages/protocol/src/rollup/deposit-fee.ts';
import {PRIVATE_VERDICT_EVERY,RATE_LIMIT_FALLBACK_MS,RATE_LIMIT_MIN_MS,isPrivateFetch,isSealedFetch,markPrivatePoolApi,markPrivatePoolPage,privateInterval,privatePoolPage,retryAfterMs} from './network-privacy.ts';
import {reportSyncProgress,type SyncProgressObserver,type SyncRequest} from './sync-progress.ts';

export interface RollupPoolStatus {phase:'starting'|'keys'|'funding'|'genesis'|'ready'|'blocked';message:string;privateLightning?:boolean;network?:any;proving?:Record<'spend'|'join'|'batch'|'batchJoin',{wasm:string;zkey:string}>&{batchRecover?:{wasm:string;zkey:string}};pool?:{token:string;notice?:string;address:string;script:string;batches:number;root:string;head:{txid:string;vout:number;value:number};pending:number;padding:number;reserves?:Record<string,string>;maxReserves?:number;
 epoch?:number;epochLen?:number;batchesInEpoch?:number;prevNoteRoot?:string;erCount?:number;rsCount?:number;nullifiers?:number;heapBytes?:number;depositFee?:DepositFee;instance?:string}}
export interface SpendStatus {status:'pending'|'signing'|'included'|'dropped';batch?:number;txid?:string;reason?:string;arkTx?:string;checkpoint?:string;checkpoints?:string[];vin?:number}
export interface Groth16Proof {pi_a:unknown;pi_b:unknown;pi_c:unknown}
export type PoolApi=<T>(path:string,body?:unknown,beforeRequest?:()=>void,waitSecs?:number)=>Promise<T>;
export const poolApiOf=(origin:string,fetcher:typeof fetch=fetch,page?:number,onSyncProgress?:SyncProgressObserver):PoolApi=>{
 const api:PoolApi=<T,>(path:string,body?:unknown,beforeRequest?:()=>void,waitSecs?:number)=>rollupApi<T>(path,body,fetcher,1000,origin,beforeRequest,onSyncProgress,waitSecs);
 return isPrivateFetch(fetcher)?markPrivatePoolPage(markPrivatePoolApi(api),page??privatePoolPage(fetcher)):api;
};
export const DUST=330;
const statusReads=new WeakMap<RollupPoolStatus,{origin:string;private:boolean;at:number}>();
/** When this device got `status` from the pool, by its own clock. */
export const statusAnsweredAt=(status:RollupPoolStatus)=>statusReads.get(status)?.at;
export function recentPoolStatus(status:RollupPoolStatus,origin:string,networkPrivacy:boolean){
 const read=statusReads.get(status);
 if(!read||read.origin!==origin||read.private!==networkPrivacy)return false;
 const age=Date.now()-read.at;
 return age>=0&&age<60_000;
}
export const HELD_NOTES='Some of your notes are held by an earlier payment or wallet task, so this amount is not available right now. Check Activity before you try again.';
export const UNCHECKED_NOTES='Payments from the pool wait until it has checked this wallet\'s notes.';
export const noteCapped=(max:bigint,balance:bigint,notes:number)=>max>0n&&max<balance&&notes>3;
export const privateLimitLine=(limit:string,capped:boolean)=>capped?`You can send up to ${limit} privately in one payment.`:`Up to ${limit} available privately.`;
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const SESSION_STEP_MS=250;
/** A read asks its caller every quarter-second whether its session is still open, so a wallet that closes is not held
 *  behind a cooldown or a pause. A write does too until a copy of it is out: from then only its own answer says whether it was admitted. */
async function sleepOpen(ms:number,open:()=>void){
 // By the clock too: a window in the background gets its timers late, and every step would add to the wait.
 for(let end=Date.now()+ms,left=ms;left>0;left=Math.min(left-SESSION_STEP_MS,end-Date.now())){open();await sleep(Math.min(left,SESSION_STEP_MS));}
}
const READ_TIMEOUT_MS=60_000,READ_TIMEOUT_BATCHES=50,WRITE_BODY_TIMEOUT_MS=15_000;
/** A write's answer body, read within 15 s of its headers. A body still arriving then is cancelled through its own reader (json() would lock the stream against cancel) and throws, as an unreadable body does. */
async function writeBody(response:Response):Promise<any>{
 const reader=response.body?.getReader();if(!reader)return response.json();
 let expired=false;const timer=setTimeout(()=>{expired=true;void reader.cancel().catch(()=>{});},WRITE_BODY_TIMEOUT_MS);
 try{const decoder=new TextDecoder();let text='';for(let part;!(part=await reader.read()).done;)text+=decoder.decode(part.value,{stream:true});if(expired)throw new Error('The answer from the pool did not finish arriving.');return JSON.parse(text+decoder.decode());}
 finally{clearTimeout(timer);}
}
const rateLimitedUntil=new Map<string,number>();
const admissionLimitedUntil=new Map<string,number>();
class PoolRequestError extends Error {
 readonly edge:boolean;
 constructor(message:string,readonly status?:number,options?:ErrorOptions&{edge?:boolean}){super(message,options);this.edge=options?.edge===true;}
 get transient(){return this.edge||this.status===undefined||this.status===429||this.status>=500;}
}
/** A 400-499 a read got with none of the pool's own JSON `error` (every refusal its router sends carries one), so something between the page and the pool answered and the read may be repeated. */
export const poolEdgePage=(error:unknown)=>error instanceof PoolRequestError&&error.edge;
/** A failed unit wraps the error it failed on, so a code counts anywhere down the cause chain. */
export const rejected=(error:unknown,code:string):boolean=>typeof error==='object'&&error!==null&&((error as {code?:unknown}).code===code||rejected((error as {cause?:unknown}).cause,code));

/** The pool's own 503s, each sent before admission (src/rollup/http.ts), so a copy answered with one is not in. */
export const POOL_NOT_ADMITTING=new Set(['The rollup pool is starting.','The rollup pool is not open yet; read /api/rollup/status.','The pool is busy checking other spends; try again in a moment.']);
/** Retries outages and rate limits; definitive refusals surface at once. */
export async function rollupApi<T>(path:string,body?:unknown,fetcher:typeof fetch=fetch,pauseMs=1000,origin='',beforeRequest?:()=>void,onSyncProgress?:SyncProgressObserver,waitSecs?:number):Promise<T>{
 const key=new URL(origin||globalThis.location?.origin||'http://localhost').origin;
 // Only a direct or native caller asks the pool to hold a read: every answer on the sealed lane takes the same path.
 const query=body===undefined&&waitSecs&&!isSealedFetch(fetcher)?`${path.includes('?')?'&':'?'}wait=${waitSecs}`:'';
 const progressRequest:SyncRequest|undefined=body!==undefined?undefined:path==='/status'?'status':/^\/(?:batches|scan)(?:\?|$)/.test(path)?'history':undefined;
 // A batch page runs to ~0.5 MB per 50 batches, so the bound grows with the page: on a line that carries 100 in rather more than a minute, one minute would abort every attempt half-read.
 // A read the pool holds is bound by that hold instead, so a link that dies silently costs its caller the hold and not a whole minute of a signing round.
 const readMs=query?waitSecs!*1000+HELD_SLACK_MS:READ_TIMEOUT_MS*Math.max(1,Math.ceil((/^\/batches\?/.test(path)?Number(/[?&]limit=(\d+)/.exec(path)?.[1])||0:0)/READ_TIMEOUT_BATCHES));
 const privateMutation=body!==undefined&&isPrivateFetch(fetcher);
 const admission=body!==undefined&&!/^\/spends\/[^/]+\/sign(?:\?|$)/.test(path);
 const request:RequestInit={method:body===undefined?'GET':'POST',cache:'no-store',headers:body===undefined?{}:{'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})};
 // lost: an earlier copy of this write got no readable answer and may have been admitted, so a refusal of a later copy proves nothing.
 let lost=false;
 const waiting=beforeRequest?(ms:number)=>body===undefined||!lost?sleepOpen(ms,beforeRequest):sleep(ms):sleep;
 try{for(let attempt=0;;attempt++){
  for(let remaining;(remaining=Math.max(rateLimitedUntil.get(key)??0,admission?admissionLimitedUntil.get(key)??0:0)-Date.now())>0;){
   if(progressRequest)reportSyncProgress(onSyncProgress,{stage:'waiting',request:progressRequest,attempt:attempt+1,retryInMs:remaining,status:429});
   await waiting(Math.min(remaining,2_147_483_647));
  }
  if(progressRequest)reportSyncProgress(onSyncProgress,{stage:'request',request:progressRequest,attempt:attempt+1});
  beforeRequest?.();
  let response:Response|undefined,json:any;
  // A POST gets no bound, since aborting it could resend a spend the pool is still admitting.
  const read=body===undefined?new AbortController():undefined,timer=read&&setTimeout(()=>read.abort(new Error(`The pool did not answer within ${readMs/1000} s.`)),readMs);
  try{
   response=await fetcher(origin+'/api/rollup'+path+query,read?{...request,signal:read.signal}:request);
   // An unreadable GET is read again; an admitted POST is not resent (the pool refuses a duplicate id), its caller polls it by id.
   if(response.status<500)json=await (read?response.json():writeBody(response)).catch((error:unknown)=>{if(response!.ok&&read)throw error;return {};});
   else if(body!==undefined&&!privateMutation&&response.status===503)json=await writeBody(response).catch(()=>undefined);
  }catch(error){response=undefined;if(privateMutation||attempt>=4||isSealedFetch(fetcher)&&rejected(error,'unavailable'))throw new PoolRequestError(error instanceof Error?error.message:'The pool did not answer (network error).',undefined,{cause:error});}
  finally{clearTimeout(timer);}
  if(response&&response.status<500){
   const metadata=json&&typeof json==='object'?json:{};
   if(response.status===429){
    const delay=retryAfterMs(response.headers.get('Retry-After'));
    const cooldown=admission&&(metadata.code==='admission-rate-limit'||metadata.error==='Too many requests from this address; try again in a minute.')?admissionLimitedUntil:rateLimitedUntil;
    cooldown.set(key,Math.max(cooldown.get(key)??0,Date.now()+(delay===undefined?RATE_LIMIT_FALLBACK_MS:Math.max(RATE_LIMIT_MIN_MS,delay))));
    if(!privateMutation&&attempt<4)continue;
   }
   if(!response.ok)throw Object.assign(new PoolRequestError(metadata.error??`The pool answered ${response.status}.`,response.status,{edge:body===undefined&&response.status>=400&&typeof metadata.error!=='string'}),typeof metadata.code==='string'?{code:metadata.code}:{},typeof metadata.instance==='string'?{instance:metadata.instance}:{});
   // From the answer, not the request: on a slow line a status would otherwise be old the moment it arrives.
   if(progressRequest==='status'&&json?.phase==='ready')statusReads.set(json,{origin,private:isPrivateFetch(fetcher),at:Date.now()});
   return json as T;
  }
  // A sealed 502 (an oversize page or a dead pool) and a sealed unavailable (its three relay attempts spent, caught above) would only repeat, so each gets one try.
  // Only the browser's sealed fetch: a private native fetch is not the gateway, and keeps its retries.
  const notAdmitted=response?.status===503&&POOL_NOT_ADMITTING.has(json?.error);
  if(privateMutation||attempt>=4||response?.status===502&&isSealedFetch(fetcher))throw notAdmitted?new PoolRequestError(json.error,503):new PoolRequestError(`The pool did not answer (${response?.status??'network error'}).`,response?.status);
  if(progressRequest)reportSyncProgress(onSyncProgress,{stage:'waiting',request:progressRequest,attempt:attempt+2,retryInMs:pauseMs,...(response?{status:response.status}:{})});
  if(body!==undefined&&!notAdmitted)lost=true;
  await waiting(pauseMs);
 }}catch(error){if(lost&&error instanceof PoolRequestError)Object.assign(error,{lost:true});throw error;}
}

/** First batch a wallet opens: a fresh ('new') wallet skips older ones; kept per pool, as a new genesis restarts the count. */
export function bornAtFor(storage:Pick<Storage,'getItem'|'setItem'|'removeItem'>,key:string,pool:{token:string;batches:number}):number {
 const mine=`${key}:${pool.token}`;
 if(storage.getItem(key)==='new'){storage.setItem(mine,String(pool.batches));storage.removeItem(key);}
 return Number(storage.getItem(mine)??0)||0;
}

/** A spend takes one note, so it needs a single note that covers the amount. */
export const pickNote=<N extends OwnedNote>(notes:N[],amount:bigint,inFlight:ReadonlySet<bigint>):N|undefined=>
 notes.filter(n=>!inFlight.has(n.nullifier)&&n.amount>=amount).sort((a,b)=>a.amount<b.amount?-1:a.amount>b.amount?1:0)[0];

/** Each slot's statement, from the pool head's witness: 8 batch-proof items, then 15 per slot (8 proof items, 7 publics). */
export function batchStatements(ark:Transaction):bigint[]{
 let items:Uint8Array[]|undefined,cause:unknown;
 try{
  const packet=Extension.fromTx(ark).getPacketByType(EmulatorPacket.PACKET_TYPE);
  const witness=packet&&EmulatorPacket.fromBytes(packet.serialize()).entries.find(e=>e.vin===0)?.witness;
  if(witness)items=RawWitness.decode(witness);
 }catch(error){cause=error;}
 const slots=items?(items.length-8)/15:0;
 if(!items||!Number.isInteger(slots)||slots<1)throw new Error('The batch\'s pool-head witness cannot be read; not signing.',{cause});
 // rollupWitness writes slots last to first; a membership check does not depend on the order.
 const pubs=Array.from({length:slots},(_,i)=>items![8+i*15+8]!);
 return pubs.filter(n=>!(n.length&&n[n.length-1]!&0x80)).map(n=>n.reduceRight((acc,byte)=>(acc<<8n)|BigInt(byte),0n));
}

/** Batch inputs spend checkpoint outputs, so the pool head is checkpoint 0's input and our coin is our checkpoint's. */
// The covenant binds deposit coins to legs only in total, so a batch without our slot could fund another deposit; our signature covers the witness.
export function checkSigningRequest(request:SpendStatus,coin:{txid:string;vout:number},poolScript:string,statement:bigint){
 const ark=Transaction.fromPSBT(base64.decode(request.arkTx!)),head=Transaction.fromPSBT(base64.decode(request.checkpoints![0]!)),mine=Transaction.fromPSBT(base64.decode(request.checkpoint!));
 const headInput=head.getInput(0),spent=mine.getInput(0),vin=request.vin!;
 if(!headInput.witnessUtxo||hex.encode(headInput.witnessUtxo.script)!==poolScript||hex.encode(ark.getInput(0).txid!)!==head.id)throw new Error('The batch does not spend the pool head first; not signing.');
 if(hex.encode(spent.txid!)!==coin.txid||spent.index!==coin.vout||request.checkpoints![vin]!==request.checkpoint||vin>=ark.inputsLength||hex.encode(ark.getInput(vin).txid!)!==mine.id)throw new Error('The batch does not spend this deposit coin at its input; not signing.');
 if(!batchStatements(ark).includes(statement))throw new Error('The batch does not carry this deposit; not signing.');
}

/** The pool checks only the arkTx's id and reads only our input's signature, so the arkTx goes back without every input's source transaction; the checkpoint replaces the operator's whole. */
export async function signDeposit(identity:Identity,request:SpendStatus){
 const vin=request.vin!,signed=await identity.sign(Transaction.fromPSBT(base64.decode(request.arkTx!)),[vin]),checkpoint=await identity.sign(Transaction.fromPSBT(base64.decode(request.checkpoint!)),[0]);
 const ark=new Transaction({version:signed.version,lockTime:signed.lockTime});
 for(let i=0;i<signed.inputsLength;i++){const {txid,index,sequence}=signed.getInput(i);ark.addInput({txid:txid!,index:index!,sequence});}
 for(let i=0;i<signed.outputsLength;i++){const {script,amount}=signed.getOutput(i);ark.addOutput({script:script!,amount:amount!});}
 // Outputs before the signature: scure-btc-signer refuses addOutput once an input is signed.
 const {witnessUtxo,tapLeafScript,tapScriptSig}=signed.getInput(vin);ark.updateInput(vin,{witnessUtxo,tapLeafScript,tapScriptSig},true);
 return {arkTx:base64.encode(ark.toPSBT()),checkpoint:base64.encode(checkpoint.toPSBT())};
}

/** The seconds a read of a pending spend may be held, and the slack that tells a held answer from an older server's prompt one. */
export const SPEND_WAIT_SECS=20,WAIT_EARLY_MS=1000;
const HELD_SLACK_MS=5_000;
/** Polls a spend until it is settled or the deadline passes; a rebuilt batch asks the depositor to sign again. `waitSecs` asks the pool to hold each read until the status changes, and asks again at once after a full one, so a hidden tab's minute-apart timers never hold the verdict. */
export async function waitForSpend(id:string,onSigning:(request:SpendStatus)=>Promise<void|boolean>,api:PoolApi=poolApiOf(''),pollMs=1000,deadlineMs=Infinity,landed?:()=>Promise<SpendStatus|undefined>,paced=!!landed,waitSecs=0):Promise<SpendStatus>{
 let signed='',interval=pollMs;const wait=landed?0:waitSecs;
 for(let round=0,end=Date.now()+deadlineMs;;round++){
  if(Date.now()>end)throw Object.assign(new Error('The pool has not confirmed this yet. It may still go through: check Activity before you try again.'),{code:'outcome-unknown'});
  // A watched spend asks nothing just after the POST it would link to; a drop never shows in the batches, so its id is still read.
  if(landed&&round>0){const found=await landed();if(found)return found;}
  let held=false;
  if(!landed||round>0&&round%PRIVATE_VERDICT_EVERY===0){
   let status:SpendStatus|undefined;
   const asked=Date.now();
   try{status=await api<SpendStatus>('/spends/'+id,undefined,undefined,wait||undefined);}
   catch(error){if(!(error instanceof PoolRequestError)||!error.transient)throw error;}
   if(status?.status==='included'||status?.status==='dropped')return status;
   // Only a read the pool held in full is repeated at once; an older server, and the pool's own caps, answer a pending read sooner and keep the timer.
   if(wait&&status?.status==='pending'&&Date.now()-asked>=wait*1000-WAIT_EARLY_MS)held=true;
   if(status?.status==='signing'){
    if(status.arkTx!==signed&&await onSigning(status)!==false)signed=status.arkTx!;
    interval=pollMs;
   }
  }
  if(held)continue;
  await sleep(paced?privateInterval(pollMs):interval);
  if(!paced)interval=Math.min(5*pollMs,2*interval);
 }
}

export interface ArkCoin {txid:string;vout:number;value:number;expiresAt?:number;swept?:boolean;assets?:{assetId:string;amount:bigint}[]}
export type ShieldPlan={kind:'btc';coins:ArkCoin[];amount:number}|{kind:'asset';coin:ArkCoin;assetId:string;units:bigint};
export type ShieldPlanSkipReason='near-expiry'|'below-minimum'|'unlisted-asset'|'mixed-assets';
export const depositFeeFor=(status:RollupPoolStatus|undefined)=>parseDepositFee(status?.pool?.depositFee);
/** Exact only for a plan shieldPlan returned: several payouts unreduced read 0, though the coin merging them would pay. */
export const planFeeOf=(plan:ShieldPlan,fee:DepositFeeSchedule|undefined,exempt?:(coin:ArkCoin)=>boolean)=>{
 if(exempt&&(plan.kind==='btc'?plan.coins:[plan.coin]).every(exempt))return 0n;
 return plan.kind==='btc'?depositFeeOf(fee,BigInt(plan.amount)):carrierFeeOf(fee,BigInt(plan.coin.value));
};
export const shieldableWithFee=(plan:ShieldPlan,fee:DepositFeeSchedule|undefined,exempt?:(coin:ArkCoin)=>boolean)=>{
 const owed=planFeeOf(plan,fee,exempt);
 if(plan.kind==='btc')return BigInt(plan.amount)-owed>=BigInt(DUST);
 const carrier=BigInt(plan.coin.value),free=BigInt(CARRIER_FREE_SATS);
 return carrier<=free||carrier-owed>=free;
};
/** What auto-shield moves next: every plain coin as one deposit, else one coin of a listed asset. The pool refuses coins near expiry, and a deposit the fee would eat is left out. While a fee charges, pool payouts (`exempt`) go one at a time: a merged coin is a plain send and would pay. Past `maxCoins` plain coins, the soonest to expire go first, or the largest when only they cover the fee. When no merged group nets past the fee, the largest payout goes alone. */
export function shieldPlan(coins:readonly ArkCoin[],listed:ReadonlySet<string>,now:number,floorMs:number,fee:{schedule?:DepositFeeSchedule;exempt?:(coin:ArkCoin)=>boolean}={},maxCoins=Infinity,skipped?:(reason:ShieldPlanSkipReason)=>void):ShieldPlan|undefined {
 const {schedule,exempt}=fee,usable=coins.filter(c=>c.expiresAt===undefined||c.expiresAt-now>floorMs),plain=usable.filter(c=>!c.assets?.length);
 const expiry=(c:ArkCoin)=>c.expiresAt??Number.MAX_SAFE_INTEGER,largest=(group:ArkCoin[])=>group.reduce((a,b)=>b.value>a.value?b:a),payouts=exempt?plain.filter(exempt):[];
 const groups=[...(plain.length>maxCoins?[[...plain].sort((a,b)=>expiry(a)-expiry(b)),[...plain].sort((a,b)=>b.value-a.value)].map(group=>group.slice(0,maxCoins)):[plain]),...(payouts.length?[[largest(payouts)]]:[])];
 for(let picked of groups){
  if(exempt&&picked.length>1&&(schedule?.fixedSats||schedule?.bps)&&picked.every(exempt))picked=[largest(picked)];
  const btc:ShieldPlan={kind:'btc',coins:picked,amount:picked.reduce((sum,c)=>sum+c.value,0)};
  if(shieldableWithFee(btc,schedule,exempt))return btc;
 }
 const singleAssets=usable.filter(c=>c.assets?.length===1),listedAssets=singleAssets.filter(c=>listed.has(c.assets![0]!.assetId));
 const plan=listedAssets.map((coin):ShieldPlan=>({kind:'asset',coin,assetId:coin.assets![0]!.assetId,units:coin.assets![0]!.amount})).find(plan=>shieldableWithFee(plan,schedule,exempt));
 if(!plan&&skipped){
  if(!usable.length&&coins.length)skipped('near-expiry');
  else if(plain.length||listedAssets.length)skipped('below-minimum');
  else if(singleAssets.length)skipped('unlisted-asset');
  else if(usable.length)skipped('mixed-assets');
 }
 return plan;
}
