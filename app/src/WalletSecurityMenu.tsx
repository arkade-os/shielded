import {useState,type MouseEvent} from 'react';
import {CopyButton,Icon} from './components.tsx';

export type WalletSecurityView='phrase'|'contacts'|'viewing'|'network'|'details'|'clear';

export function WalletSecurityMenu({canReveal,unsaved=false,settled,ready,contacts,balanceHidden=false,onBalanceHidden,native,canClear,onOpen,onAbout,onAboutLink}:{canReveal:boolean;unsaved?:boolean;settled:boolean;ready:boolean;contacts:number;balanceHidden?:boolean;onBalanceHidden?:()=>void;native:boolean;canClear:boolean;onOpen:(view:WalletSecurityView)=>void;onAbout:()=>void;onAboutLink?:(event:MouseEvent<HTMLAnchorElement>)=>void}){
 const row=(view:WalletSecurityView,icon:string,title:string,line:string,badge?:string,danger=false)=><button type="button" className={'stock-security-choice'+(danger?' stock-security-danger':'')} data-settings-row={view} onClick={()=>onOpen(view)}><Icon name={icon}/><strong>{title}{badge&&<em className="stock-settings-badge">{badge}</em>}</strong><small>{line}</small><span aria-hidden="true">›</span></button>;
 const about=<><Icon name="info"/><strong>About Shielded</strong><small>How it works, source and build</small><span aria-hidden="true">›</span></>;
 return <div className="stock-security-menu">
  {canReveal&&row('phrase','lock','Recovery phrase','Back up or view your recovery phrase',unsaved?'Not backed up':undefined)}
  {settled&&row('contacts','contacts','Contacts',contacts?`${contacts} saved`:'Save people you pay')}
  {settled&&row('viewing','eye','Viewing access','Share read-only wallet history')}
  <button type="button" role="switch" aria-checked={balanceHidden} className="stock-security-choice" data-settings-row="hide" onClick={onBalanceHidden}><Icon name="eye-off"/><strong>Hide balance</strong><span className="stock-settings-switch" aria-hidden="true"/></button>
  {row('network','test','Network','Mutinynet · test funds only')}
  {ready&&row('details','layers','Wallet details','Notes and pool activity')}
  {native?<button type="button" className="stock-security-choice" data-settings-row="about" aria-haspopup="dialog" onClick={onAbout}>{about}</button>:<a className="stock-security-choice" data-settings-row="about" href="/" onClick={onAboutLink}>{about}</a>}
  {canClear&&row('clear','trash','Clear wallet','Remove this wallet from this device',undefined,true)}
 </div>;
}

/** Clearing an unsaved wallet destroys its only copy of the secret, so it waits for a backup or a look at the words. */
export const clearNeedsBackup=(secret:string,backedUp:boolean,seen:boolean)=>!!secret&&!backedUp&&!seen;

/** No timed clipboard clear: the page cannot tell what the clipboard holds later, and overwriting it could destroy something copied since. */
export function WalletPhrase({phrase,onHide}:{phrase:string;onHide?:()=>void}){
 const [copying,setCopying]=useState(false);
 return <><ol className="stock-words">{phrase.split(' ').map((word,i)=><li key={i}>{word}</li>)}</ol>{onHide&&<div className="stock-actions"><button type="button" className="stock-ghost" onClick={onHide}>Hide</button></div>}
  {copying?<div className="stock-phrase-copy"><p className="stock-muted">Other apps on this device can read the clipboard. Paste it somewhere safe, then copy something else.</p><CopyButton value={phrase} label="Copy recovery phrase"/><button type="button" className="stock-ghost stock-mini" onClick={()=>setCopying(false)}>Cancel</button></div>:<button type="button" className="stock-textlink" onClick={()=>setCopying(true)}>Copy instead</button>}</>;
}

/** The words exist in the page only while `reveal` holds, which every hiding path clears. */
export function WalletPhrasePanel({words,secret,reveal,phrase,error,created,onReveal,onHide}:{words:number;secret:boolean;reveal:boolean;phrase:string;error:string;created:number;onReveal:()=>void;onHide:()=>void}){
 return <><p className="stock-muted">These {words} words restore your pool notes and Arkade keys. Anyone with them can spend your funds. Keep this browser&apos;s data while Lightning swaps or payouts are pending: the phrase alone does not restore every outstanding swap. A fresh browser recovers your Lightning address on its own; direct swaps also need their stored recovery records.</p>
  {secret?(reveal?<WalletPhrase phrase={phrase} onHide={onHide}/>:<div className="stock-phrase-cover"><p>Make sure no one can see your screen.</p><button type="button" className="stock-ghost" onClick={onReveal}>Reveal recovery phrase</button></div>):<p className="stock-muted">No recovery phrase is available in this browser.</p>}
  {error&&<p className="stock-blocked" role="alert">{error}</p>}
  {secret&&<WalletCreatedNotice created={created}/>}</>;
}

export function WalletBackupCard({words,onReveal,onSaved}:{words:number;onReveal:()=>void;onSaved:()=>void}){
 return <section className="stock-card stock-recovery"><h2>Save your recovery phrase</h2><p className="stock-muted">{`These ${words} words restore your pool notes and Arkade keys. Anyone with them can spend your funds.`}</p><details className="stock-more"><summary>Before you switch devices</summary><p className="stock-muted">Keep this browser&apos;s data until pending Lightning swaps and their payouts have finished. The phrase alone does not restore every outstanding swap.</p></details><div className="stock-actions"><button onClick={onReveal}>Show phrase</button><button className="stock-ghost" onClick={onSaved}>I saved it</button></div></section>;
}

export function WalletCreatedNotice({created}:{created:number}){
 if(!created)return null;
 return <p className="stock-muted">Created {new Date(created).toLocaleDateString()}. Keep the date with the words: a restore that has it skips the pool&apos;s older history.</p>;
}
