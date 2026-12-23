import {execFile,type ChildProcess} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {copyFileSync,existsSync,mkdirSync,readdirSync,readFileSync,renameSync,rmSync,statfsSync,writeFileSync} from 'node:fs';
import {freemem,totalmem} from 'node:os';
import {dirname,join} from 'node:path';
import {ArkAddress,Extension,RestArkProvider,RestIndexerProvider,SingleKey,Transaction,VtxoScript} from '@arkade-os/sdk';
import {schnorr} from '@noble/curves/secp256k1.js';
import {x25519} from '@noble/curves/ed25519.js';
import {base64,hex} from '@scure/base';
import {buildPoseidon} from 'circomlibjs';
import {BATCH_SLOTS,CHECKPOINT_EVERY,MAX_EPOCH_LEN,SUBTREE_DEPTH} from '../../packages/protocol/src/rollup/constants.ts';
import {randomField} from '../../packages/protocol/src/rollup/account.ts';
import {parseDepositFee,type DepositFee} from '../../packages/protocol/src/rollup/deposit-fee.ts';
import {parseViewKey} from '../../packages/protocol/src/rollup/disclosure.ts';
import {EpochState} from '../../packages/protocol/src/rollup/epoch.ts';
import {epochBatchInput,epochPaddingTransfer} from '../../packages/protocol/src/rollup/epoch-circuit.ts';
import type {RollupEpochRecord} from '../../packages/protocol/src/rollup/epoch-record.ts';
import {encodeEpochScan,rotatesAt} from '../../packages/protocol/src/rollup/epoch-scan.ts';
import {checkpointOf} from '../../packages/protocol/src/rollup/frontier.ts';
import {parseRollupAddress,rollupRecipientOf} from '../../packages/protocol/src/rollup/wallet.ts';
import {openCustomerArkWallet,withArkWallet} from '../stock/ark-wallet.ts';
import {validateStockCheckpoint} from '../stock/checkpoint.ts';
import {decodeStockIndexerTransaction} from '../stock/indexer.ts';
import type {StockReleasePin} from '../stock/journal.ts';
import {isStorageLocked} from '../storage.ts';
import {preflightStockMutinynet,type StockNetworkInfo} from '../stock/network.ts';
import type {StockWireRequest} from '../stock/transport.ts';
import {BATCH_WAIT_MS,type RollupSpend} from './batcher.ts';
import {rollupEpochPoolTree,ROLLUP_STATE_PACKET,type RollupCoin,type RollupEpochLeaves} from './covenant.ts';
import {epochNfArchivePath} from './epoch-archive-file.ts';
import {openRollupEpochOperator,type RollupArchive,type RollupEpochOperator,type RollupEpochOperatorOptions,type RollupEpochSpend,type RollupEpochStatus,type RollupPoolCoin,type RollupTimings,type RollupTransport} from './epoch-operator.ts';
import {loadRollupEpochLeaves,type RollupLeavesSpec} from './leaves.ts';
import {createRollupProver,createWitnessProgram,type CircuitArtifacts,type RollupProver,type verifyRollupProof,type WitnessProgram} from './prover.ts';
import {carriedReserves,flushRollupIntent,leftoverRenewal,renewalChunks,renewedRollupPool,renewRollupPool,rollupPoolPoints,rollupRenewalDue} from './renewal.ts';
import {listingsOf,MAX_RESERVES} from './listings.ts';
import {decodeEpochSpend,encodeEpochSpend,openSpendStore,type CoinRef,type EncodedEpochSpend} from './spend-store.ts';
import {createRollupTransport} from './transport.ts';

const EPOCH_CIRCUITS=['epoch-spend','epoch-join','epoch-batch-spend','epoch-batch-join','epoch-batch-recover'];
// The two circuits every lone payment needs keep their witness program running; a join or a recovery is rare enough to pay the start each time.
const WARM_CIRCUITS=['epoch-spend','epoch-batch-spend'];
export const EPOCH_KEY_FILES:readonly string[]=['manifest.json',...EPOCH_CIRCUITS.flatMap(c=>[`${c}.wasm`,`${c}.zkey`,`${c}.vkey.json`])];
const ARCHIVE_FILE=/^epoch-(0|[1-9][0-9]*)\.nf$/;
export const EPOCH_LEN_FLOOR=64;
const HEAD_SATS=1000,MINIMUM_FUNDING_SATS=2000,SIGN_TIMEOUT_MS=30_000;
// The batch-join setup alone peaked at 4.11 GiB single-threaded; the server process needs room beside it.
const SETUP_MEMORY_BYTES=6*1024**3,SETUP_ATTEMPTS=3,SETUP_RETRY_MS=10*60_000;
// arkd sweeps a pool coin at its batch expiry, so the pool moves to a fresh round well before. A batch inherits its
// earliest input expiry, so a deposit coin may shorten the head's life, but never below the renewal threshold's reach.
const RENEW_BEFORE_MS=48*3600_000,RENEW_CHECK_MS=10*60_000,DEPOSIT_FLOOR_MS=24*3600_000,LIST_CHECK_MS=60_000,NOTICE_AFTER_MS=30_000;
// A held read costs one open socket, so a wallet's own two tabs fit and the pool holds no more at once than the batch rate needs.
const WAITS_PER_SPEND=2,WAITS_AT_ONCE=500;
// Batching retries every second but renewal only every RENEW_CHECK_MS, so one blip would read as a stall for most of that gap.
export const RENEW_NOTICE_AFTER_MS=RENEW_CHECK_MS+NOTICE_AFTER_MS;
export const rollupNotice=(reasons:readonly (readonly [{message:string;since:number}|undefined,number])[],now:number):string|undefined=>
 reasons.find(([reason,after])=>reason&&now-reason.since>after)?.[0]?.message;
type RollupStall={message:string;since:number}|undefined;
export const rollupNoticeReasons=(blocked:RollupStall,stalled:RollupStall)=>[[blocked,NOTICE_AFTER_MS],[stalled,RENEW_NOTICE_AFTER_MS]] as const;

export type RollupPhase='starting'|'keys'|'funding'|'genesis'|'ready'|'blocked';
export type RollupStatusBatch={batch:number;at:number;rotated?:boolean}&RollupTimings;
export interface RollupStatus {
 version:1;phase:RollupPhase;message:string;minimumFundingSats:number;fundingAddress?:string;fundingSats?:number;
 pool?:{token:string;operator:string;notice?:string;address:string;script:string;batches:number;root:string;head:{txid:string;vout:number;value:number};pending:number;padding:number;lastBatch?:RollupStatusBatch;reserves:Record<string,string>;maxReserves:number;depositFee?:DepositFee;
  epoch?:number;epochLen?:number;batchesInEpoch?:number;prevNoteRoot?:string;erCount?:number;rsCount?:number;nullifiers?:number;heapBytes?:number;instance?:string};
 network?:StockNetworkInfo;
 proving?:Record<'spend'|'join'|'batch'|'batchJoin',{wasm:string;zkey:string}>&{batchRecover?:{wasm:string;zkey:string}};
}
export interface RollupSpendStatus {status:'pending'|'signing'|'included'|'dropped';batch?:number;txid?:string;reason?:string;arkTx?:string;checkpoint?:string;checkpoints?:string[];vin?:number}
interface Genesis {version:2;token:string;txid:string;archive:RollupArchive;serverKey:string;emulatorKey:string;epochLen:number}
interface Session {arkTx:string;checkpoints:string[];vin:number;signed?:{arkTx:string;checkpoint:string}}
/** Stand-ins for the operator wallet, the Arkade Service, the indexer and snarkjs; only tests pass them. */
export interface RollupServiceProviders {
 wallet?():ReturnType<typeof openCustomerArkWallet>;
 info?():Promise<{checkpointTapscript:string;forfeitPubkey:string}>;
 indexer?:Pick<RestIndexerProvider,'getVtxos'|'getVirtualTxs'>;
 transport?:RollupTransport;
 prover?(artifacts:CircuitArtifacts):RollupProver;
 verify?:typeof verifyRollupProof;
 order?:RollupEpochOperatorOptions['order'];
}

const sha=(bytes:Uint8Array|string)=>createHash('sha256').update(bytes).digest('hex');
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const le32=(v:bigint)=>Array.from({length:32},(_,i)=>Number((v>>BigInt(8*i))&255n));
const readJson=<T>(path:string)=>JSON.parse(readFileSync(path,'utf8')) as T;
/** A recovery spends into the recovered set. */
const landed=(state:EpochState,nf:bigint)=>state.nullifiers.has(nf)||state.recovered.has(nf);
type FollowedSlots=Parameters<RollupEpochOperator['follow']>[0]['slots'];

type KeyManifest={circuits:Record<string,{files:Record<string,string>}>};
/** Every served file must be in the manifest and match it, so a key set that lacks a circuit fails closed. */
export function verifyRollupKeys(keys:string):KeyManifest {
 const manifest=readJson<KeyManifest>(join(keys,'manifest.json')),listed:Record<string,string>=Object.assign({},...Object.values(manifest.circuits).map(c=>c.files));
 for(const name of EPOCH_KEY_FILES.filter(n=>n!=='manifest.json')){
  if(!listed[name])throw new Error(`Rollup key ${name} is missing from the manifest.`);
  if(sha(readFileSync(join(keys,name)))!==listed[name])throw new Error(`Rollup key ${name} does not match its manifest.`);
 }
 return manifest;
}
/** Moves a finished key set over a leftover incomplete one; a set with a manifest may be a live pool's, so it is never replaced. */
const promoteRollupKeys=(partial:string,keys:string)=>{if(!existsSync(join(keys,'manifest.json')))rmSync(keys,{recursive:true,force:true});renameSync(partial,keys);};
/** Installs a pre-built key set whole or not at all, so a broken mount is fixed by mounting again. */
export function installRollupKeys(from:string,keys:string){
 const partial=keys+'.partial';rmSync(partial,{recursive:true,force:true});mkdirSync(partial,{recursive:true,mode:0o700});
 for(const name of EPOCH_KEY_FILES)copyFileSync(join(from,name),join(partial,name));
 verifyRollupKeys(partial);promoteRollupKeys(partial,keys);
}
export const rollupKeyPath=(keys:string,name:string)=>EPOCH_KEY_FILES.includes(name)?join(keys,name):undefined;
/** The journal pin's programs hash: every leaf hashed on its own, so no byte can move between leaves unnoticed. */
export const rollupEpochProgramsHash=(leaves:RollupEpochLeaves)=>sha([leaves.batch,leaves.batchJoin,leaves.batchRecover,leaves.reserve,leaves.renew].map(leaf=>sha(leaf)).join(''));
/** An epoch (genesis-4) pool's journal pin: its own profile and programs hash, so neither kind's journal opens as the other's. */
export const rollupEpochPin=(o:{leaves:RollupEpochLeaves;manifest:Uint8Array;checkpoint:Uint8Array;genesisTxid:string;serverKey:string;emulatorKey:string}):StockReleasePin=>
 ({version:1,network:'mutinynet',descriptorProfileId:sha('rollup-v2-genesis4'),programsHash:rollupEpochProgramsHash(o.leaves),artifactsHash:sha(o.manifest),checkpointHash:sha(o.checkpoint),genesisTxid:o.genesisTxid,serverKey:o.serverKey,emulatorKey:o.emulatorKey});
/** genesis.json must say version 2, as a missing version reads as classic. */
export const rollupGenesisOf=(o:{token:string;head:RollupPoolCoin;serverKey:string;emulatorKey:string;epochLen:number}):Genesis=>{
 const fields={token:o.token,txid:o.head.txid,serverKey:o.serverKey,emulatorKey:o.emulatorKey,archive:{version:1 as const,head:o.head,reserves:{},batches:0}};
 return {version:2,...fields,epochLen:o.epochLen};
};
export const rollupSpecOf=(token:string,operator:string):RollupLeavesSpec=>
 ({clientKey:'keys/epoch-spend.vkey.json',batchKey:'keys/epoch-batch-spend.vkey.json',clientJoinKey:'keys/epoch-join.vkey.json',batchJoinKey:'keys/epoch-batch-join.vkey.json',batchRecoverKey:'keys/epoch-batch-recover.vkey.json',slots:BATCH_SLOTS,token,operator,epoch:true});
/** An epoch pool also advertises its recover batch key, the one a fallback proves with. */
export function rollupProvingOf(files:Record<string,string>):NonNullable<RollupStatus['proving']> {
 const pair=(c:string)=>({wasm:files[`${c}.wasm`]!,zkey:files[`${c}.zkey`]!});
 return {spend:pair('epoch-spend'),join:pair('epoch-join'),batch:pair('epoch-batch-spend'),batchJoin:pair('epoch-batch-join'),batchRecover:pair('epoch-batch-recover')};
}
/** An epoch pool's own /status fields, all as of the last accepted batch except heapBytes, a live process gauge. */
const epochFieldsOf=(epochLen:number,batches:number,a:RollupEpochStatus)=>({epoch:a.acceptedEpoch,epochLen,batchesInEpoch:batches-a.acceptedEpoch*epochLen,prevNoteRoot:String(a.acceptedPrevNoteRoot),erCount:a.acceptedErCount,rsCount:a.acceptedRsCount,nullifiers:a.acceptedNullifiers,heapBytes:process.memoryUsage().heapUsed});
/** The persisted genesis decides; the epoch length only shapes a pool that has no genesis yet. */
export function rollupEpochLenOf(o:{genesis?:{version?:number;epochLen?:number};epochLen:number|string}):number {
 const epoch=(epochLen:unknown)=>{
  if(typeof epochLen!=='number'||!Number.isSafeInteger(epochLen)||epochLen<EPOCH_LEN_FLOOR||epochLen>MAX_EPOCH_LEN)throw new Error(`The rollup epoch length must be a whole number of batches from ${EPOCH_LEN_FLOOR} to ${MAX_EPOCH_LEN}; got ${JSON.stringify(epochLen)}.`);
  return epochLen;
 };
 if(!o.genesis)return epoch(typeof o.epochLen==='string'&&/^[1-9][0-9]*$/.test(o.epochLen)?Number(o.epochLen):o.epochLen);
 // A genesis without a version is a classic one: an epoch genesis always writes 2.
 if(o.genesis.version===1||o.genesis.version===undefined)throw new Error('This directory holds a classic (genesis-3) pool, which this build cannot open; run the build that created it.');
 if(o.genesis.version===2)return epoch(o.genesis.epochLen);
 throw new Error(`The rollup genesis has version ${JSON.stringify(o.genesis.version)}, which this build cannot open; run the build that created it.`);
}

type RollupDepositFeeConfig={address:string;viewKey:string;fixedSats:number;bps:number;problem?:string};
/** What a configured deposit fee makes of the pool, or undefined while it is off. A fee that is set but malformed throws, as reading it as none would run the pool fee-free. A parser's own message is never repeated: a bech32 error quotes its input, and a view key must not reach /status. */
function rollupDepositFeeOf(config:RollupDepositFeeConfig|undefined,log:(message:string)=>void):{advertised:DepositFee;operator:NonNullable<RollupEpochOperatorOptions['depositFee']>}|undefined {
 if(!config)return undefined;
 if(config.problem)throw new Error(config.problem);
 const {address,viewKey,fixedSats,bps}=config,parsed=<T>(read:()=>T,problem:string):T=>{try{return read();}catch{throw new Error(problem);}};
 const to=parsed(()=>parseRollupAddress(address),'The deposit fee address is not a shielded rollup address (shrol2...).'),view=parsed(()=>parseViewKey(viewKey),'The deposit fee view key is not a shielded view key (shview2...).');
 if(view.owner!==to.owner)throw new Error('The deposit fee view key belongs to another wallet than the deposit fee address: the owners differ.');
 if(hex.encode(x25519.getPublicKey(view.viewSecret))!==hex.encode(to.viewPublic))throw new Error('The deposit fee view key belongs to another wallet than the deposit fee address: the view secret differs.');
 if(!Number.isSafeInteger(fixedSats)||fixedSats<0)throw new Error(`The deposit fee sats must be a non-negative whole number; got ${fixedSats}.`);
 if(!Number.isSafeInteger(bps)||bps<0||bps>10_000)throw new Error(`The deposit fee bps must be a whole number from 0 to 10000; got ${bps}.`);
 if(!fixedSats&&!bps){log('warning: the deposit fee is off, as both its fixed sats and its bps are 0.');return undefined;}
 const advertised=parseDepositFee({fixedSats,bps,address});if(!advertised)throw new Error('A wallet would read this deposit fee as no fee.');
 return {advertised,operator:{schedule:{fixedSats,bps},owner:to.owner,viewSecret:view.viewSecret}};
}
const FEE_ENV=['ADDRESS','VIEW_KEY','SATS','BPS'].map(name=>'SHIELDED_DEPOSIT_FEE_'+name);
/** The fee the environment asks for. Anything set to other than zero is handed on, even with no address or view key, so a half-set fee blocks the pool in validation instead of running it fee-free. A variable with the fee's prefix that is none of its four (a misspelling) and a number that is not plain decimal digits (Number() reads 0x64 and 1e2) are handed on as `problem`, which validation throws first. */
export function rollupDepositFeeFromEnv(env:Record<string,string|undefined>):RollupDepositFeeConfig|undefined {
 const [address,viewKey,satsText,bpsText]=FEE_ENV.map(name=>env[name]?.trim()??''),decimal=(text:string)=>/^\d*$/.test(text)?Number(text):NaN;
 const fixedSats=decimal(satsText),bps=decimal(bpsText),strays=Object.keys(env).filter(name=>name.startsWith('SHIELDED_DEPOSIT_FEE_')&&!FEE_ENV.includes(name));
 const undecimal=[[FEE_ENV[2],fixedSats],[FEE_ENV[3],bps]].filter(([,n])=>Number.isNaN(n)).map(([name])=>name);
 const problem=strays.length?`The deposit fee has no variable ${strays.join(' or ')}; its variables are ${FEE_ENV.join(', ')}.`:undecimal.length?`${undecimal.join(' and ')} must be plain decimal digits.`:undefined;
 return address||viewKey||fixedSats!==0||bps!==0||problem?{address,viewKey,fixedSats,bps,...(problem?{problem}:{})}:undefined;
}

/**
 * `circuits` holds the image's compiled spend and batch circuits; the one-time key setup runs from them unless
 * `bundled` already holds keys. Afterwards the volume's keys define the pool, whatever later images hold.
 */
export async function openRollupService(o:{directory:string;circuits:string;setupTool:string;bundled?:string;vmBinary:string;rapidsnark?:string;endpoints:{arkUrl?:string;emulatorUrl?:string;indexerUrl?:string;fetcher?:typeof fetch};renewBeforeMs?:number;epochLen:number|string;depositFee?:RollupDepositFeeConfig;log?:(message:string)=>void;providers?:RollupServiceProviders}){
 if(o.epochLen==null)throw new Error('The rollup service needs an epoch length.');
 const log=o.log??((message:string)=>console.log('[rollup] '+message)),keys=join(o.directory,'keys'),p=o.providers??{};
 let fee:ReturnType<typeof rollupDepositFeeOf>,feeProblem:Error|undefined;
 try{fee=rollupDepositFeeOf(o.depositFee,log);}catch(error){feeProblem=error as Error;}
 mkdirSync(o.directory,{recursive:true,mode:0o700});
 const secretsPath=join(o.directory,'secrets.json');
 if(!existsSync(secretsPath))writeFileSync(secretsPath,JSON.stringify({wallet:randomBytes(32).toString('hex'),operator:randomBytes(32).toString('hex')}),{flag:'wx',mode:0o600});
 const secrets=readJson<{wallet:string;operator:string}>(secretsPath),identity=SingleKey.fromHex(secrets.wallet),operatorSecret=hex.decode(secrets.operator);
 const poseidon=await buildPoseidon(),hash=(values:bigint[])=>BigInt(poseidon.F.toObject(poseidon(values)));
 let status:RollupStatus={version:1,phase:'starting',message:'Starting the rollup pool.',minimumFundingSats:MINIMUM_FUNDING_SATS};
 let manifest:KeyManifest|undefined,setup:ChildProcess|undefined,setupFailures=0,setupRetryAt=0;

 /** Ready keys, or undefined while the one-time setup runs in a child process. */
 function ensureKeys():KeyManifest|undefined {
  if(manifest)return manifest;
  if(!existsSync(join(keys,'manifest.json'))){
   if(existsSync(join(o.directory,'genesis.json')))throw new Error('The rollup keys are missing from a pool that already exists; restore the volume.');
   if(o.bundled&&existsSync(join(o.bundled,'manifest.json')))installRollupKeys(o.bundled,keys);
   else{
    const memory=process.constrainedMemory()||totalmem(),gib=(bytes:number)=>(bytes/1024**3).toFixed(1)+' GiB';
    // The batch key setup holds gigabytes; refuse a small host and back off after failures.
    if(memory<SETUP_MEMORY_BYTES){status={...status,phase:'blocked',message:`Key setup needs ${gib(SETUP_MEMORY_BYTES)} of memory; this host has ${gib(memory)}.`};return undefined;}
    if(!setup&&setupFailures>=SETUP_ATTEMPTS){status={...status,phase:'blocked',message:`Key setup failed ${setupFailures} times; see the server log. Free memory: ${gib(freemem())}.`};return undefined;}
    if(!setup&&Date.now()>=setupRetryAt){
     const partial=keys+'.partial';rmSync(partial,{recursive:true,force:true});
     status={...status,phase:'keys',message:`Generating the development proving keys (one time). Memory: ${gib(memory)}.`};
     setup=execFile(process.execPath,[o.setupTool,'--development-only','--single-thread','--build',o.circuits,'--ptau',join(o.directory,'ptau','powersOfTau28_hez_final_20.ptau'),'--out',partial,'--circuits',EPOCH_CIRCUITS.join()],{maxBuffer:16*1024*1024,windowsHide:true},error=>{
      setup=undefined;
      if(error){setupFailures++;setupRetryAt=Date.now()+SETUP_RETRY_MS;status={...status,message:`Key setup failed (${setupFailures}/${SETUP_ATTEMPTS}): `+error.message.slice(0,300)};log(status.message);return;}
      promoteRollupKeys(partial,keys);rmSync(join(o.directory,'ptau'),{recursive:true,force:true});log('development proving keys ready');
     });
     setup.stdout?.on('data',(chunk:Buffer)=>{for(const line of String(chunk).split(/\r?\n/))if(line.startsWith('ROLLUP_SETUP_PROGRESS=')){try{status={...status,message:`Generating the development proving keys (one time): ${JSON.parse(line.slice(22)).stage}.`};}catch{}}});
    }
    return undefined;
   }
  }
  manifest=verifyRollupKeys(keys);
  status={...status,proving:rollupProvingOf(Object.assign({},...Object.values(manifest.circuits).map(c=>c.files)))};
  return manifest;
 }
 let live:{operator:RollupEpochOperator;network:StockNetworkInfo;genesis:Genesis;address:string;pool:ReturnType<typeof rollupEpochPoolTree>;leaves:RollupEpochLeaves;indexer:Pick<RestIndexerProvider,'getVtxos'|'getVirtualTxs'>}|undefined;
 // This opening's marker, drawn once restore() is done: within one opening the tracked ids are complete for an hour, so its 404 is a wallet's proof of never admitted.
 let stopped=false,kick=()=>{},instance:string|undefined;
 /** Set once the batch loop runs: a follow rewrites the head too, so it takes the same turn renewal and listing adoption do. */
 let follow:<T>(work:()=>Promise<T>)=>Promise<T>=work=>work();
 // The transaction last seen spending the head, and when: a follow's landing time when the indexer gives none, so the operator's own-batch grace still runs out.
 let spender:{txid:string;at:number}|undefined;
 const programs:WitnessProgram[]=[],ending=new AbortController();
 const timers=new Set<ReturnType<typeof setTimeout>>();
 const later=(fn:()=>void,ms:number)=>{const t=setTimeout(()=>{timers.delete(t);fn();},ms);timers.add(t);return t;};
 const checkpointTimes:number[]=[];
 // Why batching is stuck, once it has been for a while, so wallets can say why a spend waits.
 let blocked:{message:string;since:number}|undefined;
 let stalled:{message:string;since:number}|undefined;
 const noticeOf=()=>{const notice=rollupNotice(rollupNoticeReasons(blocked,stalled),Date.now());return notice?{notice}:{};};
 // In memory only: after a restart it is absent until this process publishes a batch.
 let lastBatch:RollupStatusBatch|undefined;
 const sessions=new Map<string,Session>(),tracked=new Map<string,RollupSpendStatus&{nullifier:string;statement?:string;from?:number;at:number}>(),store=openSpendStore(join(o.directory,'spends'));
 // The spend is tracked in memory by now, so a failed write must neither refuse it nor stop a landing, a drop or a restart that settles it.
 // A record stuck on a failing volume is retried every tick, so each warning is logged once per spend.
 // When an id entered this opening's table or last changed, on the monotonic clock: a stepped wall clock must not make the table forget early.
 const entered=new Map<string,number>(),admitting=new Map<string,symbol>(),warned=new Map<string,Set<string>>(),warn=(id:string,kind:string,message:string)=>{const kinds=warned.get(id)??new Set<string>();if(kinds.has(kind))return;kinds.add(kind);warned.set(id,kinds);log(message);};
 // Reads of a pending spend that are held until it is something else. Capped per id and in all, so holding one costs the pool no more than answering it.
 const waiters=new Map<string,Set<()=>void>>();let waitingReads=0;
 const wake=(id:string)=>{const held=waiters.get(id);if(held)for(const stop of [...held])stop();};
 const saveRecord=(record:Parameters<typeof store.save>[0])=>{try{store.save(record);return true;}catch(error){warn(record.id,'save-'+record.status,`warning: the record of spend ${record.id} was not saved (${(error as Error).message}); a restart before it settles loses it.`);return false;}};
 const removeRecord=(id:string)=>{try{store.remove(id);return true;}catch(error){warn(id,'remove',`warning: the record of spend ${id} could not be removed (${(error as Error).message}).`);return false;}};
 /** Moves a tracked spend to a new status, on disk too, so a restart neither forgets nor re-runs it. The slot and the batch count it was admitted at ride along: a settled record keeps no spend body to read them back from. */
 const settle=(id:string,patch:Partial<RollupSpendStatus>)=>{
  const t=tracked.get(id);if(!t)return;const n={...t,...patch};
  // A drop a restart could revive from the stale pending record is served only once that record is gone.
  if(!saveRecord({id,status:n.status==='signing'?'pending':n.status,nullifier:n.nullifier,...(n.statement?{statement:n.statement}:{}),...(n.from!==undefined?{from:n.from}:{}),at:n.at,changed:Date.now(),...(n.batch!==undefined?{batch:n.batch}:{}),...(n.txid?{txid:n.txid}:{}),...(n.reason?{reason:n.reason}:{})})&&n.status==='dropped'&&!removeRecord(id)){warn(id,'pending',`warning: spend ${id} stays pending: neither its drop nor the removal of its record was written, so a restart could re-admit it.`);return;}
  Object.assign(t,patch);entered.set(id,performance.now());wake(id);
 };
 /** The accepted batch whose record carries this very slot, newest first down to the batch count the spend was admitted at, since no batch below that can hold it. */
 const carriedBy=(statement:string,from:number):{batch:number;txid?:string}|undefined=>{
  for(let n=live!.operator.status().archive.batches-1;n>=from;n--){
   const record=readJson<RollupEpochRecord>(join(o.directory,'operator','batches',`${n}.json`));
   if(record.slots.some(s=>s.publics[0]===statement))return {batch:n,...(record.txid?{txid:record.txid}:{})};
  }
  return undefined;
 };
 /** Settles a pending spend that no queue holds, and tells whether it did. Its own slot in an accepted batch, of whichever epoch, makes it included. Until then it waits while a batch already `sent` may land it, or while a file that would tell cannot be read. After that a spent note went to another spend, or, for a record of old that names no slot, reads as the bare included; and a note still unspent drops it for `reason`, or leaves it alone where none is given. */
 const conclude=(id:string,t:{nullifier:string;statement?:string;from?:number},sent:()=>Set<string>|undefined,reason?:string):boolean=>{
  const {statement,from}=t,named=statement!==undefined&&from!==undefined,spent=landed(live!.operator.state,BigInt(t.nullifier));
  let carried:ReturnType<typeof carriedBy>;
  try{
   carried=named?carriedBy(statement,from):undefined;
   // The state holds a landing before the journal does, so a spent note says nothing while a sent batch is open.
   if(!carried){const may=sent();if(!may||may.has(statement??'')||!spent&&!reason)return false;}
  }catch{return false;}
  settle(id,carried?{status:'included',...carried}:spent&&!named?{status:'included'}:{status:'dropped',reason:spent?'Another spend of this note landed first, so this one can never land.':reason!});
  return true;
 };
 /** A deposit coin as the indexer knows it: value, script and asset holdings come from there, never from the client. */
 const resolveCoin=async(c:CoinRef):Promise<RollupCoin&{assetAmount?:bigint;assetId?:string}>=>{
  const raw=(await live!.indexer.getVirtualTxs([c.txid])).txs.map(decodeStockIndexerTransaction).find(tx=>tx.id===c.txid);
  const output=raw&&c.vout<raw.outputsLength?raw.getOutput(c.vout):undefined,tree=VtxoScript.decode(hex.decode(c.tapTree));
  if(!raw||!output?.script||hex.encode(output.script)!==hex.encode(tree.pkScript))throw new Error('The deposit coin is not indexed under that tree.');
  const assets=(await live!.indexer.getVtxos({outpoints:[{txid:c.txid,vout:c.vout}]})).vtxos.find(v=>v.txid===c.txid&&v.vout===c.vout)?.assets??[];
  if(assets.length>1)throw new Error('A deposit coin may hold at most one asset.');
  return {txid:c.txid,vout:c.vout,value:Number(output.amount),sourceTx:raw.toBytes(true,true),tapTree:tree.encode(),leaf:tree.findLeaf(c.leaf),...(assets[0]?{assetAmount:BigInt(assets[0].amount),assetId:assets[0].assetId}:{})};
 };
 /** Re-admits spends that were waiting when the service stopped, oldest first so groups keep the order their id commits to. One that waited over an hour is not queued again, as its wallet may have paid another way by now: it waits for the batch already sent that carries it, or is dropped. */
 async function restore(operator:RollupEpochOperator){
  const undecided=operator.undecided();
  for(const record of store.load()){
   // A pool closed while it restores leaves the rest to the next opening, which owns the directory now.
   if(stopped)return;
   const old=Date.now()-(record.changed??record.at)>3600_000;
   if(old&&record.status!=='pending'){removeRecord(record.id);continue;}
   try{
   BigInt(record.nullifier);
   const statement=record.statement??record.spend?.publics[0];
   const entry={status:record.status,nullifier:record.nullifier,...(statement?{statement}:{}),...(record.from!==undefined?{from:record.from}:{}),at:record.at,...(record.batch!==undefined?{batch:record.batch}:{}),...(record.txid?{txid:record.txid}:{}),...(record.reason?{reason:record.reason}:{})};
   tracked.set(record.id,entry);entered.set(record.id,performance.now());
   // A landing whose correction to included could not be written is read back from the batches, as included() does.
   if(record.status==='dropped'&&entry.statement&&entry.from!==undefined){let carried:ReturnType<typeof carriedBy>;try{carried=carriedBy(entry.statement,entry.from);}catch{continue;}if(carried){delete (entry as {reason?:string}).reason;settle(record.id,{status:'included',...carried});}continue;}
   if(record.status!=='pending'||!record.spend)continue;
   if(old){conclude(record.id,entry,()=>undecided,'It waited over an hour and then the pool restarted; build it again.');continue;}
   if(conclude(record.id,entry,()=>undecided))continue;
   try{const {spend}=record,coin=spend.coin?await resolveCoin(spend.coin):undefined;await operator.submit({...decodeEpochSpend(spend as EncodedEpochSpend),...(coin?{coin}:{})});}
   catch(error){if(!stopped)conclude(record.id,entry,()=>undecided,'It could not be re-admitted after the pool restarted: '+(error as Error).message);}
   }catch(error){tracked.delete(record.id);entered.delete(record.id);if(old)removeRecord(record.id);else warn(record.id,'restore',`warning: the record of spend ${record.id} could not be restored (${(error as Error).message}); it is skipped and left on disk.`);}
  }
 }

 const specFile=(token:string)=>{
  writeFileSync(join(o.directory,'spec.json'),JSON.stringify(rollupSpecOf(token,hex.encode(schnorr.getPublicKey(operatorSecret)))));
  return join(o.directory,'spec.json');
 };
 const epochSpec=async(token:string)=>loadRollupEpochLeaves(o.vmBinary,specFile(token));

 const genesis=(network:StockNetworkInfo,epochLen:number)=>withArkWallet(()=>p.wallet?.()??openCustomerArkWallet(identity,network),ark=>firstGenesis(ark,network,epochLen));
 /** Issues the pool token and sends the head with the genesis state packet; a crash in between re-finds the head by its script. */
 async function firstGenesis(ark:Awaited<ReturnType<typeof openCustomerArkWallet>>,network:StockNetworkInfo,epochLen:number):Promise<Genesis|undefined> {
  const wallet=ark.wallet,balance=await wallet.getBalance();
  status={...status,phase:'funding',fundingAddress:ark.address,fundingSats:balance.available,message:`Fund the operator wallet with at least ${MINIMUM_FUNDING_SATS} sats to create the pool, and more to keep paying each renewal's fee.`};
  const tokenPath=join(o.directory,'genesis-token.json');
  if(!existsSync(tokenPath)){
   if(balance.available<MINIMUM_FUNDING_SATS)return undefined;
   status={...status,phase:'genesis',message:'Issuing the pool token.'};
   writeFileSync(tokenPath,JSON.stringify({token:(await wallet.assetManager.issue({amount:1n})).assetId}),{flag:'wx'});
  }
  const {token}=readJson<{token:string}>(tokenPath),serverKey=hex.decode(network.serverKey),emulatorKey=hex.decode(network.emulatorKey);
  const pool=rollupEpochPoolTree(serverKey,emulatorKey,await epochSpec(token),network.exitDelay);
  const indexer=p.indexer??new RestIndexerProvider(network.indexerUrl??network.arkUrl),script=hex.encode(pool.tree.pkScript);
  let head=(await indexer.getVtxos({scripts:[script],spendableOnly:true})).vtxos.find(v=>v.assets?.some(a=>a.assetId===token));
  if(!head){
   status={...status,phase:'genesis',message:'Sending the pool head.'};
   const address=new ArkAddress(serverKey,pool.tree.pkScript.subarray(2),'tark').encode();
   // An epoch head carries all three fields a batch writes, so the operator checks its genesis commitment before the first batch.
   const packet=Uint8Array.from([...le32(EpochState.genesis(hash,epochLen).commitment()),...le32(0n),...le32(0n)]);
   const txid=await wallet.send({recipients:[{address,amount:HEAD_SATS,assets:[{assetId:token,amount:1n}],tapTree:pool.tree.encode(),extensions:[{type:ROLLUP_STATE_PACKET,payload:packet}]}]});
   for(let i=0;i<30&&!head;i++){await sleep(1000);head=(await indexer.getVtxos({scripts:[script],spendableOnly:true})).vtxos.find(v=>v.txid===txid);}
   if(!head)throw new Error(`Genesis ${txid} is not indexed yet.`);
  }
  const raw=(await indexer.getVirtualTxs([head.txid])).txs.map(decodeStockIndexerTransaction).find(tx=>tx.id===head!.txid)!;
  if(!Extension.fromTx(raw).getPacketByType(ROLLUP_STATE_PACKET))throw new Error('The pool head carries no state packet.');
  const saved=rollupGenesisOf({token,head:{txid:head.txid,vout:head.vout,value:head.value,sourceTxHex:hex.encode(raw.toBytes(true,true))},serverKey:network.serverKey,emulatorKey:network.emulatorKey,epochLen});
  writeFileSync(join(o.directory,'genesis.json'),JSON.stringify(saved),{flag:'wx'});
  log(`genesis ${head.txid}:${head.vout} token ${token}`);
  return saved;
 }

 const signDeposits=async(request:StockWireRequest,deposits:Pick<RollupSpend,'id'>[])=>{
  const first=Transaction.fromPSBT(base64.decode(request.arkTx)).inputsLength-deposits.length;
  deposits.forEach((d,i)=>{sessions.set(d.id,{arkTx:request.arkTx,checkpoints:request.checkpoints,vin:first+i});wake(d.id);});
  for(const deadline=Date.now()+SIGN_TIMEOUT_MS;Date.now()<deadline&&deposits.some(d=>!sessions.get(d.id)?.signed);)await sleep(250);
  const ark=Transaction.fromPSBT(base64.decode(request.arkTx)),checkpoints=[...request.checkpoints];
  for(const d of deposits){
   const s=sessions.get(d.id);sessions.delete(d.id);
   if(!s?.signed)continue;
   ark.updateInput(s.vin,{tapScriptSig:Transaction.fromPSBT(base64.decode(s.signed.arkTx)).getInput(s.vin).tapScriptSig});
   checkpoints[s.vin]=s.signed.checkpoint;
  }
  return {arkTx:base64.encode(ark.toPSBT()),checkpoints};
 };

 const connect=async(network:StockNetworkInfo)=>{
  const fundingAddress=await withArkWallet(()=>p.wallet?.()??openCustomerArkWallet(identity,network),async ark=>ark.address),info=await (p.info?.()??new RestArkProvider(network.arkUrl).getInfo());
  const checkpoint=validateStockCheckpoint(info.checkpointTapscript,info.forfeitPubkey),indexer=p.indexer??new RestIndexerProvider(network.indexerUrl??network.arkUrl);
  const prover=(name:string)=>{
   const artifacts={wasm:join(keys,`${name}.wasm`),zkey:join(keys,`${name}.zkey`)};
   if(p.prover)return p.prover(artifacts);
   const witness=o.rapidsnark&&WARM_CIRCUITS.includes(name)?createWitnessProgram(artifacts.wasm):undefined;
   if(witness)programs.push(witness);
   return createRollupProver(artifacts,o.rapidsnark,undefined,witness,ending.signal);
  };
  return {fundingAddress,checkpoint,indexer,prover,transport:p.transport??createRollupTransport(network),verify:p.verify};
 };
 const onDrop=(ids:string[],reason:string)=>{for(const id of ids)if(tracked.get(id)?.status==='pending')settle(id,{status:'dropped',reason});};
 /** Every landing path's last word: a spend reported dropped did land, so the drop is taken back — on its own slot, never on its note alone, as another spend of that note may be what landed. */
 const included=(batch:number,txid:string)=>{
  const record=readJson<RollupEpochRecord>(join(o.directory,'operator','batches',`${batch}.json`)),carried=new Set(record.slots.map(s=>s.publics[0]));
  for(const [id,t] of tracked)if(t.status!=='included'&&t.statement&&carried.has(t.statement)){delete t.reason;settle(id,{status:'included',batch,txid});}
 };

 async function openEpoch(network:StockNetworkInfo,saved:Genesis,epochLen:number){
  const leaves=await epochSpec(saved.token),pool=rollupEpochPoolTree(hex.decode(network.serverKey),hex.decode(network.emulatorKey),leaves,network.exitDelay);
  const {fundingAddress,checkpoint,indexer,prover,transport,verify}=await connect(network),spendKey=readJson(join(keys,'epoch-spend.vkey.json'));
  const batchProvers={spend:prover('epoch-batch-spend'),join:prover('epoch-batch-join'),recover:prover('epoch-batch-recover')};
  const clientProvers={spend:prover('epoch-spend'),join:prover('epoch-join')};
  const padRecipient={spend:padRecipientOf(),join:padRecipientOf()};
  /** One zero-value spend or join against the root the operator names, sealed to this opening's own recipient for that kind. */
  const makePad=async(kind:'spend'|'join',anchor:{rPrev:bigint;rCur:{epoch:number;root:bigint}})=>{
   const built=await epochPaddingTransfer(hash,{rPrev:anchor.rPrev,rCur:anchor.rCur,self:padRecipient[kind],width:kind==='join'?2:1});
   return {slot:built.slot,publics:built.witness.publicSignals as unknown as RollupSpend['publics'],ciphertext:built.ciphertext,
    prove:()=>clientProvers[kind].prove(built.witness.input,built.witness.publicSignals)};
  };
  const operator=await openRollupEpochOperator({directory:join(o.directory,'operator'),epochLen,
   pin:rollupEpochPin({leaves,manifest:readFileSync(join(keys,'manifest.json')),checkpoint:checkpoint.script,genesisTxid:saved.txid,serverKey:network.serverKey,emulatorKey:network.emulatorKey}),
   genesis:saved.archive,leaves,token:saved.token,serverKey:hex.decode(network.serverKey),emulatorKey:hex.decode(network.emulatorKey),exitDelay:network.exitDelay,checkpoint,
   // A recover slot carries the spend client proof, as the recover leaf does.
   clientKey:{spend:spendKey,join:readJson(join(keys,'epoch-join.vkey.json')),recover:spendKey},hash,
   prover:batchProvers,transport,signDeposits,depositFloorMs:DEPOSIT_FLOOR_MS,dustSats:network.dust,batchWaitMs:BATCH_WAIT_MS,joinWaitMs:BATCH_WAIT_MS,
   onDrop,verify,makePad,...(p.order?{order:p.order}:{}),...(fee?{depositFee:fee.operator}:{})});
  const address=new ArkAddress(hex.decode(network.serverKey),pool.tree.pkScript.subarray(2),'tark').encode();
  live={operator,network,genesis:saved,address,pool,leaves,indexer};
  await restore(operator);if(stopped)return;instance=randomBytes(8).toString('hex');
  status={...status,phase:'ready',message:'The rollup pool is open.',fundingAddress};
  void warmCircuits(operator,clientProvers.spend,batchProvers.spend);
  run();
 }

 const padRecipientOf=()=>rollupRecipientOf(hash,randomField(),randomField(),x25519.utils.randomSecretKey());
 /** One pad witness and one batch witness while the pool is still quiet, so the first payment after a restart is not the slow one. */
 async function warmCircuits(operator:RollupEpochOperator,client:RollupProver,batch:RollupProver){
  if(!client.warm&&!batch.warm)return;
  try{
   const state=operator.state.clone(),self=padRecipientOf();
   const pads=[];
   for(let i=0;i<BATCH_SLOTS;i++)pads.push(await epochPaddingTransfer(hash,{rPrev:state.nextAnchorRoot(),rCur:{epoch:state.epoch,root:state.latestRoot()},self,width:1}));
   await client.warm?.(pads[0]!.witness.input);
   await batch.warm?.(epochBatchInput(state.apply('spend',pads.map(p=>p.slot)).witness));
  }catch(error){if(!stopped)log('warm-up: '+(error as Error).message);}
 }

 function run(){
  const {operator}=live!;let paused=false,ticking:Promise<unknown>|undefined,lastError='',lock:Promise<unknown>=Promise.resolve();
  /** Renewal, listing and /external move the head or reserves, so batches pause and they run one at a time; only a follow goes while a batch is unresolved, since following the winner is what drops it. */
  const exclusive=<T>(work:()=>Promise<T>,following=false)=>{const turn=lock.then(async()=>{paused=true;try{await ticking?.catch(()=>{});if(!following&&operator.status().pending)throw new Error('a submitted batch is unresolved; this waits.');return await work();}finally{paused=false;}});lock=turn.catch(()=>{});return turn;};
  follow=work=>exclusive(work,true);
  const note=(message:string)=>{if(message!==lastError)log(message);lastError=message;};
  const sweep=()=>{
   const waiting=new Set(operator.pendingIds());let sent:{set?:Set<string>}|undefined;
   // Read from disk, so once a sweep at most, and only when a spend waits outside the queue.
   const undecided=()=>(sent??={set:operator.undecided()}).set;
   for(const [id,t] of tracked){
    if(t.status==='pending'&&!waiting.has(id)&&!sessions.has(id)&&!conclude(id,t,undecided,'The operator dropped this spend before it reached a batch; build it again.'))continue;
    const since=entered.get(id);if(since!==undefined&&!waiting.has(id)&&performance.now()-since>3600_000){tracked.delete(id);entered.delete(id);removeRecord(id);warned.delete(id);wake(id);}
   }
  };
  let running=false,again=false,next:ReturnType<typeof setTimeout>|undefined;
  const schedule=(ms:number)=>{if(stopped)return;if(next){clearTimeout(next);timers.delete(next);}next=later(()=>{next=undefined;void tick();},ms);};
  const tick=async()=>{
   if(stopped)return;
   running=true;again=false;
   try{
    if(!paused){
     try{ticking=operator.tick();const r=await ticking as Awaited<ReturnType<RollupEpochOperator['tick']>>;if(r&&'txid' in r){log(`batch ${r.batch} ${r.txid}`+(r.timings?` (waited ${r.timings.waitedMs} ms, proved in ${r.timings.proveMs} ms, published in ${r.timings.publishMs} ms)`:''));if(r.timings)lastBatch={batch:r.batch,at:Date.now(),...r.timings,rotated:rotatesAt(r.batch,operator.state.epochLen)};included(r.batch,r.txid);blocked=undefined;}else if(r){note(r.blocked);blocked={message:r.blocked,since:blocked?.since??Date.now()};}else blocked=undefined;}
     catch(error){if(stopped)return;note((error as Error).message);blocked={message:(error as Error).message,since:blocked?.since??Date.now()};}
     finally{ticking=undefined;}
     sweep();
    }
   }finally{running=false;}
   schedule(again?0:1000);
  };
  // An admitted spend can make a batch due at once; the next scheduled tick would only add up to a second.
  kick=()=>{if(running)again=true;else schedule(0);};
  const renewalPath=join(o.directory,'renewal.json');
  const settleRenewal=async()=>{
   if(!existsSync(renewalPath))return;
   const pending=readJson<{intentId:string;head:{txid:string;vout:number};reserves?:string[]}>(renewalPath),{archive}=operator.status();
   const next=leftoverRenewal(pending,archive.head,(await live!.indexer.getVtxos({outpoints:[pending.head]})).vtxos[0]);
   if(next==='moved')throw new Error('The pool head was spent outside this operator, which cannot follow that yet.');
   if(next==='adopt'){
    const moved=await renewedRollupPool(live!.indexer,live!.pool.tree,live!.genesis.token,{reserves:carriedReserves(archive.reserves,pending.reserves)});
    await operator.relocate({head:moved.head,reserves:{...archive.reserves,...moved.reserves}});log('adopted the head an interrupted renewal created');
   }
   if(next==='flush')log(`interrupted renewal intent ${pending.intentId}: ${await flushRollupIntent({arkUrl:live!.network.arkUrl,intentId:pending.intentId,topics:[archive.head,...Object.values(archive.reserves)].map(c=>`${c.txid}:${c.vout}`)})}`);
   rmSync(renewalPath,{force:true});
  };
  const renew=async()=>{
   if(stopped)return;
   try{
    if(existsSync(renewalPath))await exclusive(settleRenewal);
    const {archive}=operator.status(),points=rollupPoolPoints(archive),{vtxos}=await live!.indexer.getVtxos({outpoints:points});
    // rollupRenewalDue below refuses any point the indexer left out, so the 0 never sorts a missing coin first.
    const expiresAt=(c:{txid:string;vout:number})=>vtxos.find(v=>v.txid===c.txid&&v.vout===c.vout)?.expiresAt?.getTime()??0;
    // A chunk per round, each under the lock alone, so batches keep landing between rounds.
    if(rollupRenewalDue(points,vtxos,o.renewBeforeMs??RENEW_BEFORE_MS,Date.now()))for(const chunk of renewalChunks(archive.reserves,expiresAt))await exclusive(async()=>{
     const from=operator.status().archive.head;
     try{
      const moved=await renewRollupPool({network:live!.network,identity,operatorSecret,pool:live!.pool.tree,renewLeaf:live!.pool.renew,leaves:live!.leaves,token:live!.genesis.token,archive:operator.status().archive,reserves:chunk,providers:{wallet:p.wallet},
       onIntent:intentId=>writeFileSync(renewalPath,JSON.stringify({intentId,head:{txid:from.txid,vout:from.vout},reserves:chunk}))});
      await operator.relocate({head:moved.head,reserves:{...operator.status().archive.reserves,...moved.reserves}});rmSync(renewalPath,{force:true});
      log(`renewed the head and ${chunk.length} reserve(s) into round ${moved.commitment}, head ${moved.head.txid}`);
     }catch(error){await settleRenewal().catch(e=>note('renewal: '+(e as Error).message));throw error;}
    });
    stalled=undefined;
   }catch(error){const message='renewal: '+(error as Error).message;note(message);stalled={message,since:stalled?.since??Date.now()};}
   later(renew,RENEW_CHECK_MS);
  };
  const turnedAway=new Set<string>();
  const list=async()=>{
   if(stopped)return;
   try{
    const {archive}=operator.status(),{vtxos}=await live!.indexer.getVtxos({scripts:[hex.encode(live!.pool.tree.pkScript)],spendableOnly:true});
    const found=listingsOf(vtxos,live!.genesis.token,new Set(Object.keys(archive.reserves)));
    for(const assetId of found.dropped)if(!turnedAway.has(assetId)){turnedAway.add(assetId);log(`the pool already holds ${MAX_RESERVES} reserves, so the listing of ${assetId} is ignored`);}
    if(found.adopt.length)await exclusive(async()=>{
     const reserves={...operator.status().archive.reserves};
     for(const f of found.adopt){
      const raw=(await live!.indexer.getVirtualTxs([f.coin.txid])).txs.map(decodeStockIndexerTransaction).find(tx=>tx.id===f.coin.txid);
      if(!raw)continue;
      reserves[f.assetId]={txid:f.coin.txid,vout:f.coin.vout,value:f.coin.value,sourceTxHex:hex.encode(raw.toBytes(true,true)),amount:String(f.amount)};
      log(`listed asset ${f.assetId} with ${f.amount} units at ${f.coin.txid}:${f.coin.vout}`);
     }
     await operator.relocate({head:operator.status().archive.head,reserves});
    });
   }catch(error){note('listing: '+(error as Error).message);}
   later(list,LIST_CHECK_MS);
  };
  const start=()=>{void tick();void renew();void list();};
  // A batch started before the leftover intent clears would only be refused, and its deposits dropped.
  if(existsSync(renewalPath))void exclusive(settleRenewal).catch(error=>note('renewal: '+(error as Error).message)).finally(start);else start();
 }

 const archives=join(o.directory,'operator','nullifiers');
 /** The closed epochs whose frozen nullifier files the pool holds, as of its last accepted batch. */
 const archiveEpochs=():number[]=>{
  if(!live)return [];
  const closed=live.operator.status().acceptedEpoch;
  return readdirSync(archives).map(name=>Number(ARCHIVE_FILE.exec(name)?.[1])).filter(epoch=>epoch<closed).sort((a,b)=>a-b);
 };

 return {
  status:():RollupStatus=>{
   if(!live)return status;
   const {operator,genesis,address,network,pool}=live,view=operator.status(),{archive}=view,{state}=operator;
   return {...status,network,pool:{token:genesis.token,operator:hex.encode(schnorr.getPublicKey(operatorSecret)),...noticeOf(),address,script:hex.encode(pool.tree.pkScript),batches:archive.batches,root:String(view.acceptedRoot),head:{txid:archive.head.txid,vout:archive.head.vout,value:archive.head.value},pending:operator.pending(),padding:operator.padding(),...(lastBatch?{lastBatch}:{}),
    reserves:Object.fromEntries(Object.entries(archive.reserves).map(([assetId,reserve])=>[assetId,reserve.amount])),maxReserves:MAX_RESERVES,...(fee?{depositFee:fee.advertised}:{}),
    ...epochFieldsOf(state.epochLen,archive.batches,view),...(instance?{instance}:{})}};
  },
  /** Advances setup by one step; once ready, the batch, padding and renewal loops run on their own. */
  step:async()=>{
   if(live||stopped)return;
   try{
    if(feeProblem)throw feeProblem;
    const path=join(o.directory,'genesis.json'),known=existsSync(path)?readJson<Genesis>(path):undefined;
    const epochLen=rollupEpochLenOf({genesis:known,epochLen:o.epochLen});
    if(!ensureKeys())return;
    const network=await preflightStockMutinynet({...o.endpoints,...(known?{expected:{serverKey:known.serverKey,emulatorKey:known.emulatorKey}}:{})});
    const saved=known??await genesis(network,epochLen);
    if(saved)await openEpoch(network,saved,epochLen);
   }catch(error){
    // A deploy starts the new instance before stopping the old one, which still holds the pool's journal.
    const locked=isStorageLocked(error);
    status=locked?{...status,message:'Waiting for the previous instance to release the pool.'}:{...status,phase:status.phase==='starting'?'blocked':status.phase,message:(error as Error).message};
    log(status.message);
   }
  },
  ready:()=>!!live&&instance!==undefined&&!stopped,
  instance:()=>instance,
  // The batch key is published too, so anyone can prove a batch, and the pool keeps moving, if this operator stops.
  keyFile:(name:string)=>manifest?rollupKeyPath(keys,name):undefined,
  archiveEpochs,
  /** Allowlisted like keyFile, and the path is rebuilt from a listed epoch's number, so no caller text reaches it. */
  archiveFile:(name:string)=>{const epoch=Number(ARCHIVE_FILE.exec(name)?.[1]);return archiveEpochs().includes(epoch)?epochNfArchivePath(archives,epoch):undefined;},
  /** The volume holding the pool's directory, so a launch can check there is room before it copies keys onto it. */
  storage:()=>{const s=statfsSync(dirname(o.directory));return {freeBytes:s.bavail*s.bsize,totalBytes:s.blocks*s.bsize};},
  batches:(from:number,limit:number)=>{
   const total=live?.operator.status().archive.batches??0,to=Math.min(total,from+limit),list:RollupEpochRecord[]=[];
   for(let n=from;n<to;n++)list.push(readJson<RollupEpochRecord>(join(o.directory,'operator','batches',`${n}.json`)));
   return {from,total,batches:list};
  },
  /** A restore's compact view of committed batches. */
  scan:(from:number,limit:number)=>{
   const operator=live?.operator;
   if(!operator)return {from,total:0,data:''};
   const state=operator.state,total=operator.status().archive.batches,entries=[];
   for(let n=from;n<Math.min(total,from+limit);n++){
    const record=readJson<RollupEpochRecord>(join(o.directory,'operator','batches',`${n}.json`)),root=BigInt(record.noteBlockRoot),epoch=Math.floor(n/state.epochLen);
    // The live tree holds only the current epoch, so a closed epoch's root is the record's alone.
    if(epoch===state.epoch&&root!==state.notes.node(SUBTREE_DEPTH,n-epoch*state.epochLen))throw new Error(`Batch ${n}'s recorded block root is not the one the live note tree holds.`);
    entries.push({record,root,rotated:rotatesAt(n,state.epochLen)});
   }
   return {from,total,data:base64.encode(encodeEpochScan(entries))};
  },
  /** When every CHECKPOINT_EVERY-th batch landed, so a restore turns a date into a checkpoint without telling the pool the date. */
  times:()=>{
   const total=live?.operator.status().archive.batches??0;
   for(let n=checkpointTimes.length*CHECKPOINT_EVERY;n<total;n+=CHECKPOINT_EVERY)checkpointTimes.push(readJson<RollupEpochRecord>(join(o.directory,'operator','batches',`${n}.json`)).at??0);
   return {every:CHECKPOINT_EVERY,at:[...checkpointTimes]};
  },
  /** The current epoch's frontier after a multiple of CHECKPOINT_EVERY of its accepted batches; a closed epoch's tree is gone, and `state` runs ahead of the journal while a batch is in flight. */
  checkpointAt:(epoch:number,blocks:number)=>{
   const operator=live?.operator;
   if(!operator)return undefined;
   const {state}=operator;
   return epoch===state.epoch&&blocks>0&&blocks%CHECKPOINT_EVERY===0&&blocks<=operator.status().archive.batches-epoch*state.epochLen?{epoch,...checkpointOf(state.notes,blocks)}:undefined;
  },
  /** Fills a deposit coin from the indexer; the client names the outpoint and the tree that locks it. */
  depositCoin:resolveCoin,
  /** Follows a batch another prover got accepted; its transaction, checkpoints and reserve come from the indexer, never the caller. Without slots it is followed chain-only. */
  external:async(txid:string,slots?:FollowedSlots)=>{
   if(!live)throw new Error('The rollup pool is not open yet.');
   const {operator,indexer}=live,txs=async(ids:string[])=>(await indexer.getVirtualTxs(ids)).txs.map(decodeStockIndexerTransaction);
   const tx=(await txs([txid])).find(t=>t.id===txid);if(!tx)throw new Error('The indexer does not know that transaction.');
   const ids=Array.from({length:tx.inputsLength},(_,vin)=>hex.encode(tx.getInput(vin).txid!)),found=await txs(ids),checkpoints=ids.map(id=>found.find(t=>t.id===id));
   if(checkpoints.some(c=>!c))throw new Error('The indexer lacks a checkpoint of that transaction.');
   const {archive}=operator.status(),[head]=(await indexer.getVtxos({outpoints:[{txid:archive.head.txid,vout:archive.head.vout}]})).vtxos;
   // A batch this pool already followed no longer spends the head, so its slots fill its record in rather than following it again.
   if(!head?.isSpent||head.arkTxId!==txid){
    if(!slots)throw new Error("That transaction has not spent this pool's head.");
    return await follow(()=>operator.enrich(txid,slots));
   }
   const second=checkpoints[1]?.getInput(0),moved=second&&Object.entries(archive.reserves).find(([,c])=>c.txid===hex.encode(second.txid!)&&c.vout===second.index)?.[0];
   const outs=(await indexer.getVtxos({outpoints:[{txid,vout:0},{txid,vout:1}]})).vtxos,created=outs.find(v=>v.vout===0)?.createdAt;
   const reserveAmount=moved?String(outs.find(v=>v.vout===1)?.assets?.find(a=>a.assetId===moved)?.amount??0):undefined;
   if(spender?.txid!==txid)spender={txid,at:Date.now()};
   // The SDK turns an empty or garbled time into the epoch or an Invalid Date, and a transaction cannot land after this process saw it spend the head.
   const landedAt=created instanceof Date&&Number.isFinite(created.getTime())&&created.getTime()>0?Math.min(created.getTime(),spender.at):spender.at;
   const followed={tx,checkpoints:checkpoints as Transaction[],at:landedAt,...(reserveAmount!==undefined?{reserveAmount}:{})};
   const result=await follow(()=>operator.follow({...followed,slots}));if(spender?.txid===txid)spender=undefined;included(result.batch,result.txid);return result;
  },
  submit:async(spend:Omit<RollupEpochSpend,'receivedAt'>,coin?:CoinRef)=>{
   if(!live||instance===undefined||stopped)throw new Error('The rollup pool is not open yet.');
   if(tracked.has(spend.id))throw new Error('Duplicate rollup spend id.');
   const from=live.operator.status().archive.batches,mark=Symbol();if(!admitting.has(spend.id))admitting.set(spend.id,mark);
   // The operator queues an id before it checks the proof, so until it is tracked the id must read pending, not unknown; only the copy that set the mark clears it.
   try{await live.operator.submit(spend);}catch(error){if(admitting.get(spend.id)===mark){admitting.delete(spend.id);wake(spend.id);}throw error;}
   kick();
   const record={status:'pending' as const,nullifier:String(spend.slot.nullifiers[0]),statement:String(spend.publics[0]),from,at:Date.now()};
   tracked.set(spend.id,record);if(admitting.get(spend.id)===mark)admitting.delete(spend.id);entered.set(spend.id,performance.now());saveRecord({id:spend.id,...record,spend:encodeEpochSpend(spend,coin)});
  },
  /** Holds a read of a pending spend until its status is something else, `ms` passes, or the caller leaves, so a wallet hears the verdict without asking again. Its own timer: close() clears the pool's and this read would never be answered. */
  settled:(id:string,ms:number,gone?:AbortSignal):Promise<void>=>new Promise<void>(resolve=>{
   const held=waiters.get(id)??new Set<()=>void>();
   if(stopped||!(tracked.has(id)||admitting.has(id)||sessions.has(id))||gone?.aborted||held.size>=WAITS_PER_SPEND||waitingReads>=WAITS_AT_ONCE)return resolve();
   waiters.set(id,held);waitingReads++;
   const stop=()=>{if(held.delete(stop)){waitingReads--;if(!held.size)waiters.delete(id);}clearTimeout(timer);gone?.removeEventListener('abort',stop);resolve();};
   const timer=setTimeout(stop,ms);
   held.add(stop);gone?.addEventListener('abort',stop,{once:true});
  }),
  spend:(id:string):RollupSpendStatus|undefined=>{
   const s=sessions.get(id),t=tracked.get(id);
   if(s&&!s.signed)return {status:'signing',arkTx:s.arkTx,checkpoint:s.checkpoints[s.vin]!,checkpoints:s.checkpoints,vin:s.vin};
   if(!t)return admitting.has(id)?{status:'pending'}:undefined;
   const {nullifier:_n,statement:_s,from:_f,at:_a,...rest}=t;return rest;
  },
  sign:(id:string,signed:{arkTx:string;checkpoint:string})=>{
   const s=sessions.get(id);
   if(!s||s.signed)throw new Error('This spend has no open signing round.');
   const same=(a:string,b:string)=>Transaction.fromPSBT(base64.decode(a)).id===Transaction.fromPSBT(base64.decode(b)).id;
   if(!same(signed.arkTx,s.arkTx)||!same(signed.checkpoint,s.checkpoints[s.vin]!))throw new Error('The signed transactions are not this batch.');
   s.signed=signed;
  },
  // The proving children go before the operator, whose close may throw while a batch is published, so none is left behind.
  close:()=>{stopped=true;instance=undefined;for(const t of timers)clearTimeout(t);for(const id of [...waiters.keys()])wake(id);setup?.kill();ending.abort();for(const program of programs)program.close();live?.operator.close();},
 };
}
export type RollupService=Awaited<ReturnType<typeof openRollupService>>;
