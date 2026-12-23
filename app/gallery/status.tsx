import type {ReactNode} from 'react';
import NativeTorHealth from '../src/NativeTorHealth.tsx';
import NativeConnectionWarning from '../src/NativeConnectionWarning.tsx';
import PasskeyFallbackSheet from '../src/PasskeyFallbackSheet.tsx';
import {NativeUpdateLink} from '../src/AppUpdates.tsx';
import {ActivityEmpty,ReadFailure} from '../src/WalletSyncStatus.tsx';
import {WalletExpiryNotice} from '../src/wallet-expiry.tsx';
import {WalletActionAnswer} from '../src/wallet-action-answer.tsx';
import {WalletFeePause,feePauseKey} from '../src/wallet-fee.tsx';
import {LightningRecoveryQuote} from '../src/lightning-recovery.tsx';
import {CopyButton,Icon,WalletBalanceNotice} from '../src/components.tsx';
import {Soundbar,soundbarItem} from '../src/wallet-soundbar.tsx';
import {releaseLine} from '../src/rollup-client.ts';
import {OFFLINE_TEXT,pageBusyText,passkeyUserName,type SheetState} from '../src/shielded-page.ts';
import {DUST} from '../../src/shielded/pool.ts';
import {coinExpiry} from '../../src/shielded/wallet.ts';
import {ACCEPTED_FEE,AT,Balance,CHANGED_FEE,FEE,LONG_NAME,Recent,T,TXID,Wallet,copied,emptyExpiry,expiredAmounts,expiringSats,mixedExpiry,native,noop,onboarding,passkey,press,torReady,type Expiry,type GalleryState} from './parts.tsx';

const feeRaised=(paused=FEE,notice?:string)=><Wallet below={<WalletFeePause paused={paused} accepted={ACCEPTED_FEE} answer={{kind:'accepted',shown:ACCEPTED_FEE,pause:feePauseKey(paused),notice}} onAccept={noop}/>}/>;

const pending=(action?:ReactNode,checking=true)=><section className="stock-warning" role="status"><strong>{T.pendingTitle}</strong><span>{T.pending}{checking&&T.checking}</span>{action}</section>;
const released=(line:string)=><section className="stock-warning" role="status"><span>{line}</span><p><button type="button" className="stock-ghost stock-mini">{T.dismiss}</button></p></section>;
const SEND_STEPS="send:['Pick notes','Prove the payment on this device','Submit to the pool','Wait for the next batch','Included']";
const step=(o:Partial<SheetState>)=>soundbarItem({sheet:{title:copied('src/shielded/wallet.ts','Sending privately',"title:'Sending privately'"),steps:['Pick notes','Prove the payment on this device','Submit to the pool','Wait for the next batch','Included'].map(label=>copied('src/shielded/wallet.ts',label,SEND_STEPS)),current:1,...o},recovering:false,inFlight:false,recoveryLine:''});

const QUOTE={vtxos:[{delay:{type:'blocks',value:144}}],totals:{recoveredSats:48210,totalFeeSats:1790,txCount:3,fundingRequiredSats:2400},feeRate:4,currentBalanceSats:0,shortfallSats:2400,fundingAddress:'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7',validUntil:AT/1000+86400};
const recoveryService={quoteRecovery:()=>Promise.resolve(QUOTE),getRecovery:()=>Promise.resolve(undefined),prepareRecovery:()=>Promise.resolve(),repairRecovery:()=>Promise.resolve(),startRecovery:()=>Promise.resolve(),pauseRecovery:()=>Promise.resolve()} as unknown as Parameters<typeof LightningRecoveryQuote>[0]['service'];
const when=new Date(AT).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});
const row=(kind:string,label:string,amount:string,direction:string,time=when)=><li><details><summary><span className={'stock-kind '+kind}>{label}</span><b className={direction}>{amount}</b><time>{time}</time></summary><dl><dt>{T.status}</dt><dd>{T.settled}</dd></dl></details></li>;
const recovery=<Wallet tab="activity" sheet><ul><li><details open><summary><span className="stock-kind receive">Lightning payment · {T.waitingToShield}</span><b className="in">+50,000 sats</b><time>{new Date(AT).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'})}</time></summary><dl><dt>{T.where}</dt><dd>{T.payoutPublic}</dd><dt>{T.status}</dt><dd>{T.waitingToShield}</dd><LightningRecoveryQuote service={recoveryService} outpoint={`${TXID}:0`} disabled={false}/></dl></details></li></ul></Wallet>;

function lightningNotice(busy:boolean){
 return <Wallet below={<section className="stock-warning" role="status"><span>{busy?T.lightningBusy:T.lightningNotice}</span><p>{!busy&&<button type="button" className="stock-ghost stock-mini">{T.reloadLightning}</button>}<button type="button" className="stock-ghost stock-mini">{T.dismissLightning}</button></p>{!busy&&<details><summary>{T.lightningNoticeDetails}</summary>{T.lightningNoticeRaw}</details>}</section>}/>;
}

const dustExpiry=coinExpiry([
 {txid:TXID,vout:0,value:1_000,expiresAt:AT-1,swept:true},
 {txid:TXID,vout:1,value:DUST/2,expiresAt:AT-1,swept:true},
],AT);
const expiryNotice=(expiry:Expiry,batchStreams=true,answer?:ReactNode)=><Wallet below={<><WalletExpiryNotice expiry={expiry} now={AT} batchStreams={batchStreams} renewDisabled={false} onRenew={noop}/>{answer}</>}/>;

export const STATUS:GalleryState[]=[
 {id:'status-soundbar-active',group:'status',render:()=><Wallet overlay={<Soundbar item={step({})} onDismiss={noop}/>}/>},
 {id:'status-soundbar-done',group:'status',render:()=><Wallet overlay={<Soundbar item={step({current:4,done:true})} onDismiss={noop}/>}/>},
 {id:'status-soundbar-failed',group:'status',render:()=><Wallet overlay={<Soundbar item={step({current:0,error:T.walletChanged,unknown:false})} onDismiss={noop}/>}/>},
 {id:'status-soundbar-unknown',group:'status',render:()=><Wallet overlay={<Soundbar item={step({current:3,error:T.deadline,unknown:true})} onDismiss={noop}/>}/>},
 {id:'status-soundbar-unknown-steps',group:'status',render:()=><Wallet overlay={<Soundbar item={step({current:3,error:T.deadline,unknown:true})} onDismiss={noop}/>}/>,play:[press('.stock-soundbar-toggle')]},
 {id:'status-soundbar-in-flight',group:'status',render:()=><Wallet overlay={<Soundbar item={soundbarItem({recovering:false,inFlight:true,recoveryLine:''})} onDismiss={noop}/>}/>},
 {id:'status-sync-syncing',group:'status',render:()=><Wallet home={<><Balance privateReady={false}/><Recent read={false}/></>}/>},
 {id:'status-home-recent',group:'status',render:()=><Wallet home={<><Balance/><Recent><ul>
  {row('withdraw','Sent on-chain · Confirmed','−25,182 sats','out')}
  {row('receive','Received','+80,000 sats','in',new Date(AT-3600000).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'}))}
  {row('send','Sent privately · Bo','−2,100 sats','out',new Date(AT-86400000).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'}))}
 </ul></Recent></>}/>},
 {id:'status-sync-busy',group:'status',render:()=><Wallet home={<><Balance error={pageBusyText(30_000)}/><Recent error={pageBusyText(30_000)}/></>}/>},
 {id:'status-sync-error',group:'status',render:()=><Wallet below={<ReadFailure native={false} detail={OFFLINE_TEXT} retrying={false} onRetry={noop}/>} home={<><Balance error={OFFLINE_TEXT}/><Recent error={OFFLINE_TEXT}/></>}/>},
 {id:'status-sync-retrying',group:'status',render:()=><Wallet below={<ReadFailure native={false} detail={OFFLINE_TEXT} retrying onRetry={noop}/>} home={<><Balance error={OFFLINE_TEXT} retrying/><Recent error={OFFLINE_TEXT}/></>}/>},
 {id:'status-sync-error-native',group:'status',render:()=><Wallet header={<div className="native-wallet-controls"><NativeTorHealth health={torReady} compact onToggleTor={noop} onReconnect={noop} problem={OFFLINE_TEXT}/><button className="native-wallet-lock" type="button" aria-label="Lock wallet" onClick={noop}><Icon name="lock" size={19}/></button></div>} below={<ReadFailure native detail={OFFLINE_TEXT} retrying={false} onRetry={noop}/>} home={<><Balance error={OFFLINE_TEXT}/><Recent error={OFFLINE_TEXT}/></>}/>},
 {id:'status-activity-reading',group:'status',render:()=><Wallet tab="activity" sheet><ActivityEmpty read={false} error=""/></Wallet>},
 {id:'status-activity-empty',group:'status',render:()=><Wallet tab="activity" sheet><ActivityEmpty read error=""/><button type="button" className="stock-primary">{T.firstPayment}</button></Wallet>},
 {id:'status-activity-rows',group:'status',render:()=><Wallet tab="activity" sheet><ul>{row('send','Private payment','−25,000 sats','out')}{row('send',`Private payment · ${LONG_NAME}`,'−1,250,000 sats','out')}</ul></Wallet>},
 {id:'status-activity-rows-long-amount',group:'status',render:()=><Wallet tab="activity" sheet><ul>{row('receive','Arkade funding','+1,234,567,890.12345678 LONGTICKER12 · Unverified','in')}{row('receive',`Arkade funding · ${LONG_NAME}`,'+1,234,567,890.12345678 LONGTICKER12 · Unverified','in')}</ul></Wallet>},
 {id:'status-activity-error',group:'status',render:()=><Wallet tab="activity" sheet><ActivityEmpty read error={OFFLINE_TEXT}/></Wallet>},
 {id:'status-renew-nothing',group:'status',render:()=>expiryNotice(undefined,true,<WalletActionAnswer action="renew" reason="nothing-due" onDismiss={noop}/>)},
 {id:'status-renew-busy',group:'status',render:()=>expiryNotice(expiringSats,true,<WalletActionAnswer action="renew" reason="busy" onDismiss={noop}/>)},
 {id:'status-expiry-expiring',group:'status',render:()=>expiryNotice(expiringSats)},
 {id:'status-expiry-past',group:'status',render:()=>expiryNotice({...emptyExpiry,pastExpiry:mixedExpiry.pastExpiry})},
 {id:'status-expiry-swept',group:'status',render:()=>expiryNotice({...emptyExpiry,swept:mixedExpiry.swept})},
 {id:'status-expiry-mixed',group:'status',render:()=>expiryNotice(mixedExpiry)},
 {id:'status-expiry-private',group:'status',render:()=>expiryNotice(mixedExpiry,false)},
 {id:'status-expiry-dust',group:'status',render:()=>expiryNotice(dustExpiry)},
 {id:'status-lightning-notice',group:'status',render:()=>lightningNotice(false)},
 {id:'status-lightning-busy',group:'status',render:()=>lightningNotice(true)},
 {id:'status-fee-accepted',group:'status',render:()=><Wallet below={<section className="stock-message" role="status">{T.feeAccepted}</section>}/>},
 {id:'status-fee-failed',group:'status',render:()=><Wallet below={<WalletFeePause paused={FEE} answer={{kind:'refused',pause:feePauseKey(FEE)!,error:T.walletClosed}} onAccept={noop}/>}/>},
 {id:'status-fee-raised',group:'status',render:()=>feeRaised()},
 {id:'status-fee-raised-session',group:'status',render:()=>feeRaised(FEE,'Accepted for this session, but it couldn’t be saved.')},
 {id:'status-fee-changed',group:'status',render:()=>feeRaised(CHANGED_FEE)},
 {id:'status-balance-notice',group:'status',render:()=><Wallet home={<><Balance sats="2,099,999,997,690,000"/><Recent/></>} notice={<WalletBalanceNotice notice={{id:'n1',text:'+2,099,999,997,690,000 sats',detail:'Lightning payment',received:true,more:2}} onDismiss={noop}/>}/>},
 {id:'status-balance-notice-masked',group:'status',render:()=><Wallet notice={<WalletBalanceNotice notice={{id:'n2',text:'+50,000 sats',detail:'',received:true,more:0}} masked onDismiss={noop}/>}/>},
 {id:'status-update-link',group:'status',render:()=><Wallet header={<NativeUpdateLink/>}/>},
 {id:'status-native-connection-warning',group:'status',render:()=><><NativeConnectionWarning onCancel={noop} onConfirm={noop}/>{native({setup:false})}</>},
 {id:'status-passkey-fallback-browser',group:'status',render:()=>onboarding({passkey,children:<PasskeyFallbackSheet platform="browser" windowsWarning={false} passkeyName={passkeyUserName(AT)} busy={false} onContinue={noop} onCancel={noop}/>})},
 {id:'status-passkey-fallback-windows',group:'status',render:()=>onboarding({passkey,children:<PasskeyFallbackSheet platform="browser" windowsWarning passkeyName={passkeyUserName(AT)} busy={false} onContinue={noop} onCancel={noop}/>})},
 {id:'status-passkey-fallback-android',group:'status',render:()=>native({passkey,children:<PasskeyFallbackSheet platform="android" windowsWarning={false} passkeyName={passkeyUserName(AT)} busy={false} onContinue={noop} onCancel={noop}/>})},
 {id:'status-lightning-recovery',group:'status',render:()=>recovery},
 {id:'status-lightning-recovery-quote',group:'status',render:()=>recovery,play:[press('button','Check on-chain recovery')]},
 {id:'status-pending',group:'status',render:()=><Wallet warnings={pending(<p><button type="button" className="stock-ghost stock-mini">{T.stopWaiting}</button></p>)}/>},
 {id:'status-pending-confirm',group:'status',render:()=><Wallet warnings={pending(<><p>{T.stopConfirm}</p><p><button type="button" className="stock-ghost stock-mini">{T.stopWaiting}</button><button type="button" className="stock-ghost stock-mini">{T.keepWaiting}</button></p></>)}/>},
 {id:'status-pending-released',group:'status',render:()=><Wallet warnings={released(releaseLine({released:1,payments:0,waiting:0}))}/>},
 {id:'status-pending-nothing',group:'status',render:()=><Wallet warnings={<>{pending()}{released(releaseLine({released:0,payments:1,waiting:1}))}</>}/>},
 {id:'status-pending-check-failed',group:'status',render:()=><Wallet warnings={<><section className="stock-warning" role="status"><span>{T.checkFailed}</span><details><summary>{T.details}</summary>{T.journalInvalid}</details></section>{pending(undefined,false)}</>}/>},
 {id:'status-pending-release-failed',group:'status',render:()=><Wallet warnings={<>{pending()}<section className="stock-warning" role="status"><span>{T.releaseFailed}</span><p><button type="button" className="stock-ghost stock-mini">{T.dismiss}</button></p><details><summary>{T.details}</summary>{T.journalInvalid}</details></section></>}/>},
 {id:'status-claim-links',group:'status',render:()=><Wallet side={<div className="stock-col"><section className="stock-card"><h2>{T.claimLinks}</h2><div className="stock-notes"><div><span>25,000 sats</span><span className="wait">{T.unclaimed}</span><div className="stock-actions"><CopyButton value={`https://shielded.mutinynet.arkade.sh/claim#${TXID}`} label={T.copyLink}/><button className="stock-ghost stock-mini">{T.takeBack}</button></div></div></div></section></div>}/>},
 {id:'status-claim-link-error',group:'status',render:()=><Wallet below={<section className="stock-card"><h2>{T.forYou}</h2><section className="stock-warning" role="alert"><span>{T.linkUnread}</span><p><button type="button" className="stock-ghost stock-mini">{T.tryClaim}</button></p><details><summary>{T.details}</summary>{T.noAnswer}</details></section></section>}/>},
 {id:'reach-claim-reading',group:'status',render:()=><Wallet below={<section className="stock-card" tabIndex={-1}><h2>{T.forYou}</h2><p className="stock-muted">Reading the link…</p><button className="stock-ghost stock-mini">{T.dismiss}</button></section>}/>},
 {id:'status-home',group:'status',render:()=><Wallet home={<><Balance sats="1,234"/><Recent/></>}/>},
 {id:'status-pull-ready',group:'status',render:()=><Wallet pull={49}/>},
];
