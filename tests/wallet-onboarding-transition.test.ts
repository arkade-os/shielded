import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {test} from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import type {WalletOnboardingProps} from '../app/src/WalletOnboarding.tsx';

registerHooks({load:(url,context,next)=>url.endsWith('.css')?{format:'module',source:'export {}',shortCircuit:true}:next(url,context)});
const {default:WalletOnboarding}=await import('../app/src/WalletOnboarding.tsx');
const {default:WalletEntrance}=await import('../app/src/WalletEntrance.tsx');
const defaults:WalletOnboardingProps={transport:'browser',setup:true,busy:false,phase:'',error:'',phrase:'',onPhraseChange:()=>{},onCreate:()=>{},onRestore:()=>{},onReconnect:()=>{}};
const render=(props:Partial<WalletOnboardingProps>={})=>renderToStaticMarkup(createElement(WalletOnboarding,{...defaults,...props}));

test('a ready transport keeps reconnect available without announcing wallet success',()=>{
 const html=render({transport:'tor',setup:false,busy:false,phase:'Tor connected',torHealth:{status:{phase:'ready',generation:1},check:'ok'}});
 assert.doesNotMatch(html,/wallet-onboarding-aperture|wallet-entrance-handoff/);
 assert.match(html,/Unlock and reconnect/);
 assert.doesNotMatch(html,/disabled=""/);
 assert.doesNotMatch(html,/data-opening-scene/);
});

test('a tor failure remains a recoverable error rather than an opening or success scene',()=>{
 for(const props of [
  {busy:true,phase:'Connecting to Tor'},
  {error:'Tor bootstrap failed'},
  {torHealth:{status:{phase:'bootstrapping',generation:1},check:'idle'}},
 ] as Partial<WalletOnboardingProps>[]){assert.doesNotMatch(render({transport:'tor',...props}),/data-opening-scene/);}
 const html=render({transport:'tor',setup:false,busy:false,error:'Tor bootstrap failed',torHealth:{status:{phase:'error',generation:1},check:'idle'}});
 assert.match(html,/role="alert".*Tor bootstrap failed/);
 assert.match(html,/Unlock and reconnect/);
});

test('a reconnect scene has no loading obstacle between the user and the retry action',()=>{
 const html=render({setup:false,busy:false});
 assert.match(html,/Reload wallet/);
 assert.doesNotMatch(html,/inert=""/);
});

test('opening a wallet keeps the onboarding scene and removes competing actions while progress is visible',()=>{
 const html=render({transport:'tor',opening:true,busy:true,phase:'Catching up with the private pool',torHealth:{status:{phase:'ready',generation:1},check:'ok'}});
 assert.match(html,/Opening your.*private wallet/);
 assert.match(html,/Catching up with the private pool/);
 assert.match(html,/wallet-onboarding-opening-phase/);
 assert.doesNotMatch(html,/Create wallet|I already have a wallet/);
});

test('the mobile onboarding footer gives connection and privacy copy separate rows',()=>{
 const css=readFileSync(new URL('../app/src/wallet-onboarding.css',import.meta.url),'utf8');
 assert.match(css,/@media\(max-width:520px\)\s*\{[\s\S]*?\.wallet-onboarding-footer\s*\{[^}]*grid-template-columns:minmax\(0,1fr\)/);
 assert.match(css,/\.wallet-onboarding-footer \.native-tor-trigger>\[role=status\][^{]*\{[^}]*text-overflow:ellipsis/);
 const zIndex=(source:string,rule:string)=>Number(new RegExp(`${rule} ?\\{[^}]*z-index:(\\d+)`).exec(source)?.[1]);
 const tor=zIndex(readFileSync(new URL('../app/src/native-tor-health.css',import.meta.url),'utf8'),'\\.native-tor-health');
 assert.ok(zIndex(css,'\\.wallet-onboarding-privacy-menu')>tor,'the open privacy popover covers the Tor status it opens over');
});

test('the wallet entry reveals mounted wallet children with a pointer-inert shared shield handoff',()=>{
 const html=renderToStaticMarkup(createElement(WalletEntrance,null,createElement('main',null,'Your private balance')));
 assert.match(html,/Your private balance/);
 assert.match(html,/wallet-entrance-handoff/);
 assert.match(html,/wallet-onboarding-art/);
 assert.match(html,/aria-hidden="true"/);
 assert.doesNotMatch(html,/<main[^>]*(?:inert|aria-hidden)/);
 assert.match(html,/<main>Your private balance<\/main>/);
});

test('resuming a retained wallet keeps its children without replaying the entrance',()=>{
 const html=renderToStaticMarkup(createElement(WalletEntrance,{enabled:false,children:createElement('main',null,'Your private balance')}));
 assert.equal(html,'<main>Your private balance</main>');
});

test('privacy describes its separate named popover without replacing the connection status',()=>{
 const html=render();
 const controls=html.match(/summary[^>]*aria-controls="([^"]+)"/)?.[1];
 assert.ok(controls);
 assert.match(html,new RegExp(`class="wallet-onboarding-privacy-menu" id="${controls}" aria-label="About your privacy"`));
 assert.match(html,/Wallet traffic uses Tor|It does not start Tor/);
 assert.match(html,/Browser connection/);
});

test('the restore phrase field draws its whole focus ring inside the horizontally clipped stage',()=>{
 const css=readFileSync(new URL('../app/src/wallet-onboarding.css',import.meta.url),'utf8');
 assert.match(css,/\.wallet-onboarding-stage \{[^}]*overflow-x:hidden/);
 assert.match(css,/\.wallet-onboarding-restore-form>textarea:focus-visible \{outline-offset:-2px\}/);
});

test('with passkeys, a narrow onboarding scales its shield and gaps by height, and fades a stage that still scrolls',()=>{
 const css=readFileSync(new URL('../app/src/wallet-onboarding.css',import.meta.url),'utf8'),view=readFileSync(new URL('../app/src/WalletOnboarding.tsx',import.meta.url),'utf8');
 assert.match(css,/\.wallet-onboarding \{\r?\n --onboarding-hero:clamp\(210px,34vh,290px\);/,'unchanged without passkeys');
 assert.match(css,/\.wallet-onboarding-art \{height:var\(--onboarding-hero\);/);
 assert.match(css,/@media\(max-width:799px\) \{\r?\n \.wallet-onboarding:has\(\.wallet-onboarding-passkey\) \{--onboarding-hero:clamp\(96px,calc\(100vh - 742px\),290px\)\}/,'a vh value first: an unsupported dvh inside a custom property would leave the shield height auto');
 assert.match(css,/@supports \(height:100dvh\) \{\r?\n @media\(max-width:799px\) \{\r?\n {2}\.wallet-onboarding:has\(\.wallet-onboarding-passkey\) \{--onboarding-hero:clamp\(96px,calc\(100dvh - 742px\),290px\)\}/);
 assert.doesNotMatch(css.slice(css.indexOf('@media(max-width:799px) {'),css.indexOf('@supports (height:100dvh)')),/dvh/,'the scaling block keeps its dvh behind the support check');
 assert.match(css,/\.wallet-onboarding-stage\.has-more \{-webkit-mask-image:linear-gradient\(#000 calc\(100% - 48px\),transparent\);mask-image:linear-gradient\(#000 calc\(100% - 48px\),transparent\)\}/);
 assert.match(view,/<main ref=\{stage\} className="wallet-onboarding-stage">/);assert.match(view,/bindScrollHint\(/);
});

test('a disabled brass primary is a legible ghost of the primary, not a faded fill',()=>{
 const css=readFileSync(new URL('../app/src/wallet-onboarding.css',import.meta.url),'utf8');
 assert.match(css,/\.wallet-onboarding \.wallet-onboarding-primary:disabled \{opacity:1;background:rgba\(210,174,117,\.14\);border-color:rgba\(210,174,117,\.22\);color:rgba\(222,192,141,\.62\);box-shadow:none\}/);
 const shared=css.indexOf('.wallet-onboarding button:disabled {'),ghost=css.indexOf('.wallet-onboarding .wallet-onboarding-primary:disabled {');
 assert.ok(shared>=0&&ghost>shared,'it overrides the shared .48 fade, which keeps the not-allowed cursor');
 assert.match(css,/\.wallet-onboarding-primary:hover:not\(:disabled\)/,'hover never reaches a disabled primary');
});
