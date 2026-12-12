import assert from 'node:assert/strict';
import {test} from 'node:test';
import {indexedDB} from 'fake-indexeddb';
import {ConditionWitness,Transaction,setArkPsbtField} from '@arkade-os/sdk';
import {InMemoryAssetSwapRepository,type CorridorSwapRecord,type LockupSpendIndexer} from '@arkade-os/swap';
import {UNIFIED_HTLC_V1} from '@arkade-os/swap/rfq-contract';
import {base64,bech32,hex} from '@scure/base';
import {sha256} from '@noble/hashes/sha2.js';
import {LightningSwapRepository,invoiceDescription,repairLightningReceipt} from '../src/shielded/lightning-receipt.ts';

globalThis.indexedDB=indexedDB;
const preimage=new Uint8Array(32).fill(7),hash=hex.encode(sha256(preimage)),script='5120'+'aa'.repeat(32);
const record=()=>({id:'quote',family:'rfq',kind:'lightning_send',state:'refunded',lockupPkScript:script,lock:{hash},profile:{custom:'preserved'},updatedAt:1,custom:{nested:['preserved']}}) as unknown as CorridorSwapRecord;
const outpoint={txid:'ab'.repeat(32),vout:1};
function claim(){
 const tx=new Transaction({allowUnknownInputs:true,allowUnknownOutputs:true});tx.addInput({txid:outpoint.txid,index:outpoint.vout});tx.addOutput({script:hex.decode(script),amount:2113n});setArkPsbtField(tx,0,ConditionWitness,[preimage]);return tx;
}
function evidence(onRead=async()=>{},current=false){
 const tx=claim();let reads=0;
 const indexer={getVtxos:async(input:{scripts:string[]})=>{assert.deepEqual(input.scripts,[script]);await onRead();reads++;return {vtxos:[{...outpoint,spentBy:tx.id,arkTxId:'cd'.repeat(32)}]};},getVirtualTxs:async(ids:string[])=>{assert.deepEqual(ids,current?[tx.id]:[tx.id,'cd'.repeat(32)]);return {txs:[base64.encode(tx.toPSBT())]};}} as unknown as LockupSpendIndexer;
 return {indexer,reads:()=>reads};
}
for(const current of [false,true])test(`${current?'Unified HTLC':'Legacy'} verified claim receipt repair survives IndexedDB reopen and preserves unrelated fields`,async()=>{
 const name=`receipt-${crypto.randomUUID()}`,repo=new LightningSwapRepository(name),original=current?{...record(),contractVersion:UNIFIED_HTLC_V1}:record(),proof=evidence(undefined,current);await repo.saveSwapRecord(original);
 assert.equal(await repairLightningReceipt(repo,proof.indexer,original.id),true);
 await repo[Symbol.asyncDispose]();const reopened=new LightningSwapRepository(name),saved=await reopened.getSwapRecord(original.id);
 assert.deepEqual(saved,{...original,state:'settled',settlementPreimageHex:hex.encode(preimage),lockupSpendTxids:['cd'.repeat(32)],updatedAt:saved!.updatedAt});
 assert.equal(await repairLightningReceipt(reopened,proof.indexer,original.id),false);assert.equal(proof.reads(),1);await reopened[Symbol.asyncDispose]();
});
test('a legacy claim witness can be on the Arkade transaction spending the checkpoint',async()=>{
 const repo=new LightningSwapRepository(`legacy-${crypto.randomUUID()}`),original=record();await repo.saveSwapRecord(original);
 const checkpoint='fe'.repeat(32),tx=new Transaction({allowUnknownInputs:true,allowUnknownOutputs:true});
 tx.addInput({txid:checkpoint,index:0});tx.addOutput({script:hex.decode(script),amount:2113n});setArkPsbtField(tx,0,ConditionWitness,[preimage]);
 const indexer={getVtxos:async()=>({vtxos:[{...outpoint,spentBy:checkpoint,arkTxId:tx.id}]}),getVirtualTxs:async(ids:string[])=>({txs:ids.includes(tx.id)?[base64.encode(tx.toPSBT())]:[]})} as unknown as LockupSpendIndexer;
 try{
  assert.equal(await repairLightningReceipt(repo,indexer,original.id),true);
  assert.deepEqual((await repo.getSwapRecord(original.id) as CorridorSwapRecord).lockupSpendTxids,[tx.id]);
 }finally{await repo[Symbol.asyncDispose]();}
});
for(const change of ['metadata','refund','deleted'] as const)test(`receipt CAS preserves a concurrent ${change} write from another connection`,async()=>{
 const name=`receipt-${crypto.randomUUID()}`,repo=new LightningSwapRepository(name),other=new LightningSwapRepository(name),original=record();await repo.saveSwapRecord(original);
 const concurrent=change==='refund'?{...original,refundTxid:'ef'.repeat(32)}:{...original,custom:'new metadata'};
 const proof=evidence(async()=>{if(change==='deleted')await other.removeSwapRecord(original.id);else await other.saveSwapRecord(concurrent);});
 assert.equal(await repairLightningReceipt(repo,proof.indexer,original.id),false);
 assert.deepEqual(await repo.getSwapRecord(original.id),change==='deleted'?undefined:concurrent);
 await repo[Symbol.asyncDispose]();await other[Symbol.asyncDispose]();
});
test('known refunds, unsettled evidence and unsupported repositories never rewrite a receipt',async()=>{
 const name=`receipt-${crypto.randomUUID()}`,repo=new LightningSwapRepository(name),original=record(),proof=evidence();
 await repo.saveSwapRecord({...original,refundTxid:'ef'.repeat(32)});assert.equal(await repairLightningReceipt(repo,proof.indexer,original.id),false);assert.equal(proof.reads(),0);
 await repo.saveSwapRecord(original);
 const unknown={getVtxos:async()=>({vtxos:[]}),getVirtualTxs:async()=>{throw new Error('unneeded');}} as unknown as LockupSpendIndexer;
 assert.equal(await repairLightningReceipt(repo,unknown,original.id),false);assert.deepEqual(await repo.getSwapRecord(original.id),original);
 const unsupported=new InMemoryAssetSwapRepository();await unsupported.saveSwapRecord(original);
 assert.equal(await repairLightningReceipt(unsupported,proof.indexer,original.id),false);assert.equal(proof.reads(),0);
 await repo[Symbol.asyncDispose]();
});

for(const [version,store] of [[6,'swapRecords'],[5,'otherRecords']] as const)test(`receipt storage reports incompatible version ${version} / ${store} without changing saved data`,async()=>{
 const name=`receipt-schema-${crypto.randomUUID()}`,original=record();
 const db=await new Promise<IDBDatabase>((resolve,reject)=>{
  const request=indexedDB.open(name,version);request.onupgradeneeded=()=>request.result.createObjectStore(store,{keyPath:'id'});
  request.onerror=()=>reject(request.error);request.onsuccess=()=>resolve(request.result);
 });
 await new Promise<void>((resolve,reject)=>{const tx=db.transaction(store,'readwrite');tx.objectStore(store).put(original);tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);});
 const repository=new LightningSwapRepository(name),compatibleError=(error:unknown)=>error instanceof Error&&error.name==='ReceiptStoreCompatibilityError'&&error.message.includes('expected version 5')&&error.message.includes(`found version ${version}`)&&(store==='swapRecords'||error.message.includes('missing swapRecords'));
 try{
  await assert.rejects(repository.getSwapRecord(original.id),compatibleError);
  await assert.rejects(repository.saveSwapRecordIfUnchanged(original,{...original,state:'settled'}),compatibleError);
  const saved=await new Promise((resolve,reject)=>{const request=db.transaction(store,'readonly').objectStore(store).get(original.id);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
  assert.deepEqual(saved,original);
 }finally{db.close();await repository[Symbol.asyncDispose]();}
});

const field=(type:number,bytes:Uint8Array)=>{const words=bech32.toWords(bytes);return [type,words.length>>5,words.length&31,...words];};
const SIGNATURE=[...field(13,new TextEncoder().encode('decoy')),...Array(93).fill(0)];
const invoiceWith=(...fields:number[][])=>bech32.encode('lntbs21u',[...Array(7).fill(0),...fields.flat(),...SIGNATURE],false);
const MUTINY='lntbs210n1p4dpvmxpp58d4nqkxz5htt4ctfhyvfqnx0947fyp4uvdyg3g9j6xhahn2dytrqdqqcqzzsxqyz5vqsp5nxkcjl99y7h0uyp34xwgw6cldflucq8r7ssk06vylsjld60lfzps9qxpqysgqrf3yfzavh34pu5t8ee9perqp35z6534k6q3m5v5xckdrm4l869yrxrm4pxslwvqtzql96m69hq7sxwptw5fry9u8h3twyrdenungqxcqafud53';
test('an invoice description comes from its d field and never from its signature',()=>{
 const hash=field(1,new Uint8Array(32).fill(1)),described=invoiceWith(hash,field(13,new TextEncoder().encode('Two coffees ☕')));
 assert.equal(SIGNATURE.length,104);
 assert.equal(invoiceDescription(described),'Two coffees ☕');
 assert.equal(invoiceDescription(described.toUpperCase()),'Two coffees ☕');
 assert.equal(invoiceDescription(invoiceWith(hash,field(23,new Uint8Array(32)))),undefined,'a Lightning address invoice carries only its description hash');
 assert.equal(invoiceDescription(MUTINY),undefined,'a real invoice with an empty description');
 for(const broken of ['','lightning',described.slice(0,-1)+(described.endsWith('q')?'p':'q')])assert.equal(invoiceDescription(broken),undefined,broken);
});
