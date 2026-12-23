import {DefaultVtxo,ExecutorContractHandler,ExecutorManagerImpl,RestExecutorProvider,deriveDescriptorLeafPubKey,isVtxoSpent,sequenceToTimelock,watchExecutorContracts,type DelegationParams,type ExecutorContractKeys,type NormalizedExtendedVirtualCoin,type Wallet} from '@arkade-os/sdk';
import {hex} from '@scure/base';
import type {DepositFeeSchedule} from '../../packages/protocol/src/rollup/deposit-fee.ts';
import type {LightningArtifact,LightningRepository} from './lightning-repository.ts';
import {DUST} from './pool.ts';
import {EXECUTOR_BASE} from './network-privacy.ts';

export interface BitcoinWatch {address:string;keys:ExecutorContractKeys;params:DelegationParams}
export interface BitcoinReceive {address:string;maxFee:number;minSats:number;expiresAt?:number;received:AbortSignal}
/** Two days, so a renewal comes well before the last day in which the pool refuses the coin. The window is part of the script, so a saved address keeps the one it was made with. */
const maxFee=100,renewalWindow=172800;
export const BITCOIN_ADDRESS_LIFE=6*86400,BITCOIN_ADDRESS_REUSE=2*86400;
/** Addresses saved before an end was stated take it from their own age. */
export const bitcoinAddressEnd=(artifact:{createdAt:number;expiresAt?:number})=>artifact.expiresAt??Math.floor(artifact.createdAt/1000)+BITCOIN_ADDRESS_LIFE;
export function bitcoinMinimum(fee?:DepositFeeSchedule){
 const remaining=10000-(fee?.bps??0);
 const min=Math.max(DUST+(fee?.fixedSats??0),Math.ceil(DUST*10000/remaining))+maxFee*2;
 if(remaining<=0||!Number.isSafeInteger(min))throw new Error('The pool fee leaves too little to shield this Bitcoin deposit.');
 return min;
}
function executorManager(companion:Wallet,url:string,signal:AbortSignal){
 signal.throwIfAborted();
 if(companion.network.name!=='mutinynet')throw new Error('Bitcoin deposits require Mutinynet.');
 if(url!==EXECUTOR_BASE&&(!url.startsWith(EXECUTOR_BASE)||!/^\/\.shielded-native-session\/[1-9]\d*$/.test(url.slice(EXECUTOR_BASE.length))))throw new Error('Unapproved Bitcoin executor.');
 const provider=new RestExecutorProvider(url),register=provider.registerDelegation.bind(provider);
 provider.registerDelegation=(template,variables,options)=>{
  signal.throwIfAborted();
  return register(template,variables,{...options,signal:options?.signal?AbortSignal.any([signal,options.signal]):signal});
 };
 return new ExecutorManagerImpl(provider,companion);
}

/** The boarding watch alone lets a deposit expire: the executor renews what it boarded only while the same key's renewal watch is live. */
export async function renewBitcoin(companion:Wallet,descriptor:string,params:DelegationParams,url:string,signal:AbortSignal){
 const manager=executorManager(companion,url,signal);
 const renewal=await manager.registerRenewalAt(descriptor,{maxFee:params.maxFee,renewalWindow:params.renewalWindow,exitDelay:params.exitDelay});
 signal.throwIfAborted();
 if(renewal.params.maxFee!==params.maxFee||renewal.params.renewalWindow!==params.renewalWindow||renewal.params.exitDelay!==params.exitDelay)throw new Error('The Bitcoin renewal watch changed its terms.');
 if(renewal.delegation&&renewal.delegation.status!=='active')throw new Error('The Bitcoin renewal watch could not be confirmed.');
}

export async function registerBitcoin(companion:Wallet,artifact:LightningArtifact,descriptor:string,url:string,signal:AbortSignal){
 const manager=executorManager(companion,url,signal);
 const {address,keys,params,delegation}=await manager.registerBoardingAt(descriptor,{maxFee,renewalWindow},{},{pair:false});
 signal.throwIfAborted();
 if(!delegation||delegation.status!=='active')throw new Error('A fresh Bitcoin watch could not be confirmed.');
 const deadline=delegation.expiresAt;
 if(deadline!==undefined&&deadline!==0&&(!Number.isSafeInteger(deadline)||deadline<=Date.now()/1000))throw new Error('The Bitcoin watch expired. Request a new address.');
 await renewBitcoin(companion,descriptor,params,url,signal);
 const end=Math.floor(artifact.createdAt/1000)+BITCOIN_ADDRESS_LIFE;
 return {...artifact,boarding:{address,keys,params},state:'ended' as const,expiresAt:deadline?Math.min(end,deadline):end};
}

/** The executor lets go of a watch that never held a coin; marking the row ended first makes the same call register again, at the same address. Its terms come from the saved watch, never from today's constants. */
export async function reviveBitcoin(companion:Wallet,watch:BitcoinWatch,descriptor:string,url:string,signal:AbortSignal){
 const manager=executorManager(companion,url,signal),contracts=await companion.getContractManager();
 for(const row of (await contracts.getContracts({type:'executor'})).filter(row=>row.metadata?.signingDescriptor===descriptor))
  await contracts.updateContract(row.script,{metadata:{...row.metadata,delegationStatus:'expired'}});
 signal.throwIfAborted();
 const {address,params}=await manager.registerBoardingAt(descriptor,{maxFee:watch.params.maxFee,renewalWindow:watch.params.renewalWindow,exitDelay:watch.params.exitDelay,boardingExitDelay:watch.params.boardingExitDelay},{},{pair:false});
 if(address!==watch.address||params.renewalWindow!==watch.params.renewalWindow||params.maxFee!==watch.params.maxFee)throw new Error('The Bitcoin watch would move to another address.');
 await renewBitcoin(companion,descriptor,watch.params,url,signal);
}

export async function watchBitcoin(companion:Wallet,artifact:LightningArtifact,descriptor:string){
 const watch=artifact.boarding;
 if(!watch||!artifact.address||!artifact.script||!artifact.serverPubKey||!artifact.csvTimelock||watch.keys.emulatorPubkey!==undefined||watch.keys.operatorPubkey.slice(2)!==artifact.serverPubKey||!watch.params.boardingExitDelay)throw new Error('Invalid Bitcoin boarding watch.');
 const payout=new DefaultVtxo.Script({pubKey:deriveDescriptorLeafPubKey(artifact.descriptor!),serverPubKey:hex.decode(artifact.serverPubKey),csvTimelock:sequenceToTimelock(Number(artifact.csvTimelock))});
 if(hex.encode(payout.pkScript)!==artifact.script||payout.address(companion.network.hrp,hex.decode(artifact.serverPubKey)).encode()!==artifact.address)throw new Error('Bitcoin payout does not belong to this wallet.');
 const key=hex.encode(deriveDescriptorLeafPubKey(descriptor));
 const held=(await (await companion.getContractManager()).getContracts({type:'executor'})).filter(row=>row.metadata?.signingDescriptor===descriptor);
 const renewal=held.find(row=>row.params.template==='renewal'),boarding=held.find(row=>row.params.template==='boarding');
 const rows=renewal&&boarding?[renewal,boarding]:await watchExecutorContracts(companion,watch.keys,watch.params,undefined,descriptor);
 const scripts=rows.map(row=>{
  const script=ExecutorContractHandler.createScript(row.params),params=ExecutorContractHandler.deserializeParams(row.params);
  if(row.metadata?.signingDescriptor!==descriptor||hex.encode(params.owner.subarray(1))!==key||hex.encode(script.pkScript)!==row.script||hex.encode(params.operatorPubKey)!==watch.keys.operatorPubkey||params.emulatorPubKey)throw new Error('Bitcoin watch belongs to another key.');
  if(params.maxFee!==watch.params.maxFee||params.renewalWindow!==watch.params.renewalWindow||params.exitDelay!==watch.params.exitDelay||params.template==='boarding'&&params.boardingExitDelay!==watch.params.boardingExitDelay)throw new Error('Bitcoin watch parameters changed.');
  return script;
 });
 if(scripts.length!==2||scripts[1]!.onchainAddress(companion.network)!==watch.address)throw new Error('Bitcoin watch address mismatch.');
 return {script:hex.encode(scripts[0]!.pkScript),onchain:hex.encode(scripts[1]!.pkScript),address:artifact.address};
}

export async function observeBitcoin(companion:Wallet,address:string,received:AbortController,request:AbortSignal){
 const active=AbortSignal.any([request,received.signal]);
 if(active.aborted)return;
 const stop=await companion.onchainProvider.watchAddresses([address],txs=>{
  if(!active.aborted&&txs.some(tx=>tx.vout.some(output=>output.scriptpubkey_address===address&&output.value>0)))received.abort();
 });
 if(active.aborted)stop();else active.addEventListener('abort',stop,{once:true});
}

// The pool accepts ordinary coins. Spend only this contract's output, without change, to its own fresh payout key.
export async function forwardBitcoin(companion:Wallet,coin:NormalizedExtendedVirtualCoin,watch:{script:string;address:string},journal:LightningRepository,owner:string,pool:string,signal:AbortSignal){
 if(coin.script!==watch.script||coin.assets?.length||isVtxoSpent(coin)||coin.isSwept||coin.isUnrolled||!Number.isSafeInteger(coin.value)||coin.value<DUST)throw new Error('The boarded Bitcoin output cannot be forwarded.');
 const key=`bitcoin-forward:${coin.txid}:${coin.vout}`;
 const prior=await journal.getReceiveState<{address:string;txid?:string}>(owner,pool,key);
 if(prior){
  if(prior.address!==watch.address)throw new Error('The saved Bitcoin payout changed.');
  if(prior.txid)return;
  const rows=await (await companion.getContractManager()).getContractsWithVtxos({script:[watch.script]},undefined,{maxSyncAgeMs:0,unspentOnly:true,requireSynced:true});
  const fresh=rows.find(row=>row.contract.script===watch.script)?.vtxos.find(v=>v.txid===coin.txid&&v.vout===coin.vout);
  if(!fresh||isVtxoSpent(fresh)||fresh.isSwept||fresh.isUnrolled||fresh.assets?.length||fresh.script!==coin.script||fresh.value!==coin.value)return;
 }else await journal.saveReceiveState(owner,pool,key,{address:watch.address});
 signal.throwIfAborted();
 const txid=await companion.send({selectedVtxos:[coin],recipients:[{address:watch.address,amount:coin.value}]});
 await journal.saveReceiveState(owner,pool,key,{address:watch.address,txid});
}
