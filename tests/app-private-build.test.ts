import assert from 'node:assert/strict';
import {existsSync,readFileSync,statSync} from 'node:fs';
import {dirname,relative,resolve} from 'node:path';
import {test} from 'node:test';
import {parseAst} from 'vite';
import {markPrivateFetch,privatePoolPage} from '../src/shielded/network-privacy.ts';
import {poolApiOf} from '../src/shielded/pool.ts';
import {releaseLine} from '../app/src/rollup-client.ts';

const read=(path:string)=>readFileSync(path,'utf8');
type Node={type:string;start:number;end:number;name?:string;[key:string]:unknown};
const children=(node:Node)=>Object.entries(node).flatMap(([key,value])=>key==='parent'?[]:(Array.isArray(value)?value:[value]).filter((child):child is Node=>typeof (child as Node|null)?.type==='string'));
// An import() may run only in the app or screen function handed to bootInOrder, or in the install closure; the gate runs before the install resolves, so it may not import.
function earlyImports(source:string):string[]{
 const nodes:{node:Node;parents:Node[]}[]=[],walk=(node:Node,parents:Node[])=>{nodes.push({node,parents});for(const child of children(node))walk(child,[...parents,node]);};
 walk(parseAst(source,{lang:'tsx'}) as unknown as Node,[]);
 const boots=nodes.filter(({node})=>node.type==='CallExpression'&&(node.callee as Node).name==='bootInOrder');
 if(boots.length!==1)return [`${boots.length} bootInOrder calls`];
 const boot=boots[0]!.node,allowed=new Set<Node>(),names=new Set(['install']),fn=(node:Node|undefined)=>node&&/Function/.test(node.type)?node:undefined;
 for(const property of (((boot.arguments as Node[])[1]?.properties)??[]) as Node[])if(['app','screen'].includes((property.key as Node).name!)){const value=property.value as Node;if(value.type==='Identifier')names.add(value.name!);else if(fn(value))allowed.add(value);}
 const install=new Set<Node>();
 for(const {node} of nodes)if(node.type==='VariableDeclarator'&&names.has((node.id as Node).name!)){const init=node.init as Node;for(const value of init?.type==='ConditionalExpression'?[init.consequent as Node,init.alternate as Node]:[init])if(fn(value)){allowed.add(value);if((node.id as Node).name==='install')install.add(value);}}
 const found:string[]=[],installs=nodes.filter(({node,parents})=>node.type==='ImportExpression'&&install.has(parents.findLast(parent=>fn(parent))!)).map(({node})=>node.source as Node);
 if(installs.length!==1||!/^\.\/private-install(\.ts)?$/.test(String(installs[0]!.value)))found.push(`the install closure imports ${installs.map(source=>source.type==='Literal'?String(source.value):source.type).join(', ')||'nothing'}, not exactly ./private-install`);
 for(const {node,parents} of nodes){
  if(node.type==='Identifier'&&names.has(node.name!)&&parents.at(-1)?.type!=='VariableDeclarator'&&(node.start<boot.start||node.end>boot.end))found.push(`${node.name} used outside bootInOrder at ${node.start}`);
  if(node.type==='ImportExpression'&&!allowed.has(parents.findLast(parent=>fn(parent))!))found.push(`import() at ${node.start}: ${source.slice(node.start,node.end)}`);
  if(node.type==='MemberExpression'&&(node.object as Node).type==='MetaProperty'&&/^glob/.test((node.property as Node).name??''))found.push(`import.meta.${(node.property as Node).name} at ${node.start}`);
 }
 return found;
}
const FLAGS=['SHIELDED_OHTTP_CONFIG','SHIELDED_NOSTR_GATEWAY','SHIELDED_NOSTR_RELAYS','SHIELDED_PUBLIC_ORIGIN'];

test('every private build flag is declared as an app-build ARG',()=>{
 const lines=read('Dockerfile.dokploy').split(/\r?\n/),start=lines.findIndex(line=>/ AS app-build$/.test(line)),end=lines.indexOf('RUN npm run build',start);
 assert.ok(start>=0&&end>start,'the app-build stage runs npm run build');
 const stage=lines.slice(start,end);
 for(const flag of FLAGS)assert.ok(stage.some(line=>new RegExp(`^ARG ${flag}(=|$)`).test(line)),flag);
});

test('every private define is declared for TypeScript',()=>{
 const block=/define:\s*\{([^}]*)\}/.exec(read('app/vite.config.ts'))?.[1]??'',declared=read('app/src/vite-env.d.ts');
 const names=[...block.matchAll(/(__SHIELDED_\w+__)\s*:/g)].map(m=>m[1]!).sort();
 assert.deepEqual(names,['__SHIELDED_NOSTR_GATEWAY__','__SHIELDED_NOSTR_RELAYS__','__SHIELDED_OHTTP_CONFIG__','__SHIELDED_POOL_ORIGIN__']);
 for(const name of names)assert.match(declared,new RegExp(`^declare const ${name}:string;$`,'m'),name);
});

test('main.tsx imports the app only after the private install has resolved, and nothing of it statically',()=>{
 const main=read('app/src/main.tsx');
 assert.deepEqual(staticGraph('app/src/main.tsx').files.filter(file=>!file.endsWith('.css')),['app/src/main.tsx','app/src/private-boot.ts','src/routes.ts']);
 assert.match(main,/void bootInOrder\(\(\)=>bootPrivate\(__NATIVE_BUILD__,install,location\.search,storage\),\{/,'bootInOrder runs the gate before the screen and the app');
 assert.deepEqual(earlyImports(main),[]);
 assert.match(main,/const screen=__NATIVE_BUILD__\?undefined:\(\)=>\{const route=routeScreen\(routePath\(location\.pathname\)\);return route==='wallet'\?import\('\.\/RollupWallet(\.tsx)?'\):route==='disclose'\?import\('\.\/Disclose(\.tsx)?'\):undefined;\};/,'a ternary on the define, so a native build starts nothing early');
 assert.equal(main.match(/import\('\.\/(RollupWallet|Disclose)(\.tsx)?'\)/g)?.length,2);
 assert.doesNotMatch(main,/await import\('\.\/(RollupWallet|Disclose)/);
 assert.equal(main.match(/import\('\.\/app(\.tsx)?'\)/g)?.length,1);
 assert.match(main,/const install=__SHIELDED_OHTTP_CONFIG__&&__SHIELDED_NOSTR_GATEWAY__\?\(\)=>codeLoaded\(import\('\.\/private-install(\.ts)?'\)\)\.then\(/,'a ternary on the defines, so an unpinned build folds the transport away; only the download, not the install, reads as a connection problem');
 assert.match(main,/closed:error=>root\?\.replaceChildren\(closedMessage\(error\)\)/);
});

test('an early import of the app is caught in each spelling listed here, not only the one main.tsx uses',()=>{
 const main=read('app/src/main.tsx'),before=main.indexOf('void bootInOrder(');
 assert.ok(before>0);
 for(const early of ['const early=import(`./app`);\n','void import("./app");\n','const warm=()=>import(\'./ap\'+\'p\');warm();\n','screen?.();\n','import.meta.glob(\'./app.tsx\');\n'])assert.notDeepEqual(earlyImports(main.slice(0,before)+early+main.slice(before)),[],early);
 const mutated=(from:string,to:string)=>{assert.ok(main.includes(from),from);return main.replace(from,to);};
 assert.notDeepEqual(earlyImports(mutated('void bootInOrder(()=>bootPrivate(__NATIVE_BUILD__,install,location.search,storage),{','void bootInOrder(()=>(import(\'./app\'),bootPrivate(__NATIVE_BUILD__,install,location.search,storage)),{')),[],'an import inside the gate runs before the install');
 assert.notDeepEqual(earlyImports(mutated('location.search,storage,location.origin)):undefined;','location.search,storage,location.origin)).then(x=>x,void import(`./app`)):undefined;')),[],'a second import inside the install closure runs before the install resolves');
});

test('one import-free module decides which screen a path opens, for the entry, the app and the server alike',()=>{
 assert.doesNotMatch(read('src/routes.ts'),/\bimport\b/);
 for(const file of ['app/src/main.tsx','app/src/app.tsx'])assert.match(read(file),/^import \{routePath,routeScreen\} from '\.\.\/\.\.\/src\/routes\.ts';$/m,file);
 assert.match(read('src/web.ts'),/^import \{routePath,routeScreen\} from '\.\/routes\.ts';$/m,'the server cannot import app/src: the runtime image copies src, packages and app/dist only');
 const app=read('app/src/app.tsx');
 assert.match(app,/const path=routePath\(location\.pathname\),route=routeScreen\(path\);/);
 assert.match(app,/route==='wallet'\?<Suspense fallback=\{walletLoading\}><RollupWallet\/><\/Suspense>:route==='disclose'\?<Suspense fallback=\{loading\}><Disclose\/><\/Suspense>:/);
 assert.doesNotMatch(app,/path==='\/(wallet|rollup|claim|verify|watch)'/,'no second copy of the route lists');
});

test('the app reaches the wallet, viewing and native screens only through import()',()=>{
 const app=read('app/src/app.tsx'),{files}=staticGraph('app/src/app.tsx');
 for(const screen of ['RollupWallet','Disclose','NativeWallet']){
  assert.match(app,new RegExp(`const ${screen}=lazy\\(\\(\\)=>import\\('\\./${screen}(\\.tsx)?'\\)\\);`),screen);
  assert.ok(!files.includes(`app/src/${screen}.tsx`),`${screen}: RollupWallet reads privateTransport() as it evaluates`);
 }
});

test('only constants and data evaluate both before the private install and in the app',()=>{
 const app=new Set(staticGraph('app/src/app.tsx').files);
 assert.deepEqual(staticGraph('app/src/private-install.ts').files.filter(file=>app.has(file)).sort(),['packages/protocol/src/rollup/constants.ts','src-tauri/android-signing.json','src/native-release.ts']);
});

const PREDICATES=/const lightningOn=nativeHost\|\|!PRIVATE\|\|initialPool\?\.privateLightning===true,batchStreams=nativeHost\|\|!PRIVATE;/;
test('a private wallet has Lightning exactly when its server says it carries it, and receive opens on the local code until a unified address is ready',()=>{
 const wallet=read('app/src/RollupWallet.tsx');
 assert.match(wallet,PREDICATES);
 assert.ok(wallet.includes(`const receiveMode=chosenReceiveMode??(lightningOn&&!localReceive?'unified':'shielded');`));
 assert.ok(wallet.includes('setLocalReceive(!unifiedAddress&&!lightningStartError&&!unifiedStalled&&!receiverError)'),'a failed, stalled or refused start opens Receive where it is named, not on the local code');
 assert.match(wallet,/<ReceivePortal [^>]*unified=\{lightningOn\}/);
 assert.ok(wallet.includes('const pairing=PRIVATE&&!nativeHost&&!status.privateLightning?undefined:createLightningWallet('),'no companion, so no Lightning request, against a server without the routes');
 assert.ok(wallet.includes('...(nativeHost?{...nativeSwapConfig(),executorUrl:nativeSessionUrl(EXECUTOR_BASE)}:PRIVATE?privateSwapConfig(PRIVATE):{})'),'a private wallet\'s swaps never use the default socket transport');
});

test('the native host reads a whole epoch of the pool in one page',()=>{
 assert.match(read('app/src/RollupWallet.tsx'),/\{networkPrivacy:true,fetcher:privateFetch,lnurlFetch,claimFetch,poolPage:100,/);
 const fetcher=markPrivateFetch((async()=>new Response('{}')) as unknown as typeof fetch);
 assert.equal(privatePoolPage(poolApiOf('',fetcher,100)),100,'a wallet configured that way asks for 100, rather than falling back to the default');
 assert.equal(privatePoolPage(poolApiOf('',fetcher)),50,'and the default is still what the browser\'s sealed mode narrows from');
 assert.match(read('src/rollup/http.ts'),/req\.query\.limit\?\?50\),100\)/,'and the pool serves a page that large');
});

test('in private mode the Lightning address details say what this site\'s server now sees, and how to recover older payouts',()=>{
 const wallet=read('app/src/RollupWallet.tsx'),line=/\{PRIVATE&&' With private networking on, this site\\'s server makes the requests to that service for you:([^\n]*?)'\}<\/p><\/details>/.exec(wallet)?.[1]??'';
 assert.match(line,/the server sees this Lightning address, its access token and your shielded address\./);
 assert.match(line,/to recover those, turn private networking off and open the wallet again\.$/);
});

// Static imports only: `import type` and import() add nothing to what a page must load before it paints.
function staticGraph(entry:string,skip:string[]=[]){
 const files=new Set<string>(),packages=new Set<string>(),queue=[resolve(entry)];
 for(const file of queue){
  if(files.has(file))continue;files.add(file);
  for(const [,spec] of read(file).matchAll(/^\s*(?:import|export)(?!\s+type\b)(?:[^'";]*?\sfrom)?\s*['"]([^'"]+)['"]/gm)){
   if(skip.includes(spec!))continue;
   if(!spec!.startsWith('.')){packages.add(spec!);continue;}
   const base=resolve(dirname(file),spec!);queue.push([base,base+'.ts',base+'.tsx'].find(path=>existsSync(path)&&statSync(path).isFile())!);
  }
 }
 return {files:[...files].map(file=>relative('.',file).replaceAll('\\','/')),packages:[...packages]};
}
const ENGINE=/^(@arkade-os\/|snarkjs$|circomlibjs$)/;
test('the landing paints without the wallet\'s engine: nothing it imports statically reaches the Arkade SDK, snarkjs, circomlibjs or pool.ts',()=>{
 for(const entry of ['app/src/ShieldedHome.tsx','app/src/app.tsx']){
  const {files,packages}=staticGraph(entry);
  assert.ok(files.includes('app/src/NativeDownloads.tsx')&&packages.includes('react'),`${entry}: the walk reaches the landing`);
  assert.deepEqual(packages.filter(name=>ENGINE.test(name)),[],entry);
  assert.ok(!files.includes('src/shielded/pool.ts'),entry);
 }
 assert.deepEqual(staticGraph('app/src/main.tsx').packages.filter(name=>!name.endsWith('.css')),[],'the entry reaches no package at all');
 assert.ok(staticGraph('app/src/private-install.ts').packages.includes('@arkade-os/sdk'),'the transport is reached only through private-install, which only a flagged pinned build imports');
});

test('the private boot never loads the swap package, whose Nostr module captures WebSocket as it evaluates',()=>{
 for(const file of ['app/src/main.tsx','app/src/private-boot.ts','app/src/private-install.ts','src/shielded/private-transport.ts','src/shielded/sealed-fetch.ts','src/shielded/network-privacy.ts','src/native/policy.ts'])assert.doesNotMatch(read(file),/from '@arkade-os\/swap|private-swap/,file);
 assert.match(read('src/shielded/private-swap.ts'),/from '@arkade-os\/swap\/nostr'/,'the swap\'s Nostr module is reached only from the lazily loaded wallet');
});

test('a private wallet offers no Bitcoin or renewal action its transport cannot carry, and Lightning only as its server carries it',()=>{
 const wallet=read('app/src/RollupWallet.tsx');
 assert.match(wallet,PREDICATES);
 assert.ok(wallet.includes(`placeholder={lightningOn?'Address or invoice':'Address'}`),'an invoice is offered only where Lightning runs, in a placeholder short enough for 390px');
 assert.match(read('app/src/wallet-glass.css'),/\.stock-page \.stock-card input::placeholder,\.stock-page \.stock-card textarea::placeholder\{color:var\(--slate\)\}/,'5.6:1 on the field');
 assert.ok(wallet.includes(`{lightningOn?' A Taproot Bitcoin address uses a swap.`));
 assert.ok(wallet.includes(`{batchStreams?' Other Bitcoin addresses use a batch swap.`));
 assert.ok(wallet.includes(`{!lightningOn?' This server does not carry Lightning payments over private networking yet.'`));
 assert.ok(wallet.includes(`{lightningOn&&to.trim()&&`));
 assert.match(wallet,/expiryAction=\{batchStreams,/);
 assert.match(wallet,/<WalletExpiryNotice[^\n]+\{\.\.\.expiryAction\}/);
 assert.match(wallet,/<WalletExpiryReceive[^\n]+\{\.\.\.expiryAction\}/);
 const expiry=read('app/src/wallet-expiry.tsx');
 assert.match(expiry,/^import \{PRIVATE_FLAG\} from '\.\/private-boot(\.ts)?';$/m);
 assert.ok(expiry.includes('turn private networking off: remove {PRIVATE_FLAG} from this site&apos;s local storage, then open this page again without ?private=1 in its address.'));
 assert.ok(read('app/src/private-boot.ts').includes("To turn private networking off, remove ${PRIVATE_FLAG} from this site's local storage, then open this page again without ?private=1 in its address."),'a link with ?private=1 sets the flag again on reload');
});

const TICK_EFFECT=/useEffect\(\(\)=>\{\s*if\(!wallet\|\|!nativeHost&&!PRIVATE\)return;([\s\S]*?)\},\[([^\]]*)\]\);/;
test('a private wallet reconciles its journal on every tick and caps its shields',()=>{
 const wallet=read('app/src/RollupWallet.tsx'),effect=TICK_EFFECT.exec(wallet),body=effect?.[1]??'';
 assert.match(body,/nativeHost\?reconcileNativeJournal\([^\n]*POOL_ORIGIN,wallet\):PRIVATE!\.reconcile\(wallet\)/);
 assert.match(body,/\.then\(\(\{pending,releasable\}\)=>\{if\(live\)\{setNativePending\(pending\);setJournalError\(''\);setReleasable\(releasable\);\}\},error=>\{if\(live\)setJournalError\(errorText\(error\)\);\}\)/,'a failed check is its own state and claims no unresolved payment; a later success clears it');
 assert.doesNotMatch(body,/setNativePending\(true\)/);
 assert.match(body,/\.then\(pending=>\(\{pending,releasable:nativeHost\?releasableNativeJournal\(POOL_ORIGIN\):PRIVATE!\.journal\.releasable\(PRIVATE!\.poolOrigin\)\}\)\)/,'counted after every check, inside its catch, so a journal that cannot load never throws from render');
 assert.doesNotMatch(body,/setPoolError/,'a journal error never replaces a startup error');
 assert.doesNotMatch(wallet,/\{ready&&journalError&&/);
 assert.match(effect?.[2]??'',/\btick\b/);
 assert.match(wallet,/:PRIVATE\?\{[^\n]*maxShieldCoins:PRIVATE_SHIELD_COINS/);
});

test('every tick hands the journal the wallet itself, on the native path as much as the sealed one',()=>{
 const effect=TICK_EFFECT.exec(read('app/src/RollupWallet.tsx'));
 assert.match(effect?.[1]??'',/void \(nativeHost\?reconcileNativeJournal\([^\n]*,wallet\):PRIVATE!\.reconcile\(wallet\)\)\s*\.then\(/);
 assert.match(effect?.[2]??'',/\bwallet\b/);
});

test('the pending banner offers to stop waiting only when a shielding past its grace waits, behind a confirm of its own, on either private path',()=>{
 const wallet=read('app/src/RollupWallet.tsx'),banner=/\{nativePending&&<section className="stock-warning" role="status">([\s\S]*?)<\/section>\}/.exec(wallet)?.[1]??'';
 assert.ok(banner.startsWith('<strong>Some payments aren’t confirmed yet</strong><span>The money they used stays set aside until the wallet can tell whether they went through.{!journalError&&\' It checks about every minute.\'}</span>'),banner.slice(0,200));
 assert.match(banner,/\{releasable>0&&\(confirmRelease\s*\?/,'no button that could do nothing, and the action asks before it releases');
 assert.ok(banner.includes('<p>This stops waiting for shieldings sent more than 15 minutes ago. A coin can be shielded only once, so nothing is paid twice. Payments stay set aside.</p><p><button type="button" className="stock-ghost stock-mini" onClick={releaseReserved}>Stop waiting</button><button ref={releaseFocus} type="button" className="stock-ghost stock-mini" onClick={()=>{flushSync(()=>setConfirmRelease(false));releaseFocus.current?.focus();}}>Keep waiting</button></p>'),'the confirm is its own block, its buttons in a row of their own');
 assert.equal((banner.match(/>Stop waiting<\/button>/g)??[]).length,2,'one button opens the confirm, one does the release');
 assert.doesNotMatch(banner,/Shield again|reserved|inputs/,'a released coin can stay in this session\'s used set, so nothing promises it is shielded again');
 assert.match(banner,/onClick=\{releaseReserved\}/);
 assert.doesNotMatch(banner,/releaseNote&&/);
 assert.match(wallet,/<\/section>\}\s*\{releaseNote&&<section className="stock-warning" role="status"><span>\{releaseNote\}<\/span>[\s\S]*?onClick=\{event=>dismissSection\(event\.currentTarget,\(\)=>setReleaseNote\(''\)\)\}>Dismiss</,'the result outlives the banner, which unmounts once nothing is reserved');
 const handler=/const releaseReserved=\(\)=>\{([\s\S]*?)\n \};/.exec(wallet)?.[1]??'';
 assert.match(handler,/nativeHost\?forceReleaseNativeJournal\(POOL_ORIGIN\):PRIVATE!\.journal\.forceRelease\(PRIVATE!\.poolOrigin\)/,'both paths release through the journal, never the component');
 assert.doesNotMatch(handler,/settledNullifiers/,'a payment is never released by hand, whatever the wallet would say');
 assert.match(handler,/setTick/,'the banner is recomputed from the journal, not assumed');
 assert.match(handler,/setReleaseNote\(releaseLine\(nativeHost\?forceReleaseNativeJournal[^\n]*\)\)\);setReleasable\(0\);/,'what it freed is gone, so "Stop waiting" does not come back until the next check counts again');
});

test('a release says what changed for the money, in the wallet\'s words',()=>{
 assert.equal(releaseLine({released:1,payments:0,waiting:0}),'Stopped waiting for one shielding. If an earlier attempt went through, that money is already in your private balance.');
 assert.equal(releaseLine({released:2,payments:1,waiting:1}),'Stopped waiting for 2 shieldings. If an earlier attempt went through, that money is already in your private balance.');
 assert.equal(releaseLine({released:0,payments:0,waiting:1}),'Nothing changed. Shieldings from the last 15 minutes may still go through, so they stay set aside.');
 assert.equal(releaseLine({released:0,payments:2,waiting:0}),'Nothing changed. Payments stay set aside until the wallet can tell whether they went through.');
 assert.equal(releaseLine({released:0,payments:1,waiting:1}),'Nothing changed. Shieldings from the last 15 minutes may still go through, so they stay set aside. Payments stay set aside until the wallet can tell whether they went through.');
 assert.equal(releaseLine({released:0,payments:0,waiting:0}),'Nothing changed. Nothing was waiting.');
});

test('a failed check says only that it failed, never the send path\'s "no payment was sent"',()=>{
 const wallet=read('app/src/RollupWallet.tsx');
 assert.ok(wallet.includes('{journalError&&<section className="stock-warning" role="status"><span>The wallet can’t check its unconfirmed payments.</span>{!SEND_PATH_ONLY.test(journalError)&&<details><summary>Details</summary>{journalError}</details>}</section>}\n   {nativePending&&<section className="stock-warning" role="status">'),'side by side: a failed check does not hide money the last good check found set aside');
 assert.doesNotMatch(wallet,/right now/,'a damaged journal fails every time');
 assert.ok(wallet.includes('const SEND_PATH_ONLY=/no payment was sent/;'));
 for(const thrown of [read('src/native/mutations.ts').match(/'The native payment journal is unavailable; no payment was sent\.'/)?.[0],read('src/native/mutations.ts').match(/'The native payment journal is full; no payment was sent\.'/)?.[0]])assert.ok(thrown&&/no payment was sent/.test(thrown),'the journal still throws the send path\'s sentence these Details hide');
});

test('a release that throws is not a failed check: it says so in the release note\'s place and leaves the check alone',()=>{
 const wallet=read('app/src/RollupWallet.tsx'),handler=/const releaseReserved=\(\)=>\{([\s\S]*?)\n \};/.exec(wallet)?.[1]??'';
 assert.match(handler,/\}catch\(error\)\{setReleaseError\(errorText\(error\)\);\}$/);
 assert.doesNotMatch(handler,/setJournalError/);
 assert.ok(wallet.includes('{releaseNote&&<section className="stock-warning" role="status"><span>{releaseNote}</span><p><button type="button" className="stock-ghost stock-mini" onClick={event=>dismissSection(event.currentTarget,()=>setReleaseNote(\'\'))}>Dismiss</button></p></section>}\n   {releaseError&&<section className="stock-warning" role="status"><span>Couldn’t stop waiting. Nothing changed.</span><p><button type="button" className="stock-ghost stock-mini" onClick={event=>dismissSection(event.currentTarget,()=>setReleaseError(\'\'))}>Dismiss</button></p>{!SEND_PATH_ONLY.test(releaseError)&&<details><summary>Details</summary>{releaseError}</details>}</section>}'));
 assert.ok(wallet.includes("onClick={()=>{flushSync(()=>{setReleaseNote('');setReleaseError('');setConfirmRelease(true);});releaseFocus.current?.focus();}}"),'a new attempt starts without the last one\'s line');
});

const PREFETCH_EFFECT=/useEffect\(\(\)=>\{\s*if\(!pool\)return;([\s\S]*?)\},\[([^\]]*)\]\);/;
test('a private wallet prefetches both proving circuits on open, not on the send tab',()=>{
 const effect=PREFETCH_EFFECT.exec(read('app/src/RollupWallet.tsx')),body=effect?.[1]??'',branch=/if\(PRIVATE\)\{([^}]*)\}/.exec(body);
 assert.ok(branch,'the prefetch effect has a private branch');
 for(const circuit of ['spend','join'])assert.ok(branch[1]!.includes(`prefetchProvingKeys(pool,'${circuit}','',sessionFetch);`),circuit);
 assert.ok(branch[1]!.includes("if(pool.proving?.join)prefetchProvingKeys(pool,'join','',sessionFetch);"),'a status that names no join circuit gets no join prefetch, which would throw inside the effect');
 assert.match(branch[1]!,/return;$/,'a private open leaves before the send-tab condition');
 assert.doesNotMatch(branch[1]!,/\btab\b/);
 assert.equal(body.slice(body.indexOf(branch[0])+branch[0].length).trim(),"if(tab==='send')prefetchProvingKeys(pool,'spend','',provingFetch);");
 assert.match(effect?.[2]??'',/^tab,pool,sessionFetch,provingFetch$/);
});

// Source-level: /watch and the wallet are read for their literals and branches, not rendered.
test('the pool-reading pages take their page size and their links from the transport',()=>{
 const disclose=read('app/src/Disclose.tsx'),wallet=read('app/src/RollupWallet.tsx');
 assert.ok(disclose.includes('privateTransport()?.pageSize'));
 assert.doesNotMatch(disclose,/limit=100\b/);
 const links=disclose.split(/\r?\n/).filter(line=>line.includes('${EXPLORER}'));
 assert.ok(links.length);
 for(const line of links)assert.match(line,/privateTransport\(\)\?<code>\{txid\}<\/code>:<a [^>]*\$\{EXPLORER\}/);
 const explorers=wallet.match(/explorerUrl\(/g)?.length;
 assert.ok(explorers);
 assert.equal(wallet.match(/PRIVATE\?undefined:explorerUrl\(/g)?.length,explorers,'a private wallet neither opens nor copies an explorer link');
 assert.doesNotMatch(wallet,/explorer\.mutinynet|\$\{EXPLORER\}|TxLink/,'activity links open in the app instead of navigating to an explorer');
});
