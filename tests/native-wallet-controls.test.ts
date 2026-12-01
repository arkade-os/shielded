import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {test} from 'node:test';
import {WalletBrand} from '../app/src/WalletHeaderActions.tsx';
import {WalletCreatedNotice,WalletSecurityMenu} from '../app/src/WalletSecurityMenu.tsx';

registerHooks({load:(url,context,next)=>url.endsWith('.css')?{format:'module',source:'export {}',shortCircuit:true}:next(url,context)});
const {default:NativeAbout}=await import('../app/src/NativeAbout.tsx');
const {NativeExternalLink}=await import('../app/src/NativeConnectionWarning.tsx');

test('an external link prompt is a native dialog with the link, a copy button and a close button',()=>{
 const html=renderToStaticMarkup(createElement(NativeExternalLink,{url:'https://faucet.mutinynet.com/?a=1&b=2',onClose:()=>{}}));
 assert.match(html,/^<dialog class="native-connection-warning" aria-labelledby="external-link-title">/);
 assert.match(html,/<code class="native-external-link">https:\/\/faucet\.mutinynet\.com\/\?a=1&amp;b=2<\/code>/);
 assert.match(html,/>Copy link<\/button><span class="visually-hidden" role="status"><\/span><button type="button" class="native-connection-confirm">Close<\/button>/);
});

test('the native About control never navigates back through the app entry point',()=>{
 const html=renderToStaticMarkup(createElement(WalletSecurityMenu,{canReveal:true,settled:true,ready:true,contacts:0,native:true,canClear:true,onOpen:()=>{},onAbout:()=>{}}));
 assert.match(html,/<button[^>]*data-settings-row="about"[^>]*>[^]*?About Shielded[^]*?<\/button>/);
 assert.doesNotMatch(html,/href=/);
});

test('the native brand opens About in place instead of reloading the wallet route',()=>{
 const html=renderToStaticMarkup(createElement(WalletBrand,{native:true,onAbout:()=>{}}));
 assert.match(html,/<button[^>]*class="stock-brand"[^>]*><svg class="stock-brand-mark"[^]*?<\/svg>Shielded<span>wallet<\/span><\/button>/);
 assert.doesNotMatch(html,/href=/);
});

test('the brand mark draws the app icon shield rather than a stand-in',()=>{
 const icon=readFileSync(new URL('../src-tauri/icon.svg',import.meta.url),'utf8'),html=renderToStaticMarkup(createElement(WalletBrand,{native:false,onAbout:()=>{}}));
 for(const d of ['M256 48 416 108v132c0 100-72 172-160 224C168 412 96 340 96 240V108Z','M15-14C6-24-16-19-16-7c0 14 31 6 31 21C15 27-7 30-19 17']){assert.ok(icon.includes(`d="${d}"`),d);assert.ok(html.includes(`d="${d}"`),d);}
 assert.doesNotMatch(readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8'),/\.stock-brand::before/);
});

test('a loaded wallet offers clearing but not restoring another wallet',()=>{
 const html=renderToStaticMarkup(createElement(WalletSecurityMenu,{canReveal:true,settled:true,ready:true,contacts:0,native:true,canClear:true,onOpen:()=>{},onAbout:()=>{}}));
 assert.match(html,/Recovery phrase/);
 assert.match(html,/Clear wallet/);
 assert.doesNotMatch(html,/Restore wallet/);
});

test('clear is unavailable where the host cannot delete its vault',()=>{
 const html=renderToStaticMarkup(createElement(WalletSecurityMenu,{canReveal:false,settled:true,ready:true,contacts:0,native:true,canClear:false,onOpen:()=>{},onAbout:()=>{}}));
 assert.doesNotMatch(html,/Clear wallet|Restore wallet/);
 assert.match(html,/Viewing access/);
});

test('About renders as a modal dialog rather than a route',()=>{
 const html=renderToStaticMarkup(createElement(NativeAbout,{onClose:()=>{}}));
 assert.match(html,/role="dialog" aria-modal="true"/);
 assert.match(html,/Your keys stay with you/);
 assert.match(html,/uses Tor by default, and Tor can be turned off/);
 assert.doesNotMatch(html,/Wallet controls|Clear this wallet|Clear wallet…/);
 assert.doesNotMatch(html,/href=/);
});

test('About names the installed build when the build defines one, and nothing otherwise',()=>{
 const about=()=>renderToStaticMarkup(createElement(NativeAbout,{onClose:()=>{}}));
 assert.doesNotMatch(about(),/native-about-build/);
 Object.assign(globalThis,{__NATIVE_BUILD_NUMBER__:190,__APP_COMMIT__:'e62f3c944ad1fd9358601c68829c9176c0283fe3'});
 try{assert.match(about(),/<p class="native-about-build">Build 190 · e62f3c9<\/p>/);}
 finally{delete (globalThis as Record<string,unknown>).__NATIVE_BUILD_NUMBER__;delete (globalThis as Record<string,unknown>).__APP_COMMIT__;}
});

test('a wallet without a creation timestamp renders no stray zero',()=>{
 assert.equal(renderToStaticMarkup(createElement(WalletCreatedNotice,{created:0})),'');
 assert.match(renderToStaticMarkup(createElement(WalletCreatedNotice,{created:Date.UTC(2026,10,10)})),/Created .*2026/);
});

test('the About dialog scrolls inside a short viewport',()=>{
 const css=readFileSync(new URL('../app/src/native-about.css',import.meta.url),'utf8');
 assert.match(css,/\.native-about\{[^}]*max-height:calc\(100dvh - 48px\)[^}]*overflow-y:auto/);
});
