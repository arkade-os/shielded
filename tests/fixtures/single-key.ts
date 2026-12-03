import {arkade,SingleKey,Transaction} from '@arkade-os/sdk';
import {secp256k1} from '@noble/curves/secp256k1.js';
import {base64,hex} from '@scure/base';
import type {StockWireRequest} from '../../src/stock/transport.ts';

const order=secp256k1.Point.CURVE().n;
/** T(X,s) is X lifted to even Y plus the script hash times G, so one key signs its leaf: the even secret plus that hash. */
export function arkadeTweakedSecret(secret:Uint8Array,script:Uint8Array):Uint8Array {
 const d=BigInt('0x'+hex.encode(secret)),even=secp256k1.Point.fromBytes(secp256k1.getPublicKey(secret,true)).toAffine().y%2n===0n?d:order-d;
 return hex.decode(((even+BigInt('0x'+hex.encode(arkade.arkadeScriptHash(script))))%order).toString(16).padStart(64,'0'));
}

/**
 * arkd as the spike saw it on v0.9.27: it co-signs every leaf it holds a key for, its indexer serves those copies from acceptance on,
 * the outputs appear at finalisation, and what it accepted stays available to finish.
 */
export function fakeArkd(secrets:readonly Uint8Array[]){
 const keys=secrets.map(secret=>SingleKey.fromPrivateKey(secret));
 const virtual=new Map<string,Transaction>(),spent=new Map<string,{spentBy:string;arkTxId:string}>(),outputs=new Set<string>();
 const finalizeCalls:{txid:string;checkpoints:string[]}[]=[];
 const control={submitError:undefined as unknown,submitHolds:false,submitHangs:false,finalizeError:undefined as unknown,indexerError:undefined as unknown,serve:(tx:Transaction)=>tx};
 const cosign=async(encoded:string)=>{let tx=Transaction.fromPSBT(base64.decode(encoded));for(const key of keys)tx=await key.sign(tx);return tx;};
 /** Everything arkd holds the moment it accepts a transaction, outputs excepted. */
 const accept=async(request:StockWireRequest)=>{
  const ark=await cosign(request.arkTx),checkpoints=await Promise.all(request.checkpoints.map(cosign));
  virtual.set(ark.id,ark);
  for(const cp of checkpoints){virtual.set(cp.id,cp);const input=cp.getInput(0);spent.set(`${hex.encode(input.txid!)}:${input.index}`,{spentBy:cp.id,arkTxId:ark.id});}
  return {ark,checkpoints};
 };
 const finalize=(txid:string)=>{
  const ark=virtual.get(txid);if(!ark)return;
  for(let vout=0;vout<ark.outputsLength;vout++)if(ark.getOutput(vout).amount!>0n)outputs.add(`${txid}:${vout}`);
 };
 const arkd={
  submitTx:async(arkTx:string,checkpoints:string[])=>{
   const request={arkTx,checkpoints};
   if(control.submitHolds)await accept(request);
   if(control.submitHangs)return await new Promise<never>(()=>{});
   if(control.submitError!==undefined)throw control.submitError;
   const {ark,checkpoints:signed}=await accept(request);
   return {arkTxid:ark.id,finalArkTx:base64.encode(ark.toPSBT()),signedCheckpointTxs:signed.map(tx=>base64.encode(tx.toPSBT()))};
  },
  finalizeTx:async(arkTxid:string,finalCheckpointTxs:string[])=>{
   finalizeCalls.push({txid:arkTxid,checkpoints:finalCheckpointTxs});
   if(control.finalizeError!==undefined)throw control.finalizeError;
   finalize(arkTxid);
  },
 };
 const indexer={
  getVirtualTxs:async(ids:string[])=>{
   if(control.indexerError!==undefined)throw control.indexerError;
   return {txs:ids.flatMap(id=>{const tx=virtual.get(id);return tx?[base64.encode(control.serve(tx).toPSBT())]:[];})};
  },
  getVtxos:async({outpoints}:{outpoints:{txid:string;vout:number}[]})=>{
   if(control.indexerError!==undefined)throw control.indexerError;
   return {vtxos:(outpoints??[]).flatMap((point):Record<string,unknown>[]=>{
    const at=`${point.txid}:${point.vout}`,spend=spent.get(at);
    if(spend)return [{...point,isSpent:true,isSwept:false,isUnrolled:false,...spend}];
    if(!outputs.has(at))return [];
    const out=virtual.get(point.txid)!.getOutput(point.vout);
    return [{...point,value:Number(out.amount),script:hex.encode(out.script!),isSpent:false,isSwept:false,isUnrolled:false}];
   })};
  },
 };
 return {arkd,indexer,control,accept,finalize,finalizeCalls,
  /** A copy with one leaf signature dropped, as an indexed transaction arkd never accepted would read. */
  halfSigned:(tx:Transaction)=>{
   const copy=Transaction.fromPSBT(tx.toPSBT()),entries=copy.getInput(0).tapScriptSig;
   if(entries&&entries.length>1)(copy as unknown as {inputs:{tapScriptSig:unknown}[]}).inputs[0]!.tapScriptSig=entries.slice(1);
   return copy;
  }};
}
