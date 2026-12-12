import {EpochAccount,type EpochAccountSnapshot} from '../../packages/protocol/src/rollup/epoch-account.ts';
import {CHECKPOINT_EVERY,NOTE_DEPTH,SUBTREE_DEPTH} from '../../packages/protocol/src/rollup/constants.ts';
import type {FrontierCheckpoint} from '../../packages/protocol/src/rollup/frontier.ts';
import type {Hash} from '../../packages/protocol/src/rollup/notes.ts';
import type {PoolApi,RollupPoolStatus} from './pool.ts';
import {epochCatchUp,type EpochOnBatch} from './epoch-sync.ts';
import {isPrivatePoolApi} from './network-privacy.ts';
import {reportSyncProgress,type SyncProgressObserver} from './sync-progress.ts';

/** The batch a restore starts at for a wallet made on or after `createdAt`, a day early; picked from every checkpoint's time so the pool never learns the date. /times is indexed by global batch on an epoch pool too. */
export async function epochBirthCheckpoint(api:PoolApi,createdAt:number):Promise<number>{
 const {every,at}=await api<{every:number;at:number[]}>('/times');
 let k=0;at.forEach((time,i)=>{if(time<=createdAt-86_400_000)k=i;});
 return k*every;
}
type Keys={ask:bigint;nk:bigint;viewSecret:Uint8Array};

export const knownEpochPool=(status:RollupPoolStatus|undefined,token?:string)=>{
 const pool=status?.pool;
 return status?.phase==='ready'&&pool&&(token===undefined||pool.token===token)&&Number.isSafeInteger(pool.epochLen)&&pool.epochLen!>0&&Number.isSafeInteger(pool.batches)&&pool.batches>=0&&typeof pool.root==='string'?{...pool}:undefined;
};

export const epochPoolOf=async(api:PoolApi,known?:RollupPoolStatus['pool'])=>{
 const pool=known??(await api<RollupPoolStatus>('/status')).pool;
 if(!pool?.epochLen)throw new Error('That pool is not an open epoch pool.');
 return {...pool,epochLen:pool.epochLen};
};

const confirmed=new WeakMap<EpochAccount,number>();
export const epochConfirmed=(account:EpochAccount)=>confirmed.get(account)===account.batchCount;

/** Caught up, an account must have the pool's accepted root. A previous-epoch root that contradicts the account's throws: a quiet replay would hide the drift. */
export async function epochMatchesPool(account:EpochAccount,api:PoolApi,tries=3,onBatch?:EpochOnBatch,watched?:()=>Iterable<bigint>,known?:RollupPoolStatus['pool'],onSyncProgress?:SyncProgressObserver,resumeAtHead=false):Promise<boolean>{
 for(let i=0;i<tries;i++){
  // Watch setup still reads history. An unchanged saved head can be verified before it.
  if(i||!resumeAtHead||known?.batches!==account.batchCount||known.epoch!==account.epoch||known.prevNoteRoot===undefined||account.prevNoteRoot()===undefined)
   await epochCatchUp(account,api,onBatch,undefined,watched,onSyncProgress);
  reportSyncProgress(onSyncProgress,{stage:'verifying',through:account.batchCount,...(i===0&&known?.batches===account.batchCount?{total:known.batches}:{})});
  // A count's root never changes, so a status the caller just read answers for its own count.
  const pool=i===0&&known?.batches===account.batchCount?known:(await api<RollupPoolStatus>('/status')).pool;
  if(pool?.batches!==account.batchCount)continue;
  const prev=account.prevNoteRoot();
  if(pool.prevNoteRoot!==undefined&&prev!==undefined&&BigInt(pool.prevNoteRoot)!==prev)throw Object.assign(new Error(`The pool says epoch ${account.epoch-1} closed on another root than this wallet holds; its saved state drifted across a rotation.`),{code:'root-drift'});
  const matches=BigInt(pool.root)===account.latestRoot();
  if(matches){confirmed.set(account,account.batchCount);reportSyncProgress(onSyncProgress,{stage:'verified',through:account.batchCount,total:pool.batches});}
  return matches;
 }
 return false;
}

/**
 * An account for keys that hold nothing before `bornAt`. Born in the pool's current epoch at or past a checkpoint, it starts at the last one not
 * after its birthday, with the pool's previous-epoch root; otherwise it replays from the start of the epoch before its birthday, whose rotation teaches it that root.
 */
export async function epochFreshAccount(hash:Hash,keys:Keys,bornAt:number,api:PoolApi,onBatch?:EpochOnBatch,watched?:()=>Iterable<bigint>,onSyncProgress?:SyncProgressObserver,known?:RollupPoolStatus['pool']):Promise<EpochAccount>{
 const pool=await epochPoolOf(api,known),{epochLen}=pool,epoch=Math.floor(bornAt/epochLen),blocks=Math.floor((bornAt-epoch*epochLen)/CHECKPOINT_EVERY)*CHECKPOINT_EVERY;
 // pool.epoch is the last accepted batch's: at an epoch's end the count alone names the next epoch, whose checkpoint 404s.
 if(!isPrivatePoolApi(api)&&epoch===pool.epoch&&blocks>0&&pool.prevNoteRoot!==undefined)try{
  const checkpoint=await api<FrontierCheckpoint&{epoch:number}>(`/checkpoints/${epoch}/${blocks}`);
  const account=checkpoint.epoch===epoch&&checkpoint.blocks===blocks?EpochAccount.atCheckpoint(hash,keys,{epochLen,checkpoint,prevNoteRoot:BigInt(pool.prevNoteRoot),bornAt}):undefined;
  if(account&&await epochMatchesPool(account,api,undefined,onBatch,watched,pool,onSyncProgress))return account;
 }catch{/* the checkpoint start is only a shortcut, so any failure confirming it (a 404, a checkpoint that does not parse, a 429, an onBatch that threw) falls back instead of rejecting: the replay start below needs none of it and is always right */}
 const start=Math.max(epoch-1,0);
 const account=start?EpochAccount.atCheckpoint(hash,keys,{epochLen,checkpoint:{epoch:start,blocks:0,filled:Array<string>(NOTE_DEPTH-SUBTREE_DEPTH).fill('0')},bornAt}):EpochAccount.owning(hash,keys,{epochLen,bornAt});
 if(isPrivatePoolApi(api)&&!await epochMatchesPool(account,api,undefined,onBatch,watched,pool,onSyncProgress))throw new Error('The pool history does not match its published root.');
 return account;
}

/** Resumes a v2 snapshot the pool agrees with. One it refuses, or whose root it refutes, gives way to a fresh account and the reason; a contradicting prevNoteRoot throws. */
export async function loadEpochAccount(hash:Hash,keys:Keys,o:{snapshot?:EpochAccountSnapshot;bornAt:number;api:PoolApi;onBatch?:EpochOnBatch;watched?:()=>Iterable<bigint>;status?:RollupPoolStatus;onSyncProgress?:SyncProgressObserver}):Promise<{account:EpochAccount;resumed:boolean;error?:string}>{
 const known=knownEpochPool(o.status);
 const fresh=async(error?:string)=>({account:await epochFreshAccount(hash,keys,o.bornAt,o.api,o.onBatch,o.watched,o.onSyncProgress,known),resumed:false,...(error?{error}:{})});
 if(!o.snapshot)return fresh();
 let account:EpochAccount,pool:Awaited<ReturnType<typeof epochPoolOf>>;
 try{pool=await epochPoolOf(o.api,known);account=EpochAccount.fromSnapshot(hash,keys,o.snapshot,pool.epochLen);}
 catch(error){return fresh(error instanceof Error?error.message:String(error));}
 return await epochMatchesPool(account,o.api,undefined,o.onBatch,o.watched,pool,o.onSyncProgress)?{account,resumed:true}:fresh('The saved wallet does not match the pool; syncing from the pool.');
}
