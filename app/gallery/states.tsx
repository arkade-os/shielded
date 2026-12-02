import type {CSSProperties,ReactElement,ReactNode} from 'react';
import {bech32} from '@scure/base';
import WalletOnboarding from '../src/WalletOnboarding.tsx';
import WalletSettings from '../src/WalletSettings.tsx';
import {WalletSecurityMenu} from '../src/WalletSecurityMenu.tsx';
import {SendReview,paymentReview} from '../src/SendReview.tsx';
import {WalletBrand} from '../src/WalletHeaderActions.tsx';
import {Icon} from '../src/components.tsx';
import {useMedia} from '../src/wallet-soundbar.tsx';

export interface GalleryState {id:string;group:string;render:()=>ReactElement;play?:((root:HTMLElement)=>Promise<void>|void)[]}

/** Strings and wrapper words that exist only as literals in another file; tests/gallery.test.ts checks each is still there. */
export const COPIED:[file:string,text:string][]=[];
const copied=(file:string,text:string)=>{COPIED.push([file,text]);return text;};
const RW='app/src/RollupWallet.tsx';
const T={wallet:copied(RW,'Shielded wallet'),settings:copied(RW,'Settings'),network:copied(RW,'Mutinynet'),test:copied(RW,'Test funds only.'),networkNote:copied(RW,'The proving keys come from a small testnet ceremony: one contribution per circuit, sealed by a Bitcoin beacon. Payments inside the pool hide their amount, sender and recipient; deposits and withdrawals show their amounts.'),sections:copied(RW,'Wallet sections'),navigation:copied(RW,'Wallet navigation'),close:copied(RW,'Close')};

const noop=()=>{};
const TABS=['home','activity','receive','send'] as const,DOCK=['activity','receive','send'] as const,NAV_ICON={home:'wallet',activity:'clock',receive:'receive',send:'send'} as const;
const PEEK={activity:Array<string>(9).fill('row'),receive:['pill','qr','line','line','button'],send:['label','field','label','field','text','text','text','bar','chip']} as const;
const titled=(name:string)=>name[0]!.toUpperCase()+name.slice(1);
type Tab=typeof TABS[number];

/** The page RollupWallet renders once the pool is ready, with its docked sheet below 761 px as there. */
function Wallet({tab='home',sheet=false,home,children,after,overlay}:{tab?:Tab;sheet?:boolean;home?:ReactNode;children?:ReactNode;after?:ReactNode;overlay?:ReactNode}){
 const docked=useMedia('(max-width:760px)'),open=docked&&sheet;
 return <div className={'stock-page'+(docked?' has-dock':'')+(open?' has-sheet':'')+(open&&tab==='activity'?' has-activity':'')}>
  <div className="wallet-glass-field" aria-hidden="true"><svg viewBox="0 0 640 900" preserveAspectRatio="xMidYMid slice"><defs><pattern id="wallet-contours" width="96" height="96" patternUnits="userSpaceOnUse"><path d="M-24 48Q24 0 72 48T168 48M-24 64Q24 16 72 64T168 64M-24 80Q24 32 72 80T168 80M-24 96Q24 48 72 96T168 96" fill="none" stroke="currentColor" strokeWidth=".6"/></pattern></defs><path d="M320 76Q442 130 542 130V394Q542 610 320 752Q98 610 98 394V130Q198 130 320 76Z" fill="url(#wallet-contours)" stroke="currentColor"/></svg></div>
  <main className="stock-shell"><header className="stock-header"><h1 className="visually-hidden">{T.wallet}</h1><WalletBrand native={false} onAbout={noop}/><div className="app-header-status"><button type="button" className="stock-settings-open" aria-label={T.settings} aria-haspopup="dialog"><Icon name="gear"/></button></div></header>
   <details className="stock-warning stock-network"><summary><strong>{T.network}</strong><span>{T.test}</span></summary><p>{T.networkNote}</p></details>
   {!docked&&<nav className="stock-tabs stock-main-tabs wallet-glass-track" style={{'--glass-index':TABS.indexOf(tab),'--glass-count':4} as CSSProperties} aria-label={T.sections}><span className="wallet-glass-lens" aria-hidden="true"/>{TABS.map(name=><button key={name} type="button" aria-current={tab===name?'page':undefined} className={tab===name?'selected':''}><Icon name={NAV_ICON[name]} size={18}/>{titled(name)}</button>)}</nav>}
   <div className="stock-grid"><div className="stock-col">
    {docked&&home}
    <section id="stock-panel" className={'stock-card stock-panel'+(open?' is-open':'')+(docked&&tab==='activity'?' is-activity':'')+(docked&&tab==='receive'?' is-receive':'')+(docked&&tab==='send'?' is-send':'')} {...(docked?{role:'dialog','aria-modal':open&&tab!=='activity','aria-labelledby':'stock-panel-title',inert:!open}:{})}>
     {docked&&<div className="stock-panel-head"><h2 id="stock-panel-title" data-sheet-page="">{titled(tab)}</h2><span className="stock-grabber" aria-hidden="true"/><button type="button" aria-label={T.close}><Icon name="close" size={18}/></button></div>}
     <div className="stock-panel-body" data-sheet-page="">{tab==='home'?(!docked?<div className="stock-home-view">{home}</div>:null):children}</div>
     {open&&(['previous','next'] as const).map(side=>{const name=DOCK[(DOCK as readonly string[]).indexOf(tab)+(side==='next'?1:-1)];return name&&<div key={side} className={'stock-panel-peek is-'+side} data-sheet-page={side} aria-hidden="true"><h2>{titled(name)}</h2><div className={'is-'+name}>{PEEK[name].map((shape,i)=><i key={i} className={'is-'+shape}/>)}</div></div>;})}
    </section></div></div>
   {after}
  </main>
  {docked&&<>{open&&<div className="stock-backdrop" aria-hidden="true"/>}<nav className={'stock-dock wallet-glass-track'+(open?'':' is-home')} style={{'--glass-index':Math.max(0,(DOCK as readonly string[]).indexOf(tab)),'--glass-count':DOCK.length} as CSSProperties} aria-label={T.navigation}><span className="wallet-glass-lens" aria-hidden="true"/>{DOCK.map(name=><button key={name} type="button" aria-controls="stock-panel" aria-expanded={open&&tab===name} className={open&&tab===name?'selected':''}><Icon name={NAV_ICON[name]} size={18}/>{titled(name)}</button>)}</nav></>}
  {overlay}
 </div>;
}

const field=(type:number,bytes:Uint8Array)=>{const words=bech32.toWords(bytes);return [type,words.length>>5,words.length&31,...words];};
/** A signet invoice for 2,100 sats carrying `memo`; only its prefix and description field are ever read here. */
const invoiceWith=(memo:string)=>bech32.encode('lntbs21u',[...Array(7).fill(0),...field(1,new Uint8Array(32).fill(1)),...field(13,new TextEncoder().encode(memo)),...Array(104).fill(0)],false);
const AT=Date.UTC(2026,11,1,14,30)/1000;

const onboarding=(props:Partial<Parameters<typeof WalletOnboarding>[0]>={})=><div><WalletOnboarding transport="browser" setup busy={false} phase="" error="" phrase="" onPhraseChange={noop} onCreate={noop} onRestore={noop} onReconnect={noop} {...props}/></div>;
const menu=<WalletSecurityMenu canReveal unsaved settled ready contacts={2} native={false} canClear onOpen={noop} onAbout={noop}/>;

export const STATES:GalleryState[]=[
 {id:'onboarding-first',group:'first-run',render:()=>onboarding()},
 {id:'send-review-lightning',group:'send',render:()=><Wallet tab="send" sheet><SendReview review={paymentReview({railId:'lightning',amount:2100,fee:23,total:2123,meta:{expiresAt:AT}},{to:invoiceWith('Coffee and a pastry at the corner shop')})} onSend={noop} onEdit={noop} onReviewAgain={noop}/></Wallet>},
 {id:'settings-menu',group:'settings',render:()=><Wallet overlay={<WalletSettings view={null} menu={menu} onClose={noop}/>}/>},
];
