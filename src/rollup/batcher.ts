import {randomInt} from 'node:crypto';
import {BATCH_SLOTS} from '../../packages/protocol/src/rollup/constants.ts';
import type {BatchSlot} from '../../packages/protocol/src/rollup/state.ts';
import type {RollupCoin,RollupLeg,SnarkProof} from './covenant.ts';

export const RESERVE_DEPOSIT_INPUTS=7;
export const BATCH_WAIT_MS=10_000;
/** A join batch costs a 908,989-constraint proof, so one consolidation waits longer for company. */
export const JOIN_BATCH_WAIT_MS=60_000;

/** One slot as the operator receives it: the opening, its seven public inputs, the client proof and boundary details. */
export interface RollupSpend {
 id:string;
 slot:BatchSlot;
 publics:readonly [bigint,bigint,bigint,bigint,bigint,bigint,bigint];
 proof:SnarkProof;
 receivedAt:number;
 asset?:string;
 program?:Uint8Array;
 coin?:RollupCoin&{assetAmount?:bigint};
 /** The sealed note record whose digest the slot's ctDigest commits to; padding has none. */
 ciphertext?:Uint8Array;
}
export interface RollupSelection {spends:RollupSpend[];asset?:string;legs:RollupLeg[]}
export interface RollupUnits {units:RollupSpend[][];asset?:string;slots:number}

const legOf=(s:RollupSpend):RollupLeg=>({deposit:s.publics[3],withdraw:s.publics[4],asset:s.publics[5]!==0n,...(s.program?{program:s.program}:{})});

/** Units are single spends or complete groups, oldest first; a unit waits while its group is incomplete or its asset differs. */
function units(pending:readonly RollupSpend[]):RollupSpend[][] {
 const out:RollupSpend[][]=[],seen=new Set<bigint>();
 for(const spend of pending){
  const {groupId,groupSize}=spend.slot;
  if(groupId===0n){out.push([spend]);continue;}
  if(seen.has(groupId))continue;
  seen.add(groupId);
  const members=pending.filter(other=>other.slot.groupId===groupId);
  if(members.length===groupSize)out.push(members);
 }
 return out;
}

/** The units of the next batch once it is full or `waitMs` after the last one, else undefined. */
export function chooseRollupUnits(pending:readonly RollupSpend[],now:number,maxCoins=BATCH_SLOTS,waitMs=BATCH_WAIT_MS,lastBatchAt=-Infinity):RollupUnits|undefined {
 if(!pending.length)return undefined;
 const chosen:RollupSpend[][]=[],held=new Set<string>();
 let asset:string|undefined,coins=0,slots=0;
 for(const unit of units(pending)){
  const unitAsset=unit.find(s=>s.publics[5]!==0n)?.asset;
  if(unitAsset&&asset&&unitAsset!==asset)continue;
  const nextAsset=asset??unitAsset,nextCoins=coins+unit.filter(s=>s.coin).length;
  if(slots+unit.length>BATCH_SLOTS||nextCoins>Math.min(maxCoins,nextAsset?RESERVE_DEPOSIT_INPUTS:BATCH_SLOTS))continue;
  // A batch spending one outpoint twice is refused, and admission cannot tell a coin's owner, so a twin waits for a batch this one is not in; only a unit that goes claims its coins.
  const outpoints=unit.filter(s=>s.coin).map(s=>s.coin!.txid+':'+s.coin!.vout);
  if(outpoints.some((outpoint,i)=>held.has(outpoint)||outpoints.indexOf(outpoint)<i))continue;
  chosen.push(unit);for(const outpoint of outpoints)held.add(outpoint);asset=nextAsset;coins=nextCoins;slots+=unit.length;
 }
 if(!slots)return undefined;
 if(slots<BATCH_SLOTS&&now-lastBatchAt<waitMs)return undefined;
 return {units:chosen,...(asset?{asset}:{}),slots};
}
export const rollupBatchLegs=(spends:readonly RollupSpend[]):RollupLeg[]=>spends.map(legOf);
/** The units in a drawn order, each moving as a whole, so a group stays together and in order. */
export function shuffleRollupUnits<T>(units:readonly T[][],pick=randomInt):T[][] {
 const out=[...units];
 for(let i=out.length-1;i>0;i--){const j=pick(i+1);[out[i],out[j]]=[out[j]!,out[i]!];}
 return out;
}

/** The next batch in queue order, its empty places filled by `padding` with operator zero spends. */
export function selectRollupBatch(pending:readonly RollupSpend[],now:number,padding:(count:number)=>RollupSpend[],maxCoins=BATCH_SLOTS,waitMs=BATCH_WAIT_MS,lastBatchAt=-Infinity):RollupSelection|undefined {
 const chosen=chooseRollupUnits(pending,now,maxCoins,waitMs,lastBatchAt);
 if(!chosen)return undefined;
 const spends=[...chosen.units.flat(),...padding(BATCH_SLOTS-chosen.slots)];
 return {spends,...(chosen.asset?{asset:chosen.asset}:{}),legs:rollupBatchLegs(spends)};
}
