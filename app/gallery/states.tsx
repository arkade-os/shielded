import type {CSSProperties,ReactElement,ReactNode} from 'react';
import {bech32,bech32m} from '@scure/base';
import WalletOnboarding from '../src/WalletOnboarding.tsx';
import WalletSettings from '../src/WalletSettings.tsx';
import WalletSyncStatus,{ActivityEmpty,ReadFailure} from '../src/WalletSyncStatus.tsx';
import NativeTorHealth from '../src/NativeTorHealth.tsx';
import NativeConnectionWarning from '../src/NativeConnectionWarning.tsx';
import PasskeyFallbackSheet,{deviceLockName} from '../src/PasskeyFallbackSheet.tsx';
import {NativeUpdateLink} from '../src/AppUpdates.tsx';
import {WalletBackupCard,WalletPhrasePanel,WalletSecurityMenu} from '../src/WalletSecurityMenu.tsx';
import {LinkReview,SendResult,SendReview,paymentReview,type PaymentReview} from '../src/SendReview.tsx';
import {SendLimit,invoiceSats} from '../src/SendLimit.tsx';
import {ContactPicker,ContactsCard,SaveContactOffer} from '../src/WalletContacts.tsx';
import {ReceivePortal} from '../src/wallet-receive.tsx';
import {WalletExpiryNotice,WalletExpiryReceive} from '../src/wallet-expiry.tsx';
import {WalletActionAnswer} from '../src/wallet-action-answer.tsx';
import {WalletFeePause,feePauseKey} from '../src/wallet-fee.tsx';
import {showReceiveDescription} from '../src/receive-view.ts';
import {LightningRecoveryQuote} from '../src/lightning-recovery.tsx';
import {TxSheet,type TxSource,type TxView} from '../src/tx-details.tsx';
import {WalletBrand} from '../src/WalletHeaderActions.tsx';
import {CopyButton,Icon,WalletBalanceNotice} from '../src/components.tsx';
import {Soundbar,soundbarItem,useMedia} from '../src/wallet-soundbar.tsx';
import {walletSyncProgressLabel} from '../src/wallet-opening-progress.ts';
import {INVOICES_OFF,NO_SWAP_LINE,depositFeeLine,invoiceFeeClause,invoiceQr,lightningAddressQr,lightningMinimumLine,releaseLine,satsText,sendLimitFor} from '../src/rollup-client.ts';
import {bitcoinMinimum} from '../../src/shielded/bitcoin-receive.ts';
import {OFFLINE_TEXT,OPEN_RETRY_LINE,pageBusyText,WALLET_EXISTS,earlyPhraseOffered,failedSend,passkeyNextStep,passkeyUserName,poolWaitLine} from '../src/shielded-page.ts';
import {DUST} from '../../src/shielded/pool.ts';
import {coinExpiry} from '../../src/shielded/wallet.ts';
import {nativePhase} from '../src/native-open.ts';
import type {NativeTorHealthState} from '../src/native-tor-monitor.ts';
import type {SheetState} from '../src/shielded-page.ts';

export interface GalleryState {id:string;group:string;render:()=>ReactElement;play?:((root:HTMLElement)=>Promise<void>|void)[]}

/** Strings and wrapper words that exist only as literals in another file; tests/gallery.test.ts checks each still is, inside `pin` where a bare word would match anywhere. */
export const COPIED:[file:string,text:string,pin:string][]=[];
const copied=(file:string,text:string,pin=text)=>{COPIED.push([file,text,pin]);return text;};
const RW='app/src/RollupWallet.tsx';
/** The opening tags `Wallet` and its cards copy, as they stand in RollupWallet.tsx, so a renamed or reordered class there fails the gallery test. */
export const MARKUP:string[]=[
 "className={'stock-page'+(docked?' has-dock':'')+(docked&&sheetOpen?' has-sheet':'')+(docked&&sheetOpen&&tab==='activity'?' has-activity':'')}>",
 "{notice&&<WalletBalanceNotice notice={notice} masked={balanceHidden} onDismiss={dismissNotice}/>}<div className=\"wallet-glass-field\" aria-hidden=\"true\">",
 "<main className=\"stock-shell\"><header className=\"stock-header\"><h1 className=\"visually-hidden\">Shielded wallet</h1>",
 "<div className=\"app-header-status\">{headerControls}<AppUpdateNotice/><button type=\"button\" className=\"stock-settings-open\"",
 "<details className=\"stock-warning stock-network\">",
 "<section className=\"stock-card stock-balance\">",
 "<div className=\"stock-balance-main\" style={{'--balance-characters':maskAmount(sats(balance),balanceHidden,'•••••').length} as CSSProperties}><div className=\"stock-balance-head\"><small>Your private balance</small><button type=\"button\" className=\"stock-balance-eye\"",
 "<section className=\"stock-card stock-history stock-history-preview\"><div className=\"stock-recent-head\">",
 "<nav ref={mainTabsNode} className=\"stock-tabs stock-main-tabs wallet-glass-track\"",
 "<div className=\"stock-grid\"><div className=\"stock-col\">",
 "id=\"stock-panel\" className={'stock-card stock-panel'+(docked&&sheetOpen?' is-open':'')+(docked&&tab==='activity'?' is-activity':'')+(docked&&tab==='receive'?' is-receive':'')+(docked&&tab==='send'?' is-send':'')}",
 "<div className=\"stock-panel-head\"><h2 id=\"stock-panel-title\" data-sheet-page=\"\">",
 "<span className=\"stock-grabber\" aria-hidden=\"true\"/><button type=\"button\" aria-label=\"Close\"",
 "className=\"stock-panel-body\" data-sheet-page=\"\">",
 "<section className=\"stock-card stock-history stock-history-full\">{!docked&&<h2>Activity</h2>}",
 "{tab==='receive'?<div className=\"stock-receive\">",
 "className={'stock-panel-peek is-'+side} data-sheet-page={side} aria-hidden=\"true\"",
 "<div className=\"stock-backdrop\" aria-hidden=\"true\"",
 "className={'stock-dock wallet-glass-track'+(sheetOpen?'':' is-home')}",
 "<div className=\"stock-col\"><section className=\"stock-card\"><h2>Your claim links</h2><div className=\"stock-notes\">",
];
const WAITING="`Waiting for a payment of ${sats(i.pays)} sats. The Lightning service keeps ${satsText(i.fee)}${invoiceFeeClause(fee,i.pays,i.fee)}.`";
const T={wallet:copied(RW,'Shielded wallet',"<h1 className=\"visually-hidden\">Shielded wallet</h1>"),settings:copied(RW,'Settings',"aria-label=\"Settings\""),network:copied(RW,'Mutinynet',"<strong>Mutinynet</strong>"),test:copied(RW,'Test funds only.',"<span>Test funds only.</span>"),networkNote:copied(RW,'The proving keys come from a small testnet ceremony: one contribution per circuit, sealed by a Bitcoin beacon. Payments inside the pool hide their amount, sender and recipient; deposits and withdrawals show their amounts.'),sections:copied(RW,'Wallet sections',"aria-label=\"Wallet sections\""),navigation:copied(RW,'Wallet navigation',"aria-label=\"Wallet navigation\""),close:copied(RW,'Close',"<button type=\"button\" aria-label=\"Close\" onClick={()=>setSheetOpen(false)}>"),
 balance:copied(RW,'Your private balance'),hide:copied(RW,'Hide balance',"aria-label=\"Hide balance\""),recent:copied(RW,'Recent activity',"<h2>Recent activity</h2>"),seeAll:copied(RW,'See all',">See all</button>"),noPayments:copied(RW,'No payments yet.'),receive:copied(RW,'Receive',">Receive</button>"),activity:copied(RW,'Activity',"{!docked&&<h2>Activity</h2>}"),firstPayment:copied(RW,'Receive your first payment'),
 couldNotOpen:copied(RW,'Wallet could not open'),phrase:copied(RW,'Recovery phrase',"title=\"Recovery phrase\""),where:copied(RW,'Where',"<dt>Where</dt>"),status:copied(RW,'Status',"<dt>Status</dt>"),payoutPublic:copied(RW,'The payout is public until it enters the pool.'),waitingToShield:copied(RW,'Received; waiting to shield'),
 to:copied(RW,'To',"<label>To<input"),toPlaceholder:copied(RW,'Address or invoice'),scan:copied(RW,'Scan a payment code',"aria-label=\"Scan a payment code\""),paste:copied(RW,'Paste',"aria-label=\"Paste\""),amount:copied(RW,'Amount',"[['Amount',amount]"),time:copied(RW,'Time',"['Time',when(item.createdAt)]"),
 unifiedLine:copied(RW,'Any Lightning wallet can pay this address.'),shieldedLine:copied(RW,'Share this for direct private payments inside the pool.'),arkadeLine:copied(RW,'Eligible deposits move into your private balance while this wallet is open.'),shieldedLoading:copied(RW,'Preparing your shielded address…'),
 expired:copied('app/src/shielded-page.ts','The fee and total have expired. Review again for current ones.'),deadline:copied('src/shielded/pool.ts','The pool has not confirmed this yet. It may still go through: check Activity before you try again.'),noAnswer:copied('src/shielded/pool.ts','The pool did not answer (network error).'),walletChanged:copied(RW,'Something changed after you reviewed this payment. Review it again.'),nothingToPaste:copied(RW,'Nothing to paste.',"setCodeError('Nothing to paste.')"),tooLong:copied(RW,'That text is too long to be an address or an invoice.'),toError:copied(RW,'stock-to-error','{codeError&&<p id="stock-to-error" className="stock-blocked" role="alert">{codeError}</p>}'),
 settled:copied(RW,'Settled',"item.settled?'Settled':'Preconfirmed'"),preconfirmed:copied(RW,'Preconfirmed',"item.settled?'Settled':'Preconfirmed'"),funding:copied(RW,'Arkade funding'),
 max:copied(RW,'Max',">Max</button>"),amountLabel:copied(RW,'Amount',"<label>Amount ({unit})"),
 viewKey:copied(RW,'View key · read only'),showView:copied(RW,'Show view key',">Show view key</button>"),fullKey:copied(RW,'Full viewing key · sees spends'),showFull:copied(RW,'Show full viewing key',">Show full viewing key</button>"),
 pendingTitle:copied(RW,'Some payments aren’t confirmed yet','<strong>Some payments aren’t confirmed yet</strong>'),pending:copied(RW,'The money they used stays set aside until the wallet can tell whether they went through.'),checking:copied(RW,' It checks about every minute.'),stopWaiting:copied(RW,'Stop waiting','>Stop waiting</button></p>)}'),keepWaiting:copied(RW,'Keep waiting','>Keep waiting</button>'),
 stopConfirm:copied(RW,'This stops waiting for shieldings sent more than 15 minutes ago. A coin can be shielded only once, so nothing is paid twice. Payments stay set aside.'),checkFailed:copied(RW,'The wallet can’t check its unconfirmed payments.'),releaseFailed:copied(RW,'Couldn’t stop waiting. Nothing changed.'),journalInvalid:copied('src/native/mutations.ts','The native payment journal is invalid; funds remain reserved.'),details:copied(RW,'Details','<details><summary>Details</summary>{journalError}</details>'),dismiss:copied(RW,'Dismiss',">Dismiss</button></p></section>}"),
 backOn:copied(RW,'BACK ON ARKADE FROM THE POOL',"<small>BACK ON ARKADE FROM THE POOL</small>"),stayOn:copied(RW,'These sats are outside your private balance until you move them back.'),assetStayOn:copied(RW,'These units are outside your private balance until you move them back.'),shieldAgain:copied(RW,'Shield again',">Shield again</button>"),
 claimLinks:copied(RW,'Your claim links',"<h2>Your claim links</h2>"),unclaimed:copied(RW,'Unclaimed',"unclaimed:'Unclaimed'"),copyLink:copied(RW,'Copy link',"label=\"Copy link\""),takeBack:copied(RW,'Take back',">Take back</button></div>}"),
 lightningNotice:copied(RW,'A Lightning or Bitcoin payment hit a problem.'),reloadLightning:copied(RW,'Reload','onClick={reloadLightning}>Reload</button>'),
 dismissLightning:copied(RW,'Dismiss','()=>setLightningNotice(undefined))}>Dismiss</button>'),lightningNoticeDetails:copied(RW,'Details','<details><summary>Details</summary>{lightningNotice.message}</details>'),
 lightningNoticeRaw:copied('src/shielded/lightning-wallet.ts','A saved Lightning receipt is unavailable; it remains unchanged.',"report(new Error('A saved Lightning receipt is unavailable; it remains unchanged.'))"),
 lightningBusy:copied('src/shielded/lightning-wallet.ts','This payment is running in another tab. It continues there, and this tab takes it over if that tab closes.'),
 limitsOff:INVOICES_OFF,noShow:copied(RW,'No invoice to show.',"lnBoundsError?'No invoice to show.'"),retryLimits:copied(RW,'Try again',">Try again</button></p><details><summary>Details</summary>{lnBoundsError}"),invoiceFailed:copied(RW,'The invoice couldn’t be made.'),retryInvoice:copied(RW,'Try again',">Try again</button></p><details><summary>Details</summary>{invoiceError}"),noInvoice:copied(RW,'No invoice to show.',"invoiceError?'No invoice to show.'"),limitsMissing:copied(RW,'No Lightning invoice limits are available.'),exactInvoice:copied(RW,'A Lightning invoice for this exact amount.'),
 receiveDetails:copied(RW,'Receive details','<summary>Receive details</summary>'),lightningPayout:copied(RW,'This Lightning address pays one Arkade payout address at a time, which this wallet derives and replaces after a payment or once a day.'),
 lightningAddressService:copied(RW,'The Lightning address stays the same and accepts payments while closed. Its service sees each payout address it serves and can link them to this receiver; payers before the next replacement share one address.'),
 receiverUnavailable:copied(RW,'Unified address unavailable'),restartReceive:copied(RW,'Restart private receive','>Restart private receive</button>'),
 receiveStalled:copied(RW,'Private receive did not finish starting.'),activationStalled:copied(RW,'Private receive stopped making progress.'),restartInstruction:copied(RW,' Use Restart private receive.'),
 lightningStartFailed:copied(RW,'Lightning couldn’t start.','<span>Lightning couldn’t start.</span>'),retryLightningStart:copied(RW,'Try again','onClick={reloadLightning}>Try again</button>'),
 lightningStartDetails:copied(RW,'Details','<details><summary>Details</summary>{lightningStartError}</details>'),
 noStartupInvoice:copied('app/src/receive-view.ts','No invoice to show.'),
 invoiceChecking:copied(RW,'Checking invoice limits…'),
 waitingFor:copied(RW,'Waiting for a payment of ',WAITING),serviceKeeps:copied(RW,' sats. The Lightning service keeps ',WAITING),satsWord:copied(RW,' sats',WAITING),paid:copied(RW,'Paid. Receiving the sats…',"funded:'Paid. Receiving the sats…'"),received:copied(RW,'Received.',"claimed:'Received.'"),
 clearHead:copied(RW,'This removes the wallet and its recovery secret from this device, and deletes saved contacts and recent payees.',"<p className=\"stock-blocked\"><strong>This removes the wallet and its recovery secret from this device, and deletes saved contacts and recent payees.</strong>"),clearTail:copied(RW,' If you have not saved the recovery phrase, you will not be able to recover these funds here.'),clearPending:copied(RW,'Pending Bitcoin deposits, swaps and payouts may still need their saved recovery records. Finish or recover them before clearing the wallet.'),clearing:copied(RW,'Clearing wallet…',"{clearing?'Clearing wallet…'"),wait:copied(RW,'Wait until the wallet finishes what it’s doing, then clear it.'),clearNow:copied(RW,'Clear wallet permanently',"'Clear wallet permanently'}</button>{walletBusy&&!clearing"),
 forYou:copied(RW,'A claim link for you',"'A claim link for you'}</h2>"),linkUnread:copied(RW,'This link couldn’t be read.'),tryClaim:copied(RW,'Try again',">Try again</button></p><details><summary>Details</summary>{claimView.error}"),feeAccepted:copied(RW,'New fee accepted. Shielding is no longer paused.',">New fee accepted. Shielding is no longer paused.</section>}"),walletLoaded:copied(RW,'A wallet is already loaded. Clear it before restoring another wallet.'),requestClosed:copied('app/src/passkey-reveal.ts','Your recovery phrase wasn’t shown because the request was interrupted. Try again.'),walletClosed:copied('src/shielded/wallet.ts','The wallet was closed.'),
 lost:copied('app/src/native-setup-journal.ts','The native wallet secret is unavailable. Keep the app data and restore access to its vault.')};

const noop=()=>{};
const TABS=['home','activity','receive','send'] as const,DOCK=['activity','receive','send'] as const,NAV_ICON={home:'wallet',activity:'clock',receive:'receive',send:'send'} as const;
const PEEK={activity:Array<string>(9).fill('row'),receive:['pill','qr','line','line','button'],send:['label','field','label','field','text','text','text','bar','chip']} as const;
const titled=(name:string)=>name[0]!.toUpperCase()+name.slice(1);
type Tab=typeof TABS[number];

/** The page RollupWallet renders once the pool is ready, with its docked sheet below 761 px as there. `warnings` stand above the network note and `below` under it, as there. */
function Wallet({tab='home',sheet=false,home=<><Balance/><Recent/></>,notice,header,warnings,below,children,side,after,overlay}:{tab?:Tab;sheet?:boolean;home?:ReactNode;notice?:ReactNode;header?:ReactNode;warnings?:ReactNode;below?:ReactNode;children?:ReactNode;side?:ReactNode;after?:ReactNode;overlay?:ReactNode}){
 const dock=useMedia('(max-width:760px)'),open=dock&&sheet;
 return <div className={'stock-page'+(dock?' has-dock':'')+(open?' has-sheet':'')+(open&&tab==='activity'?' has-activity':'')}>
  {notice}
  <div className="wallet-glass-field" aria-hidden="true"><svg viewBox="0 0 640 900" preserveAspectRatio="xMidYMid slice"><defs><pattern id="wallet-contours" width="96" height="96" patternUnits="userSpaceOnUse"><path d="M-24 48Q24 0 72 48T168 48M-24 64Q24 16 72 64T168 64M-24 80Q24 32 72 80T168 80M-24 96Q24 48 72 96T168 96" fill="none" stroke="currentColor" strokeWidth=".6"/></pattern></defs><path d="M320 76Q442 130 542 130V394Q542 610 320 752Q98 610 98 394V130Q198 130 320 76Z" fill="url(#wallet-contours)" stroke="currentColor"/></svg></div>
  <main className="stock-shell"><header className="stock-header"><h1 className="visually-hidden">{T.wallet}</h1><WalletBrand native={false} onAbout={noop}/><div className="app-header-status">{header}<button type="button" className="stock-settings-open" aria-label={T.settings} aria-haspopup="dialog"><Icon name="gear"/></button></div></header>
   {warnings}<details className="stock-warning stock-network"><summary><strong>{T.network}</strong><span>{T.test}</span></summary><p>{T.networkNote}</p></details>{below}
   {!dock&&<nav className="stock-tabs stock-main-tabs wallet-glass-track" style={{'--glass-index':TABS.indexOf(tab),'--glass-count':4} as CSSProperties} aria-label={T.sections}><span className="wallet-glass-lens" aria-hidden="true"/>{TABS.map(name=><button key={name} type="button" aria-current={tab===name?'page':undefined} className={tab===name?'selected':''}><Icon name={NAV_ICON[name]} size={18}/>{titled(name)}</button>)}</nav>}
   <div className="stock-grid"><div className="stock-col">
    {dock&&home}
    <section id="stock-panel" className={'stock-card stock-panel'+(open?' is-open':'')+(dock&&tab==='activity'?' is-activity':'')+(dock&&tab==='receive'?' is-receive':'')+(dock&&tab==='send'?' is-send':'')} {...(dock?{role:'dialog','aria-modal':open&&tab!=='activity','aria-labelledby':'stock-panel-title',inert:!open}:{})}>
     {dock&&<div className="stock-panel-head"><h2 id="stock-panel-title" data-sheet-page="">{titled(tab)}</h2><span className="stock-grabber" aria-hidden="true"/><button type="button" aria-label={T.close}><Icon name="close" size={18}/></button></div>}
     <div className="stock-panel-body" data-sheet-page="">{tab==='home'?(!dock?<div className="stock-home-view">{home}</div>:null):tab==='activity'?<section className="stock-card stock-history stock-history-full">{!dock&&<h2>{T.activity}</h2>}{children}</section>:tab==='receive'?<div className="stock-receive">{children}</div>:children}</div>
     {open&&(['previous','next'] as const).map(side=>{const name=DOCK[(DOCK as readonly string[]).indexOf(tab)+(side==='next'?1:-1)];return name&&<div key={side} className={'stock-panel-peek is-'+side} data-sheet-page={side} aria-hidden="true"><h2>{titled(name)}</h2><div className={'is-'+name}>{PEEK[name].map((shape,i)=><i key={i} className={'is-'+shape}/>)}</div></div>;})}
    </section></div>{side}</div>
   {after}
  </main>
  {dock&&<>{open&&<div className="stock-backdrop" aria-hidden="true"/>}<nav className={'stock-dock wallet-glass-track'+(open?'':' is-home')} style={{'--glass-index':Math.max(0,(DOCK as readonly string[]).indexOf(tab)),'--glass-count':DOCK.length} as CSSProperties} aria-label={T.navigation}><span className="wallet-glass-lens" aria-hidden="true"/>{DOCK.map(name=><button key={name} type="button" aria-controls="stock-panel" aria-expanded={open&&tab===name} className={open&&tab===name?'selected':''}><Icon name={NAV_ICON[name]} size={18}/>{titled(name)}</button>)}</nav></>}
  {overlay}
 </div>;
}
function Balance({sats='184,250',privateReady=true,error='',retrying}:{sats?:string;privateReady?:boolean;error?:string;retrying?:boolean}){
 return <section className="stock-card stock-balance"><div className="stock-balance-main" style={{'--balance-characters':sats.length} as CSSProperties}><div className="stock-balance-head"><small>{T.balance}</small><button type="button" className="stock-balance-eye" aria-pressed={false} aria-label={T.hide}><Icon name="eye"/></button></div>{privateReady?<strong><span>{sats}</span> <em>sats</em></strong>:<strong aria-hidden="true"><span>···</span></strong>}<WalletSyncStatus privateReady={privateReady} error={error} retrying={retrying}/></div></section>;
}
function Recent({read=true,error='',children}:{read?:boolean;error?:string;children?:ReactNode}){
 return <section className="stock-card stock-history stock-history-preview"><div className="stock-recent-head"><h2>{T.recent}</h2><button type="button">{T.seeAll}</button></div>{children??(read&&!error?<><p className="stock-muted">{T.noPayments}</p><button type="button" className="stock-ghost">{T.receive}</button></>:<ActivityEmpty read={read} error={error}/>)}</section>;
}

const field=(type:number,bytes:Uint8Array)=>{const words=bech32.toWords(bytes);return [type,words.length>>5,words.length&31,...words];};
const invoiceWith=(memo:string,amount='21u')=>bech32.encode(`lntbs${amount}`,[...Array(7).fill(0),...field(1,new Uint8Array(32).fill(1)),...field(13,new TextEncoder().encode(memo)),...Array(104).fill(0)],false);
const INVOICE_PAYS=2123n,INVOICE_FEE=23n;
const INVOICE=invoiceWith('Shielded receive',`${INVOICE_PAYS*10n}n`);
const AT=Date.UTC(2026,11,1,14,30),ARK='tark1qqellv77udfmr20tun8dvju5vgudpf9vxe8jwhthrkn26fz96pawqfdy8nk05rsmrf8h94j26905e7n6sng8y059z8ykn2j5xcuw4xt846qj6x';
const SHIELDED='shrol21fwljy697marav7lxj5uspcpncmusg35wxjzf4l3s2fzs5cy0yqzyg8a6jqchj66k4jvtdvg0dez79z4memfsu4m36d8e9nxcpgsuc6clprr5h',LN_ADDRESS='k7qm2x9wdj@lnurl.mutinynet.arkade.sh';
const TXID='5e3c1f0a9b8d7c6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e',LONG_NAME='Alexandra Konstantinopoulou-Vanderbilt';
const PHRASE_12='legal winner thank year wave sausage worth useful legal winner thank yellow';
const PHRASE_24='letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless';
const torReady:NativeTorHealthState={status:{phase:'ready',generation:1,mode:'tor'},check:'ok',checkedAt:AT,latencyMs:840};
const direct:NativeTorHealthState={status:{phase:'ready',generation:1,mode:'direct'},check:'ok',checkedAt:AT,latencyMs:120};

const until=async(find:()=>HTMLElement|undefined)=>{for(let i=0;i<240;i++){const found=find();if(found)return found;await new Promise(requestAnimationFrame);}throw new Error('the control to press never appeared');};
/** Presses the component's own control: the states behind it live in the component's useState, not in its props. */
const press=(selector:string,label?:string,fixedRandom=false)=>async(root:HTMLElement)=>{
 const control=await until(()=>[...root.ownerDocument.querySelectorAll<HTMLElement>(selector)].find(el=>label===undefined||el.textContent===label));
 if(!fixedRandom)return control.click();
 // Patched only for the synchronous click, so nothing else that runs while waiting for the control sees the stub.
 const real=crypto.getRandomValues;crypto.getRandomValues=(array=>array) as typeof real;
 try{control.click();}finally{crypto.getRandomValues=real;}
};
const fill=(selector:string,value:string)=>async(root:HTMLElement)=>{await until(()=>root.ownerDocument.querySelector<HTMLElement>(selector)??undefined);for(const input of root.ownerDocument.querySelectorAll<HTMLInputElement>(selector))input.value=value;};

const onboarding=(props:Partial<Parameters<typeof WalletOnboarding>[0]>={})=><div><WalletOnboarding transport="browser" setup busy={false} phase="" error="" phrase="" onPhraseChange={noop} onCreate={noop} onRestore={noop} onReconnect={noop} {...props}/></div>;
const native=(props:Partial<Parameters<typeof WalletOnboarding>[0]>={})=>onboarding({transport:'tor',torHealth:torReady,onToggleTor:noop,...props});
const passkey={onCreate:noop,onRestore:noop};
const showPhrase=(o:{error?:string;phase?:string})=>earlyPhraseOffered({secret:'held',restoring:false,error:'',phase:'ready',...o})?noop:undefined;
const opening=(phase:string,pool='ready',o:Partial<Parameters<typeof WalletOnboarding>[0]>={})=>onboarding({setup:false,opening:true,busy:true,phase,onShowPhrase:showPhrase({phase:pool,error:o.error}),...o});

const menu=(o:Partial<Parameters<typeof WalletSecurityMenu>[0]>={})=><WalletSecurityMenu canReveal unsaved settled ready contacts={2} native={false} canClear onOpen={noop} onAbout={noop} {...o}/>;
const settings=(view:Parameters<typeof WalletSettings>[0]['view'],children?:ReactNode,o:Partial<Parameters<typeof WalletSecurityMenu>[0]>={})=><Wallet overlay={<WalletSettings view={view} onBack={noop} onClose={noop} menu={menu(o)}>{children}</WalletSettings>}/>;
const panel=(o:Partial<Parameters<typeof WalletPhrasePanel>[0]>={})=><WalletPhrasePanel words={12} secret reveal={false} phrase={PHRASE_12} error="" created={AT} onReveal={noop} onHide={noop} onSaved={noop} {...o}/>;
const storage={getItem:()=>null,setItem:noop,removeItem:noop};
const contacts=[{name:LONG_NAME,address:SHIELDED,at:AT},{name:'Bo',address:ARK,at:AT}],recents=[{address:ARK,at:AT}];

const clearView=(walletBusy:boolean)=><><p className="stock-blocked"><strong>{T.clearHead}</strong>{T.clearTail}</p><p className="stock-muted">{T.clearPending}</p><button type="button" className="stock-danger" disabled={walletBusy}>{T.clearNow}</button>{walletBusy&&<p className="stock-muted">{T.wait}</p>}</>;
const FEE={fixedSats:200,bps:50},ACCEPTED_FEE={fixedSats:100,bps:0},CHANGED_FEE={fixedSats:50,bps:50};
const feeRaised=(paused=FEE,notice?:string)=><Wallet below={<WalletFeePause paused={paused} accepted={ACCEPTED_FEE} answer={{kind:'accepted',shown:ACCEPTED_FEE,pause:feePauseKey(paused),notice}} onAccept={noop}/>}/>;
const BITCOIN=bech32m.encode('tb',[1,...bech32m.toWords(Uint8Array.from({length:32},(_,i)=>i))]);
const send=(child:ReactNode)=><Wallet tab="send" sheet>{child}</Wallet>;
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

const pending=(action?:ReactNode,checking=true)=><section className="stock-warning" role="status"><strong>{T.pendingTitle}</strong><span>{T.pending}{checking&&T.checking}</span>{action}</section>;
const released=(line:string)=><section className="stock-warning" role="status"><span>{line}</span><p><button type="button" className="stock-ghost stock-mini">{T.dismiss}</button></p></section>;
const SEND_STEPS="send:['Pick notes','Prove the payment on this device','Submit to the pool','Wait for the next batch','Included']";
const step=(o:Partial<SheetState>)=>soundbarItem({sheet:{title:copied('src/shielded/wallet.ts','Sending privately',"title:'Sending privately'"),steps:['Pick notes','Prove the payment on this device','Submit to the pool','Wait for the next batch','Included'].map(label=>copied('src/shielded/wallet.ts',label,SEND_STEPS)),current:1,...o},recovering:false,inFlight:false,recoveryLine:''});
const json=(body:unknown)=>Promise.resolve(new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}}));
const source=(answer:(url:string)=>Promise<Response>):TxSource=>({fetch:(input=>answer(String(input))) as typeof fetch,indexer:'https://indexer.invalid',esplora:'https://esplora.invalid'});
const facts=(amount:string,status:string):TxView['facts']=>[[T.amount,amount],[T.status,status],[T.time,new Date(AT).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'})]];
const tx=(view:TxView,from:TxSource,native=false)=><Wallet overlay={<TxSheet view={view} source={from} native={native} onClose={noop}/>}/>;
const QUOTE={vtxos:[{delay:{type:'blocks',value:144}}],totals:{recoveredSats:48210,totalFeeSats:1790,txCount:3,fundingRequiredSats:2400},feeRate:4,currentBalanceSats:0,shortfallSats:2400,fundingAddress:'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7',validUntil:AT/1000+86400};
const recoveryService={quoteRecovery:()=>Promise.resolve(QUOTE),getRecovery:()=>Promise.resolve(undefined),prepareRecovery:()=>Promise.resolve(),repairRecovery:()=>Promise.resolve(),startRecovery:()=>Promise.resolve(),pauseRecovery:()=>Promise.resolve()} as unknown as Parameters<typeof LightningRecoveryQuote>[0]['service'];
const when=new Date(AT).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});
const row=(kind:string,label:string,amount:string,direction:string,time=when)=><li><details><summary><span className={'stock-kind '+kind}>{label}</span><b className={direction}>{amount}</b><time>{time}</time></summary><dl><dt>{T.status}</dt><dd>{T.settled}</dd></dl></details></li>;
const recovery=<Wallet tab="activity" sheet><ul><li><details open><summary><span className="stock-kind receive">Lightning payment · {T.waitingToShield}</span><b className="in">+50,000 sats</b><time>{new Date(AT).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'})}</time></summary><dl><dt>{T.where}</dt><dd>{T.payoutPublic}</dd><dt>{T.status}</dt><dd>{T.waitingToShield}</dd><LightningRecoveryQuote service={recoveryService} outpoint={`${TXID}:0`} disabled={false}/></dl></details></li></ul></Wallet>;
const receiveDetails=<details className="stock-more"><summary>{T.receiveDetails}</summary><p className="stock-muted">{depositFeeLine(FEE)}</p><p className="stock-muted">{T.lightningPayout} {lightningMinimumLine(FEE)} {T.lightningAddressService}</p></details>;
const portal=({children,...o}:Partial<Parameters<typeof ReceivePortal>[0]>&Pick<Parameters<typeof ReceivePortal>[0],'mode'|'payload'|'value'|'description'>)=><Wallet tab="receive" sheet><ReceivePortal onModeChange={noop} onAmount={o.mode==='unified'?noop:undefined} {...o}>{o.mode==='unified'?<>{children}{receiveDetails}</>:children}</ReceivePortal></Wallet>;
const restartReceive=<button type="button" className="stock-primary stock-mini">{T.restartReceive}</button>;
const receiverFailure=(message:string,{value='',amount}:{value?:string;amount?:string}={})=>portal({mode:'unified',payload:'lightning',value,qrValue:value?lightningAddressQr(value):undefined,amount,loading:T.receiverUnavailable,description:value?T.unifiedLine:undefined,action:restartReceive,children:<p className="stock-blocked" role="alert">{message}</p>});
const lightningStartWarning=<section className="stock-warning" role="alert"><span>{T.lightningStartFailed}</span><p><button type="button" className="stock-ghost stock-mini">{T.retryLightningStart}</button></p><details><summary>{T.lightningStartDetails}</summary>Failed to fetch</details></section>;
function lightningNotice(busy:boolean){
 return <Wallet below={<section className="stock-warning" role="status"><span>{busy?T.lightningBusy:T.lightningNotice}</span><p>{!busy&&<button type="button" className="stock-ghost stock-mini">{T.reloadLightning}</button>}<button type="button" className="stock-ghost stock-mini">{T.dismissLightning}</button></p>{!busy&&<details><summary>{T.lightningNoticeDetails}</summary>{T.lightningNoticeRaw}</details>}</section>}/>;
}
const emptyExpiry={expiring:0,pastExpiry:0,swept:0};
const expiringSats={...emptyExpiry,expiring:12_000,soonestExpiry:AT+129*60_000};
const expiredAmounts={pastExpiry:508,swept:761};
const mixedExpiry={...expiringSats,...expiredAmounts};
const dustExpiry=coinExpiry([
 {txid:TXID,vout:0,value:1_000,expiresAt:AT-1,swept:true},
 {txid:TXID,vout:1,value:DUST/2,expiresAt:AT-1,swept:true},
],AT);
type Expiry=Parameters<typeof WalletExpiryNotice>[0]['expiry'];
const expiryNotice=(expiry:Expiry,batchStreams=true,answer?:ReactNode)=><Wallet below={<><WalletExpiryNotice expiry={expiry} now={AT} batchStreams={batchStreams} renewDisabled={false} onRenew={noop}/>{answer}</>}/>;
const receiveExpiry=(expiry:Expiry,batchStreams=true)=><WalletExpiryReceive expiry={expiry} batchStreams={batchStreams} renewDisabled={false} onRenew={noop}/>;
const arkadeReceive=(children:ReactNode,after?:ReactNode)=><Wallet tab="receive" sheet><ReceivePortal onModeChange={noop} mode="arkade" payload="arkade" value={ARK} description={T.arkadeLine}>{children}</ReceivePortal>{after}</Wallet>;
const shieldAgain=(answer?:ReactNode,{amount='48,000 sats',asset=false}:{amount?:string;asset?:boolean}={})=><div className="stock-address"><small>{T.backOn}{asset&&' · Arkade asset · Unverified'}</small><b>{amount}</b><p className="stock-muted">{asset?T.assetStayOn:T.stayOn}</p><button className="stock-ghost stock-mini">{T.shieldAgain}</button>{answer}</div>;
const openFees=press('.receive-portal .stock-more summary','Fees & test funds');
const reopenLine=copied(RW,'Open this wallet again within a few days of the payment, so it can move the money into your private balance.');
const bitcoinLine=copied(RW,'Use once on Mutinynet. Minimum ')+satsText(bitcoinMinimum(FEE))+copied(RW,'. The executor can charge up to ')+satsText(100)+'. '+reopenLine;
const bitcoinAction=copied(RW,'New Bitcoin address'),bitcoinDetails=copied(RW,'Privacy and fees'),bitcoinPrivacy=copied(RW,'The Bitcoin address, amount and timing are public. The executor can link this deposit to its Arkade payout. After confirmation, open this wallet to move the payout into the private pool.');
const bitcoinWaiting=copied(RW,'Registering a fresh address…'),bitcoinIntro=copied(RW,'A fresh address for one Bitcoin payment.');
const bitcoinNoAddress=copied('app/src/receive-view.ts','No Bitcoin address to show.'),bitcoinRefused=copied('app/src/bitcoin-receive.ts','Couldn’t confirm a new address with the executor.'),bitcoinRetry=copied(RW,'Try again','>Try again</button>');
const bitcoinTooSmall=copied(RW,'Request at least ')+satsText(bitcoinMinimum(FEE))+'.',bitcoinDetected=copied(RW,'Payment detected',"'Payment detected'"),bitcoinDetectedLine=copied(RW,'Your private balance updates after confirmation, boarding and shielding.')+' '+reopenLine;
const swapFailed=copied(RW,'The swap ','`The swap ${i.outcome')+copied(RW,'failed',"'needs recovery':'failed'")+'.';
function invoicePortal(invoiceStatus:Parameters<typeof showReceiveDescription>[1],loading:string){
 const description=showReceiveDescription('invoice',invoiceStatus)?T.exactInvoice:undefined;
 return portal({mode:'unified',payload:'invoice',amount:'2100',value:'',loading,description});
}

export const STATES:GalleryState[]=[
 {id:'onboarding-first',group:'first-run',render:()=>onboarding()},
 {id:'onboarding-first-passkeys',group:'first-run',render:()=>onboarding({passkey})},
 {id:'onboarding-passkey-step',group:'first-run',render:()=>onboarding({passkey}),play:[press('[data-opens="passkey"]')]},
 {id:'onboarding-restore-step',group:'first-run',render:()=>onboarding({passkey}),play:[press('[data-opens="restore"]')]},
 {id:'onboarding-opening-connection',group:'first-run',render:()=>opening(walletSyncProgressLabel({stage:'request',request:'status',attempt:1}))},
 {id:'onboarding-opening-history',group:'first-run',render:()=>opening(walletSyncProgressLabel({stage:'history',from:0,through:120,total:480}))},
 {id:'onboarding-opening-retrying',group:'first-run',render:()=>opening(walletSyncProgressLabel({stage:'waiting',request:'history',attempt:2,retryInMs:8000}))},
 {id:'onboarding-opening-verifying',group:'first-run',render:()=>opening(walletSyncProgressLabel({stage:'verifying',through:480}))},
 {id:'onboarding-opening-pool-starting',group:'first-run',render:()=>opening(poolWaitLine('starting')!,'starting')},
 {id:'onboarding-opening-pool-stopped',group:'first-run',render:()=>opening(poolWaitLine('blocked')!,'blocked',{stalled:true})},
 {id:'onboarding-opening-retry-failed',group:'first-run',render:()=>opening(OPEN_RETRY_LINE,'ready',{stalled:true,error:T.noAnswer})},
 {id:'onboarding-startup-error',group:'first-run',render:()=>onboarding({setup:false,phase:T.couldNotOpen,error:OFFLINE_TEXT,onShowPhrase:showPhrase({error:OFFLINE_TEXT})})},
 {id:'onboarding-startup-error-phrase',group:'first-run',render:()=>onboarding({setup:false,phase:T.couldNotOpen,error:OFFLINE_TEXT,onShowPhrase:showPhrase({error:OFFLINE_TEXT}),children:<div className="stock-page stock-phrase-host"><WalletSettings view="phrase" title={T.phrase} returnTo="[data-show-phrase]" onClose={noop}>{panel()}</WalletSettings></div>})},
 {id:'onboarding-wallet-exists',group:'first-run',render:()=>onboarding({error:WALLET_EXISTS,onReload:noop})},
 {id:'onboarding-wallet-loaded',group:'first-run',render:()=>onboarding({error:T.walletLoaded})},
 {id:'onboarding-passkey-restore-unavailable',group:'first-run',render:()=>onboarding({error:passkeyNextStep(Object.assign(new Error('PRF unavailable'),{name:'PrfUnavailable'}),'restore')!.message})},
 {id:'onboarding-confirm-passkey',group:'first-run',render:()=>onboarding({passkey,confirm:{onConfirm:noop,onStartOver:noop}})},
 {id:'onboarding-unlock-browser',group:'first-run',render:()=>onboarding({unlock:{label:passkeyUserName(AT),onUnlock:noop,onUsePhrase:noop}})},
 {id:'onboarding-unlock-replace',group:'first-run',render:()=>onboarding({unlock:{label:passkeyUserName(AT),onUnlock:noop,onUsePhrase:noop}}),play:[press('button','Use recovery phrase instead')]},
 {id:'onboarding-native-tor-starting',group:'first-run',render:()=>native({setup:false,busy:true,torHealth:undefined,phase:nativePhase('tor','starting')})},
 {id:'onboarding-native-waiting',group:'first-run',render:()=>native({torHealth:{status:{phase:'idle',generation:0},check:'idle'}})},
 {id:'onboarding-native-tor',group:'first-run',render:()=>native({setup:false,phase:nativePhase('tor','paused')})},
 {id:'onboarding-native-direct',group:'first-run',render:()=>native({setup:false,torHealth:direct,phase:nativePhase('direct','paused')})},
 {id:'onboarding-native-setup',group:'first-run',render:()=>native({passkey})},
 {id:'onboarding-native-pending-setup',group:'first-run',render:()=>native({passkey,pendingSetup:true})},
 {id:'onboarding-native-unlock',group:'first-run',render:()=>native({unlock:{label:deviceLockName('android'),onUnlock:noop,onUsePhrase:noop}})},
 {id:'onboarding-native-lost',group:'first-run',render:()=>native({lost:{detail:T.lost,onErase:noop}})},
 {id:'onboarding-native-lost-replace',group:'first-run',render:()=>native({lost:{detail:T.lost,onErase:noop}}),play:[press('button','Restore with recovery phrase')]},
 {id:'onboarding-native-lost-erase',group:'first-run',render:()=>native({lost:{detail:T.lost,onErase:noop}}),play:[press('button','Erase this device’s wallet data')]},

 {id:'backup-card',group:'backup',render:()=><Wallet after={<WalletBackupCard words={12} onBackup={noop}/>}/>},
 {id:'backup-card-device-only',group:'backup',render:()=><Wallet after={<WalletBackupCard words={12} deviceOnly onBackup={noop}/>}/>},
 {id:'backup-phrase-covered-12',group:'backup',render:()=>settings('phrase',panel())},
 {id:'backup-phrase-request-closed',group:'backup',render:()=>settings('phrase',panel({error:T.requestClosed}))},
 {id:'backup-phrase-covered-24-backup',group:'backup',render:()=>settings('phrase',panel({words:24,phrase:PHRASE_24,backup:true}))},
 {id:'backup-phrase-revealed-12',group:'backup',render:()=>settings('phrase',panel({reveal:true}))},
 {id:'backup-phrase-revealed-24',group:'backup',render:()=>settings('phrase',panel({words:24,phrase:PHRASE_24,reveal:true}))},
 {id:'backup-phrase-copy',group:'backup',render:()=>settings('phrase',panel({reveal:true})),play:[press('.stock-textlink','Copy instead')]},
 {id:'backup-check-empty',group:'backup',render:()=>settings('phrase',panel({reveal:true})),play:[press('button','I\'ve written it down',true)]},
 {id:'backup-check-wrong',group:'backup',render:()=>settings('phrase',panel({reveal:true})),play:[press('button','I\'ve written it down',true),fill('.stock-phrase-check input','wallet'),press('.stock-phrase-check button[type="submit"]')]},

 {id:'settings-menu',group:'settings',render:()=>settings(null)},
 {id:'settings-menu-saved',group:'settings',render:()=>settings(null,undefined,{unsaved:false,saved:true})},
 {id:'settings-menu-native',group:'settings',render:()=>settings(null,undefined,{native:true,unsaved:false})},
 {id:'settings-contacts',group:'settings',render:()=>settings('contacts',<ContactsCard storage={storage} contacts={contacts} recents={recents} recentsOn onChange={noop}/>)},
 {id:'settings-contacts-delete-confirm',group:'settings',render:()=>settings('contacts',<ContactsCard storage={storage} contacts={contacts} recents={recents} recentsOn onChange={noop}/>),play:[press('.stock-contacts button','Delete')]},
 {id:'settings-contacts-empty',group:'settings',render:()=>settings('contacts',<ContactsCard storage={storage} contacts={[]} recents={[]} recentsOn={false} onChange={noop}/>)},
 {id:'settings-viewing',group:'settings',render:()=>settings('viewing',<><section className="stock-security-key"><h4>{T.viewKey}</h4><button type="button" className="stock-ghost stock-mini">{T.showView}</button></section><section className="stock-security-key"><h4>{T.fullKey}</h4><button type="button" className="stock-ghost stock-mini">{T.showFull}</button></section></>)},
 {id:'settings-network',group:'settings',render:()=>settings('network',<p className="stock-muted">{T.networkNote}</p>)},
 {id:'settings-clear',group:'settings',render:()=>settings('clear',clearView(false))},
 {id:'settings-clear-busy',group:'settings',render:()=>settings('clear',clearView(true))},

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
 {id:'tx-sent-loading',group:'activity-detail',render:()=>tx({kind:'ark',value:TXID,title:'Private payment',facts:facts('−25,000 sats',T.settled),explorer:`https://explorer.mutinynet.arkade.sh/tx/${TXID}`},source(()=>new Promise<Response>(noop)))},
 {id:'tx-received',group:'activity-detail',render:()=>tx({kind:'commitment',value:TXID,title:T.funding,facts:facts('+184,250 sats',T.settled)},source(()=>json({totalInputAmount:'1840000',totalOutputAmount:'1838200',totalInputVtxos:12,totalOutputVtxos:14,endedAt:String(AT/1000)})))},
 {id:'tx-pending',group:'activity-detail',render:()=>tx({kind:'bitcoin',value:TXID,title:'On-chain payment',facts:facts('−48,000 sats',T.preconfirmed)},source(()=>json({txid:TXID,status:{confirmed:false},fee:1410,weight:561})))},
 {id:'tx-reveal',group:'activity-detail',render:()=>tx({kind:'reveal',value:`https://shielded.mutinynet.arkade.sh/verify#${TXID}${TXID}`,title:'Private payment',facts:facts('−25,000 sats',T.settled)},source(()=>new Promise<Response>(noop)))},
 {id:'tx-native-explorer',group:'activity-detail',render:()=>tx({kind:'commitment',value:TXID,title:T.funding,facts:facts('+184,250 sats',T.settled),explorer:`https://explorer.mutinynet.arkade.sh/commitment-tx/${TXID}`},source(()=>new Promise<Response>(noop)),true)},
 {id:'tx-error',group:'activity-detail',render:()=>tx({kind:'ark',value:TXID,title:'Private payment',facts:facts('−25,000 sats',T.settled)},source(()=>Promise.resolve(new Response('{}',{status:503}))))},

 {id:'tx-missing',group:'activity-detail',render:()=>tx({kind:'bitcoin',value:TXID,title:'On-chain payment',facts:facts('−48,000 sats',T.preconfirmed)},source(()=>Promise.resolve(new Response('{}',{status:404}))))},
 {id:'contacts-picker',group:'contacts',render:()=>send(<form className="stock-send" onSubmit={event=>event.preventDefault()}><div className="stock-to has-contacts"><label>{T.to}<input id="stock-to" placeholder={T.toPlaceholder} autoComplete="off" spellCheck={false}/></label><button type="button" className="icon-button" aria-label={T.scan}><Icon name="scan"/></button><button type="button" className="icon-button" aria-label={T.paste}><Icon name="paste"/></button><ContactPicker contacts={contacts} recents={recents} onPick={noop}/></div></form>)},
 {id:'contacts-save-offer',group:'contacts',render:()=><Wallet home={<><section className="stock-card"><SaveContactOffer address={SHIELDED} storage={storage} onSaved={noop} onDismiss={noop}/></section><Balance/><Recent/></>}/>},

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
 {id:'reach-claim-reading',group:'status',render:()=><Wallet below={<section className="stock-card" tabIndex={-1}><h2>{T.forYou}</h2><p className="stock-muted">Reading the link…</p><button className="stock-ghost stock-mini">{T.dismiss}</button></section>}/>},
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
];
