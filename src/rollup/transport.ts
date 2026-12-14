import {base64} from '@scure/base';
import {isArkError,RestArkProvider,RestEmulatorProvider,RestIndexerProvider,Transaction} from '@arkade-os/sdk';
import {assertStockWeightBudget,stockSingleKeyPool,type StockNetworkInfo} from '../stock/network.ts';
import {createStockMutinynetTransport,stockHeldTransaction,stockSignedWeights,verifyStockCustomerSignatures,verifyStockResponse,type StockNativeReceipt,type StockSignedResponse,type StockWireRequest} from '../stock/transport.ts';
import type {RollupDepositFacts,RollupTransport} from './epoch-operator.ts';

const holdings=(assets:readonly {assetId:string;amount:bigint}[])=>assets.map(a=>`${a.assetId}:${a.amount}`).sort().join(',');

/** The emulator answers only after arkd finalizes, retrying that for up to two minutes, yet arkd indexes the batch within seconds; a losing call simply runs out. */
export function landedOrAnswered<T>(answer:Promise<T>,landed:()=>Promise<T|undefined>,everyMs=2000):Promise<T>{
 return new Promise<T>((resolve,reject)=>{
  let done=false;
  answer.then(value=>{done=true;resolve(value);},error=>{done=true;reject(error);});
  void (async()=>{
   while(!done){
    await new Promise(r=>setTimeout(r,everyMs));
    if(done)return;
    const found=await landed().catch(()=>undefined);
    if(found!==undefined&&!done){done=true;resolve(found);}
   }
  })();
 });
}

/** Only the emulator's own error body is a refusal; a dead link or a proxy's error page says nothing about the batch. */
export const emulatorRefused=(error:unknown)=>error instanceof Error&&/^Failed to submit tx to emulator: \{"code":\d+/.test(error.message);

/**
 * The operator co-signs its own leaf, so nobody else will finalize: a transaction arkd holds is therefore finished wherever
 * the pool looks for it. `refused` is marked only for arkd's own error that neither names this transaction nor leaves a
 * complete copy of it at the indexer; an indexer that cannot be asked marks nothing.
 */
function rollupOperatorRoute(rollup:StockNetworkInfo,ark:Pick<RestArkProvider,'submitTx'|'finalizeTx'>,indexer:Pick<RestIndexerProvider,'getVirtualTxs'>,landed:(request:StockWireRequest)=>Promise<StockNativeReceipt|undefined>){
 const txidOf=(request:StockWireRequest)=>Transaction.fromPSBT(base64.decode(request.arkTx)).id;
 const finish=async(request:StockWireRequest):Promise<StockSignedResponse|undefined>=>{
  const held=await stockHeldTransaction(request,indexer);if(!held)return;
  await ark.finalizeTx(txidOf(request),held.signedCheckpointTxs);
  return held;
 };
 return {finish,
  lookup:async(request:StockWireRequest)=>{
   const found=await landed(request);if(found)return found;
   const held=await finish(request);
   return held?verifyStockResponse(request,held,rollup):undefined;
  },
  cosigner:{submitTx:async(arkTx:string,checkpoints:string[])=>{
   const request={arkTx,checkpoints};
   let response:Awaited<ReturnType<typeof ark.submitTx>>;
   try{response=await ark.submitTx(arkTx,checkpoints);}
   catch(error){
    const held=await finish(request).then(answer=>answer??false).catch(()=>undefined);
    if(held)return held;
    throw held===false&&isArkError(error)&&error.name!=='INTERNAL_ERROR'&&!error.message.includes(txidOf(request))?Object.assign(error,{refused:true}):error;
   }
   await ark.finalizeTx(txidOf(request),response.signedCheckpointTxs);
   return {signedArkTx:response.finalArkTx,signedCheckpointTxs:response.signedCheckpointTxs};
  }}};
}

/** Batches go through the Arkade emulator, or through the operator itself when it holds the pool's only co-signing key; the rollup pays up to the operator's own weight limit, not the stock profile's. */
export function createRollupTransport(network:StockNetworkInfo,providers:{emulator?:Pick<RestEmulatorProvider,'submitTx'>;indexer?:Pick<RestIndexerProvider,'getVirtualTxs'|'getVtxos'>;ark?:Pick<RestArkProvider,'submitTx'|'finalizeTx'>}={}):RollupTransport&{fresh(coin:RollupDepositFacts,floorMs:number):Promise<boolean>} {
 const rollup={...network,weightLimit:network.operatorMaxWeight};
 const stock=createStockMutinynetTransport(rollup,providers);
 const indexer=providers.indexer??new RestIndexerProvider(network.indexerUrl??network.arkUrl);
 const operator=stockSingleKeyPool(network)?rollupOperatorRoute(rollup,providers.ark??new RestArkProvider(network.arkUrl),indexer,stock.lookup):undefined;
 const emulator=operator?.cosigner??providers.emulator??new RestEmulatorProvider(network.emulatorUrl!);
 const coinOf=async(coin:{txid:string;vout:number})=>(await indexer.getVtxos({outpoints:[coin]})).vtxos.find(v=>v.txid===coin.txid&&v.vout===coin.vout);
 const live=(v:Awaited<ReturnType<typeof coinOf>>)=>!!v&&!v.isSpent&&!v.isSwept&&!v.isUnrolled;
 const lookup=operator?.lookup??stock.lookup;
 return {
  lookup,
  ...(operator?{finish:operator.finish}:{}),
  verify:(request,receipt)=>{if(JSON.stringify(verifyStockResponse(request,receipt,rollup))!==JSON.stringify(receipt))throw new Error('Rollup acceptance receipt is inconsistent.');},
  submit:async(request,firstDeposit)=>{
   assertStockWeightBudget(rollup,stockSignedWeights(request,true));
   verifyStockCustomerSignatures(request,network.serverKey,firstDeposit);
   const answer=emulator.submitTx(request.arkTx,request.checkpoints).then(response=>verifyStockResponse(request,response,rollup),(error:unknown)=>{throw !operator&&emulatorRefused(error)?Object.assign(error as Error,{refused:true}):error;});
   return landedOrAnswered(answer,()=>lookup(request));
  },
  unspent:async coin=>live(await coinOf(coin)),
  spentBy:async coin=>{const v=await coinOf(coin);return v?.isSpent?v.arkTxId||v.settledBy||'an unknown transaction':undefined;},
  // A client that misstates its coin's value or assets would unbalance the batch arkd checks, so compare both.
  fresh:async(coin,floorMs)=>{
   const v=await coinOf(coin);
   if(!live(v)||!(v!.expiresAt instanceof Date)||v!.expiresAt.getTime()<=Date.now()+floorMs)return false;
   return v!.value===coin.value&&v!.script===coin.script&&holdings(v!.assets??[])===holdings(coin.assets);
  },
 };
}
