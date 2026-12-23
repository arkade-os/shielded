import type {CSSProperties,ReactElement,ReactNode} from 'react';
import {bech32,bech32m} from '@scure/base';
import WalletOnboarding from '../src/WalletOnboarding.tsx';
import WalletSettings from '../src/WalletSettings.tsx';
import WalletSyncStatus,{ActivityEmpty} from '../src/WalletSyncStatus.tsx';
import {WalletPhrasePanel,WalletSecurityMenu} from '../src/WalletSecurityMenu.tsx';
import {WalletBrand} from '../src/WalletHeaderActions.tsx';
import {Icon} from '../src/components.tsx';
import {useMedia} from '../src/wallet-soundbar.tsx';
import {INVOICES_OFF} from '../src/rollup-client.ts';
import type {WalletExpiryNotice} from '../src/wallet-expiry.tsx';
import type {NativeTorHealthState} from '../src/native-tor-monitor.ts';
import type {NativePlatform,NativeRelease,NativeReleasePackage} from '../../src/native-release.ts';

export interface GalleryState {id:string;group:string;render:()=>ReactElement;play?:((root:HTMLElement)=>Promise<void>|void)[]}

/** Strings and wrapper words that exist only as literals in another file; tests/gallery.test.ts checks each still is, inside `pin` where a bare word would match anywhere. */
export const COPIED:[file:string,text:string,pin:string][]=[];
export const copied=(file:string,text:string,pin=text)=>{COPIED.push([file,text,pin]);return text;};
export const RW='app/src/RollupWallet.tsx';
/** The opening tags `Wallet` and its cards copy, as they stand in RollupWallet.tsx, so a renamed or reordered class there fails the gallery test. */
export const MARKUP:string[]=[
 "className={'stock-page'+(docked?' has-dock':'')+(docked&&sheetOpen?' has-sheet':'')+(docked&&sheetOpen&&tab==='activity'?' has-activity':'')}>",
 "<div className=\"wallet-pull-refresh\" role=\"status\" aria-live=\"polite\"",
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
export const T={wallet:copied(RW,'Shielded wallet',"<h1 className=\"visually-hidden\">Shielded wallet</h1>"),settings:copied(RW,'Settings',"aria-label=\"Settings\""),network:copied(RW,'Mutinynet',"<strong>Mutinynet</strong>"),test:copied(RW,'Test funds only.',"<span>Test funds only.</span>"),networkNote:copied(RW,'The proving keys come from a small testnet ceremony: one contribution per circuit, sealed by a Bitcoin beacon. Payments inside the pool hide their amount, sender and recipient; deposits and withdrawals show their amounts.'),sections:copied(RW,'Wallet sections',"aria-label=\"Wallet sections\""),navigation:copied(RW,'Wallet navigation',"aria-label=\"Wallet navigation\""),close:copied(RW,'Close',"<button type=\"button\" aria-label=\"Close\" onClick={()=>setSheetOpen(false)}>"),
 pullReady:copied(RW,'Release to sync'),balance:copied(RW,'Your private balance'),hide:copied(RW,'Hide balance',"aria-label=\"Hide balance\""),recent:copied(RW,'Recent activity',"<h2>Recent activity</h2>"),seeAll:copied(RW,'See all',">See all</button>"),noPayments:copied(RW,'No payments yet.'),receive:copied(RW,'Receive',">Receive</button>"),activity:copied(RW,'Activity',"{!docked&&<h2>Activity</h2>}"),firstPayment:copied(RW,'Receive your first payment'),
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

export const noop=()=>{};
const TABS=['home','activity','receive','send'] as const,DOCK=['activity','receive','send'] as const,NAV_ICON={home:'wallet',activity:'clock',receive:'receive',send:'send'} as const;
const PEEK={activity:Array<string>(9).fill('row'),receive:['pill','qr','line','line','button'],send:['label','field','label','field','text','text','text','bar','chip']} as const;
const titled=(name:string)=>name[0]!.toUpperCase()+name.slice(1);
type Tab=typeof TABS[number];

/** The page RollupWallet renders once the pool is ready, with its docked sheet below 761 px as there. `warnings` stand above the network note and `below` under it, as there. */
export function Wallet({tab='home',sheet=false,home=<><Balance/><Recent/></>,notice,header,warnings,below,children,side,after,overlay,pull}:{tab?:Tab;sheet?:boolean;home?:ReactNode;notice?:ReactNode;header?:ReactNode;warnings?:ReactNode;below?:ReactNode;children?:ReactNode;side?:ReactNode;after?:ReactNode;overlay?:ReactNode;pull?:number}){
 const dock=useMedia('(max-width:760px)'),open=dock&&sheet;
 return <div className={'stock-page'+(dock?' has-dock':'')+(open?' has-sheet':'')+(open&&tab==='activity'?' has-activity':'')+(pull===undefined?'':' is-pulling-to-refresh is-pull-ready')}>
  {pull!==undefined&&<div className="wallet-pull-refresh" role="status" aria-live="polite" style={{'--wallet-pull-distance':`${pull}px`} as CSSProperties}><span><Icon name="reset" size={16}/>{T.pullReady}</span></div>}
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
export function Balance({sats='184,250',privateReady=true,error='',retrying}:{sats?:string;privateReady?:boolean;error?:string;retrying?:boolean}){
 return <section className="stock-card stock-balance"><div className="stock-balance-main" style={{'--balance-characters':sats.length} as CSSProperties}><div className="stock-balance-head"><small>{T.balance}</small><button type="button" className="stock-balance-eye" aria-pressed={false} aria-label={T.hide}><Icon name="eye"/></button></div>{privateReady?<strong><span>{sats}</span> <em>sats</em></strong>:<strong aria-hidden="true"><span>···</span></strong>}<WalletSyncStatus privateReady={privateReady} error={error} retrying={retrying}/></div></section>;
}
export function Recent({read=true,error='',children}:{read?:boolean;error?:string;children?:ReactNode}){
 return <section className="stock-card stock-history stock-history-preview"><div className="stock-recent-head"><h2>{T.recent}</h2><button type="button">{T.seeAll}</button></div>{children??(read&&!error?<><p className="stock-muted">{T.noPayments}</p><button type="button" className="stock-ghost">{T.receive}</button></>:<ActivityEmpty read={read} error={error}/>)}</section>;
}

const field=(type:number,bytes:Uint8Array)=>{const words=bech32.toWords(bytes);return [type,words.length>>5,words.length&31,...words];};
export const invoiceWith=(memo:string,amount='21u')=>bech32.encode(`lntbs${amount}`,[...Array(7).fill(0),...field(1,new Uint8Array(32).fill(1)),...field(13,new TextEncoder().encode(memo)),...Array(104).fill(0)],false);
export const INVOICE_PAYS=2123n,INVOICE_FEE=23n;
export const INVOICE=invoiceWith('Shielded receive',`${INVOICE_PAYS*10n}n`);
export const AT=Date.UTC(2026,11,1,14,30),ARK='tark1qqellv77udfmr20tun8dvju5vgudpf9vxe8jwhthrkn26fz96pawqfdy8nk05rsmrf8h94j26905e7n6sng8y059z8ykn2j5xcuw4xt846qj6x';
export const SHIELDED='shrol21fwljy697marav7lxj5uspcpncmusg35wxjzf4l3s2fzs5cy0yqzyg8a6jqchj66k4jvtdvg0dez79z4memfsu4m36d8e9nxcpgsuc6clprr5h',LN_ADDRESS='k7qm2x9wdj@lnurl.mutinynet.arkade.sh';
export const TXID='5e3c1f0a9b8d7c6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e',LONG_NAME='Alexandra Konstantinopoulou-Vanderbilt';
export const PHRASE_12='legal winner thank year wave sausage worth useful legal winner thank yellow';
export const PHRASE_24='letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless';
export const torReady:NativeTorHealthState={status:{phase:'ready',generation:1,mode:'tor'},check:'ok',checkedAt:AT,latencyMs:840};
export const direct:NativeTorHealthState={status:{phase:'ready',generation:1,mode:'direct'},check:'ok',checkedAt:AT,latencyMs:120};

export const until=async(find:()=>HTMLElement|undefined)=>{for(let i=0;i<240;i++){const found=find();if(found)return found;await new Promise(requestAnimationFrame);}throw new Error('the control to press never appeared');};
/** Presses the component's own control: the states behind it live in the component's useState, not in its props. */
export const press=(selector:string,label?:string,fixedRandom=false)=>async(root:HTMLElement)=>{
 const control=await until(()=>[...root.ownerDocument.querySelectorAll<HTMLElement>(selector)].find(el=>label===undefined||el.textContent===label));
 if(!fixedRandom)return control.click();
 // Patched only for the synchronous click, so nothing else that runs while waiting for the control sees the stub.
 const real=crypto.getRandomValues;crypto.getRandomValues=(array=>array) as typeof real;
 try{control.click();}finally{crypto.getRandomValues=real;}
};
export const fill=(selector:string,value:string)=>async(root:HTMLElement)=>{await until(()=>root.ownerDocument.querySelector<HTMLElement>(selector)??undefined);for(const input of root.ownerDocument.querySelectorAll<HTMLInputElement>(selector))input.value=value;};

export const onboarding=(props:Partial<Parameters<typeof WalletOnboarding>[0]>={})=><div><WalletOnboarding transport="browser" setup busy={false} phase="" error="" phrase="" onPhraseChange={noop} onCreate={noop} onRestore={noop} onReconnect={noop} {...props}/></div>;
export const native=(props:Partial<Parameters<typeof WalletOnboarding>[0]>={})=>onboarding({transport:'tor',torHealth:torReady,onToggleTor:noop,...props});
export const passkey={onCreate:noop,onRestore:noop};

const menu=(o:Partial<Parameters<typeof WalletSecurityMenu>[0]>={})=><WalletSecurityMenu canReveal unsaved settled ready contacts={2} native={false} canClear onOpen={noop} onAbout={noop} {...o}/>;
export const settings=(view:Parameters<typeof WalletSettings>[0]['view'],children?:ReactNode,o:Partial<Parameters<typeof WalletSecurityMenu>[0]>={})=><Wallet overlay={<WalletSettings view={view} onBack={noop} onClose={noop} menu={menu(o)}>{children}</WalletSettings>}/>;
export const panel=(o:Partial<Parameters<typeof WalletPhrasePanel>[0]>={})=><WalletPhrasePanel words={12} secret reveal={false} phrase={PHRASE_12} error="" created={AT} onReveal={noop} onHide={noop} onSaved={noop} {...o}/>;
export const storage={getItem:()=>null,setItem:noop,removeItem:noop};
export const contacts=[{name:LONG_NAME,address:SHIELDED,at:AT},{name:'Bo',address:ARK,at:AT}],recents=[{address:ARK,at:AT}];

export const FEE={fixedSats:200,bps:50},ACCEPTED_FEE={fixedSats:100,bps:0},CHANGED_FEE={fixedSats:50,bps:50};
export const BITCOIN=bech32m.encode('tb',[1,...bech32m.toWords(Uint8Array.from({length:32},(_,i)=>i))]);
export const send=(child:ReactNode)=><Wallet tab="send" sheet>{child}</Wallet>;

export const emptyExpiry={expiring:0,pastExpiry:0,swept:0};
export const expiringSats={...emptyExpiry,expiring:12_000,soonestExpiry:AT+129*60_000};
export const expiredAmounts={pastExpiry:508,swept:761};
export const mixedExpiry={...expiringSats,...expiredAmounts};
export type Expiry=Parameters<typeof WalletExpiryNotice>[0]['expiry'];

const pkg=(platform:NativePlatform,file:string,requiresSigning=false):NativeReleasePackage=>({platform,file,url:`https://example.invalid/${file}`,profile:'release',requiresSigning,bytes:88_000_000,sha256:'a'.repeat(64)});
export const RELEASE:NativeRelease={schema:1,channel:'native-mutinynet',network:'mutinynet',version:'0.1.0',buildNumber:307,commit:'2b6de80'+'a'.repeat(33),publishedAt:'2026-12-01T00:00:00Z',releaseUrl:'https://example.invalid',
 environment:{node:'24',rust:'1.90',sourceDateEpoch:AT/1000,lockfileSha256:'b'.repeat(64),rustLockfileSha256:'c'.repeat(64)},
 packages:[pkg('windows-x86_64','Shielded.exe'),pkg('linux-x86_64','shielded.deb'),pkg('linux-x86_64','shielded.AppImage'),pkg('macos-universal','Shielded.dmg'),pkg('ios','shielded.ipa',true),pkg('android-arm64','unsigned.apk',true)],
 androidUpdate:{...pkg('android-arm64','Shielded.apk'),platform:'android-arm64',profile:'release',requiresSigning:false,bytes:48_000_000,packageName:'io.arkade.shielded',versionCode:307,signerSha256:'d'.repeat(64)}};
