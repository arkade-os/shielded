import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {test} from 'node:test';
import {buildPoseidon} from 'circomlibjs';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {ARCHIVE_DEPTH,EPOCH_NULLIFIER_DEPTH,EPOCH_SLOTS,RECOVERED_DEPTH} from '../packages/protocol/src/rollup/constants.ts';
import {decodeDisclosure,fullViewKeyOf,parseFullViewKey,parseViewKey,viewKeyOf,type Disclosure} from '../packages/protocol/src/rollup/disclosure.ts';
import {EpochAccount} from '../packages/protocol/src/rollup/epoch-account.ts';
import {akOf} from '../packages/protocol/src/rollup/notes.ts';
import {rollupAddressOf,rollupRecipientOf} from '../packages/protocol/src/rollup/wallet.ts';
import {deriveRollupKeys2} from '../packages/protocol/src/wallet-keys.ts';
import Disclose,{Results,checkDisclosure,fullViewOf,noteStateOf,type Checked} from '../app/src/Disclose.tsx';
import {epochIncomingNotes,epochRevealLinkOf} from '../src/shielded/epoch-disclosure.ts';
import type {EpochBatchPage} from '../src/shielded/epoch-sync.ts';
import {markPrivateFetch,markPrivatePoolPage,markSealedFetch} from '../src/shielded/network-privacy.ts';
import type {PoolApi} from '../src/shielded/pool.ts';
import {epochPool,posted} from './fixtures/epoch-pool.ts';
import {sheets} from './fixtures/styles.ts';

registerHooks({load:(url,context,next)=>url.endsWith('.css')?{format:'module',source:'export {}',shortCircuit:true}:next(url,context)});
const {default:ShieldedHome,statusLine,landingStatus}=await import('../app/src/ShieldedHome.tsx');

const poseidon=await buildPoseidon(),hash=(values:bigint[])=>BigInt(poseidon.F.toObject(poseidon(values)));
const [aliceKeys,bobKeys]=['11','22'].map(byte=>deriveRollupKeys2(byte.repeat(32),'mutinynet')) as [ReturnType<typeof deriveRollupKeys2>,ReturnType<typeof deriveRollupKeys2>];
const [aliceTo,bobTo]=[aliceKeys,bobKeys].map(k=>rollupRecipientOf(hash,k.ask,k.nk,k.viewSecret)) as [ReturnType<typeof rollupRecipientOf>,ReturnType<typeof rollupRecipientOf>];
const [aliceAddress,bobAddress]=[aliceTo,bobTo].map(rollupAddressOf) as [string,string];
const EPOCH_LEN=4,TOKEN='ab'.repeat(34),OTHER='cd'.repeat(34);
const fresh=(keys:typeof aliceKeys)=>EpochAccount.owning(hash,keys,{epochLen:EPOCH_LEN});
const replay=async(account:EpochAccount,api:PoolApi)=>{for(const batch of (await api<EpochBatchPage>(`/batches?from=${account.batchCount}&limit=100`)).batches)await account.apply(batch);return account;};
const named=(api:PoolApi,token:string)=>(async(path:string)=>{const body=await api<{pool?:object}>(path);return path==='/status'?{...body,pool:{...body.pool,token}}:body;}) as PoolApi;
const plain=(html:string)=>html.replace(/<[^>]*>/g,' ').replace(/&#x27;/g,'\'').replace(/&amp;/g,'&').replace(/\s+/g,' ');
const pin=(circuit:string)=>readFileSync('tools/rollup-epoch-budget.mjs','utf8').match(new RegExp(`'${circuit}': \\{ nConstraints: ([\\d_]+)`))![1]!.replaceAll('_','');
const count=(n:string)=>Number(n).toLocaleString('en-US');

test('the landing page explains epochs, and the numbers in it are the code\'s',()=>{
 const html=renderToStaticMarkup(createElement(ShieldedHome)),text=plain(html);
 for(const phrase of ['IV Stay fresh','Notes that never expire, in a pool that never fills.','Fig. 3','The sealed epochs stay available','A recovery hides among one sealed epoch.'])assert.ok(text.includes(phrase),phrase);
 const epochLen=/SHIELDED_ROLLUP_EPOCH_LEN=(\d+)/.exec(readFileSync('Dockerfile.dokploy','utf8'))![1]!;
 const cells=(label:string)=>[...html.matchAll(new RegExp(`<dt>${label}</dt><dd>([^<]*)</dd>`,'g'))].map(m=>m[1]);
 assert.deepEqual(['Epoch length','Direct-spend window','Spent-note set','Sealed epochs','Recover batch'].map(label=>cells(label)),[[`${epochLen} batches`],['the epoch a note was made in, and the next'],[`per epoch, indexed, depth ${EPOCH_NULLIFIER_DEPTH}`],[`up to ${count(String(2**ARCHIVE_DEPTH-1))}`],[`${EPOCH_SLOTS.recover} slot, its own tapscript leaf`]]);
 assert.match(cells('Anonymity floor')[0]!,/once the pool has rotated/);
 assert.match(text,/Once the pool has rotated, a private payment hides among at least one whole epoch of notes/);
 assert.match(text,/the one after — between one and two epochs, depending on when it was made/);
 assert.match(text,/sealed spent-note sets of the epoch it came from and the one after\. The operator serves every one of them, and an hourly job mirrors a second copy to a GitHub release;/);
 assert.doesNotMatch(text,/two full epochs|Note lifetime/);
 assert.match(text,new RegExp(`epochs of ${epochLen} batches`));
 assert.match(text,new RegExp(`at batch ${epochLen} and every ${epochLen} batches after`));
 assert.match(text,new RegExp(`RS = indexed set, depth ${RECOVERED_DEPTH}`));
 assert.match(text,/statement = Poseidon\(domain, anchor, nf/,'epoch-spend.circom hashes the anchor into the statement, not a root');
 assert.deepEqual(cells('Constraints'),[count(pin('epoch-spend')),`${count(pin('epoch-batch-spend'))} (spend)`],'the proof sizes the CI budget job pins, not genesis 3\'s');
 assert.doesNotMatch(text,/genesis 3|\bASP\b|\bround\b/i);
 for(const doc of ['README.md','SECURITY.md'])assert.doesNotMatch(readFileSync(doc,'utf8'),/\bASP\b|\bround\b/i,doc);
});

test('the landing keeps private only what SECURITY.md says stays private, and says what it is',()=>{
 const html=renderToStaticMarkup(createElement(ShieldedHome)),text=plain(html),security=readFileSync('SECURITY.md','utf8');
 assert.match(html,/>Your balance<\/li>/);assert.match(html,/>That notes spent together in one payment belong to one owner<\/li>/);
 for(const phrase of ['Fund your wallet. It moves new bitcoin into the pool for you, where it becomes a private note that only your keys can spend.','notes from that epoch and the epoch before it could no longer be recovered','The pool forgets in epochs, so a note is spent normally for two of them. While your wallet is open it refreshes its own notes in the background, at a random moment, long before the deadline, and nobody can tell a refresh from a payment.','Unaudited research software. Test funds only.','your recovery phrase. Keep that phrase safe'])assert.ok(text.includes(phrase),phrase);
 assert.doesNotMatch(text,/which notes are yours|shield an amount|You do nothing|recovery secret/);
 for(const claim of [/co-spending multiple notes publicly groups them as belonging to one owner/,/notes from that epoch and the previous epoch cannot be recovered/,/unaudited research software for Mutinynet test coins/])assert.match(security,claim);
});

test('an unknown address shows Page not found in the landing\'s dress, with a way home and to the wallet',()=>{
 const html=renderToStaticMarkup(createElement(ShieldedHome,{missing:true})),main=html.match(/<main>[\s\S]*<\/main>/)![0];
 assert.match(main,/<h1 id="sh-missing-title">Page not found<\/h1><p class="sh-lead">There is no page at this address\.<\/p>/);
 assert.deepEqual([...main.matchAll(/<a\b[^>]*href="([^"]+)"/g)].map(m=>m[1]),['/','/wallet']);
 assert.doesNotMatch(html,/class="sh-hero"|id="download"|href="#privacy"/);
 assert.match(html,/<footer class="sh-footer">/);
 assert.match(html,/^<div class="shielded-home sh-missing-page">/);
 assert.doesNotMatch(html,/sh-motion|Pause motion/,'nothing moves here, so there is nothing to pause');
 assert.match(renderToStaticMarkup(createElement(ShieldedHome,{downloadOnly:true})),/^<div class="shielded-home sh-download-page">[\s\S]*class="sh-motion">Pause motion</,'/download keeps it: its footer ribbon loops');
 const css=sheets();
 assert.ok(css.includes('.sh-missing-page{display:flex;flex-direction:column;min-height:100dvh}.sh-missing-page>.sh-footer{margin-top:auto}'),'the footer sits at the bottom of a short page');
 assert.ok(css.includes('.sh-missing-page .sh-ribbon svg{animation:none}'),'the footer ribbon, the one loop left on this page, holds still');
});

test('the landing status line always says something',()=>{
 const line=(pool:object|undefined,error=false)=>statusLine(pool as never,error);
 assert.deepEqual([line(undefined),line(undefined,true),line({phase:'ready',message:''}),line({phase:'genesis',message:'Proving genesis'})],['Checking the pool…','Pool status is unavailable right now.','The test pool is open on Mutinynet.','Proving genesis']);
 for(const pool of [{phase:'starting',message:''},{phase:'blocked',message:' '},{phase:'keys'}])assert.equal(line(pool),'The pool is not open right now.',JSON.stringify(pool));
});

test('the landing reads the pool status itself, uncached, up to three times 2 s apart, each within 10 s',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const flush=async()=>{for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));};
 const ready={phase:'ready',message:''},busy=()=>new Response('busy',{status:503}),down=()=>Promise.reject(new TypeError('offline'));
 const stalled=(init:RequestInit)=>new Promise<Response>((_resolve,reject)=>init.signal!.addEventListener('abort',()=>reject(init.signal!.reason)));
 const pool=(answers:((init:RequestInit)=>Response|Promise<Response>)[])=>{const calls:[string,RequestInit][]=[];return {calls,fetcher:(async(url:string,init:RequestInit)=>{calls.push([url,init]);return answers[calls.length-1]!(init);}) as unknown as typeof fetch};};
 const settle=(promise:Promise<unknown>)=>{const out={value:undefined as unknown,error:undefined as unknown,done:false};promise.then(value=>Object.assign(out,{value,done:true}),error=>Object.assign(out,{error,done:true}));return out;};

 const blip=pool([busy,down,()=>Response.json(ready)]),first=settle(landingStatus(blip.fetcher));
 await flush();assert.equal(blip.calls.length,1);
 t.mock.timers.tick(1_999);await flush();assert.equal(blip.calls.length,1,'no second try before 2 s');
 t.mock.timers.tick(1);await flush();assert.equal(blip.calls.length,2);
 t.mock.timers.tick(2_000);await flush();
 assert.deepEqual([first.done,first.value,blip.calls.length],[true,ready,3],'fail, fail, succeed shows the status');
 assert.ok(blip.calls.every(([url,init])=>url==='/api/rollup/status'&&init.cache==='no-store'&&init.signal instanceof AbortSignal));

 const dead=pool([stalled,busy,down]),third=settle(landingStatus(dead.fetcher));
 await flush();t.mock.timers.tick(9_999);await flush();assert.equal(dead.calls.length,1,'the first try still within its deadline');
 t.mock.timers.tick(1);await flush();t.mock.timers.tick(2_000);await flush();t.mock.timers.tick(2_000);await flush();
 assert.deepEqual([third.done,dead.calls.length,third.error instanceof Error],[true,3,true],'only the third failure gives up');

 const leaving=new AbortController(),gone=pool([busy,busy,busy]),unmounted=settle(landingStatus(gone.fetcher,{signal:leaving.signal}));
 await flush();leaving.abort();t.mock.timers.tick(10_000);await flush();
 assert.deepEqual([unmounted.done,gone.calls.length],[true,1],'unmounting between tries makes no further request');
});

test('the verify page names the pool it checked against, on a verified link and on a refused one',async()=>{
 const pool=epochPool(hash,EPOCH_LEN),other=epochPool(hash,EPOCH_LEN);
 pool.land('spend',[await pool.deposit(aliceTo,500n)]);
 pool.land('spend',(await (await replay(fresh(aliceKeys),pool.api)).pay(bobTo,100n,aliceTo)).spends.map(posted));
 other.land();other.land();
 const entry=(await replay(fresh(bobKeys),pool.api)).history.find(e=>e.kind==='receive')!;
 const disclosure=decodeDisclosure(epochRevealLinkOf('https://pool.test',entry,{self:bobAddress,sentOf:()=>undefined})!.split('#')[1]!);
 const down=(async(path:string)=>path==='/status'?Promise.reject(new Error('down')):pool.api(path)) as PoolApi;
 const [good,bad,unnamed]=await Promise.all([named(pool.api,TOKEN),named(other.api,OTHER),down].map(api=>checkDisclosure(hash,disclosure,api)));
 assert.deepEqual([good.ok,bad.ok,unnamed.ok,good.pool,bad.pool,unnamed.pool],[[true],[false],[true],TOKEN,OTHER,undefined]);
 const page=(checked:Checked)=>plain(renderToStaticMarkup(createElement(Results,{checked})));
 assert.match(page(good),new RegExp(`Verified: 100 sats.*${TOKEN}`));
 assert.doesNotMatch(page(good),/different pool/);
 assert.match(page(bad),new RegExp(`This does not match the pool.*link minted against a different pool.*cannot verify here.*${OTHER}`));
 assert.match(page(unnamed),/Verified: 100 sats.*Not reported/);
});

const sealed=(raw:typeof fetch)=>markPrivatePoolPage(markSealedFetch(markPrivateFetch(raw)),12);
// The fixture's epochs are 4 batches long; the pool's are 128, which a page of 12 does not divide.
const epochOf=(pool:{api:PoolApi},epochLen?:number)=>({api:(async(path:string)=>{const body=await pool.api<{pool?:object}>(path);return path==='/status'?{...body,pool:{...body.pool,epochLen}}:body;}) as PoolApi});
const sparse=(total:number,epochLen:number,planted:Record<number,string>)=>(async(path:string)=>{
 const url=new URL(path,'http://pool');
 if(url.pathname==='/status')return {pool:{token:TOKEN,batches:total,epochLen}};
 const from=Number(url.searchParams.get('from')),to=Math.min(total,from+Number(url.searchParams.get('limit')));
 return {from,total,batches:Array.from({length:Math.max(0,to-from)},(_,i)=>({slots:[{commitments:[planted[from+i]??'0','0']}]}))};
}) as PoolApi;
// checkDisclosure's default api reads the page's global fetch, so that is what each transport replaces.
async function verifyOver(pool:{api:PoolApi},disclosure:Disclosure,transport:(raw:typeof fetch)=>typeof fetch=raw=>raw){
 const asked:string[]=[],real=globalThis.fetch;
 globalThis.fetch=transport((async(url:string)=>{const path=url.replace('/api/rollup','');asked.push(path);return Response.json(await pool.api(path));}) as unknown as typeof fetch);
 try{return {checked:await checkDisclosure(hash,disclosure),asked};}finally{globalThis.fetch=real;}
}
async function spread(){
 const pool=epochPool(hash,EPOCH_LEN);
 for(const [batch,amount] of [[0,500n],[13,300n],[19,200n]] as const){while(pool.state.batchCount<batch)pool.land();pool.land('spend',[await pool.deposit(aliceTo,amount)]);}
 const shields=(await replay(fresh(aliceKeys),pool.api)).history.filter(e=>e.kind==='shield'),notesIn=(batch:number)=>decodeDisclosure(epochRevealLinkOf('https://pool.test',shields.find(e=>e.batch===batch)!,{self:aliceAddress,sentOf:()=>undefined})!.split('#')[1]!).notes;
 return {pool,disclose:(...batches:number[]):Disclosure=>({v:1,to:aliceAddress,notes:batches.flatMap(notesIn)})};
}

let spreading:ReturnType<typeof spread>|undefined;
const spreadOnce=()=>spreading??=spread();

test('a private verify reads an aligned window of batches, never the one batch of interest',async()=>{
 const {pool,disclose}=await spreadOnce(),good=disclose(13,19),forged={...good,notes:good.notes.map(n=>({...n,amount:n.amount+1n}))};
 for(const [disclosure,verdict] of [[good,[true,true]],[forged,[false,false]]] as const){
  const windowed=await verifyOver(epochOf(pool,128),disclosure,sealed),direct=await verifyOver(pool,disclosure);
  assert.deepEqual(windowed.asked,['/status','/batches?from=12&limit=12']);
  assert.deepEqual(windowed.checked.ok,verdict);
  assert.deepEqual(windowed.checked,direct.checked);
 }
});

test('a private verify of batch 0 and of the newest batch stays inside the pool\'s range',async()=>{
 const {pool,disclose}=await spreadOnce(),{checked,asked}=await verifyOver(epochOf(pool,128),disclose(0,19),sealed);
 assert.equal(pool.records.length,20);
 const reads=asked.filter(path=>path!=='/status').map(path=>/^\/batches\?from=(\d+)&limit=(\d+)$/.exec(path)!.slice(1).map(Number) as [number,number]);
 assert.equal(reads.length,2);
 assert.ok(reads.every(([from,limit])=>from>=0&&limit>1&&limit<=100&&from%limit===0),asked.join(' '));
 assert.deepEqual(checked.ok,[true,true]);
});

test('a private verify reads the page a catch-up reads: the last of an epoch clamped to its end, and the first of the next',async()=>{
 const {pool,disclose}=await spreadOnce(),good=disclose(13),[note]=good.notes,at=note!.index%32,commitment=pool.records[13]!.slots[Math.floor(at/2)]!.commitments[at%2]!;
 for(const [batch,page] of [[125,'from=120&limit=8'],[130,'from=128&limit=12']] as const){
  const {checked,asked}=await verifyOver({api:sparse(135,128,{[batch]:commitment})},{...good,notes:[{...note!,index:batch*32}]},sealed);
  assert.deepEqual([asked,checked.ok],[['/status',`/batches?${page}`],[true]],String(batch));
 }
});

test('a private verify takes its grid from the pool\'s epoch length, and without a usable one reads plain pages',async()=>{
 const {pool,disclose}=await spreadOnce(),good=disclose(13,19),reads=(...pages:string[])=>['/status',...pages.map(page=>`/batches?${page}`)];
 assert.deepEqual((await verifyOver(pool,good,sealed)).asked,reads('from=12&limit=4','from=16&limit=4'));
 for(const epochLen of [undefined,0,-4,1.5]){
  const {checked,asked}=await verifyOver(epochOf(pool,epochLen),good,sealed);
  assert.deepEqual([asked,checked.ok],[reads('from=12&limit=12'),[true,true]],String(epochLen));
 }
 const down={api:(async(path:string)=>{if(path==='/status')throw Object.assign(new Error('down'),{code:'unavailable'});return pool.api(path);}) as PoolApi},lost=await verifyOver(down,good,sealed);
 assert.deepEqual([lost.asked,lost.checked.ok,lost.checked.pool],[reads('from=12&limit=12'),[true,true],undefined]);
});

async function readsOneBatchAtATime(transport?:(raw:typeof fetch)=>typeof fetch){
 const {pool,disclose}=await spreadOnce(),{checked,asked}=await verifyOver(pool,disclose(13,19),transport);
 assert.deepEqual(asked,['/batches?from=13&limit=1','/batches?from=19&limit=1','/status']);
 assert.deepEqual(checked.ok,[true,true]);
}
test('a direct verify still reads one batch at a time',()=>readsOneBatchAtATime());
test('a native verify, private but not sealed, still reads one batch at a time',()=>readsOneBatchAtATime(markPrivateFetch));

test('a malformed link on /verify or /watch opens the empty form and says the link is not valid',t=>{
 const previous=Object.getOwnPropertyDescriptor(globalThis,'location');
 t.after(()=>{if(previous)Object.defineProperty(globalThis,'location',previous);else Reflect.deleteProperty(globalThis,'location');});
 for(const [pathname,hash] of [['/verify','#%'],['/watch','#%E0'],['/verify','#ab%2']]){
  Object.defineProperty(globalThis,'location',{configurable:true,value:{pathname,hash}});
  const html=renderToStaticMarkup(createElement(Disclose));
  assert.match(html,/<p class="stock-blocked">This link is not valid\. Check that all of it was copied\.<\/p>/,pathname+hash);
  assert.match(html,/<form class="stock-send"><label>[^<]*<input [^>]*value=""\/>/,pathname+hash);
 }
 Object.defineProperty(globalThis,'location',{configurable:true,value:{pathname:'/verify',hash:'#a%20b'}});
 assert.doesNotMatch(renderToStaticMarkup(createElement(Disclose)),/not valid/,'a well-formed link is not refused');
});

test('/watch refuses a pool that is not an open epoch pool in words, not with a TypeError',async()=>{
 const key=parseFullViewKey(hash,fullViewKeyOf(akOf(hash,aliceKeys.ask),aliceKeys.nk,aliceKeys.viewSecret));
 for(const status of [{phase:'starting',message:'Starting'},{phase:'ready',message:'',pool:{token:TOKEN,batches:0,root:'0'}}])
  await assert.rejects(fullViewOf(hash,key,(async()=>status) as unknown as PoolApi),(error:Error)=>!(error instanceof TypeError)&&error.message==='That pool is not an open epoch pool.');
});

test('/watch reads a note as unspent only while the wallet holds it, and names notes by epoch and leaf',async()=>{
 const pool=epochPool(hash,EPOCH_LEN);
 pool.land('spend',[await pool.deposit(aliceTo,500n),await pool.deposit(aliceTo,300n)]);
 const alice=await replay(fresh(aliceKeys),pool.api);
 // A self-payment spread over two notes nets to nothing, so the account records it as a renewal.
 pool.land('spend',(await alice.pay(aliceTo,700n,aliceTo)).spends.map(posted));
 while(pool.state.batchCount<4)pool.land();
 await replay(alice,pool.api);
 const plan=alice.renewalDue({random:()=>0})!;
 pool.land(plan.kind,[posted(await alice.renew(plan,aliceTo))]);
 while(pool.state.batchCount<9)pool.land();
 await replay(alice,pool.api);
 pool.land('recover',[posted(await alice.recover(alice.notes().find(n=>n.epoch===0)!,aliceTo))]);
 await replay(alice,pool.api);
 pool.land('spend',(await alice.pay(bobTo,50n,aliceTo)).spends.map(posted));
 const key=parseFullViewKey(hash,fullViewKeyOf(akOf(hash,aliceKeys.ask),aliceKeys.nk,aliceKeys.viewSecret)),account=await fullViewOf(hash,key,pool.api),state=noteStateOf(account);
 assert.deepEqual(account.history.flatMap(e=>e.created.map(n=>[e.kind,e.batch,n.amount,state(n)])),[
  ['shield',0,500n,'Spent in batch #1'],['shield',0,300n,'Spent in batch #1'],['renew',1,500n,'Spent in batch #9'],['renew',1,200n,'Spent in batch #4'],['renew',1,100n,'Spent in batch #4'],
  ['merge',4,300n,'Spent in batch #10'],['recover',9,500n,'Unspent'],['send',10,250n,'Unspent']]);
 const text=plain(renderToStaticMarkup(createElement(Results,{watched:{address:aliceAddress,entries:[...account.history],state}})));
 assert.deepEqual(text.match(/Note \d+\/\d+/g),['Note 2/65','Note 2/32','Note 1/0','Note 0/32','Note 0/34','Note 0/35','Note 0/2','Note 0/0'],'newest first, each named epoch/leaf');
 assert.doesNotMatch(text,/Leaf/);
});

test('/watch reads a refreshed note as spent in the batch that refreshed it',async()=>{
 const pool=epochPool(hash,EPOCH_LEN);
 pool.land('spend',[await pool.deposit(aliceTo,500n)]);
 while(pool.state.batchCount<4)pool.land();
 const alice=await replay(fresh(aliceKeys),pool.api),plan=alice.renewalDue({random:()=>0})!;
 pool.land(plan.kind,[posted(await alice.renew(plan,aliceTo))]);
 const account=await fullViewOf(hash,parseFullViewKey(hash,fullViewKeyOf(akOf(hash,aliceKeys.ask),aliceKeys.nk,aliceKeys.viewSecret)),pool.api),state=noteStateOf(account);
 assert.deepEqual(account.history.flatMap(e=>e.created.map(n=>[e.kind,e.batch,state(n)])),[['shield',0,'Spent in batch #4'],['renew',4,'Unspent']]);
});

test('a view key lists the notes it can open by position, with no received total to overstate',async()=>{
 const pool=epochPool(hash,EPOCH_LEN);
 pool.land('spend',[await pool.deposit(aliceTo,500n),await pool.deposit(aliceTo,300n)]);
 const notes=await epochIncomingNotes(hash,pool.records,parseViewKey(viewKeyOf(aliceTo.owner,aliceKeys.viewSecret)));
 const text=plain(renderToStaticMarkup(createElement(Results,{watched:{address:aliceAddress,notes}})));
 assert.match(text,/2 notes seen/);
 assert.deepEqual(text.match(/Position \d+/g),['Position 2','Position 0']);
 assert.doesNotMatch(text,/Leaf|Received [\d,]+ (sats|asset)/);
});
