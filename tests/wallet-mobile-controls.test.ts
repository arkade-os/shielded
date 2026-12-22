import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {test,type TestContext} from 'node:test';
import {Children,createElement,isValidElement,type ReactElement,type ReactNode} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

registerHooks({load:(url,context,next)=>url.endsWith('.css')?{format:'module',source:'export {}',shortCircuit:true}:next(url,context)});
const {ReceivePortal,ReceiveQrButton}=await import('../app/src/wallet-receive.tsx');
const {default:NativeTorHealth,bindTorPanelDismiss}=await import('../app/src/NativeTorHealth.tsx');
const {default:WalletOnboarding,walletPrivacyPanel}=await import('../app/src/WalletOnboarding.tsx');
type Props={children?:ReactNode;className?:string;onClick?:()=>Promise<void>;[key:string]:unknown};
function find(node:ReactNode,predicate:(element:ReactElement<Props>)=>boolean):ReactElement<Props>|undefined{
 for(const child of Children.toArray(node)){
  if(!isValidElement<Props>(child))continue;
  if(predicate(child))return child;
  const nested=find(child.props.children,predicate);if(nested)return nested;
 }
}
function clipboard(t:TestContext,writeText:(text:string)=>Promise<void>){
 const previous=Object.getOwnPropertyDescriptor(globalThis,'navigator');
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{clipboard:{writeText}}});
 t.after(()=>{if(previous)Object.defineProperty(globalThis,'navigator',previous);else Reflect.deleteProperty(globalThis,'navigator');});
 t.mock.timers.enable({apis:['setTimeout']});
}
function qrClick(props:Parameters<typeof ReceivePortal>[0]){
 let click:(()=>Promise<void>)|undefined;
 function Capture(){
  const portal=ReceivePortal(props),qr=find(portal,node=>node.type===ReceiveQrButton);assert.ok(qr);
  const view=ReceiveQrButton(qr.props as Parameters<typeof ReceiveQrButton>[0]);
  click=find(view,node=>node.type==='button'&&node.props.className==='receive-qr-wrap')?.props.onClick;
  return view;
 }
 renderToStaticMarkup(createElement(Capture));assert.ok(click);return click;
}
const receive={mode:'unified',payload:'unified',value:'LNURL1'+('A'.repeat(70)),description:'Receive payment',onModeChange:()=>{}} as const;

test('a receive QR is a keyboard-accessible copy button while masked and invalid values expose none',()=>{
 const html=renderToStaticMarkup(createElement(ReceivePortal,receive));
 assert.match(html,/<button[^>]*class="receive-qr-wrap"[^>]*aria-label="Copy unified address from QR code"/);
 for(const props of [{value:''},{amount:'1.5'}]){
  const hidden=renderToStaticMarkup(createElement(ReceivePortal,{...receive,...props}));
  assert.doesNotMatch(hidden,/receive-qr-wrap|Copy unified address from QR code/);
 }
});

test('QR activation copies the exact encoded payload including its payment scheme and amount',async t=>{
 const copied:string[]=[];clipboard(t,async value=>{copied.push(value);});
 await qrClick(receive)();assert.equal(copied.at(-1),receive.value);
 for(const qrValue of ['lightning:alice@example.test','LIGHTNING:LNBC1EXAMPLE','bitcoin:?ark=tark_example&amount=0.00000330']){
  await qrClick({...receive,qrValue})();
  assert.equal(copied.at(-1),qrValue);
 }
});

test('copy feedback stays with the displayed receive address or exact payment link',async()=>{
 const {CopyButton}=await import('../app/src/components.tsx');
 const copyKey=(value:string)=>{
  let key:string|null|undefined;
  function Capture(){
   const view=ReceivePortal({...receive,mode:'shielded',payload:'shielded',value});
   const copy=find(view,node=>node.type===CopyButton);assert.ok(copy);key=copy.key;return view;
  }
  renderToStaticMarkup(createElement(Capture));return key;
 };
 const link='bitcoin:?shielded=shrol_example&amount=0.00000500';
 assert.equal(copyKey(link),copyKey(link));
 assert.notEqual(copyKey(link),copyKey('bitcoin:?shielded=shrol_example&amount=0.00000625'));
 assert.notEqual(copyKey('shrol_example'),copyKey('shrol_another'));
});

test('inactive receive QRs cannot copy and repeated pending clicks do not duplicate writes',async t=>{
 let calls=0,release!:()=>void;const pending=new Promise<void>(resolve=>{release=resolve;});
 clipboard(t,async()=>{calls++;await pending;});
 await qrClick({...receive,active:false})();assert.equal(calls,0);
 const click=qrClick(receive),first=click();await click();assert.equal(calls,1);
 release();await first;await click();assert.equal(calls,2);
});

test('denied clipboard writes are caught and the QR action remains retryable',async t=>{
 let calls=0;clipboard(t,async()=>{if(++calls===1)throw new Error('Permission denied');});
 const click=qrClick(receive);
 await assert.doesNotReject(click());await assert.doesNotReject(click());assert.equal(calls,2);
});

test('the first route verification omits its attempt suffix while later retries retain it',()=>{
 for(const attempt of [undefined,1]){
  const html=renderToStaticMarkup(createElement(NativeTorHealth,{health:{status:{phase:'ready',generation:1},check:'checking',attempt}}));
  assert.match(html,/Verifying private route/);assert.doesNotMatch(html,/try 1/);
 }
 const retry=renderToStaticMarkup(createElement(NativeTorHealth,{health:{status:{phase:'ready',generation:1},check:'checking',attempt:2}}));
 assert.match(retry,/Verifying private route · try 2/);
});

test('controlled Tor disclosure activation forwards its next state and renders the owner state',()=>{
 let owner=false,click:(()=>void)|undefined;
 function Capture(){
  const view=NativeTorHealth({open:owner,onOpenChange:open=>{owner=open;}});
  click=find(view,node=>node.type==='button'&&node.props.className==='native-tor-trigger')?.props.onClick;
  return view;
 }
 assert.match(renderToStaticMarkup(createElement(Capture)),/aria-expanded="false"/);assert.ok(click);click();
 assert.equal(owner,true);assert.match(renderToStaticMarkup(createElement(Capture)),/aria-expanded="true"/);click!();assert.equal(owner,false);
});

test('a mouse hovering the compact Tor control opens its panel, a touch does not, and a click pins a hover-opened panel',()=>{
 type Handlers={onPointerEnter:(event:{pointerType:string})=>void;onClick:()=>void};
 let owner=false,view:ReactNode;
 function Capture(){view=NativeTorHealth({compact:true,open:owner,onOpenChange:open=>{owner=open;}});return view;}
 renderToStaticMarkup(createElement(Capture));
 const host=find(view,node=>node.type==='div'&&node.props.className==='native-tor-health')?.props as unknown as Handlers,trigger=find(view,node=>node.type==='button'&&node.props.className==='native-tor-trigger')?.props as unknown as Handlers;
 host.onPointerEnter({pointerType:'touch'});assert.equal(owner,false);
 host.onPointerEnter({pointerType:'mouse'});assert.equal(owner,true);
 trigger.onClick();assert.equal(owner,true);
});

test('opening either privacy panel replaces the other and stale close events preserve the new owner',()=>{
 let owner:Parameters<typeof walletPrivacyPanel>[0]=null;
 for(const [first,second]of [['tor','privacy'],['privacy','tor']] as const){
  owner=walletPrivacyPanel(null,{panel:first,open:true});
  owner=walletPrivacyPanel(owner,{panel:second,open:true});assert.equal(owner,second);
  owner=walletPrivacyPanel(owner,{panel:first,open:false});assert.equal(owner,second);
  owner=walletPrivacyPanel(owner,{panel:second,open:false});assert.equal(owner,null);
 }
});

test('onboarding privacy activation delegates native summary toggling to its disclosure owner',()=>{
 let summary:ReactElement<Props>|undefined;
 function Capture(){
  const view=WalletOnboarding({transport:'browser',setup:true,busy:false,phase:'',error:'',phrase:'',onPhraseChange:()=>{},onCreate:()=>{},onRestore:()=>{},onReconnect:()=>{}});
  summary=find(view,node=>node.type==='summary');return view;
 }
 renderToStaticMarkup(createElement(Capture));assert.ok(summary?.props.onClick);
 let prevented=false;(summary.props.onClick as unknown as (event:{preventDefault:()=>void})=>void)({preventDefault:()=>{prevented=true;}});
 assert.equal(prevented,true);assert.equal(summary.props['aria-expanded'],false);
});

test('Tor panel dismissal handles portaled content, outside pointers, Escape and listener cleanup',()=>{
 const events=new EventTarget(),host={},panel={};let closed=0,focused=0;
 const dispose=bindTorPanelDismiss(events,target=>target===host||target===panel,()=>closed++,()=>focused++);
 const dispatch=(type:string,target:unknown,key?:string)=>{const event=new Event(type);Object.defineProperties(event,{target:{value:target},key:{value:key}});events.dispatchEvent(event);};
 dispatch('pointerdown',host);dispatch('pointerdown',panel);assert.equal(closed,0);
 dispatch('keydown',panel,'Enter');assert.equal(closed,0);
 dispatch('pointerdown',{});assert.equal(closed,1);assert.equal(focused,0);
 dispatch('keydown',panel,'Escape');assert.equal(closed,2);assert.equal(focused,1);
 dispose();dispatch('pointerdown',{});dispatch('keydown',panel,'Escape');assert.equal(closed,2);assert.equal(focused,1);
});

test('Paste uses the native clipboard adapter and Bitcoin swaps keep the phone sheet open for the funding result',async()=>{
 const {readFileSync}=await import('node:fs');
 const source=(path:string)=>readFileSync(new URL(path,import.meta.url),'utf8');
 const wallet=source('../app/src/RollupWallet.tsx');
 assert.ok(wallet.includes("const paste=async()=>{let text='';try{text=await readWalletClipboard();}catch(error){const message=error instanceof Error?error.message:'';if(message===NO_PAYMENT_TEXT||message===TOO_LONG_TEXT)setCodeError(message===TOO_LONG_TEXT?'That text is too long to be an address or an invoice.':'Nothing to paste.');recipientNode.current?.focus();return;}if(text.trim())fill(text);else{setCodeError('Nothing to paste.');recipientNode.current?.focus();}};"),"nothing usable is said where To's other messages go; a refused permission still only focuses the field");
 assert.match(source('../src-tauri/capabilities/main.json'),/"clipboard-manager:allow-read-text"/);
 assert.match(source('../src-tauri/plugins/shielded-platform/build.rs'),/"clipboard_text"/);
 assert.match(source('../src-tauri/capabilities/main.json'),/"shielded-platform:allow-clipboard-text"/);
 assert.match(source('../src-tauri/plugins/shielded-platform/android/src/main/java/io/arkade/shielded/platform/ShieldedPlatformPlugin.kt'),/fun clipboardText\(invoke: Invoke\)/);
 const submit=/const submit=\(\)=>\{if\(quote\)\{([\s\S]*?)\},routeCopy/.exec(wallet)?.[1]??'';
 assert.doesNotMatch(submit.split('const handle=await quotes.send(')[0]!,/setSheetOpen\(false\)/,'the sheet does not close before the payment is prepared');
 assert.match(submit,/if\(mounted\.current&&quote\.railId!=='onchain-swap'\)setSheetOpen\(false\)/,'only other routes close the sheet when the payment starts');
 assert.match(wallet,/aria-busy=\{busy\|\|quoting\}>\{busy\|\|quoting\?<><span className="stock-spinner" aria-hidden="true"\/>/);
});

test('Send ignores a confirm in the quote\'s first moment and its route always restates the amount and recipient',async()=>{
 const {readFileSync}=await import('node:fs');
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.match(wallet,/const submit=\(\)=>\{if\(quote\)\{if\(!quotes\.confirmable\(quoteContext\)\)return;const from=draft\.current;let started=false,owns=false,made:PaymentHandle\|undefined;const dest=to\.trim\(\);[\s\S]*?void run\(/,'returns before run(), so no failed sheet opens');
 assert.ok(wallet.includes('review=shownQuote&&paymentReview(shownQuote,{to,raw:sendTarget(sendAsset,to,assetId?units:sendSats,maxSend),name:dest=>contactNameOf(names,dest)??contactNameOf(names,to.trim()),asset:assetId?assetText(units!,assetId,sendMeta):undefined})'));
 const review=readFileSync(new URL('../app/src/SendReview.tsx',import.meta.url),'utf8');
 assert.match(review,/<dl>\s*<dt>You send<\/dt><dd className="stock-review-amount">\{review\.send\}<\/dd>\s*<dt>To<\/dt><dd>/,'not only when there is a fee');
});

test('a wallet-announced action takes the sheet only when no user action owns it',async()=>{
 const {readFileSync}=await import('node:fs');
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes('created.onAction(handle=>{if(current()){actions.current!.track(handle);funds.update();quotes.clear();sheetOwner.announce(handle,handle.title,busyRef.current);}})'));
 assert.doesNotMatch(wallet,/sheetOwner\.watch\(handle,handle\.title\)/);
});

test('the wallet view has exactly one, visually hidden, h1',async()=>{
 const {readFileSync}=await import('node:fs');
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8'),glass=readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8');
 assert.equal(wallet.match(/<h1\b/g)?.length,1);assert.ok(wallet.includes('<header className="stock-header"><h1 className="visually-hidden">Shielded wallet</h1>'));
 assert.match(glass,/^\.visually-hidden\{position:absolute;width:1px;height:1px;[^}]*clip-path:inset\(50%\)/m);
});

test('a stopped pool is a terminal state: no spinner and no aria-busy',async()=>{
 const {readFileSync}=await import('node:fs');
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8'),stock=readFileSync(new URL('../app/src/stock-wallet.css',import.meta.url),'utf8');
 assert.ok(wallet.includes(`{!ready&&<section className="stock-card stock-loading" aria-busy={pool?.phase!=='blocked'||undefined}>{pool?.phase!=='blocked'&&<span className="stock-spinner" aria-hidden="true"/>}<div><h2>{pool?pool.phase==='blocked'?'The pool is stopped'`));
 assert.match(stock,/\.stock-loading>:only-child\{grid-column:1\/-1\}/,'the text keeps the full row without the spinner');
});

test('the desktop section switcher is an honest navigation of buttons with aria-current, not a keyless tablist',async()=>{
 const {readFileSync}=await import('node:fs');
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 const nav=/\{!docked&&<nav ref=\{mainTabsNode\}[\s\S]*?<\/nav>\}/.exec(wallet)?.[0]??'';
 assert.match(nav,/aria-label="Wallet sections"/);assert.match(nav,/aria-current=\{tab===name\?'page':undefined\}/);
 assert.doesNotMatch(nav,/role=|aria-selected|aria-controls/);
});

test('Send To and the restore phrase field are tied to the errors about them',async()=>{
 const {readFileSync}=await import('node:fs');
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8'),onboarding=readFileSync(new URL('../app/src/WalletOnboarding.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes(`spellCheck={false} aria-invalid={!!(codeError||recipientError)||undefined} aria-describedby={[codeError&&'stock-to-error',recipientError&&'stock-recipient-error'].filter(Boolean).join(' ')||undefined}/>`));
 assert.ok(wallet.includes('{codeError&&<p id="stock-to-error" className="stock-blocked" role="alert">{codeError}</p>}'));
 assert.ok(wallet.includes('{recipientError&&<p id="stock-recipient-error" className="stock-blocked" role="alert">{recipientError}</p>}'));
 assert.ok(onboarding.includes('{error&&(opening&&stalled?<details className="wallet-onboarding-options"><summary>Details</summary>{error}</details>:<p id={errorId} className="wallet-onboarding-error" role="alert">{error}</p>)}'),'a stalled opening has no form for the id to describe');
 assert.ok(onboarding.includes('aria-invalid={!!error||undefined} aria-describedby={`${restoreId} ${error?`${errorId} ${warningId}`:warningId}`}'));
});

test('copy buttons keep a polite live region and a denied clipboard is caught, not left unhandled',async t=>{
 const {CopyButton}=await import('../app/src/components.tsx');
 for(const props of [{value:'x'},{value:'x',label:'Copy address'}]){
  const html=renderToStaticMarkup(createElement(CopyButton,props));
  assert.match(html,/<\/button><span class="visually-hidden" role="status"><\/span>$/,'a sibling, since a button\'s children are presentational');
 }
 let calls=0;clipboard(t,async()=>{calls++;throw new Error('Permission denied');});
 let click:(()=>Promise<void>)|undefined;
 function Capture(){const view=CopyButton({value:'x'});click=find(view,node=>node.type==='button')?.props.onClick;return view;}
 renderToStaticMarkup(createElement(Capture));assert.ok(click);
 await assert.doesNotReject(click());assert.equal(calls,1);
});

test('every end of a user action releases the sheet, including the busy flag cleared after a created wallet opens',async()=>{
 const {readFileSync}=await import('node:fs');
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes('useEffect(()=>{if(!busy&&!busyRef.current)sheetOwner.release();},[busy]);'));
 assert.equal(wallet.match(/busyRef\.current=false;/g)?.length,wallet.match(/busyRef\.current=false;setBusy\(false\);/g)?.length,'busy mirrors busyRef wherever it clears');
});

test('an asset quote restates the sats its route carries with the asset',async()=>{
 const {readFileSync}=await import('node:fs');
 const review=readFileSync(new URL('../app/src/SendReview.tsx',import.meta.url),'utf8');
 assert.ok(review.includes('send:o.asset&&quote.amount>0?`${amount} with ${sats(quote.amount)} sats`:amount'),'the withdraw rail carries the typed sats or dust; the shielded rail carries none, so says nothing');
});

test('on phones every mini button, both Back controls and a text link offer a 44 px target, the last three without moving their text',async()=>{
 const {readFileSync}=await import('node:fs');
 const glass=readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8'),onboarding=readFileSync(new URL('../app/src/wallet-onboarding.css',import.meta.url),'utf8');
 assert.ok(glass.includes('@media(max-width:600px){.stock-page button.stock-mini{min-height:44px}.stock-page .stock-card button.stock-textlink:not(.stock-max){padding-block:12.5px;margin-block:-12.5px}.stock-page .stock-security-subview button.stock-security-back{min-height:44px;margin-block:-6px}}')); assert.match(onboarding,/@media\(max-width:600px\) \{\r?\n \.wallet-onboarding-back \{padding-block:12\.5px;margin-top:-8\.5px;margin-bottom:25\.5px\}\r?\n\}\r?\n@media\(max-width:600px\) and \(max-height:720px\) \{\r?\n \.wallet-onboarding-back \{margin-bottom:11\.5px\}\r?\n\}/,'4 + 8.5 px each side makes 44; the margins give the 8.5 px back, below as well, against both bottom margins');
});

test('an activity row gives its amount up to 60% of the row and its label the rest, and a recovery quote inside it stacks on phones',async()=>{
 const {readFileSync}=await import('node:fs');
 const stock=readFileSync(new URL('../app/src/stock-wallet.css',import.meta.url),'utf8'),glass=readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8');
 assert.ok(stock.includes('.stock-history summary{display:grid;grid-template-columns:minmax(0,1fr) fit-content(60%);'));
 assert.ok(stock.includes('.stock-kind{display:inline-flex;align-items:flex-start;')&&stock.includes('margin-top:5px;margin-top:calc(.5lh - 4px);'),'the dot stays on a wrapped label\'s first line, and on the 18 px line where lh is unknown');
 assert.ok(stock.includes('@media(max-width:600px){.stock-history dd:has(>.stock-copy),.stock-history dd:has(>.stock-address){grid-column:1/-1}.stock-history dl dl{grid-template-columns:minmax(0,1fr);gap:2px 0}'));
 assert.ok(glass.includes('.stock-page .stock-history .stock-address>dl{margin:0;padding:0;border:0;border-radius:0;background:none}'));
});
