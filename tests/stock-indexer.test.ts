import test from 'node:test';
import assert from 'node:assert/strict';
import {base64,hex} from '@scure/base';
import {offlineNativeFixture} from './fixtures/native.ts';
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
