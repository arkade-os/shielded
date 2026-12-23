import {LinkReview,SendResult,SendReview,paymentReview,type PaymentReview} from '../src/SendReview.tsx';
import {SendLimit,invoiceSats} from '../src/SendLimit.tsx';
import {Icon} from '../src/components.tsx';
import {Scanner} from '../src/wallet-qr.tsx';
import {NO_SWAP_LINE,sendLimitFor} from '../src/rollup-client.ts';
import {failedSend} from '../src/shielded-page.ts';
import {ARK,AT,BITCOIN,INVOICE,LONG_NAME,RW,SHIELDED,T,Wallet,copied,invoiceWith,noop,send,type GalleryState} from './parts.tsx';

const NOTES={count:5,largest:90_000n,topThree:184_250n,total:250_000n},SMALL={count:3,largest:1_500n,topThree:3_000n,total:3_000n};
type CombineReason=Parameters<typeof SendLimit>[0]['combineReason'];
const limit=(o:Partial<Parameters<typeof sendLimitFor>[0]>={},combineReason?:CombineReason)=><SendLimit limit={sendLimitFor({kind:'private',free:NOTES,all:NOTES,unchecked:false,privateBrowser:false,lightning:true,unit:'sats',...o})} onCombine={noop} combineReason={combineReason}/>;
const limitForm=(typed:string,o:Partial<Parameters<typeof sendLimitFor>[0]>={},combineReason?:CombineReason)=>send(<form className="stock-send" onSubmit={event=>event.preventDefault()}><div className="stock-amount"><label>{T.amountLabel} (sats)<input name="amount" inputMode="numeric" defaultValue={typed}/></label></div>{limit({amount:typed?BigInt(typed):undefined,...o},combineReason)}</form>);
const FROM_INVOICE=copied(RW,'From the invoice',"placeholder={invoiceCarriesAmount(to)?'From the invoice':undefined}");
const invoiceForm=(o:Partial<Parameters<typeof sendLimitFor>[0]>)=>send(<form className="stock-send" onSubmit={event=>event.preventDefault()}><div className="stock-to"><label>{T.to}<input id="stock-to" defaultValue={INVOICE} autoComplete="off" spellCheck={false}/></label></div><div className="stock-amount"><label>{T.amountLabel} (sats)<input name="amount" inputMode="numeric" defaultValue="" placeholder={FROM_INVOICE}/></label></div>{limit({kind:'invoice',amount:invoiceSats(INVOICE),...o})}</form>);
const lightning=(memo:string)=>paymentReview({railId:'lightning',amount:2100,fee:23,total:2123,meta:{expiresAt:AT/1000}},{to:invoiceWith(memo)});
const privateReview=paymentReview({railId:'shielded',amount:25000,fee:0,total:25000},{to:SHIELDED});
const bitcoinReview=paymentReview({railId:'onchain-swap',amount:25000,fee:182,total:25182,meta:{expiresAt:AT/1000}},{to:BITCOIN});
const review=(r:PaymentReview,o:Partial<Parameters<typeof SendReview>[0]>={})=>send(<SendReview review={r} onSend={noop} onEdit={noop} onReviewAgain={noop} {...o}/>);
const result=(r:PaymentReview,o:Partial<Parameters<typeof SendResult>[0]>={})=>send(<SendResult review={r} onDone={noop} onAnother={noop} onBack={noop} onActivity={noop} {...o}/>);

export const SEND:GalleryState[]=[
 {id:'send-review-private',group:'send',render:()=>review(privateReview)},
 {id:'send-review-bitcoin',group:'send',render:()=>review(bitcoinReview)},
 {id:'send-review-lightning',group:'send',render:()=>review(lightning('Coffee and a pastry at the corner shop'))},
 {id:'send-review-lightning-long-memo',group:'send',render:()=>review(lightning('Invoice 2026-0412 for the December workshop series: three evening sessions on self-custody, including the long walk through backups, passkeys and what to do when a device is lost'))},
 {id:'send-review-expired',group:'send',render:()=>review(lightning('Coffee and a pastry at the corner shop'),{expired:T.expired})},
 {id:'send-review-asset-with-sats',group:'send',render:()=>review(paymentReview({railId:'ark-asset',amount:330,fee:0,total:330},{to:ARK,asset:'1.5 USDT'}))},
 {id:'send-review-asset-only',group:'send',render:()=>review(paymentReview({railId:'shielded',amount:0,fee:0,total:0},{to:SHIELDED,asset:'1.5 USDT'}))},
 {id:'send-review-withdraw-long-address',group:'send',render:()=>review(paymentReview({railId:'shielded-withdraw',amount:1000,fee:0,total:1000},{to:ARK}))},
 {id:'send-review-large-amount',group:'send',render:()=>review(paymentReview({railId:'shielded',amount:2099999997690000,fee:0,total:2099999997690000},{to:SHIELDED,name:()=>LONG_NAME}))},
 {id:'send-review-preparing',group:'send',render:()=>review(privateReview,{busy:true})},
 {id:'send-review-sending',group:'send',render:()=>review(privateReview,{busy:true,started:true})},
 {id:'send-link-review',group:'send',render:()=>send(<LinkReview amount="25,000 sats" onCreate={noop} onEdit={noop}/>)},
 {id:'send-result-sent',group:'send',render:()=>result(paymentReview({railId:'shielded',amount:25000,fee:0,total:25000},{to:SHIELDED,name:()=>LONG_NAME}))},
 {id:'send-result-funded',group:'send',render:()=>result(bitcoinReview,{funded:true})},
 {id:'send-result-not-sent',group:'send',render:()=>result(lightning('Coffee and a pastry at the corner shop'),failedSend(new Error(NO_SWAP_LINE),false))},
 {id:'send-result-unknown-own',group:'send',render:()=>result(privateReview,failedSend(Object.assign(new Error(T.deadline),{code:'outcome-unknown'}),true))},
 {id:'send-result-unknown-other',group:'send',render:()=>result(privateReview,failedSend(new Error(T.noAnswer),true))},
 {id:'send-result-changed',group:'send',render:()=>result(privateReview,failedSend(new Error(T.walletChanged),false))},
 {id:'send-compose-amount',group:'send',render:()=>send(<form className="stock-send" onSubmit={event=>event.preventDefault()}><div className="stock-amount"><button type="button" className="stock-textlink stock-max">{T.max}</button><label>{T.amountLabel} (sats)<input name="amount" inputMode="numeric" defaultValue=""/></label></div>{limit()}</form>)},
 {id:'send-combine-stopped',group:'send',render:()=>limitForm('',{},'stopped')},
 {id:'send-combine-too-few',group:'send',render:()=>limitForm('',{},'too-few-notes')},
 {id:'send-paste-nothing',group:'send',render:()=>send(<form className="stock-send" onSubmit={event=>event.preventDefault()}><div className="stock-to"><label>{T.to}<input id="stock-to" placeholder={T.toPlaceholder} autoComplete="off" spellCheck={false} aria-describedby={T.toError}/></label><button type="button" className="icon-button" aria-label={T.scan}><Icon name="scan"/></button><button type="button" className="icon-button" aria-label={T.paste}><Icon name="paste"/></button></div><p id={T.toError} className="stock-blocked" role="alert">{T.nothingToPaste}</p></form>)},
 {id:'send-paste-too-long',group:'send',render:()=>send(<form className="stock-send" onSubmit={event=>event.preventDefault()}><div className="stock-to"><label>{T.to}<input id="stock-to" placeholder={T.toPlaceholder} autoComplete="off" spellCheck={false} aria-describedby={T.toError}/></label><button type="button" className="icon-button" aria-label={T.scan}><Icon name="scan"/></button><button type="button" className="icon-button" aria-label={T.paste}><Icon name="paste"/></button></div><p id={T.toError} className="stock-blocked" role="alert">{T.tooLong}</p></form>)},
 {id:'send-limit-up-to',group:'send',render:()=>limitForm('',{free:{...NOTES,count:3,total:NOTES.topThree}})},
 {id:'send-limit-held',group:'send',render:()=>limitForm('200000',{all:{count:6,largest:120_000n,topThree:300_000n,total:370_000n}})},
 {id:'send-limit-unchecked',group:'send',render:()=>limitForm('',{unchecked:true})},
 {id:'send-limit-invoice',group:'send',render:()=>limitForm('',{kind:'invoice'})},
 {id:'send-limit-invoice-merge',group:'send',render:()=>limitForm('150000',{kind:'invoice'})},
 {id:'send-limit-bitcoin',group:'send',render:()=>limitForm('',{kind:'bitcoin'})},
 {id:'send-limit-bitcoin-private',group:'send',render:()=>limitForm('',{kind:'bitcoin',privateBrowser:true})},
 {id:'send-limit-arkade',group:'send',render:()=>limitForm('',{kind:'arkade'})},
 {id:'send-limit-invoice-own-amount',group:'send',render:()=>invoiceForm({free:SMALL,all:SMALL})},
 {id:'send-limit-invoice-lightning-off',group:'send',render:()=>invoiceForm({lightning:false})},
 {id:'send-scanner',group:'send',render:()=><Wallet tab="send" sheet overlay={<Scanner onResult={noop} onClose={noop}/>}/>},
];
