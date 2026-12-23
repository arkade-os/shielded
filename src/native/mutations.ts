import {ROLLUP_FIELD} from '../../packages/protocol/src/rollup/constants.ts';

type JournalStorage=Pick<Storage,'getItem'|'setItem'|'removeItem'>;
export interface NativeMutation {url:string;method:string;body?:string}
export interface NativeMutationResponse extends NativeMutation {status:number;requestBody?:string}
interface PendingMutation {origin:string;id:string;body:string;nullifiers:string[];coin?:string;createdAt:number;batchAt?:number}
const KEY='shielded-native-pool-mutations-v1',MAX_BYTES=4*1024*1024,MAX_ENTRIES=256;
export const TRACKED_MS=3_600_000;
/** Native posts have no relay holding a sealed copy, but their client timeouts are not a bound the pool enforces, so they keep the sealed path's grace. */
export const NATIVE_GRACE_MS=900_000;
export const REFUSED_CODES=new Set(['slot-shape','group-invalid','recover-unarchived','window-tag','nullifier-range','stale-anchor','fee-missing']);
export const REFUSED_BODY=new Set(['The request body is not valid JSON.','A spend id is 8 to 32 random bytes in hex.','A spend carries its seven public inputs.','Malformed epoch slot.','An epoch slot names its anchor, not a root.','An epoch slot names exactly one of rCur, for a fast-path spend, and origin, for a recovery.','A recovery names its origin epoch as a whole number.','A window leaf names a whole epoch and its root.','A group has a nonzero id and two or three members; a lone spend has neither.','Expected a decimal field element.','An asset id is 68 lowercase hex characters.','Expected lowercase hex of the right length.','Malformed Groth16 proof.']);
// http.ts refuses these before service.submit; named operator refusals remove their tentative admission before throwing.
// Only a recognised 429 proves the pool never saw the spend: its own admission limit, or Cloudflare's edge limit, which answers before forwarding. Any other 429 may come from a hop that already forwarded, so it stays uncertain for the 404 window or the coin to settle.
const EDGE_LIMIT=/error code: 1015/i;
const preAdmissionRefusal=(status:number,body:string,result:any)=>status===429
 ?(result===undefined&&EDGE_LIMIT.test(body))||(result?.code==='admission-rate-limit'&&result.error==='Too many requests from this address; try again in a minute.')
 :typeof result?.error==='string'&&status===400&&(result.code===undefined?REFUSED_BODY.has(result.error):REFUSED_CODES.has(result.code));
/** The pool names an `error` in every refusal, so anything else came from something on the way and says nothing about a payment. */
const poolRefusal=(body:string)=>{try{return typeof JSON.parse(body)?.error==='string';}catch{return false;}};
const invalid=()=>new Error('The native payment journal is invalid; funds remain reserved.');
const route=(raw:string)=>{const url=new URL(raw);return {origin:url.origin,path:decodeURIComponent(url.pathname).toLowerCase()};};
export const journalledRoute=(url:string,method:string):boolean=>{const m=method.toUpperCase(),{path}=route(url);return m==='GET'&&/^\/api\/rollup\/spends\/[0-9a-f]{32}$/.test(path)||m==='POST'&&path==='/api/rollup/spends';};
const parseBody=(body:string)=>{
 if(typeof body!=='string'||body.length>MAX_BYTES)throw invalid();
 let parsed:any;try{parsed=JSON.parse(body);}catch{throw invalid();}
 if(!parsed||typeof parsed.id!=='string'||!/^[0-9a-f]{32}$/.test(parsed.id)||!Array.isArray(parsed.slot?.nullifiers)||![1,2].includes(parsed.slot.nullifiers.length))throw invalid();
 const nullifiers:string[]=parsed.slot.nullifiers;
 if(nullifiers.some(n=>typeof n!=='string'||!/^[1-9]\d{0,77}$/.test(n)||BigInt(n)>=ROLLUP_FIELD)||new Set(nullifiers).size!==nullifiers.length)throw invalid();
 let coin:string|undefined;
 if(parsed.coin!==undefined){const c=parsed.coin;if(!c||typeof c.txid!=='string'||!/^[0-9a-f]{64}$/.test(c.txid)||!Number.isSafeInteger(c.vout)||c.vout<0||c.vout>0xffffffff)throw invalid();coin=`${c.txid}:${c.vout}`;}
 return {id:parsed.id as string,nullifiers,...(coin?{coin}:{})};
};
const feeGroup=(body:string)=>{
 const slot=JSON.parse(body).slot;
 return typeof slot.groupId==='string'&&/^[1-9]\d{0,77}$/.test(slot.groupId)&&BigInt(slot.groupId)<ROLLUP_FIELD&&(slot.groupSize===2||slot.groupSize===3)?slot.groupId+':'+slot.groupSize:undefined;
};

export function makeNativeMutationJournal(storage:JournalStorage,{graceMs,now=()=>Date.now()}:{graceMs?:number;now?:()=>number}={}){
 const load=():PendingMutation[]=>{
  const raw=storage.getItem(KEY);if(raw===null)return [];
  if(raw.length>MAX_BYTES)throw invalid();
  let data:any;try{data=JSON.parse(raw);}catch{throw invalid();}
  if(data?.v!==1||!Array.isArray(data.entries)||data.entries.length>MAX_ENTRIES)throw invalid();
  const entries:PendingMutation[]=[],ids=new Set<string>();
  for(const value of data.entries){
   if(!value||typeof value.origin!=='string'||typeof value.body!=='string'||!Number.isSafeInteger(value.createdAt)||value.createdAt<0||value.batchAt!==undefined&&(!Number.isSafeInteger(value.batchAt)||value.batchAt<0))throw invalid();
   let origin:string;try{origin=new URL(value.origin).origin;}catch{throw invalid();}
   if(origin!==value.origin||!value.origin.startsWith('https://'))throw invalid();
   const parsed=parseBody(value.body),key=origin+'/'+parsed.id;
   if(value.id!==parsed.id||JSON.stringify(value.nullifiers)!==JSON.stringify(parsed.nullifiers)||value.coin!==parsed.coin||ids.has(key))throw invalid();
   ids.add(key);entries.push({origin,...parsed,body:value.body,createdAt:value.createdAt,...(value.batchAt===undefined?{}:{batchAt:value.batchAt})});
  }
  return entries;
 };
 const save=(entries:PendingMutation[])=>{
  const encoded=JSON.stringify({v:1,entries});
  if(entries.length>MAX_ENTRIES||new TextEncoder().encode(encoded).byteLength>MAX_BYTES)throw new Error('The native payment journal is full; no payment was sent.');
  storage.setItem(KEY,encoded);
 };
 const drop=(gone:(row:PendingMutation)=>boolean)=>{const entries=load(),remaining=entries.filter(row=>!gone(row));if(remaining.length!==entries.length)save(remaining);};
 const beforeNativeMutation=(request:NativeMutation)=>{
  if(request.method.toUpperCase()!=='POST')return;
  const {origin,path}=route(request.url);if(path!=='/api/rollup/spends')return;
  if(!origin.startsWith('https://')||request.body===undefined)throw invalid();
  const parsed=parseBody(request.body),entries=load();
  for(const kept of entries)if(kept.origin===origin){
   if(kept.id===parsed.id)throw new Error('This payment has an uncertain outcome; its funds remain reserved until reconciled.');
   if(parsed.nullifiers.some(n=>kept.nullifiers.includes(n))||parsed.coin&&kept.coin===parsed.coin)throw new Error('These funds remain reserved by an uncertain payment.');
  }
  save([...entries,{origin,...parsed,body:request.body,createdAt:now()}]);
 };
 /** For a request that provably never left: its entry goes at once. */
 const cancelNativeMutation=(request:NativeMutation)=>{const {origin}=route(request.url);drop(row=>row.origin===origin&&row.body===request.body);};
 const pendingPoolNullifiers=(poolOrigin:string):bigint[]=>{
  const origin=new URL(poolOrigin).origin;
  return [...new Set(load().filter(row=>row.origin===origin).flatMap(row=>row.nullifiers))].map(BigInt);
 };
 const pendingPoolOutpoints=(poolOrigin:string):string[]=>{
  const origin=new URL(poolOrigin).origin;
  return [...new Set(load().filter(row=>row.origin===origin&&row.coin!==undefined).map(row=>row.coin!))];
 };
 const observeNativeResponse=(response:NativeMutationResponse)=>{
  if(response.body===undefined)return;
  const method=response.method.toUpperCase(),{origin,path}=route(response.url),spend=method==='GET'?/^\/api\/rollup\/spends\/([0-9a-f]{32})$/.exec(path)?.[1]:undefined;
  // The pool forgets a spend an hour after admitting it, so only a 404 inside that hour proves it never arrived.
  if(spend&&response.status===404){if(graceMs!==undefined&&poolRefusal(response.body)){const at=now();drop(row=>row.origin===origin&&row.id===spend&&at-row.createdAt>graceMs&&at-row.createdAt<TRACKED_MS-graceMs);}return;}
  let result:any;try{result=JSON.parse(response.body);}catch{result=undefined;}
  if(method==='POST'&&path==='/api/rollup/spends'){
   if(response.requestBody===undefined||!preAdmissionRefusal(response.status,response.body,result))return;
   let parsed:ReturnType<typeof parseBody>;try{parsed=parseBody(response.requestBody);}catch{return;}
   const entries=load(),refused=entries.find(row=>row.origin===origin&&row.id===parsed.id&&row.body===response.requestBody);if(!refused)return;
   const group=result?.code==='fee-missing'?feeGroup(refused.body):undefined;
   const remaining=entries.filter(row=>row.origin!==origin||row.id!==refused.id&&(!group||feeGroup(row.body)!==group));
   save(remaining);return;
  }
  if(!spend||response.status!==200)return;
  // An abandoned batch can still land, correcting its spend from dropped to included.
  if(!result||!(result.status==='included'&&typeof result.txid==='string'&&/^[0-9a-f]{64}$/.test(result.txid)&&(result.batch===undefined||Number.isSafeInteger(result.batch)&&result.batch>=0)))return;
  drop(row=>row.origin===origin&&row.id===spend);
 };
 /** Asks the pool for every pending id. `gone` names the ones it answered it no longer holds: dropped, or unknown to it. */
 const reconcileNativeMutations=async(fetcher:typeof fetch,poolOrigin:string)=>{
  const origin=new URL(poolOrigin).origin,rows=load().filter(row=>row.origin===origin),controller=new AbortController(),gone=new Set<string>();let next=0;
  // Each round starts at another entry, so reads that use up its ten seconds never leave the same later ones unasked.
  const from=Math.floor(Math.random()*rows.length),entries=[...rows.slice(from),...rows.slice(0,from)];
  const expired=new Promise<void>(resolve=>{controller.signal.addEventListener('abort',()=>resolve(),{once:true});}),deadline=setTimeout(()=>controller.abort(),10_000);
  try{await Promise.race([expired,Promise.all(Array.from({length:Math.min(4,entries.length)},async()=>{
   while(!controller.signal.aborted){
    const row=entries[next++];if(!row)return;
    const url=origin+'/api/rollup/spends/'+row.id;
    let response:Response,body:string;try{response=await fetcher(url,{cache:'no-store',credentials:'omit',redirect:'error',signal:controller.signal});if(controller.signal.aborted)return;body=await response.text();}catch{continue;}
    if(controller.signal.aborted)return;
    observeNativeResponse({url,method:'GET',status:response.status,body});
    let answer:any;try{answer=JSON.parse(body);}catch{}
    if(response.status===404&&poolRefusal(body)||response.status===200&&answer?.status==='dropped')gone.add(row.id);
   }
  }))]);}finally{clearTimeout(deadline);controller.abort();}
  return {pending:load().filter(row=>row.origin===origin).length,gone};
 };
 /**
  * A copy can still be admitted graceMs after the POST and its id answers for an hour after that; past both, only this wallet is left to say.
  * A deposit spends one coin of ours, and a coin can be spent once: past that bound it has either landed, leaving nothing to re-shield, or it never can, so its coin only settles it sooner.
  * A note spend can be rebuilt on other notes and two of those can both land, so the account's history answers, trusted once the pool count differs from the one the entry was first judged at: a stalled operator still answers /status, and a new genesis restarts the count lower.
  * One the pool still holds can land at any age, so it also takes the pool's word, in `gone`, that it does not.
  */
 const settleLandedMutations=(poolOrigin:string,settled:(nullifiers:readonly bigint[])=>boolean|undefined,count:number,gone:ReadonlySet<string>,deposited?:(coin:string)=>boolean|undefined)=>{
  if(graceMs===undefined||!Number.isSafeInteger(count)||count<0)return;
  const origin=new URL(poolOrigin).origin,at=now(),entries=load();let marked=false;
  const remaining=entries.filter(row=>{
   if(row.origin!==origin)return true;
   if(row.coin!==undefined)return deposited?.(row.coin)!==true&&at-row.createdAt<=TRACKED_MS+graceMs;
   const verdict=settled(row.nullifiers.map(BigInt));
   if(verdict!==false)return verdict!==true;
   if(row.batchAt===undefined){row.batchAt=count;marked=true;}
   return at-row.createdAt<=TRACKED_MS+graceMs||count===row.batchAt||!gone.has(row.id);
  });
  if(marked||remaining.length!==entries.length)save(remaining);
 };
 /**
  * The reader's own release, from the banner: shields only, once past their grace, since one coin can be spent once and a retry cannot pay what the first attempt did.
  * A payment keeps settleLandedMutations alone, which also waits for a pool count that has moved since the entry was first judged and for the pool to let go of it; no hand on a button stands in for that proof.
  */
 // A shield younger than the grace may still be in flight, and an operator without one-slot-per-coin selection would batch it beside its retry.
 const fresh=(row:PendingMutation,at:number)=>graceMs===undefined||at-row.createdAt<graceMs;
 const forceRelease=(poolOrigin:string)=>{
  const origin=new URL(poolOrigin).origin,at=now(),entries=load();
  const remaining=entries.filter(row=>row.origin!==origin||row.coin===undefined||fresh(row,at));
  if(remaining.length!==entries.length)save(remaining);
  const mine=remaining.filter(row=>row.origin===origin);
  return {released:entries.length-remaining.length,payments:mine.filter(row=>row.coin===undefined).length,waiting:mine.filter(row=>row.coin!==undefined).length};
 };
 /** What forceRelease would free now, without freeing it, so the banner offers the release only when it can do something. */
 const releasable=(poolOrigin:string)=>{const origin=new URL(poolOrigin).origin,at=now();return load().filter(row=>row.origin===origin&&row.coin!==undefined&&!fresh(row,at)).length;};
 return {beforeNativeMutation,cancelNativeMutation,pendingPoolNullifiers,pendingPoolOutpoints,observeNativeResponse,reconcileNativeMutations,settleLandedMutations,forceRelease,releasable};
}

export interface JournalWallet {settledNullifiers(nullifiers:readonly bigint[]):boolean|undefined;settledDeposit(coin:string):Promise<boolean|undefined>;batchCount():number}
/** One round for either private path: the ids the pool still answers for, then the verdicts only this wallet can give. The count is read last, so a batch synced while the coins were read cannot be missing from it. */
export const reconcileJournal=async(journal:ReturnType<typeof makeNativeMutationJournal>,fetcher:typeof fetch,poolOrigin:string,wallet?:JournalWallet):Promise<boolean>=>{
 const pending=()=>journal.pendingPoolNullifiers(poolOrigin).length>0||journal.pendingPoolOutpoints(poolOrigin).length>0;
 if(!pending())return false;
 const {gone}=await journal.reconcileNativeMutations(fetcher,poolOrigin);
 if(wallet){
  // A coin this wallet cannot read says nothing; it must not stop the pass that ages the rest out.
  const coins=new Map(await Promise.all(journal.pendingPoolOutpoints(poolOrigin).map(async coin=>[coin,await wallet.settledDeposit(coin).catch(()=>undefined)] as const)));
  journal.settleLandedMutations(poolOrigin,nullifiers=>wallet.settledNullifiers(nullifiers),wallet.batchCount(),gone,coin=>coins.get(coin));
 }
 return pending();
}

const current=()=>{if(!globalThis.localStorage)throw new Error('The native payment journal is unavailable; no payment was sent.');return makeNativeMutationJournal(globalThis.localStorage,{graceMs:NATIVE_GRACE_MS});};
export const beforeNativeMutation=(request:NativeMutation)=>{
 if(request.method.toUpperCase()==='POST'&&route(request.url).path==='/api/rollup/spends')current().beforeNativeMutation(request);
};
export const pendingPoolNullifiers=(poolOrigin:string)=>current().pendingPoolNullifiers(poolOrigin);
export const pendingPoolOutpoints=(poolOrigin:string)=>current().pendingPoolOutpoints(poolOrigin);
export const observeNativeResponse=(response:NativeMutationResponse)=>{
 if(journalledRoute(response.url,response.method))current().observeNativeResponse(response);
};
export const reconcileNativeJournal=(fetcher:typeof fetch,poolOrigin:string,wallet?:JournalWallet)=>reconcileJournal(current(),fetcher,poolOrigin,wallet);
export const forceReleaseNativeJournal=(poolOrigin:string)=>current().forceRelease(poolOrigin);
export const releasableNativeJournal=(poolOrigin:string)=>current().releasable(poolOrigin);
