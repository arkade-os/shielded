import {EXECUTOR_BASE,permitsExecutor} from '../shielded/network-privacy.ts';
import {sha256} from '@noble/hashes/sha2.js';
import {bytesToHex} from '@noble/hashes/utils.js';

export type NativePurpose='public'|'pool-sync'|'pool-operation'|'indexer'|'ark'|'esplora'|'swap'|'lnurl'|'assets'|'discovery'|'release';
/** `probe` marks a liveness check: it carries its own short deadline, so a rate-limit cooldown must not hold it and report the circuit dead. */
export interface NativeRoute {purpose:NativePurpose;key:string;probe?:true}
export function createNativeOperationScope(release:(route:NativeRoute)=>void|Promise<void>){
 const routes=new Map<string,NativeRoute>();let closed=false;
 return {
  track(route:NativeRoute){if(closed)throw new Error('Native operation scope is closed');routes.set(route.key,route);},
  close(){
   if(closed)return;
   closed=true;
   const owned=[...routes.values()];routes.clear();
   for(const route of owned)void Promise.resolve(release(route)).catch(()=>{});
  },
 };
}
const digest=(value:string)=>bytesToHex(sha256(new TextEncoder().encode(value)));
const object=(body?:string):Record<string,unknown>=>{try{const value=JSON.parse(body??'{}');if(value&&typeof value==='object'&&!Array.isArray(value))return value;}catch{}throw new Error('Native request requires an object body');};
export function nativeUrl(input:string,origin?:string):URL {
 const url=new URL(input,origin);
 if(!['https:','wss:'].includes(url.protocol)||url.username||url.password||url.hash)throw new Error('Native networking requires a credential-free HTTPS or WSS URL');
 return url;
}
const route=(purpose:NativePurpose,identity:string):NativeRoute=>({purpose,key:purpose+':'+digest(identity)});
/** A read of a spend may ask the pool to hold it; no other query reaches a spend's routes. */
const holdOnly=(params:URLSearchParams,read:boolean)=>{const all=[...params];return !all.length||read&&all.length===1&&all[0]![0]==='wait'&&/^[0-9]{1,2}$/.test(all[0]![1]!);};
export class NativePolicy {
 readonly poolOrigin:string;
 private arks=new Set<string>();
 private indexers=new Set<string>();
 private esploras=new Set<string>();
 private lnurls=new Set<string>();
 private subscriptions=new Map<string,NativeRoute>();
 constructor(pool:string){this.poolOrigin=nativeUrl(pool).origin;}
 registerArk(ark:string,indexer:string){this.arks.add(nativeUrl(ark).origin);this.indexers.add(nativeUrl(indexer).origin);}
 registerEsplora(base:string){this.esploras.add(nativeUrl(base).href.replace(/\/$/,''));}
 registerLnurl(base:string){this.lnurls.add(nativeUrl(base).origin);}
 /** Whether a request may carry the wallet's Authorization header: only the registered Lightning address service's own address routes read one, never a pay request or its callback. */
 authorizes(input:string):boolean {try{const url=nativeUrl(input);return this.lnurls.has(url.origin)&&/^\/lnurl\/address(\/|$)/.test(url.pathname);}catch{return false;}}
 subscription(id:string,script:string,origin:string){
  if(!id||!script)throw new Error('Invalid native subscription');
  const key=origin+'|'+id,next=route('indexer',origin+'|script|'+script),previous=this.subscriptions.get(key);
  if(previous&&previous.key!==next.key)throw new Error('The indexer reused a subscription identifier for another script');
  this.subscriptions.set(key,next);
 }
 forgetSubscription(id:string,origin:string){this.subscriptions.delete(origin+'|'+id);}
 clear(){this.subscriptions.clear();}
 explicit(input:string,purpose:NativePurpose,identity:string):NativeRoute {nativeUrl(input,this.poolOrigin);return route(purpose,identity);}
 classify(input:string,method='GET',body?:string):NativeRoute {
  const url=nativeUrl(input,this.poolOrigin),path=decodeURIComponent(url.pathname),origin=url.origin,m=method.toUpperCase();
  if(path.includes('%')||/[\\\u0000-\u001f]/.test(path))throw new Error('Invalid encoded native route');
  // Metadata stays pinned to Mutinynet, matching the Rust route allowlist.
  if(m==='GET'&&url.href==='https://shielded.mutinynet.arkade.sh/api/native/releases')return route('release',url.href);
  if(origin===this.poolOrigin&&path.startsWith('/api/rollup/')){
   const suffix=path.slice('/api/rollup'.length);
   if(m==='GET'&&/^\/(status|assets|archives|times)$/.test(suffix))return route('public',origin+suffix);
   if(m==='GET'&&/^\/(batches|scan|checkpoints\/\d+\/\d+)$/.test(suffix))return route('pool-sync',origin);
   if(m==='GET'&&/^\/proving\/epoch-(spend|join)\.(wasm|zkey)$/.test(suffix))return route('assets',origin);
   if(m==='POST'&&suffix==='/spends'){const id=object(body).id;if(typeof id!=='string'||!id)throw new Error('A native spend needs its durable id');return route('pool-operation',origin+'|'+id);}
   const spend=/^\/spends\/([^/]+)(\/sign)?$/.exec(suffix);
   if(spend&&((m==='GET'&&!spend[2])||(m==='POST'&&spend[2]))&&holdOnly(url.searchParams,!spend[2]))return route('pool-operation',origin+'|'+spend[1]);
   if(m==='POST'&&suffix==='/assets')return route('pool-operation',origin+'|asset|'+digest(body??''));
   if(m==='GET'&&suffix==='/solver-registry')return route('discovery',origin+suffix);
   if(m==='POST'&&suffix==='/rendezvous')return route('swap',origin+suffix+'|'+digest(body??''));
  }
  if(this.indexers.has(origin)&&path.startsWith('/v1/indexer/')){
   if(m==='GET'&&(path==='/v1/indexer/virtualTxs'||path==='/v1/indexer/utxos')){
    const tx=path.endsWith('/virtualTxs'),name=tx?'txids':'outpoints',params=url.searchParams,item=params.get(name);
    if(!item||params.getAll(name).length!==1)throw new Error('Native indexer reads require exactly one item');
    for(const [key,value] of params)if(key!==name&&(!['page.index','page.size'].includes(key)||params.getAll(key).length!==1||!/^\d+$/.test(value)))throw new Error('Invalid native indexer pagination');
    if(tx&&/^[0-9a-f]{64}$/.test(item))return route('indexer',origin+'/v1/indexer/virtualTx/'+item);
    if(!tx&&/^[0-9a-f]{64}:\d+$/.test(item)&&Number(item.slice(65))<=0xffffffff)return route('indexer',origin+'|utxo|'+item);
    throw new Error('Invalid native transaction or outpoint');
   }
   if(m==='GET'&&path==='/v1/indexer/vtxos'){
    const scripts=url.searchParams.getAll('scripts'),outpoints=url.searchParams.getAll('outpoints');
    if(scripts.length+outpoints.length!==1)throw new Error('Native indexer reads require exactly one item; grouped reads are forbidden');
    return route('indexer',origin+(scripts.length?'|script|':'|outpoint|')+(scripts[0]??outpoints[0]));
   }
   if(m==='POST'&&path==='/v1/indexer/script/subscribe'){
    const data=object(body),scripts=data.scripts;
    if(!Array.isArray(scripts)||scripts.length!==1||typeof scripts[0]!=='string'||data.subscriptionId)throw new Error('Native subscriptions require one script and a fresh server identifier');
    return route('indexer',origin+'|script|'+scripts[0]);
   }
   const subscription=/^\/v1\/indexer\/script\/subscription\/([^/]+)$/.exec(path);
   if(subscription&&m==='GET')return this.knownSubscription(subscription[1]!,origin);
   if(m==='POST'&&path==='/v1/indexer/script/unsubscribe'){const data=object(body);if(typeof data.subscriptionId==='string')return this.knownSubscription(data.subscriptionId,origin);}
   if(m==='GET'&&/^\/v1\/indexer\/virtualTx\/[0-9a-f]{64}$/.test(path))return route('indexer',origin+path);
   if(m==='GET'&&/^\/v1\/indexer\/(batch\/[0-9a-f]{64}\/\d+\/(tree(?:\/leaves)?|sweepTxs)|commitmentTx\/[0-9a-f]{64}(?:\/(connectors|forfeitTxs))?|vtxo\/[0-9a-f]{64}\/\d+\/chain|asset\/[^/]+)$/.test(path))return route('indexer',origin+path);
  }
  if(origin===EXECUTOR_BASE&&permitsExecutor(url,m))return m==='GET'?route('public',url.href):route('ark',url.href+'|'+digest(body??''));
  if(this.arks.has(origin)){
   if(m==='GET'&&path==='/v1/info')return route('public',origin+path);
   if(m==='GET'&&path==='/v1/batch/events')return route('ark',origin+'|topics|'+url.search);
   if(m==='POST'&&url.href===origin+'/v1/tx/onchain/cosign')return route('ark',origin+path+'|'+digest(body??''));
   if(m==='POST'&&/^\/v1\/(tx\/(submit|finalize|pending)|batch\/(registerIntent|deleteIntent|ack|tree\/submitNonces|tree\/submitSignatures|submitForfeitTxs))$/.test(path))return route('ark',origin+path+'|'+digest(body??''));
  }
  if(this.lnurls.has(origin)){
   if(path==='/lnurl/address'&&(m==='GET'||m==='POST'))return route('lnurl',origin+'|address');
   const owned=/^\/lnurl\/address\/([^/]+)(\/arkade)?$/.exec(path);
   if(owned&&m===(owned[2]?'POST':'PATCH'))return route('lnurl',origin+'|address|'+owned[1]);
   // Paying an address on this service: its pay request and callback, never a host a payee names.
   const pay=/^\/(?:\.well-known\/lnurlp|lnurl)\/([^/]+)(?:\/callback)?$/.exec(path);
   if(m==='GET'&&pay&&pay[1]!=='address')return route('lnurl',origin+'|pay|'+pay[1]);
  }
  for(const base of this.esploras){
   if(!url.href.startsWith(base+'/'))continue;
   const suffix=path.slice(new URL(base).pathname.replace(/\/$/,'').length);
   if(m==='GET'&&/^\/(fee-estimates|v1\/fees\/recommended|blocks|v1\/blocks)$/.test(suffix))return route('public',base+suffix);
   const address=/^\/address\/([^/]+)(?:\/(utxo|txs))?$/.exec(suffix);
   if(m==='GET'&&address)return route('esplora',base+'|address|'+address[1]);
   const tx=/^\/tx\/([0-9a-f]{64})(?:\/(hex|status|outspends|outspend\/\d+))?$/.exec(suffix);
   if(m==='GET'&&tx)return route('esplora',base+'|tx|'+tx[1]);
   if(m==='POST'&&/^\/(tx|txs\/package)$/.test(suffix))return route('esplora',base+'|broadcast|'+digest(body??''));
  }
  throw new Error('Native network route is not approved: '+m+' '+origin+path);
 }
 private knownSubscription(id:string,origin:string){const found=this.subscriptions.get(origin+'|'+id);if(!found)throw new Error('Unknown native subscription');return found;}
}
