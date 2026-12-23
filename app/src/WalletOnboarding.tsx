import {Fragment,useCallback,useEffect,useId,useMemo,useReducer,useRef,useState,type ReactNode} from 'react';
import {spirograph,wave} from './guilloche.tsx';
import NativeTorHealth from './NativeTorHealth.tsx';
import {AppUpdateNotice} from './AppUpdates.tsx';
import type {NativeTorHealthState} from './native-tor-monitor.ts';
import {preloadWalletPoseidon} from './wallet-crypto.ts';
import {bindScrollHint} from './wallet-gestures.ts';
import type {PasskeyWordCount} from '../../packages/protocol/src/passkey.ts';
import './wallet-onboarding.css';

export interface WalletOnboardingProps {
 transport:'tor'|'browser';
 setup:boolean;
 busy:boolean;
 opening?:boolean;
 /** The opening waits on something outside (a stopped pool, a read that keeps failing): a still indicator, and any error under Details. */
 stalled?:boolean;
 phase:string;
 error:string;
 phrase:string;
 onPhraseChange:(value:string)=>void;
 onCreate:()=>void;
 onRestore:()=>void;
 onReconnect:()=>void;
 onReload?:()=>void;
 torHealth?:NativeTorHealthState;
 onToggleTor?:()=>void;
 transportBusy?:boolean;
 onCopyDiagnostics?:()=>void|Promise<void>;
 reconnectLabel?:string;
 passkey?:{onCreate:(words:PasskeyWordCount)=>void;onRestore:()=>void};
 passkeyUnavailable?:string;
 pendingSetup?:boolean;
 unlock?:{label:string;gone?:boolean;onUnlock():void;onUsePhrase():void};
 lost?:{detail:string;onErase():void};
 onShowPhrase?:()=>void;
 confirm?:{onConfirm():void;onStartOver():void};
 children?:ReactNode;
}

type PrivacyPanel='tor'|'privacy';
export function walletPrivacyPanel(current:PrivacyPanel|null,action:{panel:PrivacyPanel;open:boolean}):PrivacyPanel|null{
 return action.open?action.panel:current===action.panel?null:current;
}

function ShieldMark({small=false}:{small?:boolean}){
 return <svg width={small?17:27} height={small?20:31} viewBox="0 0 28 32" fill="none" aria-hidden="true"><path d="M14 2 25 6v9c0 7-5 11-11 15C8 26 3 22 3 15V6l11-4Z" stroke="currentColor" strokeWidth="1.4"/><path d="M18.5 11c-2.8-3-8-1.2-8 1.8 0 3.2 7.3 1.5 7.3 5 0 3.3-5.4 4.5-8 1.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>;
}

export function EngravedShield(){
 const id=useId().replace(/:/g,''),shape='M0-115C32-100 62-94 91-91V-13C91 48 49 91 0 121-49 91-91 48-91-13V-91C-62-94-32-100 0-115Z';
 const engraving=useMemo(()=>Array.from({length:24},(_,i)=>wave(23+i*4,5.8,14,i*.29,240)),[]);
 const rosette=useMemo(()=>spirograph(38,11,18,960),[]);
 return <div className="wallet-onboarding-art" aria-hidden="true"><svg viewBox="0 0 360 340" focusable="false">
  <defs>
   <linearGradient id={`${id}-rim`} x1="0" y1="0" x2="1" y2="1"><stop stopColor="#fff0c8"/><stop offset=".25" stopColor="#c29a60"/><stop offset=".5" stopColor="#f3dfb5"/><stop offset=".72" stopColor="#8c6b3e"/><stop offset="1" stopColor="#e0be83"/></linearGradient>
   <linearGradient id={`${id}-face`} x1="0" y1="0" x2=".8" y2="1"><stop stopColor="#2d4b60"/><stop offset=".48" stopColor="#162c40"/><stop offset="1" stopColor="#112234"/></linearGradient>
   <linearGradient id={`${id}-line`} x1="0" y1="0" x2="1" y2="1"><stop stopColor="#d4b77b"/><stop offset=".42" stopColor="#9ab6c8"/><stop offset="1" stopColor="#947e57"/></linearGradient>
   <clipPath id={`${id}-clip`}><path d={shape} transform="scale(.91)"/></clipPath>
   <filter id={`${id}-shadow`} x="-50%" y="-100%" width="200%" height="300%"><feGaussianBlur stdDeviation="11"/></filter>
  </defs>
  <ellipse cx="184" cy="304" rx="87" ry="9" fill="#030b12" opacity=".7" filter={`url(#${id}-shadow)`}/>
  <g className="wallet-onboarding-orbit" fill="none" stroke="#afc4d4"><ellipse cx="180" cy="164" rx="144" ry="144" strokeOpacity=".11"/><ellipse cx="180" cy="164" rx="154" ry="154" strokeOpacity=".15" strokeDasharray="1 9"/><path d="M17 164h12m302 0h12M180 1v12m0 302v12" strokeOpacity=".3"/></g>
  <g transform="translate(177 163) rotate(-9)">
   {Array.from({length:11},(_,i)=><path key={i} d={shape} transform={`translate(${5-i*.45} ${9-i*.8})`} fill="#695235" stroke="#9e7e4e" strokeWidth=".5"/>)}
   <path d={shape} fill={`url(#${id}-rim)`}/>
   <path d={shape} transform="scale(.958)" fill={`url(#${id}-face)`} stroke="#b89b68" strokeWidth=".65"/>
   <path d={shape} transform="scale(.91)" fill="none" stroke="#afc4d4" strokeOpacity=".25" strokeWidth=".6"/>
   <g clipPath={`url(#${id}-clip)`} fill="none" stroke={`url(#${id}-line)`} strokeWidth=".5" opacity=".68">{engraving.map((d,i)=><path key={i} d={d}/>)}<path d={rosette} strokeWidth=".55"/></g>
   <circle r="37" fill="#142a3d" stroke="#d2ae75" strokeWidth=".65"/>
   <circle r="32" fill="none" stroke="#afc4d4" strokeOpacity=".23" strokeWidth=".5"/>
   <path d="M15-14C6-24-16-19-16-7c0 14 31 6 31 21C15 27-7 30-19 17" fill="none" stroke="#f1e5cd" strokeWidth="6" strokeLinecap="round"/>
   <path d="M0-27v7m0 45v7" stroke="#d2ae75" strokeWidth="1.6" strokeLinecap="round"/>
   <path d="M-75-74c25-3 50-10 75-21" fill="none" stroke="#f4e0b5" strokeOpacity=".7" strokeWidth=".7"/>
  </g>
 </svg></div>;
}

export default function WalletOnboarding({transport,setup,busy,opening=false,stalled=false,phase,error,phrase,onPhraseChange,onCreate,onRestore,onReconnect,onReload,torHealth,onToggleTor,transportBusy=false,onCopyDiagnostics,reconnectLabel,passkey,passkeyUnavailable,pendingSetup=false,unlock,lost,onShowPhrase,confirm,children}:WalletOnboardingProps){
 const [restoring,setRestoring]=useState(false),[confirming,setConfirming]=useState(false),[erasing,setErasing]=useState(false),[privacyPanel,changePrivacyPanel]=useReducer(walletPrivacyPanel,null),id=useId();
 const [passkeyWords,setPasskeyWords]=useState<PasskeyWordCount>(12),[passkeyAction,setPasskeyAction]=useState<'create'|'restore'>(),[passkeyStep,setPasskeyStep]=useState(false),[leftOver,setLeftOver]=useState(false);
 const onTorOpenChange=useCallback((open:boolean)=>changePrivacyPanel({panel:'tor',open}),[]);
 const native=transport==='tor',mode=native&&torHealth?torHealth.status.mode??'tor':undefined,direct=mode==='direct',tor=mode==='tor',passkeys=passkey;
 const titleId=`${id}-title`,phraseId=`${id}-phrase`,warningId=`${id}-warning`,errorId=`${id}-error`,privacyId=`${id}-privacy`,passkeyId=`${id}-passkey`,passkeyWarningId=`${id}-passkey-warning`,restoreId=`${id}-restore`;
 const restore=setup&&restoring,confirmView=setup&&!!confirm&&!unlock&&!lost,choosing=setup&&passkeyStep&&!!passkeys&&!restore&&!unlock&&!lost&&!pendingSetup&&!confirmView;
 // The device prompt comes before the connection now, so answering it waits for nothing but a wallet operation.
 const waiting=setup&&native&&torHealth?.status.phase!=='ready',busyNow=busy||transportBusy,disabled=busyNow||waiting;
 // Only after a start has failed: while one is still running, the phase line is the whole answer, also after a refused unlock.
 const offerReconnect=waiting&&(!!error&&!unlock||torHealth?.status.phase==='error');
 useEffect(()=>{preloadWalletPoseidon();},[]);
 const stage=useRef<HTMLElement>(null),heading=useRef<HTMLHeadingElement>(null);
 const step=confirmView?'confirm':restore?'restore':choosing?'passkey':'start',from=useRef(step);
 useEffect(()=>{const was=from.current;from.current=step;if(step==='passkey'||step==='confirm')heading.current?.focus();else if(step==='start'&&was!=='start')(stage.current?.querySelector<HTMLElement>(`[data-opens="${was}"]`)??heading.current)?.focus();},[step]);
 useEffect(()=>{const el=stage.current;return el?bindScrollHint(el,[...el.children]):undefined;},[]);
 return <div className={`wallet-onboarding${restore||choosing||confirmView?' wallet-onboarding-restoring':''}${!setup?' wallet-onboarding-connecting':''}${opening?' wallet-onboarding-opening':''}`} data-view={setup&&(unlock||lost)?(confirming?'replace':unlock?'unlock':erasing?'erase':'lost'):undefined}>
  <header className="wallet-onboarding-header">
   <div className="wallet-onboarding-brand"><ShieldMark/><span>Shielded</span></div>
   <span className="wallet-onboarding-network">Mutinynet</span>
  </header>
  <main ref={stage} className="wallet-onboarding-stage">
   {!restore&&!choosing&&!confirmView&&<EngravedShield/>}
   <section className="wallet-onboarding-content" aria-labelledby={titleId}>
    {(restore||choosing)&&<button className="wallet-onboarding-back" type="button" disabled={busy||transportBusy} onClick={()=>{setRestoring(false);setPasskeyStep(false);}}><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m11.5 5-5 5 5 5M7 10h9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>Back</button>}
    <h1 ref={heading} id={titleId} tabIndex={-1}>{opening?<><span>Opening your</span><span>private wallet.</span></>:choosing||confirmView?<span>Create with a passkey</span>:restore?<><span>Welcome</span><span>back.</span></>:setup&&lost?<><span>Restore your</span><span>wallet.</span></>:setup&&unlock?<><span>Unlock your</span><span>wallet.</span></>:setup?<><span>Your bitcoin.</span><span>Your business.</span></>:busy?(tor?<><span>Taking the</span><span>private route.</span></>:native&&!direct?<><span>Opening</span><span>Shielded.</span></>:<><span>Opening your</span><span>wallet.</span></>):<><span>Let’s reconnect.</span>{tor&&<span>Privately.</span>}</>}</h1>
    <p id={choosing?passkeyWarningId:restore?restoreId:undefined} className="wallet-onboarding-description" role={confirmView?'status':undefined}>{opening?'Shielded is preparing this device and catching up with the private pool. Your keys stay here.':confirmView?'Use your passkey once more to finish.':choosing?'Your passkey becomes the key to this wallet. Anyone who can use it, including through the account it syncs with, can spend from this wallet.':restore?'Your recovery phrase brings your wallet back to this device.':setup&&lost?'This device no longer holds your wallet’s key. Try again, or restore the wallet with your recovery phrase.':setup&&unlock?(native?`Use ${unlock.label} to open this wallet.`:`Use the passkey “${unlock.label}” to open this wallet.`):setup?(native?'Private Bitcoin payments on Arkade. Your keys stay with you.':'Private Bitcoin payments on Arkade. Your keys stay in this browser.'):(tor?'Your wallet connects through Tor before any wallet traffic leaves this device.':direct?'Your wallet connects directly while Tor is off. Your IP address and DNS lookups are exposed.':native?'Your keys stay on this device.':'Your browser connects to the wallet services using its own network connection.')}</p>
    {opening?<p className="wallet-onboarding-phase wallet-onboarding-opening-phase" role="status" aria-live="polite"><span className={'wallet-onboarding-spinner'+(stalled?' is-still':'')} aria-hidden="true"/><span>{phase||'Preparing your private wallet'}</span></p>
     :(!setup||waiting)&&<p className="wallet-onboarding-phase" role="status">{(busy||waiting)&&<span className="wallet-onboarding-spinner" aria-hidden="true"/>}{phase||(native?(direct?'Connecting directly':tor?'Connecting to Tor':'Opening Shielded'):'Opening your wallet')}</p>}
    {error&&(opening&&stalled?<details className="wallet-onboarding-options"><summary>Details</summary>{error}</details>:<p id={errorId} className="wallet-onboarding-error" role="alert">{error}</p>)}
    {onReload&&<div className="wallet-onboarding-actions"><button className="wallet-onboarding-secondary" type="button" onClick={onReload}>Reload</button></div>}
    {opening&&error&&!stalled&&<div className="wallet-onboarding-actions"><button className="wallet-onboarding-primary" type="button" disabled={busy} onClick={onReconnect}>{busy?'Opening…':'Reload wallet'}</button></div>}
    {!opening&&(restore?<form className="wallet-onboarding-restore-form" onSubmit={event=>{event.preventDefault();if(!disabled&&phrase.trim()){setPasskeyAction(undefined);onRestore();}}}>
     <label htmlFor={phraseId}>Recovery phrase</label>
     <textarea id={phraseId} value={phrase} onChange={event=>onPhraseChange(event.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={busyNow} autoFocus rows={4} placeholder="Enter your recovery phrase" aria-invalid={!!error||undefined} aria-describedby={`${restoreId} ${error?`${errorId} ${warningId}`:warningId}`}/>
     <p id={warningId} className="wallet-onboarding-restore-warning">If a Lightning or Bitcoin payment is still in progress, keep the data on the device that started it: the phrase alone can’t finish it.</p>
     <button className="wallet-onboarding-primary" type="submit" disabled={disabled||!phrase.trim()}>{busy&&passkeyAction!=='restore'?'Restoring wallet…':'Restore wallet'}</button>{passkeys&&!pendingSetup&&!unlock&&!lost&&<button className="wallet-onboarding-secondary" type="button" disabled={disabled} onClick={()=>{if(!disabled){setPasskeyAction('restore');passkeys.onRestore();}}}>{busy&&passkeyAction==='restore'?'Waiting for your passkey…':'Restore with a passkey'}</button>}
    </form>:<div className="wallet-onboarding-actions">
     {/* Keyed, so the confirmation replaces the focused button instead of relabelling it for a second Enter. */}
     {setup&&(unlock||lost)?(confirming?<Fragment key="confirm"><p className="wallet-onboarding-description">{`This replaces the ${unlock?'locked':'missing'} wallet on this device. If this is the wallet’s recovery phrase, it restores your balance. Lightning or Bitcoin payments still in progress on this device may need the old data.`}</p><button className="wallet-onboarding-primary" type="button" disabled={disabled} onClick={()=>{if(!disabled){setConfirming(false);setRestoring(true);unlock?.onUsePhrase();}}}>Enter recovery phrase</button><button className="wallet-onboarding-secondary" type="button" disabled={disabled} onClick={()=>setConfirming(false)}>Back</button></Fragment>
      :unlock?<Fragment key="unlock"><button className="wallet-onboarding-primary" type="button" disabled={busyNow} onClick={()=>{if(!busyNow)unlock.onUnlock();}}>{busy?'Unlocking…':native?'Unlock':'Unlock with passkey'}</button><button className="wallet-onboarding-secondary" type="button" autoFocus={unlock.gone} disabled={busyNow} onClick={()=>{if(!busyNow)setConfirming(true);}}>Use recovery phrase instead</button></Fragment>
      :erasing?<Fragment key="erase"><p className="wallet-onboarding-description">Erase this device’s wallet data? Without the recovery phrase this wallet cannot be recovered, and Lightning or Bitcoin payments still in progress on this device are lost.</p><button className="wallet-onboarding-primary" type="button" autoFocus onClick={()=>setErasing(false)}>Keep wallet data</button><button className="wallet-onboarding-secondary" type="button" disabled={busy||transportBusy} onClick={()=>{if(!busy&&!transportBusy){setErasing(false);lost!.onErase();}}}>Erase wallet data</button></Fragment>
      :<Fragment key="lost"><button className="wallet-onboarding-primary" type="button" disabled={busy||transportBusy} onClick={()=>{if(!busy&&!transportBusy)onReconnect();}}>{busy?'Opening…':'Try again'}</button><button className="wallet-onboarding-secondary" type="button" disabled={disabled} onClick={()=>{if(!disabled)setConfirming(true);}}>Restore with recovery phrase</button><button className="wallet-onboarding-secondary" type="button" disabled={busy||transportBusy} onClick={()=>{if(!busy&&!transportBusy)setErasing(true);}}>Erase this device’s wallet data</button><small>{lost!.detail}</small></Fragment>)
     :confirmView&&confirm?<Fragment key="confirm-passkey"><button className="wallet-onboarding-primary" type="button" disabled={disabled} onClick={()=>{if(!disabled)confirm.onConfirm();}}>{busy?'Waiting for your passkey…':'Confirm passkey'}</button><button className="wallet-onboarding-secondary" type="button" disabled={disabled} onClick={()=>{if(!disabled){setPasskeyStep(false);setLeftOver(true);confirm.onStartOver();}}}>Start over</button></Fragment>
     :choosing?<>{passkeys&&<><p className="wallet-onboarding-description">You will be asked for it twice: once to create it, once to check it works.</p>
       <details className="wallet-onboarding-options"><summary>Options</summary><label><input type="checkbox" checked={passkeyWords===24} disabled={disabled} onChange={event=>setPasskeyWords(event.target.checked?24:12)}/>24-word recovery phrase instead of 12</label></details>
       <button className="wallet-onboarding-primary" type="button" aria-describedby={passkeyWarningId} disabled={disabled} onClick={()=>{if(!disabled){setPasskeyAction('create');passkeys.onCreate(passkeyWords);}}}>{busy&&passkeyAction==='create'?'Waiting for your passkey…':'Create with a passkey'}</button></>}</>
     :setup?<>{!pendingSetup&&<button className="wallet-onboarding-primary" type="button" disabled={disabled} onClick={()=>{if(!disabled){setLeftOver(false);setPasskeyAction(undefined);onCreate();}}}>{busy&&!passkeyAction?'Creating wallet…':'Create wallet'}</button>}<button className="wallet-onboarding-secondary" type="button" disabled={busyNow} data-opens="restore" onClick={()=>{if(!busyNow){setLeftOver(false);setRestoring(true);}}}>{pendingSetup?'Finish with recovery phrase':'I already have a wallet'}</button>
      {pendingSetup&&<p className="wallet-onboarding-description">A wallet setup isn’t finished. Finish it with the same passkey or recovery phrase.</p>}
      {passkeys&&pendingSetup&&<div className="wallet-onboarding-passkey" role="group" aria-labelledby={passkeyId}>
       <p id={passkeyId}>Passkey <span>Beta</span></p>
       <button className="wallet-onboarding-secondary" type="button" disabled={disabled} onClick={()=>{if(!disabled){setPasskeyAction('restore');passkeys.onRestore();}}}>{busy&&passkeyAction==='restore'?'Waiting for your passkey…':'Finish passkey setup'}</button>
       <small>Anyone who can use this passkey, including through the account it syncs with, can spend from this wallet.</small>
      </div>}{passkeys&&!pendingSetup&&<p className="wallet-onboarding-passkey-entry"><button className="wallet-onboarding-text" type="button" disabled={busyNow} data-opens="passkey" onClick={()=>{if(!busyNow){setLeftOver(false);setPasskeyStep(true);}}}>Use a passkey instead</button><span className="wallet-onboarding-beta">Beta</span></p>}{leftOver&&<p className="wallet-onboarding-description" role="status">The passkey you just made is not used by a wallet. You can delete it where your passkeys are kept.</p>}{passkeyUnavailable&&<small role="status">{passkeyUnavailable}</small>}</>:<button className="wallet-onboarding-primary" type="button" disabled={busy||transportBusy} onClick={()=>{if(!busy&&!transportBusy)onReconnect();}}>{busy?(native?'Reconnecting…':'Opening…'):reconnectLabel??(native?'Unlock and reconnect':'Reload wallet')}</button>}
    </div>)}
    {onShowPhrase&&!setup&&!unlock&&!lost&&<button className="wallet-onboarding-text" type="button" data-show-phrase="" onClick={onShowPhrase}>Show recovery phrase</button>}
    {!opening&&offerReconnect&&!busyNow&&<button className="wallet-onboarding-secondary" type="button" onClick={onReconnect}>Reconnect</button>}
   </section>
  </main>
  <footer className="wallet-onboarding-footer">
   <div className="app-header-status">{native&&!torHealth?<span className="wallet-onboarding-connection">Starting connection</span>:native?<NativeTorHealth health={torHealth} tone="dark" onToggleTor={onToggleTor} transportBusy={transportBusy} onCopyDiagnostics={onCopyDiagnostics} open={privacyPanel==='tor'} onOpenChange={onTorOpenChange}/>:<span className="wallet-onboarding-connection">Browser connection</span>}<AppUpdateNotice tone="dark"/></div>
   <details className="wallet-onboarding-privacy" open={privacyPanel==='privacy'} onToggle={event=>changePrivacyPanel({panel:'privacy',open:event.currentTarget.open})} onKeyDown={event=>{if(event.key==='Escape'){event.stopPropagation();changePrivacyPanel({panel:'privacy',open:false});event.currentTarget.querySelector('summary')?.focus();}}}><summary aria-controls={privacyId} aria-expanded={privacyPanel==='privacy'} onClick={event=>{event.preventDefault();changePrivacyPanel({panel:'privacy',open:privacyPanel!=='privacy'});}}>About your privacy<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m5 6 3 3 3-3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"/></svg></summary><div className="wallet-onboarding-privacy-menu" id={privacyId} aria-label="About your privacy" role="region" tabIndex={0}><p>{tor?'Wallet traffic uses Tor. Repeated identifiers and timing can still reveal links.':direct?'Tor is off. Your IP address and DNS lookups are exposed. Direct connections have no Tor circuit isolation.':native?'Your connection is still starting.':'This wallet uses your browser’s network connection. It does not start Tor. Your browser and network determine your network privacy.'} Deposits into and withdrawals from the private pool are public.</p></div></details>
  </footer>
  {children}
 </div>;
}
