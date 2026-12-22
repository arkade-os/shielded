import {invoiceTarget,isLnurl,type PaymentRail,type PaymentRequest,type RouteQuote,type RouterContext} from '@arkade-os/sdk';
import {LnurlError,LnurlTransportError,createLnurlClient,toPayRequestUrl,type LnurlClient,type PayRequest} from '@arkade-os/lnurl-client';
import {lnurlRails} from '@arkade-os/lnurl-client/arkade';
import {AmbiguousDestination,lightningRail,type SwapClient,type SwapRailClient} from '@arkade-os/swap';
import {LNURL_BASE,isSealedFetch} from './network-privacy.ts';
import {DUST} from './pool.ts';
import {bitcoinSendRail,type SendSwapClient} from './bitcoin-send.ts';
import {NoteShortfall,shieldedRail,shieldedTargetOf,shieldedWithdrawRail} from './rails.ts';
import type {ShieldedWallet} from './wallet.ts';

export {LNURL_BASE};
export const FOREIGN_LNURL=`With private networking on, this wallet pays only Lightning addresses at ${new URL(LNURL_BASE).host} for now. Ask the payee for a Lightning invoice instead.`;
const sats=(value:number)=>value.toLocaleString('en-US'),POOL_FLOOR=`Lightning payments from the pool start at ${DUST} sats.`;
// A network blip is not a refusal: falling back on one would charge a swap fee for a payment the pool could make free.
const transient=(error:unknown)=>error instanceof LnurlTransportError||(error instanceof LnurlError&&(error.retryable||(error.httpStatus??0)>=500));

export function poolFunded(wallet:ShieldedWallet,rail:PaymentRail):PaymentRail{
 return {...rail,async quote(req,ctx){
  wallet.assertChecked();
  await wallet.restoreLightningSpends();
  if(req.amount!==undefined&&(!Number.isSafeInteger(req.amount)||req.amount<=0||!wallet.canWithdraw(BigInt(req.amount))))throw new Error(req.amount!>0&&req.amount!<DUST?POOL_FLOOR:'No single unreserved pool note covers this Lightning payment.');
  let quote:RouteQuote;
  try{quote=await rail.quote(req,ctx);}
  catch(error){
   if(!(error instanceof AmbiguousDestination))throw error;
   const detail=error.message.slice(`cannot route ${JSON.stringify(error.destination)}: `.length).replace(/^lightning: /,'');
   // A decoder error quotes the invoice back, whole or in part.
   throw new Error(detail.includes(error.destination)||/[a-z0-9]{20,}/i.test(detail)?'This Lightning invoice cannot be paid. Check that all of it was copied.':`This Lightning invoice cannot be paid: ${detail}.`);
  }
  const check=()=>{if(!Number.isSafeInteger(quote.total)||quote.total<=0||!wallet.canWithdraw(BigInt(quote.total)))throw new Error(quote.total>0&&quote.total<DUST?POOL_FLOOR:`No single unreserved pool note covers the ${sats(quote.total)} sats this Lightning payment needs.`);};
  check();return {...quote,send:async()=>{await wallet.restoreLightningSpends();check();const expiresAt=(quote.meta as {expiresAt?:number}|undefined)?.expiresAt;if(expiresAt!==undefined&&expiresAt*1000<=Date.now())throw new Error('This Lightning quote expired. Request a new quote before paying.');return quote.send();}};
 }};
}

export function lnurlShieldedRail(wallet:ShieldedWallet,client:LnurlClient):PaymentRail{
 const id='lnurl-shielded',inner=shieldedRail(wallet);
 const payable=(req:PaymentRequest):req is PaymentRequest&{amount:number}=>typeof req.amount==='number'&&Number.isSafeInteger(req.amount)&&req.amount>0&&!req.assets?.length&&req.selectedVtxos===undefined;
 const optionOf=(pr:PayRequest)=>pr.paymentOptions?.find(o=>o.type==='shielded'&&o.available!==false);
 return {
  id,
  match:req=>isLnurl(req.raw.trim()),
  available:async req=>{
   try{
    if(!payable(req))return false;
    await wallet.restoreLightningSpends();
    if(BigInt(req.amount)>wallet.maxPrivatePayment())return false;
    const pr=await client.resolve(req.raw.trim()),option=optionOf(pr),msat=req.amount*1e3;
    return option!==undefined&&msat>=(option.minSendable??pr.minSendable)&&msat<=(option.maxSendable??pr.maxSendable);
   }catch{return false;}
  },
  quote:async(req,ctx)=>{
   if(!payable(req))throw new LnurlError(`${id} pays a whole number of sats from the pool, with no assets or chosen coins`);
   const pr=await client.resolve(req.raw.trim()),option=optionOf(pr);
   if(!option)throw new LnurlError(`${id}: this address advertises no shielded method`);
   const answer=await client.requestInvoice(pr,{amountSat:req.amount,paymentOption:option.id});
   if(answer.kind!=='destination'||answer.paymentOption!==option.id)throw new LnurlError(`${id}: the callback did not answer ${option.id} with a destination`);
   if(answer.paymentDestinationTag!==undefined)throw new LnurlError(`${id}: the callback requires a memo, which this wallet cannot attach`);
   const to=shieldedTargetOf(answer.paymentDestination??'');
   if(!to)throw new LnurlError(`${id}: the callback returned no shielded address to pay`);
   const quote=await inner.quote({...req,raw:to},ctx);
   return {...quote,railId:id,send:()=>wallet.pay(to,BigInt(quote.amount),undefined,{lightning:req.raw.trim()})};
  },
 };
}

// PaymentRouter gives each options() call its own context, shared by its rails and their quotes.
// Share only discovery in that review. The callback still runs once per quote, even for the same amount.
function addressRails(wallet:ShieldedWallet,client:LnurlClient,lightning:PaymentRail){
 const arkade=shieldedWithdrawRail(wallet);
 const build=(payer:LnurlClient)=>[...lnurlRails({client:payer,arkade,lightning,ttlMs:0}),lnurlShieldedRail(wallet,payer)];
 const reviews=new WeakMap<RouterContext,PaymentRail[]>();
 const forReview=(ctx:RouterContext)=>{
  const prior=reviews.get(ctx);if(prior)return prior;
  let lookup:{raw:string;at:number;result:Promise<PayRequest>}|undefined;
  const rails=build({...client,resolve(raw){
   // Use the SDK's 30-second window for all three rails. A failed read cannot silently retry on another rail.
   const now=Date.now();
   if(!lookup||lookup.raw!==raw||now<lookup.at||now-lookup.at>=30_000)lookup={raw,at:now,result:client.resolve(raw)};
   return lookup.result;
  }});
  reviews.set(ctx,rails);return rails;
 };
 return build(client).map(({id,match},i):PaymentRail=>({id,match,
  available:(req,ctx)=>forReview(ctx)[i]!.available!(req,ctx),
  quote:(req,ctx)=>forReview(ctx)[i]!.quote(req,ctx),
 }));
}

export function lightningRails(wallet:ShieldedWallet,swaps:SendSwapClient&{recordLightning?:(quoteId:string,lightning:string)=>Promise<void>},fetcher?:typeof fetch,assertReviewCurrent?:()=>void):PaymentRail[]{
 const base=lightningRail(swaps);
 // `available` resolves offline against the cached registry, which nothing has fetched on a fresh page.
 const lightning=poolFunded(wallet,{...base,quote:(req,ctx)=>{assertReviewCurrent?.();return base.quote(req,ctx);},available:async(req,ctx)=>{
  await swaps.markets().catch(()=>{});if(await base.available!(req,ctx))return true;
  // Only a bare invoice reaches quote to show its refusal: a link may carry another leg that a lower rail pays.
  const invoice=invoiceTarget(req.raw);
  return !!invoice&&!link(req)&&!req.assets?.length&&swaps.resolve({to:invoice}).then(()=>false,error=>error instanceof AmbiguousDestination);
 }});
 // A delayed lookup or refusal must not disclose a discarded amount to a callback.
 const client=createLnurlClient({fetchImpl(input,init){
  assertReviewCurrent?.();
  return fetcher?fetcher(input,init):globalThis.fetch(input,init);
 }});
 const [arkade,lnurlLightning,shielded]=addressRails(wallet,client,lightning);
 // The swap is funded inside its session, which never sees the address, so the quote's artifact takes it first.
 const viaLightning:PaymentRail={...lnurlLightning,quote:async(req,ctx)=>{
  wallet.assertChecked();await wallet.restoreLightningSpends();
  // One note funds the swap, so a payment no note covers is refused before the address service is asked for an invoice.
  if(Number.isSafeInteger(req.amount)&&!wallet.canWithdraw(BigInt(req.amount!)))throw req.amount!<DUST?new Error(POOL_FLOOR):new NoteShortfall(req.amount!,Number(wallet.noteSummary().free.largest),false);
  const quote=await lnurlLightning.quote(req,ctx);return {...quote,send:async()=>{await swaps.recordLightning?.(String(quote.meta?.quoteId),req.raw.trim());return quote.send();}};}};
 const handOver=async(error:unknown,req:PaymentRequest,ctx:RouterContext,...rails:PaymentRail[])=>{
  assertReviewCurrent?.();
  if(!transient(error))for(const rail of rails)if(await Promise.resolve().then(()=>rail.available!(req,ctx)).catch(()=>false))return rail.quote(req,ctx);
  throw error;
 };
 // The router quotes only its top option, and the Arkade destination is known only after the callback: one the pool
 // cannot pay in one note, or under another operator, hands over to the Lightning option here.
 const lnurlArkade:PaymentRail={...arkade,
  available:async(req,ctx)=>{await wallet.restoreLightningSpends();return Number.isSafeInteger(req.amount)&&wallet.canWithdraw(BigInt(req.amount!))&&await arkade.available!(req,ctx);},
  quote:async(req,ctx)=>{
   wallet.assertChecked();
   let quote:RouteQuote;try{quote=await arkade.quote(req,ctx);}catch(error){return handOver(error,req,ctx,viaLightning);}
   // lnurl-client hands the withdraw rail only the callback's destination, so the address is recorded here or nowhere.
   const to=quote.meta?.to;
   if(typeof to!=='string'||!to)throw new Error('The Lightning address service gave no Arkade destination.');
   return {...quote,send:()=>wallet.withdraw(to,BigInt(quote.amount),{record:{to,lightning:req.raw.trim()}})};
  }};
 // A hand-over from the private route lands on a public one, and the quote's copy says so before anything is sent.
 const lnurlShielded:PaymentRail={...shielded,quote:async(req,ctx)=>{wallet.assertChecked();try{return await shielded.quote(req,ctx);}catch(error){return handOver(error,req,ctx,lnurlArkade,viaLightning);}}};
 // isLnurl matches a whole payment link whenever any of its parameters holds an @, which would resolve the link, its
 // shielded address and the payer's IP at that parameter's domain. It reads through a lightning: prefix, so this must too.
 const link=(req:PaymentRequest)=>/^(?:lightning:)?(?:bitcoin|arkade):/i.test(req.raw.trim());
 // The pool pays an asset only inside itself or to an Arkade address, so no address service is asked about one.
 const addresses=[lnurlArkade,viaLightning,lnurlShielded].map(rail=>({...rail,match:(req:PaymentRequest,ctx:RouterContext)=>!link(req)&&rail.match(req,ctx),
  available:(req:PaymentRequest,ctx:RouterContext)=>!req.assets?.length&&rail.available!(req,ctx)}));
 const bitcoin=bitcoinSendRail(wallet,swaps,assertReviewCurrent);
 if(!isSealedFetch(fetcher??globalThis.fetch))return [lightning,bitcoin,...addresses];
 // Sealed, the gateway reaches one Lightning address service: an address elsewhere gets this rail alone, which refuses it before any request.
 const foreign=(req:PaymentRequest)=>{const raw=req.raw.trim();if(link(req)||!isLnurl(raw))return false;try{return new URL(toPayRequestUrl(raw).url).origin!==new URL(LNURL_BASE).origin;}catch{return true;}};
 return [lightning,bitcoin,...addresses.map(rail=>({...rail,match:(req:PaymentRequest,ctx:RouterContext)=>!foreign(req)&&rail.match(req,ctx)})),
  {id:'lnurl-foreign',match:foreign,available:()=>true,quote:async()=>{throw new Error(FOREIGN_LNURL);}}];
}
