import {useId,useState,type MouseEvent} from 'react';
import {CopyButton,Icon} from './components.tsx';

export type WalletSecurityView='phrase'|'contacts'|'viewing'|'network'|'details'|'clear';

export function WalletSecurityMenu({canReveal,unsaved=false,saved=false,settled,ready,contacts,balanceHidden=false,onBalanceHidden,native,canClear,onOpen,onAbout,onAboutLink}:{canReveal:boolean;unsaved?:boolean;saved?:boolean;settled:boolean;ready:boolean;contacts:number;balanceHidden?:boolean;onBalanceHidden?:()=>void;native:boolean;canClear:boolean;onOpen:(view:WalletSecurityView)=>void;onAbout:()=>void;onAboutLink?:(event:MouseEvent<HTMLAnchorElement>)=>void}){
 const row=(view:WalletSecurityView,icon:string,title:string,line:string,badge?:string,danger=false)=><button type="button" className={'stock-security-choice'+(danger?' stock-security-danger':'')} data-settings-row={view} onClick={()=>onOpen(view)}><Icon name={icon}/><strong>{title}{badge&&<em className="stock-settings-badge">{badge}</em>}</strong><small>{line}</small><span aria-hidden="true">›</span></button>;
 const about=<><Icon name="info"/><strong>About Shielded</strong><small>How it works, source and build</small><span aria-hidden="true">›</span></>;
 return <>{saved&&<p className="stock-message" role="status">Your recovery phrase is backed up.</p>}<div className="stock-security-menu">
  {canReveal&&row('phrase','lock','Recovery phrase','Back up or view your recovery phrase',unsaved?'Not backed up':undefined)}
  {settled&&row('contacts','contacts','Contacts',contacts?`${contacts} saved`:'Save people you pay')}
  {settled&&row('viewing','eye','Viewing access','Share read-only wallet history')}
  <button type="button" role="switch" aria-checked={balanceHidden} className="stock-security-choice" data-settings-row="hide" onClick={onBalanceHidden}><Icon name="eye-off"/><strong>Hide balance</strong><span className="stock-settings-switch" aria-hidden="true"/></button>
  {row('network','test','Network','Mutinynet · test funds only')}
  {ready&&row('details','layers','Wallet details','Notes and pool activity')}
  {native?<button type="button" className="stock-security-choice" data-settings-row="about" aria-haspopup="dialog" onClick={onAbout}>{about}</button>:<a className="stock-security-choice" data-settings-row="about" href="/" onClick={onAboutLink}>{about}</a>}
  {canClear&&row('clear','trash','Clear wallet','Remove this wallet from this device',undefined,true)}
 </div></>;
}

/** Clearing an unsaved wallet destroys its only copy of the secret, so it waits for a backup or a look at the words. */
export const clearNeedsBackup=(hasSecret:boolean,backedUp:boolean,seen:boolean)=>hasSecret&&!backedUp&&!seen;

/** No timed clipboard clear: the page cannot tell what the clipboard holds later, and overwriting it could destroy something copied since. */
export function WalletPhrase({phrase,onHide,onSaved}:{phrase:string;onHide?:()=>void;onSaved?:()=>void}){
 const [copying,setCopying]=useState(false),[check,setCheck]=useState<{positions:number[];wrong:number[]}>();
 const words=phrase.split(' ');
 if(check)return <WalletPhraseCheck positions={check.positions} wrong={check.wrong} onCheck={answers=>{const wrong=wrongAnswers(phrase,check.positions,answers);if(wrong.length)setCheck({...check,wrong});else onSaved?.();}} onShowAgain={()=>setCheck(undefined)}/>;
 return <><ol className="stock-words">{words.map((word,i)=><li key={i}>{word}</li>)}</ol>{(onSaved||onHide)&&<div className="stock-actions">{onSaved&&<button type="button" onClick={()=>{setCopying(false);setCheck({positions:checkPositions(words.length),wrong:[]});}}>I&apos;ve written it down</button>}{onHide&&<button type="button" className="stock-ghost" onClick={onHide}>Hide</button>}</div>}
  {copying?<div className="stock-phrase-copy"><p className="stock-muted">Other apps on this device can read the clipboard. Paste it somewhere safe, then copy something else.</p><CopyButton value={phrase} label="Copy recovery phrase"/><button type="button" className="stock-ghost stock-mini" onClick={()=>setCopying(false)}>Cancel</button></div>:<button type="button" className="stock-textlink" onClick={()=>setCopying(true)}>Copy instead</button>}</>;
}

const secureRandom=()=>crypto.getRandomValues(new Uint32Array(1))[0]!/2**32;
/** Three distinct 1-based word positions, ascending. */
export function checkPositions(count:number,random:()=>number=secureRandom):number[]{
 const pool=Array.from({length:count},(_,i)=>i+1);
 for(let i=0;i<3;i++){const j=Math.min(count-1,i+Math.floor(random()*(count-i)));[pool[i],pool[j]]=[pool[j]!,pool[i]!];}
 return pool.slice(0,3).sort((a,b)=>a-b);
}
/** Indexes into `positions` whose answer is not that word. */
export function wrongAnswers(phrase:string,positions:number[],answers:string[]):number[]{
 const words=phrase.split(' ');
 return positions.flatMap((position,i)=>(answers[i]??'').trim().toLowerCase()===words[position-1]?[]:[i]);
}
/** Uncontrolled inputs: typed words live only in the form, so they go when it unmounts and a wrong answer clears nothing. */
export function WalletPhraseCheck({positions,wrong=[],onCheck,onShowAgain}:{positions:number[];wrong?:number[];onCheck:(answers:string[])=>void;onShowAgain:()=>void}){
 const id=useId(),names=wrong.map((i,n)=>`${n?'word':'Word'} ${positions[i]}`);
 return <form className="stock-phrase-check" onSubmit={event=>{event.preventDefault();const data=new FormData(event.currentTarget);onCheck(positions.map((_,i)=>String(data.get(`word-${i}`)??'')));}}>
  <p className="stock-muted">Enter these words from your recovery phrase.</p>
  {positions.map((position,i)=><label key={position}>Word {position}<input name={`word-${i}`} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-invalid={wrong.includes(i)||undefined} aria-describedby={wrong.includes(i)?id:undefined}/></label>)}
  {names.length>0&&<p id={id} className="stock-blocked" role="alert">{`${names.length>1?`${names.slice(0,-1).join(', ')} and ${names.at(-1)}`:names[0]} ${names.length>1?'do':'does'} not match.`}</p>}
  <div className="stock-actions"><button type="submit">Check</button>{names.length>0&&<button type="button" className="stock-ghost" onClick={onShowAgain}>Show the phrase again</button>}</div>
 </form>;
}

/** Only a plain 12-word passkey wallet: a handle or device lock is what guards those words, and the secret in memory must not sidestep it. */
export const wordBackupOffered=(error:string,source:'locked'|'passkey'|'secret'|undefined,deviceLock:boolean)=>!!error&&source==='passkey'&&!deviceLock;
const BACKUP_LINE='These 24 words are another way of writing this same wallet. They restore it without the passkey.';

/** The words exist in the page only while `reveal` holds, which every hiding path clears. */
export function WalletPhrasePanel({words,secret,reveal,phrase,error,created,backup=false,onReveal,onHide,onSaved,onBackup}:{words:number;secret:boolean;reveal:boolean;phrase:string;error:string;created:number;backup?:boolean;onReveal:()=>void;onHide:()=>void;onSaved?:()=>void;onBackup?:()=>void}){
 return <><p className="stock-muted">These {words} words restore your pool notes and Arkade keys. Anyone with them can spend your funds. Keep this browser&apos;s data while Lightning swaps or payouts are pending: the phrase alone does not restore every outstanding swap. A fresh browser recovers your Lightning address on its own; direct swaps also need their stored recovery records.</p>
  {secret?(reveal?<WalletPhrase phrase={phrase} onHide={onHide} onSaved={onSaved}/>:<div className="stock-phrase-cover">{backup&&<p className="stock-muted">{BACKUP_LINE}</p>}<p>Make sure no one can see your screen.</p><button type="button" className="stock-ghost" onClick={onReveal}>Reveal recovery phrase</button></div>):<p className="stock-muted">No recovery phrase is available in this browser.</p>}
  {error&&<p className="stock-blocked" role="alert">{error}</p>}
  {error&&onBackup&&<><p className="stock-muted">{BACKUP_LINE}</p><button type="button" className="stock-ghost" onClick={onBackup}>Show a 24-word backup instead</button></>}
  {secret&&<WalletCreatedNotice created={created}/>}</>;
}

export function WalletBackupCard({words,deviceOnly=false,onBackup}:{words:number;deviceOnly?:boolean;onBackup:()=>void}){
 return <section className="stock-card stock-recovery"><h2>Save your recovery phrase</h2><p className="stock-muted">{deviceOnly?'This passkey is saved only on this device. It cannot restore your wallet anywhere else, so back up the recovery phrase now.':`These ${words} words restore your pool notes and Arkade keys. Anyone with them can spend your funds.`}</p><details className="stock-more"><summary>Before you switch devices</summary><p className="stock-muted">Keep this browser&apos;s data until pending Lightning swaps and their payouts have finished. The phrase alone does not restore every outstanding swap.</p></details><div className="stock-actions"><button onClick={onBackup}>Back up now</button></div></section>;
}

export function WalletCreatedNotice({created}:{created:number}){
 if(!created)return null;
 return <p className="stock-muted">Created {new Date(created).toLocaleDateString()}. Keep the date with the words: a restore that has it skips the pool&apos;s older history.</p>;
}
