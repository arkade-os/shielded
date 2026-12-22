import {AbstractSimplePool} from 'nostr-tools/abstract-pool';
import type {Filter} from 'nostr-tools/filter';
import type {SimplePool} from 'nostr-tools/pool';
import {finalizeEvent,getPublicKey,type Event} from 'nostr-tools/pure';
import {normalizeURL} from 'nostr-tools/utils';
import WebSocket from 'ws';
import {addressOf,answerEvents,idMatches,NOSTR_RELAYS,NOSTR_REQUEST_KIND,readRequest,refusedByRelay,roundedSeconds,statusEvent} from '../../packages/protocol/src/nostr-carrier.ts';
import {gatewayLimits,OHTTP_RATE,type OhttpOpen} from './ohttp-gateway.ts';
import type {OhttpGatewayName} from './ohttp-keys.ts';

export type CarrierPool=Pick<SimplePool,'subscribeMany'|'publish'|'destroy'>;
// The listener works a relay at a time: subscribeMany remembers every event id it sees, and each id pins the whole relay message it was cut from.
type Relay={onnotice:(message:string)=>void;subscribe(filters:Filter[],params:{onevent:(event:Event)=>void;onclose:(reason:string)=>void}):{close(reason?:string):void};publish(event:Event):Promise<string>;close():void;connected:boolean};
export type RelayPool={ensureRelay(url:string):Promise<Relay>;destroy():void};

// The most body whose sealed answer fits 8 chunks: 63 Padmé steps of 4 KiB (a 64th plus 32 bytes of nonce and tag passes 256 KiB), less 8 bytes of BHTTP framing and 16 396 for the copied headers at their largest, as Node's fetch refuses 16 KiB of header names and values.
export const ANSWER_BYTES=63*4096-8-16_396;
const REMEMBERED=10_000,REPUBLISH_MS=30_000,MAX_RELAYS=12,CANARY_MS=30_000,ECHO_MS=15_000;
// A relay that refuses us, or that we cannot reach, is left alone for longer each time, so an operator who said no is asked four times an hour, not 120.
const BACKOFF_MS=[30_000,60_000,120_000,240_000,480_000,900_000];

// ponytail: ws's handshakeTimeout only fails an upgrade that stalls, so a relay trickling its reply holds the socket open; add a hard deadline if one does.
export class CappedSocket extends WebSocket {
 // nostr-tools clears onerror before it closes a socket, and ws throws an 'error' nobody hears, which a relay can provoke after we close it.
 constructor(url:string){super(url,{maxPayload:1<<20,handshakeTimeout:10_000,allowSynchronousEvents:false});this.on('error',()=>{});}
 send(...args:unknown[]){if(this.bufferedAmount<=4<<20||!String(args[0]).startsWith('["EVENT"'))super.send(...args);}
}

export function nostrRelaysFromEnv(value:string|undefined,fallback=NOSTR_RELAYS,name='SHIELDED_NOSTR_RELAYS'):readonly string[] {
 if(!value?.trim())return fallback;
 const relays=value.split(',').map(relay=>relay.trim());
 if(!relays.every(relay=>URL.canParse(relay)&&new URL(relay).protocol==='wss:'))throw new Error(`${name} is a comma-separated list of wss:// relay URLs.`);
 const unique=[...new Set(relays.map(normalizeURL))];
 if(unique.length>MAX_RELAYS)throw new Error(`${name} lists at most ${MAX_RELAYS} relays.`);
 return unique;
}

type Entry={targets:Set<string>;answers?:Event[];at?:number;bytes:number;secret:Uint8Array};
// The pool's own reconnect is left off: it reopens at since=lastEmitted+1, so one future-dated event deafens a relay, and it never retries a connection that failed first.
// The pool checks a request's id as readRequest does, never its signature, and refuses content longer than one request, or tags far bulkier than its one, before hashing it.
export function startNostrCarrier({open,secret,previous,relays,rate=OHTTP_RATE,pool=new AbstractSimplePool({verifyEvent:event=>typeof event.content==='string'&&event.content.length<=43_692&&Array.isArray(event.tags)&&event.tags.length<=4&&event.tags.every(tag=>Array.isArray(tag)&&tag.length<=3&&tag.every(value=>typeof value==='string'&&value.length<=128))&&idMatches(event),maxWaitForConnection:3000,websocketImplementation:CappedSocket as never}),now=Date.now,maxAnswer=ANSWER_BYTES,cacheBytes=16<<20}:{open:OhttpOpen;secret:Uint8Array;previous?:Pick<OhttpGatewayName,'keyId'|'nostrSecret'>;relays:readonly string[];rate?:number;pool?:RelayPool;now?:()=>number;maxAnswer?:number;cacheBytes?:number}):{close():void} {
 // The gateway's rate sets these too: a small answer on two relays costs two publications, and a wallet whose opening burst is turned away hears each refusal. An answer of many events costs the budget accordingly, so a crowd reading batch pages reaches it before the rate.
 const {publications,publicationBurst,statuses:statusesPerSecond,statusBurst}=gatewayLimits(rate);
 const gateway=getPublicKey(secret),names=[gateway,...(previous?[getPublicKey(previous.nostrSecret)]:[])];
 const tally=new Map<string,number>(),named=new Map<string,Set<string>>(),handled=new Map<string,Entry>(),live=new Map<string,{relay:Relay;sub:{close():void}}>(),waiting=new Map<string,ReturnType<typeof setTimeout>>(),echoes=new Map<string,ReturnType<typeof setTimeout>>();
 const strikes=new Map<string,number>(),drops=new Map<string,number>(),quiet=new Map<string,number>();
 let since=now(),closed=false,cached=0,tokens=publicationBurst,filled=performance.now(),spoken=statusBurst,spokeAt=performance.now();
 const hostOf=(url:string)=>{try{return new URL(url).hostname;}catch{return url;}};
 // A throw into the library makes it print the event being handled, so neither counting nor a handler may throw.
 const note=(kind:string,url?:string)=>{try{
  tally.set(kind,(tally.get(kind)??0)+1);
  if(url!==undefined)named.set(kind,(named.get(kind)??new Set()).add(hostOf(url)));
  if(now()-since<60_000)return;
  console.log(`[nostr] ${[...tally].map(([name,count])=>`${name} ${count}${named.has(name)?` (${[...named.get(name)!].join(' ')})`:''}`).join(', ')}`);
  tally.clear();named.clear();since=now();
 }catch{}};
 // The step a relay is on, and the canary ticks it is left alone for. Refusals and lost connections count apart, so one kind never holds back the other. One echo, which is proof it both took our event and sent it on, clears every count.
 const strike=(steps:Map<string,number>,url:string)=>{const step=Math.min(steps.get(url)??0,BACKOFF_MS.length-1);steps.set(url,step+1);return BACKOFF_MS[step]!;};
 const alive=(url:string)=>{strikes.delete(url);drops.delete(url);quiet.delete(url);};
 const safely=<A extends unknown[]>(fn:(...args:A)=>void)=>(...args:A)=>{try{fn(...args);}catch{note('failed');}};
 const relayOf=async(url:string)=>{const relay=await pool.ensureRelay(url);relay.onnotice=()=>{};return relay;};
 // A flood of shed requests would make the gateway sign and publish a status for each, so they draw on a bucket of their own, as wide as the gateway's burst: one wallet turned away hears every refusal, a flood hears a quarter of the rate. It is beside the answers' budget, never out of it: a refusal that spent that one would make the next request a refusal too.
 const statusRoom=()=>{
  const at=performance.now();spoken=Math.min(statusBurst,spoken+(at-spokeAt)*statusesPerSecond/1000);spokeAt=at;
  if(spoken<1)return false;
  spoken--;return true;
 };
 const refill=()=>{const at=performance.now();tokens=Math.min(publicationBurst,tokens+(at-filled)*publications/1000);filled=at;};
 const room=()=>{refill();return tokens>0;};
 const charge=(count:number)=>{refill();tokens-=count;};
 const drop=(x:string)=>{cached-=handled.get(x)!.bytes;handled.delete(x);};
 const evict=()=>{for(const [x,{bytes}] of handled){if(handled.size<=REMEMBERED&&cached<=cacheBytes)return;if(handled.size>REMEMBERED||bytes)drop(x);}};
 const publish=(answers:Event[],targets:Iterable<string>)=>Promise.all([...targets].map(async url=>{
  const relay=await relayOf(url).catch(()=>undefined);
  await Promise.all(answers.map(async answer=>{try{await (relay?.publish(answer)??Promise.reject());}catch{note('unpublished',url);}}));
 }));
 // A throw can follow the upstream call, so it never becomes a status: a client reads one as "never ran" and may resend a POST.
 const run=async(x:string,sealed:Uint8Array,request:string,entry:Entry)=>{
  const forget=()=>{if(handled.get(x)===entry)drop(x);};
  try{
   const outcome=await open(sealed,{maxAnswer,room});
   if(closed)return;
   if(outcome.kind==='refused'){forget();note('refused');return;}
   if(outcome.kind==='busy'){
    forget();if(!statusRoom()){note('status-capped');return;}
    note('busy');await publish([statusEvent(outcome.status,outcome.retryAfter,x,request,entry.secret,now())],entry.targets);return;
   }
   const at=now(),answers=answerEvents(outcome.bytes,x,entry.secret,at);
   if(handled.get(x)===entry){handled.delete(x);handled.set(x,Object.assign(entry,{answers,at,bytes:answers.reduce((sum,answer)=>sum+answer.content.length+512,0)}));cached+=entry.bytes;evict();}
   note('answered');charge(answers.length*entry.targets.size);await publish(answers,entry.targets);
  }catch{forget();note('failed');}
 };
 // Copies share one run by x, whoever wrapped the bytes: open() records an enc only once it has opened, so a copy that reached it before then would be admitted again and refused, with no answer.
 const receive=(url:string,event:Event)=>{
  if(closed)return;
  if(names.includes(event.pubkey)){clearTimeout(echoes.get(url));alive(url);return;}
  const addressed=names.find(name=>event.tags.some(tag=>tag[0]==='p'&&tag[1]===name)),sealed=addressed===undefined?undefined:readRequest(event,addressed);
  if(!sealed){note('dropped');return;}
  const x=addressOf(sealed),entry=handled.get(x);
  // The key the bytes were sealed to signs the answer, so a copy re-addressed to the other name still answers the wallet that sent it.
  if(!entry){const fresh={targets:new Set([url]),bytes:0,secret:previous&&sealed[0]===previous.keyId?previous.nostrSecret:secret};handled.set(x,fresh);evict();void run(x,sealed,event.id,fresh);return;}
  if(entry.targets.has(url)){note('duplicate');return;}
  entry.targets.add(url);
  if(entry.answers&&now()-entry.at!<REPUBLISH_MS){charge(entry.answers.length);void publish(entry.answers,[url]);note('republished');}
  else note('duplicate');
 };
 // A relay whose socket died still holds the idle close nostr-tools set as its subscription closed, which would drop the URL's next relay from the pool's map.
 const lost=(url:string)=>{if(closed)return;note('lost',url);const held=live.get(url)?.relay;live.delete(url);if(held&&!held.connected)held.close();clearTimeout(echoes.get(url));
  // The long steps spare a relay that will not have us; while no relay is listening the gateway is simply off the air, so it keeps asking at the first step.
  waiting.set(url,setTimeout(()=>void listen(url),live.size?strike(drops,url):BACKOFF_MS[0]!));};
 const listen=async(url:string)=>{
  waiting.delete(url);
  try{
   // No connect timeout on purpose: the pool's own leaves the half-open socket behind, and CappedSocket bounds a connect itself.
   const relay=await relayOf(url);
   // limit:0 asks for new events only, so a restart reruns none a relay stored (strfry keeps ephemeral events 300 s); since bounds a relay that ignores it.
   // A fresh subscription is checked at the next tick, whatever the relay refused before it.
   quiet.delete(url);
   if(!closed)live.set(url,{relay,sub:relay.subscribe([{kinds:[NOSTR_REQUEST_KIND],'#p':names,limit:0,since:roundedSeconds(now())-60}],{onevent:safely(event=>receive(url,event)),onclose:safely(()=>lost(url))})});
  }catch{lost(url);}
 };
 // The canary's traffic also keeps open a relay that drops idle sockets, as one did after 60 s. It uses the relay each subscription holds, never ensureRelay's: a dead relay's late idle close drops a live one from the pool's map by URL.
 const canary=()=>{
  const event=finalizeEvent({kind:NOSTR_REQUEST_KIND,tags:[['p',gateway]],content:'',created_at:Math.floor(now()/1000)},secret);
  for(const [url,{relay}] of live){
   const ticks=quiet.get(url)??0;
   if(ticks>0){quiet.set(url,ticks-1);continue;}
   const echo=setTimeout(safely(()=>{note('deaf',url);relay.close();}),ECHO_MS);echoes.set(url,echo);
   void relay.publish(event).catch(error=>{if(refusedByRelay(error)){clearTimeout(echo);quiet.set(url,Math.round(strike(strikes,url)/CANARY_MS)-1);note('canary-refused',url);}});
  }
 };
 for(const url of new Set(relays))void listen(url);
 const ticker=setInterval(safely(canary),CANARY_MS);
 return {close(){
  closed=true;clearInterval(ticker);
  for(const timer of [...waiting.values(),...echoes.values()])clearTimeout(timer);
  waiting.clear();
  for(const {sub} of live.values())sub.close();
  pool.destroy();
  for(const {relay} of live.values())relay.close();
  live.clear();
 }};
}
