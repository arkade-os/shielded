import test from 'node:test';
import assert from 'node:assert/strict';
import {buildOffchainTx,CSVMultisigTapscript,DefaultVtxo} from '@arkade-os/sdk';
import {base64,hex} from '@scure/base';
import info from './fixtures/ark-info.json' with {type:'json'};
import {offlineNativeFixture} from './fixtures/native.ts';
import {spentCoins} from '../src/rollup/external.ts';
import {decodeStockIndexerTransaction,stockTransactions} from '../src/stock/indexer.ts';

test('stock indexer reads the SDK base64 PSBT format and preserves transaction identity',()=>{
 const tx=offlineNativeFixture([{script:Uint8Array.of(0x51),amount:5000n}]);
 const decoded=decodeStockIndexerTransaction(base64.encode(tx.toPSBT()));
 assert.equal(decoded.id,tx.id);
 assert.deepEqual(decoded.unsignedTx,tx.unsignedTx);
 assert.equal(decoded.getOutput(0).amount,5000n);
 assert.throws(()=>decodeStockIndexerTransaction(hex.encode(tx.toBytes(true,true))),/malformed base64 PSBT/);
 assert.throws(()=>decodeStockIndexerTransaction('not-a-psbt'),/malformed base64 PSBT/);
});

test('checkpoint order follows the request and simultaneous wallets do not share lookups',async()=>{
 const coin=(amount:bigint)=>offlineNativeFixture([{script:Uint8Array.of(0x51),amount}]);
 const a=coin(1n),b=coin(2n),c=coin(3n);
 const rows=new Map([a,b,c].map(tx=>[tx.id,base64.encode(tx.toPSBT())]));
 const calls:string[][]=[];
 const indexer={getVirtualTxs:async(ids:string[])=>{
  calls.push(ids);
  return {txs:ids.flatMap(id=>rows.has(id)?[rows.get(id)!]:[]).reverse()};
 }};
 const first=stockTransactions(indexer),second=stockTransactions(indexer);
 const [ordered,again,other]=await Promise.all([first.requireAll([a.id,b.id]),first(b.id),second(c.id)]);
 assert.deepEqual(ordered.map(tx=>tx.id),[a.id,b.id]);
 assert.equal(again?.id,b.id);
 assert.equal(other?.id,c.id);
 assert.deepEqual(calls,[[a.id,b.id],[c.id]]);
 rows.delete(b.id);
 assert.equal(await first(b.id),undefined);
 await assert.rejects(first.requireAll([a.id,b.id]),/Missing transaction/);
 rows.set(b.id,rows.get(c.id)!);
 await assert.rejects(first(b.id),/Unrequested transaction/);
});

test('external replay restores sibling outputs through distinct checkpoints',async()=>{
 const tree=new DefaultVtxo.Script({pubKey:hex.decode(info.forfeitPubkey).slice(1),serverPubKey:hex.decode(info.signerPubkey).slice(1),csvTimelock:{type:'seconds',value:BigInt(info.unilateralExitDelay)}});
 const output={script:tree.pkScript,amount:1000n},parent=offlineNativeFixture([output,output]);
 const points=[1,0].map(vout=>({txid:parent.id,vout}));
 const {arkTx,checkpoints}=buildOffchainTx(points.map(point=>({...point,value:1000,tapTree:tree.encode(),tapLeafScript:tree.forfeit()})),[{...output,amount:2000n}],CSVMultisigTapscript.decode(hex.decode(info.checkpointTapscript)));
 const ids=points.map((_,vin)=>hex.encode(arkTx.getInput(vin).txid!));
 assert.notEqual(ids[0],ids[1]);
 const read=stockTransactions({getVirtualTxs:async()=>({txs:checkpoints.map(tx=>base64.encode(tx.toPSBT())).reverse()})});
 assert.deepEqual(spentCoins(arkTx,await read.requireAll(ids)),points);
});
