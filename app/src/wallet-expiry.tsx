import {SHIELD_FLOOR_MS,type ShieldedWallet} from '../../src/shielded/wallet.ts';
import {maskAmount} from './components.tsx';
import {PRIVATE_FLAG} from './private-boot.ts';

type Expiry=ReturnType<ShieldedWallet['coinExpiry']>;
type ExpiryProps={expiry?:Expiry;batchStreams:boolean;renewDisabled:boolean;onRenew:()=>void};

const RENEWAL_PROMISE=' Renew brings them back.';
const RENEW_BEFORE_EXPIRY=' Renew them before they expire.';
const PRIVATE_RENEWAL='Renewing sats needs private networking off.';
const amountOf=(value:number,masked=false,unshielded=false)=>`${maskAmount(value.toLocaleString('en-US'),masked)}${unshielded?' unshielded':''} sats`;
const expiredSats=(expiry?:Expiry)=>(expiry?.pastExpiry??0)+(expiry?.swept??0);
const expiredCopy=(amount:string,batchStreams:boolean)=>`${amount} expired.${batchStreams?RENEWAL_PROMISE:''}`;
const homeExpiring=(amount:string,ms:number)=>`${amount} start expiring ${timeUntil(ms)}.`;
const receiveExpiring=(value:number,batchStreams:boolean)=>
 ` ${amountOf(value)} expire within ${SHIELD_FLOOR_MS/3_600_000} hours, so they can’t move into your private balance.${batchStreams?RENEW_BEFORE_EXPIRY:''}`;

function timeUntil(ms:number){
 const hours=Math.floor(ms/3_600_000);
 return hours>=1?`in ${hours} ${hours===1?'hour':'hours'}`:'within the hour';
}

function PrivateRenewal({inReceive=false}:{inReceive?:boolean}){
 return <><p className="stock-muted">{PRIVATE_RENEWAL}</p>
  <details className={inReceive?'stock-more':undefined}><summary>How to turn it off</summary><p className="stock-muted">To renew them, turn private networking off: remove {PRIVATE_FLAG} from this site&apos;s local storage, then open this page again without ?private=1 in its address. The wallet&apos;s requests then go direct, so the services it uses see this browser&apos;s address.</p></details></>;
}

function RenewButton({label,renewDisabled,onRenew}:{label:string;renewDisabled:boolean;onRenew:()=>void}){
 return <button type="button" className="stock-ghost stock-mini" disabled={renewDisabled} onClick={onRenew}>{label}</button>;
}

export function WalletExpiryNotice({expiry,now,batchStreams,renewDisabled,onRenew,masked=false}:ExpiryProps&{now:number;masked?:boolean}){
 if(!expiry)return null;
 const expired=expiredSats(expiry);
 const expiring=expiry.expiring>0&&expiry.soonestExpiry!==undefined?
  homeExpiring(amountOf(expiry.expiring,masked,true),expiry.soonestExpiry-now):'';
 const expiredLine=expired>0?expiredCopy(`${expiring?'Another ':''}${amountOf(expired,masked,!expiring)}`,batchStreams):'';
 const sentence=[expiring,expiredLine].filter(Boolean).join(' ');
 if(!sentence)return null;
 return <section className="stock-warning" role="status"><span>{sentence}</span>
  {batchStreams?<p><RenewButton label="Renew" renewDisabled={renewDisabled} onRenew={onRenew}/></p>:<PrivateRenewal/>}
 </section>;
}

export function WalletExpiryReceive({expiry,batchStreams,renewDisabled,onRenew,fundingFee}:ExpiryProps&{fundingFee?:string}){
 const expiring=expiry?.expiring??0,expired=expiredSats(expiry);
 return <><details className="stock-more"><summary>Fees &amp; test funds</summary>
  <p className="stock-muted">{fundingFee||'Sats sent here move into the pool while this wallet is open.'}{expiring>0&&receiveExpiring(expiring,batchStreams)}</p>
  {expired>0&&<p className="stock-muted">{expiredCopy(amountOf(expired),batchStreams)}</p>}
  <p className="stock-muted">Need test sats? Use the <a href="https://faucet.mutinynet.com" target="_blank" rel="noreferrer">Mutinynet faucet</a> after a GitHub sign-in.</p>
 </details>{(expiring>0||expired>0)&&(batchStreams?
  <RenewButton label={expiring>0?'Renew expiring sats':'Renew expired sats'} renewDisabled={renewDisabled} onRenew={onRenew}/>:<PrivateRenewal inReceive/>)}</>;
}
