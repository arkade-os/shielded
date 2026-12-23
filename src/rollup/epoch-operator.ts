import {randomBytes,randomInt} from 'node:crypto';
import {existsSync,mkdirSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {Transaction,VtxoScript,type CSVMultisigTapscript} from '@arkade-os/sdk';
import {base64,hex} from '@scure/base';
import {ARCHIVE_DEPTH,BATCH_SLOTS,EPOCH_NULLIFIER_DEPTH,EPOCH_NULLIFIERS,ROLLUP_DOMAIN,ROLLUP_FIELD,RollupRejection,WINDOW_DEPTH,type EpochBatchKind} from '../../packages/protocol/src/rollup/constants.ts';
import {carrierFeeOf,depositFeeOf,type DepositFeeSchedule} from '../../packages/protocol/src/rollup/deposit-fee.ts';
import {anchorOf,EpochState,type EpochAnchorRef,type EpochSlot} from '../../packages/protocol/src/rollup/epoch.ts';
import {blockRootOf,chainOnly} from '../../packages/protocol/src/rollup/epoch-account.ts';
import {epochBatchInput} from '../../packages/protocol/src/rollup/epoch-circuit.ts';
import {recordSlotOf,type RollupEpochRecord,type RollupEpochRecordSlot} from '../../packages/protocol/src/rollup/epoch-record.ts';
import {assetFieldOfId,destinationFieldOf,groupIdOf,noteOf,statementOf,type Hash} from '../../packages/protocol/src/rollup/notes.ts';
import {RollupNullifiers} from '../../packages/protocol/src/rollup/nullifiers.ts';
import {ctDigestOf,openRollupNotes,ROLLUP_RECORD_BYTES,viewEcdh} from '../../packages/protocol/src/rollup/wallet.ts';
import {openStockJournal,type StockReleasePin} from '../stock/journal.ts';
import {stockCustomerSigned,stockSignedWeights,verifyStockCustomerSignatures,type StockNativeReceipt,type StockWireRequest} from '../stock/transport.ts';
import {BATCH_WAIT_MS,chooseRollupUnits,JOIN_BATCH_WAIT_MS,rollupBatchLegs,shuffleRollupUnits,type RollupSpend} from './batcher.ts';
import {buildRollupBatchTx,rollupEpochPoolTree,rollupWitness,type RollupCoin,type RollupEpochLeaves,type SnarkProof} from './covenant.ts';
import {encodeEpochNfArchive,epochNfArchivePath,readEpochNfArchive} from './epoch-archive-file.ts';
import {encodeEpochSnapshot,headCommitment,readEpochSnapshot,writeSnapshot} from './epoch-snapshot.ts';
import {readEpochBatchTx,spentCoins} from './external.ts';
import {verifyRollupProof,type RollupProver} from './prover.ts';

export interface RollupPoolCoin {txid:string;vout:number;value:number;sourceTxHex:string}
export interface RollupArchive {version:1;head:RollupPoolCoin;reserves:Record<string,RollupPoolCoin&{amount:string}>;batches:number}
/** What a deposit coin must still be when the batch is signed, as the client claims it. */
export interface RollupDepositFacts {txid:string;vout:number;value:number;script:string;assets:{assetId:string;amount:bigint}[]}
export interface RollupTransport {
 submit(request:StockWireRequest,firstDeposit:number):Promise<StockNativeReceipt>;
 lookup(request:StockWireRequest):Promise<StockNativeReceipt|undefined>;
 verify(request:StockWireRequest,receipt:StockNativeReceipt):void;
 unspent(coin:{txid:string;vout:number}):Promise<boolean>;
 /** The transaction that spent a coin, when the network shows it spent. */
 spentBy?(coin:{txid:string;vout:number}):Promise<string|undefined>;
 /** Unspent, exactly these facts, and expiring after now + floorMs: a batch's outputs inherit its earliest input expiry. */
 fresh?(coin:RollupDepositFacts,floorMs:number):Promise<boolean>;
}
export interface RollupEpochOperatorOptions {
 directory:string;
 pin:StockReleasePin;
 genesis:RollupArchive;
 epochLen:number;
 leaves:RollupEpochLeaves;
 token:string;
 serverKey:Uint8Array;
 emulatorKey:Uint8Array;
 exitDelay:{type:'seconds'|'blocks';value:number};
 checkpoint:CSVMultisigTapscript.Type;
 clientKey:Record<EpochBatchKind,unknown>;
 hash:Hash;
 prover:Record<EpochBatchKind,RollupProver>;
 transport:RollupTransport;
 signDeposits(request:StockWireRequest,spends:RollupEpochSpend[]):Promise<StockWireRequest|undefined>;
 depositFloorMs?:number;
 /** The network's dust limit; arkd refuses a batch whose BTC payout is below it. */
 dustSats?:number;
 /** Set only when the pool charges a deposit fee; the spend key never reaches the server. */
 depositFee?:{schedule:DepositFeeSchedule;owner:bigint;viewSecret:Uint8Array};
 /** Told which admitted spends left without a batch, and why, so their owners can rebuild them. */
 onDrop?(ids:string[],reason:string):void;
 /** Builds one padding slot of this kind against the root it is told to name, giving the slot at once and its proof on demand. */
 makePad?(kind:'spend'|'join',anchor:{rPrev:bigint;rCur:EpochAnchorRef}):Promise<RollupPadding>;
 /** The order a batch's places go in; the default draws one. */
 order?(units:RollupEpochSpend[][]):RollupEpochSpend[][];
 weightLimit?:number;
 now?:()=>number;
 /** The client-proof check; tests replace it to hold a verification open. */
 verify?:typeof verifyRollupProof;
 /** How long after the last batch of its kind a batch that is not full waits, per lane. */
 batchWaitMs?:number;
 joinWaitMs?:number;
 snapshotEvery?:number;
}
/** Where a batch's time went: waiting from its oldest spend, proving, then signing deposits and publishing. */
export interface RollupTimings {waitedMs:number;proveMs:number;publishMs:number}
export type RollupTick={txid:string;batch:number;timings?:RollupTimings}|{blocked:string}|undefined;

/** How long an unresolved submission is left alone between exact re-sends, and before it may be abandoned. */
export const ROLLUP_RESEND_GRACE_MS=120_000;
/** A follow of the operator's own batch waits this long after it landed for the network to confirm its plan, then gives up the plan's note records rather than block the pool for good. */
export const OWN_FOLLOW_GRACE_MS=30*60_000;
/** A refusal this quick is the emulator's own answer, not a finalize that hung: its grace only covers indexer lag. */
export const ROLLUP_QUICK_REFUSAL_MS=15_000;
/** How long the first member of a group waits for the rest before the group is dropped. */
export const ROLLUP_GROUP_WAIT_MS=120_000;
/** How many of a kind's last payments decide the ages a padding slot's root may have. */
export const ROLLUP_ROOT_AGES=50;
/** A padding proof is repeated this many times in all before the batch is undone. */
export const ROLLUP_PAD_TRIES=3;
/** After this long a batch starts no further padding proof, so its turn lasts at most this and what the running proof may still take, which is `CHILD_LIMIT_MS` for each of its two programs: what is proved serves the next one, and a renewal, a listing or a follow gets its place. */
export const ROLLUP_PAD_LIMIT_MS=15*60_000;

/** A spend with `origin` set is a recovery of a note from that archived epoch. */
export interface RollupEpochSpend extends Omit<RollupSpend,'slot'> {slot:EpochSlot;origin?:number}
/** A padding slot before its proof: the places it fills are fixed once the batch is applied, so only `prove` is ever repeated. */
export interface RollupPadding {slot:EpochSlot;publics:RollupSpend['publics'];ciphertext:Uint8Array;prove():Promise<SnarkProof>}
type MadePadding={spend:RollupEpochSpend;prove():Promise<SnarkProof>};
interface RollupEpochPlan {version:1;request:StockWireRequest;record:RollupEpochRecord;firstDeposit:number;asset?:string;reserveAmount?:string}
/** A record's slot as /external supplies it; a slot's publics are the chain's, never the caller's to assert. */
type FollowedSlot=Omit<RollupEpochRecordSlot,'publics'>&{publics?:string[]};

const KINDS=['spend','join','recover'] as const;
const SNAPSHOT_EVERY=32;
const le32=(value:bigint)=>Uint8Array.from({length:32},(_,i)=>Number((value>>BigInt(8*i))&255n));
const inField=(value:unknown)=>typeof value==='bigint'&&value>=0n&&value<ROLLUP_FIELD;
export const slotOf=(s:Omit<RollupEpochRecordSlot,'publics'>):EpochSlot=>({anchor:BigInt(s.anchor),...(s.rCur?{rCur:{epoch:s.rCur.epoch,root:BigInt(s.rCur.root)}}:{}),...(s.origin!==undefined?{origin:s.origin}:{}),
 nullifiers:s.nullifiers.map(BigInt),commitments:[BigInt(s.commitments[0]),BigInt(s.commitments[1])],ctDigest:BigInt(s.ctDigest),groupId:BigInt(s.groupId),groupSize:s.groupSize});
const recordOf=(kind:EpochBatchKind,spends:readonly RollupEpochSpend[],noteBlockRoot:bigint):RollupEpochRecord=>({kind,
 slots:spends.map(({slot,publics,ciphertext})=>({...recordSlotOf(slot),publics:publics.map(String),...(ciphertext?{ciphertext:hex.encode(ciphertext)}:{})})),noteBlockRoot:String(noteBlockRoot)});

const sameTx=(left:string,right:string)=>{const [a,b]=[left,right].map(encoded=>Transaction.fromPSBT(base64.decode(encoded)));return a.id===b.id&&hex.encode(a.unsignedTx)===hex.encode(b.unsignedTx);};
const sameRequest=(actual:StockWireRequest,expected:StockWireRequest)=>
 actual.checkpoints.length===expected.checkpoints.length&&sameTx(actual.arkTx,expected.arkTx)&&expected.checkpoints.every((encoded,i)=>sameTx(actual.checkpoints[i]!,encoded));

function checkUnit(unit:readonly RollupEpochSpend[]):void {
 unit.forEach((s,i)=>{
  if(s.publics[5]===0n||s.publics[4]===0n)return;
  const carrier=unit[i+1];
  if(!carrier||carrier.publics[5]!==0n||carrier.publics[4]===0n||hex.encode(carrier.program!)!==hex.encode(s.program!))throw new Error('An asset payout must be followed by its BTC carrier to the same program.');
 });
 const sats=unit.reduce((sum,s)=>sum+BigInt(s.coin?.value??0),0n),btc=unit.reduce((sum,s)=>sum+(s.publics[5]===0n?s.publics[3]:0n),0n);
 const units=unit.reduce((sum,s)=>sum+(s.coin?.assetAmount??0n),0n),assets=unit.reduce((sum,s)=>sum+(s.publics[5]!==0n?s.publics[3]:0n),0n);
 if(sats!==btc||units!==assets)throw new Error('Deposit coins must carry exactly the deposited sats and asset.');
}

export async function openRollupEpochOperator(o:RollupEpochOperatorOptions){
 const now=o.now??(()=>Date.now()),verify=o.verify??verifyRollupProof,pool=rollupEpochPoolTree(o.serverKey,o.emulatorKey,o.leaves,o.exitDelay),serverKeyHex=hex.encode(o.serverKey);
 const feeEcdh=o.depositFee&&await viewEcdh(o.depositFee.viewSecret),batchTxids=o.depositFee&&new Set<string>();
 const bodies=join(o.directory,'batches');mkdirSync(bodies,{recursive:true});
 const kept=join(o.directory,'abandoned');mkdirSync(kept,{recursive:true});
 const bodyPath=(n:number)=>join(bodies,`${n}.json`);
 // Followed batches whose record /external may still fill in, by txid, however far back they sit.
 const barePath=join(o.directory,'chain-only.json'),bare=new Map<string,number>(),saveBare=()=>writeSnapshot(barePath,new TextEncoder().encode(JSON.stringify(Object.fromEntries(bare))));
 const fillable=(r:RollupEpochRecord)=>chainOnly(r)||r.slots.some(s=>s.ctDigest!=='0'&&!s.ciphertext);
 // The fee exemption's txids in batch order, '' where a record gave none. An entry is written before its batch's journal commit, so a failed commit leaves one extra, which the next open cuts.
 const txidsPath=join(o.directory,'batch-txids.json'),txids:string[]=[];
 let txidsWarned=false;
 const saveTxids=()=>{try{writeSnapshot(txidsPath,new TextEncoder().encode(JSON.stringify(txids)));}catch(error){if(!txidsWarned)console.warn(`[rollup] Could not write ${txidsPath}; batches go on, and the next open reads the records it lacks: ${(error as Error).message}`);txidsWarned=true;}};
 const indexTxid=(n:number,txid:string)=>{if(batchTxids){txids.length=n;txids.push(txid);saveTxids();}};
 const frozenDir=join(o.directory,'nullifiers');mkdirSync(frozenDir,{recursive:true});
 const frozenPath=(epoch:number)=>epochNfArchivePath(frozenDir,epoch);
 const padding:Record<EpochBatchKind,RollupEpochSpend[]>={spend:[],join:[],recover:[]};
 let state=EpochState.genesis(o.hash,o.epochLen,false);
 // What /status may advertise: run() applies a batch to `state` before the network accepts it, so only the capture points below move this.
 const acceptedOf=(s:EpochState)=>({acceptedRoot:s.latestRoot(),acceptedPrevNoteRoot:s.prevNoteRoot,acceptedEpoch:s.epoch,acceptedErCount:s.archive.count(),acceptedRsCount:s.recovered.count(),acceptedNullifiers:s.nullifiers.count()});
 let accepted=acceptedOf(state);
 // The window leaves the accepted batches wrote, newest last. In memory only, so after a restart only the newest is known.
 const roots:EpochAnchorRef[]=[];
 // A landing moves the root a fresh padding slot would name, so an operator that can build its own keeps none across it.
 const remember=()=>{
  accepted=acceptedOf(state);
  // A batch the journal could not store at first is applied, and so remembered, a second time.
  const last=roots.at(-1),newest={epoch:state.epoch,root:state.latestRoot()};
  if(!last||!sameRef(last,newest))roots.push(newest);
  if(roots.length>2**WINDOW_DEPTH)roots.shift();
  if(o.makePad)for(const kind of KINDS)padding[kind]=[];
 };
 const sameRef=(a:EpochAnchorRef,b:EpochAnchorRef)=>a.epoch===b.epoch&&a.root===b.root;
 const ageOf=(ref:EpochAnchorRef)=>{const i=roots.findIndex(r=>sameRef(r,ref));return i<0?roots.length-1:roots.length-1-i;};
 // The epoch an about-to-run batch opens in, and whether a root is still a window leaf of it: what apply() will accept.
 const nameable=(ref:EpochAnchorRef)=>{const epoch=state.epoch+(state.rotatesNext()?1:0);return (ref.epoch===epoch||ref.epoch===epoch-1)&&state.windowIndex(ref)>=0;};
 const applyRecord=(s:EpochState,r:RollupEpochRecord)=>s.applyFromChain(r.kind,r.slots.map(sl=>sl.nullifiers.map(BigInt)),BigInt(r.noteBlockRoot));
 const poolCoin=(c:RollupPoolCoin,leaf:Uint8Array):RollupCoin=>({txid:c.txid,vout:c.vout,value:c.value,sourceTx:hex.decode(c.sourceTxHex),tapTree:pool.tree.encode(),leaf:pool.tree.findLeaf(hex.encode(leaf))});
 const headOf=(plan:RollupEpochPlan)=>{const input=Transaction.fromPSBT(base64.decode(plan.request.checkpoints[0]!)).getInput(0);return {txid:hex.encode(input.txid!),vout:input.index!};};
 const keptPath=(plan:RollupEpochPlan)=>join(kept,`${Transaction.fromPSBT(base64.decode(plan.request.arkTx)).id}.json`);
 // Staged outside abandoned/, which older versions parse file by file, so a crash mid-write leaves nothing there.
 const keep=(plan:RollupEpochPlan)=>writeSnapshot(keptPath(plan),new TextEncoder().encode(JSON.stringify(plan)),join(o.directory,'abandoned.json.tmp'));
 let sent:{at:number;failed:boolean;tries:number;graceMs:number}|undefined;
 const lastBatchAt:Record<EpochBatchKind,number>={spend:-Infinity,join:-Infinity,recover:-Infinity};
 /** A batch takes its kind's turn when its slots are picked, so the wait for company runs while it is proved and published; set while it holds that turn, and called to give it back if it is undone. */
 let undoPick:(()=>void)|undefined;
 const journal=await openStockJournal<RollupArchive,RollupEpochPlan,StockNativeReceipt>(join(o.directory,'journal'),o.pin,o.genesis,{
  validateArchive:archive=>{if(archive.version!==1||Transaction.fromRaw(hex.decode(archive.head.sourceTxHex),{allowUnknownOutputs:true}).id!==archive.head.txid)throw new Error('Invalid rollup archive head.');},
  validatePlan:(plan,archive)=>{const head=headOf(plan);if(plan.version!==1||head.txid!==archive.head.txid||head.vout!==archive.head.vout)throw new Error('Rollup plan spends a different head.');},
  verifyReceipt:(plan,receipt)=>o.transport.verify(plan.request,receipt),
  transmit:async plan=>{
   const attempt={at:now(),failed:true,tries:(sent?.tries??0)+1,graceMs:ROLLUP_RESEND_GRACE_MS};sent=attempt;
   try{
    const receipt=await o.transport.lookup(plan.request)??await o.transport.submit(plan.request,plan.firstDeposit);
    sent=undefined;return receipt;
   }catch(error){if((error as {refused?:boolean}).refused&&now()-attempt.at<ROLLUP_QUICK_REFUSAL_MS)Object.assign(attempt,{at:now(),graceMs:ROLLUP_QUICK_REFUSAL_MS});throw error;}
  },
  lookup:plan=>o.transport.lookup(plan.request),
  abandoned:async plan=>{
   if(!sent?.failed||sent.tries<2||now()-sent.at<sent.graceMs)return false;
   if(await o.transport.lookup(plan.request)||!await o.transport.unspent(headOf(plan)))return false;
   keep(plan);return true;
  },
  apply:(archive,plan,receipt)=>{
   writeSnapshot(bodyPath(archive.batches),new TextEncoder().encode(JSON.stringify({...plan.record,txid:receipt.txid,at:now()})));indexTxid(archive.batches,receipt.txid);batchTxids?.add(receipt.txid);
   if(!undoPick)lastBatchAt[plan.record.kind]=now();
   if(state.batchCount===archive.batches)applyRecord(state,plan.record);
   const tx=Transaction.fromPSBT(base64.decode(receipt.signedArkTx)),coin=(vout:number)=>({txid:tx.id,vout,value:Number(tx.getOutput(vout).amount),sourceTxHex:hex.encode(tx.toBytes(true,true))});
   const reserves=plan.asset?{...archive.reserves,[plan.asset]:{...coin(1),amount:plan.reserveAmount!}}:archive.reserves;
   remember();
   return {...archive,head:coin(0),reserves,batches:archive.batches+1};
  },
 });
 const atOpen=journal.status().archive,committed=headCommitment(atOpen.head.sourceTxHex),snapshotPath=join(o.directory,'snapshot.bin');
 if(committed===undefined)console.warn(`[rollup] The pool head ${atOpen.head.txid} carries no readable state packet; the state is replayed from genesis and cannot be checked against it.`);
 // The pseudo-epoch -1 spent nothing, so its set is empty and has no file.
 const frozenSet=(epoch:number,root:bigint)=>epoch<0?new RollupNullifiers(o.hash,EPOCH_NULLIFIER_DEPTH):readEpochNfArchive(frozenPath(epoch),o.hash,{epoch,root});
 let snapshotAt=0,crossed:[number,RollupNullifiers][]=[];
 const replay=(s:EpochState)=>{
  crossed=[];
  for(let n=s.batchCount;n<atOpen.batches;n++){const epoch=s.epoch;applyRecord(s,JSON.parse(readFileSync(bodyPath(n),'utf8')) as RollupEpochRecord);if(s.epoch>epoch)crossed.push([epoch,s.prevNfSet]);}
  return s;
 };
 /** A snapshot is used only with its previous epoch's set rebuilt from its archive file, and once the batches after it replay to the head's commitment. */
 const resumed=():EpochState|undefined=>{
  if(committed===undefined||!existsSync(snapshotPath))return undefined;
  const ignore=(why:string)=>{console.warn(`[rollup] Ignoring ${snapshotPath}: ${why}; replaying ${atOpen.batches} batches from genesis.`);return undefined;};
  try{
   const parts=readEpochSnapshot(snapshotPath,o.hash,o.pin,atOpen.batches);
   if(!parts)return ignore('it is damaged, from another pool or format, or ahead of the journal');
   const s=EpochState.restore(o.hash,{...parts,prevNf:frozenSet(parts.epoch-1,parts.prevNfRoot)},false),from=s.batchCount,reached=replay(s).commitment();
   if(reached===committed){snapshotAt=from;return s;}
   return ignore(`resumed at batch ${from} it reaches commitment ${reached}, but the head commits to ${committed}`);
  }catch(error){return ignore((error as Error).message);}
 };
 try{
  state=resumed()??replay(state);
  if(committed!==undefined&&state.commitment()!==committed)throw new Error(`Replaying ${atOpen.batches} batches gives commitment ${state.commitment()}, but the pool head commits to ${committed}; a batch record is wrong, so the pool does not open.`);
 }catch(error){journal.close();throw error;}
 remember();
 // ponytail: the set keeps every batch's txid for the process's life and each batch rewrites the whole index; an append-only file, or only batches within the VTXO lifetime, is the upgrade.
 if(batchTxids){
  let text='';
  try{
   const stored=JSON.parse(text=readFileSync(txidsPath,'utf8')) as unknown;
   if(!Array.isArray(stored)||!stored.every(id=>typeof id==='string'))throw new Error('it is not a list of txids');
   for(const id of stored.slice(0,atOpen.batches))txids.push(id);
  }catch(error){if(existsSync(txidsPath))console.warn(`[rollup] Rebuilding ${txidsPath}: ${(error as Error).message}`);txids.length=0;}
  // Only what the index lacks is read; a '' is a record that gave no txid, tried again at each open.
  for(let n=0;n<atOpen.batches;n++)if(!txids[n]){
   try{const {txid}=JSON.parse(readFileSync(bodyPath(n),'utf8')) as RollupEpochRecord;txids[n]=typeof txid==='string'?txid:'';}
   catch(error){txids[n]='';console.warn(`[rollup] Batch ${n}'s record is unreadable, so a coin it paid out pays the deposit fee: ${(error as Error).message}`);}
  }
  for(const txid of txids)if(txid)batchTxids.add(txid);
  if(JSON.stringify(txids)!==text)saveTxids();
 }
 // A missing or damaged index is rebuilt from the committed records; it may then also name operator-landed batches, which only widens what can be filled in, never what is trusted.
 try{for(const [txid,n] of Object.entries(JSON.parse(readFileSync(barePath,'utf8')) as Record<string,number>))bare.set(txid,n);}
 catch(error){
  if(existsSync(barePath))console.warn(`[rollup] Rebuilding ${barePath}: ${(error as Error).message}`);
  for(let n=0;n<atOpen.batches;n++){const r=JSON.parse(readFileSync(bodyPath(n),'utf8')) as RollupEpochRecord;if(r.txid&&fillable(r))bare.set(r.txid,n);}
  try{saveBare();}catch(error){console.warn(`[rollup] Could not write ${barePath}: ${(error as Error).message}`);}
 }
 // Rewritten from the replayed state, which also heals a file lost between its batch's acceptance and its write.
 try{for(const [epoch,set] of crossed)writeSnapshot(frozenPath(epoch),encodeEpochNfArchive(epoch,set));}catch(error){console.warn(`[rollup] Could not write a nullifier archive: ${(error as Error).message}`);}
 // Only accepted state is written: run() applies a batch long before the journal holds it, and undoLast() may still take it back.
 const persist=(every:number)=>{
  try{
   const status=journal.status(),frozen=frozenPath(state.epoch-1);
   if(status.pending||state.batchCount!==status.archive.batches)return;
   if(state.epoch>0&&!existsSync(frozen))writeSnapshot(frozen,encodeEpochNfArchive(state.epoch-1,state.prevNfSet));
   if(state.batchCount-snapshotAt<every)return;
   writeSnapshot(snapshotPath,encodeEpochSnapshot(state,o.pin));snapshotAt=state.batchCount;
  }catch(error){console.warn(`[rollup] Could not write the epoch snapshot or its archive file: ${(error as Error).message}`);}
 };
 /** Loads an archived origin's two frozen sets; a file that is missing or does not rebuild its root refuses only the recovery that needs it. */
 const preload=(origin:number,hint='')=>{
  const record=state.archive.list().find(r=>r.epoch===origin);
  if(record)for(const [epoch,root] of [[origin,record.nfFinal],[origin+1,record.nfNextFinal]] as const)if(!state.archive.loaded(epoch)){
   try{state.archive.load(epoch,epoch===state.epoch-1?state.prevNfSet:frozenSet(epoch,root));}
   catch(error){throw new RollupRejection('recover-unarchived',`Recovering a note of epoch ${origin} needs ${frozenPath(epoch)}, which will not load${hint}: ${(error as Error).message}`);}
  }
 };
 const pending:Record<EpochBatchKind,RollupEpochSpend[]>={spend:[],join:[],recover:[]};
 // The ages of the roots this kind's last payments named; a batch's own payments join them once it lands.
 const padAges:Record<'spend'|'join',number[]>={spend:[],join:[]};
 let inflight:RollupEpochSpend[]=[],inflightPadding:RollupEpochSpend[]=[],inflightAges:number[]=[],inflightKind:EpochBatchKind='spend',busy=false,coinCap:number|undefined;
 const setDown=()=>{undoPick?.();undoPick=undefined;inflight=[];inflightPadding=[];inflightAges=[];};
 /** The batch under way landed, whoever found out. */
 const arrived=()=>{undoPick=undefined;if(inflightKind!=='recover')padAges[inflightKind]=[...padAges[inflightKind],...inflightAges].slice(-ROLLUP_ROOT_AGES);setDown();};
 // An index into KINDS: after a batch of one kind lands or fails the next kind leads, so none can starve.
 let lead=0;
 const queued=(q:Record<EpochBatchKind,RollupEpochSpend[]>)=>[...q.spend,...q.join,...q.recover];
 const proven=new WeakSet<RollupEpochSpend>(),checked=new WeakSet<RollupEpochSpend>();
 const selectable=(s:RollupEpochSpend)=>proven.has(s)&&checked.has(s);
 const kindOf=(s:{slot:EpochSlot;origin?:number}):EpochBatchKind=>{
  const kind=s.origin!==undefined?'recover':s.slot.nullifiers.length===2?'join':'spend',{rCur}=s.slot;
  if(s.slot.nullifiers.length!==EPOCH_NULLIFIERS[kind]||s.slot.origin!==s.origin)throw new RollupRejection('slot-shape','A slot spends one note (a spend or a recovery) or two (a join), and only a recovery names an origin, on its spend and its slot alike.');
  if(rCur&&(!Number.isSafeInteger(rCur.epoch)||!inField(rCur.root)))throw new RollupRejection('slot-shape','A window leaf is a whole epoch and a field-element root.');
  return kind;
 };
 // The batch that rotates archives the epoch before last, and a recovery may ride that very batch.
 const archived=(origin:number)=>state.archive.has(origin)||(state.rotatesNext()&&origin===state.epoch-1);
 // After a rotation the previous epoch's set is the current one, so only the current set is checked across it.
 const spent=(nf:bigint,kind:EpochBatchKind)=>(kind==='recover'?state.recovered.has(nf):state.nullifiers.has(nf)||(!state.rotatesNext()&&state.prevNfSet.has(nf)))
  ||[...queued(pending),...inflight,...queued(padding)].some(s=>s.slot.nullifiers.includes(nf));
 const unitsOf=(list:readonly RollupEpochSpend[],pick:(s:RollupEpochSpend)=>boolean)=>{
  const ids=new Set(list.filter(s=>pick(s)&&s.slot.groupId!==0n).map(s=>s.slot.groupId));
  return new Set(list.filter(s=>pick(s)||ids.has(s.slot.groupId)));
 };
 const depositFacts=(s:RollupEpochSpend):RollupDepositFacts=>({txid:s.coin!.txid,vout:s.coin!.vout,value:s.coin!.value,
  script:hex.encode(VtxoScript.decode(s.coin!.tapTree).pkScript),assets:s.coin!.assetAmount?[{assetId:s.asset!,amount:s.coin!.assetAmount}]:[]});
 // chooseRollupUnits reads only a slot's groupId and groupSize, which both slot shapes carry.
 const choose=(list:RollupEpochSpend[],maxCoins:number|undefined,waitMs:number,lastAt:number)=>
  chooseRollupUnits(list as unknown as RollupSpend[],now(),maxCoins,waitMs,lastAt) as {units:RollupEpochSpend[][];asset?:string;slots:number}|undefined;
 /** Payouts take outputs from 1, or 2 when an asset leg needs the reserve, one per BTC withdrawal in slot order; a lander's extra outputs sit past them, and a needless reserve only costs the last payout its exemption. */
 const poolPayout=(coin:RollupCoin)=>{
  if(!batchTxids!.has(coin.txid))return false;
  try{
   const {publics}=readEpochBatchTx(Transaction.fromRaw(coin.sourceTx,{allowUnknownOutputs:true}),o.leaves),first=publics.some(p=>p[5]!==0n)?2:1;
   return coin.vout>=first&&coin.vout<first+publics.filter(p=>p[4]>0n&&p[5]===0n).length;
  }catch{return false;}
 };
 /** Coins match deposit legs only in sum, so a unit is exempt only when every coin in it is this pool's payout. */
 const checkDepositFee=async(unit:readonly RollupEpochSpend[]):Promise<RollupRejection|undefined>=>{
  const {schedule,owner,viewSecret}=o.depositFee!,coins=unit.filter(s=>s.coin),btc=unit.filter(s=>s.publics[5]===0n);
  if(coins.length&&coins.every(s=>poolPayout(s.coin!)))return undefined;
  const paidBy=async(s:RollupEpochSpend)=>{
   const note=s.ciphertext?(await openRollupNotes(s.ciphertext,viewSecret,feeEcdh))[0]:undefined;
   return note&&note.asset===0n&&noteOf(o.hash,ROLLUP_DOMAIN,note.amount,0n,owner,note.rho)===s.slot.commitments[0]?note.amount:0n;
  };
  const refused=(sats:bigint,owed:bigint,paid:bigint)=>paid<owed?new RollupRejection('fee-missing',`A deposit of ${sats} sats owes a ${owed}-sat deposit fee to this pool; this one carries ${paid}. Reload the page to shield at the current fee.`):undefined;
  // Charged per carrier, two dust-sized carriers would shield their sum free; one note must cover it, as notes are never summed.
  if(unit.some(s=>s.publics[5]!==0n)){
   const sats=btc.reduce((sum,s)=>sum+s.publics[3],0n),owed=carrierFeeOf(schedule,sats);
   return owed===0n?undefined:refused(sats,owed,(await Promise.all(btc.map(paidBy))).reduce((most,paid)=>paid>most?paid:most,0n));
  }
  for(const s of btc){const sats=s.publics[3],owed=sats===0n?0n:depositFeeOf(schedule,sats),refusal=owed===0n?undefined:refused(sats,owed,await paidBy(s));if(refusal)return refusal;}
  return undefined;
 };

 /** The only gate: a spend the batch, the builder or the network would reject must never reserve a nullifier. */
 const submit=async(spend:Omit<RollupEpochSpend,'receivedAt'>)=>{
  const [pub,,,deposit,withdraw,assetField,destination]=spend.publics;
  const {anchor,rCur,nullifiers,commitments,ctDigest,groupId,groupSize}=spend.slot;
  if([...queued(pending),...inflight].some(s=>s.id===spend.id))throw new Error('Duplicate rollup spend id.');
  const kind=kindOf(spend);
  if(kind==='join'){
   if(deposit||withdraw||assetField||spend.coin||spend.asset||spend.program)throw new RollupRejection('slot-shape','A join carries no deposit, withdrawal, coin or asset.');
   if(groupId!==0n||groupSize!==0)throw new RollupRejection('group-invalid','A join is never part of a group.');
   if(nullifiers[0]===nullifiers[1])throw new RollupRejection('double-spend','A join spends two different notes.');
  }
  if(kind==='recover'){
   if(deposit||withdraw||assetField||destination||spend.coin||spend.asset||spend.program)throw new RollupRejection('slot-shape','A recovery carries no deposit, withdrawal, coin or asset: it only becomes a fresh note.');
   if(groupId!==0n||groupSize!==0)throw new RollupRejection('group-invalid','A recovery is never part of a group.');
   if(!archived(spend.origin!))throw new RollupRejection('recover-unarchived',`Epoch ${spend.origin} is not archived; a note of a live epoch takes the fast path.`);
  }else if(!rCur)throw new RollupRejection('window-tag','A fast-path slot must name the window leaf it anchors on.');
  if(nullifiers.some(nf=>!inField(nf)||nf===0n))throw new RollupRejection('nullifier-range','The nullifier is zero or outside the field.');
  if(commitments.length!==2||![...commitments,anchor,ctDigest,groupId].every(inField))throw new RollupRejection('slot-shape','A slot has two field-element commitments, and its anchor is a field element.');
  if(![0,2,3].includes(groupSize)||(groupId===0n)!==(groupSize===0))throw new RollupRejection('group-invalid','A group has two or three members and a nonzero id.');
  const siblings=pending.spend.filter(s=>groupId!==0n&&s.slot.groupId===groupId);
  if(groupId!==0n&&(siblings.length>=groupSize||siblings.some(s=>s.slot.groupSize!==groupSize)))throw new RollupRejection('group-invalid','The group is already complete or disagrees on its size.');
  // Before the anchor checks: lightning-spend.ts frees its note on stale-anchor, so a landed copy must answer double-spend.
  if(nullifiers.some(nf=>spent(nf,kind)))throw new RollupRejection('double-spend','The note is already spent or pending.');
  // After double-spend, which a queued copy of this member must answer; this refuses only the submitter's own group, and a unit naming an outpoint twice could never be built.
  if(spend.coin&&siblings.some(s=>s.coin?.txid===spend.coin!.txid&&s.coin.vout===spend.coin!.vout))throw new RollupRejection('group-invalid','A group spends each deposit coin once.');
  if(kind==='recover'){
   const origin=spend.origin!,nf=nullifiers[0]!,riding=!state.archive.has(origin);
   // The rotating batch archives epoch-1 from live state: its final root is prevNoteRoot, its frozen sets prevNf and nullifiers.
   if(riding&&(state.prevNfSet.has(nf)||state.nullifiers.has(nf)))throw new RollupRejection('double-spend','The note was already spent in its own epoch or the next.');
   const noteFinal=riding?state.prevNoteRoot:state.archive.record(origin)!.noteFinal;
   if(anchor!==anchorOf(o.hash,noteFinal,noteFinal))throw new RollupRejection('stale-anchor','The recovery does not open against the final note root of its origin epoch.');
  }else{
   const epoch=state.epoch+(state.rotatesNext()?1:0);
   if((rCur!.epoch!==epoch&&rCur!.epoch!==epoch-1)||state.windowIndex(rCur!)<0)throw new RollupRejection('window-tag','The spend anchors on a root that is not a window leaf of a live epoch.');
   if(anchor!==anchorOf(o.hash,state.nextAnchorRoot(),rCur!.root))throw new RollupRejection('stale-anchor','The spend opens against another previous-epoch root than the next batch does; prove it again.');
  }
  if(statementOf(o.hash,{domain:ROLLUP_DOMAIN,...spend.slot,root:anchor})!==pub)throw new Error('The spend statement does not match its opening.');
  if((withdraw>0n)!==!!spend.program||(spend.program?destinationFieldOf(spend.program):0n)!==destination)throw new Error('The withdrawal destination does not match its P2TR program.');
  if(withdraw>0n&&assetField===0n&&withdraw<BigInt(o.dustSats??330))throw new Error(`A withdrawal pays at least the ${o.dustSats??330}-sat dust limit.`);
  if((assetField!==0n)!==!!spend.asset||(spend.asset?assetFieldOfId(spend.asset):0n)!==assetField)throw new Error('The boundary asset does not match its Arkade asset id.');
  if(spend.coin&&deposit===0n)throw new Error('A deposit coin needs a deposit leg.');
  if(spend.ciphertext&&(spend.ciphertext.length!==ROLLUP_RECORD_BYTES||ctDigestOf(spend.ciphertext)!==ctDigest))throw new Error('The note record does not match the slot digest.');
  if(spend.asset&&!journal.status().archive.reserves[spend.asset])throw new Error(`No reserve for asset ${spend.asset}.`);
  const admitted={...spend,receivedAt:now()};
  pending[kind].push(admitted);
  try{
   if(!await verify(o.clientKey[kind],spend.publics,spend.proof))throw new Error('Invalid client proof.');
   // After the proof, so an unproven recovery cannot pull frozen sets off disk; their witness is an archived origin's double-spend check.
   // A rotation undone during verify leaves the origin riding again, so the live sets are checked rather than nothing.
   if(kind==='recover'){const origin=spend.origin!,nf=nullifiers[0]!;
    if(state.archive.has(origin)){preload(origin);state.archive.witness(origin,nf);}
    else if(state.prevNfSet.has(nf)||state.nullifiers.has(nf))throw new RollupRejection('double-spend','The note was already spent in its own epoch or the next.');}
   proven.add(admitted);
   const unit=groupId===0n?[admitted]:pending.spend.filter(s=>s.slot.groupId===groupId);
   if(unit.length!==Math.max(groupSize,1))return;
   checkUnit(unit);
   if(groupId!==0n&&groupIdOf(o.hash,unit.map(s=>s.slot.nullifiers[0]!))!==groupId)throw new RollupRejection('group-invalid','The group id does not commit to its members.');
   // Guarded here rather than inside, so with the fee off admission awaits nothing new and interleaves as before.
   const unpaid=o.depositFee&&await checkDepositFee(unit);
   // The whole group goes, or its siblings would hold their notes until the stranded sweep and the rebuild would read as a double-spend.
   if(unpaid){const rest=pending.spend.filter(s=>s!==admitted&&unit.includes(s));pending.spend=pending.spend.filter(s=>!rest.includes(s));dropped(rest,'Its group does not carry the deposit fee it owes; rebuild the group with the fee.');throw unpaid;}
   for(const s of unit)checked.add(s);
  }catch(error){pending[kind]=pending[kind].filter(s=>s!==admitted);throw error;}
 };

 const dropped=(list:Iterable<RollupEpochSpend>,reason:string)=>{const ids=[...list].map(s=>s.id);if(ids.length)o.onDrop?.(ids,reason);};
 // The batch that ends an epoch moves the anchor the next one opens against, so every pad queued before it is stale already.
 const flushPadding=()=>{for(const kind of KINDS){dropped(padding[kind],'An epoch rotation made its anchor stale; prove it again.');padding[kind]=[];}};
 /** The padding slots a batch still needs: one for each root in `named` while places last, then slots whose root has an
  * age drawn from `ages`, or the newest where a batch may no longer open against that one. Read from the state before
  * the batch applies to it. */
 const buildPadding=async(kind:'spend'|'join',count:number,named:readonly EpochAnchorRef[],ages:readonly number[]):Promise<MadePadding[]>=>{
  const rPrev=state.nextAnchorRoot(),newest=roots.at(-1)!,made:MadePadding[]=[];
  for(let i=0;i<count;i++){
   const at=roots.length-1-(ages.length?ages[randomInt(ages.length)]!:0),want=named[i]??roots[at];
   const built=await o.makePad!(kind,{rPrev,rCur:want&&nameable(want)?want:newest});
   // Proofless until provePadding fills it in, which run() checks before any slot reaches a transaction.
   made.push({spend:{id:'pad-'+randomBytes(8).toString('hex'),slot:built.slot,publics:built.publics,ciphertext:built.ciphertext,receivedAt:Infinity,proof:undefined as unknown as SnarkProof},prove:built.prove});
  }
  return made;
 };
 /** One padding proof at a time beside the batch proof, for as long as that one is `wanted`; each that lands joins `proved`, so an undone batch keeps it as a spare. */
 const provePadding=async(made:readonly MadePadding[],proved:RollupEpochSpend[],wanted:()=>boolean)=>{
  const until=now()+ROLLUP_PAD_LIMIT_MS;
  for(const pad of made){
   let failure:unknown;
   for(let tries=0;tries<ROLLUP_PAD_TRIES;tries++){
    if(!wanted())return;
    if(now()>=until)throw new Error(`The padding was not proved within ${ROLLUP_PAD_LIMIT_MS/60_000} minutes.`);
    try{pad.spend.proof=await pad.prove();failure=undefined;break;}catch(error){failure=error;}
   }
   if(failure)throw failure;
   proved.push(pad.spend);
  }
 };
 const run=async(kind:EpochBatchKind):Promise<RollupTick>=>{
  if(state.archive.count()>=2**ARCHIVE_DEPTH)throw new RollupRejection('archive-full','The epoch archive is full, so no batch of any kind can be proved again.');
  const live=(s:RollupEpochSpend)=>kind==='recover'?archived(s.origin!)&&!s.slot.nullifiers.some(nf=>state.recovered.has(nf))
   :s.slot.anchor===anchorOf(o.hash,state.nextAnchorRoot(),s.slot.rCur!.root)&&state.windowIndex(s.slot.rCur!)>=0&&!s.slot.nullifiers.some(nf=>state.nullifiers.has(nf));
  dropped([...pending[kind],...padding[kind]].filter(s=>!live(s)),kind==='recover'?'Its note is already recovered, or its epoch is no longer archived.'
   :'An epoch rotation made its anchor stale, its root left the 64-batch window, or its note is already spent; prove it again.');
  pending[kind]=pending[kind].filter(live);padding[kind]=padding[kind].filter(live);
  if(kind==='spend'){
   const stranded=pending.spend.filter(s=>s.slot.groupId!==0n&&now()-s.receivedAt>ROLLUP_GROUP_WAIT_MS&&pending.spend.filter(p=>p.slot.groupId===s.slot.groupId).length<s.slot.groupSize);
   dropped(stranded,'The rest of its group never arrived.');pending.spend=pending.spend.filter(s=>!stranded.includes(s));
   const floorMs=o.depositFloorMs??72*3600_000;
   for(const s of pending.spend.filter(s=>s.coin))if(o.transport.fresh&&!await o.transport.fresh(depositFacts(s),floorMs)){
    const drop=unitsOf(pending.spend,p=>p===s);pending.spend=pending.spend.filter(p=>!drop.has(p));
    dropped(drop,`The deposit coin is spent, changed, or expires within ${Math.round(floorMs/3600_000)} hours.`);
   }
  }
  // A unit takes one slot per coin, and signing drops whichever slot the owner did not sign.
  const ready=pending[kind].filter(s=>selectable(s));
  // A recover batch is one slot wide: it takes no padding and waits for no company.
  const chosen=kind==='recover'?choose(ready.slice(0,1),undefined,0,lastBatchAt.recover)
   :choose(ready,kind==='spend'?coinCap:undefined,kind==='join'?o.joinWaitMs??JOIN_BATCH_WAIT_MS:o.batchWaitMs??BATCH_WAIT_MS,lastBatchAt[kind]);
  if(!chosen)return undefined;
  const taker=await o.transport.spentBy?.(journal.status().archive.head);
  if(taker)return {blocked:`The pool head was spent by ${taker}, a batch this operator did not build. Post that batch's record to /api/rollup/external to continue.`};
  const started=now(),clients=chosen.units.flat(),places=kind==='recover'?0:BATCH_SLOTS-chosen.slots;
  const paid=kind==='recover'?[]:clients.filter(s=>s.slot.rCur).map(s=>s.slot.rCur!).filter((r,i,all)=>all.findIndex(other=>sameRef(other,r))===i);
  // Every root this batch's payments name gets a slot of its own while places last: the kept one that names it, or one built below.
  const cover=paid.flatMap(r=>padding[kind].find(s=>sameRef(s.slot.rCur!,r))??[]),named=paid.filter(r=>!cover.some(s=>sameRef(s.slot.rCur!,r)));
  const spares=[...cover,...padding[kind].filter(s=>!cover.includes(s))].slice(0,o.makePad?Math.min(places,Math.max(cover.length,places-named.length)):places);
  if(spares.length<places&&!o.makePad)throw new Error('padding');
  const ages=kind==='recover'?[]:clients.filter(s=>s.slot.rCur).map(s=>ageOf(s.slot.rCur!));
  let made:MadePadding[]=[];
  if(places>spares.length){
   const padded=kind as 'spend'|'join';
   made=await buildPadding(padded,places-spares.length,named,[...padAges[padded],...ages]);
  }
  const spends=(o.order??shuffleRollupUnits)([...chosen.units,...[...spares,...made.map(m=>m.spend)].map(s=>[s])]).flat();
  const selection={spends,...(chosen.asset?{asset:chosen.asset}:{}),legs:rollupBatchLegs(spends as unknown as RollupSpend[])};
  const deposits=spends.filter(s=>s.coin);
  padding[kind]=padding[kind].filter(s=>!spares.includes(s));
  pending[kind]=pending[kind].filter(s=>!clients.includes(s));inflight=clients;inflightPadding=[...spares];inflightAges=ages;inflightKind=kind;
  const turnWas=lastBatchAt[kind];lastBatchAt[kind]=now();undoPick=()=>{lastBatchAt[kind]=turnWas;};
  const archive=journal.status().archive,reserveCoin=selection.asset?archive.reserves[selection.asset]:undefined;
  let submitted=false,applied=false,evict=false;
  const gate=<T>(build:()=>T):T=>{try{return build();}catch(error){evict=true;throw error;}};
  const oldest=Math.min(...clients.map(s=>s.receivedAt));
  try{
   if(selection.asset&&!reserveCoin)gate(()=>{throw new Error(`No reserve for asset ${selection.asset}.`);});
   const result=gate(()=>{if(kind==='recover')preload(selection.spends[0]!.origin!);return state.apply(kind,selection.spends.map(s=>s.slot));});applied=true;
   if(state.rotatesNext())flushPadding();
   // Both are awaited, so a padding proof that keeps failing cannot outlive the batch that ordered it.
   let wanted=true;
   const [batch,pads]=await Promise.allSettled([o.prover[kind].prove(epochBatchInput(result.witness),result.publicSignals).catch(error=>{wanted=false;throw error;}),provePadding(made,inflightPadding,()=>wanted)]);
   if(batch.status==='rejected')throw batch.reason;
   if(pads.status==='rejected')throw pads.reason;
   const proof=batch.value,proved=now();
   if(selection.spends.some(s=>!s.proof))throw new Error('A batch slot carries no client proof.');
   const witness=rollupWitness(proof,selection.spends.map(s=>({proof:s.proof,publics:s.publics})));
   const reserve=reserveCoin?{...poolCoin(reserveCoin,pool.reserve),amount:BigInt(reserveCoin.amount)}:undefined;
   const built=gate(()=>buildRollupBatchTx({kind,head:poolCoin(archive.head,kind==='recover'?pool.batchRecover:kind==='join'?pool.batchJoin:pool.batch),...(reserve?{reserve}:{}),deposits:deposits.map(s=>s.coin!),legs:selection.legs,token:o.token,...(selection.asset?{asset:selection.asset}:{}),
    leaves:o.leaves,witness,newPacket:Uint8Array.from([...le32(state.commitment()),...le32(result.daRoot),...le32(result.blockRoot)]),checkpoint:o.checkpoint}));
   const firstDeposit=reserve?2:1;
   let request={arkTx:base64.encode(built.arkTx.toPSBT()),checkpoints:built.checkpoints.map(tx=>base64.encode(tx.toPSBT()))};
   if(deposits.length){
    const signed=await o.signDeposits(request,deposits);
    const tampered=!!signed&&!sameRequest(signed,request);
    const refused=signed&&!tampered?deposits.filter((s,i)=>!stockCustomerSigned(signed,serverKeyHex,firstDeposit+i)):deposits;
    if(refused.length){
     const drop=unitsOf(inflight,s=>refused.includes(s));
     inflight=inflight.filter(s=>!drop.has(s));
     const reason=tampered?'The signed batch is not the batch the operator built; its deposits are dropped.':'A depositor did not sign; the batch is rebuilt without their deposits.';
     dropped(drop,reason);throw new Error(reason);
    }
    verifyStockCustomerSignatures(signed!,serverKeyHex,firstDeposit);request=signed!;
   }
   const weights=stockSignedWeights(request,true),limit=o.weightLimit??40_000;
   if(weights.ark>limit||weights.checkpoints.some(w=>w>limit)){
    if(kind==='spend')coinCap=Math.max(0,deposits.length-1);
    throw new Error(`The batch weighs ${weights.ark} WU, over the ${limit} WU weight limit; the next one takes fewer deposits.`);
   }
   const nx=selection.legs.reduce((sum,leg)=>sum+(leg.asset?leg.deposit-leg.withdraw:0n),0n);
   const plan:RollupEpochPlan={version:1,request,record:recordOf(kind,selection.spends,result.blockRoot),firstDeposit,...(reserve?{asset:selection.asset!,reserveAmount:String(reserve.amount+nx)}:{})};
   submitted=true;
   const outcome=await journal.submit('batch-'+archive.batches,plan);
   arrived();if(kind==='spend')coinCap=undefined;
   return {txid:outcome.receipt.txid,batch:archive.batches,timings:{waitedMs:started-oldest,proveMs:proved-started,publishMs:now()-proved}};
  }catch(error){
   if(submitted&&journal.status().pending)return {blocked:String((error as Error).message)};
   if(applied)state.undoLast();
   padding[kind].unshift(...inflightPadding);if(!evict)pending[kind].unshift(...inflight);else dropped(inflight,'The batch builder refused it: '+(error as Error).message);
   setDown();
   throw error;
  }
 };

 // An unreadable plan can never be adopted, and the operator already builds on the head a kept plan spends, so skipping one loses nothing but the file, which stays for a person to read; it is read again each tick, as the error may pass. Each is warned about once, and `unread` holds the head that was current then.
 const unread=new Map<string,string>();
 const readKept=(name:string)=>{
  try{
   const plan=JSON.parse(readFileSync(join(kept,name),'utf8')) as RollupEpochPlan;
   if(plan.record.slots.length!==(plan.record.kind==='recover'?1:BATCH_SLOTS)||!plan.record.slots.every(s=>typeof s.publics[0]==='string'))throw new Error('its record does not name every statement');
   return {plan,head:headOf(plan)};
  }catch(error){
   if(!unread.has(name)){console.warn(`[rollup] Ignoring the abandoned plan ${join(kept,name)}, which cannot be read: ${(error as Error).message}`);unread.set(name,journal.status().archive.head.txid);}
   return undefined;
  }
 };
 const keptNames=()=>readdirSync(kept).filter(name=>/^[0-9a-f]{64}\.json$/.test(name));
 /** With `txid`, false says this call could not read that plan. */
 const adopt=async(txid?:string):Promise<RollupTick|false>=>{
  for(const name of txid?[`${txid}.json`]:keptNames()){
   const read=readKept(name);
   if(!read){if(txid)return false;continue;}
   const {plan,head}=read,archive=journal.status().archive;
   if(head.txid!==archive.head.txid||head.vout!==archive.head.vout){rmSync(join(kept,name));continue;}
   if(!await o.transport.lookup(plan.request))continue;
   const outcome=await journal.submit('batch-'+archive.batches,plan);
   rmSync(join(kept,name));
   return {txid:outcome.receipt.txid,batch:archive.batches};
  }
  return undefined;
 };

 return {
  state,submit,
  /** Puts proved padding slots aside as spares; the batch that follows takes them of their kind before it builds any. */
  addPadding:(spends:RollupEpochSpend[])=>{for(const s of spends){const kind=kindOf(s);if(kind==='recover'||!s.slot.rCur)throw new Error('Padding is a spend or join slot that names its window leaf.');padding[kind].push(s);}},
  pending:()=>queued(pending).length,
  pendingIds:()=>[...queued(pending),...inflight].map(s=>s.id),
  /** The statements a batch already sent may still land: the plan without a known outcome, and any abandoned one that spends the current head. Both are on disk, so a restart still knows them. Undefined while a kept plan that may be one of them cannot be read; a file found unreadable under an earlier head is none. */
  undecided:():Set<string>|undefined=>{
   const {head}=journal.status().archive,plans=[journal.pendingPlan()];
   try{
    for(const name of keptNames()){
     const read=readKept(name);
     if(!read&&unread.get(name)===head.txid)return undefined;
     if(read?.head.txid===head.txid&&read.head.vout===head.vout)plans.push(read.plan);
    }
   }catch{return undefined;}
   return new Set(plans.flatMap(plan=>plan?.record.slots.map(s=>s.publics[0]!)??[]));
  },
  /** How many proved spares are waiting: 0 unless a batch was undone, since a batch builds the padding it needs. */
  padding:(kind?:EpochBatchKind)=>kind?padding[kind].length:queued(padding).length,
  status:()=>({...journal.status(),...accepted}),
  /** Follows a batch another prover got accepted from this pool's head; the caller has checked the network accepted `tx`. With `slots` a recovery needs its origin's archive file, and without them (chain-only) it needs none. */
  follow:async(external:{tx:Transaction;checkpoints:Transaction[];slots?:FollowedSlot[];at:number;reserveAmount?:string}):Promise<{batch:number;txid:string}>=>{
   if(busy)throw new Error('The operator is busy; try again.');busy=true;
   try{
    const {tx}=external,facts=readEpochBatchTx(tx,o.leaves),[head,second]=spentCoins(tx,external.checkpoints);
    let archive=journal.status().archive,slots=external.slots;
    if(head!.txid!==archive.head.txid||head!.vout!==archive.head.vout)throw new Error(`Transaction ${tx.id} spends ${head!.txid}:${head!.vout}, not this pool's head.`);
    const check=(list:FollowedSlot[])=>{
     const m=EPOCH_NULLIFIERS[facts.kind];
     if(list.length!==facts.publics.length)throw new Error('The record has the wrong number of slots.');
     if(list.some(s=>s.nullifiers.length!==m))throw new Error(`Every slot of a ${facts.kind} batch spends ${m===2?'two notes':'one note'}.`);
     list.forEach((s,i)=>{
      if(statementOf(o.hash,{domain:ROLLUP_DOMAIN,...slotOf(s),root:BigInt(s.anchor)})!==facts.publics[i]![0])throw new Error(`Slot ${i} does not match the statement the transaction carries.`);
      if(s.ciphertext&&ctDigestOf(hex.decode(s.ciphertext))!==BigInt(s.ctDigest))throw new Error(`Slot ${i}'s note record does not match its digest.`);
     });
    };
    if(slots)check(slots);
    let givenUp:{kind:string;plan:()=>RollupEpochPlan|undefined;failed?:{error:unknown}}|undefined;
    // Past the grace a lookup that throws counts as one that does not confirm, or an indexer that keeps failing would refuse the follow for good.
    const waitOrGiveUp=(kind:string,until:string,plan:()=>RollupEpochPlan|undefined,failed?:{error:unknown})=>{
     if(now()-external.at<=OWN_FOLLOW_GRACE_MS){if(failed)throw failed.error;throw new Error(`Transaction ${tx.id} is this operator's ${kind} batch ${archive.batches}; ${until} once the network shows it.`);}
     givenUp={kind,plan,...(failed?{failed}:{})};
    };
    if(journal.status().pending){
     const plan=journal.pendingPlan()!;
     if(Transaction.fromPSBT(base64.decode(plan.request.arkTx)).id===tx.id){
      // Only the plan holds this batch's note records. Without `sent`, reconcile cannot abandon a plan whose transaction landed.
      const was=sent;let r:{receipt?:StockNativeReceipt}={},failed:{error:unknown}|undefined;sent=undefined;
      try{r=await journal.reconcile() as {receipt?:StockNativeReceipt};}catch(error){failed={error};}finally{if(!r.receipt)sent=was;}
      if(r.receipt){arrived();return {batch:archive.batches,txid:r.receipt.txid};}
      waitOrGiveUp('own','it settles from its plan',()=>plan,failed);
      // Kept before the journal lets it go: a crash before this follow writes its record leaves a kept plan the next follow or tick uses.
      keep(plan);
     }
     journal.discard();sent=undefined;
     if(state.batchCount>archive.batches)state.undoLast();
     padding[inflightKind].unshift(...inflightPadding);pending[inflightKind].unshift(...inflight);setDown();
    }
    if(!givenUp&&existsSync(join(kept,`${tx.id}.json`))){
     let adopted:RollupTick|false,failed:{error:unknown}|undefined;
     // A throw after adopt journaled the plan leaves it pending, which only the pending path may settle.
     try{adopted=await adopt(tx.id);}catch(error){if(journal.status().pending)throw error;failed={error};}
     if(adopted&&'txid' in adopted)return {batch:adopted.batch,txid:adopted.txid};
     if(adopted!==false)waitOrGiveUp('abandoned','it is adopted from its kept plan',()=>readKept(`${tx.id}.json`)?.plan,failed);
    }
    if(givenUp){
     // The plan's slots are this transaction's own, but they are verified as posted slots are, against the chain, before any is kept.
     let why='it cannot be read';
     try{
      const own=givenUp.plan()?.record.slots;
      if(own){check(own);if(facts.kind==='recover')for(const s of own)if(s.origin!==undefined)preload(s.origin);
       const replica=state.clone(),replay=replica.apply(facts.kind,own.map(slotOf));
       if(replica.commitment()!==facts.commitment||replay.daRoot!==facts.daRoot)throw new Error('The record does not match the state the transaction committed to.');
       slots=own;why='';}
     }catch(error){why=(error as Error).message;}
     console.warn(`[rollup] Transaction ${tx.id} landed over ${OWN_FOLLOW_GRACE_MS/60_000} minutes ago and the network still does not confirm this operator's ${givenUp.kind} plan for batch ${archive.batches}${givenUp.failed?` (its lookup failed: ${(givenUp.failed.error as Error)?.message??String(givenUp.failed.error)})`:''}; `+
      (why?`the plan's slots do not verify (${why}), so it is followed ${external.slots?'with the posted slots':'chain-only'} and that plan's note records are given up.`:'it is followed with the plan\'s own slots.'));
    }
    if(facts.kind==='recover')for(const s of slots??[])if(s.origin!==undefined)preload(s.origin,' (restore it, or follow this batch chain-only, without slots)');
    const replica=state.clone();
    if(slots){
     const replay=replica.apply(facts.kind,slots.map(slotOf));
     if(replica.commitment()!==facts.commitment||replay.daRoot!==facts.daRoot)throw new Error('The record does not match the state the transaction committed to.');
    }else if(replica.applyFromChain(facts.kind,facts.nullifiers,facts.noteBlockRoot)!==facts.commitment)throw new Error('The transaction does not reconstruct a consistent state.');
    const reserveAsset=second&&Object.entries(archive.reserves).find(([,c])=>c.txid===second.txid&&c.vout===second.vout)?.[0];
    if(reserveAsset&&external.reserveAmount===undefined)throw new Error('Following a batch that moves a reserve needs the reserve\'s new amount.');
    const record:RollupEpochRecord={kind:facts.kind,slots:slots
     ?slots.map((s,i)=>({...s,publics:facts.publics[i]!.map(String)}))
     :facts.nullifiers.map((nf,i)=>({anchor:'0',nullifiers:nf.map(String),commitments:['0','0'],ctDigest:'0',groupId:'0',groupSize:0,publics:facts.publics[i]!.map(String)})),noteBlockRoot:String(facts.noteBlockRoot),txid:tx.id,at:external.at};
    writeSnapshot(bodyPath(archive.batches),new TextEncoder().encode(JSON.stringify(record)));
    state.applyFromChain(facts.kind,facts.nullifiers,facts.noteBlockRoot);
    if(state.rotatesNext())flushPadding();
    const coin=(vout:number)=>({txid:tx.id,vout,value:Number(tx.getOutput(vout).amount),sourceTxHex:hex.encode(tx.toBytes(true,true))});
    // As the batch path's own undoLast does: a commit that does not land must leave no batch applied above the journal.
    // The indexes are written first; an entry for a batch that did not land is ignored by enrich, or cut at the next open.
    try{if(fillable(record)){bare.set(tx.id,archive.batches);saveBare();}indexTxid(archive.batches,tx.id);archive=await journal.updateArchive(a=>({...a,head:coin(0),reserves:reserveAsset?{...a.reserves,[reserveAsset]:{...coin(1),amount:external.reserveAmount!}}:a.reserves,batches:a.batches+1}));}
    catch(error){state.undoLast();throw error;}
    lastBatchAt[facts.kind]=now();remember();batchTxids?.add(tx.id);
    persist(o.snapshotEvery??SNAPSHOT_EVERY);
    return {batch:archive.batches-1,txid:tx.id};
   }finally{busy=false;}
  },
  /** Fills in a followed record, against the chain data it already holds: a chain-only one whole, or a full one's missing note records, so a record filled in without them is never locked. Only the record is rewritten. */
  enrich:async(txid:string,slots:FollowedSlot[]):Promise<{batch:number;txid:string}>=>{
   if(busy)throw new Error('The operator is busy; try again.');busy=true;
   try{
    const batch=bare.get(txid)??-1,record=batch>=0&&batch<journal.status().archive.batches?JSON.parse(readFileSync(bodyPath(batch),'utf8')) as RollupEpochRecord:undefined;
    if(!record||record.txid!==txid)throw new Error(`This pool holds no followed record of transaction ${txid} that can be filled in.`);
    const m=EPOCH_NULLIFIERS[record.kind],whole=chainOnly(record);
    if(slots.length!==record.slots.length)throw new Error('The record has the wrong number of slots.');
    if(slots.some(s=>s.nullifiers.length!==m))throw new Error(`Every slot of a ${record.kind} batch spends ${m===2?'two notes':'one note'}.`);
    if(blockRootOf(o.hash,slots.flatMap(s=>s.commitments.map(BigInt)))!==BigInt(record.noteBlockRoot))throw new Error('The slots\' commitments do not rebuild the block root the batch committed to.');
    slots.forEach((s,i)=>{
     const chain=record.slots[i]!,ciphertext=s.ciphertext===undefined?undefined:hex.decode(s.ciphertext);
     if(s.nullifiers.some((nf,k)=>BigInt(nf)!==BigInt(chain.nullifiers[k]!)))throw new Error(`Slot ${i} does not spend the notes the transaction carries.`);
     if(statementOf(o.hash,{domain:ROLLUP_DOMAIN,...slotOf(s),root:BigInt(s.anchor)})!==BigInt(chain.publics[0]!))throw new Error(`Slot ${i} does not match the statement the transaction carries.`);
     if(ciphertext&&(ciphertext.length!==ROLLUP_RECORD_BYTES||ctDigestOf(ciphertext)!==BigInt(s.ctDigest)))throw new Error(`Slot ${i}'s note record does not match its digest.`);
    });
    // The statement binds neither rCur nor origin, so neither can be checked here, and neither is served.
    const full:RollupEpochRecord={...record,slots:slots.map(({rCur:_r,origin:_o,...s},i)=>{const kept=record.slots[i]!;return whole?{...s,publics:kept.publics}:{...kept,ciphertext:kept.ciphertext??s.ciphertext};})};
    if(!whole&&full.slots.every((s,i)=>s.ciphertext===record.slots[i]!.ciphertext))throw new Error(`Batch ${batch} already carries every note record it can be given.`);
    writeSnapshot(bodyPath(batch),new TextEncoder().encode(JSON.stringify(full)));
    return {batch,txid};
   }finally{busy=false;}
  },
  relocate:(moved:Pick<RollupArchive,'head'|'reserves'>)=>journal.updateArchive(archive=>({...archive,head:moved.head,reserves:moved.reserves})),
  /** Runs at most one batch: resolves an unresolved submission first, then closes a due batch. */
  tick:async():Promise<RollupTick>=>{
   if(busy)return undefined;busy=true;
   try{
    if(journal.status().pending){
     const batch=journal.status().archive.batches;
     let r=await journal.reconcile() as {resolved:boolean;abandoned?:boolean;receipt?:StockNativeReceipt};
     if(!r.resolved){
      if(sent&&now()-sent.at<sent.graceMs)return {blocked:'A submitted batch has no known outcome yet.'};
      try{r={resolved:true,...await journal.retransmit()};}catch(error){return {blocked:String((error as Error).message)};}
     }
     if(r.abandoned){
      if(state.batchCount>journal.status().archive.batches)state.undoLast();
      const refused=unitsOf(inflight,s=>!!s.coin);
      dropped(refused,'The network kept refusing the batch with this deposit.');
      padding[inflightKind].unshift(...inflightPadding);pending[inflightKind].unshift(...inflight.filter(s=>!refused.has(s)));
      setDown();sent=undefined;
      return {blocked:'A submitted batch was abandoned; its plan is kept in case it lands.'};
     }
     arrived();sent=undefined;
     if(r.receipt)return {txid:r.receipt.txid,batch};
    }
    const adopted=await adopt();if(adopted)return adopted;
    let short:EpochBatchKind|undefined;
    for(let i=0;i<KINDS.length;i++){
     const kind=KINDS[(lead+i)%KINDS.length]!;
     try{const ran=await run(kind);if(ran){if('txid' in ran)lead=(lead+i+1)%KINDS.length;return ran;}}catch(error){if((error as Error).message!=='padding'){lead=(lead+i+1)%KINDS.length;throw error;}short??=kind;}
    }
    return short?{blocked:`Not enough padding ${short==='join'?'joins':'spends'}.`}:undefined;
   }finally{persist(o.snapshotEvery??SNAPSHOT_EVERY);busy=false;}
  },
  close:()=>journal.close(),
 };
}
export type RollupEpochOperator=Awaited<ReturnType<typeof openRollupEpochOperator>>;
export type RollupEpochStatus=ReturnType<RollupEpochOperator['status']>;
