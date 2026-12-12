import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRequire} from 'node:module';
import {ConditionWitness,SingleKey,Transaction,UnifiedHTLC,scriptFromTapLeafScript,setArkPsbtField} from '@arkade-os/sdk';
import {readLockupFate} from '@arkade-os/swap/protocol';
import {lightningSendContract,readLockupFate as legacyRead} from '@arkade-os/swap-legacy/protocol';
import {ripemd160} from '@noble/hashes/legacy.js';
import {sha256} from '@noble/hashes/sha2.js';
import {base64,hex} from '@scure/base';
import {TaprootControlBlock} from '@scure/btc-signer';

const key=async(n:number)=>SingleKey.fromPrivateKey(new Uint8Array(32).fill(n)).xOnlyPublicKey();
const preimage=new Uint8Array(32).fill(9),paymentHash=hex.encode(sha256(preimage));
const payout=new Uint8Array([0x51,0x20,...await key(2)]);
const seconds=(value:bigint)=>({type:'seconds' as const,value});
const unified=UnifiedHTLC.script({
 rail:'arkade',sender:await key(13),receiver:await key(1),operatorKey:await key(3),preimageHash:ripemd160(hex.decode(paymentHash)),
 refundLocktime:2_000_000_000n,claimDelay:seconds(4096n),jointRefundDelay:seconds(4096n),soloRefundDelay:seconds(8192n),
 senderScript:payout.slice(2),receiverScript:payout.slice(2),minClaimSat:1000n,claimFeeCapSat:0n,
});
const legacy=lightningSendContract({solverPubkey:await key(1),operatorPubkey:await key(3),paymentHash,refundLocktime:2_000_000_000,claimDelay:4096,emulatorPubkey:await key(9),refundPkScript:payout,senderPubkey:await key(13),receiverPkScript:payout});
const a={txid:'b2'.repeat(32),vout:0},b={txid:'b3'.repeat(32),vout:1};
const indexer=(vtxos:unknown[],txs:Transaction[])=>({getVtxos:async()=>({vtxos}),getVirtualTxs:async()=>({txs:txs.map(tx=>base64.encode(tx.toPSBT()))})}) as unknown as Parameters<typeof readLockupFate>[0];
const require=createRequire(import.meta.url);
const readers=[
 ['ESM',unified,readLockupFate],['CJS',unified,require('@arkade-os/swap/protocol').readLockupFate as typeof readLockupFate],
 ['Legacy ESM',legacy,legacyRead],['Legacy CJS',legacy,require('@arkade-os/swap-legacy/protocol').readLockupFate as typeof legacyRead],
] as const;

for(const [format,lockup,read] of readers){
 const claim='claim' in lockup?lockup.claim():lockup.functionByName('claim')!.tapLeafScript;
 const refund='refundWithoutReceiver' in lockup?lockup.refundWithoutReceiver():lockup.functionByName('refundWithoutReceiver')!.tapLeafScript;
 function spend(out=a,leaf=claim){
  const tx=new Transaction({allowUnknownInputs:true,allowUnknownOutputs:true});
  tx.addInput({txid:out.txid,index:out.vout,tapLeafScript:[leaf]});tx.addOutput({script:payout,amount:1000n});return tx;
 }
 test(`${format} claim waits for a matching witness at the same checkpoint txid`,async()=>{
  const tx=spend(),id=tx.id,source=indexer([{...a,spentBy:id,arkTxId:'c3'.repeat(32)}],[tx]);
  assert.deepEqual(await read(source,{swapPkScript:lockup.pkScript,paymentHash}),{fate:'unknown'});
  const wrong=spend();setArkPsbtField(wrong,0,ConditionWitness,[new Uint8Array(32).fill(8)]);
  assert.equal((await read(indexer([{...a,spentBy:id}],[wrong]),{swapPkScript:lockup.pkScript,paymentHash})).fate,'unknown');
  setArkPsbtField(tx,0,ConditionWitness,[preimage]);assert.equal(tx.id,id);
  const fate=await read(source,{swapPkScript:lockup.pkScript,paymentHash});assert.equal(fate.fate,'claimed');
  if(fate.fate==='claimed'){assert.deepEqual(fate.preimage,preimage);assert.deepEqual(fate.spends,[{checkpointTxid:id,txid:'c3'.repeat(32)}]);}
 });
 test(`${format} refund requires a recognized leaf on every exact outpoint`,async()=>{
  const first=spend(a,refund),second=spend(b),vtxos=[{...a,spentBy:first.id},{...b,spentBy:second.id}];
  assert.equal((await read(indexer(vtxos,[first,second]),{swapPkScript:lockup.pkScript,paymentHash})).fate,'unknown');
  second.updateInput(0,{finalScriptWitness:[new Uint8Array(64),scriptFromTapLeafScript(refund),TaprootControlBlock.encode(refund[0])]});
  assert.equal((await read(indexer(vtxos,[first,second]),{swapPkScript:lockup.pkScript,paymentHash})).fate,'returned');
  assert.equal((await read(indexer([...vtxos,{...b,vout:2,spentBy:second.id}],[first,second]),{swapPkScript:lockup.pkScript,paymentHash})).fate,'unknown');
 });
 test(`${format} claim evidence is bound to the named checkpoint and its input`,async()=>{
  const tx=spend();setArkPsbtField(tx,0,ConditionWitness,[preimage]);
  for(const vtxos of [[{...a,spentBy:'ff'.repeat(32)}],[{...b,spentBy:tx.id}],[{...a,spentBy:'ff'.repeat(32)},{...b,spentBy:tx.id}]]){
   assert.equal((await read(indexer(vtxos,[tx]),{swapPkScript:lockup.pkScript,paymentHash})).fate,'unknown');
  }
 });
}
