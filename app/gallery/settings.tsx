import {ContactsCard} from '../src/WalletContacts.tsx';
import {T,contacts,noop,press,recents,settings,storage,type GalleryState} from './parts.tsx';

const clearView=(walletBusy:boolean)=><><p className="stock-blocked"><strong>{T.clearHead}</strong>{T.clearTail}</p><p className="stock-muted">{T.clearPending}</p><button type="button" className="stock-danger" disabled={walletBusy}>{T.clearNow}</button>{walletBusy&&<p className="stock-muted">{T.wait}</p>}</>;

export const SETTINGS:GalleryState[]=[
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
];
