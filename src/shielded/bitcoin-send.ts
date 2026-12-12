import {assertNoAssets,assertNoSelection,btcTarget,resolveSendAmount,tryResolveSendAmount,type PaymentRail} from '@arkade-os/sdk';
import {btcOn,ONCHAIN_SWAP_RAIL,receiverExact,swapHandle,UnsupportedRoute,type CorridorSwapRecord,type Quote,type SwapRailClient} from '@arkade-os/swap';
import {Address,OutScript,TEST_NETWORK} from '@scure/btc-signer';
import {hex} from '@scure/base';
import {sha256} from '@noble/hashes/sha2.js';
import {DUST} from './pool.ts';
import type {ShieldedWallet} from './wallet.ts';

const id=ONCHAIN_SWAP_RAIL,arkade=btcOn('arkade','mutinynet'),bitcoin=btcOn('bitcoin','mutinynet');
export function bitcoinTarget(raw:string){
 try{
  const to=btcTarget(raw.trim());
  if(to&&Address(TEST_NETWORK).decode(to)?.type==='tr')return to.toLowerCase();
 }catch{}
 return undefined;
}

export function bitcoinTerms(q:Quote|CorridorSwapRecord){
 const {give,take}=q.route,destination=take.instrument,amount=BigInt(q.take.amount),total=BigInt(q.give.amount);
 if(give.corridor!=='arkade'||give.instrument.kind!=='wallet'||give.asset!==arkade||q.give.asset!==arkade||
  take.corridor!=='onchain'||take.asset!==bitcoin||q.take.asset!==bitcoin||destination.kind!=='address'||!bitcoinTarget(destination.address)||
  q.fee.asset!==arkade||amount<BigInt(DUST)||total<amount||total>BigInt(Number.MAX_SAFE_INTEGER)||total-amount!==BigInt(q.fee.amount)||
  !q.lock||!/^[a-f0-9]{64}$/.test(q.lock.hash)||!Number.isSafeInteger(q.expiresAt)||q.expiresAt<=0)throw new Error('Invalid Bitcoin swap terms.');
 const to=destination.address.toLowerCase(),script=hex.encode(OutScript.encode(Address(TEST_NETWORK).decode(to)!));
 if('family' in q&&(q.kind!=='onchain_send'||q.profile.payoutPkScript!==script))throw new Error('The saved Bitcoin payout does not match the quote.');
 const binding=hex.encode(sha256(new TextEncoder().encode(JSON.stringify([q.id,script,String(amount),String(total),q.lock.hash,q.expiresAt,q.refundLocktime,q.solver]))));
 return {to,amount,total,binding};
}

export function bitcoinSendRail(wallet:ShieldedWallet,swaps:SwapRailClient,assertReviewCurrent?:()=>void):PaymentRail{
 return {
  id,match:req=>!!bitcoinTarget(req.raw),
  available:req=>!req.assets?.length&&req.selectedVtxos===undefined,
  quote:async req=>{
   assertNoAssets(id,req);assertNoSelection(id,req);
   const raw=req.raw.trim(),to=bitcoinTarget(raw),amount=resolveSendAmount(id,raw,req.amount),requested=tryResolveSendAmount(raw);
   if(!to||!Number.isSafeInteger(amount)||amount<DUST||requested!==undefined&&requested!==amount)throw new Error(`Check the Bitcoin address and amount. A swap needs at least ${DUST} sats.`);
   const check=async(total:number)=>{
    await wallet.restoreLightningSpends();
    if(!wallet.canWithdraw(BigInt(total)))throw new Error(`No single unreserved pool note covers the ${total.toLocaleString('en-US')} sats this Bitcoin payment needs.`);
   };
   await check(amount);assertReviewCurrent?.();
   // Swap 0.1.24 already budgets the miner fee on a take pin. Its higher-level rail adds a second claim fee.
   const q=await swaps.quote({to,amount:BigInt(amount),amountOn:'take'}).catch(error=>{
    if(error instanceof UnsupportedRoute)throw new Error('No Bitcoin swap is available for this amount right now.');
    throw new Error('Could not get a Bitcoin swap quote. Check the amount and try again.');
   });
   const terms=bitcoinTerms(q);
   if(terms.to!==to||terms.amount!==BigInt(amount))throw new Error('The Bitcoin quote does not match the requested payment.');
   const cost=receiverExact(id,{amount:terms.amount,fee:q.fee.amount,total:terms.total});
   await check(cost.total);
   return {railId:id,...cost,meta:{to,quoteId:q.id,expiresAt:q.expiresAt,refundLocktime:q.refundLocktime,solver:q.solver},
    send:async()=>{
     await check(cost.total);
     if(q.expiresAt*1000<=Date.now())throw new Error('This Bitcoin quote expired. Request a new quote before paying.');
     if(terms.binding!==bitcoinTerms(q).binding)throw new Error('The Bitcoin quote changed. Request a new quote before paying.');
     return swapHandle(id,swaps,q);
    }};
  },
 };
}
