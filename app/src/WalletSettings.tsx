import {useEffect,useRef,type ReactNode} from 'react';
import {Icon} from './components.tsx';
import type {WalletSecurityView} from './WalletSecurityMenu.tsx';

const TITLE:Record<WalletSecurityView,string>={phrase:'Recovery phrase',contacts:'Contacts',viewing:'Viewing access',network:'Network',details:'Wallet details',clear:'Clear wallet'};

/** Settings as a modal dialog over the wallet, opened and closed the way TxSheet is. `onClose` must be stable: a new one reopens the dialog. */
export default function WalletSettings({view,title='Settings',returnTo,menu,children,onBack,onClose}:{view:WalletSecurityView|null;title?:string;returnTo?:string;menu?:ReactNode;children?:ReactNode;onBack?:()=>void;onClose:()=>void}){
 const layer=useRef<HTMLDialogElement>(null),close=useRef<HTMLButtonElement>(null),from=useRef(view);
 useEffect(()=>{
  const node=layer.current,previous=document.activeElement instanceof HTMLElement?document.activeElement:undefined,gear=returnTo?document.querySelector<HTMLElement>(returnTo):node?.closest('.stock-page')?.querySelector<HTMLElement>('.stock-settings-open');
  // Safari never focuses a tapped button, so the opener may be body.
  const key=(event:KeyboardEvent)=>{if(event.key==='Escape'){event.stopPropagation();event.preventDefault();onClose();}};
  if(node&&!node.open)node.showModal();close.current?.focus();addEventListener('keydown',key,true);
  return()=>{removeEventListener('keydown',key,true);node?.close();(previous&&previous!==document.body&&previous.isConnected?previous:gear)?.focus();};
 },[onClose,returnTo]);
 useEffect(()=>{
  const node=layer.current;
  if(view)node?.querySelector<HTMLElement>('.stock-security-subview h3')?.focus();
  else if(from.current)node?.querySelector<HTMLElement>(`[data-settings-row="${from.current}"]`)?.focus();
  from.current=view;
 },[view]);
 return <dialog ref={layer} className="stock-settings-layer" aria-labelledby="stock-settings-title" data-pull-refresh-ignore="" onCancel={event=>{event.preventDefault();onClose();}} onMouseDown={event=>{if(event.target===event.currentTarget)onClose();}}>
  <section className="stock-card stock-settings">
   <header><h2 id="stock-settings-title">{title}</h2><button ref={close} type="button" className="icon-button" aria-label="Close" onClick={onClose}><Icon name="close" size={18}/></button></header>
   {!view?menu:<div className="stock-security-subview">{onBack&&<><button type="button" className="stock-security-back" onClick={onBack}>← Back</button><h3 tabIndex={-1}>{TITLE[view]}</h3></>}{children}</div>}
  </section>
 </dialog>;
}
