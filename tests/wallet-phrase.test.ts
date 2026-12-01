import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {Children,createElement,isValidElement,type ReactNode} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {WalletPhrase,WalletPhrasePanel} from '../app/src/WalletSecurityMenu.tsx';

const PHRASE='abandon ability able about above absent absorb abstract absurd abuse access accident';
const panel=(props:Partial<Parameters<typeof WalletPhrasePanel>[0]>={})=>renderToStaticMarkup(createElement(WalletPhrasePanel,{words:12,secret:true,reveal:false,phrase:PHRASE,error:'',created:0,onReveal:()=>{},onHide:()=>{},...props}));
const page=()=>readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
const collect=(node:ReactNode,found:Record<string,()=>void>={})=>{
 Children.forEach(node,child=>{
  if(!isValidElement<{children?:ReactNode;onClick?:()=>void}>(child))return;
  if(child.type==='button'&&typeof child.props.children==='string'&&child.props.onClick)found[child.props.children]=child.props.onClick;
  collect(child.props.children,found);
 });
 return found;
};
// Clicks run during render, so each one drives the component's own state into the next render.
const flow=<P,>(component:(props:P)=>ReactNode,props:P,clicks:string[])=>{
 let step=0;
 function Capture(){const view=component(props),label=clicks[step];if(label!==undefined){const click=collect(view)[label];assert.ok(click,label);step++;click();}return view;}
 return renderToStaticMarkup(createElement(Capture));
};

test('the recovery phrase is covered until revealed: a warning and one button, no words in the page',()=>{
 const html=panel();
 assert.match(html,/<p>Make sure no one can see your screen\.<\/p><button type="button" class="stock-ghost">Reveal recovery phrase<\/button>/);
 assert.doesNotMatch(html,/<ol|<li|abandon/);
 assert.equal(html.match(/<button/g)?.length,1);
});

test('revealed, the numbered words show with a Hide button',()=>{
 const html=panel({reveal:true});
 assert.equal(html.match(/<li>/g)?.length,12);
 assert.match(html,/<button type="button" class="stock-ghost">Hide<\/button>/);
 assert.doesNotMatch(html,/Reveal recovery phrase|Make sure no one/);
});

test('copying is a second, explicit choice that states the clipboard risk',()=>{
 const shown=flow(WalletPhrase,{phrase:PHRASE,onHide:()=>{}},[]);
 assert.doesNotMatch(shown,/Copy to clipboard|Copy recovery phrase/,'no copy button beside the words');
 assert.match(shown,/<button type="button" class="stock-textlink">Copy instead<\/button>/);
 const asking=flow(WalletPhrase,{phrase:PHRASE,onHide:()=>{}},['Copy instead']);
 assert.match(asking,/<p class="stock-muted">Other apps on this device can read the clipboard\. Paste it somewhere safe, then copy something else\.<\/p><button type="button" class="stock-ghost stock-mini">Copy recovery phrase<\/button>/);
 assert.match(asking,/<button type="button" class="stock-ghost stock-mini">Cancel<\/button>/);
 assert.doesNotMatch(asking,/>Copy instead</);
 const back=flow(WalletPhrase,{phrase:PHRASE,onHide:()=>{}},['Copy instead','Cancel']);
 assert.doesNotMatch(back,/Copy recovery phrase|Other apps/);assert.match(back,/>Copy instead</);
});

test('a browser with no secret says so and offers nothing to reveal',()=>{
 const html=panel({secret:false});
 assert.match(html,/No recovery phrase is available in this browser\./);
 assert.doesNotMatch(html,/<button/);
});

test('the Settings phrase view is the panel, wired to the reveal state every hiding path clears',()=>{
 assert.ok(page().includes("{securityView==='phrase'&&<WalletPhrasePanel words={phraseWords} secret={!!secret} reveal={reveal} phrase={phrase} error={revealError} created={created} onReveal={showPhrase} onHide={()=>setReveal(false)}"));
});
