import {matchFilter,matchFilters,type Filter} from 'nostr-tools/filter';
import {verifyEvent,type Event} from 'nostr-tools/pure';
import type {CarrierPool,RelayPool} from '../../src/rollup/nostr-carrier.ts';

/** An in-memory relay network shaped like nostr-tools' pool: each URL is a channel, and a relay misbehaves as its options say. `unfiltered` makes it deliver everything. `stores` keeps what it delivers and hands a new subscription what matches, since included, except under limit:0, which `ignoresLimit` disregards. `okGate` holds back a pool publish's OK or rejection until it settles, never its delivery. `attempted` holds every event a relay was handed, refused ones included. `subLimit` takes a subscription past that many on the connection but sends it nothing, as a relay does that answers with a NOTICE the library ignores. `turnsAway` ends every new pool subscription with that reason, and takes events all the same. */
export function createNostrBus(){
 type Sub={url:string;filters:Filter[];onevent:(event:Event)=>void;onclose:(reason:string)=>void};
 const relays=new Map<string,{accept:boolean;refusal?:string;deliver:boolean;delayMs:number;okGate?:Promise<unknown>;unfiltered:boolean;unreachable:boolean;timesOut:boolean;refusesButDelivers:boolean;claimsUnreachable:boolean;stores:boolean;ignoresLimit:boolean;subLimit:number;turnsAway?:string}>(),live=new Set<Sub>(),links=new Map<string,{alive:boolean}>(),published:Event[]=[],attempted:{url:string;event:Event}[]=[],stored=new Map<string,Event[]>(),unhandled:Error[]=[];
 const relay=(url:string)=>{
  if(!relays.has(url))relays.set(url,{accept:true,deliver:true,delayMs:0,unfiltered:false,unreachable:false,timesOut:false,refusesButDelivers:false,claimsUnreachable:false,stores:false,ignoresLimit:false,subLimit:Number.POSITIVE_INFINITY});
  return relays.get(url)!;
 };
 const join=(sub:Sub)=>{
  const {stores,ignoresLimit,delayMs,subLimit}=relay(sub.url);
  if([...live].filter(other=>other.url===sub.url).length>=subLimit)return;
  live.add(sub);
  const kept=(stores?stored.get(sub.url)??[]:[]).filter(event=>sub.filters.some(filter=>(ignoresLimit||filter.limit!==0)&&matchFilter(filter,event)));
  if(kept.length)setTimeout(()=>{for(const event of kept)if(live.has(sub))sub.onevent(JSON.parse(JSON.stringify(event)));},delayMs);
 };
 /** Closes subscriptions and the connection the way a relay does when it restarts or refuses them: the owners hear of it. */
 const drop=(url?:string,reason='relay connection closed')=>{
  for(const [at,link] of [...links])if(url===undefined||at===url){link.alive=false;links.delete(at);}
  for(const sub of [...live])if((url===undefined||sub.url===url)&&live.delete(sub))sub.onclose(reason);
 };
 /** A relay taking an event: it throws where the library's publish rejects, and a timed-out OK still delivers. */
 const take=(url:string,event:Event)=>{
  const {accept,refusal='blocked: this relay takes nothing',deliver,delayMs,unfiltered,timesOut,refusesButDelivers,claimsUnreachable,stores}=relay(url);
  attempted.push({url,event});
  if(!accept)throw new Error(refusal);
  if(!verifyEvent(event))throw new Error('invalid: bad signature');
  if(!published.some(sent=>sent.id===event.id))published.push(event);
  if(deliver){
   if(stores)stored.set(url,[...stored.get(url)??[],event]);
   const to=[...live].filter(sub=>sub.url===url&&(unfiltered||matchFilters(sub.filters,event)));
   setTimeout(()=>{for(const sub of to)if(live.has(sub))sub.onevent(JSON.parse(JSON.stringify(event)));},delayMs);
  }
  if(timesOut)throw new Error('publish timed out');
  if(refusesButDelivers)throw new Error('blocked: but delivered anyway');
  return claimsUnreachable?'connection failure: but delivered anyway':'';
 };
 const pool:CarrierPool&RelayPool={
  subscribeMany:(urls,filter,params)=>{
   const slots=[...new Set(urls)],reasons:{url:string;reason:string}[]=[],seen=new Set<string>();let closed=0;
   const subs:Sub[]=slots.map((url,i)=>({url,filters:[filter],
    onevent:event=>{if(!seen.has(event.id)){seen.add(event.id);params.onevent?.(event);}},
    onclose:reason=>{if(reasons[i])return;reasons[i]={url,reason};if(++closed===slots.length)params.onclose?.(reasons);}}));
   for(const sub of subs){const {unreachable,turnsAway}=relay(sub.url),reason=unreachable?'connection failed':turnsAway;if(reason)queueMicrotask(()=>sub.onclose(reason));else join(sub);}
   return {close:()=>{for(const sub of subs)if(live.delete(sub))sub.onclose('closed by caller');}};
  },
  publish:(urls,event)=>urls.map(async url=>{
   if(relay(url).unreachable)return 'connection failure: connection failed';
   try{return take(url,event);}finally{const {okGate}=relay(url);if(okGate)await okGate;}
  }),
  ensureRelay:async url=>{
   if(!links.has(url)){if(relay(url).unreachable)throw 'connection failed';links.set(url,{alive:true});}
   const link=links.get(url)!,stale=()=>new Error(`Tried to send message on a closed connection to ${url}.`);
   return {
    onnotice:()=>{},
    get connected(){return link.alive;},
    subscribe:(filters,params)=>{
     const sub:Sub={url,filters,onevent:params.onevent,onclose:params.onclose};
     // The library's fire() never awaits its send, so on a dead link subscribe returns, no onclose follows, and the throw is an unhandled rejection.
     if(link.alive)join(sub);else unhandled.push(stale());
     return {close:(reason='closed by caller')=>{if(live.delete(sub))sub.onclose(reason);}};
    },
    publish:async event=>{if(!link.alive)throw stale();return take(url,event);},
    close:()=>drop(url,'relay connection closed by us'),
   };
  },
  destroy:()=>drop(undefined,'relay connection closed by us'),
 };
 return {pool,relay,drop,published,attempted,unhandled,openSubscriptions:()=>live.size};
}
