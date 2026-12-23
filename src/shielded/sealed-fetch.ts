import {AEAD_AES_128_GCM,CipherSuite,KDF_HKDF_SHA256} from 'hpke';
// The curve from noble, not WebCrypto: WebCrypto has X25519 only from Chrome 133, Firefox 130 and Safari 17, and the app declares iOS 14. The gateway keeps WebCrypto.
import {KEM_DHKEM_X25519_HKDF_SHA256} from '@panva/hpke-noble';
import {AbstractSimplePool} from 'nostr-tools/abstract-pool';
import {verifyEvent,type Event} from 'nostr-tools/pure';
import {KeyConfig,OHTTPClient,padmeWithFloor} from 'ohttp-ts';
import {addressOf,NOSTR_ANSWER_KIND,NOSTR_CHUNK_BYTES,NOSTR_RELAYS,readAnswer,refusedByRelay,requestEvent,roundedSeconds} from '../../packages/protocol/src/nostr-carrier.ts';
import type {CarrierPool} from '../rollup/nostr-carrier.ts';
import {awaitRateLimit,rateLimitRemainingMs,reportRateLimit} from './network-privacy.ts';

const SUITE=/*#__PURE__*/new CipherSuite(KEM_DHKEM_X25519_HKDF_SHA256,KDF_HKDF_SHA256,AEAD_AES_128_GCM);
// nostr-tools fulfils "connection failure: …" for a relay it never reached, and otherwise with the relay's own OK text, which may be absent. It rejects an OK false with NIP-01's reason; a timeout or a dropped connection rejects though the event may be out, and "duplicate:" means the relay has it.
const acked=(result:PromiseSettledResult<string>)=>result.status==='fulfilled'&&!(typeof result.value==='string'&&result.value.startsWith('connection failure'));
const accepted=(result:PromiseSettledResult<string>)=>result.status==='fulfilled'?acked(result):!refusedByRelay(result.reason);
// A relay that ends a subscription says why with one of NIP-01's prefixes, and nostr-tools' own texts for a lost connection have none.
const TURNED_AWAY=/^(auth-required|restricted|blocked|rate-limited|unsupported|invalid|pow|error)\b/;

/** too-large: nothing went out. unavailable: no answer, and a non-GET never reached publish. outcome-unknown: a non-GET reached publish and no answer came, so it may have run. */
export class SealedFetchError extends Error {
 constructor(readonly code:'unavailable'|'outcome-unknown'|'too-large',message:string){super(message);}
}
type Ending={kind:'refused'|'timeout'|'cut'}|{kind:'status';wait:number};
type Settled={kind:'sealed';open:()=>Promise<Response>}|{kind:'closed'};
/** Two of the six relays publish a limit of 20 subscriptions per connection and two more run a server whose default is 20. One request holds at most one per relay, so this many leaves room for the feed. */
export const LANE_IN_FLIGHT=16;
/** Of those, the most a read may take, so a submission never waits behind reads: an Arkade send is two of them, and a deposit needs a poll and a signature inside the pool's 30 s. */
export const LANE_READS=12;
/** And the most any one host's reads may take. */
export const LANE_HOST_READS=8;
/** Of all the places, and of the read places, the ones only the pool's own host may take, so nothing that hangs elsewhere can hold back a deposit's poll or its signature. */
export const LANE_POOL=2;
const BENCH_MS=300_000,GAP_MAX_MS=800;
// The pool's own admission limit keeps a sharper cooldown that leaves status reads open, as src/native/transport.ts has it.
const admissionLimited=(body:string)=>{try{return JSON.parse(body)?.code==='admission-rate-limit';}catch{return false;}};
const tooLarge=()=>new SealedFetchError('too-large','The sealed request is larger than one Nostr event carries.');
const outcomeUnknown=()=>new SealedFetchError('outcome-unknown','The request went out and no answer came back, so it may have run.');

// No enableReconnect: it resubscribes at since=lastEmitted+1, and the next attempt covers a dropped relay. Pure's verifyEvent caches the verdict readAnswer reads.
export function createSealedFetch({config,gateway,origin,relays=NOSTR_RELAYS,pick=2,timeoutMs=40_000,getTimeoutMs=9_000,sealedForMs=45_000,attempts=3,pool=new AbstractSimplePool({verifyEvent,maxWaitForConnection:3000}),random=Math.random,authorized=()=>false}:{config:Uint8Array;gateway:string;origin:string;relays?:readonly string[];pick?:number;timeoutMs?:number;getTimeoutMs?:number;sealedForMs?:number;attempts?:number;pool?:CarrierPool;random?:()=>number;authorized?:(url:string)=>boolean}):((input:string|URL|Request,init?:RequestInit)=>Promise<Response>)&{close():void;refusals():Map<string,string>} {
 // One size for every small request; 3,200 takes in an Arkade send of two coins, where 3,072 would not.
 const client=new OHTTPClient(SUITE,KeyConfig.select(SUITE,KeyConfig.parseMultiple(config)),{maxMessageSize:5<<20,padding:padmeWithFloor(3200)}),urls=[...new Set(relays)],bench=new Map<string,number>(),deaf=new Map<string,number>();
 if(!(urls.length&&pick>=1&&attempts>=1&&timeoutMs>0&&getTimeoutMs>0&&sealedForMs>0))throw new RangeError('A sealed fetch needs a relay, a pick and attempts of at least 1, and positive timeouts.');
 // nostr-tools' publish normalizes each URL synchronously, so a bad one would throw unheard inside a later hedge round and leave the attempt to its deadline.
 if(!urls.every(relay=>{try{return relay.includes('://')&&/^wss?:$/.test(new URL(relay).protocol);}catch{return false;}}))throw new RangeError('Every relay of a sealed fetch is a ws:// or wss:// URL.');
 const shut=()=>new SealedFetchError('unavailable','The sealed fetch is closed.');
 let closed=false;const ending=new Set<()=>void>();
 // Anything a relay itself sent is life: an OK, an answer to any request. One late timeout alone no longer puts a working relay aside.
 // Counted, not timed: "since this round began" must hold apart two things that can fall in the same millisecond.
 const spoke=new Map<string,number>(),refusals=new Map<string,string>();let beat=0;
 const alive=(relay:string)=>{spoke.set(relay,++beat);bench.delete(relay);};
 type Waiting={post:boolean;host:string;go:()=>void};
 const queue:Waiting[]=[],reads=new Map<string,number>();let running=0,away=0,reading=0;
 const home=new URL(origin).origin;
 const room=(entry:Waiting)=>running<LANE_IN_FLIGHT&&(entry.host===home||away<LANE_IN_FLIGHT-LANE_POOL)&&(entry.post||reading<(entry.host===home?LANE_READS:LANE_READS-LANE_POOL)&&(reads.get(entry.host)??0)<LANE_HOST_READS);
 const hold=(entry:Waiting)=>{running++;if(entry.host!==home)away++;if(!entry.post){reading++;reads.set(entry.host,(reads.get(entry.host)??0)+1);}};
 const free=(entry:Waiting)=>{running--;if(entry.host!==home)away--;if(!entry.post){reading--;const left=reads.get(entry.host)!-1;if(left)reads.set(entry.host,left);else reads.delete(entry.host);}};
 // Past the one whose host is full, so reads of a stuck host hold back nothing behind them.
 const pump=()=>{for(let i=0;i<queue.length;)if(room(queue[i]!)){const [entry]=queue.splice(i,1);hold(entry!);entry!.go();}else i++;};
 const sealedFetch=async(input:string|URL|Request,init?:RequestInit):Promise<Response>=>{
  if(closed)throw shut();
  const signal=init?.signal??(input instanceof Request?input.signal:undefined),source=new Request(input instanceof Request?input:new URL(input,origin),init),headers=new Headers();
  for(const name of ['content-type','accept','x-digest',...(authorized(source.url)?['authorization']:[])]){const value=source.headers.get(name);if(value!==null)headers.set(name,value);}
  const {url,method}=source,attemptMs=method==='GET'?getTimeoutMs:timeoutMs,body=source.body?await source.arrayBuffer():undefined,tried=new Set<string>(),cleanup:(()=>void)[]=[],heard=new Map<string,Event[]>(),subs=new Map<string,{close():void}>();
  let done=false,sent=false,carried=false,stopThis=()=>{},found:(open:()=>Promise<Response>)=>void=()=>{},live:{id:string;end:(ending:Ending)=>void;deadline:number}|undefined;
  // One stop per request, out of the set as soon as the request ends: one that outlived its request would keep that request's whole scope in the race it lost.
  const ender=new AbortController(),shutdown=new Promise<Settled>(resolve=>{stopThis=()=>{ender.abort();resolve({kind:'closed'});};});
  ending.add(stopThis);cleanup.push(()=>{ending.delete(stopThis);ender.abort();});
  const drain=<T>(error:T)=>{done=true;for(const clean of cleanup)clean();return error;};
  // Sealing only adds bytes, so a body over one event never fits; past 5 MiB ohttp-ts would throw its own error instead.
  if((body?.byteLength??0)>NOSTR_CHUNK_BYTES)throw drain(tooLarge());
  if(signal?.aborted)throw drain(signal.reason);
  const noAnswer=(otherwise:SealedFetchError)=>method!=='GET'&&sent?outcomeUnknown():otherwise;
  const answered=new Promise<Settled>(resolve=>{found=open=>resolve({kind:'sealed',open});});
  const aborted=new Promise<never>((_,reject)=>{const stop=()=>{ender.abort();reject(signal!.reason);};signal?.addEventListener('abort',stop);cleanup.push(()=>signal?.removeEventListener('abort',stop));});
  const after=<T>(ms:number,value:T)=>new Promise<T>(resolve=>{const timer=setTimeout(resolve,ms,value);cleanup.push(()=>clearTimeout(timer));});
  let slot=false,unqueue=()=>{};
  const entry:Waiting={post:method!=='GET',host:new URL(url).origin,go:()=>{}};
  const give=()=>{unqueue();if(slot){slot=false;free(entry);pump();}};
  cleanup.push(give);
  /** Nothing once this holds a place, and otherwise what ended the request while it waited. */
  const place=async():Promise<Settled|undefined>=>{
   for(;;){
    // Before a place on the lane, so a cooling-off period holds none, and before the sealing, so the waiting does not age the request's date.
    const cooling=entry.post?undefined:await Promise.race([answered,aborted,shutdown,awaitRateLimit(url,ender.signal).then(()=>undefined)]);
    if(cooling||closed)return cooling??{kind:'closed'};
    const turn=new Promise<undefined>(resolve=>{entry.go=()=>{slot=true;resolve(undefined);};});
    // Submissions go before reads.
    const at=entry.post?queue.findIndex(other=>!other.post):-1;
    if(at<0)queue.push(entry);else queue.splice(at,0,entry);
    unqueue=()=>{const i=queue.indexOf(entry);if(i>=0)queue.splice(i,1);};
    pump();
    const queued=slot?undefined:await Promise.race([answered,aborted,shutdown,turn]);
    // A refusal the host sent while this waited its turn holds it back too, and its place goes to another host meanwhile.
    if(queued||entry.post||!rateLimitRemainingMs(url))return queued;
    give();
   }
  };
  const choose=(exclude:Set<string>)=>{
   const at=performance.now(),aside=(relay:string)=>Math.max(bench.get(relay)??0,deaf.get(relay)??0)>at,rank=(relay:string)=>(aside(relay)?2:0)+(tried.has(relay)?1:0),chosen:string[]=[];
   for(let left=urls.filter(relay=>!exclude.has(relay));chosen.length<pick&&left.length;){
    const low=Math.min(...left.map(rank)),from=left.filter(relay=>rank(relay)===low),next=from[Math.floor(random()*from.length)]!;
    chosen.push(next);tried.add(next);left=left.filter(relay=>relay!==next);
   }
   return chosen;
  };
  const seal=async()=>{
   // x-date, not Date (RFC 9458 section 6.5.1): a browser's Request drops Date, a forbidden header name.
   headers.set('x-date',new Date(roundedSeconds(Date.now())*1000).toUTCString());
   const {init:sealed,context}=await client.encapsulateRequest(new Request(url,{method,headers,body})),bytes=sealed.body as Uint8Array;
   if(bytes.length>NOSTR_CHUNK_BYTES)throw tooLarge();
   return {bytes,context};
  };
  let once:ReturnType<typeof seal>|undefined,sealedAt:number|undefined;
  const attempt=async():Promise<Ending>=>{
   // Every copy of a POST carries one sealing: the gateway opens an enc at most once and never records a shed one, so the POST runs at most once, while the gateway remembers its enc, whatever the relays claim.
   const {bytes,context}=await (method==='GET'?seal():(once??=seal()));sealedAt??=Date.now();
   // An answer or an abort can end the fetch while this attempt seals; it must not publish after that.
   if(done)return {kind:'refused'};
   if(closed)throw noAnswer(shut());
   const event=requestEvent(bytes,gateway,Date.now()),x=addressOf(bytes),used=new Set<string>(),events=heard.get(x)??[];
   heard.set(x,events);
   // A relay replaying what it stored (strfry keeps ephemeral events 300 s) repeats ids this fetch heard, so an old status never ends a later attempt.
   const onevent=(answer:Event)=>{
    if(events.some(old=>old.id===answer.id))return;
    events.push(answer);const read=readAnswer(events,x,gateway);
    if(read?.kind==='sealed')found(()=>context.decapsulateResponse(new Response(read.bytes as Uint8Array<ArrayBuffer>,{headers:{'content-type':'message/ohttp-res'}})));
    else{const status=readAnswer([answer],x,gateway);if(status?.kind==='status'&&status.request===live?.id)live.end({kind:'status',wait:Math.min(status.retryAfter*1000,live.deadline-Date.now())});}
   };
   return new Promise(settle=>{
    let maybe=false,ended=false,rounds=0;const resolve=(ending:Ending)=>{ended=true;settle(ending);};
    const gone=new Set<string>();
    live={id:event.id,end:resolve,deadline:Date.now()+attemptMs};
    void after(attemptMs,{kind:'timeout'} as const).then(resolve);
    // No relay this attempt published through is left to answer, and no round is still picking: waiting out the deadline could bring nothing.
    // `late` does not wait for a round: nostr-tools leaves a publish open for 4.4 s on a connection that is gone. A submission waits, since that round may have carried it.
    const cut=(late=false)=>{if(!done&&!ended&&(!rounds||late)&&used.size&&gone.size>=used.size)resolve({kind:'cut'});};
    const send=()=>{
     const to=closed?[]:choose(used);
     if(!to.length){if(!maybe)resolve({kind:'refused'});return;}
     for(const relay of to){
      used.add(relay);
      // One subscription per relay and request: the attempt before this one gives up its place on a relay this one takes again, since relays allow 20 per connection.
      subs.get(relay)?.close();
      // Closed once, by us or by the relay: our own close reaches onclose too, and nostr-tools counts a second one against the other requests on that connection.
      let over=false;
      // A close is not life: nostr-tools reports a relay it never reached through onclose as well, so counting it would leave an unreachable relay in the picking for ever.
      const sub=pool.subscribeMany([relay],{kinds:[NOSTR_ANSWER_KIND],authors:[gateway],'#x':[x]},{onevent:answer=>{alive(relay);onevent(answer);},onclose:reasons=>{
       if(over)return;over=true;
       // Kept apart from the bench: the OK such a relay still gives an event lifts that one, and no answer would come through it.
       const reason=reasons[0]?.reason??'';if(TURNED_AWAY.test(reason)){refusals.set(relay,reason);deaf.set(relay,performance.now()+BENCH_MS);}
       // A relay never reached fails its publish in this same turn, and its round then picks others, so a read asks again only after it.
       gone.add(relay);cut();if(!entry.post)void after(0,true).then(cut);
      }});
      const record={close:()=>{if(over)return;over=true;if(subs.get(relay)===record)subs.delete(relay);void sub.close();}};
      subs.set(relay,record);cleanup.push(record.close);
     }
     // sent means publishing began: an attempt an earlier answer overtook may still publish, and the gateway's replay register keeps a POST at most once.
     sent=true;rounds++;
     const began=beat;
     void Promise.allSettled(pool.publish(to,event)).then(results=>{
      rounds--;
      const at=performance.now();
      for(const [i,result] of results.entries()){
       const relay=to[i]!;
       if(acked(result)){alive(relay);continue;}
       const refused=result.status==='rejected'&&refusedByRelay(result.reason);
       if(refused)refusals.set(relay,(result.reason as Error).message);
       // Only a relay that refused, or from which nothing at all came while this round was out, is put aside.
       if(refused||(spoke.get(relay)??0)<=began)bench.set(relay,at+BENCH_MS);
      }
      // A round no relay turned away may have carried the sealing, whatever its OK said.
      carried||=results.some(accepted);
      if(!results.some(acked)){
       maybe||=results.some(accepted);
       if(!done&&!ended)send();
      }
      // Also after a hedge that found no relay left: this round is over, and nothing is listening that has not closed.
      cut();
     });
    };
    send();
   });
  };
  // The gateway passes the host's Retry-After on, so a refusal there holds back the reads to that host, as the native transport does.
  const unseal=async(open:()=>Promise<Response>)=>{
   const answer=await open();
   if(answer.status===429&&!admissionLimited(await answer.clone().text()))reportRateLimit(url,answer.headers.get('Retry-After'));
   return answer;
  };
  try{
   for(let n=1;n<=attempts;n++){
    // Every copy of a POST carries its one x-date, so it stops while the gateway's window still holds that date.
    if(n>1&&method!=='GET'&&Date.now()-sealedAt!>=sealedForMs)break;
    // Again before a read's next attempt, when its host has refused another one since.
    if(n===1||!entry.post&&rateLimitRemainingMs(url)){
     give();const held=await place();
     if(held?.kind==='sealed')return await unseal(held.open);
     if(held)throw noAnswer(shut());
    }
    const end=await Promise.race([answered,aborted,shutdown,attempt()]);
    if(end.kind==='sealed')return await unseal(end.open);
    if(end.kind==='closed')throw noAnswer(shut());
    // A submission cut before any relay took it matches nothing here: the next attempt sends the same sealing again.
    if((end.kind==='timeout'||end.kind==='cut'&&carried)&&method!=='GET')throw outcomeUnknown();
    // No relay was left that could be reached or might have taken it, which a network changing over looks like: a pause of well under a second in all, where three attempts in a row would be spent in milliseconds.
    if(end.kind==='refused'&&n<attempts){
     const slept=await Promise.race([answered,aborted,shutdown,after(Math.min(200*4**(n-1),GAP_MAX_MS),{kind:'slept'} as const)]);
     if(slept.kind==='sealed')return await unseal(slept.open);
     if(slept.kind==='closed')throw noAnswer(shut());
    }
    if(end.kind==='status'&&n<attempts){
     const slept=await Promise.race([answered,aborted,shutdown,after(end.wait,{kind:'slept'} as const)]);
     if(slept.kind==='sealed')return await unseal(slept.open);
     if(slept.kind==='closed')throw noAnswer(shut());
    }
   }
   throw noAnswer(new SealedFetchError('unavailable','No relay brought an answer in time.'));
  }finally{done=true;for(const clean of cleanup)clean();}
 };
 // close() refuses new fetches and ends every one in flight at once: a read and an unpublished submission as unavailable, a published one as outcome-unknown.
 // refusals: the last thing each relay said, in the whole life of this fetch, when it turned an event or a subscription away, so a wrong clock on this device reads differently from no connection.
 return Object.assign(sealedFetch,{close:()=>{closed=true;for(const stop of [...ending])stop();pool.destroy();},refusals:()=>new Map(refusals)});
}
