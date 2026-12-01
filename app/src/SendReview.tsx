import type {RouteQuote} from '@arkade-os/sdk';
import {invoiceDescription} from '../../src/shielded/lightning-receipt.ts';
import {invoiceCarriesAmount,isInvoice,routeCopy} from './rollup-client.ts';
import {formatAssetAmount,type HeldAsset} from './wallet-assets.ts';

const sats=(value:bigint|number)=>Number(value).toLocaleString('en-US'),shortTo=(to:string)=>to.length>13?`${to.slice(0,8)}…${to.slice(-4)}`:to;
const focusOnMount=(el:HTMLElement|null)=>{el?.focus();};

export type PaymentReview={amount:string;send:string;to:string;name?:string;memo?:string;fee:number;total:number;expiresAt?:number;railId:string};
/** A snapshot of the quote, kept for the expired, sending and result states after the quote itself is gone. */
export function paymentReview(quote:Pick<RouteQuote,'railId'|'amount'|'fee'|'total'|'meta'>,o:{to:string;name?:string;asset?:string}):PaymentReview{
 const to=o.to.trim(),amount=o.asset??`${sats(quote.amount)} sats`;
 return {amount,send:o.asset&&quote.amount>0?`${amount} with ${sats(quote.amount)} sats`:amount,to,name:o.name,memo:isInvoice(to)?invoiceDescription(to.replace(/^lightning:/i,'')):undefined,
  fee:quote.fee,total:quote.total,expiresAt:(quote.meta as {expiresAt?:number}|undefined)?.expiresAt,railId:quote.railId};
}
export function sendMax({synced,maxSend,asset,decimals,to}:{synced:boolean;maxSend:bigint;asset?:HeldAsset;decimals:number;to:string}):string|undefined{
 const max=asset?.shielded===0n?asset.unshielded:maxSend;
 return synced&&max>0n&&!invoiceCarriesAmount(to)?formatAssetAmount(max,decimals,false):undefined;
}

export function SendReview({review,expired,busy=false,sendDisabled=false,onSend,onEdit,onReviewAgain}:{review:PaymentReview;expired?:string;busy?:boolean;sendDisabled?:boolean;onSend:()=>void;onEdit:()=>void;onReviewAgain:()=>void}){
 const route=routeCopy(review.railId);
 return <div className="stock-send stock-review"><h3 tabIndex={-1} ref={focusOnMount}>Review payment</h3><dl>
  <dt>You send</dt><dd>{review.send}</dd>
  <dt>To</dt><dd>{review.name&&<b>{review.name}</b>}<code>{review.to}</code></dd>
  {review.memo&&<><dt>Memo</dt><dd>{review.memo}</dd></>}
  <dt>Fee</dt><dd>{review.fee===0?'None':`${sats(review.fee)} sats`}</dd>
  <dt>Total</dt><dd>{sats(review.total)} sats</dd>
  {review.expiresAt!==undefined&&<><dt>Valid until</dt><dd>{new Date(review.expiresAt*1000).toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit',second:'2-digit'})}</dd></>}
  <dt>Route</dt><dd><b>{route.title}</b><small>{route.detail}</small></dd></dl>
  {expired&&<p className="stock-blocked" role="alert">{expired}</p>}
  {expired?<button type="button" className="stock-primary" onClick={onReviewAgain}>Review again</button>
   :<button type="button" className="stock-primary" disabled={sendDisabled||busy} aria-busy={busy||undefined} onClick={onSend}>{busy?<><span className="stock-spinner" aria-hidden="true"/>Preparing…</>:`Send ${review.amount}`}</button>}
  <button type="button" className="stock-ghost" disabled={busy} onClick={onEdit}>Edit</button></div>;
}

export function SendResult({review,error,unknown,onDone,onAnother,onBack,onActivity}:{review:PaymentReview;error?:string;unknown?:boolean;onDone:()=>void;onAnother:()=>void;onBack:()=>void;onActivity:()=>void}){
 if(error===undefined)return <div className="stock-send stock-review"><h3 tabIndex={-1} ref={focusOnMount}>Sent</h3><p>{review.amount} to {review.name??shortTo(review.to)}</p><p className="stock-muted">{routeCopy(review.railId).title}</p>
  <button type="button" className="stock-primary" onClick={onDone}>Done</button><button type="button" className="stock-ghost" onClick={onAnother}>Send another</button></div>;
 return <div className="stock-send stock-review"><h3 tabIndex={-1} ref={focusOnMount}>{unknown?'Not confirmed yet':'Not sent'}</h3><p className="stock-blocked" role="alert">{error}</p>
  <button type="button" className="stock-primary" onClick={onBack}>Back to payment</button>{unknown&&<button type="button" className="stock-ghost" onClick={onActivity}>Open Activity</button>}</div>;
}
