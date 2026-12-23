import {ArkAddress,collectContracts,DefaultVtxo,DescriptorIdentity,IndexedDBContractRepository,IndexedDBWalletRepository,MnemonicIdentity,OnchainWallet,TxType,UnilateralExit,Wallet,deriveDescriptorLeafPubKey,identityDescriptor,isVtxoSpent,parseHDDescriptor,sequenceToTimelock,timelockToSequence,type Activity,type ExitQuote,type IWallet,type Identity,type NormalizedExtendedVirtualCoin,type SendParams,type WalletBalance,type WalletConfig} from '@arkade-os/sdk';
import {UnsupportedRoute,createSwapClient,isBtcAssetLenient,type AssetSwapRepository,type CorridorSwapRecord,type Quote,type QuoteInput,type ReceiveOptions,type ReceiveRequest,type SwapClient,type SwapClientConfig,type SwapRailClient,type SwapUpdate} from '@arkade-os/swap';
import {hex} from '@scure/base';
import {isCurrentContractVersion} from '@arkade-os/swap/advanced';
import {bitcoinTerms,swapPayBy} from './bitcoin-send.ts';
import {NoteShortfall,bitcoinTarget} from './rails.ts';
import {recoveryPhraseOf} from '../../packages/protocol/src/wallet-keys.ts';
import {depositFeeOf} from '../../packages/protocol/src/rollup/deposit-fee.ts';
import {DUST} from './pool.ts';
import {EXECUTOR_BASE} from './network-privacy.ts';
import {BITCOIN_ADDRESS_REUSE,bitcoinAddressEnd,bitcoinMinimum,forwardBitcoin,observeBitcoin,registerBitcoin,renewBitcoin,reviveBitcoin,watchBitcoin,type BitcoinReceive} from './bitcoin-receive.ts';
import {answerOwnBoarding,ownBoardingOf} from '../native/providers.ts';
import {PRIVATE_PAYOUT_WINDOW,cacheVtxoSync,isSealedFetch} from './network-privacy.ts';
import type {LightningArtifact,LightningPayout,LightningRepository} from './lightning-repository.ts';
import {feeRefused} from './lightning-spend.ts';
import {PAYOUT_FLOOR_MS,needsRenewal,type ShieldedWallet} from './wallet.ts';
import {createLightningRecovery,recoveryLock,type LightningRecovery} from './lightning-recovery.ts';
import {LightningSwapRepository,ReceiptStoreCompatibilityError,invoiceDescription,repairLightningReceipt} from './lightning-receipt.ts';

/** One pool-funded on-chain exit's payout key: where the pool pays, what signs it, and the hold that keeps everything else off it. */
export interface ExitPayout {
 address:string;
 wallet:IWallet;
 coin(value:number):Promise<NormalizedExtendedVirtualCoin|undefined>;
 release(outcome:{spent:boolean}):Promise<void>;
}
export interface PrivateLightningService extends SwapRailClient,Pick<SwapClient,'markets'|'receive'>,AsyncDisposable {
 /** The review check runs again right before the solver is asked, so one closed while the market list loads reaches nobody. */
 quote(input:QuoteInput,assertCurrent?:()=>void):Promise<Quote>;
 /** Without `fresh`, the open address again; with it, a new one. */
 receiveBitcoin?(signal?:AbortSignal,fresh?:boolean):Promise<BitcoinReceive>;
 exitPayout(poolAddress?:string):Promise<ExitPayout>;
 registerPayouts(records:LightningPayout[],signal?:AbortSignal):Promise<void>;
 getActivityHistory():Promise<Activity[]>;
 recordLightning(quoteId:string,lightning:string):Promise<void>;
 quoteRecovery(outpoint:string):Promise<ExitQuote>;
 getRecovery(outpoint:string):Promise<LightningRecovery|undefined>;
 prepareRecovery(outpoint:string,quote:ExitQuote):Promise<LightningRecovery>;
 repairRecovery(outpoint:string):Promise<LightningRecovery>;
 startRecovery(outpoint:string):Promise<void>;
 pauseRecovery():Promise<void>;
 recoveryRunning():boolean;
 [Symbol.asyncDispose]():Promise<void>;
}
export const lightningOwner=async(wallet:Pick<Wallet,'identity'>)=>hex.encode(await wallet.identity.xOnlyPublicKey());
export async function createLightningWallet(secret:string,config:Omit<WalletConfig,'identity'|'walletMode'|'settlementConfig'|'storage'>):Promise<Wallet>{
 const identity=MnemonicIdentity.fromMnemonic(recoveryPhraseOf(secret),{isMainnet:false}),name=`shielded-lightning-${await lightningOwner({identity})}`;
 let stopAnswering:(()=>void)|undefined;
 /** The SDK watches a wallet's boarding addresses from inside `create`, so a registration made after it returns arrives once the explorer has already been asked; the constructor is the first moment the instance can answer for itself. */
 class AnsweringWallet extends Wallet {
  readonly stopAnswering=stopAnswering=answerOwnBoarding(this);
  override async dispose(){this.stopAnswering();await super.dispose();}
  async ownBoardingAddresses(){
   const scripts=await this.getBoardingTapscripts(this.watchedBoardingSigners());
   return ownBoardingOf(this,scripts,await collectContracts(this.contractRepository,{type:['default']}),await this.delegatedExecutorContracts('boarding'));
  }
 }
 try{
  // The app hands out no address of the companion's own receive branch, so one index either side is all a payment can land on.
  const wallet=await AnsweringWallet.create({...config,identity,walletMode:'hd',lookAheadWindow:1,settlementConfig:false,
   storage:{walletRepository:new IndexedDBWalletRepository(`${name}-wallet`),contractRepository:new IndexedDBContractRepository(`${name}-contracts`)}}) as AnsweringWallet;
  const manager=wallet.getContractManager.bind(wallet);
  wallet.getContractManager=async()=>cacheVtxoSync(await manager());
  return wallet;
 }catch(error){
  // The SDK's `create` disposes the instance only when the reservation store fails; its last step can reject without it, and then nothing outside this call can reach the registration.
  stopAnswering?.();throw error;
 }
}
function hdIdentity(wallet:Wallet){
 const identity=wallet.identity as MnemonicIdentity;
 if(typeof identity.descriptor!=='string'||typeof identity.signDescriptorTransactions!=='function'||typeof identity.ownsDescriptor!=='function')throw new Error('Lightning requires a recoverable HD companion wallet');
 return identity;
}
export function lightningSigner(wallet:Wallet,descriptor:string):Identity{
 const root=hdIdentity(wallet);
 if(!root.ownsDescriptor(descriptor))throw new Error('Foreign Lightning artifact descriptor');
 return new DescriptorIdentity({descriptor,base:root,signer:{
  signWithDescriptor:requests=>root.signDescriptorTransactions(requests),
  signMessageWithDescriptor:(descriptor,message,type)=>root.signDescriptorMessage(descriptor,message,type),
 }});
}
function artifactDescriptor(wallet:Wallet,artifact:LightningArtifact,branch:8|9|10){
 const parsed=parseHDDescriptor(hdIdentity(wallet).descriptor);
 if(!parsed||!Number.isSafeInteger(artifact.index)||artifact.index<0||artifact.index>=0x80000000)throw new Error('Invalid Lightning artifact index');
 return `tr([${parsed.fingerprint}/${parsed.basePath}]${parsed.xpub}/2/${branch}/${artifact.index})`;
}
export async function materializeLightningArtifact(wallet:Wallet,artifact:LightningArtifact):Promise<LightningArtifact>{
 const descriptor=artifactDescriptor(wallet,artifact,8),pubKey=deriveDescriptorLeafPubKey(descriptor);
 const serverPubKey=hex.encode(wallet.offchainTapscript.options.serverPubKey),csvTimelock=timelockToSequence(wallet.offchainTapscript.options.csvTimelock).toString();
 const script=new DefaultVtxo.Script({pubKey,serverPubKey:hex.decode(serverPubKey),csvTimelock:sequenceToTimelock(Number(csvTimelock))});
 return {...artifact,descriptor,serverPubKey,csvTimelock,address:script.address(wallet.network.hrp,wallet.arkServerPublicKey).encode(),script:hex.encode(script.pkScript)};
}
type FundingParams=SendParams|SendParams['recipients'][number];
export async function artifactWallet(companion:Wallet,artifact:LightningArtifact,send:(params:FundingParams)=>Promise<string>,available:()=>number):Promise<IWallet&Pick<Wallet,'signerForDescriptor'>>{
 if(!artifact.descriptor||!artifact.address||!artifact.script)throw new Error('Incomplete Lightning artifact');
 const identity=lightningSigner(companion,artifact.descriptor),bare=await identityDescriptor(identity),descriptor=artifact.descriptor;
 const path=artifact.kind==='send'?artifactDescriptor(companion,artifact,10):descriptor,shared=path===descriptor;
 // Named without its path, so each swap draws its own random salt; a record saved under the path keeps the secret it was given.
 const claimant=shared?identity:lightningSigner(companion,path),claim=shared?bare:await identityDescriptor(claimant);
 const signerForDescriptor=async(requested:string)=>{if(!shared&&(requested===claim||requested===path))return claimant;if(requested!==descriptor&&requested!==bare)throw new Error('Descriptor belongs to another Lightning artifact');return identity;};
 const overrides:Record<PropertyKey,unknown>={identity,getAddress:async()=>artifact.address,getNextSigningDescriptor:async()=>claim,getTransactionHistory:async()=>[],
  getCurrentSigningDescriptor:async()=>descriptor,getUsedSigningDescriptors:async()=>shared?[descriptor]:[descriptor,path],
  advanceSigningDescriptorWatermark:async()=>{},signerForDescriptor,
  getBalance:async():Promise<WalletBalance>=>{const sats=available();return {available:sats,availableAssets:[],assets:[],total:sats,settled:0,preconfirmed:0,contractLocked:0,gated:0,pendingSettlement:0,intentLocked:0,reserved:0,recoverable:0,deprecatedSignerLocked:0,pendingRecovery:0,unrolled:0,boarding:{confirmed:0,unconfirmed:0,total:0}};},
  send:async(...args:FundingParams[])=>{if(args.length!==1)throw new Error('A swap funds one HTLC.');return send(args[0]!);}};
 return new Proxy(companion,{get(target,key){if(key in overrides)return overrides[key];const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;}}) as IWallet&Pick<Wallet,'signerForDescriptor'>;
}
/** Held by the one tab running an exit, so another tab's payout scan leaves that script alone. Never persisted. */
export const exitReservation=(owner:string,script:string)=>`shielded-exit-${owner}-payout-${script}`;
const STALE_ALLOCATION_MS=10*60_000;
/** Within the floor the pool drops the deposit, so a new shield attempt would only be proved, posted and dropped again. */
const tooLate=(coin:{txid:string;vout:number;value:number;expiresAt?:Date},now:number)=>coin.expiresAt instanceof Date&&needsRenewal([{txid:coin.txid,vout:coin.vout,value:coin.value,expiresAt:coin.expiresAt.getTime()}],now,PAYOUT_FLOOR_MS);
const terminal=new Set(['paid','claimed','refunded','lapsed','failed','cancelled','filled']);
/** On the two legs this wallet mints the secret for, a claim key named without its path is useless without the salt the record keeps. */
const claimSecretSaved=(record:CorridorSwapRecord)=>{
 if(record.kind!=='onchain_send'&&record.kind!=='lightning_receive')return true;
 const profile=record.profile as {signer?:{signingDescriptor?:unknown};hashlock?:{preimageSaltHex?:unknown;preimageHex?:unknown}};
 const named=profile.signer?.signingDescriptor;
 if(typeof named!=='string'||parseHDDescriptor(named)!==null)return true;
 return /^[0-9a-f]{64}$/i.test(String(profile.hashlock?.preimageSaltHex??profile.hashlock?.preimageHex??''));
};
const artifactEnded=(artifact:LightningArtifact)=>artifact.state==='ended';
/** A saved row this wallet cannot read as a payout at all, which no later pass can repair. */
class IncompleteArtifact extends Error {}
/** What changes about one Bitcoin address over its life; its artifact's own fields are fixed once saved. */
interface BitcoinAddressState {paid?:true;retired?:boolean;lookedAt?:number;registeredAt?:number;tries?:Record<string,number>;seen?:{txid:string;vout:number;value:number;confirmed:boolean;at:number;confirmedAt?:number}[]}
/** `BITCOIN_END_DELAY` outlives the seven days the executor keeps a watch that never held a coin, so nothing is let go while it could still board a payment. */
const BITCOIN_LOOK_MS=86_400_000,BITCOIN_REGISTER_MS=3_600_000,BITCOIN_REGISTER_TRIES=5,BITCOIN_END_DELAY=8*86_400_000,BITCOIN_PAUSE_MS=60_000,BITCOIN_PAUSE_SPREAD_MS=240_000,CLAIM_GRACE_MS=60_000;
const biggestNote=(wallet:ShieldedWallet)=>Number(wallet.noteSummary().free.largest);
/** An exit's payout came from a pool batch, so it owes no fee unless `charged` (see feeRefused). */
const feeOn=(wallet:ShieldedWallet,sats:bigint,coin?:{txid:string},charged=false)=>{const fee=wallet.depositFee;return fee&&(charged||!(coin&&wallet.isPoolPayout(coin)))?depositFeeOf(fee,sats):0n;};
export class LightningSessionBusy extends Error {constructor(){super('This payment is running in another tab. It continues there, and this tab takes it over if that tab closes.');}}
export async function acquireLightningSession(name:string):Promise<()=>Promise<void>>{
 if(typeof navigator==='undefined'||!navigator.locks)throw new Error('Private Lightning requires browser locking to protect active payments');
 let release!:()=>void,done!:Promise<void>;
 const held=new Promise<void>(resolve=>{release=resolve;});
 await new Promise<void>((resolve,reject)=>{
  done=navigator.locks.request(name,{ifAvailable:true},async lock=>{if(!lock){reject(new LightningSessionBusy());return;}resolve();await held;});
  void done.catch(reject);
 });
 return async()=>{release();await done;};
}
type ClientOptions=Omit<SwapClientConfig,'wallet'|'repository'|'policy'>;
interface PrivateLightningOptions extends ClientOptions {
 executorUrl?:string;
 wallet:ShieldedWallet;companion:Wallet;journal:LightningRepository;
 repositoryFor?:(name:string)=>AssetSwapRepository;
 clientFactory?:typeof createSwapClient;
 acquireSession?:(name:string)=>Promise<()=>Promise<void>>;
 legacyRecovery?:boolean;
 onError?:(error:Error)=>void;
 signal?:AbortSignal;
 /** Sealed transport: every watched script is polled on its own, so watching is bounded. Defaults to whether the page's fetch is sealed. */
 sealed?:boolean;
}
interface Session {artifact:LightningArtifact;repository:AssetSwapRepository;client:SwapClient;view:IWallet;release:()=>Promise<void>;off:()=>void;initialized:boolean;accepting:boolean;funding?:Promise<void>;starting?:Promise<void>;retiring?:Promise<void>;needsFundingRetry?:boolean;quote?:Quote;closing?:Promise<void>}
async function startClient(session:Session){
 session.starting=Promise.resolve().then(()=>session.client.start());
 try{await session.starting;}finally{session.starting=undefined;}
}
function fundingRecipient(input:FundingParams,expiresAt:number|undefined){
 const reject=()=>{throw new Error('Private swaps can fund only their verified HTLC');};
 if('recipients' in input&&(Object.keys(input).some(k=>!['recipients','maxChangeFee','validUntil'].includes(k))||input.maxChangeFee!==0||
  input.validUntil!==undefined&&input.validUntil!==expiresAt||!Array.isArray(input.recipients)||input.recipients.length!==1))return reject();
 const payment='recipients' in input?input.recipients[0]:input;
 if(!payment||Object.keys(payment).some(k=>!['address','amount'].includes(k))||typeof payment.address!=='string'||!Number.isSafeInteger(payment.amount)||payment.amount!<=0)return reject();
 return payment;
}
function matchesSend(artifact:LightningArtifact,record:CorridorSwapRecord){
 if(artifact.kind!=='send'||record.id!==artifact.quoteId||record.expiresAt!==artifact.expiresAt||record.route.give.corridor!=='arkade'||!isBtcAssetLenient(record.route.give.asset))return false;
 if(artifact.bitcoinTerms!==undefined)return record.kind==='onchain_send'&&bitcoinTerms(record).binding===artifact.bitcoinTerms;
 return record.kind==='lightning_send'&&record.route.take.corridor==='lightning';
}
async function recoveryFactory(){
 const legacy=await import('@arkade-os/swap-legacy');
 return legacy.createSwapClient as unknown as typeof createSwapClient;
}
export async function createPrivateLightning(options:PrivateLightningOptions):Promise<PrivateLightningService>{
 const {wallet,companion,journal,repositoryFor=name=>new LightningSwapRepository(name),clientFactory=createSwapClient,acquireSession=acquireLightningSession,legacyRecovery=true,onError,signal,sealed=isSealedFetch(globalThis.fetch),executorUrl=EXECUTOR_BASE,...settings}=options;
 const config={...settings,corridors:{...settings.corridors,onchain:{...settings.corridors?.onchain,chain:{provider:companion.onchainProvider}}}};
 if(signal?.aborted)throw new Error('Lightning startup was cancelled');
 const operations=new AbortController(),cancel=()=>operations.abort();
 signal?.addEventListener('abort',cancel,{once:true});
 const waitForStartup=<T>(work:Promise<T>)=>new Promise<T>((resolve,reject)=>{
  if(!signal)return void work.then(resolve,reject);
  const stopped=()=>reject(new Error('Lightning startup was cancelled'));
  if(signal.aborted){void work.catch(()=>{});return stopped();}
  signal.addEventListener('abort',stopped,{once:true});
  work.then(value=>{signal.removeEventListener('abort',stopped);resolve(value);},error=>{signal.removeEventListener('abort',stopped);reject(error);});
 });
 const owner=await waitForStartup(lightningOwner(companion)),pool=wallet.pool.status.pool!.token,namespace=`shielded-lightning-${owner}-${pool}`;
 const sessions=new Map<string,Session>(),listeners=new Set<(update:SwapUpdate)=>void>(),updates=new Map<string,SwapUpdate>();
 const payouts=new Map<string,LightningPayout>(),shielding=new Map<string,Promise<void>>(),shieldingControllers=new Map<string,AbortController>();
 const exiting=new Map<string,()=>Promise<void>>(),exitScripts=new Set<string>();
 const boarding=new Map<string,{script:string;onchain:string;address:string;artifact:string;received:AbortController}>(),bitcoinPayouts=new Set<string>(),retiredBitcoin=new Set<string>(),boarded=new Set<string>();
 const receipts=new Map<string,CorridorSwapRecord>();
 // A failed payout watch is retried on every pass and reported once; only a swap that fails to open or start is parked.
 const unopenable=new Set<string>(),unwatched=new Set<string>();
 let stopped=false,timer:ReturnType<typeof setTimeout>|undefined,legacy:SwapClient|undefined,legacyRepository:AssetSwapRepository|undefined,releaseLegacy:(()=>Promise<void>)|undefined,offLegacy:(()=>void)|undefined;
 // RFQ sessions never create asset offers. Replaying all companion transactions for each SDK offer scan links unrelated scripts.
 const marketWallet=new Proxy(companion,{get(target,key){if(key==='getTransactionHistory')return async()=>[];const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;}});
 const discoveryRepository=repositoryFor(`${namespace}-markets`),discovery=clientFactory({...config,wallet:marketWallet,repository:discoveryRepository,policy:{drive:'readonly'}});
 const freshResolve=async(input:Parameters<SwapClient['resolve']>[0])=>{const client=clientFactory({...config,wallet:marketWallet,repository:discoveryRepository,policy:{drive:'readonly'}});try{await client.markets();return await client.resolve(input);}finally{await client[Symbol.asyncDispose]();}};
 const forward=(update:SwapUpdate)=>{updates.set(update.swap.id,update);for(const listener of listeners)try{listener(update);}catch{}};
 const report=(error:unknown)=>{try{onError?.(error instanceof Error?error:new Error(String(error)));}catch{}};
 // A pass runs every 20 s over the same coins, so a notice the page already carried is not news again.
 const reported=new Set<string>();
 const reportOnce=(outpoint:string,error:unknown)=>{const seen=`${outpoint}\n${error instanceof Error?error.message:String(error)}`;if(reported.has(seen))return;reported.add(seen);report(error);};
 const repairReceipt=async(artifact:LightningArtifact,repository:AssetSwapRepository)=>{
  if(artifact.kind!=='send'||!artifact.quoteId)return;
  try{
   if(!artifact.bitcoinTerms)await repairLightningReceipt(repository,companion.indexerProvider,artifact.quoteId);
   const record=await repository.getSwapRecord(artifact.quoteId);
   if(record?.family!=='rfq'||!record.fundingTxid||!/^[0-9a-f]{64}$/.test(record.fundingTxid)||!Number.isSafeInteger(Number(record.give.amount))||Number(record.give.amount)<=0)return;
   if(artifact.bitcoinTerms?matchesSend(artifact,record):record.kind==='lightning_send'&&record.state==='settled'&&!record.refundTxid){receipts.set(record.id,record);wallet.changed();}
  }
  catch(error){report(error instanceof ReceiptStoreCompatibilityError?error:new Error('A saved Lightning receipt could not be verified; it remains unchanged.'));}
 };
 const assertOpen=()=>{if(stopped)throw new Error('Private Lightning service is closed');};
 // A claim of ours can be public before it confirms and before any answer names it, so a swap's last word comes from the record as it stands, not from the clock. The cached receipt is only refreshed at a terminal outcome; with no live record nothing is claimed either way.
 const claimOut=async(artifact:LightningArtifact|undefined,id:string):Promise<boolean|undefined>=>{
  const repository=artifact&&sessions.get(artifact.id)?.repository;
  if(!repository)return undefined;
  const stored=await repository.getSwapRecord(id).catch(()=>undefined);
  if(stored?.family!=='rfq')return undefined;
  const profile=stored.profile as {claimTxid?:unknown;claimSubmittedAt?:unknown;claimBroadcastAt?:unknown;claimAttempts?:unknown};
  return typeof profile.claimTxid==='string'||Number.isFinite(profile.claimSubmittedAt)||Number.isFinite(profile.claimBroadcastAt)||(Array.isArray(profile.claimAttempts)&&profile.claimAttempts.length>0);
 };
 const getActivityHistory=async():Promise<Activity[]>=>{
  assertOpen();
  const manager=await companion.getContractManager(),[contracts,spends,artifacts,recoveries]=await Promise.all([manager.getContractsWithVtxos(undefined,undefined,{unspentOnly:false}),journal.list(String(wallet.self.owner),pool),journal.artifacts(owner,pool),recovery.list()]);
  const byOutpoint=new Map(recoveries.map(record=>[record.outpoint,record]));
  const rows=new Map<string,Activity>();
  for(const record of receipts.values()){
   const amount=Number(record.give.amount),createdAt=record.createdAt*1000,txid=record.fundingTxid!,delivered=Number(record.take?.amount),invoice=record.route?.take.instrument,description=invoice?.kind==='invoice'?invoiceDescription(invoice.bolt11):undefined,source=artifacts.find(a=>a.quoteId===record.id),to=source?.lightning;
   if(record.kind==='onchain_send'&&invoice?.kind==='address'){
    const id=`shielded-bitcoin:send:${record.id}`,refunded=record.state==='refunded',claimed=record.state==='settled'&&!record.refundTxid,settled=claimed||refunded;
    const claim=record.profile.claimTxid,payBy=settled?undefined:swapPayBy(record);
    // Asked while the swap is pending, not only past the time: a claim is usually public within minutes, and until then the panel must not invite a second payment.
    // The grace belongs to the failure alone: the driver may decide at the time itself and store the attempt a moment later.
    const out=payBy!==undefined?await claimOut(source,record.id):undefined;
    const failed=out===false&&payBy!==undefined&&Date.now()>payBy*1000+CLAIM_GRACE_MS;
    // While the last step is still this wallet's: until when it can make it, and from when the sats come back if it does not.
    const metadata={fundingTxid:txid,to:invoice.address,delivered,...(claimed&&typeof claim==='string'&&/^[0-9a-f]{64}$/.test(claim)?{onchainTxid:claim}:{}),
     ...(payBy!==undefined?{payBy,...(out===true?{claimSent:true}:failed?{unpaid:true}:{}),...(Number.isSafeInteger(record.refundLocktime)?{refundFrom:record.refundLocktime}:{})}:{})};
    rows.set(id,{id,amount:-amount,createdAt,settled,intent:{kind:'onchain-swap',label:claimed?'Sent on-chain':refunded?'Bitcoin swap refunded':'Sending on-chain',outcome:claimed?'claimed':refunded?'refunded':'pending',metadata},
     txs:[{key:{boardingTxid:'',commitmentTxid:'',arkTxid:txid},type:TxType.TxSent,amount,createdAt,settled}]});
    continue;
   }
   rows.set(`shielded-lightning:send:${record.id}`,{id:`shielded-lightning:send:${record.id}`,amount:-amount,createdAt,settled:true,intent:{kind:'lightning-send',label:'Sent over Lightning',outcome:'paid',metadata:{fundingTxid:txid,...(Number.isSafeInteger(delivered)?{delivered}:{}),...(description?{description}:{}),...(to?{to}:{})}},
    txs:[{key:{boardingTxid:'',commitmentTxid:'',arkTxid:txid},type:TxType.TxSent,amount,createdAt,settled:true}]});
  }
  // An on-chain deposit the executor has not boarded yet: the wallet saw it, so Activity names it before any coin exists in the pool.
  for(const artifact of artifacts){
   if(artifact.kind!=='bitcoin')continue;
   const state=await bitcoinState(artifact.id);
   for(const coin of state.seen??[]){
    const point=`${coin.txid}:${coin.vout}`,id=`shielded-bitcoin:boarding:${point}`;
    // Asked for as often as it may be: the row stops promising a move it is no longer working towards.
    const stuck=(state.tries?.[point]??0)>=BITCOIN_REGISTER_TRIES;
    rows.set(id,{id,amount:coin.value,createdAt:coin.at,settled:false,intent:{kind:'lightning-receive',label:'Bitcoin deposit',outcome:stuck?'stuck':coin.confirmed?'shielding':'received',metadata:{rail:'bitcoin',stage:'boarding'}},
     txs:[{key:{boardingTxid:coin.txid,commitmentTxid:'',arkTxid:''},type:TxType.TxReceived,amount:coin.value,createdAt:coin.at,settled:false}]});
   }
  }
  for(const {contract,vtxos} of contracts){
   if(boarding.has(contract.script)){
    for(const coin of vtxos){
     if(coin.script!==contract.script||isVtxoSpent(coin)||coin.assets?.length)continue;
     const point=`${coin.txid}:${coin.vout}`,id=`shielded-bitcoin:boarding:${point}`,createdAt=coin.createdAt.getTime(),now=Date.now();
     if((await journal.getReceiveState<{txid?:string}>(owner,pool,`bitcoin-forward:${point}`))?.txid)continue;
     const aged=coin.isSwept?'swept':coin.expiresAt instanceof Date&&coin.expiresAt.getTime()<=now?'expired':tooLate(coin,now)?'expiring':undefined;
     // The executor has taken it, so the wait for a Bitcoin confirmation is over whatever the pool still owes it.
     rows.set(id,{id,amount:coin.value,createdAt,settled:false,intent:{kind:'lightning-receive',label:'Bitcoin deposit',outcome:aged??'shielding',metadata:{rail:'bitcoin',stage:'boarding'}},
      txs:[{key:{boardingTxid:'',commitmentTxid:'',arkTxid:coin.txid},type:TxType.TxReceived,amount:coin.value,createdAt,settled:false}]});
    }
    continue;
   }
   if(!payouts.has(contract.script))continue;
   for(const coin of vtxos){
    if(coin.script!==contract.script)continue;
    const outpoint=`${coin.txid}:${coin.vout}`,attempts=spends.filter(record=>record.kind==='shield'&&record.reference===outpoint);
    const recoveryState=byOutpoint.get(outpoint),source=artifacts.find(a=>a.script===contract.script);
    // A completed exit spent its payout on-chain and left no shield attempt behind; the SDK's own history carries that spend.
    if(source?.kind==='exit'&&isVtxoSpent(coin)&&!attempts.length&&!recoveryState)continue;
    const now=Date.now(),aged=isVtxoSpent(coin)?undefined:coin.isSwept?'swept':coin.expiresAt instanceof Date&&coin.expiresAt.getTime()<=now?'expired':tooLate(coin,now)?'expiring':undefined;
    const outcome=recoveryState?.state==='complete'?'onchain-recovered':recoveryState?.state==='shielded'?'shielded':recoveryState?'onchain-recovery':attempts.some(r=>r.state==='included')?'shielded':attempts.some(r=>r.state==='prepared')||shielding.has(outpoint)?'shielding':aged?aged:BigInt(coin.value)-feeOn(wallet,BigInt(coin.value),coin,feeRefused(attempts,outpoint))<BigInt(DUST)?'below-minimum':attempts.length?'retrying':'received';
    const id=`shielded-lightning:receive:${outpoint}`,createdAt=coin.createdAt.getTime(),settled=!coin.isPreconfirmed,shieldTxid=attempts.find(r=>r.state==='included'&&r.txid)?.txid;
    rows.set(id,{id,amount:coin.value,createdAt,settled,intent:{kind:'lightning-receive',label:source?.kind==='bitcoin'?'Received on-chain':source?.bitcoinTerms?'Bitcoin swap refund':source?.kind==='send'?'Lightning refund':source?.kind==='exit'?'On-chain exit payout':'Received via Lightning',outcome,metadata:{outpoint,...(source?.kind==='bitcoin'?{rail:'bitcoin'}:{}),...(shieldTxid?{shieldTxid}:{})}},
     txs:[{key:{boardingTxid:'',commitmentTxid:'',arkTxid:coin.txid},type:TxType.TxReceived,amount:coin.value,createdAt,settled}]});
   }
  }
  for(const saved of recoveries){
   const id=`shielded-lightning:receive:${saved.outpoint}`;if(rows.has(id))continue;
   const amount=saved.quote.vtxos[0]!.value!,createdAt=saved.createdAt,txid=saved.outpoint.split(':')[0]!,outcome=saved.state==='complete'?'onchain-recovered':saved.state==='shielded'?'shielded':'onchain-recovery';
   rows.set(id,{id,amount,createdAt,settled:false,intent:{kind:'lightning-receive',label:'Lightning payout recovery',outcome,metadata:{outpoint:saved.outpoint}},txs:[{key:{boardingTxid:'',commitmentTxid:'',arkTxid:txid},type:TxType.TxReceived,amount,createdAt,settled:false}]});
  }
  return [...rows.values()].sort((a,b)=>b.createdAt-a.createdAt);
 };
 const close=(session:Session)=>session.closing??=(async()=>{await session.funding?.catch(()=>{});await session.starting?.catch(()=>{});await session.retiring?.catch(()=>{});session.off();await session.client[Symbol.asyncDispose]();await session.repository[Symbol.asyncDispose]?.();await session.release();sessions.delete(session.artifact.id);})();
 const acquireStartupSession=async(name:string)=>{
  const work=acquireSession(name);
  try{return await waitForStartup(work);}
  catch(error){if(signal?.aborted)void work.then(release=>release(),()=>{}).catch(()=>{});throw error;}
 };
 const bind=(session:Session)=>{session.off=session.client.onUpdate(update=>{
  if(session.artifact.quoteId&&update.swap.id!==`rfq:${session.artifact.quoteId}`)return;
  forward(update);if(!terminal.has(update.outcome)||session.artifact.state!=='accepted'||session.retiring)return;
  const retiring=(async()=>{
   // The first poll reports outcomes before it persists them and installs the driver's timers.
   await session.starting;
   if(session.artifact.kind==='send'){
    const funding=await journal.get(String(wallet.self.owner),pool,`lightning-fund-${session.artifact.index}`);
    if(funding?.state==='prepared')return;
    if(funding?.state==='included'&&![session.artifact.bitcoinTerms?'claimed':'paid','refunded'].includes(update.outcome)){report(new Error(session.artifact.bitcoinTerms?'Bitcoin swap funding is confirmed and still needs recovery.':'Lightning funding is confirmed and still needs HTLC recovery.'));return;}
    await repairReceipt(session.artifact,session.repository);
   }
   session.artifact.state='ended';await journal.updateArtifact(owner,pool,session.artifact);await scan();
  })();session.retiring=retiring;
  void retiring.then(async()=>{if(artifactEnded(session.artifact)&&session.initialized&&!session.accepting&&!session.funding)await close(session);}).catch(report).finally(()=>{if(session.retiring===retiring)session.retiring=undefined;});
 });};
 const scan=async()=>{
  if(stopped||!payouts.size)return;
  let spends:Awaited<ReturnType<typeof journal.list>>|undefined;
  for(const coin of await companion.getVtxos({withRecoverable:false})){
   const payout=payouts.get(coin.script),outpoint=`${coin.txid}:${coin.vout}`;
   const incoming=boarding.get(coin.script);
   if(incoming&&!shielding.has(outpoint)&&!coin.assets?.length&&!isVtxoSpent(coin)){
    // One deposit of two is boarded: a look drops that one from the waiting rows and leaves the other where it is.
    if(!boarded.has(incoming.artifact)){boarded.add(incoming.artifact);void bitcoinArtifact(incoming.artifact).then(artifact=>artifact&&bitcoinLook(artifact)).catch(error=>reportOnce(`bitcoin-address:${incoming.artifact}`,error));}
    incoming.received.abort();
    // Forwarding takes the deposit out of the contract the executor renews, and its payout would keep the old expiry.
    if(tooLate(coin,Date.now()))continue;
    const task=(async()=>{
     const release=await acquireSession(`${namespace}-boarding-${outpoint}`).catch(error=>{
      if(error instanceof LightningSessionBusy)return undefined;
      throw error;
     });
     if(!release)return;
     try{await forwardBitcoin(companion,coin,incoming,journal,owner,pool,operations.signal);}finally{await release();}
    })();
    shielding.set(outpoint,task);
    void task.catch(error=>reportOnce(outpoint,error)).finally(()=>{shielding.delete(outpoint);if(!stopped)wallet.changed();});
    continue;
   }
   if(!payout||coin.assets?.length||exiting.has(coin.script)||shielding.has(outpoint)||await recovery.held(outpoint))continue;
   const attempts=(spends??=await journal.list(String(wallet.self.owner),pool)).filter(r=>r.kind==='shield'&&r.reference===outpoint);
   if(shielding.has(outpoint))continue;
   const fee=feeOn(wallet,BigInt(coin.value),coin,feeRefused(attempts,outpoint)),below=BigInt(coin.value)-fee<BigInt(DUST);
   // A saved attempt goes on regardless, since only the pool's verdict frees its payout. A new one waits out a pause unreported: the page's banner says why.
   if((below||tooLate(coin,Date.now())||wallet.depositFeePaused)&&!attempts.some(r=>r.state==='prepared')){
    if(below)reportOnce(outpoint,new Error(`This individual Lightning payout is below the pool minimum of ${DUST} sats${fee?` after its ${fee}-sat deposit fee`:''} and cannot be shielded alone.`));
    continue;
   }
   const reserved=exitScripts.has(coin.script)?await acquireSession(exitReservation(owner,coin.script)).catch(()=>undefined):async()=>{};
   if(!reserved)continue;
   const controller=new AbortController();shieldingControllers.set(outpoint,controller);
   const task=(async()=>{try{
    const release=await acquireSession(recoveryLock(owner,outpoint)).catch(error=>{
     if(error instanceof LightningSessionBusy)return undefined;
     throw error;
    });
    if(!release)return;
    try{
    if(await recovery.held(outpoint))return;
    const attempts=(await journal.list(String(wallet.self.owner),pool)).filter(record=>record.kind==='shield'&&record.reference===outpoint),existing=attempts.find(record=>record.state!=='dropped'),baseId=`lightning-shield-${outpoint}`;
    let id=existing?.id??baseId;
    if(!existing&&attempts.length){let suffix=attempts.length;do{id=`${baseId}-${suffix++}`;}while(attempts.some(record=>record.id===id));}
    const handle=await wallet.shieldLightning(coin,lightningSigner(companion,payout.descriptor),journal,{id,reference:outpoint,...(bitcoinPayouts.has(coin.script)?{bitcoin:true}:{}),signal:AbortSignal.any([operations.signal,controller.signal])});await handle.settled();
   }finally{await release();}}finally{await reserved();}})();
   shielding.set(outpoint,task);wallet.changed();void task.catch(error=>reportOnce(outpoint,error)).finally(()=>{shielding.delete(outpoint);shieldingControllers.delete(outpoint);wallet.changed();});
  }
 };
 const validatePayouts=async(records:LightningPayout[],startupSignal?:AbortSignal)=>{
  assertOpen();const manager=await waitForStartup(companion.getContractManager()),contracts=await waitForStartup(manager.getContracts());
  if(startupSignal?.aborted)throw new Error('Lightning startup was cancelled');
  const scripts:DefaultVtxo.Script[]=[];
  for(const record of records){
   const contract=contracts.find(c=>c.script===record.script),pubKey=deriveDescriptorLeafPubKey(record.descriptor);
   lightningSigner(companion,record.descriptor);
   if(!contract||contract.type!=='default'||contract.address!==record.address||contract.metadata?.signingDescriptor!==record.descriptor||contract.params.pubKey!==hex.encode(pubKey))throw new Error('Lightning payout contract does not match its recoverable descriptor');
   const script=new DefaultVtxo.Script({pubKey,serverPubKey:hex.decode(String(contract.params.serverPubKey)),csvTimelock:sequenceToTimelock(Number(contract.params.csvTimelock))});
   if(hex.encode(script.pkScript)!==record.script||hex.encode(ArkAddress.decode(record.address).pkScript)!==record.script)throw new Error('Lightning payout script does not match its contract');
   scripts.push(script);
  }
  return scripts;
 };
 const recoveryOptions=async(outpoint:string)=>{
  assertOpen();const parsed=/^([0-9a-f]{64}):(0|[1-9]\d*)$/.exec(outpoint),vout=Number(parsed?.[2]);
  if(!parsed||!Number.isSafeInteger(vout)||vout>0xffffffff)throw new Error('Invalid Lightning payout outpoint');
  const requested={txid:parsed[1]!,vout},{vtxos}=await companion.indexerProvider.getVtxos({outpoints:[requested]}),coin=vtxos[0];
  if(vtxos.length!==1||!coin||coin.txid!==requested.txid||coin.vout!==vout||isVtxoSpent(coin)||coin.isSwept||coin.assets?.length)throw new Error('This Lightning payout is missing, spent, swept or carries an asset.');
  const payout=payouts.get(coin.script);if(!payout)throw new Error('This output is not a saved Lightning payout for this wallet.');
  const [script]=await validatePayouts([payout]);
  const attempts=await journal.list(String(wallet.self.owner),pool);
  if(attempts.some(r=>r.kind==='shield'&&r.reference===outpoint&&r.state==='included'))throw Object.assign(new Error('This Lightning payout is already shielded.'),{code:'lightning-payout-shielded'});
  const onchain=await OnchainWallet.create(companion.identity,'mutinynet',companion.onchainProvider);
  return {options:{wallet:companion,onchainWallet:onchain,sweepAddress:onchain.address,vtxos:[requested],networkName:'mutinynet' as const},coin,script:script!};
 };
 const quoteRecovery=async(outpoint:string):Promise<ExitQuote>=>{
  const {options,coin,script}=await recoveryOptions(outpoint),quote=await UnilateralExit.estimate(options);
  assertOpen();const info=quote.vtxos[0],delay=script!.options.csvTimelock;
  if(quote.vtxos.length!==1||info?.outpoint!==outpoint)throw new Error('The recovery quote does not match this Lightning payout.');
  if(info.skipped)throw new Error(`Onchain recovery is unavailable: ${info.skipped}`);
  if(info.value!==coin.value||info.delay?.type!==delay.type||BigInt(info.delay.value)!==delay.value||quote.totals.recoveredSats<=0)throw new Error('The recovery quote does not match the original payout contract.');
  recovery.remember(outpoint,quote);return quote;
 };
 const recovery=createLightningRecovery({owner,pool,companion,journal,acquireSession,options:async outpoint=>(await recoveryOptions(outpoint)).options,
  stopShielding:async outpoint=>{shieldingControllers.get(outpoint)?.abort();await shielding.get(outpoint)?.catch(()=>{});},
  reconcileShielding:outpoint=>wallet.reconcileLightningPayout(outpoint,journal),changed:()=>wallet.changed(),report});
 const lnurlIndex=(descriptor:string)=>Number(/\/2\/7\/(\d+)\)$/.exec(descriptor)?.[1]??NaN);
 // Sealed: only the newest Lightning address payouts stay watched, and a swap script the retirer retained stays retained. Unsealed, everything is watched as before.
 const watchPlan=async(manager:Awaited<ReturnType<Wallet['getContractManager']>>,records:LightningPayout[])=>{
  const plan=new Map<string,'watched'|'retained'>(records.map(record=>[record.script,'watched']));
  if(!sealed)return plan;
  const current=new Map((await manager.getContracts()).map(contract=>[contract.script,contract.watch??'watched']));
  for(const record of records)if(current.get(record.script)==='retained')plan.set(record.script,'retained');
  const lnurl=[...new Map([...payouts.values(),...records].map(payout=>[payout.script,payout])).values()].filter(payout=>Number.isSafeInteger(lnurlIndex(payout.descriptor)));
  // One registered past the window is retained at once, on purpose: the SDK read its contract from the indexer as it created it, so a coin already there is in the store the scan reads.
  lnurl.sort((a,b)=>lnurlIndex(b.descriptor)-lnurlIndex(a.descriptor)).forEach((payout,rank)=>{const state=rank<=PRIVATE_PAYOUT_WINDOW?'watched':'retained';if(plan.has(payout.script)||current.get(payout.script)!==state)plan.set(payout.script,state);});
  return plan;
 };
 let planned:Promise<unknown>=Promise.resolve();
 const registerPayouts=async(records:LightningPayout[],rescan=true,signal?:AbortSignal)=>{
  const assertActive=()=>{if(stopped||signal?.aborted)throw new Error('Private Lightning service is closed');};
  assertActive();await validatePayouts(records,signal);assertActive();const manager=await waitForStartup(companion.getContractManager());assertActive();
  await waitForStartup(journal.savePayouts(owner,pool,records));assertActive();
  const apply=async()=>{
   const plan=await waitForStartup(watchPlan(manager,records)),registering=new Set(records.map(record=>record.script));assertActive();
   // Recorded only once watched, so a failed watch is retried; an event missed meanwhile is caught by the scan that follows.
   for(const record of records){await waitForStartup(manager.setContractWatchState(record.script,plan.get(record.script)!));assertActive();payouts.set(record.script,record);}
   for(const [script,state] of plan)if(!registering.has(script)){await waitForStartup(manager.setContractWatchState(script,state));assertActive();}
  };
  const turn=sealed?planned.then(apply):apply();if(sealed)planned=turn.catch(()=>{});await turn;
  wallet.changed();
  if(rescan)await scan();
 };
 // Sealed: a swap's script is single-use, so once its swap has ended and a fresh sync finds no unspent coin on it, nothing is left to poll for. The sync goes through the manager, so the store a retained script is read from never keeps a coin the indexer has seen spent.
 const retireScripts=async()=>{
  const manager=await companion.getContractManager(),retained=new Set((await manager.getContracts()).filter(contract=>contract.watch==='retained').map(contract=>contract.script));
  for(const {state,script,kind} of await journal.artifacts(owner,pool)){
   if(kind==='bitcoin')continue;
   if(stopped)return;
   if(state!=='ended'||!script||retained.has(script)||exiting.has(script))continue;
   // Each script on its own: one that fails is tried again next tick and holds up none after it.
   try{
    const synced=(await manager.getContractsWithVtxos({script:[script]},undefined,{maxSyncAgeMs:0,unspentOnly:true,requireSynced:true})).find(row=>row.contract.script===script);
    if(synced&&!synced.vtxos.some(coin=>!isVtxoSpent(coin)&&!coin.isSwept)&&!stopped)await manager.setContractWatchState(script,'retained');
   }catch{}
  }
 };
 let retirement:Promise<void>|undefined;
 const retire=()=>sealed?retirement??=retireScripts().catch(()=>{}).finally(()=>{retirement=undefined;}):Promise.resolve();
 const watchPayout=async(artifact:LightningArtifact,startupSignal?:AbortSignal)=>{
  if(!artifact.descriptor||!artifact.address||!artifact.script||!artifact.serverPubKey||!artifact.csvTimelock)throw new IncompleteArtifact('Incomplete saved Lightning artifact');
  const pubKey=deriveDescriptorLeafPubKey(artifact.descriptor),manager=await waitForStartup(companion.getContractManager());
  await waitForStartup(manager.createContract({type:'default',script:artifact.script,address:artifact.address,watch:'watched',
   params:{pubKey:hex.encode(pubKey),serverPubKey:artifact.serverPubKey,csvTimelock:artifact.csvTimelock},metadata:{signingDescriptor:artifact.descriptor}}));
  if(startupSignal?.aborted)throw new Error('Lightning startup was cancelled');
  return {id:artifact.id,descriptor:artifact.descriptor,address:artifact.address,script:artifact.script};
 };
 const bitcoinKey=(id:string)=>`bitcoin-address:${id}`;
 const bitcoinState=(id:string)=>journal.getReceiveState<BitcoinAddressState>(owner,pool,bitcoinKey(id)).then(state=>state??{});
 const bitcoinArtifact=async(id:string)=>(await journal.artifacts(owner,pool)).find(artifact=>artifact.id===id&&artifact.kind==='bitcoin'&&artifact.boarding);
 // Every write of a receive state reads it first, so they go one at a time: a payment remembered beside a look must not drop either.
 let bitcoinWrites:Promise<unknown>=Promise.resolve();
 const saveBitcoinState=(id:string,change:(state:BitcoinAddressState)=>BitcoinAddressState)=>{
  const next=bitcoinWrites.then(async()=>{await journal.saveReceiveState(owner,pool,bitcoinKey(id),change(await bitcoinState(id)));});
  bitcoinWrites=next.catch(()=>{});
  return next;
 };
 const trackBitcoin=async(artifact:LightningArtifact)=>{
  bitcoinPayouts.add(artifact.script!);
  if(artifactDescriptor(companion,artifact,8)!==artifact.descriptor)throw new Error('The saved Bitcoin receive key changed.');
  const row=await waitForStartup(watchBitcoin(companion,artifact,artifactDescriptor(companion,artifact,9)));
  // A restore that stopped between its watch calls and its saved state left them retained; nothing else would ever put them back.
  if(!retiredBitcoin.has(artifact.id)){
   const manager=await waitForStartup(companion.getContractManager());
   for(const script of [row.script,row.onchain]){await manager.setContractWatchState(script,'watched');await manager.setContractState(script,'active');}
  }
  if(!boarding.has(row.script)){
   const received=new AbortController();
   // A payment is seen once, in this session or a later one, and the address is never shown again. A look names it in Activity at once.
   received.signal.addEventListener('abort',()=>{
    void saveBitcoinState(artifact.id,state=>({...state,paid:true})).catch(report);
    if(!boarded.has(artifact.id))void bitcoinLook(artifact).catch(()=>{});
   },{once:true});
   boarding.set(row.script,{...row,artifact:artifact.id,received});
  }
  return boarding.get(row.script)!;
 };
 const renewed=new Set<string>();
 const watchArtifact=async(artifact:LightningArtifact,startupSignal?:AbortSignal)=>{
  const payout=await watchPayout(artifact,startupSignal);
  if(artifact.kind==='bitcoin')await trackBitcoin(artifact);
  return payout;
 };
 /** A coin worth less than its own boarding and one renewal cannot reach the pool, so it never costs a request and never claims a row. */
 const bitcoinFloor=(artifact:LightningArtifact)=>DUST+artifact.boarding!.params.maxFee*2;
 // One explorer read of the address. The attempt is recorded before the read, so an explorer that is down is asked once an hour, not on every pass.
 const bitcoinLook=async(artifact:LightningArtifact)=>{
  const now=Date.now(),floor=bitcoinFloor(artifact);
  await saveBitcoinState(artifact.id,state=>({...state,lookedAt:now}));
  const coins=await companion.onchainProvider.getCoins(artifact.boarding!.address);
  const found=coins.filter(coin=>coin.value>=floor&&/^[0-9a-f]{64}$/.test(coin.txid)&&Number.isSafeInteger(coin.vout)&&coin.vout>=0);
  let seen:NonNullable<BitcoinAddressState['seen']>=[];
  await saveBitcoinState(artifact.id,state=>{
   const before=state.seen??[];
   seen=found.map(coin=>{
    const old=before.find(entry=>entry.txid===coin.txid&&entry.vout===coin.vout),confirmed=!!coin.status?.confirmed;
    const mined=Number(coin.status?.block_time);
    const confirmedAt=confirmed?old?.confirmedAt??(Number.isSafeInteger(mined)&&mined>0?mined*1000:now):undefined;
    const at=Math.min(old?.at??now,confirmedAt??now);
    return {txid:coin.txid,vout:coin.vout,value:coin.value,confirmed,at,...(confirmedAt!==undefined?{confirmedAt}:{})};
   });
   if(seen.length!==before.length)wallet.changed();
   return {...state,seen};
  });
  return seen;
 };
 /** The two Arkade scripts of one address in one indexer read; a retained row is refreshed because the filter names its script. */
 const bitcoinCoins=async(scripts:string[])=>{
  const manager=await companion.getContractManager();
  const rows=await manager.getContractsWithVtxos({script:scripts},undefined,{maxSyncAgeMs:0,unspentOnly:true,requireSynced:true});
  return rows.filter(row=>scripts.includes(row.contract.script)).flatMap(row=>row.vtxos.filter(coin=>!isVtxoSpent(coin)&&!coin.isSwept));
 };
 // A coin on any of the three scripts puts the watch back on all three; the saved state comes last, so a failure in between is repaired by the next pass.
 const restoreBitcoin=async(artifact:LightningArtifact,scripts:string[])=>{
  const manager=await companion.getContractManager();
  retiredBitcoin.delete(artifact.id);
  // Before the payout scan that follows, so the deposit is forwarded out of the renewal contract and not read as a payout.
  await trackBitcoin(artifact);
  for(const script of scripts)await manager.setContractState(script,'active');
  await registerPayouts([await watchPayout(artifact)],true,operations.signal);
  await saveBitcoinState(artifact.id,state=>({...state,retired:false}));
 };
 // The executor lets go of a watch that never held a coin, so a deposit it has not taken asks for both again: at most once an hour, and a few times for one coin.
 const registerBitcoinAgain=async(artifact:LightningArtifact,coins:{txid:string;vout:number}[])=>{
  const state=await bitcoinState(artifact.id),point=coins.map(coin=>`${coin.txid}:${coin.vout}`).find(point=>(state.tries?.[point]??0)<BITCOIN_REGISTER_TRIES);
  if(point===undefined)return;
  if(state.registeredAt!==undefined&&Date.now()-state.registeredAt<BITCOIN_REGISTER_MS)return;
  await saveBitcoinState(artifact.id,current=>({...current,registeredAt:Date.now(),tries:{...current.tries,[point]:(current.tries?.[point]??0)+1}}));
  await reviveBitcoin(companion,artifact.boarding!,artifactDescriptor(companion,artifact,9),executorUrl,operations.signal);
 };
 // A single-use address is polled for ever otherwise. The pass that ends it has just read all three scripts and found nothing on them.
 const retireBitcoin=async(artifact:LightningArtifact,scripts:string[])=>{
  const manager=await companion.getContractManager();
  for(const script of scripts){
   if(stopped||operations.signal.aborted)return;
   await manager.setContractWatchState(script,'retained');await manager.setContractState(script,'inactive');
  }
  await manager.syncOnchain?.();
  retiredBitcoin.add(artifact.id);
  await saveBitcoinState(artifact.id,state=>({...state,retired:true}));
 };
 // One address: the look it is due, then what the look says, then its renewal. An ended address is looked at once a day for as long as the journal holds it.
 const bitcoinPass=async(artifact:LightningArtifact)=>{
  const now=Date.now(),ended=retiredBitcoin.has(artifact.id),state=await bitcoinState(artifact.id);
  const end=bitcoinAddressEnd(artifact)*1000,deep=ended||now-artifact.createdAt>=BITCOIN_END_DELAY;
  // The day is counted to a different moment each time, so the round of an ended address does not fall on the same beat twice.
  const wait=(ended?BITCOIN_LOOK_MS:BITCOIN_REGISTER_MS)+(ended?Math.floor(Math.random()*BITCOIN_PAUSE_SPREAD_MS):0);
  const due=state.lookedAt===undefined||now-state.lookedAt>=wait;
  if(!due&&renewed.has(artifact.id))return;
  let seen=state.seen??[],unread:unknown;
  // An explorer that is down says nothing about the two Arkade scripts, so the rest of the pass goes on from the last look; an ended address is due again in an hour, not a day.
  if(due)try{seen=await bitcoinLook(artifact);}catch(error){
   unread=error;
   if(ended)await saveBitcoinState(artifact.id,current=>({...current,lookedAt:now-BITCOIN_LOOK_MS+BITCOIN_REGISTER_MS}));
  }
  if(stopped||operations.signal.aborted)return;
  // Without its rebuilt contracts the address is never let go, however old: only they say where a boarded deposit lies.
  let held:{script:string;onchain:string}|undefined;
  if(due)try{held=await trackBitcoin(artifact);}catch(error){if(!unwatched.has(artifact.id)){unwatched.add(artifact.id);report(error);}}
  const scripts=held?[artifact.script!,held.script,held.onchain]:[];
  const inside=deep&&held?await bitcoinCoins(scripts):[];
  if(stopped||operations.signal.aborted)return;
  // A confirmation less than an hour old is still the executor's to take; before that nothing is asked for again.
  const lapsed=seen.filter(coin=>ended||coin.confirmed&&now-(coin.confirmedAt??now)>=BITCOIN_REGISTER_MS);
  if(ended&&held&&(inside.length>0||lapsed.length))await restoreBitcoin(artifact,scripts);
  if(lapsed.length)await registerBitcoinAgain(artifact,lapsed);
  else if(deep&&held&&!ended&&!unread&&!seen.length&&!inside.length)await retireBitcoin(artifact,scripts);
  if(stopped||operations.signal.aborted)return;
  // Only an address somebody can still pay, or one whose deposit the executor holds, needs its renewal watch: the others would tell the executor their key for nothing.
  if(!renewed.has(artifact.id)&&!retiredBitcoin.has(artifact.id)&&(state.paid||inside.length>0||now<end&&!seen.length)){
   renewed.add(artifact.id);
   try{await renewBitcoin(companion,artifactDescriptor(companion,artifact,9),artifact.boarding!.params,executorUrl,operations.signal);}
   catch(error){if(!stopped&&!operations.signal.aborted)reportOnce(`bitcoin-renewal:${artifact.id}`,error);}
  }
  if(unread)throw unread;
 };
 // Between two addresses, so the executor cannot tell from the moment of a request which of them belong to one wallet.
 const bitcoinPause=async()=>{
  if(stopped||operations.signal.aborted)return false;
  await new Promise<void>(resolve=>{
   let timer:ReturnType<typeof setTimeout>|undefined;
   const done=()=>{if(timer)clearTimeout(timer);operations.signal.removeEventListener('abort',done);resolve();};
   timer=setTimeout(done,BITCOIN_PAUSE_MS+Math.floor(Math.random()*BITCOIN_PAUSE_SPREAD_MS));
   operations.signal.addEventListener('abort',done,{once:true});
  });
  return !stopped&&!operations.signal.aborted;
 };
 const bitcoinUpkeep=async()=>{
  const saved=(await journal.artifacts(owner,pool)).filter(artifact=>artifact.kind==='bitcoin'&&artifact.boarding);
  // Longest unlooked-at first, so a session too short for the whole round still reaches the address that has waited most.
  const ranked=await Promise.all(saved.map(async artifact=>({artifact,lookedAt:(await bitcoinState(artifact.id)).lookedAt??0})));
  const artifacts=ranked.sort((a,b)=>a.lookedAt-b.lookedAt||a.artifact.createdAt-b.artifact.createdAt).map(entry=>entry.artifact);
  for(const [index,artifact] of artifacts.entries()){
   if(stopped||operations.signal.aborted)return;
   if(index&&!await bitcoinPause())return;
   try{await bitcoinPass(artifact);}
   catch(error){if(!stopped&&!operations.signal.aborted)reportOnce(`bitcoin-address:${artifact.id}`,error);}
  }
 };
 let upkeep:Promise<void>|undefined;
 const upkeepBitcoin=()=>upkeep??=bitcoinUpkeep().catch(()=>{}).finally(()=>{upkeep=undefined;});
 const currentBitcoin=(row:BitcoinReceive,active:AbortSignal)=>{
  assertOpen();operations.signal.throwIfAborted();active.throwIfAborted();
  if(wallet.depositFeePaused)throw new Error('Review the pool fee before receiving Bitcoin.');
  if(row.received.aborted||row.expiresAt!==undefined&&row.expiresAt<=Date.now()/1000)throw new Error('Request a new Bitcoin address.');
  const minSats=bitcoinMinimum(wallet.depositFee);
  return row.minSats===minSats?row:{...row,minSats};
 };
 const bitcoinRow=(artifact:LightningArtifact,received:AbortSignal,minSats:number,active:AbortSignal)=>
  currentBitcoin({address:artifact.boarding!.address,maxFee:artifact.boarding!.params.maxFee,minSats,expiresAt:bitcoinAddressEnd(artifact),received},active);
 /** The line under an address promises a renewal, so it is only offered again while the executor still holds one. */
 const bitcoinRenewed=async(artifact:LightningArtifact)=>{
  const descriptor=artifactDescriptor(companion,artifact,9);
  const rows=await (await companion.getContractManager()).getContracts({type:'executor'});
  if(rows.some(row=>row.metadata?.signingDescriptor===descriptor&&row.params.template==='renewal'&&row.metadata?.delegationStatus==='active'))return true;
  try{await renewBitcoin(companion,descriptor,artifact.boarding!.params,executorUrl,operations.signal);renewed.add(artifact.id);return true;}
  catch(error){reportOnce(`bitcoin-renewal:${artifact.id}`,error);return false;}
 };
 /** The open address, while it is unpaid and has more than the reuse window left. A new one is only ever asked for. */
 const openBitcoin=async(minSats:number,active:AbortSignal)=>{
  const now=Date.now()/1000;
  for(const artifact of (await journal.artifacts(owner,pool)).filter(a=>a.kind==='bitcoin'&&a.boarding).sort((a,b)=>b.createdAt-a.createdAt)){
   if(retiredBitcoin.has(artifact.id)||bitcoinAddressEnd(artifact)-now<=BITCOIN_ADDRESS_REUSE)continue;
   const state=await bitcoinState(artifact.id);
   if(state.paid||state.retired||state.seen?.length)continue;
   // An address this wallet can no longer rebuild is passed over, so one of them cannot block Bitcoin receive.
   const held=await trackBitcoin(artifact).catch(error=>{reportOnce(`bitcoin-watch:${artifact.id}`,error);return undefined;});
   active.throwIfAborted();
   if(!held||held.received.signal.aborted)continue;
   if(!await bitcoinRenewed(artifact))continue;
   // A payment that arrived while Receive was closed must not let a second payer use the same address.
   if((await bitcoinLook(artifact)).length)continue;
   active.throwIfAborted();
   if(held.received.signal.aborted)continue;
   return {row:bitcoinRow(artifact,held.received.signal,minSats,active),artifact,held};
  }
  return undefined;
 };
 const freshBitcoin=async(request?:AbortSignal,fresh=false):Promise<BitcoinReceive>=>{
  const active=request?AbortSignal.any([request,operations.signal]):operations.signal;
  assertOpen();active.throwIfAborted();
  if(wallet.depositFeePaused)throw new Error('Review the pool fee before receiving Bitcoin.');
  const minSats=bitcoinMinimum(wallet.depositFee);
  if(!fresh){
   const reused=await openBitcoin(minSats,active);
   if(reused){
    if(request)void observeBitcoin(companion,reused.artifact.boarding!.address,reused.held.received,active).catch(()=>{});
    return reused.row;
   }
  }
  const allocated=await materializeLightningArtifact(companion,await journal.allocateArtifact(owner,pool,'bitcoin'));
  active.throwIfAborted();
  const [artifact,payout]=await Promise.all([registerBitcoin(companion,allocated,artifactDescriptor(companion,allocated,9),executorUrl,active),watchPayout(allocated,active)]);
  renewed.add(artifact.id);
  await journal.updateArtifact(owner,pool,artifact);
  await registerPayouts([payout],false,active);
  const held=await trackBitcoin(artifact);
  const row=bitcoinRow(artifact,held.received.signal,minSats,active);
  if(request)void observeBitcoin(companion,artifact.boarding.address,held.received,active).catch(()=>{});
  return row;
 };
 const requested=new WeakMap<AbortSignal,Promise<BitcoinReceive>>();
 const receiveBitcoin=(request?:AbortSignal,fresh?:boolean)=>{
  if(!request||request.aborted||stopped||operations.signal.aborted)return freshBitcoin(request,fresh);
  const inFlight=requested.get(request);if(inFlight)return inFlight.then(row=>currentBitcoin(row,request));
  const next=freshBitcoin(request,fresh);requested.set(request,next);
  void next.then(row=>row.received.addEventListener('abort',()=>requested.delete(request),{once:true,signal:request}),()=>requested.delete(request));
  return next;
 };
 /** A never-reused key for one on-chain exit: saved and watched before the caller withdraws, so a crash mid-exit still finds the payout. */
 const exitPayout=async(poolAddress?:string):Promise<ExitPayout>=>{
  assertOpen();
  const allocated=await journal.allocateArtifact(owner,pool,'exit'),artifact=await materializeLightningArtifact(companion,allocated);
  // Refused before its descriptor is saved, since restore re-watches every saved descriptor.
  if(poolAddress){
   const mine=ArkAddress.decode(artifact.address!),theirs=ArkAddress.decode(poolAddress);
   if(mine.hrp!==theirs.hrp||hex.encode(mine.serverPubKey)!==hex.encode(theirs.serverPubKey)){await journal.updateArtifact(owner,pool,{...allocated,state:'ended'});throw new Error('The exit payout key belongs to another Arkade server.');}
  }
  await journal.updateArtifact(owner,pool,artifact);
  const script=artifact.script!,address=artifact.address!;
  let value=0,unlock:(()=>Promise<void>)|undefined;
  const view=await artifactWallet(companion,artifact,async()=>{throw new Error('An on-chain exit offboards its payout; it never sends it.');},()=>value);
  const reservation=await acquireSession(exitReservation(owner,script));
  exitScripts.add(script);exiting.set(script,reservation);
  try{await registerPayouts([await watchArtifact(artifact)]);}
  catch(error){exiting.delete(script);await reservation().catch(()=>{});throw error;}
  return {address,wallet:view,
   async coin(expected){
    const found=(await companion.getVtxos({withRecoverable:false})).find(v=>v.script===script&&v.value===expected&&!v.assets?.length&&!isVtxoSpent(v)&&!v.isSwept);
    if(!found)return undefined;
    value=found.value;
    unlock??=await acquireSession(recoveryLock(owner,`${found.txid}:${found.vout}`));
    return found;
   },
   async release({spent}){
    if(!exiting.delete(script))return;
    artifact.state='ended';
    for(const step of [async()=>journal.updateArtifact(owner,pool,artifact),async()=>unlock?.(),reservation,async()=>{if(!spent&&!stopped)await scan();}])
     try{await step();}catch(error){report(error);}
   }};
 };
 const sessionClient=async(artifact:LightningArtifact,repository:AssetSwapRepository,view:IWallet)=>{
  const saved=artifact.state==='accepted'&&artifact.quoteId?await repository.getSwapRecord(artifact.quoteId):undefined;
  if(artifact.bitcoinTerms&&(saved?.family!=='rfq'||!matchesSend(artifact,saved)))throw new Error('The saved Bitcoin payout does not match the quote.');
  const legacy=saved?.family==='rfq'&&saved.kind!=='onchain_send'&&saved.contractVersion===undefined&&!isCurrentContractVersion(saved);
  const factory=legacy&&!options.clientFactory?await recoveryFactory():clientFactory;
  return factory({...config,wallet:view,repository,policy:{drive:'manual'}});
 };
 const open=async(artifact:LightningArtifact):Promise<Session>=>{
  const release=await acquireSession(`${namespace}-${artifact.id}`),repository=repositoryFor(`${namespace}-${artifact.id}`);
  let client:SwapClient|undefined;
  try{
   await repairReceipt(artifact,repository);
   const view=await artifactWallet(companion,artifact,async params=>{
    const payment=fundingRecipient(params,artifact.expiresAt);
    if(!artifact.quoteId||!Number.isSafeInteger(artifact.expiresAt)||artifact.expiresAt!<=0||artifact.state!=='accepted')throw new Error('Private swaps can fund only their verified HTLC');
    const record=await repository.getSwapRecord(artifact.quoteId);
    if(!record||record.family!=='rfq'||!matchesSend(artifact,record)||record.lockupAddress!==payment.address||record.give.amount!==String(payment.amount)||record.fundingDeadline!==undefined&&record.fundingDeadline!==artifact.expiresAt||hex.encode(ArkAddress.decode(payment.address).pkScript)!==record.lockupPkScript||!/^[0-9a-f]{64}$/.test(record.lock.hash))throw new Error(artifact.bitcoinTerms?'Bitcoin funding does not match its stored HTLC':'Private Lightning funding does not match its stored HTLC');
    if(!claimSecretSaved(record))throw new Error('This Bitcoin payment did not save the secret that claims it, so it was not funded. Request a new quote.');
    return wallet.fundLightning(`lightning-fund-${artifact.index}`,record.lock.hash,record.lockupAddress,BigInt(record.give.amount),journal,operations.signal,artifact.expiresAt);
   },()=>biggestNote(wallet));
   client=await sessionClient(artifact,repository,view);
   const session:Session={artifact,repository,client,view,release,off:()=>{},initialized:false,accepting:false};sessions.set(artifact.id,session);
   bind(session);
   await client.ready;await session.retiring;session.initialized=true;if(artifact.state==='ended')await close(session);return session;
  }catch(error){if(client)await client[Symbol.asyncDispose]().catch(()=>{});await repository[Symbol.asyncDispose]?.();await release();throw error;}
 };
 const startSession=async(session:Session)=>{
  if(artifactEnded(session.artifact)||session.funding)return;
  const {artifact,repository}=session,record=artifact.quoteId?await repository.getSwapRecord(artifact.quoteId):undefined;
  const funding=artifact.kind==='send'?await journal.get(String(wallet.self.owner),pool,`lightning-fund-${artifact.index}`):undefined;
  if(!funding||funding.state==='dropped'){await startClient(session);return;}
  if(!record||record.family!=='rfq'||!matchesSend(artifact,record)||record.lock.hash!==funding.paymentHash||record.lockupAddress!==funding.destination||record.give.amount!==funding.amount||funding.expiresAt!==artifact.expiresAt)throw new Error('Saved Lightning funding does not match its accepted HTLC');
  session.needsFundingRetry=false;
  session.funding=(async()=>{
   const txid=await session.view.send({address:record.lockupAddress,amount:Number(record.give.amount)});
   const latest=await repository.getSwapRecord(record.id);
   if(!latest||latest.family!=='rfq'||!matchesSend(artifact,latest)||latest.lockupAddress!==record.lockupAddress)throw new Error('Lightning record changed during funding recovery');
   if(latest.fundingTxid&&latest.fundingTxid!==txid)throw new Error('Lightning funding transaction changed during recovery');
   await repository.saveSwapRecord({...latest,fundingTxid:txid,...latest.state==='failed'?{state:'pending',failure:undefined,blockedReason:undefined}:{}});
   if(artifact.bitcoinTerms)await repairReceipt(artifact,repository);
   if(stopped)return;
   session.off();await session.client[Symbol.asyncDispose]();session.initialized=false;
   session.client=await sessionClient(artifact,repository,session.view);bind(session);
   await session.client.ready;await session.retiring;session.initialized=true;
   if(!stopped&&!artifactEnded(artifact))await startClient(session);
  })();
  const task=session.funding;
  void task.then(async()=>{if(artifactEnded(artifact))await close(session);}).catch(error=>{session.needsFundingRetry=true;report(error);}).finally(()=>{if(session.funding===task)session.funding=undefined;});
 };
 const quote:PrivateLightningService['quote']=async(input,assertCurrent)=>{
  assertOpen();await wallet.restoreLightningSpends(journal);await discovery.markets();const resolution=await discovery.resolve(input),bitcoin=resolution.take.corridor==='onchain';
  const send=resolution.give.corridor==='arkade'&&(resolution.take.corridor==='lightning'||bitcoin),receive=resolution.give.corridor==='lightning'&&resolution.take.corridor==='arkade';
  if(!send&&!receive)throw new Error('Choose a Lightning or Bitcoin payment.');
  if(send)wallet.assertChecked();
  const amount=resolution.amount?.value;
  if(amount===undefined||amount<=0n||amount>BigInt(Number.MAX_SAFE_INTEGER))throw new Error('A swap needs a valid whole-sat amount');
  if(bitcoin&&(!companion.onchainProvider||!input.to||!bitcoinTarget(input.to)||input.amountOn!=='take'||input.amount!==amount||amount<BigInt(DUST)))throw new Error('This Bitcoin swap needs a Taproot address and a valid recipient amount.');
  const fee=receive?feeOn(wallet,amount):0n;
  if(receive&&amount-fee<BigInt(DUST))throw new Error(`Each individual Lightning payout needs at least ${DUST} sats to enter the shielded pool${fee?`, plus the pool's ${fee}-sat deposit fee`:''}.`);
  if(send&&!wallet.canWithdraw(amount))throw new Error(amount<BigInt(DUST)?`Lightning payments from the pool start at ${DUST} sats.`:'No single unreserved pool note covers this Lightning payment');
  // Swap refuses an unserved route only in the session quote below, after the artifact is allocated and watched, and nothing ends it.
  // Discovery keeps its snapshot up to 10 minutes while a session quote loads afresh, so a miss is confirmed on a fresh client first.
  if(resolution.market===undefined&&(await freshResolve(input)).market===undefined){const [from,to]=[resolution.give,resolution.take].map(e=>`${e.corridor}:${isBtcAssetLenient(e.asset)?'btc':e.asset}`);throw new UnsupportedRoute(`no market serves ${from} -> ${to} on the active discovery snapshot`,{give:resolution.give.corridor,take:resolution.take.corridor});}
  const artifact=await materializeLightningArtifact(companion,await journal.allocateArtifact(owner,pool,send?'send':'receive'));
  await journal.updateArtifact(owner,pool,artifact);
  const session=await open(artifact);
  try{
   assertCurrent?.();
   // The payment's own client reads the market list over the network before it asks, so the review is checked again once that list is there.
   const ask=async()=>{await session.client.markets();assertCurrent?.();return session.client.quote(input);};
   // A never-used key has no payout to scan yet. Install its watch alongside the quote, before releasing either.
   const [quoted]=await Promise.all([ask(),watchArtifact(artifact).then(payout=>registerPayouts([payout],false))]);
   if(bitcoin){
    const terms=bitcoinTerms(quoted);
    if(terms.to!==bitcoinTarget(input.to!)||terms.amount!==amount)throw new Error('The Bitcoin quote does not match the requested payment.');
    artifact.bitcoinTerms=terms.binding;
   }
   if(!Number.isSafeInteger(quoted.expiresAt)||quoted.expiresAt<=0)throw new Error('Lightning quote has no valid funding deadline');
   const quotedFee=receive?feeOn(wallet,quoted.take.amount):0n;
   if(receive&&quoted.take.amount-quotedFee<BigInt(DUST))throw new Error(`The quoted individual Lightning payout is below the shielded pool minimum of ${DUST} sats${quotedFee?` after the pool's ${quotedFee}-sat deposit fee`:''}.`);
   if(send&&!wallet.canWithdraw(quoted.give.amount))throw new NoteShortfall(Number(quoted.give.amount),biggestNote(wallet));
   artifact.state='quoted';artifact.quoteId=quoted.id;artifact.expiresAt=quoted.expiresAt;await journal.updateArtifact(owner,pool,artifact);session.quote=quoted;
   return quoted;
  }catch(error){artifact.state='ended';artifact.unaccepted=true;await journal.updateArtifact(owner,pool,artifact).catch(report);await close(session);throw error;}
 };
 // On the session's own artifact: accept and bind save that object again, which would drop a copy saved apart.
 const recordLightning=async(quoteId:string,lightning:string)=>{const session=[...sessions.values()].find(s=>s.artifact.quoteId===quoteId);if(session){session.artifact.lightning=lightning;await journal.updateArtifact(owner,pool,session.artifact);}};
 const accept:PrivateLightningService['accept']=async quoted=>{
  assertOpen();const session=[...sessions.values()].find(s=>s.quote===quoted);
  if(!session)throw new Error('Lightning quote is no longer active; request another quote');
  const artifact=session.artifact;session.accepting=true;artifact.state='accepted';await journal.updateArtifact(owner,pool,artifact);
  try{
   const swap=await session.client.accept(quoted);
   if(artifact.bitcoinTerms)await repairReceipt(artifact,session.repository);
   await session.retiring;if(!stopped&&!artifactEnded(artifact))await startClient(session);return swap;
  }
  catch(error){
   const stored=await session.repository.getSwapRecord(quoted.id);await close(session);
   if(stored&&!artifactEnded(artifact)){const resumed=await open(artifact).catch(e=>{if(e instanceof LightningSessionBusy)return undefined;throw e;});if(resumed)await startSession(resumed);}
   else if(!stored){artifact.state='ended';await journal.updateArtifact(owner,pool,artifact);}
   throw error;
  }finally{session.accepting=false;if(artifact.state==='ended')await close(session);}
 };
 const receive:SwapClient['receive']=async <C extends ReceiveOptions['via']>(options:ReceiveOptions&{readonly via:C}):Promise<ReceiveRequest<C>>=>{
  if(options.via!=='lightning')throw new Error('Private receiving requires Lightning');
  const quoted=await quote({give:options.asset,via:options.via,amount:options.amount,amountOn:'take'});
  if(options.maxFee&&(quoted.fee.asset!==options.maxFee.asset||quoted.fee.amount>options.maxFee.amount))throw new Error('Lightning receive exceeds its fee ceiling');
  const session=[...sessions.values()].find(s=>s.quote===quoted);
  const swap=await accept(quoted);if(swap.artifact?.kind!=='invoice')throw new Error('Lightning receive returned no invoice');
  const stored=await session?.repository.getSwapRecord(quoted.id).catch(()=>undefined);
  if(!stored||stored.family!=='rfq'||!claimSecretSaved(stored))throw new Error('This invoice did not save the secret that claims it. Request another one.');
  return swap as ReceiveRequest<C>;
 };
 let offPayout:()=>void=()=>{},taking:Promise<void>=Promise.resolve(),renewing:Promise<void>|undefined;
 const dispose=async()=>{if(stopped)return;stopped=true;operations.abort();signal?.removeEventListener('abort',cancel);let grace:ReturnType<typeof setTimeout>|undefined;try{await Promise.race([Promise.allSettled([taking,renewing]),new Promise(resolve=>{grace=setTimeout(resolve,1000);})]);}finally{if(grace)clearTimeout(grace);}await recovery.dispose();if(timer)clearTimeout(timer);offPayout();offLegacy?.();await Promise.allSettled([...sessions.values()].map(close));await legacy?.[Symbol.asyncDispose]();await legacyRepository?.[Symbol.asyncDispose]?.();await releaseLegacy?.();await discovery[Symbol.asyncDispose]();await discoveryRepository[Symbol.asyncDispose]?.();await Promise.allSettled([...shielding.values()]);
  await Promise.allSettled([...exiting.values()].map(release=>release()));exiting.clear();listeners.clear();};
 // An accepted swap nobody here drives: opened at startup, and on each tick once a sibling tab holding it closes.
 const stale=(artifact:LightningArtifact)=>artifact.kind!=='exit'&&(artifact.state==='quoted'&&(artifact.expiresAt??0)*1000<=Date.now()||artifact.state==='allocated'&&Date.now()-artifact.createdAt>STALE_ALLOCATION_MS);
 // The one place an unpaid quote is ended, once no session holds it. A tab still quoting holds the lock, or is inside the age bound between allocating and opening.
 const endStale=async(artifact:LightningArtifact)=>{
  if(!stale(artifact)||sessions.has(artifact.id))return;
  const release=await acquireSession(`${namespace}-${artifact.id}`).catch(()=>undefined);if(!release)return;
  try{const current=(await journal.artifacts(owner,pool)).find(a=>a.id===artifact.id);if(current&&stale(current)){current.state='ended';current.unaccepted=true;await journal.updateArtifact(owner,pool,current);artifact.state='ended';artifact.unaccepted=true;}}
  catch(error){report(error);}finally{await release();}
 };
 const takeOver=async(startup:boolean)=>{
   for(const artifact of await waitForStartup(journal.artifacts(owner,pool))){
    if(stopped||signal?.aborted)return;
   if(unopenable.has(artifact.id)||retiredBitcoin.has(artifact.id)||artifact.kind==='exit'&&!unwatched.has(artifact.id))continue;
   await waitForStartup(endStale(artifact));
   // A swap a sibling started after this tab did, even one that has ended, has no payout watch here yet, so its payout would never be shielded.
    if(artifact.descriptor&&(!payouts.has(artifact.script!)||unwatched.has(artifact.id)))try{await waitForStartup(registerPayouts([await waitForStartup(watchArtifact(artifact,signal))],false,signal));unwatched.delete(artifact.id);}catch(error){if(!unwatched.has(artifact.id)){unwatched.add(artifact.id);report(error);}continue;}
   if(artifact.kind==='exit'||artifact.state!=='accepted'||sessions.has(artifact.id))continue;
    const pendingOpen=open(artifact),session=await waitForStartup(pendingOpen).catch(error=>{if(signal?.aborted)void pendingOpen.then(opened=>close(opened),()=>{}).catch(()=>{});const busy=error instanceof LightningSessionBusy;if(!busy)unopenable.add(artifact.id);if(!busy||startup)report(error);});
   if(!session)continue;
   if(stopped){await close(session);return;}
    try{await waitForStartup(startSession(session));}catch(error){unopenable.add(artifact.id);await close(session);if(startup)throw error;report(error);}
  }
 };
 try{
   const artifacts=await waitForStartup(journal.artifacts(owner,pool)),restoredPayouts=await waitForStartup(journal.payouts(owner,pool));
   // Before the retire() below, which is the only one until the first tick.
   for(const artifact of artifacts)await waitForStartup(endStale(artifact));
   // A Bitcoin address whose watch was ended is not rebuilt here, nor restored as a payout, nor picked up by takeOver.
   for(const artifact of artifacts)if(artifact.kind==='bitcoin'&&(await waitForStartup(bitcoinState(artifact.id))).retired)retiredBitcoin.add(artifact.id);
   // Rebuild every contract, including Bitcoin watches. Only exact duplicates can skip a second validation and watch update.
   const savedById=new Map(restoredPayouts.map(payout=>[payout.id,payout]));
   // An ended address keeps its payout known, so a finished deposit keeps its row in Activity, but nothing of it is watched again.
   for(let index=restoredPayouts.length-1;index>=0;index--){const record=restoredPayouts[index]!;
    if(artifacts.some(a=>retiredBitcoin.has(a.id)&&a.script===record.script)){payouts.set(record.script,record);restoredPayouts.splice(index,1);}}
   for(const artifact of artifacts)if(artifact.descriptor&&!retiredBitcoin.has(artifact.id)){
    // Before the watch, so a payout rebuilt by a later pass is still the reservation of whoever drives the exit.
    if(artifact.kind==='exit'&&artifact.script)exitScripts.add(artifact.script);
    // One address whose contract cannot be rebuilt is reported once and left out, saved row and all, so the other payouts are still watched; every later pass tries it again. Ending the start would leave every payout of this wallet unwatched instead of one.
    const payout=await watchPayout(artifact,signal).catch(error=>{
     if(signal?.aborted||error instanceof IncompleteArtifact)throw error;
     if(!unwatched.has(artifact.id)){unwatched.add(artifact.id);report(error);}
     for(let index=restoredPayouts.length-1;index>=0;index--)if(restoredPayouts[index]!.script===artifact.script)restoredPayouts.splice(index,1);
     return undefined;
    });
    if(!payout)continue;
    const saved=savedById.get(payout.id);
    if(!saved||saved.script!==payout.script||saved.address!==payout.address||saved.descriptor!==payout.descriptor)restoredPayouts.push(payout);
    // A Bitcoin watch the SDK can no longer rebuild is reported once and skipped, so the rest of the start still finishes; every later pass tries it again.
    if(artifact.kind==='bitcoin')try{await trackBitcoin(artifact);}catch(error){if(signal?.aborted)throw error;if(!unwatched.has(artifact.id)){unwatched.add(artifact.id);report(error);}}
   }
   await waitForStartup(registerPayouts(restoredPayouts,true,signal));void retire();renewing=upkeepBitcoin();void renewing.catch(()=>{});
   taking=takeOver(true);await waitForStartup(taking);
  for(const artifact of artifacts){
   if(artifact.state==='ended'&&artifact.kind==='send'&&artifact.quoteId&&!artifact.unaccepted){
    try{
      const release=await acquireStartupSession(`${namespace}-${artifact.id}`);
      try{const repository=repositoryFor(`${namespace}-${artifact.id}`);try{await waitForStartup(repairReceipt(artifact,repository));}finally{await repository[Symbol.asyncDispose]?.();}}
     finally{await release();}
    }catch{report(new Error('A saved Lightning receipt is unavailable; it remains unchanged.'));}
   }
  }
  if(legacyRecovery){
    const address=await waitForStartup(wallet.getAddress());releaseLegacy=await acquireStartupSession(`shielded-lightning-legacy-${address}`).catch(error=>{if(!(error instanceof LightningSessionBusy))report(error);return undefined;});
   if(releaseLegacy){
    legacyRepository=repositoryFor(`shielded-swaps-${address}`);
    const historical=options.clientFactory||await waitForStartup(Promise.all([legacyRepository.getSwapRecordsPage({limit:1}),legacyRepository.getRfqSwapsPage({},{limit:1})]).then(pages=>pages.some(page=>page.items.length)));
    if(historical){
     const legacyView=new Proxy(wallet,{get(target,key){if(key==='send')return async()=>{throw new Error('Legacy Lightning funding is disabled');};if(key==='getTransactionHistory')return async()=>[];const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;}});
     const factory=options.clientFactory??await waitForStartup(recoveryFactory());
     legacy=factory({...config,wallet:legacyView,repository:legacyRepository,policy:{drive:'manual'}});offLegacy=legacy.onUpdate(forward);await waitForStartup(legacy.ready);await waitForStartup(legacy.start());
    }
   }
  }
   offPayout=(await waitForStartup(companion.getContractManager())).onContractEvent(event=>{
   if(event.type!=='connection_reset'&&!payouts.has(event.contractScript)&&!boarding.has(event.contractScript))return;
   wallet.changed();if(event.type==='vtxo_received'||event.type==='connection_reset')void scan().catch(error=>reportOnce('pass',error));
  });
  const tick=async()=>{if(stopped)return;try{for(const session of [...sessions.values()]){if(session.artifact.state==='quoted'&&(session.artifact.expiresAt??0)*1000<=Date.now())await close(session);else if(session.needsFundingRetry)await startSession(session);}taking=takeOver(false);await taking;await scan();void retire();void upkeepBitcoin();}catch(error){reportOnce('pass',error);}finally{if(!stopped)timer=setTimeout(()=>void tick(),20_000);}};
  timer=setTimeout(()=>void tick(),20_000);
  return {resolve:input=>discovery.resolve(input),markets:()=>discovery.markets(),quote,accept,receive,receiveBitcoin,exitPayout,registerPayouts:(records,signal)=>registerPayouts(records,true,signal),getActivityHistory,recordLightning,quoteRecovery,getRecovery:recovery.get,prepareRecovery:recovery.prepare,repairRecovery:recovery.repair,startRecovery:recovery.start,pauseRecovery:recovery.pause,recoveryRunning:recovery.running,
   onUpdate(listener){for(const update of updates.values())listener(update);listeners.add(listener);return()=>listeners.delete(listener);},[Symbol.asyncDispose]:dispose};
 }catch(error){await dispose();throw error;}
}
