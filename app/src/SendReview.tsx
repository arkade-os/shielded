import {arkTarget,btcTarget,invoiceTarget,type RouteQuote} from '@arkade-os/sdk';
import {useLayoutEffect,useRef,useState,type CSSProperties} from 'react';
import {invoiceDescription} from '../../src/shielded/lightning-receipt.ts';
import {shieldedTargetOf} from '../../src/shielded/rails.ts';
import {Icon} from './components.tsx';
import {SWAP_LAST_STEP,invoiceCarriesAmount,isInvoice,routeCopy} from './rollup-client.ts';
import {formatAssetAmount,type HeldAsset} from './wallet-assets.ts';

const sats=(value:bigint|number)=>Number(value).toLocaleString('en-US'),shortTo=(to:string)=>{const bare=to.replace(/^lightning:/i,'');return bare.length>13?`${bare.slice(0,8)}…${bare.slice(-4)}`:bare;};
const focusOnMount=(el:HTMLElement|null)=>{el?.focus();};
const amountFit=(amount:string):CSSProperties|undefined=>{
 const characters=amount.split(' ',2).join(' ').length;
 return characters>16?{'--review-characters':characters} as CSSProperties:undefined;
};

/** The destination the quoted rail pays, read from the request the way that rail reads it; anything unmapped shows what was typed. */
export function paidTo(quote:Pick<RouteQuote,'railId'|'meta'>,raw:string,typed:string):string{
 const id=quote.railId;
 try{
  const found=id==='shielded'?shieldedTargetOf(raw):id==='shielded-withdraw'?(quote.meta as {to?:string}|undefined)?.to:id==='ark'||id==='ark-asset'?arkTarget(raw):id==='onchain'||id==='shielded-exit'||id==='onchain-swap'?btcTarget(raw):id==='lightning'?invoiceTarget(raw):undefined;
  if(found)return found;
 }catch{}
 return typed.trim();
}
export const MEMO_FOLD=96;
export const LINK_LINE='Anyone with this link can claim it until it is claimed; you can take it back before then.';
export type SendDraft={to:string;amount:string;assetId:string;withSats:string};
export const sameDraft=(a:SendDraft,b:SendDraft)=>a.to===b.to&&a.amount===b.amount&&a.assetId===b.assetId&&a.withSats===b.withSats;
export const resultTakesPanel=(shown:boolean,owner:unknown,payment:unknown,sent:SendDraft,now:SendDraft)=>shown&&owner===payment&&sameDraft(sent,now);
/** Only the funded panel of this very payment takes how its swap ended: every other way out of the panel has already dropped the result, and the draft cannot say so — the funding itself clears the amount. */
export const swapEnded=<R,S extends {review:R;result?:{funded?:boolean;error?:string}}>(shown:S|undefined,review:R,result:{error?:string;unknown?:boolean;own?:boolean})=>shown?.review===review&&shown.result?.funded?{review,result}:shown;
export type LinkChoice={amount:string;key:string};
/** A link review lives only while the form still yields the amount it opened for, text and atomic value alike, so it never reopens without a new press. */
export const keptLinkReview=<T extends LinkChoice>(review:T|undefined,now:LinkChoice|undefined):T|undefined=>review&&now&&review.amount===now.amount&&review.key===now.key?review:undefined;
export type PaymentReview={amount:string;send:string;asset?:boolean;to:string;name?:string;memo?:string;fee:number;total:number;expiresAt?:number;quoteId?:string;railId:string};
/** A snapshot of the quote, kept for the expired, sending and result states after the quote itself is gone. */
export function paymentReview(quote:Pick<RouteQuote,'railId'|'amount'|'fee'|'total'|'meta'>,o:{to:string;raw?:string;name?:(to:string)=>string|undefined;asset?:string}):PaymentReview{
 const typed=o.to.trim(),to=o.raw===undefined?typed:paidTo(quote,o.raw,typed),amount=o.asset??`${sats(quote.amount)} sats`;
 return {amount,asset:!!o.asset,send:o.asset&&quote.amount>0?`${amount} with ${sats(quote.amount)} sats`:amount,to,name:o.name?.(to),memo:isInvoice(to)?invoiceDescription(to.replace(/^lightning:/i,'')):undefined,
  fee:quote.fee,total:quote.total,expiresAt:(quote.meta as {expiresAt?:number}|undefined)?.expiresAt,quoteId:(quote.meta as {quoteId?:string}|undefined)?.quoteId,railId:quote.railId};
}
export function sendMax({synced,maxSend,asset,decimals,to}:{synced:boolean;maxSend:bigint;asset?:HeldAsset;decimals:number;to:string}):string|undefined{
 const arkadeOnly=asset?.shielded===0n,max=arkadeOnly?asset.unshielded:maxSend;
 // maxSend is what the private route can combine; withdraw, Lightning and exits pay from one note, so it is no limit of theirs.
 const private_=!to.trim()||shieldedTargetOf(to)!==undefined;
 return synced&&max>0n&&(arkadeOnly||private_)&&!invoiceCarriesAmount(to)?formatAssetAmount(max,decimals,false):undefined;
}

function Memo({text}:{text:string}){
 const span=useRef<HTMLSpanElement>(null),[fits,setFits]=useState(false);
 useLayoutEffect(()=>{const el=span.current;if(el&&el.scrollHeight<=el.clientHeight)setFits(true);},[]);
 return fits||[...text].length<=MEMO_FOLD?<>{text}</>:<details className="stock-review-memo"><summary><span ref={span}>{text}</span></summary></details>;
}

export function SendReview({review,expired,busy=false,started=false,sendDisabled=false,reviewDisabled=false,onSend,onEdit,onReviewAgain}:{review:PaymentReview;expired?:string;busy?:boolean;started?:boolean;sendDisabled?:boolean;reviewDisabled?:boolean;onSend:()=>void;onEdit:()=>void;onReviewAgain:()=>void}){
 const route=routeCopy(review.railId);
 return <div className="stock-send stock-review" style={amountFit(review.send)}><h3 tabIndex={-1} ref={focusOnMount}>Review payment</h3><dl>
  <dt>You send</dt><dd className="stock-review-amount">{review.send}</dd>
  <dt>To</dt><dd>{review.name&&<b>{review.name}</b>}<code>{isInvoice(review.to)?shortTo(review.to):review.to}</code></dd>
  {review.memo&&<><dt>Invoice memo</dt><dd><Memo key={review.memo} text={review.memo}/></dd></>}
  <dt className="stock-review-line">Fee</dt><dd className="stock-review-line">{review.fee===0?'None':`${sats(review.fee)} sats`}</dd>
  <dt className="stock-review-line">Total</dt><dd className="stock-review-line">{!review.asset?`${sats(review.total)} sats`:review.total>0?`${review.amount} and ${sats(review.total)} sats`:review.amount}</dd>
  {review.expiresAt!==undefined&&!expired&&<><dt className="stock-review-line">Valid until</dt><dd className="stock-review-line">{new Date(review.expiresAt*1000).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit',second:'2-digit'})}</dd></>}
  <dt>Route</dt><dd><b>{route.title}</b><small>{route.detail}</small></dd></dl>
  {expired&&<p className="stock-caution" role="alert">{expired}</p>}
  {expired?<button type="button" className="stock-primary" disabled={reviewDisabled||busy} onClick={onReviewAgain}>Review again</button>
   :<button type="button" className="stock-primary" disabled={sendDisabled||busy} aria-busy={busy||undefined} onClick={onSend}>{busy?<><span className="stock-spinner" aria-hidden="true"/>{started?'Sending…':'Preparing…'}</>:`Send ${review.amount}`}</button>}
  <button type="button" className="stock-ghost" disabled={busy} onClick={onEdit}>Edit</button></div>;
}

export function LinkReview({amount,busy=false,disabled=false,onCreate,onEdit}:{amount:string;busy?:boolean;disabled?:boolean;onCreate:()=>void;onEdit:()=>void}){
 return <div className="stock-send stock-review" style={amountFit(amount)}><h3 tabIndex={-1} ref={focusOnMount}>Review link</h3><dl>
  <dt>You send</dt><dd className="stock-review-amount">{amount}</dd>
  <dt>To</dt><dd>Whoever opens the link first</dd>
  <dt className="stock-review-line">Fee</dt><dd className="stock-review-line">None</dd>
  <dt className="stock-review-line">Total</dt><dd className="stock-review-line">{amount}</dd>
  <dt>Route</dt><dd><b>Claim link</b><small>{LINK_LINE}</small></dd></dl>
  <button type="button" className="stock-primary" disabled={disabled||busy} onClick={onCreate}>Create link</button>
  <button type="button" className="stock-ghost" disabled={busy} onClick={onEdit}>Edit</button></div>;
}

export function SendResult({review,error,funded,unknown,own,swap,onDone,onAnother,onBack,onActivity}:{review:PaymentReview;error?:string;funded?:boolean;unknown?:boolean;own?:boolean;swap?:string;onDone:()=>void;onAnother:()=>void;onBack:()=>void;onActivity:()=>void}){
 if(funded)return <div className="stock-send stock-review" style={amountFit(review.amount)}>
  <span className="stock-pending-mark" aria-hidden="true"><Icon name="clock" size={22}/></span>
  <h3 tabIndex={-1} ref={focusOnMount}>Swap funded</h3><p className="stock-review-amount">{review.amount}</p>
  <p>To {review.name??shortTo(review.to)}</p><p className="stock-muted">Check Activity for Bitcoin confirmation. {swap??SWAP_LAST_STEP}</p>
  <button type="button" className="stock-primary" onClick={onActivity}>Open Activity</button>
  <button type="button" className="stock-ghost" onClick={onDone}>Done</button></div>;
 if(error===undefined)return <div className="stock-send stock-review" style={amountFit(review.amount)}><span className="stock-result-mark" aria-hidden="true"><Icon name="check" size={22}/></span><h3 tabIndex={-1} ref={focusOnMount}>Sent</h3><p className="stock-review-amount">{review.amount}</p><p>To {review.name??shortTo(review.to)}</p><p className="stock-muted">{routeCopy(review.railId).title}</p>
  <button type="button" className="stock-primary" onClick={onDone}>Done</button><button type="button" className="stock-ghost" onClick={onAnother}>Send another</button></div>;
 const back=<button type="button" className={unknown?'stock-ghost':'stock-primary'} onClick={onBack}>Back to payment</button>;
 return <div className="stock-send stock-review"><h3 tabIndex={-1} ref={focusOnMount}>{unknown?'Not confirmed yet':'Not sent'}</h3>{unknown?own?<p className="stock-caution" role="alert">{error}</p>:<><p className="stock-caution" role="alert">This payment may still go through. The wallet couldn’t confirm it, so check Activity before you send it again.</p><details><summary>Details</summary>{error}</details></>:<p className="stock-blocked" role="alert">{error}</p>}
  {unknown?<><button type="button" className="stock-primary" onClick={onActivity}>Open Activity</button>{back}</>:back}</div>;
}
