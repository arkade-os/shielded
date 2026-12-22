import {useEffect,useRef,useState,type CSSProperties,type KeyboardEvent,type ReactNode} from 'react';
import {CopyButton,Icon} from './components.tsx';
import {writeWalletClipboard} from './wallet-clipboard.ts';
import {QrCode} from './wallet-qr.tsx';
import {GlassRefraction} from './wallet-glass-surface.tsx';
import {bindSwipeGesture} from './wallet-gestures.ts';
import {invoiceInRange,type InvoiceBounds} from './rollup-client.ts';
import {assetAmountError,formatAssetAmount,parseAssetAmount} from './wallet-assets.ts';
import './wallet-receive.css';

export type ReceiveMode='unified'|'shielded'|'arkade'|'bitcoin';
export type ReceivePayload='unified'|'shielded'|'lightning'|'invoice'|'arkade'|'bitcoin';
export type ReceiveAsset={id:string;label:string;unit:string;decimals:number};

type ReceivePortalProps={
 active?:boolean;
 unified?:boolean;
 mode:ReceiveMode;
 payload:ReceivePayload;
 onModeChange:(mode:ReceiveMode)=>void;
 value:string;
 qrValue?:string;
 amount?:string;
 onAmount?:(amount:string)=>void;
 request?:{options:readonly ReceiveAsset[];assetId:string;onAsset:(assetId:string)=>void};
 loading?:string;
 description?:string;
 action?:ReactNode;
 children?:ReactNode;
};

const MODES:[ReceiveMode,string,string][]=[
 ['unified','Unified','flow'],
 ['shielded','Shielded','shield'],
 ['arkade','Arkade','wallet'],
 ['bitcoin','Bitcoin','bitcoin'],
];
const TITLES:Record<ReceivePayload,string>={unified:'Unified address',shielded:'Shielded address',lightning:'Unified address',invoice:'Lightning invoice',arkade:'Arkade address',bitcoin:'Bitcoin address'};
const LABELS:Record<ReceivePayload,string>={unified:'Unified address',shielded:'Shielded address',lightning:'Unified address',invoice:'Lightning invoice',arkade:'Arkade address',bitcoin:'Bitcoin address'};
const short=(value:string)=>value.length>48?`${value.slice(0,20)}…${value.slice(-12)}`:value;

export const receiveAmount=(amount:string):bigint|undefined=>/^[1-9]\d{0,9}$/.test(amount)?BigInt(amount):undefined;
export const SATS_AMOUNT_ERROR='Enter a whole number from 1 to 9,999,999,999 sats, without leading zeros.';
// Grouping only in threes, so a decimal comma ("1,5") is refused rather than read as 15.
export const sendAmount=(text:string)=>{const typed=text.trim();return receiveAmount(/^\d{1,3}([, \u00a0\u202f])\d{3}(?:\1\d{3})*$/.test(typed)?typed.replace(/\D/g,''):typed);};
export function invoiceRequestAmount(amount:string,bounds:InvoiceBounds|undefined):bigint|undefined{
 const sats=receiveAmount(amount);
 return sats!==undefined&&bounds&&invoiceInRange(bounds,sats)?sats:undefined;
}
type InvoiceState={amount:bigint;outcome:string};
/** A lapsed invoice is replaced; a paid or failed one stays shown until the amount is edited. */
export const needsInvoice=(amount:bigint|undefined,invoice:InvoiceState|undefined,tried:bigint|undefined)=>amount!==undefined&&tried!==amount&&(invoice?.amount!==amount||invoice.outcome==='lapsed');
export const keptInvoice=<T extends InvoiceState>(invoice:T|undefined)=>invoice&&(invoice.outcome==='open'||invoice.outcome==='accepted')?invoice:undefined;
export const typedAmount=(amount:string,typedFor:string,assetId:string)=>typedFor===assetId?amount:'';
export function amountQrValue(mode:Exclude<ReceiveMode,'unified'>,value:string,amount:string,asset?:{assetId:string;decimals:number}):string|undefined{
 const key=mode==='shielded'?'shielded':'ark';
 if(asset){
  if(mode==='bitcoin')return undefined;
  const atomic=parseAssetAmount(amount,asset.decimals);
  return value.trim()&&atomic!==undefined?`bitcoin:?${key}=${value}&assetid=${asset.assetId}&amount=${formatAssetAmount(atomic,asset.decimals,false)}`:undefined;
 }
 const sats=receiveAmount(amount);
 if(!value.trim()||sats===undefined)return undefined;
 const btc=(sats/100000000n).toString()+'.'+String(sats%100000000n).padStart(8,'0');
 return mode==='bitcoin'?`bitcoin:${value}?amount=${btc}`:`bitcoin:?${key}=${value}&amount=${btc}`;
}

export function ReceiveQrButton({value,label,disabled=false}:{value:string;label:string;disabled?:boolean}){
 const [copyState,setCopyState]=useState<'idle'|'copying'|'copied'|'failed'>('idle'),busy=useRef(false),live=useRef(true),timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
 useEffect(()=>{live.current=true;return()=>{live.current=false;clearTimeout(timer.current);};},[]);
 const copy=async()=>{
  if(disabled||busy.current)return;
  busy.current=true;setCopyState('copying');
  let result:'copied'|'failed';
  try{await writeWalletClipboard(value);result='copied';}catch{result='failed';}
  busy.current=false;
  if(!live.current)return;
  setCopyState(result);clearTimeout(timer.current);timer.current=setTimeout(()=>{if(live.current)setCopyState('idle');},2000);
 };
 return <div className="receive-qr-control"><button type="button" className="receive-qr-wrap" aria-label={`Copy ${label} from QR code`} title={`Copy ${label}`} disabled={disabled||copyState==='copying'} aria-busy={copyState==='copying'} onClick={copy}><QrCode value={value} label={`QR code for your ${label}`}/></button>{(copyState==='copied'||copyState==='failed')&&<span className={'receive-qr-feedback'+(copyState==='failed'?' is-error':'')} role="status" aria-live="polite">{copyState==='copied'?'Copied':'Couldn’t copy. Try again.'}</span>}</div>;
}

export function ReceivePortal({active=true,unified=true,mode,payload,onModeChange,value,qrValue,amount,onAmount,request,loading,description,action,children}:ReceivePortalProps){
 const [expanded,setExpanded]=useState(false),[amountOpen,setAmountOpen]=useState(false),focusNext=useRef(false);
 const buttons=useRef<(HTMLButtonElement|null)[]>([]);
 const strip=useRef<HTMLDivElement>(null),lens=useRef<HTMLSpanElement>(null);
 const focusIfAsked=(element:HTMLElement|null)=>{if(element&&focusNext.current){focusNext.current=false;element.focus();}};
 const modes=unified?MODES:MODES.slice(1,3);
 const selected=modes.findIndex(([id])=>id===mode);
 const navigation=useRef({selected,onModeChange,modes});navigation.current={selected,onModeChange,modes};
 const canShare=typeof navigator!=='undefined'&&typeof navigator.share==='function';
 const invoice=payload==='invoice';
 const asset=request?.options.find(option=>option.id===request.assetId),unit=asset?.unit??'sats';
 const invalidAmount=!!amount&&(asset?parseAssetAmount(amount,asset.decimals):receiveAmount(amount))===undefined;
 const displayValue=invalidAmount?'':value;
 useEffect(()=>setExpanded(false),[mode,value]);
 useEffect(()=>{
  if(!active||!strip.current)return;
  return bindSwipeGesture(strip.current,direction=>{
   const view=navigation.current,index=view.selected+(direction==='next'?1:-1),next=view.modes[index];
   if(next){view.onModeChange(next[0]);buttons.current[index]?.focus();}
  },{allowButtons:true});
 },[active]);

 const keyTab=(event:KeyboardEvent<HTMLButtonElement>,index:number)=>{
  let next:number;
  if(event.key==='ArrowRight')next=(index+1)%modes.length;
  else if(event.key==='ArrowLeft')next=(index+modes.length-1)%modes.length;
  else if(event.key==='Home')next=0;
  else if(event.key==='End')next=modes.length-1;
  else return;
  event.preventDefault();
  onModeChange(modes[next]![0]);
  buttons.current[next]?.focus();
 };
 return <section className="receive-portal" aria-label="Receive payment">
  <div ref={strip} className="receive-pill wallet-glass-track" style={{'--glass-index':selected,'--glass-count':modes.length} as CSSProperties} role="tablist" aria-label="Receive with">
   <span ref={lens} className="wallet-glass-lens" aria-hidden="true"/>
   {modes.map(([id,label,icon],index)=><button key={id} ref={element=>{buttons.current[index]=element;}} type="button" role="tab" id={`receive-tab-${id}`} aria-selected={mode===id} aria-controls="receive-display" tabIndex={mode===id?0:-1} className={mode===id?'is-selected':''} onClick={()=>onModeChange(id)} onKeyDown={event=>keyTab(event,index)}><Icon name={icon} size={17}/><span>{label}</span></button>)}
  </div>
  <div id="receive-display" className="receive-display" role="tabpanel" aria-labelledby={`receive-tab-${mode}`}>
   <div key={mode} className="receive-stage" tabIndex={-1}>
    <div className="receive-stage-copy"><span className="receive-stage-mark" aria-hidden="true"><Icon name={payload==='invoice'?'bolt':modes[selected]?.[2]??'shield'} size={17}/></span><h2>{TITLES[payload]}</h2></div>
    {displayValue?<ReceiveQrButton key={qrValue??displayValue} value={qrValue??displayValue} label={LABELS[payload].toLowerCase()} disabled={!active}/>
     :<div className="receive-empty" role="status"><Icon name={modes[selected]?.[2]??'shield'} size={34}/><span>{invalidAmount?'Enter a valid amount to show your payment QR.':loading??'Your address will appear here.'}</span></div>}
    {displayValue&&<div className="receive-address"><span>{LABELS[payload]}</span>{short(displayValue)===displayValue?<code>{displayValue}</code>:<button type="button" className="receive-address-value" aria-expanded={expanded} title={expanded?'Show less':invoice?'Show full invoice':'Show full address'} onClick={()=>setExpanded(open=>!open)}><code>{expanded?displayValue:short(displayValue)}</code></button>}</div>}
   </div>
   {!invalidAmount&&description!==undefined&&<p className="receive-description">{description}</p>}
   {displayValue&&<div className="receive-controls"><CopyButton key={displayValue} value={displayValue} label={invoice?'Copy invoice':/^bitcoin:/i.test(displayValue)?'Copy payment link':'Copy address'}/>{canShare&&<button type="button" className="receive-share" onClick={()=>void navigator.share({text:displayValue}).catch(()=>{})}><Icon name="share" size={17}/>Share</button>}</div>}
   {action&&<div className="receive-action">{action}</div>}
  </div>
  {children&&<div className="receive-details">{children}</div>}
  {onAmount&&(amountOpen||amount?<div className="receive-details receive-amount">
   {!!request?.options.length&&<select aria-label="Asset to request" value={request.assetId} onChange={event=>{setAmountOpen(true);request.onAsset(event.target.value);}}><option value="">Bitcoin</option>{request.options.map(option=><option key={option.id} value={option.id}>{option.label}</option>)}</select>}
   <label className="receive-amount-field">Exact amount<input ref={focusIfAsked} inputMode={asset?.decimals?'decimal':'numeric'} aria-label={`Exact amount in ${unit}`} aria-invalid={invalidAmount||undefined} aria-describedby={invalidAmount?'receive-amount-error':undefined} placeholder={`Amount in ${unit}`} value={amount??''} onChange={event=>onAmount(event.target.value)}/></label>
   <span className="receive-amount-unit" aria-hidden="true">{unit}</span>
   <button type="button" className="icon-button receive-amount-remove" aria-label="Remove amount" onClick={()=>{focusNext.current=true;setAmountOpen(false);onAmount('');}}><Icon name="close" size={16}/></button>
   {invalidAmount&&<p id="receive-amount-error" className="receive-amount-error" role="alert">{asset?assetAmountError(asset.decimals,unit):SATS_AMOUNT_ERROR}</p>}
  </div>:<div className="receive-details receive-amount"><button ref={focusIfAsked} type="button" className="receive-amount-toggle" onClick={()=>{focusNext.current=true;setAmountOpen(true);}}>Request an exact amount</button></div>)}
  <GlassRefraction target={lens} active={active} radius={999} bezel={9} strength={14}/>
 </section>;
}
