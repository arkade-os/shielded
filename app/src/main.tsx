// With private networking on, nothing outside the transport's own source graph evaluates before the install, and the app and its route's screen are imported only after it resolves.
import {PRIVATE_FLAG,bootPrivate,type FlagStorage} from './private-boot';
import {routePath,routeScreen} from './routes';
declare const __NATIVE_BUILD__:boolean;
// The landing's own stylesheets, in the order the app reaches them: imported here, they stay in the head instead of arriving with the app chunk.
import './guilloche.css';
import './native-downloads.css';
import './shielded-home.css';
import './native-tor-health.css';
import './wallet-onboarding.css';
import './fonts.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import '@fontsource/space-mono/latin-400.css';
import '@fontsource/space-mono/latin-700.css';
import './style.css';
import './stock-wallet.css';
import './wallet-glass.css';
import './app-updates.css';

const root=document.getElementById('root');
// Reading localStorage throws where site data is blocked; through these calls that reads as off rather than as a failed boot.
const storage:FlagStorage={getItem:key=>localStorage.getItem(key),setItem:(key,value)=>localStorage.setItem(key,value),removeItem:key=>localStorage.removeItem(key)};
// A ternary on the defines, not a call taking them: only constant folding drops the transport and its cipher suite from an unpinned build.
const install=__SHIELDED_OHTTP_CONFIG__&&__SHIELDED_NOSTR_GATEWAY__?()=>import('./private-install').then(({bootPrivateTransport})=>bootPrivateTransport({config:__SHIELDED_OHTTP_CONFIG__,gateway:__SHIELDED_NOSTR_GATEWAY__,relays:__SHIELDED_NOSTR_RELAYS__,poolOrigin:__SHIELDED_POOL_ORIGIN__},location.search,storage,location.origin)):undefined;
// The screen starts beside the app rather than after it renders; app.tsx's lazy import of the same module reports a failure. NativeWallet installs the native transport as it evaluates, so native starts nothing early.
const screen=__NATIVE_BUILD__?undefined:()=>{const route=routeScreen(routePath(location.pathname));return route==='wallet'?import('./RollupWallet'):route==='disclose'?import('./Disclose'):undefined;};
void (async()=>{
 try{await bootPrivate(__NATIVE_BUILD__,install,location.search,storage);}
 catch(error){root?.replaceChildren(`Private networking could not start, so the wallet stays closed: ${String(error instanceof Error?error.message:error).replace(/\.$/,'')}. To turn private networking off, remove ${PRIVATE_FLAG} from this site's local storage, then open this page again without ?private=1 in its address.`);throw error;}
 void screen?.()?.catch(()=>{});
 try{await import('./app');}
 catch(error){const el=<K extends keyof HTMLElementTagNameMap>(tag:K,className:string,...children:(Node|string)[])=>{const node=document.createElement(tag);if(className)node.className=className;node.append(...children);return node;},button=el('button','stock-primary','Reload'),card=el('section','stock-card',el('h1','','Shielded could not load'),el('p','stock-muted','Check your connection, then reload this page.'),button);button.type='button';button.onclick=()=>location.reload();card.setAttribute('role','alert');root?.replaceChildren(el('div','stock-page',el('main','stock-shell',card)));throw error;}
})();
