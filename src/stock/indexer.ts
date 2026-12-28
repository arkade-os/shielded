import {Transaction} from '@arkade-os/sdk';
import {createTxidBatchReader} from '@arkade-os/spellbook/txid-reader';
import {base64} from '@scure/base';

export function decodeStockIndexerTransaction(encoded:string):Transaction {
 try{return Transaction.fromPSBT(base64.decode(encoded));}
 catch{throw new Error('Public Arkade indexer returned a malformed base64 PSBT.');}
}

/** Scope each reader to one operation so different customers never share an indexer request. */
export function stockTransactions(indexer:{getVirtualTxs(ids:string[]):Promise<{txs:string[]}>}){
 return createTxidBatchReader(async ids=>(await indexer.getVirtualTxs(ids)).txs.map(decodeStockIndexerTransaction),tx=>tx.id,100);
}
