export const PRIVATE_FETCH=Symbol.for('shielded.private.fetch');
export const SEALED_FETCH=Symbol.for('shielded.sealed.fetch');
export const PRIVATE_POOL_API=Symbol.for('shielded.private.pool-api');
export const PRIVATE_POOL_PAGE=Symbol.for('shielded.private.pool-page');
export const PRIVATE_PAGE_DEFAULT=50;
export const PRIVATE_ONCHAIN_POLL_MS=60_000;
export const PRIVATE_VTXO_SYNC_MAX_AGE_MS=15_000;
export const PRIVATE_SUBMIT_JITTER_MS=10_000,PRIVATE_SPEND_POLL_MS=20_000,PRIVATE_VERDICT_EVERY=5,PRIVATE_SIGN_POLL_MS=3_000;
// Here, not in lightning.ts, so the private boot reaches it without loading the Lightning clients.
export const EXECUTOR_BASE='https://executor.mutinynet.arkade.sh';
export const permitsExecutor=(url:URL,method:string)=>method==='GET'&&url.href===EXECUTOR_BASE+'/v1/info'||method==='POST'&&url.href===EXECUTOR_BASE+'/v1/delegation';
export const LNURL_BASE='https://lnurl.mutinynet.arkade.sh';
/** The swap package's Nostr kinds the pool's rendezvous carries, and the longest it waits: inside the gateway's 30 s upstream deadline. */
export const RFQ_KIND=24859,CARD_KIND=38859,RENDEZVOUS_WAIT_MS=25_000;
export const privateInterval=(ms:number):number=>Math.round(ms*(1+Math.random()/4));
/** Sealed, each watched script costs about 3 reads a minute, so only the current Lightning address payout and this many before it stay watched. */
export const PRIVATE_PAYOUT_WINDOW=8;
// Every display read re-syncs each watched script; a staleness budget collapses a burst of them into one indexer round. Watcher events sync their own script, so a payment still lands inside the window.
export const cacheVtxoSync=<T,>(manager:T):T=>{(manager as {setVtxoSyncMaxAge?:(ms:number)=>void}).setVtxoSyncMaxAge?.(PRIVATE_VTXO_SYNC_MAX_AGE_MS);return manager;};

export const RATE_LIMIT_MIN_MS=1_000,RATE_LIMIT_FALLBACK_MS=60_000,RATE_LIMIT_MAX_MS=60_000;
export const retryAfterMs=(header:string|null|undefined):number|undefined=>{
 const value=header?.trim();if(!value)return undefined;
 const delay=/^\d+(\.\d+)?$/.test(value)?Math.round(Number(value)*1000):/^[A-Za-z]/.test(value)?Date.parse(value)-Date.now():NaN;
 return Number.isSafeInteger(delay)&&delay>=0?delay:undefined;
};
const limitedUntil=new Map<string,number>();
export const rateLimitRemainingMs=(url:string):number=>Math.max(0,(limitedUntil.get(new URL(url).origin)??0)-Date.now());
// One CDN counts the exit address across every host behind it, so a refusal anywhere means any
// read that failed meanwhile is worth retrying rather than reporting as a settled failure.
export const rateLimitHoldingMs=():number=>{const now=Date.now();return Math.max(0,...[...limitedUntil.values()].map(until=>until-now));};
export const rateLimitHolding=():boolean=>rateLimitHoldingMs()>0;
// Every host is fronted by one CDN whose limit counts the exit address, so a refusal on any path to it holds back the rest; a capped cooldown re-reads instead of stalling behind an hour-long Retry-After.
export const reportRateLimit=(url:string,retryAfter:string|null|undefined):void=>{
 const parsed=retryAfterMs(retryAfter),origin=new URL(url).origin;
 const until=Date.now()+Math.min(parsed===undefined?RATE_LIMIT_FALLBACK_MS:Math.max(RATE_LIMIT_MIN_MS,parsed),RATE_LIMIT_MAX_MS);
 limitedUntil.set(origin,Math.max(limitedUntil.get(origin)??0,until));
};
// Jittered, so the scripts held back by one refusal do not all resume on the same tick.
export const awaitRateLimit=async(url:string,signal?:AbortSignal):Promise<void>=>{
 for(let remaining=rateLimitRemainingMs(url);remaining>0&&!signal?.aborted;remaining=rateLimitRemainingMs(url))
  await new Promise<void>(resolve=>{
   const done=()=>{clearTimeout(timer);signal?.removeEventListener('abort',done);resolve();},timer=setTimeout(done,privateInterval(remaining));
   signal?.addEventListener('abort',done,{once:true});
  });
};

const brandOf=(value:unknown,key:symbol)=>typeof value==='function'?(value as unknown as Record<symbol,unknown>)[key]:undefined;
const marked=(value:unknown,key:symbol)=>brandOf(value,key)===true;
const mark=<T extends object>(value:T,key:symbol,brand:unknown=true):T=>{Object.defineProperty(value,key,{value:brand});return value;};
export const isPrivateFetch=(value:unknown):boolean=>marked(value,PRIVATE_FETCH);
export const markPrivateFetch=<T extends typeof fetch>(value:T):T=>mark(value,PRIVATE_FETCH);
export const isSealedFetch=(value:unknown):boolean=>marked(value,SEALED_FETCH);
export const markSealedFetch=<T extends typeof fetch>(value:T):T=>mark(value,SEALED_FETCH);
export const isPrivatePoolApi=(value:unknown):boolean=>marked(value,PRIVATE_POOL_API);
export const markPrivatePoolApi=<T extends object>(value:T):T=>mark(value,PRIVATE_POOL_API);
export const markPrivatePoolPage=<T extends object>(value:T,size:number):T=>mark(value,PRIVATE_POOL_PAGE,size);
export const privatePoolPage=(value:unknown):number=>{const size=brandOf(value,PRIVATE_POOL_PAGE) as number;return Number.isSafeInteger(size)&&size>=1&&size<=100?size:PRIVATE_PAGE_DEFAULT;};
