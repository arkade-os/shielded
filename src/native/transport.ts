import {awaitRateLimit,reportRateLimit} from '../shielded/network-privacy.ts';
import {nativeUrl,NativePolicy,type NativeRoute} from './policy.ts';

export type NativeMode='tor'|'direct';
export interface NativeStatus {phase:string;generation:number;mode?:NativeMode;progress?:string;error?:string;foreground?:boolean;warmFromGeneration?:number}
export interface NativeEvent {id:string;generation:number;type:'open'|'data'|'error'|'close';data?:string;error?:string;status?:number;retryAfter?:string;sequence?:number}
export interface NativeBackend {invoke:(command:string,args?:Record<string,unknown>)=>Promise<any>;channel:(receive:(event:NativeEvent)=>void)=>unknown}
interface NativeRequest {generation:number;requestId:string;scope:string;url:string;method:string;headers:[string,string][];bodyBase64?:string}
interface ScopeEntry {generation:number;users:number;pending:Promise<{id:string;generation:number}>;dispose?:boolean}
export interface MutationRequest {url:string;method:string;body?:string}
export interface NativeHandle {id:string;ready:Promise<void>;close():void;send(data:string):void}
export const encode64=(bytes:Uint8Array)=>{let result='';for(let i=0;i<bytes.length;i+=8192)result+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(result);};
export const decode64=(value:string)=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
const cancelled=()=>new DOMException('Native request was cancelled','AbortError');
const retired=()=>new Error('Native network generation is retired or paused');
const admissionLimited=(body:string)=>{try{return JSON.parse(body)?.code==='admission-rate-limit';}catch{return false;}};
const SESSION_PATH='/.shielded-native-session/';
export const NATIVE_ONLINE_HOLD_MS=20_000;
export const NATIVE_WAKE_GAP_MS=10_000;
// No desktop system tells the app that it slept, so a one second timer that lost ten seconds is
// the signal. A hidden renderer throttles its own timer to about a minute, so a gap it finds counts
// only above that and waits for the page to come back, which is also when a cut can be acted on.
export const NATIVE_HIDDEN_WAKE_GAP_MS=90_000;
export type NativeWakeCause='online'|'timer'|'network';
export type NativeConnection=EventTarget&{type?:string};
// A phone going from Wi-Fi to its mobile network gets no `online` event, and its sockets are gone
// all the same. Only a change of `type` counts: other platforms report speed estimates through the
// same event and have no `type` at all.
export function watchNativeWake(wake:(cause:NativeWakeCause)=>void,visible:()=>boolean,win:EventTarget=globalThis,link:NativeConnection|undefined=(globalThis.navigator as {connection?:NativeConnection}|undefined)?.connection):()=>void {
 let last=Date.now(),hidden=!visible(),lost=false,kind=link?.type;
 const timer=setInterval(()=>{
  const at=Date.now(),gap=at-last,was=hidden;last=at;hidden=!visible();
  if(gap>=(was||hidden?NATIVE_HIDDEN_WAKE_GAP_MS:NATIVE_WAKE_GAP_MS))lost=true;
  if(lost&&!hidden){lost=false;wake('timer');}
 },1_000);
 const online=()=>{last=Date.now();lost=false;wake('online');};
 // A handoff reports `none` first and the network it found a moment later; the host's cut has a
 // quiet window, so the wake belongs to the second report.
 const changed=()=>{const now=link?.type;if(now===undefined||now===kind)return;kind=now;if(now==='none')return;last=Date.now();lost=false;wake('network');};
 win.addEventListener('online',online);
 link?.addEventListener('change',changed);
 return()=>{clearInterval(timer);win.removeEventListener('online',online);link?.removeEventListener('change',changed);};
}

// Linked by hand rather than with AbortSignal.any: the oldest web views we still declare support for do not have it,
// and every request but the liveness probe passes through here.
function joinAbort(first:AbortSignal|undefined,second:AbortSignal){
 if(!first)return {signal:second,release(){}};
 const joined=new AbortController();
 const release=()=>{first.removeEventListener('abort',fromFirst);second.removeEventListener('abort',fromSecond);};
 const fromFirst=()=>{release();joined.abort(first.reason??cancelled());},fromSecond=()=>{release();joined.abort(second.reason??cancelled());};
 if(first.aborted)fromFirst();
 else if(second.aborted)fromSecond();
 else{first.addEventListener('abort',fromFirst,{once:true});second.addEventListener('abort',fromSecond,{once:true});}
 return {signal:joined.signal,release};
}

function abortable<T>(pending:Promise<T>,signal:AbortSignal):Promise<T>{
 return new Promise((resolve,reject)=>{
  const cleanup=()=>signal.removeEventListener('abort',abort),abort=()=>{cleanup();reject(signal.reason??cancelled());};
  signal.addEventListener('abort',abort,{once:true});
  void pending.then(value=>{cleanup();resolve(value);},error=>{cleanup();reject(error);});
  if(signal.aborted)abort();
 });
}

export function bindNativeProvider<T extends object>(provider:T,check:()=>void):T {
 const cleanup=(value:any)=>{try{void Promise.resolve(typeof value==='function'?value():value?.return?.()).catch(()=>{});}catch{}};
 const guarded=(value:any):any=>{
  if(value&&typeof value.then==='function')return value.then((result:any)=>{
   try{check();return guarded(result);}catch(error){cleanup(result);throw error;}
  });
  if(value&&typeof value.next==='function'&&typeof value[Symbol.asyncIterator]==='function'){
   return {[Symbol.asyncIterator](){return this;},async next(...args:unknown[]){try{check();const result=await value.next(...args);check();return result;}catch(error){cleanup(value);throw error;}},return:(...args:unknown[])=>value.return?.(...args)??Promise.resolve({done:true,value:undefined}),throw:(error:unknown)=>value.throw?.(error)??Promise.reject(error)};
  }
  return value;
 };
 return new Proxy(provider,{get(target,key,receiver){
  if(key==='serverUrl'||key==='baseUrl')check();
  const value=Reflect.get(target,key,receiver);
  if(typeof value!=='function')return value;
  return (...args:unknown[])=>{
   if(key==='retire'||key==='unsubscribeForScripts')return Reflect.apply(value,receiver,args);
   check();
   return guarded(Reflect.apply(value,receiver,args));
  };
 }});
}

export class NativeBridge {
 current:NativeStatus={phase:'idle',generation:0,mode:'tor'};
 beforeMutation?:(request:MutationRequest)=>void|Promise<void>;
 observeResponse?:(response:MutationRequest&{status:number;requestBody?:string})=>void;
 private scopes=new Map<string,ScopeEntry>();
 private handles=new Set<NativeHandle>();
 private listeners=new Set<(status:NativeStatus)=>void>();
 private statusRevision=0;
 private pollSequence=0;
 private pollAccepted=0;
 private pausePending=0;
 private pauseIntent=false;
 private hold?:Promise<void>;private holdSpent=false;
 // Ends every wait that belongs to a session the moment that session does.
 private retired=new AbortController();
 private requestedMode:NativeMode='tor';
 constructor(readonly backend:NativeBackend,readonly policy:NativePolicy){}
 private acceptsStatus(status:NativeStatus){
  const mode=status.mode??'tor';
  return mode===this.requestedMode&&Number.isSafeInteger(status.generation)&&status.generation>=this.current.generation&&(status.generation!==this.current.generation||mode===(this.current.mode??'tor'));
 }
 acceptStatus(status:NativeStatus){
  const mode=status.mode??'tor';
  if(!this.acceptsStatus(status))return this.current;
  if(status.generation!==this.current.generation||status.phase!=='ready'){
   for(const handle of this.handles)handle.close();
   this.scopes.clear();this.policy.clear();
   this.retired.abort(retired());this.retired=new AbortController();
  }
  this.current={...status,mode};for(const fn of this.listeners)try{fn(this.current);}catch{}return this.current;
 }
 // The host launches in the mode it last started and keeps it while paused or failed, so a renderer rebuilt after a lock,
 // reset or failed start adopts it; acceptsStatus fences this renderer out until it has asked for that mode.
 async hostMode():Promise<NativeMode>{
  const status:NativeStatus=await this.backend.invoke('native_status');
  return ['ready','bootstrapping','paused','error'].includes(status.phase)?status.mode??'tor':'tor';
 }
 subscribe(fn:(status:NativeStatus)=>void){this.listeners.add(fn);return()=>{this.listeners.delete(fn);};}
 acceptLifecycle(status:NativeStatus){if(!this.acceptsStatus(status))return this.current;++this.statusRevision;return this.acceptStatus(status);}
 async status(){
  const revision=this.statusRevision,poll=++this.pollSequence,status:NativeStatus=await this.backend.invoke('native_status');
  if(revision!==this.statusRevision||poll<this.pollAccepted||!this.acceptsStatus(status))return this.current;
  if(this.pausePending||this.pauseIntent){
   if(status.phase!=='paused')return this.current;
   this.pollAccepted=poll;++this.statusRevision;return this.acceptStatus(status);
  }
  if(status.phase==='ready'&&(this.current.phase!=='ready'||status.generation!==this.current.generation))++this.statusRevision;
  this.pollAccepted=poll;
  return this.acceptStatus(status);
 }
 async start(mode:NativeMode='tor',fresh=false){
  if(mode!=='tor'&&mode!=='direct')throw new Error('Invalid native network mode');
  if(this.pausePending)return this.current;
  const revision=++this.statusRevision;this.pauseIntent=false;
  if(mode!==(this.current.mode??'tor'))this.acceptStatus({...this.current,phase:'paused'});
  this.requestedMode=mode;
  try{
   const status:NativeStatus=await this.backend.invoke('native_start',fresh?{mode,fresh:true}:{mode});
   if(revision!==this.statusRevision||this.pausePending||this.pauseIntent)return this.current;
   if((status.mode??'tor')!==mode){this.acceptStatus({...this.current,phase:'paused'});throw new Error('Native start returned a different network mode');}
   if(status.generation===this.current.generation&&mode!==(this.current.mode??'tor'))throw new Error('Changing native network mode requires a new generation');
   ++this.statusRevision;return this.acceptStatus(status);
  }finally{if(revision===this.statusRevision)++this.statusRevision;}
 }
 async pause(warm=false){
  const revision=++this.statusRevision;this.pauseIntent=true;this.pausePending++;
  this.acceptStatus({...this.current,phase:'paused'});
  try{
   const status=await this.backend.invoke('native_pause',warm?{warm:true}:undefined);
   return revision===this.statusRevision?this.acceptStatus({...status,phase:'paused'}):this.current;
  }finally{if(revision===this.statusRevision)++this.statusRevision;this.pausePending--;}
 }
 private check(generation:number){if(this.current.phase!=='ready'||generation!==this.current.generation)throw retired();}
 sessionGuard(){const generation=this.current.generation;this.check(generation);return ()=>this.check(generation);}
 bindFetch(fetcher:typeof fetch):typeof fetch {const check=this.sessionGuard();return async(input,init)=>{check();const response=await fetcher(input,init);check();return response;};}
 sessionUrl(input:string){this.check(this.current.generation);const url=nativeUrl(input,this.policy.poolOrigin);url.pathname=SESSION_PATH+this.current.generation+url.pathname.replace(/\/$/,'');return url.href;}
 private target(input:string){
  const url=nativeUrl(input,this.policy.poolOrigin);
  if(url.pathname.startsWith(SESSION_PATH)){
   const match=/^\/\.shielded-native-session\/([1-9]\d*)(\/.*)?$/.exec(url.pathname);
   if(!match||!Number.isSafeInteger(Number(match[1])))throw new Error('Invalid native session URL');
   this.check(Number(match[1]));url.pathname=match[2]??'/';
  }
  return url.href;
 }
 private async scope(route:NativeRoute,generation:number,signal?:AbortSignal){
  if(signal?.aborted)throw signal.reason??cancelled();
  this.check(generation);let entry=this.scopes.get(route.key);
  if(!entry){
   const pending=this.backend.invoke('native_scope',{generation,purpose:route.purpose}).then(scope=>{
    try{this.check(generation);if(scope.generation!==generation)throw new Error('Native scope generation mismatch');return scope;}
    catch(error){void this.backend.invoke('native_scope_close',{generation,id:scope.id}).catch(()=>{});throw error;}
   });
   entry={generation,users:0,pending};this.scopes.set(route.key,entry);void pending.catch(()=>{if(this.scopes.get(route.key)===entry)this.scopes.delete(route.key);});
  }
  this.scopes.delete(route.key);this.scopes.set(route.key,entry);entry.users++;
  const owned=entry;let released=false;
  const release=()=>{if(released)return;released=true;owned.users--;if(owned.dispose&&!owned.users)this.closeScope(route.key,owned);this.trimScopes();};
  try{return {scope:await (signal?abortable(entry.pending,signal):entry.pending),release};}
  catch(error){release();if(signal?.aborted&&!owned.users)this.closeScope(route.key,owned);throw error;}
 }
 private closeScope(key:string,entry:ScopeEntry){if(this.scopes.get(key)===entry)this.scopes.delete(key);void entry.pending.then(scope=>this.backend.invoke('native_scope_close',{generation:scope.generation,id:scope.id})).catch(()=>{});}
 private trimScopes(){for(const [key,entry] of this.scopes){if(this.scopes.size<=512)break;if(!entry.users)this.closeScope(key,entry);}}
 private async request(url:string,method:string,headers:[string,string][],body:Uint8Array|undefined,requestId:string,explicit?:NativeRoute,signal?:AbortSignal):Promise<{request:NativeRequest;release:()=>void}>{
  const generation=this.current.generation,bodyText=body&&new TextDecoder('utf-8',{fatal:true}).decode(body);
  const route=explicit??this.policy.classify(url,method,bodyText);
  // Ahead of the scope lease, so a cooling-off period holds no native circuit open.
  const ending=joinAbort(signal,this.retired.signal);
  try{
   if(!route.probe)await awaitRateLimit(url,ending.signal);
   await this.awaitOnline(route,ending.signal);
  }finally{ending.release();}
  if(signal?.aborted)throw signal.reason??cancelled();
  const lease=await this.scope(route,generation,signal);
  try{this.check(generation);return {request:{generation,requestId,scope:lease.scope.id,url,method,headers,...(body?.length?{bodyBase64:encode64(body)}:{})},release:lease.release};}catch(error){lease.release();throw error;}
 }
 // Requests that wait through an outage are what marks every one of Arti's guards as down. Some
 // systems report "offline" wrongly, so this holds for a bounded time, never again on the same
 // report, never for the check that would report the connection dead, and never in direct mode.
 private awaitOnline(route:NativeRoute,signal?:AbortSignal){
  if(this.holdSpent||route.probe||(this.current.mode??'tor')==='direct')return;
  if(globalThis.navigator?.onLine!==false||signal?.aborted)return;
  // One wait for all: requests that each give up earlier would otherwise start it again for ever.
  this.hold??=new Promise<void>(resolve=>{
   const done=()=>{clearTimeout(timer);globalThis.removeEventListener('online',done);this.hold=undefined;resolve();};
   const timer=setTimeout(()=>{this.spendHold();done();},NATIVE_ONLINE_HOLD_MS);
   globalThis.addEventListener('online',done);
  });
  return signal?abortable(this.hold,signal):this.hold;
 }
 private spendHold(){
  if(this.holdSpent)return;
  this.holdSpent=true;
  const believe=()=>{this.holdSpent=false;globalThis.removeEventListener('online',believe);globalThis.removeEventListener('offline',believe);};
  globalThis.addEventListener('online',believe);globalThis.addEventListener('offline',believe);
 }
 private cancel(generation:number,id:string){void this.backend.invoke('native_cancel',{generation,id}).catch(()=>{});}
 async release(route:NativeRoute){const entry=this.scopes.get(route.key);if(!entry)return;entry.dispose=true;if(!entry.users)this.closeScope(route.key,entry);}
 async fetch(input:RequestInfo|URL,init?:RequestInit,explicit?:NativeRoute):Promise<Response>{
  const url=this.target(input instanceof Request?input.url:String(input));
  const request=new Request(url,input instanceof Request?new Request(input,init):init),id=crypto.randomUUID(),generation=this.current.generation;
  if(request.signal.aborted)throw request.signal.reason??cancelled();
  let dispatched=false;const abort=()=>{if(dispatched)this.cancel(generation,id);};request.signal.addEventListener('abort',abort,{once:true});let release:(()=>void)|undefined,oneShot:NativeRoute|undefined;
  try{
   const bytes=request.body?new Uint8Array(await request.arrayBuffer()):undefined,body=bytes&&new TextDecoder('utf-8',{fatal:true}).decode(bytes);
   const target=new URL(url);
   if(!explicit&&request.method==='GET'&&target.origin===this.policy.poolOrigin&&target.pathname==='/api/rollup/status')oneShot={...this.policy.classify(url,request.method),key:'pool-status:'+id};
   const prepared=await this.request(url,request.method,[...request.headers],bytes,id,explicit??oneShot,request.signal),native=prepared.request;release=prepared.release;
   if(request.signal.aborted)throw request.signal.reason??cancelled();
   if(request.method!=='GET'&&request.method!=='HEAD')await this.beforeMutation?.({url,method:request.method,body});
   this.check(generation);if(request.signal.aborted)throw request.signal.reason??cancelled();
   const response=await new Promise<any>((resolve,reject)=>{
    const stopped=()=>reject(request.signal.reason??cancelled());request.signal.addEventListener('abort',stopped,{once:true});
    if(request.signal.aborted){stopped();return;}
    dispatched=true;void this.backend.invoke('native_http',{request:native}).then(resolve,reject).finally(()=>request.signal.removeEventListener('abort',stopped));
   });
   this.check(generation);if(response.generation!==generation)throw new Error('Native response generation mismatch');
   if(request.signal.aborted)throw request.signal.reason??cancelled();
   const responseBytes=decode64(response.bodyBase64??''),responseBody=new TextDecoder().decode(responseBytes);
   if(response.status>=200&&response.status<300&&request.method==='POST'&&new URL(url).pathname==='/v1/indexer/script/subscribe'){
    const sent=JSON.parse(body!),received=JSON.parse(responseBody);this.policy.subscription(received.subscriptionId,sent.scripts[0],new URL(url).origin);
   }
   if(response.status>=200&&response.status<300&&request.method==='POST'&&new URL(url).pathname==='/v1/indexer/script/unsubscribe')this.policy.forgetSubscription(JSON.parse(body!).subscriptionId,new URL(url).origin);
   this.observeResponse?.({url,method:request.method,status:response.status,body:responseBody,requestBody:body});
   const answer=new Response([101,204,205,304].includes(response.status)||request.method==='HEAD'?null:responseBytes,{status:response.status,statusText:response.statusText??'',headers:response.headers});
   // The pool's own admission limit keeps a sharper cooldown that leaves status reads open, so only an edge limit holds the whole origin back.
   // A probe is exempt from waiting a cooldown out, so it must be exempt from arming one: it is the only request that can walk into one and push its deadline out again.
   if(response.status===429&&!explicit?.probe&&!admissionLimited(responseBody))reportRateLimit(url,answer.headers.get('Retry-After'));
   return answer;
  }finally{request.signal.removeEventListener('abort',abort);release?.();if(oneShot)await this.release(oneShot);}
 }
 open(command:'native_stream'|'native_socket',input:string,receive:(event:NativeEvent)=>void,explicit?:NativeRoute):NativeHandle {
  const url=this.target(input),id=crypto.randomUUID(),generation=this.current.generation;
  let closed=false,dispatched=false,remote:string|undefined,release:(()=>void)|undefined;
  // Owned by the handle, so closing while a cooldown holds the open ends the wait instead of
  // leaving it to take and drop a scope a minute later.
  const stopping=new AbortController();
  const finish=()=>{if(closed)return;closed=true;stopping.abort(cancelled());this.handles.delete(handle);if(dispatched){this.cancel(generation,id);if(remote&&remote!==id)this.cancel(generation,remote);}release?.();};
  const channel=this.backend.channel(event=>{
   if(closed||event.generation!==generation||this.current.phase!=='ready'||this.current.generation!==generation||remote&&event.id!==remote)return;
   if(event.type==='open'&&event.status===429&&!explicit?.probe)reportRateLimit(url,event.retryAfter);
   remote??=event.id;try{receive(event);}catch{finish();}finally{
    if(!closed&&event.type==='data'&&Number.isSafeInteger(event.sequence)&&event.sequence!>0)void this.backend.invoke('native_stream_ack',{generation,id:event.id,sequence:event.sequence}).catch(()=>{if(!closed){receive({id:event.id,generation,type:'error',error:'Native stream acknowledgement failed'});finish();}});
    if(event.type==='close'||event.type==='error')finish();
   }
  });
  const handle:NativeHandle={id,ready:Promise.resolve(),close:finish,send:data=>{
   this.check(generation);if(closed||!remote)throw new Error('Native socket is not open');
   void this.backend.invoke('native_socket_send',{generation,id:remote,data}).catch(error=>{if(!closed){receive({id:remote!,generation,type:'error',error:String(error)});finish();}});
  }};
  this.handles.add(handle);
  handle.ready=(async()=>{
   try{
    const prepared=await this.request(url,'GET',command==='native_stream'?[['Accept','text/event-stream']]:[],undefined,id,explicit,stopping.signal);release=prepared.release;if(closed){release();return;}
    dispatched=true;const opened=await this.backend.invoke(command,{request:prepared.request,channel});
    if(closed||this.current.generation!==generation||this.current.phase!=='ready'){this.cancel(generation,opened.id);return;}
    if(opened.generation!==generation||remote&&remote!==opened.id)throw new Error('Native stream generation or identifier mismatch');remote=opened.id;
   }catch(error){if(!closed){receive({id:remote??id,generation,type:'error',error:error instanceof Error?error.message:String(error)});finish();}}
  })();
  return handle;
 }
}

export interface SseMessage {type:string;data:string;lastEventId:string}
export class SseDecoder {
 private decoder=new TextDecoder();private text='';private data:string[]=[];private dataLength=0;private event='';private lastEventId='';
 push(bytes:Uint8Array):SseMessage[]{
  this.text+=this.decoder.decode(bytes,{stream:true});if(this.text.length>4*1024*1024)throw new Error('Native SSE frame exceeds its limit');
  const messages:SseMessage[]=[];
  for(;;){
   const index=this.text.search(/[\r\n]/);if(index<0||this.text[index]==='\r'&&index===this.text.length-1)break;
   const line=this.text.slice(0,index),width=this.text[index]==='\r'&&this.text[index+1]==='\n'?2:1;this.text=this.text.slice(index+width);
   if(!line){if(this.data.length)messages.push({type:this.event||'message',data:this.data.join('\n'),lastEventId:this.lastEventId});this.data=[];this.dataLength=0;this.event='';continue;}
   if(line[0]===':')continue;
   const colon=line.indexOf(':'),name=colon<0?line:line.slice(0,colon),raw=colon<0?'':line.slice(colon+1),value=raw.startsWith(' ')?raw.slice(1):raw;
   if(name==='data'){this.data.push(value);this.dataLength+=value.length+1;}else if(name==='event')this.event=value;else if(name==='id'&&!value.includes('\0'))this.lastEventId=value;
   if(this.dataLength>4*1024*1024)throw new Error('Native SSE event exceeds its limit');
  }
  return messages;
 }
}
