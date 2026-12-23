import {Channel,invoke} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import {CachingOperatorProvider,ESPLORA_URL,RestArkProvider,RestIndexerProvider,type EventSourceFactory,type NetworkName,type OnchainProvider} from '@arkade-os/sdk';
import type {SwapClientConfig} from '@arkade-os/swap';
import {attesting} from '@arkade-os/swap/advanced';
import {nostrCardFetcher,nostrRfqTransport} from '@arkade-os/swap/nostr';
import {SimplePool} from 'nostr-tools';
import {PRIVATE_ONCHAIN_POLL_MS,markPrivateFetch} from '../shielded/network-privacy.ts';
import {beforeNativeMutation,observeNativeResponse} from './mutations.ts';
import {createNativeOperationScope,NativePolicy,nativeUrl,type NativePurpose,type NativeRoute} from './policy.ts';
import {IsolatedIndexerProvider,IsolatedOnchainProvider} from './providers.ts';
import {NativeBridge,bindNativeProvider,type NativeEvent,type NativeStatus,type NativeMode} from './transport.ts';
import {NativeEventSource,NativeWebSocket} from './streams.ts';

export type {NativeStatus,NativeMode} from './transport.ts';
export {BUNDLED_PROVING_DIGESTS,bundledProvingFetch} from './proving-files.ts';
declare global {var __SHIELDED_NATIVE__:{version:1;poolOrigin:string}|undefined;}
let bridge:NativeBridge|undefined,installed=false;
const indexers=new Set<IsolatedIndexerProvider>(),pools=new Set<SimplePool>();
export const isNativeHost=()=>globalThis.__SHIELDED_NATIVE__?.version===1&&typeof globalThis.__SHIELDED_NATIVE__.poolOrigin==='string';
function connection(){
 if(!isNativeHost())throw new Error('This network transport requires the native Shielded host');
 if(!bridge){
  bridge=new NativeBridge({invoke:(command,args)=>invoke(command,args),channel:receive=>new Channel<NativeEvent>(receive)},new NativePolicy(globalThis.__SHIELDED_NATIVE__!.poolOrigin));
  bridge.beforeMutation=beforeNativeMutation;bridge.observeResponse=observeNativeResponse;
  const owned=bridge;void listen<NativeStatus>('shielded-native-lifecycle',event=>owned.acceptLifecycle(event.payload)).catch(()=>{});
  let generation=0;
  bridge.subscribe(status=>{if(status.generation!==generation||status.phase!=='ready'){for(const provider of indexers)provider.retire();indexers.clear();for(const pool of pools)pool.destroy();pools.clear();}generation=status.generation;});
 }
 return bridge;
}
export const nativeFetch:typeof fetch=markPrivateFetch((input,init)=>connection().fetch(input,init));
export const nativeSessionFetch=(fetcher:typeof fetch=nativeFetch):typeof fetch=>markPrivateFetch(connection().bindFetch(fetcher));
export const nativeSessionUrl=(url:string)=>connection().sessionUrl(url);
export const nativeSessionGuard=()=>connection().sessionGuard();
function scopedFetch(purpose:NativePurpose):typeof fetch {
 return markPrivateFetch((input,init)=>{
  const b=connection(),url=nativeUrl(input instanceof Request?input.url:String(input),b.policy.poolOrigin);
  const route=b.policy.explicit(url.href,purpose,crypto.randomUUID());return b.fetch(input,init,route).finally(()=>b.release(route));
 });
}
export function nativeOperationFetch(purpose:NativePurpose,identity=crypto.randomUUID(),signal:AbortSignal):typeof fetch {
 const b=connection(),scope=createNativeOperationScope(route=>b.release(route)),close=()=>scope.close();
 if(signal.aborted)close();else signal.addEventListener('abort',close,{once:true});
 return markPrivateFetch((input,init)=>{
  if(signal.aborted)throw signal.reason??new Error('Native operation scope is closed');
  const url=nativeUrl(input instanceof Request?input.url:String(input),b.policy.poolOrigin);
  const route=b.policy.explicit(url.href,purpose,identity+'|'+url.origin);
  scope.track(route);
  return b.fetch(input,init,route);
 });
}
export const nativeLnurlFetch:typeof fetch=scopedFetch('lnurl');
export const nativeClaimFetch:typeof fetch=scopedFetch('pool-sync');
export const nativeReleaseFetch:typeof fetch=scopedFetch('release');
export const nativeNetwork={
 status:():Promise<NativeStatus>=>connection().status(),start:(mode:NativeMode='tor',fresh=false):Promise<NativeStatus>=>connection().start(mode,fresh),pause:(warm=false):Promise<NativeStatus>=>connection().pause(warm),
 hostMode:():Promise<NativeMode>=>connection().hostMode(),
 subscribe:(fn:(status:NativeStatus)=>void)=>connection().subscribe(fn),
 async check(signal:AbortSignal):Promise<void>{
  const b=connection(),current=b.sessionGuard(),url=b.policy.poolOrigin+'/api/rollup/status',route={...b.policy.classify(url,'GET'),key:'tor-health:'+crypto.randomUUID(),probe:true as const};
  try{const answer=await b.fetch(url,{cache:'no-store',credentials:'omit',redirect:'error',signal},route);current();if(!answer.ok)throw new Error(`The pool answered ${answer.status}.`);}
  finally{await b.release(route);}
 },
};
export function installNativeTransport():void {
 if(installed)return;const b=connection();installed=true;
 Object.defineProperty(globalThis,'fetch',{value:nativeFetch,writable:false,configurable:false});
 Object.defineProperty(globalThis,'EventSource',{value:class extends NativeEventSource {constructor(url:string|URL){super(String(url),b);}},writable:false,configurable:false});
 Object.defineProperty(globalThis,'WebSocket',{value:class extends NativeWebSocket {constructor(url:string|URL,protocols?:string|string[]){super(String(url),b,undefined,protocols);}},writable:false,configurable:false});
 Object.defineProperty(globalThis,'XMLHttpRequest',{value:class {constructor(){throw new Error('Native networking does not permit XMLHttpRequest');}},writable:false,configurable:false});
  for(const name of ['RTCPeerConnection','webkitRTCPeerConnection'])if(name in globalThis)Object.defineProperty(globalThis,name,{value:class {constructor(){throw new Error('Native networking does not permit WebRTC');}},writable:false,configurable:false});
}
export function nativeWalletProviders(arkUrl:string,indexerUrl:string){
 const b=connection(),check=b.sessionGuard();b.policy.registerArk(arkUrl,indexerUrl);
 const eventSource:EventSourceFactory=url=>{check();return new NativeEventSource(url,b);};
 const indexerSessionUrl=b.sessionUrl(indexerUrl),base=bindNativeProvider(new RestIndexerProvider(indexerSessionUrl,{eventSource}),check),indexerProvider=new IsolatedIndexerProvider(indexerSessionUrl,eventSource,base);indexers.add(indexerProvider);
 const operator=new RestArkProvider(b.sessionUrl(arkUrl),{eventSource});
 // A zero TTL shares only the in-flight info request made by the wallet and its companion.
 return {arkProvider:bindNativeProvider(new CachingOperatorProvider(operator,0),check),indexerProvider:bindNativeProvider(indexerProvider,check),onchainProvider:(network:NetworkName):OnchainProvider=>{
  check();const url=ESPLORA_URL[network];b.policy.registerEsplora(url);return bindNativeProvider(new IsolatedOnchainProvider(b.sessionUrl(url),PRIVATE_ONCHAIN_POLL_MS),check);
 }};
}
function poolFor(purpose:'swap'|'discovery',check:()=>void){
 check();const b=connection(),identity=crypto.randomUUID(),routes=new Map<string,ReturnType<NativePolicy['explicit']>>();
 const Socket=class extends NativeWebSocket {constructor(url:string|URL,protocols?:string|string[]){check();const address=nativeUrl(String(url)),route=b.policy.explicit(address.href,purpose,identity+'|'+address.origin);routes.set(route.key,route);super(address.href,b,route,protocols);}};
 // Opening a relay socket over Tor is a new circuit, which outlasts the library's 3 s; a relay that never answers then holds the quote for this long, which a solver listing one relay cannot hit.
 const pool=new SimplePool({enablePing:true,maxWaitForConnection:30_000,websocketImplementation:Socket} as ConstructorParameters<typeof SimplePool>[0]),destroy=pool.destroy.bind(pool);
 pool.destroy=()=>{destroy();pools.delete(pool);for(const route of routes.values())void b.release(route);routes.clear();};pools.add(pool);return pool;
}
export function nativeSwapConfig():Pick<SwapClientConfig,'fetchImpl'|'discovery'|'transportFor'> {
 const b=connection(),check=b.sessionGuard(),discoveryPool=poolFor('discovery',check),cards=nostrCardFetcher({pool:discoveryPool});
 return {fetchImpl:markPrivateFetch(b.bindFetch(scopedFetch('swap'))),discovery:{fetchImpl:markPrivateFetch(b.bindFetch(scopedFetch('discovery'))),transportCards:bindNativeProvider(cards,check)},transportFor:rendezvous=>{
  check();const pool=poolFor('swap',check),transport=attesting(nostrRfqTransport({relays:[...rendezvous.relays],solverPubkey:rendezvous.solverPubkey,pool}),rendezvous.solverPubkey),close=transport.close.bind(transport);
  transport.close=()=>{try{return close();}finally{pool.destroy();pools.delete(pool);}};return transport;
 }};
}
