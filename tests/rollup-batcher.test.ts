import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BATCH_SLOTS} from '../packages/protocol/src/rollup/constants.ts';
import {BATCH_WAIT_MS,chooseRollupUnits,JOIN_BATCH_WAIT_MS,RESERVE_DEPOSIT_INPUTS,selectRollupBatch,shuffleRollupUnits,type RollupSpend} from '../src/rollup/batcher.ts';

let next=0;
/** `coin` is its own outpoint unless a txid is named, which two slots share to name one coin. */
function spend(extra:{at?:number;group?:[bigint,number];asset?:string;deposit?:bigint;coin?:boolean|string}={}):RollupSpend {
 const id=String(++next),[groupId,groupSize]=extra.group??[0n,0];
 return {id,receivedAt:extra.at??0,slot:{root:1n,nullifiers:[BigInt(next)],commitments:[1n,2n],ctDigest:3n,groupId,groupSize},
  publics:[BigInt(next),0n,0n,extra.deposit??0n,0n,extra.asset?7n:0n,0n],proof:{pi_a:[],pi_b:[],pi_c:[]},
  ...(extra.asset?{asset:extra.asset}:{}),...(extra.coin?{coin:{txid:typeof extra.coin==='string'?extra.coin:id,vout:0,value:0,sourceTx:new Uint8Array(),tapTree:new Uint8Array(),leaf:[] as never}}:{})};
}
const pad=(count:number)=>Array.from({length:count},()=>spend({at:Infinity}));
const ids=(s:RollupSpend[])=>s.map(x=>x.id);

test('a batch closes at 10 spends, or 10 s after the last batch, padded with zero spends',()=>{
 const few=[spend({at:5_000}),spend({at:9_000})];
 assert.equal(selectRollupBatch(few,9_999,pad,BATCH_SLOTS,BATCH_WAIT_MS,0),undefined);
 const closed=selectRollupBatch(few,10_000,pad,BATCH_SLOTS,BATCH_WAIT_MS,0)!;
 assert.equal(closed.spends.length,BATCH_SLOTS);
 assert.deepEqual(ids(closed.spends.slice(0,2)),ids(few));
 const full=Array.from({length:BATCH_SLOTS+1},()=>spend());
 assert.deepEqual(ids(selectRollupBatch(full,1,pad,BATCH_SLOTS,BATCH_WAIT_MS,0)!.spends),ids(full.slice(0,BATCH_SLOTS)));
});

test('an idle pool batches its first request at once, and the next one 10 s after that batch',()=>{
 const first=spend({at:3_600_000}),second=spend({at:3_600_001});
 assert.equal(selectRollupBatch([first],3_600_000,pad)!.spends[0]!.id,first.id);
 assert.equal(selectRollupBatch([second],3_600_001,pad,BATCH_SLOTS,BATCH_WAIT_MS,3_600_000),undefined);
 assert.equal(selectRollupBatch([second],3_600_000+BATCH_WAIT_MS,pad,BATCH_SLOTS,BATCH_WAIT_MS,3_600_000)!.spends[0]!.id,second.id);
});

test('a join batch waits its own, longer window after the last join',()=>{
 assert.equal(selectRollupBatch([spend()],JOIN_BATCH_WAIT_MS-1,pad,BATCH_SLOTS,JOIN_BATCH_WAIT_MS,0),undefined);
 assert.equal(selectRollupBatch([spend()],JOIN_BATCH_WAIT_MS,pad,BATCH_SLOTS,JOIN_BATCH_WAIT_MS,0)!.spends.length,BATCH_SLOTS);
});

test('a group goes in whole and consecutive, or waits',()=>{
 const lone=spend(),first=spend({group:[5n,2]}),other=spend(),second=spend({group:[5n,2]});
 assert.deepEqual(ids(selectRollupBatch([lone,first,other],10_000,pad)!.spends.slice(0,2)),ids([lone,other]));
 assert.deepEqual(ids(selectRollupBatch([lone,first,other,second],10_000,pad)!.spends.slice(0,4)),ids([lone,first,second,other]));
});

test('one non-BTC asset per batch, and at most 7 deposit coins beside its reserve',()=>{
 const x=spend({asset:'x',deposit:1n,coin:true}),y=spend({asset:'y',deposit:1n,coin:true}),btc=spend();
 const batch=selectRollupBatch([x,y,btc],10_000,pad)!;
 assert.equal(batch.asset,'x');
 assert.deepEqual(ids(batch.spends.slice(0,2)),ids([x,btc]));
 const nine=Array.from({length:RESERVE_DEPOSIT_INPUTS+2},()=>spend({asset:'x',deposit:1n,coin:true}));
 assert.equal(selectRollupBatch(nine,10_000,pad)!.spends.filter(s=>s.coin).length,RESERVE_DEPOSIT_INPUTS);
 assert.equal(selectRollupBatch(Array.from({length:BATCH_SLOTS},()=>spend({deposit:1n,coin:true})),0,pad)!.spends.filter(s=>s.coin).length,BATCH_SLOTS);
});

test('one slot per coin: a second unit naming a chosen coin waits, and a unit naming it twice never goes',()=>{
 const own=spend({deposit:1n,coin:'c'}),twin=spend({deposit:1n,coin:'c'}),lone=spend();
 assert.deepEqual(ids(selectRollupBatch([own,twin,lone],10_000,pad)!.spends.slice(0,2)),ids([own,lone]));
 const [a,b]=[spend({group:[5n,2],deposit:1n,coin:'d'}),spend({group:[5n,2],deposit:1n,coin:'d'})];
 assert.deepEqual(ids(selectRollupBatch([a,b,lone],10_000,pad)!.spends.slice(0,1)),ids([lone]));
});

test('a coin a skipped unit named is still free for a later unit',()=>{
 const waiting=spend({group:[5n,2],deposit:1n,coin:'c'}),own=spend({deposit:1n,coin:'c'});
 assert.deepEqual(ids(selectRollupBatch([waiting,own],10_000,pad)!.spends.slice(0,1)),ids([own]));
 const other=spend({asset:'y',deposit:1n,coin:'d'}),mine=spend({deposit:1n,coin:'d'});
 assert.deepEqual(ids(selectRollupBatch([spend({asset:'x',deposit:1n,coin:true}),other,mine],10_000,pad)!.spends.filter(s=>s.coin)).slice(1),[mine.id]);
});

test('a drawn order moves whole units, so a group stays together and in order',()=>{
 const asset=spend({group:[5n,2],asset:'x',deposit:1n,coin:'g'}),carrier=spend({group:[5n,2],deposit:1n,coin:'h'}),trio=[spend({group:[9n,3]}),spend({group:[9n,3]}),spend({group:[9n,3]})];
 const chosen=chooseRollupUnits([asset,...trio,carrier,...Array.from({length:4},()=>spend())],10_000)!;
 assert.deepEqual(chosen.slots,9);
 const groups=[[asset.id,carrier.id],trio.map(s=>s.id)],seen=new Set<string>();
 for(let round=0;round<200;round++){
  const order=shuffleRollupUnits(chosen.units).flat(),ids=order.map(s=>s.id);
  assert.deepEqual(ids.slice().sort(),chosen.units.flat().map(s=>s.id).sort(),`round ${round}: every unit is still there, once`);
  for(const group of groups)assert.deepEqual(ids.slice(ids.indexOf(group[0]!),ids.indexOf(group[0]!)+group.length),group,`round ${round}`);
  seen.add(ids.join());
 }
 assert.ok(seen.size>1,'the order is not fixed');
});

test('a deposit cap, set after an over-weight batch, holds back further deposit coins',()=>{
 const deposits=Array.from({length:3},()=>spend({deposit:1n,coin:true})),transfer=spend();
 const capped=selectRollupBatch([...deposits,transfer],10_000,pad,1)!;
 assert.deepEqual(ids(capped.spends.slice(0,2)),ids([deposits[0]!,transfer]));
});
