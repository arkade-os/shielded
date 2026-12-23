import assert from 'node:assert/strict';
import {existsSync,readFileSync,statSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {dirname,relative,resolve} from 'node:path';
import {test} from 'node:test';
import {createElement,Fragment} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {build} from 'vite';
import {sheets,walletSource} from './fixtures/styles.ts';
import {FIRST_RUN} from './fixtures/gallery/first-run.ts';
import {BACKUP} from './fixtures/gallery/backup.ts';
import {SETTINGS} from './fixtures/gallery/settings.ts';
import {SEND} from './fixtures/gallery/send.ts';
import {STATUS} from './fixtures/gallery/status.ts';
import {ACTIVITY_DETAIL} from './fixtures/gallery/activity-detail.ts';
import {CONTACTS} from './fixtures/gallery/contacts.ts';
import {RECEIVE} from './fixtures/gallery/receive.ts';
import {NATIVE} from './fixtures/gallery/native.ts';
import {UPDATES} from './fixtures/gallery/updates.ts';
import {PUBLIC} from './fixtures/gallery/public.ts';

registerHooks({load:(url,context,next)=>url.endsWith('.css')?{format:'module',source:'export {}',shortCircuit:true}:next(url,context)});
const narrow=(query:string)=>({matches:query==='(max-width:760px)',media:query,addEventListener(){},removeEventListener(){}});
Object.assign(globalThis,{matchMedia:narrow});
const {COPIED,MARKUP,STATES}=await import('../app/gallery/states.tsx');

// id, then a phrase the component itself renders for that state; a state with a play step names what is on screen before it.
const EXPECTED=[...FIRST_RUN,...BACKUP,...SETTINGS,...SEND,...STATUS,...ACTIVITY_DETAIL,...CONTACTS,...RECEIVE,...NATIVE,...UPDATES,...PUBLIC];
const text=(html:string)=>html.replace(/<[^>]*>/g,'').replaceAll('&#x27;','\'').replaceAll('&quot;','"').replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&');

test('the gallery\'s state ids are this list, unique and in this order',()=>{
 const ids=STATES.map(state=>state.id);
 assert.equal(new Set(ids).size,ids.length,'unique');
 assert.deepEqual(ids,EXPECTED.map(([id])=>id));
});

test('every state renders from its fixture alone and shows its own words',()=>{
 const missing=EXPECTED.filter(([id,...phrases])=>{const state=STATES.find(candidate=>candidate.id===id);if(!state)return true;const shown=text(renderToStaticMarkup(createElement(Fragment,null,state.render())));return !phrases.every(phrase=>shown.includes(phrase));});
 assert.deepEqual(missing,[]);
});

function renderState(id:string){
 const state=STATES.find(candidate=>candidate.id===id);
 assert.ok(state,id);
 return renderToStaticMarkup(createElement(Fragment,null,state.render()));
}

test('Bitcoin receive only shows the copy action and QR after registration',()=>{
 const pending=renderState('receive-bitcoin-starting'),ready=renderState('receive-bitcoin');
 assert.doesNotMatch(pending,/receive-qr-wrap|Copy address|New Bitcoin address/);
 assert.match(ready,/aria-label="Copy bitcoin address from QR code"/);
 assert.match(ready,/id="receive-tab-bitcoin" aria-selected="true"/);
});

test('wallet sync with no available balance shows a placeholder instead of a number',()=>{
 const html=renderState('status-sync-syncing');
 assert.match(html,/<strong aria-hidden="true"><span>···<\/span><\/strong>/);
 assert.doesNotMatch(html,/184,250/);
});

test('inline press answers in Send and Receive follow their action button',()=>{
 const missingControl=STATES.filter(({group})=>group==='send'||group==='receive').filter(({id,group})=>{
  const html=renderState(id);
  const answer=html.indexOf('<p class="stock-blocked" role="status">');
  const control=group==='send'?'Merge two notes':'Shield again';
  return answer!==-1&&!html.slice(0,answer).includes(`>${control}</button>`);
 }).map(({id})=>id);
 assert.deepEqual(missingControl,[]);
});

test('press answer fixtures keep the answer beside its control',()=>{
 for(const [id,...phrases] of EXPECTED.filter(([id])=>id.startsWith('receive-shield-')||id.startsWith('send-combine-')||id.startsWith('receive-renew-')||id.startsWith('status-fee-')||id==='status-renew-busy')){
  if(['status-fee-accepted','status-fee-failed'].includes(id))continue;
  const shown=text(renderState(id));
  const control=phrases.find(phrase=>/^(Accept the new fee|Renew|Renew expiring sats|Shield again|Merge two notes)$/.test(phrase))!;
  const answer=phrases[phrases.indexOf(control)+1]!;
  assert.ok(shown.indexOf(control)>=0&&shown.indexOf(answer)>shown.indexOf(control),id);
 }
 assert.doesNotMatch(text(renderState('receive-shield-near-expiry')),/Renew them first|Renew expiring sats/);
});

test('the waiting invoice encodes the payer amount shown in its description',()=>{
 const html=renderState('receive-invoice-waiting');
 const amount=html.match(/<p class="receive-description">Waiting for a payment of ([\d,]+) sats\./)?.[1];
 assert.ok(amount);
 const hrp=html.match(/<code>(lntbs\d+[munp]?)1/)?.[1];
 assert.equal(hrp,`lntbs${Number(amount.replaceAll(',',''))*10}n`);
});

test('the expand control identifies a full invoice or address',()=>{
 assert.match(renderState('receive-invoice-waiting'),/<button[^>]*class="receive-address-value"[^>]*title="Show full invoice"/);
 assert.match(renderState('receive-shielded'),/<button[^>]*class="receive-address-value"[^>]*title="Show full address"/);
});

test('Unified fixtures include Receive details with the fee and payout terms',()=>{
 for(const {id} of STATES.filter(state=>state.group==='receive')){
  const html=renderState(id);
  if(!/id="receive-tab-unified"[^>]*aria-selected="true"/.test(html))continue;
  assert.match(html,/<details class="stock-more"><summary>Receive details<\/summary><p class="stock-muted">This pool charges [^<]+<\/p><p class="stock-muted">This Lightning address pays one Arkade payout address at a time, [^<]+Payouts of at least [^<]+<\/p><\/details>/,id);
 }
});

for(const [id,message] of [
 ['receive-unified-receiver-failed','Can’t reach the wallet’s servers. Check your connection.'],
 ['receive-unified-receiver-stalled','Private receive did not finish starting. Use Restart private receive.'],
] as const){
 test(`${id} shows the receiver alert and restart control`,()=>{
  const html=renderState(id);
  assert.match(html,/<div class="receive-empty" role="status">.*?<span>Unified address unavailable<\/span><\/div>/);
  assert.match(html,/<div class="receive-action"><button type="button" class="stock-primary stock-mini">Restart private receive<\/button><\/div>/);
  assert.ok(html.includes(`<p class="stock-blocked" role="alert">${message}</p>`));
  assert.doesNotMatch(html,/class="receive-description"/);
 });
}

test('a Bitcoin code that is missing, refused or below the minimum promises no address, and shows no code to pay',()=>{
 for(const id of ['receive-bitcoin-start-failed','receive-bitcoin-stalled','receive-bitcoin-refused','receive-bitcoin-too-small']){
  const html=renderState(id);
  assert.doesNotMatch(html,/class="receive-description"/,id);
  assert.doesNotMatch(html,/class="stock-qr"|Copy address|Copy payment link/,id);
 }
 assert.match(renderState('receive-bitcoin-detected'),/<p class="receive-description">Your private balance updates after confirmation, boarding and shielding\. Open this wallet again within a few days of the payment, so it can move the money into your private balance\.<\/p>/);
});

test('while the check of unconfirmed payments fails, the notice below it does not promise another check',()=>{
 assert.doesNotMatch(renderState('status-pending-check-failed'),/It checks about every minute/);
 assert.match(renderState('status-pending'),/It checks about every minute\./);
});

test('a stalled receiver with a saved name keeps its code and offers restart',()=>{
 const html=renderState('receive-unified-saved-receiver-stalled');
 assert.match(html,/<code>k7qm2x9wdj@lnurl\.mutinynet\.arkade\.sh<\/code>/);
 assert.match(html,/<div class="receive-action"><button type="button" class="stock-primary stock-mini">Restart private receive<\/button><\/div>/);
 assert.match(html,/<p class="receive-description">Any Lightning wallet can pay this address\.<\/p>/);
});

test('invalid input hides the code while stalled receiver restart stays available',()=>{
 const html=renderState('receive-unified-receiver-stalled-invalid-amount');
 assert.match(html,/<input[^>]*aria-invalid="true"[^>]*value="0"/);
 assert.doesNotMatch(html,/class="receive-qr-control"|<code>k7qm2x9wdj@lnurl\.mutinynet\.arkade\.sh<\/code>/);
 assert.doesNotMatch(html,/class="receive-description"/);
 assert.match(html,/<div class="receive-action"><button type="button" class="stock-primary stock-mini">Restart private receive<\/button><\/div>/);
});

for(const [id,code,description] of [
 ['receive-unified-startup-failed',/<code>k7qm2x9wdj@lnurl\.mutinynet\.arkade\.sh<\/code>/,true],
 ['receive-invoice-startup-failed',/<div class="receive-empty" role="status">.*?<span>No invoice to show\.<\/span><\/div>/,false],
] as const){
 test(`${id} shows the startup alert, reload action and cause in Details`,()=>{
  const html=renderState(id);
  assert.match(html,code);
  assert.match(html,/<section class="stock-warning" role="alert"><span>Lightning couldn’t start\.<\/span><p><button type="button" class="stock-ghost stock-mini">Try again<\/button><\/p><details><summary>Details<\/summary>Failed to fetch<\/details><\/section>/);
  assert.doesNotMatch(html,/Restart private receive|Lightning is still starting…/);
  assert.equal(/class="receive-description"/.test(html),description);
 });
}

test('the ordinary Lightning notice offers reload, dismiss and details',()=>{
 assert.match(renderState('status-lightning-notice'),/<section class="stock-warning" role="status"><span>A Lightning or Bitcoin payment hit a problem\.<\/span><p><button type="button" class="stock-ghost stock-mini">Reload<\/button><button type="button" class="stock-ghost stock-mini">Dismiss<\/button><\/p><details><summary>Details<\/summary>A saved Lightning receipt is unavailable; it remains unchanged\.<\/details><\/section>/);
});

test('the busy Lightning notice offers only dismissal',()=>{
 assert.match(renderState('status-lightning-busy'),/<section class="stock-warning" role="status"><span>This payment is running in another tab\. It continues there, and this tab takes it over if that tab closes\.<\/span><p><button type="button" class="stock-ghost stock-mini">Dismiss<\/button><\/p><\/section>/);
});

for(const kind of ['expiring','past','swept','mixed','private','dust']){
 test(`Home expiry shows one persistent notice for ${kind}`,()=>{
  const notices=renderState(`status-expiry-${kind}`).match(/<section class="stock-warning" role="status">.*?<\/section>/g)??[];
  assert.equal(notices.length,1);
  assert.doesNotMatch(notices[0]!,/Dismiss/);
  assert.equal((notices[0]!.match(/ sats expired\./g)??[]).length,kind==='expiring'?0:1);
  assert.equal((notices[0]!.match(/Renew brings them back\./g)??[]).length,kind==='expiring'||kind==='private'?0:1);
  assert.equal((notices[0]!.match(/<button[^>]*>Renew<\/button>/g)??[]).length,kind==='private'?0:1);
 });
}

test('private Arkade Receive shows how to turn private networking off without a Renew button or promise',()=>{
 const html=renderState('receive-arkade-private');
 assert.match(html,/<summary>How to turn it off<\/summary>/);
 assert.doesNotMatch(html,/<button[^>]*>Renew(?: expir(?:ed|ing) sats)?<\/button>|Renew brings them back\./);
});

test('expired-only Arkade Receive names the sats its Renew button is for',()=>{
 const html=renderState('receive-arkade-expired');
 assert.match(html,/<button[^>]*>Renew expired sats<\/button>/);
 assert.doesNotMatch(html,/sats expire within/);
});

test('the native sync error fixture puts the compact connection and Lock in the header controls',()=>{
 const header=renderState('status-sync-error-native').match(/<header class="stock-header">[\s\S]*?<\/header>/)?.[0]??'';
 assert.match(header,/<div class="app-header-status"><div class="native-wallet-controls"><div class="native-tor-health"[^>]*data-compact="true"[^>]*><button\b[^>]*class="native-tor-trigger"/);
 assert.match(header,/<button class="native-wallet-lock" type="button" aria-label="Lock wallet">[\s\S]*?<\/button><\/div><button\b[^>]*aria-label="Settings"/);
});

test('paid invoice states show their outcome without an invoice description',()=>{
 for(const id of ['receive-invoice-paid','receive-invoice-received','receive-invoice-paid-outcome']){
  assert.doesNotMatch(renderState(id),/class="receive-description"/,id);
 }
});

test('a failed swap shows its outcome without an invoice description',()=>{
 assert.doesNotMatch(renderState('receive-invoice-swap-failed'),/class="receive-description"/);
});

test('invoice outcome states keep the exact amount field and its remove button',()=>{
 for(const id of ['receive-invoice-paid','receive-invoice-received','receive-invoice-paid-outcome','receive-invoice-swap-failed']){
  const html=renderState(id);
  assert.match(html,/<input\b[^>]*aria-label="Exact amount in sats"/,id);
  assert.match(html,/<button\b[^>]*aria-label="Remove amount"/,id);
 }
});

test('retry focus destinations render with a programmatic tab stop',()=>{
 const render=(id:string)=>renderToStaticMarkup(createElement(Fragment,null,STATES.find(state=>state.id===id)!.render()));
 assert.match(render('receive-invoice-limits-failed'),/<div class="receive-stage" tabindex="-1">[\s\S]*?<div class="receive-empty" role="status">/);
 assert.match(render('receive-invoice-waiting'),/<div class="receive-stage" tabindex="-1">/);
 assert.match(render('tx-missing'),/<div class="tx-sheet-read" tabindex="-1" aria-live="polite">/);
});

test('the claim reading state exposes its card as a focus destination',()=>{
 const state=STATES.find(candidate=>candidate.id==='reach-claim-reading');
 assert.ok(state);
 assert.match(renderToStaticMarkup(createElement(Fragment,null,state.render())),/<section class="stock-card" tabindex="-1"><h2>A claim link for you<\/h2>/);
});

test('every opening tag the gallery\'s page wrapper copies still stands in RollupWallet.tsx, once',()=>{
 const wallet=readFileSync('app/src/RollupWallet.tsx','utf8');
 assert.ok(MARKUP.length>=20);
 for(const pin of MARKUP)assert.equal(wallet.split(pin).length,2,pin);
});

test('the gallery drops exactly the app\'s entry-bound plugins, by names the app config really has',async()=>{
 const [{default:app},{default:gallery,DROPPED,pluginNames}]=await Promise.all([import('../app/vite.config.ts'),import('../app/vite.gallery.config.ts')]);
 const own=pluginNames(app.plugins),kept=pluginNames(gallery.plugins);
 for(const name of DROPPED)assert.ok(own.includes(name),`app/vite.config.ts has no plugin named ${name}`);
 assert.deepEqual(kept.filter(name=>DROPPED.includes(name)),[]);
 assert.deepEqual(kept,own.filter(name=>!DROPPED.includes(name)),'everything else is the app\'s own config');
});

test('every literal the gallery copies is still in the file it was copied from',()=>{
 for(const [file,literal,pin] of COPIED)assert.ok(pin.includes(literal)&&readFileSync(file,'utf8').includes(pin),`${file}: ${pin}`);
});

const read=(path:string)=>readFileSync(path,'utf8');
test('a state is marked ready only once each of its play steps has finished',()=>{
 assert.ok(read('app/gallery/main.tsx').includes('for(const step of state.play??[]){await new Promise(requestAnimationFrame);await step(root);}'));
});

/** Every file an HTML entry reaches through static imports, import() and new URL(…, import.meta.url). */
function graph(html:string){
 const files=new Set<string>(),missing:string[]=[],queue=[...read(html).matchAll(/<script[^>]*\ssrc="\/([^"]+)"/g)].map(m=>resolve(dirname(html),m[1]!));
 for(const file of queue){
  if(files.has(file))continue;files.add(file);
  if(!/\.(ts|tsx|mjs|js)$/.test(file))continue;
  const source=read(file),specs=[...source.matchAll(/^\s*(?:import|export)(?!\s+type\b)(?:[^'";]*?\sfrom)?\s*['"]([^'"]+)['"]/gm),...source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g),...source.matchAll(/new URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g)].map(m=>m[1]!.replace(/\?.*$/,''));
  for(const spec of specs){
   if(!spec.startsWith('.'))continue;
   const base=resolve(dirname(file),spec),found=[base,base+'.ts',base+'.tsx',base+'/index.ts'].find(path=>existsSync(path)&&statSync(path).isFile());
   if(found)queue.push(found);else missing.push(`${relative('.',file)} -> ${spec}`);
  }
 }
 return {files:[...files].map(file=>relative('.',file).replaceAll('\\','/')),missing};
}
const GALLERY=/^app\/(gallery\/|gallery\.html$|vite\.gallery\.config\.ts$)/;

test('the gallery imports the stylesheets app/src/main.tsx puts in the head, in the same order',()=>{
 const sheets=(file:string,prefix:string)=>[...read(file).matchAll(/^import '([^']+\.css)';$/gm)].map(m=>m[1]!.replace(prefix,'./'));
 const app=sheets('app/src/main.tsx','./');
 assert.ok(app.includes('./wallet-sheets.css')&&app.length>10);
 assert.deepEqual(sheets('app/gallery/main.tsx','../src/'),app);
});

test('nothing app/index.html loads, statically or lazily, reaches a gallery file',()=>{
 const app=graph('app/index.html'),gallery=graph('app/gallery.html');
 assert.deepEqual(app.missing,[],'every relative import resolves, so the walk is complete');
 assert.ok(app.files.includes('app/src/app.tsx')&&app.files.includes('app/src/RollupWallet.tsx')&&app.files.includes('app/src/SendReview.tsx'),'the walk follows main.tsx\'s import() into app.tsx and the wallet');
 assert.ok(gallery.files.includes('app/gallery/states.tsx')&&gallery.files.includes('app/src/SendReview.tsx'),'the same walk does find the gallery from its own page');
 assert.deepEqual(app.files.filter(file=>GALLERY.test(file)),[]);
});

test('the production build emits no gallery file and bundles no gallery module',async()=>{
 const result=await build({configFile:'app/vite.config.ts',logLevel:'silent',build:{write:false,emptyOutDir:false}});
 const outputs=(Array.isArray(result)?result:[result]).flatMap(bundle=>'output' in bundle?bundle.output:[]);
 assert.ok(outputs.some(item=>item.fileName==='index.html')&&outputs.some(item=>item.fileName==='sw.js'),'this is the app build');
 assert.deepEqual(outputs.filter(item=>/gallery/i.test(item.fileName)).map(item=>item.fileName),[]);
 const modules=outputs.flatMap(item=>item.type==='chunk'?item.moduleIds:[]).map(id=>relative('.',id).replaceAll('\\','/'));
 assert.ok(modules.includes('app/src/RollupWallet.tsx'));
 assert.deepEqual(modules.filter(id=>GALLERY.test(id)||/gallery/i.test(id)),[]);
});

test('the gallery itself builds, with its page and its own stylesheet',async()=>{
 const result=await build({configFile:'app/vite.gallery.config.ts',logLevel:'silent',build:{write:false,emptyOutDir:false}});
 const names=(Array.isArray(result)?result:[result]).flatMap(bundle=>'output' in bundle?bundle.output:[]).map(item=>item.fileName);
 assert.ok(names.includes('gallery.html')&&names.some(name=>/^assets\/gallery-.*\.css$/.test(name)),names.join(' '));
});

const phoneBlocks=sheets().matchAll(/@media\(max-width:600px\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g);
const phoneRules=[...phoneBlocks].flatMap(([,block])=>[...block!.matchAll(/([^{}]+)\{([^{}]*)\}/g)]);
const phoneDeclarations=(selector:string)=>phoneRules
 .filter(([,selectors])=>selectors!.split(',').some(value=>value.trim()===`.stock-page ${selector}`))
 .map(([,,declarations])=>declarations)
 .join(';');

for(const [name,selector] of [
 ['Max','.stock-card button.stock-max'],
 ['See all','.stock-recent-head button'],
 ['Dismiss wallet status','.stock-sheet-status button'],
 ['transaction links','.stock-card button.stock-txlink'],
 ['Show all of it','.stock-copy .stock-code'],
 ['receive address','.receive-portal .receive-address-value'],
 ['warning Details','.stock-warning details>summary'],
 ['additional details','.stock-more summary'],
 ['Mutinynet details','details.stock-warning.stock-network>summary'],
 ['Save recovery package','a.stock-ghost.stock-mini[download]'],
] as const){
 test(`the phone-size ${name} target has a 44px minimum height`,()=>{
  assert.match(phoneDeclarations(selector),/\bmin-height:44px\b/,selector);
 });
}

test('the phone-size wallet status dismiss button has a 44px minimum width',()=>{
 assert.match(phoneDeclarations('.stock-sheet-status button'),/\bmin-width:44px\b/);
});

test('the phone-size Max button has a separate grid column from the amount field',()=>{
 assert.match(phoneDeclarations('.stock-card button.stock-max'),/\bposition:static\b/);
 assert.match(phoneDeclarations('.stock-card button.stock-max'),/\bgrid-column:2\b/);
 assert.match(phoneDeclarations('.stock-amount:has(> .stock-max)>label'),/\bgrid-column:1\b/);
});

const reachDeclarations=(selector:string)=>phoneRules
 .filter(([,selectors])=>selectors!.split(',').some(value=>value.trim()===selector))
 .flatMap(([,,body])=>body!.split(';'));

for(const [name,selector,required] of [
 ['See all','.stock-page .stock-recent-head button',['min-width:44px']],
 ['passkey checkbox label','.wallet-onboarding-options>label',['padding-block:13px','margin-block:-9px']],
 ['passkey Options disclosure','.wallet-onboarding-options[open]>summary',['inset-block-start:-9px','padding-block-start:18px']],
] as const){
 test(`the phone-size ${name} has its touch sizing`,()=>{
  for(const declaration of required)assert.ok(reachDeclarations(selector).includes(declaration),`${selector} needs ${declaration}`);
 });
}

type TouchExtender=[name:string,selector:string,inset:string,clip?:string];
for(const [name,selector,inset,clip] of [
 ['About your privacy','.wallet-onboarding-privacy>summary','0 0 -14px'],
 ['soundbar steps','.stock-page .stock-soundbar button.stock-soundbar-toggle','-5px'],
 ['soundbar dismiss','.stock-page .stock-soundbar button.stock-soundbar-dismiss','-7px 0'],
 ['balance notice dismiss','.stock-page .wallet-balance-notice>button','-10px','inset(0 round 0 20px 20px 0)'],
 ['browser explorer link','.stock-page .tx-sheet>p.stock-muted>a','-13px 0 -14px'],
 ['unknown send Details','.stock-page .stock-review>.stock-caution+details>summary','-25px 0 0'],
] satisfies TouchExtender[]){
 test(`the phone-size ${name} extends touch reach beyond its painted box`,()=>{
  const declarations=reachDeclarations(`${selector}::after`);
  const required=["content:''",'position:absolute','background:transparent',`inset:${inset}`];
  if(clip)required.push(`clip-path:${clip}`);
  for(const declaration of required)assert.ok(declarations.includes(declaration),`${selector}::after needs ${declaration}`);
  if(name!=='soundbar steps')assert.ok(reachDeclarations(selector).includes('position:relative'),selector);
 });
}
