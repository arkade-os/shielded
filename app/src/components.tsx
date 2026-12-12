import React from 'react';
import {writeWalletClipboard} from './wallet-clipboard.ts';
import type {ActivityNotice} from './shielded-page.ts';

export function Icon({name,size=20,className=''}:{name:string;size?:number;className?:string}) {
 const paths:Record<string,React.ReactNode> = {
 shield:<><path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z"/><path d="m8 12 3 3 5-6"/></>,
 flow:<><circle cx="5" cy="5" r="2"/><circle cx="19" cy="19" r="2"/><path d="M7 5h7a5 5 0 0 1 0 10H10a5 5 0 0 0 0 4h7"/></>,
 layers:<><path d="m12 3 10 5-10 5L2 8l10-5Z"/><path d="m2 12 10 5 10-5M2 16l10 5 10-5"/></>,
 code:<><path d="m8 5-6 7 6 7m8-14 6 7-6 7m-5-16-2 18"/></>,
 eye:<><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></>,
 arrow:<><path d="M4 12h16m-6-6 6 6-6 6"/></>,
 chevron:<path d="m9 5 7 7-7 7"/>,
 check:<path d="m5 12 4 4L19 6"/>,
 bolt:<path d="m13 2-9 12h7l-1 8 10-12h-7l0-8Z"/>,
 lock:<><rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><path d="M12 14v3"/></>,
 plus:<path d="M12 4v16M4 12h16"/>,
 reset:<><path d="M3 9a9 9 0 1 1 0 6M3 3v6h6"/></>,
 clock:<><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>,
 external:<><path d="M14 3h7v7m0-7-11 11M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5"/></>,
 info:<><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/></>,
 copy:<><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></>,
 close:<path d="m6 6 12 12M18 6 6 18"/>,
 bitcoin:<><path d="M7 5h7a3.5 3.5 0 0 1 0 7H9m5 0h1a3.5 3.5 0 0 1 0 7H7M9 5v14m2-17v3m4-3v3m-4 14v3m4-3v3"/></>,
 wallet:<><path d="M20 7V5a2 2 0 0 0-2-2H5a3 3 0 0 0 0 6h15v11H5a3 3 0 0 1-3-3V6"/><path d="M20 11h-6v5h6M16 13.5h.01"/></>,
 test:<><path d="M9 3h6M10 3v6L4 19a1 1 0 0 0 1 2h14a1 1 0 0 0 1-2L14 9V3M8 14h8"/></>,
 download:<><path d="M12 3v12m-4-4 4 4 4-4M4 15v6h16v-6"/></>,
 qr:<><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 20h4v-3"/></>,
 share:<><path d="M12 15V3m-5 5 5-5 5 5"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></>,
 scan:<><path d="M3 8V5a2 2 0 0 1 2-2h3m8 0h3a2 2 0 0 1 2 2v3m0 8v3a2 2 0 0 1-2 2h-3m-8 0H5a2 2 0 0 1-2-2v-3M7 12h10"/></>,
 paste:<><rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4V3h6v1M9 10h6M9 14h4"/></>,
 gear:<><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 0 1-4 0v-.1A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/></>,
 contacts:<><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></>,
 trash:<path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6"/>,
 receive:<path d="M17 7 7 17m0-9v9h9"/>,
 send:<path d="M7 17 17 7M8 7h9v9"/>,
 'eye-off':<><path d="m3 3 18 18M10.6 5.1Q11.3 5 12 5c6 0 10 7 10 7a17 17 0 0 1-3.2 3.9M6.6 6.6C3.9 8.4 2 12 2 12s4 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></>,
 };
 return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>{paths[name]||paths.layers}</svg>
}
export function Hash({value,full=false}:{value?:string;full?:boolean}) { if(!value)return <span className="muted">Awaiting execution</span>;return <code title={value}>{full||value.length<22?value:`${value.slice(0,10)}…${value.slice(-8)}`}</code> }
export function Badge({children,tone='neutral'}:{children:React.ReactNode;tone?:string}) {return <span className={`badge ${tone}`}>{children}</span>}
export function Empty({icon='layers',title,description}:{icon?:string;title:string;description:string}){return <div className="empty-state"><div className="empty-icon"><Icon name={icon} size={23}/></div><strong>{title}</strong><p>{description}</p></div>}
export function CopyButton({value,label}:{value:string;label?:string}) {const[copied,setCopied]=React.useState<''|'copied'|'failed'>('');return <><button type="button" className={label?'stock-ghost stock-mini':'icon-button'} aria-label={label?undefined:'Copy to clipboard'} onClick={async()=>{let result:'copied'|'failed'='copied';try{await writeWalletClipboard(value);}catch{result='failed';}setCopied(result);setTimeout(()=>setCopied(''),1500)}}>{label?(copied==='copied'?'Copied':label):<Icon name={copied==='copied'?'check':'copy'} size={16}/>}</button><span className="visually-hidden" role="status">{copied==='copied'?'Copied':copied==='failed'?'Couldn’t copy. Try again.':''}</span></>}
export const maskAmount=(text:string,hidden:boolean,mask='•••')=>hidden?mask:text;
/** A money-moved toast. The dismiss button carries no handler of its own: its click, from a tap or from the keyboard, bubbles to the surface. */
export function WalletBalanceNotice({notice,masked=false,onDismiss}:{notice:ActivityNotice;masked?:boolean;onDismiss:()=>void}) {
 React.useEffect(()=>{const timer=setTimeout(onDismiss,6000);return()=>clearTimeout(timer);},[notice.id,onDismiss]);
 return <div className="wallet-balance-notice" role="status" aria-live="polite" onClick={onDismiss}>
  <Icon name={notice.received?'download':'share'} size={16}/>
  <span><b className={notice.received?'in':'out'}>{maskAmount(notice.text,masked,`${notice.received?'Received':'Sent'} •••`)}</b>{notice.more>0&&<i>and {notice.more} more</i>}{notice.detail&&<em>{notice.detail}</em>}</span>
  <button type="button" className="icon-button" aria-label="Dismiss"><Icon name="close" size={14}/></button>
 </div>
}
