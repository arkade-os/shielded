import {DefaultVtxo,deriveDescriptorLeafCompressedPubKey,networkFromArkadeInfo,parseHDDescriptor,timelockToSequence,type Identity,type Wallet} from '@arkade-os/sdk';
import {LnurlError,createLnurlClient,type FetchImpl} from '@arkade-os/lnurl-client';
import {deriveSessionTokenForIdentity} from '@arkade-os/lnurl-client/arkade';
import {HDKey} from '@scure/bip32';
import {hex} from '@scure/base';
import {LNURL_BASE} from './lightning.ts';
import {isSealedFetch} from './network-privacy.ts';

interface ReceiveBranch {descriptor:string;serverPubKey:string;hrp:'ark'|'tark';exitDelay:{type:'seconds'|'blocks';value:number}}
export interface LnurlPayout {id:string;descriptor:string;address:string;script:string}
export interface PaymentMethod {type:string;destination:string}
export interface LnurlReceiver {handle:string;domain:string;lightningAddress:string|undefined;lnurl:string;status:string;nameless?:boolean;sessionLnurl?:string;paymentMethods?:PaymentMethod[]}
export interface PrivateReceiveState {on:boolean;pending:boolean;refused:boolean;withdrawing:boolean;listed:'own'|'foreign'|null}
type ReceiveMaintenance='poll'|'listener';
export type UnifiedReceiveStage='Reading your saved receiver'|'Checking the Lightning address service'|'Registering your unified address'|'Restoring payout watches'|'Binding your payment routes'|'Unified address ready';
export interface LnurlReceiveJournal {
 getReceiveState<T>(owner:string,pool:string,key:string):Promise<T|undefined>;
 saveReceiveState(owner:string,pool:string,key:string,state:unknown):Promise<void>;
}
interface Destination extends LnurlPayout {index:number;claimPublicKey:string;params?:{pubKey:string;serverPubKey:string;csvTimelock:string}}
// withdraw: a methods:[] bind is owed to the service and stays owed until a listing shows the method gone.
// methodsPending: switched on, not live until a listing echoes the address. methodsRefused: the service did not keep it, so consent was dropped and whatever stays listed is withdrawn.
// recovering: the 400-address search is owed. A number is the next index to read; any truthy value means owed, so an older version reads it as owed work.
interface ServerState {receivers:LnurlReceiver[];pending?:string;current?:string;boundAt?:number;refused?:true;migrated?:true;recovering?:true|number;methods?:true;methodsPending?:true;methodsRefused?:true;withdraw?:true}
interface ReceiveState {v:1;next:number;payouts:Destination[];servers:Record<string,ServerState>}
interface LegacyState {v:1;receivers:LnurlReceiver[];pending?:string;payouts:LnurlPayout[]}
export const WATCH_STARTUP_GRACE_MS=5_000;
export const CLOSE_WRITE_GRACE_MS=1_500;
export interface LnurlReceiveConfig {
 identity:Identity;companion:Wallet;journal:LnurlReceiveJournal;owner:string;pool:string;baseUrl?:string;domain?:string;fetch?:FetchImpl;fetchFor?:(signal:AbortSignal)=>FetchImpl;operator?:{serverPubKey:string;exitDelay:{type:'seconds'|'blocks';value:number}};now?:()=>number;
 signal?:AbortSignal;
  onStage?:(stage:UnifiedReceiveStage)=>void;
 onPayouts?:(payouts:LnurlPayout[],signal:AbortSignal)=>Promise<void>;
 onPayoutError?:(error:unknown,revision:number)=>void;
 onPayoutReady?:(revision:number)=>void;
 watchStartupGraceMs?:number;
 shieldedAddress?:()=>string;
 /** Defaults to whether the fetch this service uses is sealed. */
 sealed?:boolean;
}
// Each idle rotation leaves one unused index, so daily keeps a year of idle rotations inside RECOVERY_GAP.
export const ROTATE_AFTER_MS=24*60*60_000,CHECK_EVERY_MS=10*60_000,RECOVERY_GAP=400,RECOVERY_BATCH=20;
export const HD_REFUSED='This Lightning address is still in HD receive mode, and its service cannot switch it to a private static address until the service is updated. Earlier payouts stay watched; the wallet retries automatically.';
export const METHODS_REFUSED='The service for this Lightning address did not keep the private receive address, so payers are not offered it. The wallet stops sending it until Shielded opens again.';
export const METHODS_NOT_WITHDRAWN='The service for this Lightning address still lists the private receive address after it was withdrawn, so payers may still be offered it. The wallet keeps asking the service to remove it and retries automatically.';
export const SEALED_RECOVERY='With private networking on, this wallet does not search for Lightning address payouts made before it was opened in this browser: that takes hundreds of private requests. To recover them, turn private networking off and open the wallet again.';
/** A method still listed after its withdrawal outranks a refusal: payers may still be offered it. */
export const privateReceiveNotice=({refused,withdrawing,listed}:PrivateReceiveState)=>withdrawing&&listed!==null?METHODS_NOT_WITHDRAWN:refused?METHODS_REFUSED:'';
const SCAN_BATCH=50,STATE_POOL='lnurl-receive',STATE_KEY='state-v1';
const TESTNET_BIP32={public:0x043587cf,private:0x04358394};
const failedContractWatches=new WeakMap<Wallet,Set<string>>();
const indexOf=(index:number)=>{if(!Number.isSafeInteger(index)||index<0||index>=0x80000000)throw new Error('Invalid Lightning receive index');return index;};

export function receiveBranch(accountDescriptor:string,params:Omit<ReceiveBranch,'descriptor'>){
 const parsed=parseHDDescriptor(accountDescriptor);
 if(!parsed||!accountDescriptor.endsWith('/*)')||!/^(xpub|tpub)/.test(parsed.xpub))throw new Error('Private Lightning receive requires a public HD account template');
 const testnet=parsed.xpub.startsWith('tpub');
 if((params.hrp==='tark')!==testnet)throw new Error('HD receive descriptor network mismatch');
 const node=HDKey.fromExtendedKey(parsed.xpub,testnet?TESTNET_BIP32:undefined);
 if(node.depth!==parsed.basePath.split('/').length)throw new Error('Invalid HD receive account origin');
 const branch=node.derive('m/2/7');
 if(branch.depth<4||Number(parsed.derivationPath.split('/')[0])===2)throw new Error('HD receive requires a dedicated branch below the account');
 const base=parsed.basePath.split('/').map(part=>`${Number(part.replace(/['hH]$/,''))}${/['hH]$/.test(part)?"'":''}`).join('/'),fingerprint=parsed.fingerprint.toLowerCase();
 const hd:ReceiveBranch={descriptor:`tr([${fingerprint}/${base}/2/7]${branch.publicExtendedKey}/*)`,serverPubKey:params.serverPubKey.toLowerCase(),hrp:params.hrp,exitDelay:{...params.exitDelay}};
 const signingDescriptor=(index:number)=>`tr([${fingerprint}/${base}]${parsed.xpub}/2/7/${indexOf(index)})`;
 const units=hd.exitDelay.type==='seconds'?hd.exitDelay.value/512:hd.exitDelay.value;
 if(!/^[0-9a-f]{64}$/.test(hd.serverPubKey)||!['ark','tark'].includes(hd.hrp)||!['seconds','blocks'].includes(hd.exitDelay.type)||!Number.isSafeInteger(units)||units<=0||units>65535)throw new Error('Invalid HD receive script configuration');
 return {hd,node:branch,signingDescriptor};
}

function receiveScript(hd:ReceiveBranch,index:number){
 const descriptor=hd.descriptor.replace('*',String(indexOf(index))),publicKey=deriveDescriptorLeafCompressedPubKey(descriptor);
 const script=new DefaultVtxo.Script({pubKey:publicKey.slice(1),serverPubKey:hex.decode(hd.serverPubKey),csvTimelock:{type:hd.exitDelay.type,value:BigInt(hd.exitDelay.value)}});
 return {descriptor,publicKey,script,address:script.address(hd.hrp,hex.decode(hd.serverPubKey)).encode()};
}

export function receiveDestination(branch:ReturnType<typeof receiveBranch>,index:number):Destination{
 const derived=receiveScript(branch.hd,index),descriptor=branch.signingDescriptor(index),claimPublicKey=hex.encode(derived.publicKey),script=hex.encode(derived.script.pkScript);
 if(hex.encode(deriveDescriptorLeafCompressedPubKey(descriptor))!==claimPublicKey)throw new Error('Lightning receive key does not match its signing descriptor');
 return {id:`lnurl:${script}`,index,descriptor,address:derived.address,script,claimPublicKey,
  params:{pubKey:hex.encode(derived.publicKey.slice(1)),serverPubKey:branch.hd.serverPubKey,csvTimelock:timelockToSequence(derived.script.options.csvTimelock).toString()}};
}

export function createLnurlReceive(config:LnurlReceiveConfig){
 const url=new URL(config.baseUrl??LNURL_BASE);
 if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new Error('Invalid Lightning address service URL');
 const baseUrl=url.href.replace(/\/+$/,''),domain=(config.domain??url.hostname).toLowerCase(),serverKey=JSON.stringify([baseUrl,domain]),now=config.now??Date.now;
 const abort=new AbortController(),stop=()=>abort.abort(),fallbackFetcher=config.fetch??((input,init)=>globalThis.fetch(input,init)),sealed=config.sealed??isSealedFetch(config.fetch??globalThis.fetch);
 if(config.signal?.aborted)abort.abort();else config.signal?.addEventListener('abort',stop,{once:true});
   const untilStopped=<T,>(work:Promise<T>)=>new Promise<T>((resolve,reject)=>{
    const stop=()=>reject(new Error('Lightning address service is disposed'));
    if(abort.signal.aborted){void work.catch(()=>{});return stop();}
   abort.signal.addEventListener('abort',stop,{once:true});
   work.then(value=>{abort.signal.removeEventListener('abort',stop);resolve(value);},error=>{abort.signal.removeEventListener('abort',stop);reject(error);});
  });
 let operationFetcher:{controller:AbortController;fetch:FetchImpl}|undefined;
 const guardedFetch:FetchImpl=(input,init)=>(operationFetcher?.fetch??fallbackFetcher)(input,{...init,redirect:'error',credentials:'omit',signal:AbortSignal.any([abort.signal,AbortSignal.timeout(30_000),...(init?.signal?[init.signal]:[])])});
 const client=createLnurlClient({baseUrl,fetchImpl:guardedFetch});
 let tokenOnce:Promise<string>|undefined,tail:Promise<unknown>=Promise.resolve(),timer:ReturnType<typeof setInterval>|undefined,timerBusy=false,disposed=false,healthRevision=0,offEvents:(()=>void)|undefined,closing:Promise<void>|undefined;
 let initialCheck:Promise<number|undefined>|undefined,searching:Promise<void>|undefined,owed=false,wrote:true|number|undefined;
 const pendingWrites=new Set<Promise<unknown>>();
 const knownScripts=new Set<string>(),watchedScripts=new Set<string>();
 const pendingWatches=new Map<string,{promise:Promise<void>;background:boolean;scripts:string[]}>();
 const token=()=>tokenOnce??=deriveSessionTokenForIdentity(config.identity,domain);
 const dataWork=<T>(work:Promise<T>)=>{pendingWrites.add(work);void work.then(()=>pendingWrites.delete(work),()=>pendingWrites.delete(work));return untilStopped(work);};
 // A close that found data work in flight gives it this long to land: on a slow line a read or a
 // write of a second is ordinary, and only work that outlasts the grace is worth refusing over.
 const settling=async()=>{
  if(!pendingWrites.size)return;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{await Promise.race([Promise.allSettled([...pendingWrites]),new Promise<void>(resolve=>{timer=setTimeout(resolve,CLOSE_WRITE_GRACE_MS);})]);}
  finally{if(timer)clearTimeout(timer);}
 };
 const queued=<T,>(fn:()=>Promise<T>):Promise<T>=>{const pending=tail.then(async()=>{
  if(disposed||abort.signal.aborted)throw new Error('Lightning address service is disposed');
  return fn();
 });tail=pending.catch(()=>{});return pending;};
 // The journal passes of the recovery search take the same turn without a fetch scope of their own, and without standing in for the initial check.
 const serial=<T,>(fn:()=>Promise<T>):Promise<T>=>{initialCheck=undefined;return queued(async()=>{
  const controller=new AbortController();
  if(config.fetchFor)operationFetcher={controller,fetch:config.fetchFor(AbortSignal.any([abort.signal,controller.signal]))};
  try{return await fn();}
  finally{controller.abort();if(operationFetcher?.controller===controller)operationFetcher=undefined;}
 });};
 const migrate=async(state:ReceiveState)=>{
  const legacy=await dataWork(config.journal.getReceiveState<LegacyState>(config.owner,config.pool,`lnurl-hd-v1:${serverKey}`));
  if(!legacy)return;
  if(legacy.v!==1||!Array.isArray(legacy.receivers)||!Array.isArray(legacy.payouts))throw new Error('Invalid local HD receive state');
  state.servers[serverKey]={receivers:legacy.receivers,migrated:true,...(legacy.pending?{pending:legacy.pending}:{})};
  for(const payout of legacy.payouts){
   const index=indexOf(Number(/\/2\/7\/(\d+)\)$/.exec(payout.descriptor)?.[1]));
   if(!state.payouts.some(row=>row.script===payout.script))state.payouts.push({id:payout.id,descriptor:payout.descriptor,address:payout.address,script:payout.script,index,claimPublicKey:hex.encode(deriveDescriptorLeafCompressedPubKey(payout.descriptor))});
   state.next=Math.max(state.next,index+1);
  }
 };
 // Migration stays unsaved until the next serialized write, so read paths never race one.
 const load=async()=>{
  const state=await dataWork(config.journal.getReceiveState<ReceiveState>(config.owner,STATE_POOL,STATE_KEY))??{v:1,next:0,payouts:[],servers:{}};
  if(state.v!==1||!Number.isSafeInteger(state.next)||state.next<0||!Array.isArray(state.payouts)||!state.servers||typeof state.servers!=='object')throw new Error('Invalid local Lightning receive state');
  if(!state.servers[serverKey])await migrate(state);
  return state;
 };
 const save=(state:ReceiveState)=>dataWork(config.journal.saveReceiveState(config.owner,STATE_POOL,STATE_KEY,state));
 const account=()=>{const descriptor=(config.companion.identity as Identity&{descriptor?:string}).descriptor;if(!descriptor)throw new Error('Private Lightning receive requires an HD companion');return descriptor;};
 let branchOnce:Promise<ReturnType<typeof receiveBranch>>|undefined;
 const currentBranch=()=>{
  if(!branchOnce){
   const pending=(async()=>{
    if(config.operator){
     const hrp=config.companion.network.hrp;
     if(hrp!=='ark'&&hrp!=='tark')throw new Error('Unsupported Lightning receive network');
     return receiveBranch(account(),{serverPubKey:config.operator.serverPubKey,hrp,exitDelay:config.operator.exitDelay});
    }
    const info=await dataWork(config.companion.getArkadeInfo({requireLive:true})),hrp=config.companion.network.hrp;
    if((hrp!=='ark'&&hrp!=='tark')||networkFromArkadeInfo(info).hrp!==hrp)throw new Error('HD receive operator network mismatch');
    if(!/^(0[23])?[0-9a-f]{64}$/i.test(info.signerPubkey)||info.unilateralExitDelay>0xffffffffn||info.unilateralExitDelay<0n)throw new Error('Invalid HD receive operator script settings');
    const delay=info.unilateralExitDelay;
    return receiveBranch(account(),{serverPubKey:info.signerPubkey.slice(-64),hrp,exitDelay:{type:delay<512n?'blocks':'seconds',value:Number(delay)}});
   })();
   branchOnce=pending;void pending.catch(()=>{if(branchOnce===pending)branchOnce=undefined;});
  }
  return branchOnce;
 };
 const fromAddress=(row:{handle:string;domain:string;lightningAddress:string|null;lnurl:string;status:string;nameless?:boolean;sessionLnurl?:string|null;paymentMethods?:unknown}):LnurlReceiver=>{
  if(typeof row.handle!=='string'||!row.handle||typeof row.domain!=='string'||row.domain.toLowerCase()!==domain||typeof row.lnurl!=='string'||typeof row.status!=='string'||(row.lightningAddress!==null&&typeof row.lightningAddress!=='string')||(row.nameless!==undefined&&typeof row.nameless!=='boolean')||(row.sessionLnurl!==undefined&&row.sessionLnurl!==null&&typeof row.sessionLnurl!=='string'))throw new Error('Invalid Lightning address registration');
  const paymentMethods=Array.isArray(row.paymentMethods)?row.paymentMethods.filter(method=>typeof method?.type==='string').map(({type,destination}):PaymentMethod=>({type,destination:typeof destination==='string'?destination:''})):undefined;
  return {handle:row.handle,domain,lightningAddress:row.lightningAddress??undefined,lnurl:row.lnurl,status:row.status,...(row.nameless!==undefined?{nameless:row.nameless}:{}),...(row.sessionLnurl?{sessionLnurl:row.sessionLnurl}:{}),...(paymentMethods?{paymentMethods}:{})};
 };
 const registeredReceivers=async()=>(await client.listAddresses(await token())).filter(row=>row.domain.toLowerCase()===domain).map(fromAddress);
 const advertised=()=>{const address=config.shieldedAddress?.();if(!address)throw new Error('Private receive requires a shielded address');return address;};
 const refuseMethods=async(state:ReceiveState,server:ServerState)=>{if(server.methods||!server.methodsRefused){delete server.methods;delete server.methodsPending;server.methodsRefused=true;if(shieldedListed(server).length)server.withdraw=true;await save(state);}};
 const shieldedListed=(server:ServerState)=>server.receivers.filter(row=>row.status==='active').flatMap(row=>row.paymentMethods??[]).filter(m=>m.type==='shielded');
 const refresh=(server:ServerState,listed:LnurlReceiver[])=>{for(const row of server.receivers){const methods=listed.find(l=>l.handle===row.handle)?.paymentMethods;if(methods)row.paymentMethods=methods;else delete row.paymentMethods;}};
 const relist=async(state:ReceiveState,server:ServerState)=>{
  const before=JSON.stringify(server.receivers);
  refresh(server,await registeredReceivers());
  if(JSON.stringify(server.receivers)!==before)await save(state);
 };
 const confirm=async(state:ReceiveState,server:ServerState)=>{
  await relist(state,server);
  if(server.withdraw){
   if(shieldedListed(server).length)throw new Error(METHODS_NOT_WITHDRAWN);
   delete server.withdraw;await save(state);return;
  }
  const destination=advertised();
  if(server.receivers.filter(row=>row.status==='active').every(row=>row.paymentMethods?.some(m=>m.type==='shielded'&&m.destination===destination))){
   if(server.methodsPending){delete server.methodsPending;await save(state);}
   return;
  }
  await refuseMethods(state,server);throw new Error(METHODS_REFUSED);
 };
 const watch=async(rows:Destination[])=>{
  if(!rows.length)return;
  try{
   const manager=await dataWork(config.companion.getContractManager());
   for(const row of rows)if(row.params){
    try{await dataWork(manager.createContract({type:'default',watch:'awaiting-funds',script:row.script,address:row.address,params:row.params,metadata:{signingDescriptor:row.descriptor}}));}
    catch(error){if(abort.signal.aborted)throw error;const failed=failedContractWatches.get(config.companion)??new Set<string>();failed.add(row.script);failedContractWatches.set(config.companion,failed);throw error;}
    // A failed create can persist before attaching; a later create then returns that row without attaching it.
    const failed=failedContractWatches.get(config.companion);
    if(failed?.has(row.script)){await dataWork(manager.updateContract(row.script,{}));failed.delete(row.script);if(!failed.size)failedContractWatches.delete(config.companion);}
   }
   if(config.onPayouts)await dataWork(config.onPayouts(rows.map(({id,descriptor,address,script})=>({id,descriptor,address,script})),abort.signal));
  }catch(error){throw error;}
 };
 /** Bounds payout startup while its watch continues in the background. */
 const watchWithGrace=async(rows:Destination[])=>{
  for(const row of rows)knownScripts.add(row.script);
  const inFlight=new Set([...pendingWatches.values()].flatMap(watch=>watch.scripts));
  const eligible=rows.filter(row=>!watchedScripts.has(row.script)&&!inFlight.has(row.script));
  if(!eligible.length)return true;
  const key=eligible.map(row=>row.script).sort().join('|'),scripts=eligible.map(row=>row.script);
  let tracked=pendingWatches.get(key);
  if(!tracked){
   const promise=watch(eligible).then(()=>{for(const script of scripts)watchedScripts.add(script);});
   tracked={promise,background:false,scripts};pendingWatches.set(key,tracked);
   const cleanup=()=>{if(pendingWatches.get(key)===tracked)pendingWatches.delete(key);};
   void promise.then(cleanup,cleanup);
  }
  const ready=()=>[...knownScripts].every(script=>watchedScripts.has(script));
  // Reuse the same in-flight watch so a timeout cannot double-register identical payouts.
  const owner=tracked;let graceTimer:ReturnType<typeof setTimeout>|undefined;
  try{
   const settled=await Promise.race([
    owner.promise.then(()=>true),
    new Promise<false>(resolve=>{graceTimer=setTimeout(()=>resolve(false),Math.max(0,config.watchStartupGraceMs??WATCH_STARTUP_GRACE_MS));}),
   ]);
   if(settled){
    if(ready())try{config.onPayoutReady?.(++healthRevision);}catch{}
   }else if(!owner.background){
    owner.background=true;
    void owner.promise.then(()=>{
     if(!abort.signal.aborted&&ready())try{config.onPayoutReady?.(++healthRevision);}catch{}
    },error=>{
     if(abort.signal.aborted)return;
     try{config.onPayoutError?.(error,++healthRevision);}catch{}
    });
   }
   return settled;
  }finally{if(graceTimer)clearTimeout(graceTimer);}
 };
 /** Restores payout watches without letting a stalled wallet service hold receive. */
 const restoreWatches=async(state:ReceiveState)=>{if(state.payouts.some(row=>!watchedScripts.has(row.script)))await watchWithGrace(state.payouts);};
 const used=async(scripts:string[])=>new Set((await untilStopped(config.companion.indexerProvider.getVtxos({scripts}))).vtxos.map(coin=>coin.script));
 const scriptsAt=(branch:ReturnType<typeof receiveBranch>,from:number,count:number)=>{
  const {hd}=branch,serverPubKey=hex.decode(hd.serverPubKey),csvTimelock={type:hd.exitDelay.type,value:BigInt(hd.exitDelay.value)};
  return Array.from({length:count},(_,i)=>hex.encode(new DefaultVtxo.Script({pubKey:branch.node.deriveChild(indexOf(from+i)).publicKey!.slice(1),serverPubKey,csvTimelock}).pkScript));
 };
 // Highest index from `from` on that ever held a coin; stops after `gap` unused ones.
 const scan=async(branch:ReturnType<typeof receiveBranch>,from:number,gap:number)=>{
  let high=from-1;
  for(let start=from;start<high+1+gap;start+=SCAN_BATCH){
   const scripts=scriptsAt(branch,start,SCAN_BATCH),hits=await used(scripts);
   scripts.forEach((script,i)=>{if(hits.has(script))high=start+i;});
  }
  return high;
 };
 /** Adds recovered payout keys and starts their watches without blocking the address forever. */
 const adopt=async(state:ReceiveState,branch:ReturnType<typeof receiveBranch>,from:number,high:number,background=false)=>{
  const added:Destination[]=[];
  for(let index=from;index<=high;index++){const row=receiveDestination(branch,index);if(!state.payouts.some(p=>p.script===row.script)){state.payouts.push(row);added.push(row);}}
  state.next=Math.max(state.next,high+1);await save(state);
  if(background)void watchWithGrace(added).catch(()=>{});else await watchWithGrace(added);
 };
 /** Persists and watches a fresh payout without blocking the address forever. */
 const advance=async(state:ReceiveState,server:ServerState,branch?:ReturnType<typeof receiveBranch>)=>{
  const row=receiveDestination(branch??await currentBranch(),state.next);
  state.next++;state.payouts.push(row);server.current=row.script;delete server.boundAt;
  await save(state);await watchWithGrace([row]);
 };
 const bind=async(state:ReceiveState,server:ServerState)=>{
  const row=state.payouts.find(p=>p.script===server.current);
  if(!row)throw new Error('The bound Lightning receive address is missing from local state');
  const send=async(handle:string,methods?:PaymentMethod[])=>client.registerArkadeIdentity({token:await token(),handle,arkadeAddress:row.address,claimPublicKey:row.claimPublicKey,domain,methods});
  let advertise=server.methods&&!server.withdraw?[{type:'shielded',destination:advertised()}]:undefined,refusal:LnurlError|undefined;
  try{
   for(const receiver of server.receivers)if(receiver.status==='active'){
    const methods=server.withdraw?[]:advertise;
    try{await send(receiver.handle,methods);}
    catch(error){
     // A refused method rejects the whole bind, so the identity is resent alone to keep the address live.
     if(!methods||!(error instanceof LnurlError)||error.httpStatus!==400||error.code==='invalid_rails')throw error;
     if(advertise){refusal=error;advertise=undefined;}
     await send(receiver.handle);
    }
   }
  }
  catch(error){
   if(!(error instanceof LnurlError)||error.code!=='invalid_rails')throw error;
   if(!server.refused){server.refused=true;await save(state);}
   throw new Error(HD_REFUSED,{cause:error});
  }
  if(server.boundAt===undefined||server.refused||!sealed&&server.migrated){server.boundAt??=now();delete server.refused;if(!sealed)delete server.migrated;await save(state);}
  if(refusal){
   // A listing that cannot be read may still hold the method from an earlier bind, so the withdrawal is owed.
   await relist(state,server).catch(()=>{server.withdraw=true;});
   await refuseMethods(state,server);throw new Error(METHODS_REFUSED,{cause:refusal});
  }
 };
 const settle=async(state:ReceiveState,server:ServerState,beforeBind?:()=>void,branch?:Promise<ReturnType<typeof receiveBranch>>)=>{
  owed=server.recovering!==undefined;
  if(!server.receivers.some(row=>row.status==='active'))return;
  await restoreWatches(state);
  // HD services hand out /2/7 children the journal never saw: catch up until the first static bind lands, then follow them while refused.
  // A restored journal binds first and owes its 400-address search to the background loop, so nobody waits behind it.
  const deep=!sealed&&server.migrated;
  if(server.refused||deep){
   const branch=await currentBranch(),high=await scan(branch,state.next,deep?RECOVERY_GAP:SCAN_BATCH);
   if(high>=state.next)await adopt(state,branch,state.next,high);
  }
  const current=state.payouts.find(row=>row.script===server.current);
  if(!current||(server.boundAt!==undefined&&now()-server.boundAt>=ROTATE_AFTER_MS)||(await used([current.script])).size>0)await advance(state,server,await branch);
  beforeBind?.();
  await bind(state,server);
  if(server.methods||server.withdraw)await confirm(state,server);
 };
 const wait=(ms:number)=>new Promise<void>(resolve=>{
  if(abort.signal.aborted)return resolve();
  const done=()=>{clearTimeout(delay);abort.signal.removeEventListener('abort',done);resolve();};
  const delay=setTimeout(done,ms);
  abort.signal.addEventListener('abort',done,{once:true});
 });
 const startPosition=()=>queued(async()=>{
  const state=await load(),server=state.servers[serverKey];
  if(sealed||!server?.recovering)return {from:0,base:0};
  wrote=server.recovering;
  return {from:typeof server.recovering==='number'?Math.max(server.recovering,state.next):state.next,base:state.next};
 });
 /** Saves how far the search has read and adopts what this batch found. 0 abandons the search, -1 finishes it. */
 const nextPosition=(branch:ReturnType<typeof receiveBranch>,from:number,high:number)=>queued(async()=>{
  const state=await load(),server=state.servers[serverKey];
  if(sealed||!server?.recovering)return 0;
  // An operation that owes the search again replaces the position, so the loop starts over instead of writing past it.
  const again=server.recovering===true&&wrote!==true,next=Math.max(state.next,high+1);
  const position=again?next:Math.max(from+RECOVERY_BATCH,next),done=!again&&position>=next+RECOVERY_GAP;
  // One save carries both, so nothing another writer saved meanwhile is written back over.
  if(!done)wrote=server.recovering=position;
  if(high>=state.next)await adopt(state,branch,state.next,high,true);
  else if(!done)await save(state);
  return done?-1:position;
 });
 // Until a bind of this journal's own address has landed, the service may still pay an address this wallet never watched.
 const forget=async(state:ReceiveState,server:ServerState)=>{
  const landed=server.boundAt!==undefined&&!server.refused;
  if(!landed&&server.receivers.some(row=>row.status==='active'))return;
  delete server.recovering;await save(state);
 };
 const finishSearch=()=>serial(async()=>{
  const state=await load(),server=state.servers[serverKey];
  if(sealed||!server?.recovering)return;
  // Owed again between the last batch and here: the next check reads the window from the journal rather than this pass ending it.
  if(server.recovering===true&&wrote!==true)return;
  const current=state.payouts.find(row=>row.script===server.current);
  // The search adopted above the address bound first, so the service is given one no device has used. Refused, the service hands out its own children and the bound address stays.
  if(current&&current.index<state.next-1&&!server.refused)delete server.current;
  // Dropping the stamp makes the bind below re-register, so its own outcome says whether the search may be forgotten.
  delete server.boundAt;
  await save(state);
  try{await settle(state,server);}catch(error){await forget(state,server).catch(()=>{});throw error;}
  await forget(state,server);
 });
 const pass=async(branch:ReturnType<typeof receiveBranch>,from:number)=>{
  for(let failures=0;from>0;){
   if(disposed||abort.signal.aborted)return 0;
   try{
    const scripts=scriptsAt(branch,from,RECOVERY_BATCH),hits=await used(scripts);
    let high=-1;scripts.forEach((script,i)=>{if(hits.has(script))high=from+i;});
    from=await nextPosition(branch,from,high);failures=0;
   }catch{
    if(disposed||abort.signal.aborted)return 0;
    await wait(Math.min(30_000,500*2**failures++));
   }
  }
  return from;
 };
 const search=async()=>{
  const branch=await currentBranch(),{from,base}=await startPosition();
  if(from<=0)return;
  // A session reads the part an earlier one never reached first, then the part it passed: a coin may have landed there since.
  if(await pass(branch,from)<0&&(from===base||await pass(branch,base)<0))await finishSearch();
 };
 const kick=()=>{
  if(searching||!owed||sealed||disposed||abort.signal.aborted)return;
  searching=search().catch(()=>{}).finally(()=>{searching=undefined;});
 };
 const started=<T,>(pending:Promise<T>)=>{void pending.then(kick,kick);return pending;};
 const check=()=>started(serial(async()=>{
  const state=await load(),server=state.servers[serverKey];if(!server)return;
  await restoreWatches(state);
  const off=!server.methods&&!server.withdraw;
  await settle(state,server);
  // Off, the listing is still read so another device's registration shows here; the read sends no methods and no address.
  if(off&&server.receivers.some(row=>row.status==='active'))await relist(state,server);
 }));
 const sameReceiver=(a:LnurlReceiver,b:LnurlReceiver)=>a.handle===b.handle||!!a.sessionLnurl&&a.sessionLnurl===b.sessionLnurl;
 /** False when private receive is already live; otherwise switches it on, leaving the save and settle to the caller. */
 const turnOn=(server:ServerState)=>{
  advertised();
  if(server.methods&&!server.methodsPending)return false;
  server.methods=true;server.methodsPending=true;delete server.methodsRefused;delete server.withdraw;return true;
 };
 const upgrade=async(receiver:LnurlReceiver):Promise<LnurlReceiver>=>{
  if(!receiver.sessionLnurl)throw new Error('This unified address cannot be named.');
  const named=fromAddress(await client.upgradeAddress({token:await token(),handle:receiver.handle,domain}));
  if(!named.lightningAddress||named.sessionLnurl!==receiver.sessionLnurl||named.lnurl!==receiver.lnurl)throw new Error('The Lightning address service did not keep the unified address during the claim.');
  return named.paymentMethods===undefined&&receiver.paymentMethods?{...named,paymentMethods:receiver.paymentMethods}:named;
 };
 // Naming and switching private receive on both land before the bind, so a refused method still leaves the name saved.
 const ensureUnifiedLocked=async({named=false,privately=false}={})=>{
   config.onStage?.('Reading your saved receiver');
  const state=await load(),existing=state.servers[serverKey],server=existing??{receivers:[]};
  if(!existing){state.servers[serverKey]=server;await save(state);}
   config.onStage?.('Checking the Lightning address service');
  const branch=currentBranch();void branch.catch(()=>{});
  const owned=(await registeredReceivers()).filter(row=>row.status==='active');
  const tracked=server.receivers.find(row=>row.status==='active');
  const matched=tracked&&owned.find(row=>sameReceiver(row,tracked));
  // A name this identity already owns, from another device or an older wallet, wins over a nameless receiver or a new one.
  let receiver=[matched,...owned].find(row=>!!row?.lightningAddress)??matched??owned.find(row=>row.handle===server.pending)??owned[0];
  // A receiver this device did not track may be bound to /2/7 children another device derived past this journal.
  const recoverPayouts=!!receiver&&(!state.payouts.length||receiver!==matched);
  if(!receiver){
    config.onStage?.('Registering your unified address');
   receiver=fromAddress(await client.registerAddress({token:await token(),domain,nameless:true}));
   server.pending=receiver.handle;await save(state);
  }
  if(named&&!receiver.lightningAddress)receiver=await upgrade(receiver);
  const receivers=[receiver,...server.receivers.filter(row=>!sameReceiver(row,receiver))];
  if(recoverPayouts)server.recovering=true;
  const enabled=privately&&turnOn(server);
  if(JSON.stringify(server.receivers)!==JSON.stringify(receivers)||server.pending||recoverPayouts||enabled){server.receivers=receivers;delete server.pending;await save(state);}
   config.onStage?.('Restoring payout watches');
  await settle(state,server,()=>config.onStage?.('Binding your payment routes'),branch);
   config.onStage?.('Unified address ready');
  return receiver;
 };
 const activation=<T,>(work:()=>Promise<T>)=>{const pending=serial(work);initialCheck=pending.then(()=>now(),()=>undefined);return started(pending);};
 return {
  enabled:async()=>Boolean((await load()).servers[serverKey]),
  current:async()=>(await load()).servers[serverKey]?.receivers.find(row=>row.status==='active'),
  ensureUnified:()=>activation(()=>ensureUnifiedLocked()),
  claimName:({privately=false}={})=>activation(()=>ensureUnifiedLocked({named:true,privately})),
  payouts:async()=>(await load()).payouts,
  privateReceiveState:async():Promise<PrivateReceiveState>=>{
   const server=(await load()).servers[serverKey],listed=server?shieldedListed(server):[],own=listed.length?config.shieldedAddress?.():undefined;
   return {
    on:server?.methods===true&&!server.methodsPending&&!server.withdraw,
    pending:server?.methods===true&&server.methodsPending===true,
    refused:server?.methodsRefused===true&&!server.methods,
    withdrawing:server?.withdraw===true,
    listed:!listed.length?null:own&&listed.every(m=>m.destination===own)?'own':'foreign',
   };
  },
  setPrivateReceive:(on:boolean)=>serial(async()=>{
   const state=await load(),server=state.servers[serverKey];
   if(!server){if(on)throw new Error('Enable a Lightning address before turning on private receive');return;}
   if(on){
    if(!turnOn(server))return;
   }else{
    if(!server.methods&&!server.withdraw&&!shieldedListed(server).length){if(server.methodsRefused){delete server.methodsRefused;await save(state);}return;}
    delete server.methods;delete server.methodsPending;delete server.methodsRefused;server.withdraw=true;
   }
   await save(state);await settle(state,server);
  }),
  claim:(options:{username?:string;domain?:string;claimCode?:string}={})=>serial(async()=>{
   if(options.domain!==undefined&&options.domain.toLowerCase()!==domain)throw new Error('Lightning address domain must match this service');
   const state=await load(),server=state.servers[serverKey]??={receivers:[]};await save(state);
   const owned=(await registeredReceivers()).filter(row=>row.status==='active');
   const automatic=!options.username&&!options.claimCode;
   const existing=automatic?owned.find(row=>server.receivers.some(saved=>saved.handle===row.handle))??owned.find(row=>row.handle===server.pending):undefined;
   if(automatic&&!existing&&owned.length)throw new Error('A Lightning address already exists. Use Recover a Lightning address to enable it here explicitly.');
   const registered=existing??fromAddress(await client.registerAddress({token:await token(),domain,...(options.username?{username:options.username}:{}),...(options.claimCode?{claimCode:options.claimCode}:{})}));
   if(!existing){server.pending=registered.handle;await save(state);}
   server.receivers=[registered,...server.receivers.filter(row=>row.handle!==registered.handle)];delete server.pending;refresh(server,owned);await save(state);
   await settle(state,server);return registered;
  }),
  // Fresh device or restored seed: every /2/7 child up to the last one that ever held a coin is watched again.
  recover:()=>serial(async()=>{
   if(sealed)throw new Error(SEALED_RECOVERY);
   const state=await load(),server=state.servers[serverKey]??={receivers:[]};await save(state);
   server.receivers=(await registeredReceivers()).filter(row=>row.status==='active');delete server.pending;
   await restoreWatches(state);
   const branch=await currentBranch();await adopt(state,branch,0,await scan(branch,0,RECOVERY_GAP));
   await settle(state,server);return server.receivers;
  }),
  check,
  start(onError:(error:unknown,operation:ReceiveMaintenance)=>void=()=>{},onSuccess?:(operation:ReceiveMaintenance)=>void){
   if(timer||disposed||abort.signal.aborted)return;
   const active=()=>!disposed&&!abort.signal.aborted;
   const initial=initialCheck,poll=()=>{
    if(!active()||timerBusy)return;
    timerBusy=true;
    void check().then(()=>{if(active())onSuccess?.('poll');},error=>{if(active())onError(error,'poll');}).finally(()=>{timerBusy=false;});
   };
   let registering=false;
   const register=()=>{
    if(!active()||offEvents||registering)return;
    registering=true;
    void dataWork(config.companion.getContractManager()).then(manager=>{
     const off=manager.onContractEvent(event=>{if(event.type==='vtxo_received')poll();});
     if(active()){offEvents=off;onSuccess?.('listener');}else off();
    }).catch(error=>{if(active())onError(error,'listener');}).finally(()=>{registering=false;});
   };
   timer=setInterval(()=>{poll();register();},CHECK_EVERY_MS);
   if(initial)void initial.then(checkedAt=>{
    const age=checkedAt===undefined?CHECK_EVERY_MS:now()-checkedAt;
    if(initialCheck!==initial||age<0||age>=CHECK_EVERY_MS)poll();
   });else poll();
   register();
  },
  async dispose(){
   disposed=true;if(timer)clearInterval(timer);timer=undefined;offEvents?.();config.signal?.removeEventListener('abort',stop);abort.abort();
   closing??=(async()=>{await tail;await settling();if(pendingWrites.size)throw new Error('Wallet data is still finishing; reopen Shielded and retry the reset.');})().catch(error=>{closing=undefined;throw error;});
   await closing;
  },
 };
}
