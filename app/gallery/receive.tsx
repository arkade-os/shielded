import type {ReactNode} from 'react';
import {ReceivePortal} from '../src/wallet-receive.tsx';
import {WalletExpiryReceive} from '../src/wallet-expiry.tsx';
import {WalletActionAnswer} from '../src/wallet-action-answer.tsx';
import {showReceiveDescription} from '../src/receive-view.ts';
import {NO_SWAP_LINE,depositFeeLine,invoiceFeeClause,invoiceQr,lightningAddressQr,lightningMinimumLine,satsText} from '../src/rollup-client.ts';
import {OFFLINE_TEXT} from '../src/shielded-page.ts';
import {bitcoinMinimum} from '../../src/shielded/bitcoin-receive.ts';
import {ARK,BITCOIN,FEE,INVOICE,INVOICE_FEE,INVOICE_PAYS,LN_ADDRESS,RW,SHIELDED,T,Wallet,copied,emptyExpiry,expiredAmounts,expiringSats,mixedExpiry,noop,press,type Expiry,type GalleryState} from './parts.tsx';

const receiveDetails=<details className="stock-more"><summary>{T.receiveDetails}</summary><p className="stock-muted">{depositFeeLine(FEE)}</p><p className="stock-muted">{T.lightningPayout} {lightningMinimumLine(FEE)} {T.lightningAddressService}</p></details>;
const portal=({children,...o}:Partial<Parameters<typeof ReceivePortal>[0]>&Pick<Parameters<typeof ReceivePortal>[0],'mode'|'payload'|'value'|'description'>)=><Wallet tab="receive" sheet><ReceivePortal onModeChange={noop} onAmount={o.mode==='unified'?noop:undefined} {...o}>{o.mode==='unified'?<>{children}{receiveDetails}</>:children}</ReceivePortal></Wallet>;
const restartReceive=<button type="button" className="stock-primary stock-mini">{T.restartReceive}</button>;
const receiverFailure=(message:string,{value='',amount}:{value?:string;amount?:string}={})=>portal({mode:'unified',payload:'lightning',value,qrValue:value?lightningAddressQr(value):undefined,amount,loading:T.receiverUnavailable,description:value?T.unifiedLine:undefined,action:restartReceive,children:<p className="stock-blocked" role="alert">{message}</p>});
const lightningStartWarning=<section className="stock-warning" role="alert"><span>{T.lightningStartFailed}</span><p><button type="button" className="stock-ghost stock-mini">{T.retryLightningStart}</button></p><details><summary>{T.lightningStartDetails}</summary>Failed to fetch</details></section>;

const receiveExpiry=(expiry:Expiry,batchStreams=true)=><WalletExpiryReceive expiry={expiry} batchStreams={batchStreams} renewDisabled={false} onRenew={noop}/>;
const arkadeReceive=(children:ReactNode,after?:ReactNode)=><Wallet tab="receive" sheet><ReceivePortal onModeChange={noop} mode="arkade" payload="arkade" value={ARK} description={T.arkadeLine}>{children}</ReceivePortal>{after}</Wallet>;
const shieldAgain=(answer?:ReactNode,{amount='48,000 sats',asset=false}:{amount?:string;asset?:boolean}={})=><div className="stock-address"><small>{T.backOn}{asset&&' · Arkade asset · Unverified'}</small><b>{amount}</b><p className="stock-muted">{asset?T.assetStayOn:T.stayOn}</p><button className="stock-ghost stock-mini">{T.shieldAgain}</button>{answer}</div>;
const openFees=press('.receive-portal .stock-more summary','Fees & test funds');
const reopenLine=copied(RW,'After paying, open this wallet within a few days to move the money into your private balance. Until then the deposit is renewed for you, for up to ')+satsText(100)+copied(RW,' each time.');
const bitcoinLine=copied(RW,'Use once on Mutinynet. Minimum ')+satsText(bitcoinMinimum(FEE))+copied(RW,'. Up to ')+satsText(100)+copied(RW,' is taken to move the deposit in. ')+reopenLine;
const bitcoinAction=copied(RW,'New Bitcoin address'),bitcoinDetails=copied(RW,'Privacy and fees'),bitcoinPrivacy=copied(RW,'The Bitcoin address, amount and timing are public. The executor can link this deposit to its Arkade payout. After confirmation, open this wallet to move the payout into the private pool.');
const bitcoinWaiting=copied(RW,'Registering a fresh address…'),bitcoinIntro=copied(RW,'A fresh address for one Bitcoin payment.');
const bitcoinNoAddress=copied('app/src/receive-view.ts','No Bitcoin address to show.'),bitcoinRefused=copied('app/src/bitcoin-receive.ts','Couldn’t set up a new Bitcoin address.'),bitcoinRetry=copied(RW,'Try again','>Try again</button>');
const bitcoinTooSmall=copied(RW,'Request at least ')+satsText(bitcoinMinimum(FEE))+'.',bitcoinDetected=copied(RW,'Payment detected',"'Payment detected'"),bitcoinDetectedLine=copied(RW,'Keep this wallet open. The money moves into your private balance once the payment is confirmed.');
const swapFailed=copied(RW,'The swap ','`The swap ${i.outcome')+copied(RW,'failed',"'needs recovery':'failed'")+'.';
function invoicePortal(invoiceStatus:Parameters<typeof showReceiveDescription>[1],loading:string){
 const description=showReceiveDescription('invoice',invoiceStatus)?T.exactInvoice:undefined;
 return portal({mode:'unified',payload:'invoice',amount:'2100',value:'',loading,description});
}

export const RECEIVE:GalleryState[]=[
 {id:'receive-unified',group:'receive',render:()=>portal({mode:'unified',payload:'lightning',value:LN_ADDRESS,qrValue:lightningAddressQr(LN_ADDRESS),description:T.unifiedLine})},
 {id:'receive-unified-receiver-failed',group:'receive',render:()=>receiverFailure(OFFLINE_TEXT)},
 {id:'receive-unified-receiver-stalled',group:'receive',render:()=>receiverFailure(T.receiveStalled+T.restartInstruction)},
 {id:'receive-unified-saved-receiver-stalled',group:'receive',render:()=>receiverFailure(T.activationStalled+T.restartInstruction,{value:LN_ADDRESS})},
 {id:'receive-unified-receiver-stalled-invalid-amount',group:'receive',render:()=>receiverFailure(T.activationStalled+T.restartInstruction,{value:LN_ADDRESS,amount:'0'})},
 {id:'receive-unified-startup-failed',group:'receive',render:()=>portal({mode:'unified',payload:'lightning',value:LN_ADDRESS,qrValue:lightningAddressQr(LN_ADDRESS),description:T.unifiedLine,children:lightningStartWarning})},
 {id:'receive-shielded',group:'receive',render:()=>portal({mode:'shielded',payload:'shielded',value:SHIELDED,description:T.shieldedLine})},
 {id:'receive-arkade',group:'receive',render:()=>portal({mode:'arkade',payload:'arkade',value:ARK,description:T.arkadeLine})},
 {id:'receive-bitcoin',group:'receive',render:()=>portal({mode:'bitcoin',payload:'bitcoin',value:BITCOIN,onAmount:noop,description:bitcoinLine,
  action:<button type="button" className="stock-ghost stock-mini">{bitcoinAction}</button>,
  children:<details className="stock-more"><summary>{bitcoinDetails}</summary><p className="stock-muted">{bitcoinPrivacy} {depositFeeLine(FEE)}</p></details>})},
 {id:'receive-bitcoin-starting',group:'receive',render:()=>portal({mode:'bitcoin',payload:'bitcoin',value:'',onAmount:noop,loading:bitcoinWaiting,description:bitcoinIntro})},
 {id:'receive-bitcoin-start-failed',group:'receive',render:()=>portal({mode:'bitcoin',payload:'bitcoin',value:'',onAmount:noop,loading:bitcoinNoAddress,description:undefined,children:lightningStartWarning})},
 {id:'receive-bitcoin-stalled',group:'receive',render:()=>portal({mode:'bitcoin',payload:'bitcoin',value:'',onAmount:noop,loading:bitcoinNoAddress,description:undefined,action:restartReceive,children:<p className="stock-blocked" role="alert">{T.receiveStalled+T.restartInstruction}</p>})},
 {id:'receive-bitcoin-refused',group:'receive',render:()=>portal({mode:'bitcoin',payload:'bitcoin',value:'',onAmount:noop,loading:bitcoinRefused,description:undefined,action:<button type="button" className="stock-primary stock-mini">{bitcoinRetry}</button>,children:<details className="stock-more"><summary>{T.details}</summary>executor runs on bitcoin</details>})},
 {id:'receive-bitcoin-too-small',group:'receive',render:()=>portal({mode:'bitcoin',payload:'bitcoin',value:'',amount:'400',onAmount:noop,loading:bitcoinTooSmall,description:undefined})},
 {id:'receive-bitcoin-detected',group:'receive',render:()=>portal({mode:'bitcoin',payload:'bitcoin',value:'',onAmount:noop,loading:bitcoinDetected,description:bitcoinDetectedLine,action:<button type="button" className="stock-ghost stock-mini">{bitcoinAction}</button>})},
 {id:'receive-arkade-details',group:'receive',render:()=>arkadeReceive(receiveExpiry(mixedExpiry),shieldAgain())},
 {id:'receive-shield-busy',group:'receive',render:()=>arkadeReceive(receiveExpiry(undefined),shieldAgain(<WalletActionAnswer action="shield" reason="busy"/>))},
 {id:'receive-shield-near-expiry',group:'receive',render:()=>arkadeReceive(receiveExpiry(undefined),shieldAgain(<WalletActionAnswer action="shield" reason="near-expiry"/>))},
 {id:'receive-shield-below-minimum',group:'receive',render:()=>arkadeReceive(receiveExpiry(undefined),shieldAgain(<WalletActionAnswer action="shield" reason="below-minimum"/>,{amount:'500 sats'}))},
 {id:'receive-shield-already-moving',group:'receive',render:()=>arkadeReceive(receiveExpiry(undefined),shieldAgain(<WalletActionAnswer action="shield" reason="already-moving"/>))},
 {id:'receive-shield-unlisted-asset',group:'receive',render:()=>arkadeReceive(receiveExpiry(undefined),shieldAgain(<WalletActionAnswer action="shield" reason="unlisted-asset"/>,{asset:true,amount:'1.5 units'}))},
 {id:'receive-shield-mixed-assets',group:'receive',render:()=>arkadeReceive(receiveExpiry(undefined),shieldAgain(<WalletActionAnswer action="shield" reason="mixed-assets"/>,{asset:true,amount:'1.5 units'}))},
 {id:'receive-arkade-expired',group:'receive',render:()=>portal({mode:'arkade',payload:'arkade',value:ARK,description:T.arkadeLine,children:receiveExpiry({expiring:0,...expiredAmounts})}),play:[openFees]},
 {id:'receive-arkade-expiring',group:'receive',render:()=>portal({mode:'arkade',payload:'arkade',value:ARK,description:T.arkadeLine,children:receiveExpiry(expiringSats)}),play:[openFees]},
 {id:'receive-renew-busy',group:'receive',render:()=>arkadeReceive(<>{receiveExpiry(expiringSats)}<WalletActionAnswer action="renew" reason="busy" onDismiss={noop}/></>),play:[openFees]},
 {id:'receive-arkade-private',group:'receive',render:()=>portal({mode:'arkade',payload:'arkade',value:ARK,description:T.arkadeLine,children:receiveExpiry(mixedExpiry,false)}),play:[openFees,press('.receive-portal .stock-more summary','How to turn it off')]},
 {id:'receive-invoice-waiting',group:'receive',render:()=>portal({mode:'unified',payload:'invoice',amount:String(INVOICE_PAYS-INVOICE_FEE),value:INVOICE,qrValue:invoiceQr(INVOICE),description:`${T.waitingFor}${INVOICE_PAYS.toLocaleString('en-US')}${T.serviceKeeps}${INVOICE_FEE}${T.satsWord}${invoiceFeeClause(FEE,INVOICE_PAYS,INVOICE_FEE)}.`})},
 {id:'receive-invoice-paid',group:'receive',render:()=>invoicePortal('funding',T.paid)},
 {id:'receive-invoice-received',group:'receive',render:()=>invoicePortal('claimed',T.received)},
 {id:'receive-invoice-limits-failed',group:'receive',render:()=>portal({mode:'unified',payload:'invoice',amount:'2100',value:'',loading:T.noShow,description:T.exactInvoice,children:<section className="stock-warning" role="alert"><span>{T.limitsOff}</span><p><button type="button" className="stock-ghost stock-mini">{T.retryLimits}</button></p><details><summary>{T.details}</summary>{T.limitsMissing}</details></section>})},
 {id:'receive-invoice-no-swap',group:'receive',render:()=>portal({mode:'unified',payload:'invoice',amount:'2100',value:'',loading:T.noInvoice,description:T.exactInvoice,children:<p className="stock-blocked" role="alert">{NO_SWAP_LINE}</p>})},
 {id:'receive-invoice-failed',group:'receive',render:()=>portal({mode:'unified',payload:'invoice',amount:'2100',value:'',loading:T.noInvoice,description:T.exactInvoice,children:<section className="stock-warning" role="alert"><span>{T.invoiceFailed}</span><p><button type="button" className="stock-ghost stock-mini">{T.retryInvoice}</button></p><details><summary>{T.details}</summary>Failed to fetch</details></section>})},
 {id:'receive-loading',group:'receive',render:()=>portal({mode:'shielded',payload:'shielded',value:'',loading:T.shieldedLoading,description:T.shieldedLine})},
 {id:'receive-invoice-paid-outcome',group:'receive',render:()=>invoicePortal('funded',T.paid)},
 {id:'receive-invoice-swap-failed',group:'receive',render:()=>invoicePortal('failed',swapFailed)},
 {id:'receive-invoice-startup-failed',group:'receive',render:()=>portal({mode:'unified',payload:'invoice',amount:'2100',value:'',loading:T.noStartupInvoice,description:undefined,children:lightningStartWarning})},
 {id:'reach-invoice-retrying',group:'receive',render:()=>portal({mode:'unified',payload:'invoice',amount:'2100',value:'',loading:T.invoiceChecking,description:T.exactInvoice})},
];
