// With private networking on, nothing outside the transport's own source graph evaluates before the install, and the app and its route's screen are imported only after it resolves.
import {bootInOrder,bootPrivate,closedMessage,codeLoaded,type FlagStorage} from './private-boot';
import {routePath,routeScreen} from '../../src/routes.ts';
declare const __NATIVE_BUILD__:boolean;
// The landing's own stylesheets, in the order the app reaches them: imported here, they stay in the head instead of arriving with the app chunk.
import './tokens.css';
import './guilloche.css';
import './native-downloads.css';
import './shielded-home.css';
import './native-tor-health.css';
import './wallet-onboarding.css';
import './fonts.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/space-mono/latin-400.css';
import './base.css';
import './wallet-primitives.css';
import './wallet-shell.css';
import './wallet-home.css';
import './wallet-activity.css';
import './wallet-notices.css';
import './wallet-send.css';
import './wallet-receive-glass.css';
import './wallet-settings.css';
import './wallet-tx.css';
import './wallet-progress.css';
import './wallet-sheets.css';
import './wallet-reduced.css';
import './app-updates.css';

const root=document.getElementById('root');
// Reading localStorage throws where site data is blocked; through these calls that reads as off rather than as a failed boot.
const storage:FlagStorage={getItem:key=>localStorage.getItem(key),setItem:(key,value)=>localStorage.setItem(key,value),removeItem:key=>localStorage.removeItem(key)};
// A ternary on the defines, not a call taking them: only constant folding drops the transport and its cipher suite from an unpinned build.
const install=__SHIELDED_OHTTP_CONFIG__&&__SHIELDED_NOSTR_GATEWAY__?()=>codeLoaded(import('./private-install')).then(({bootPrivateTransport})=>bootPrivateTransport({config:__SHIELDED_OHTTP_CONFIG__,gateway:__SHIELDED_NOSTR_GATEWAY__,relays:__SHIELDED_NOSTR_RELAYS__,poolOrigin:__SHIELDED_POOL_ORIGIN__},location.search,storage,location.origin)):undefined;
// The screen starts beside the app rather than after it renders; app.tsx's lazy import of the same module reports a failure. NativeWallet installs the native transport as it evaluates, so native starts nothing early.
const screen=__NATIVE_BUILD__?undefined:()=>{const route=routeScreen(routePath(location.pathname));return route==='wallet'?import('./RollupWallet'):route==='disclose'?import('./Disclose'):undefined;};
void bootInOrder(()=>bootPrivate(__NATIVE_BUILD__,install,location.search,storage),{
 closed:error=>root?.replaceChildren(closedMessage(error)),
 screen,
 app:()=>import('./app'),
 crashed:()=>{const el=<K extends keyof HTMLElementTagNameMap>(tag:K,className:string,...children:(Node|string)[])=>{const node=document.createElement(tag);if(className)node.className=className;node.append(...children);return node;},button=el('button','stock-primary','Reload'),card=el('section','stock-card',el('h1','','Shielded could not load'),el('p','stock-muted','Check your connection, then reload this page.'),button);button.type='button';button.onclick=()=>location.reload();card.setAttribute('role','alert');root?.replaceChildren(el('div','stock-page',el('main','stock-shell',card)));},
});
