import {awaitTransaction} from '@arkade-os/sdk';
import {IndexedDbAssetSwapRepository,type AssetSwapRepository,type LockupSpendIndexer,type SwapRecord} from '@arkade-os/swap';
import {readLockupFate} from '@arkade-os/swap/protocol';
import {bech32,hex} from '@scure/base';

export interface ConditionalSwapRepository extends AssetSwapRepository {
 saveSwapRecordIfUnchanged(expected:SwapRecord,next:SwapRecord):Promise<boolean>;
}
export class ReceiptStoreCompatibilityError extends Error {
 override name='ReceiptStoreCompatibilityError';
 constructor(version:number,hasStore:boolean){super(`Lightning receipt storage expected version 5 with swapRecords; found version ${version}${hasStore?'':', missing swapRecords'}. The saved receipt remains unchanged.`);}
}
export class LightningSwapRepository extends IndexedDbAssetSwapRepository implements ConditionalSwapRepository {
 constructor(private readonly receiptDatabase:string){super(receiptDatabase);}
 private async openReceiptStore():Promise<IDBDatabase>{
  const db=await new Promise<IDBDatabase>((resolve,reject)=>{
   const request=indexedDB.open(this.receiptDatabase);
   request.onupgradeneeded=()=>request.transaction!.abort();
   request.onerror=()=>reject(new Error('The saved Lightning receipt database could not be opened.'));
   request.onsuccess=()=>resolve(request.result);
  });
  const hasStore=db.objectStoreNames.contains('swapRecords');
  if(db.version!==5||!hasStore){db.close();throw new ReceiptStoreCompatibilityError(db.version,hasStore);}
  return db;
 }
 override async getSwapRecord(id:string):Promise<SwapRecord|undefined>{
  try{return await super.getSwapRecord(id);}
  catch(error){
   if(['VersionError','NotFoundError'].includes((error as {name?:string})?.name??'')){const db=await this.openReceiptStore();db.close();}
   throw error;
  }
 }
 async saveSwapRecordIfUnchanged(expected:SwapRecord,next:SwapRecord):Promise<boolean>{
  if(expected.id!==next.id)return false;
  const expectedJson=JSON.stringify(expected),db=await this.openReceiptStore();
  try{
   const tx=db.transaction('swapRecords','readwrite'),done=awaitTransaction(tx),store=tx.objectStore('swapRecords');let saved=false;
   const request=store.get(expected.id);
   request.onsuccess=()=>{if(JSON.stringify(request.result)!==expectedJson)return;store.put(next);saved=true;};
   await done;return saved;
  }finally{db.close();}
 }
}

/** BOLT11's `d` field; a Lightning address's invoice carries only `h`, a hash of its description. */
export function invoiceDescription(bolt11:string):string|undefined{
 try{
  const words=bech32.decode(bolt11,false).words.slice(7,-104);
  for(let i=0;i+3<=words.length;){const end=i+3+words[i+1]!*32+words[i+2]!;if(words[i]===13)return new TextDecoder().decode(bech32.fromWords(words.slice(i+3,end)))||undefined;i=end;}
 }catch{}
 return undefined;
}

export async function repairLightningReceipt(repository:AssetSwapRepository,indexer:LockupSpendIndexer,id:string):Promise<boolean>{
 const conditional=repository as Partial<ConditionalSwapRepository>;
 if(typeof conditional.saveSwapRecordIfUnchanged!=='function')return false;
 const stored=await repository.getSwapRecord(id);
 if(!stored||stored.family!=='rfq'||stored.kind!=='lightning_send'||stored.state!=='refunded'||stored.refundTxid)return false;
 const expected=JSON.parse(JSON.stringify(stored)) as typeof stored;
 const read=expected.contractVersion===undefined?(await import('@arkade-os/swap-legacy/protocol')).readLockupFate:readLockupFate;
 const fate=await read(indexer,{swapPkScript:hex.decode(expected.lockupPkScript),paymentHash:expected.lock.hash});
 if(fate.fate!=='claimed')return false;
 return conditional.saveSwapRecordIfUnchanged(expected,{...expected,state:'settled',settlementPreimageHex:hex.encode(fate.preimage),
  lockupSpendTxids:[...new Set(fate.spends.flatMap(spend=>spend.txid?[spend.txid]:[]))],updatedAt:Math.max(expected.updatedAt,Math.floor(Date.now()/1000))});
}
