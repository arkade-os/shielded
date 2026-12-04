import {invoiceTarget} from '@arkade-os/sdk';
import {decodeBolt11} from '@arkade-os/swap/advanced';
import type {MergeSkipReason} from '../../src/shielded/wallet.ts';
import {COMBINE_LINE} from './rollup-client.ts';
import {WalletActionAnswer} from './wallet-action-answer.tsx';

// Here, not in rollup-client.ts, so the decoder stays out of Disclose's chunk.
export const invoiceSats=(raw:string,typed?:bigint)=>{try{const {amountSats}=decodeBolt11(invoiceTarget(raw)!);return amountSats>0?BigInt(amountSats):typed;}catch{return undefined;}};

export function SendLimit({limit,busy=false,onCombine,combineReason}:{limit:{line:string;combine:boolean};busy?:boolean;onCombine:()=>void;combineReason?:Exclude<MergeSkipReason,'cooling'>}){
 return <><p className="stock-muted">{limit.line}</p>{limit.combine&&<><p className="stock-muted">{COMBINE_LINE}</p><p><button type="button" className="stock-ghost stock-mini" disabled={busy} onClick={onCombine}>Merge two notes</button></p>{combineReason&&<WalletActionAnswer action="combine" reason={combineReason}/>}</>}</>;
}
