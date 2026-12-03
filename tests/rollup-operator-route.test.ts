import assert from 'node:assert/strict';
import test from 'node:test';
import {arkade,ArkError,buildOffchainTx,CSVMultisigTapscript,MultisigTapscript,ProviderUnavailableError,SingleKey,Transaction,VtxoScript} from '@arkade-os/sdk';
import {base64,hex} from '@scure/base';
import {createRollupTransport} from '../src/rollup/transport.ts';
import type {StockNetworkInfo} from '../src/stock/network.ts';
import {decodeStockIndexerTransaction} from '../src/stock/indexer.ts';
import type {StockWireRequest} from '../src/stock/transport.ts';
import {arkadeTweakedSecret,fakeArkd} from './fixtures/single-key.ts';
import {offlineNativeFixture} from './fixtures/native.ts';

const operatorSecret=new Uint8Array(32).fill(9),customerSecret=new Uint8Array(32).fill(12);
const batchScript=new TextEncoder().encode('rollup-batch-leaf');
const leafSecret=arkadeTweakedSecret(operatorSecret,batchScript);
const operator=SingleKey.fromPrivateKey(operatorSecret),customer=SingleKey.fromPrivateKey(customerSecret);
const serverKey=await operator.xOnlyPublicKey(),customerKey=await customer.xOnlyPublicKey();
const leafKey=arkade.computeArkadeScriptPublicKey(serverKey,batchScript);
const poolLeaf=MultisigTapscript.encode({pubkeys:[serverKey,leafKey]}).script,pool=new VtxoScript([poolLeaf]);
const customerLeaf=MultisigTapscript.encode({pubkeys:[customerKey,serverKey]}).script,customerTree=new VtxoScript([customerLeaf]);
const checkpoint=CSVMultisigTapscript.encode({pubkeys:[serverKey],timelock:{type:'blocks',value:144n}});

const base={network:'mutinynet' as const,arkUrl:'https://ark.invalid',operatorMaxWeight:40_000,weightLimit:4_000,dust:330,exitDelay:{type:'seconds' as const,value:2048},nativeAdmission:'unverified' as const};
const single:StockNetworkInfo={...base,serverKey:hex.encode(serverKey),emulatorKey:hex.encode(serverKey)};
const twoKey:StockNetworkInfo={...base,emulatorUrl:'https://emulator.invalid',emulatorVersion:'test',serverKey:hex.encode(serverKey),emulatorKey:hex.encode(customerKey)};

/** A batch the pool builds: its head through the arkade leaf, and with `deposit` a customer coin already signed on both, as every real deposit is. */
async function batch(deposit=false):Promise<StockWireRequest>{
 const parent=offlineNativeFixture([{script:pool.pkScript,amount:1000n},{script:customerTree.pkScript,amount:500n}]);
 const inputs=[{txid:parent.id,vout:0,value:1000,tapTree:pool.encode(),tapLeafScript:pool.findLeaf(hex.encode(poolLeaf))},
  ...(deposit?[{txid:parent.id,vout:1,value:500,tapTree:customerTree.encode(),tapLeafScript:customerTree.findLeaf(hex.encode(customerLeaf))}]:[])];
 const built=buildOffchainTx(inputs,[{script:pool.pkScript,amount:BigInt(deposit?1500:1000)}],checkpoint);
 if(!deposit)return {arkTx:base64.encode(built.arkTx.toPSBT()),checkpoints:built.checkpoints.map(tx=>base64.encode(tx.toPSBT()))};
 const arkTx=await customer.sign(built.arkTx,[1]),customerCheckpoint=await customer.sign(built.checkpoints[1]!,[0]);
 return {arkTx:base64.encode(arkTx.toPSBT()),checkpoints:[base64.encode(built.checkpoints[0]!.toPSBT()),base64.encode(customerCheckpoint.toPSBT())]};
}
const net=()=>fakeArkd([operatorSecret,leafSecret]);
const route=(arkd:ReturnType<typeof net>)=>createRollupTransport(single,{ark:arkd.arkd,indexer:arkd.indexer as never});
const txidOf=(request:StockWireRequest)=>Transaction.fromPSBT(base64.decode(request.arkTx)).id;
const refusedFlag=async(work:Promise<unknown>)=>await work.then(()=>assert.fail('the submission resolved, so it answered no refusal at all'),(error:{refused?:boolean})=>error.refused);

test('the operator route submits a two-step batch and finalizes exactly the checkpoints arkd returned',async()=>{
 const arkd=net(),request=await batch();
 let returned:string[]=[];
 const submitTx=arkd.arkd.submitTx;
 // The answer's own txid is never read, so a misrouted or stale one cannot pick what gets finalized.
 arkd.arkd.submitTx=async(ark,cps)=>{const response=await submitTx(ark,cps);returned=response.signedCheckpointTxs;return {...response,arkTxid:'00'.repeat(32)};};
 const receipt=await route(arkd).submit(request,1);
 assert.equal(receipt.txid,txidOf(request));
 assert.deepEqual(arkd.finalizeCalls,[{txid:txidOf(request),checkpoints:returned}],'our own txid and arkd\'s checkpoints, unchanged');
});

test('the operator route keeps a deposit customer\'s own signatures on the batch it answers with',async()=>{
 const arkd=net(),request=await batch(true);
 const receipt=await route(arkd).submit(request,1);
 const signed=Transaction.fromPSBT(base64.decode(receipt.signedArkTx)),sent=Transaction.fromPSBT(base64.decode(request.arkTx));
 const customerSignature=sent.getInput(1).tapScriptSig!.find(([key])=>hex.encode(key.pubKey)===hex.encode(customerKey))![1];
 assert.ok(signed.getInput(1).finalScriptWitness!.some(item=>hex.encode(item)===hex.encode(customerSignature)),'the customer signature survives');
 assert.equal(arkd.finalizeCalls.length,1);
});

test('only arkd\'s own refusal of a transaction it provably does not hold is marked refused',async()=>{
 const arkd=net(),request=await batch();
 arkd.control.submitError=new ArkError(1,'INVALID_ARK_PSBT (1): bad witness','INVALID_ARK_PSBT');
 assert.equal(await refusedFlag(route(arkd).submit(request,1)),true);
 assert.deepEqual(arkd.finalizeCalls,[],'a refusal finalizes nothing');
});

test('an internal error, a dead link and a raw fetch failure are never marked refused',async()=>{
 for(const error of [new ArkError(13,'INTERNAL_ERROR (13): boom','INTERNAL_ERROR'),new ProviderUnavailableError('arkade request failed'),new TypeError('fetch failed')]){
  const arkd=net(),request=await batch();
  arkd.control.submitError=error;
  assert.equal(await refusedFlag(route(arkd).submit(request,1)),undefined,String((error as Error).name));
  assert.deepEqual(arkd.finalizeCalls,[]);
 }
});

test('arkd\'s duplicate answer resolves from the copies it holds, and is never a refusal',async()=>{
 const arkd=net(),request=await batch();
 arkd.control.submitHolds=true;
 arkd.control.submitError=new ArkError(1,`INVALID_ARK_PSBT (1): duplicated offchain tx ${txidOf(request)}`,'INVALID_ARK_PSBT');
 const receipt=await route(arkd).submit(request,1);
 assert.equal(receipt.txid,txidOf(request));
 assert.equal(arkd.finalizeCalls.length,1);
 assert.deepEqual(arkd.finalizeCalls[0]!.txid,txidOf(request));
});

test('an answer that names this transaction is never a refusal, whatever the indexer shows of it',async()=>{
 const request=await batch(),duplicate=()=>new ArkError(1,`INVALID_ARK_PSBT (1): duplicated offchain tx ${txidOf(request)}`,'INVALID_ARK_PSBT');
 const held=net();await held.accept(request);
 held.control.serve=tx=>held.halfSigned(tx);held.control.submitError=duplicate();
 assert.equal(await refusedFlag(route(held).submit(request,1)),undefined,'copies without the operator\'s signatures');
 assert.deepEqual(held.finalizeCalls,[]);

 const unlisted=net();unlisted.control.submitError=duplicate();
 assert.equal(await refusedFlag(route(unlisted).submit(request,1)),undefined,'nothing listed at all');
 assert.deepEqual(unlisted.finalizeCalls,[]);

 const other=net();other.control.submitError=new ArkError(6,`VTXO_ALREADY_SPENT (6): ${txidOf(request).slice(0,8)}…:0 already spent`,'VTXO_ALREADY_SPENT');
 assert.equal(await refusedFlag(route(other).submit(request,1)),true,'a refusal that does not name this transaction, with nothing listed, stays marked');
});

test('an indexer that cannot be asked marks nothing, whether or not the answer names this transaction',async()=>{
 const arkd=net(),request=await batch();
 arkd.control.submitHolds=true;
 arkd.control.submitError=new ArkError(1,`INVALID_ARK_PSBT (1): duplicated offchain tx ${txidOf(request)}`,'INVALID_ARK_PSBT');
 arkd.control.indexerError=new Error('indexer unreachable');
 assert.equal(await refusedFlag(route(arkd).submit(request,1)),undefined,'a duplicate answer, held');
 assert.deepEqual(arkd.finalizeCalls,[]);

 const blind=net();
 blind.control.submitError=new ArkError(1,'INVALID_ARK_PSBT (1): bad witness','INVALID_ARK_PSBT');
 blind.control.indexerError=new Error('indexer unreachable');
 assert.equal(await refusedFlag(route(blind).submit(request,1)),undefined,'a refusal that names nothing, with nothing held and no answer from the indexer');
 assert.deepEqual(blind.finalizeCalls,[]);
});

test('a failed finalize is never refused, and the next look finishes the transaction arkd holds',async()=>{
 const arkd=net(),request=await batch(),transport=route(arkd);
 arkd.control.finalizeError=new Error('finalize failed');
 assert.equal(await refusedFlag(transport.submit(request,1)),undefined);
 assert.equal(arkd.finalizeCalls.length,1);
 arkd.control.finalizeError=undefined;
 const receipt=await transport.lookup(request);
 assert.equal(receipt?.txid,txidOf(request));
 assert.equal(arkd.finalizeCalls.length,2);
});

test('the route\'s lookup is landed, else finish, and finalizes nothing it cannot complete',async()=>{
 const landed=net(),request=await batch();
 const accepted=await landed.accept(request);landed.finalize(accepted.ark.id);
 assert.equal((await route(landed).lookup(request))?.txid,txidOf(request),'landed');
 assert.deepEqual(landed.finalizeCalls,[],'a landed batch needs no finalize');

 const held=net();await held.accept(request);
 assert.equal((await route(held).lookup(request))?.txid,txidOf(request),'held, not landed');
 assert.equal(held.finalizeCalls.length,1);

 const empty=net();
 assert.equal(await route(empty).lookup(request),undefined,'nothing indexed');
 assert.deepEqual(empty.finalizeCalls,[]);

 const unsigned=net();await unsigned.accept(request);
 unsigned.control.serve=tx=>Transaction.fromPSBT(base64.decode(tx.id===txidOf(request)?request.arkTx:request.checkpoints.find(c=>Transaction.fromPSBT(base64.decode(c)).id===tx.id)!));
 assert.equal(await route(unsigned).lookup(request),undefined,'unsigned copies');
 assert.deepEqual(unsigned.finalizeCalls,[]);

 const partial=net();await partial.accept(request);
 partial.control.serve=tx=>partial.halfSigned(tx);
 assert.equal(await route(partial).lookup(request),undefined,'one of the two signatures');
 assert.deepEqual(partial.finalizeCalls,[]);
});

test('the route\'s finish takes the indexer\'s own copies, exactly as a followed foreign batch hands them over',async()=>{
 const arkd=net(),request=await batch();
 const {ark,checkpoints}=await arkd.accept(request);
 const [indexed,...indexedCheckpoints]=(await arkd.indexer.getVirtualTxs([ark.id,...checkpoints.map(c=>c.id)])).txs.map(decodeStockIndexerTransaction);
 const built={arkTx:base64.encode(indexed!.toPSBT()),checkpoints:indexedCheckpoints.map(c=>base64.encode(c.toPSBT()))};
 const held=await route(arkd).finish!(built);
 assert.ok(held,'the copies arkd holds come back signed');
 assert.deepEqual(held.signedCheckpointTxs.map(c=>Transaction.fromPSBT(base64.decode(c)).id),checkpoints.map(c=>c.id));
 assert.deepEqual(arkd.finalizeCalls,[{txid:ark.id,checkpoints:held.signedCheckpointTxs}],'finalized once, with that txid and the complete checkpoints');

 const partial=net();await partial.accept(request);
 partial.control.serve=tx=>tx.id===ark.id?tx:partial.halfSigned(tx);
 assert.equal(await route(partial).finish!(built),undefined,'a checkpoint short of a signature is not held');
 assert.deepEqual(partial.finalizeCalls,[]);
});

test('a submission that never settles resolves through the poll beside it',async()=>{
 const arkd=net(),request=await batch();
 arkd.control.submitHolds=true;arkd.control.submitHangs=true;
 const receipt=await route(arkd).submit(request,1);
 assert.equal(receipt.txid,txidOf(request));
 assert.equal(arkd.finalizeCalls.length,1);
});

test('two different keys keep the emulator route: the Arkade provider is never built or called, and lookup finalizes nothing',async()=>{
 const arkd=net(),request=await batch();
 let submissions=0;
 const emulator={submitTx:async(ark:string,cps:string[])=>{submissions++;const response=await arkd.arkd.submitTx(ark,cps);return {signedArkTx:response.finalArkTx,signedCheckpointTxs:response.signedCheckpointTxs};}};
 const ark={submitTx:async()=>{throw new Error('the two-key route must not submit to arkd.');},finalizeTx:async()=>{throw new Error('the two-key route must not finalize.');}};
 const transport=createRollupTransport(twoKey,{emulator,indexer:arkd.indexer as never,ark:ark as never});
 const receipt=await transport.submit(request,1);
 assert.equal(submissions,1);
 assert.equal(receipt.txid,txidOf(request));
 assert.deepEqual(arkd.finalizeCalls,[],'the emulator route finalizes nothing');
 assert.equal(await transport.lookup(request),undefined,'held but unfinalized reads as nothing landed');
 assert.deepEqual(arkd.finalizeCalls,[]);
 assert.equal(transport.finish,undefined,'the two-key route offers no finish at all');
});

test('a network with no signer keys at all is not a single-key pool',async()=>{
 const arkd=net();
 const transport=createRollupTransport(base as StockNetworkInfo,{emulator:{submitTx:async()=>({signedArkTx:'',signedCheckpointTxs:[]})},indexer:arkd.indexer as never,ark:arkd.arkd});
 assert.equal(transport.finish,undefined,'no finish, so nothing of this pool is ever finalized here');
 assert.deepEqual(arkd.finalizeCalls,[]);
});
