import {SHIELD_FLOOR_MS,type ShieldedWallet} from '../../src/shielded/wallet.ts';
import {maskAmount} from './components.tsx';
import {PRIVATE_FLAG} from './private-boot.ts';
import {satsText} from './rollup-client.ts';

type Expiry=ReturnType<ShieldedWallet['coinExpiry']>;
type ExpiryProps={expiry?:Expiry;batchStreams:boolean;renewDisabled:boolean;onRenew:()=>void};

const PAST_EXPIRY=(amount:string)=>`${amount} expired.`;
const SWEPT=(amount:string)=>`${amount} expired.`;
const amountOf=(value:number,masked:boolean)=>maskAmount(satsText(value),masked,'••• sats');

function expiredSentences(expiry:Expiry,masked=false){
 const sentences=[];
 if(expiry.pastExpiry>0)sentences.push(PAST_EXPIRY(amountOf(expiry.pastExpiry,masked)));
 if(expiry.swept>0)sentences.push(SWEPT(amountOf(expiry.swept,masked)));
 return sentences;
}

function timeUntil(ms:number){
 const hours=Math.floor(ms/3_600_000);
 if(hours>=1)return `in ${hours} ${hours===1?'hour':'hours'}`;
 const minutes=Math.floor(ms/60_000);
 return minutes>=1?`in ${minutes} ${minutes===1?'minute':'minutes'}`:'in under a minute';
}

function PrivateRenewal({inReceive=false}:{inReceive?:boolean}){
 return <><p className="stock-muted">Renewing expiring sats needs private networking off.</p>
  <details className={inReceive?'stock-more':undefined}><summary>How to turn it off</summary><p className="stock-muted">To renew them, turn private networking off: remove {PRIVATE_FLAG} from this site&apos;s local storage, then open this page again without ?private=1 in its address. The wallet&apos;s requests then go direct, so the services it uses see this browser&apos;s address.</p></details></>;
}

function RenewButton({label,renewDisabled,onRenew}:{label:string;renewDisabled:boolean;onRenew:()=>void}){
 return <button type="button" className="stock-ghost stock-mini" disabled={renewDisabled} onClick={onRenew}>{label}</button>;
}

export function WalletExpiryNotice({expiry,now,batchStreams,renewDisabled,onRenew,masked=false}:ExpiryProps&{now:number;masked?:boolean}){
 if(!expiry)return null;
 const expired=expiredSentences(expiry,masked);
 const expiring=expiry.expiring>0&&expiry.soonestExpiry!==undefined?
  `${amountOf(expiry.expiring,masked)} ${expiry.expiring===1&&!masked?'expires':'expire'} ${timeUntil(expiry.soonestExpiry-now)}.`:'';
 const sentence=[expiring,...expired].filter(Boolean).join(' ');
 if(!sentence)return null;
 return <section className="stock-warning" role="status"><span>{sentence}</span>
  {batchStreams?<p><RenewButton label="Renew" renewDisabled={renewDisabled} onRenew={onRenew}/></p>:<PrivateRenewal/>}
 </section>;
}

export function WalletExpiryReceive({expiry,batchStreams,renewDisabled,onRenew,fundingFee}:ExpiryProps&{fundingFee?:string}){
 const expiring=expiry?.expiring??0,expired=expiry?expiredSentences(expiry):[];
 const singular=expiring===1;
 const renewPrompt=singular?' Renew it before it expires.':' Renew them before they expire.';
 return <><details className="stock-more"><summary>Fees &amp; test funds</summary>
  <p className="stock-muted">{fundingFee||'Sats sent here move into the pool while this wallet is open.'}{expiring>0&&
   ` ${satsText(expiring)} ${singular?'expires':'expire'} within ${SHIELD_FLOOR_MS/3_600_000} hours, so ${singular?'it':'they'} can’t move into your private balance.${batchStreams?renewPrompt:''}`}</p>
  {expired.map((sentence,index)=><p key={index} className="stock-muted">{sentence}</p>)}
  <p className="stock-muted">Need test sats? Use the <a href="https://faucet.mutinynet.com" target="_blank" rel="noreferrer">Mutinynet faucet</a> after a GitHub sign-in.</p>
 </details>{(expiring>0||expired.length>0)&&(batchStreams?
  <RenewButton label={expiring>0?'Renew expiring sats':'Renew'} renewDisabled={renewDisabled} onRenew={onRenew}/>:<PrivateRenewal inReceive/>)}</>;
}
