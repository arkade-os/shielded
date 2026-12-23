import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {ActivityRegistry,FetchError,makeHandle,PaymentRouter,ProviderUnavailableError,TxType,Wallet,type Activity,type ArkTransaction,type RouteQuote} from '@arkade-os/sdk';
import type {EpochAccount} from '../packages/protocol/src/rollup/epoch-account.ts';
import {InMemoryShieldedNoteRepository,type ShieldedSnapshot} from '../src/shielded/repository.ts';
import {epochCatchUp,epochIdle} from '../src/shielded/epoch-sync.ts';
import {reportRateLimit} from '../src/shielded/network-privacy.ts';
import {SealedFetchError} from '../src/shielded/sealed-fetch.ts';
import {BORN,CREATED,SENT,SECRET,activityReceived,createPageWallet,importLegacySent,openPageWallet,pageCache,pageQuoteRoute,pageQuotes,pageSheet,renewPageCoins,restorePageWallet,startPageLightning} from '../app/src/shielded-page.ts';
import * as page from '../app/src/shielded-page.ts';
import {PAUSED_ERROR} from '../app/src/rollup-client.ts';
import {UNCHECKED_NOTES,rollupApi} from '../src/shielded/pool.ts';
import {shieldedHandle} from '../src/shielded/handle.ts';
import {shieldedSteps} from '../src/shielded/wallet.ts';
import {walletSource} from './fixtures/styles.ts';

const deferred=<T=void>()=>{let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return {promise,resolve};};
// A handle that never ends: a stub for the watcher tests, which read only its steps.
const pending=()=>new Promise<never>(()=>{});
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
const storageOf=()=>{
 const rows=new Map<string,string>();
 return {get length(){return rows.size;},key:(i:number)=>[...rows.keys()][i]??null,getItem:(k:string)=>rows.get(k)??null,setItem:(k:string,v:string)=>{rows.set(k,v);},removeItem:(k:string)=>{rows.delete(k);}};
};
const snapshot={v:2,token:'pool',account:{},sent:{},listings:[]} as unknown as ShieldedSnapshot;

test('background wallet actions keep recovery fenced until every handle settles',async()=>{
 const a=deferred(),b=deferred();let changes=0;
 const actions=page.pageActions(()=>{changes++;});
 const first=makeHandle('auto-first',async()=>{await a.promise;return {railId:'test'};});
 const second=makeHandle('auto-second',async()=>{await b.promise;return {railId:'test'};});
 actions.track(first);actions.track(first);actions.track(second);
 assert.equal(actions.busy,true);assert.equal(changes,2);
 a.resolve();await flush();assert.equal(actions.busy,true);
 b.resolve();await flush();assert.equal(actions.busy,false);assert.equal(changes,4);
});

test('a failed background action releases its recovery fence',async()=>{
 const actions=page.pageActions(()=>{});
 actions.track(makeHandle('auto-failed',async()=>{throw new Error('action failed');}));
 assert.equal(actions.busy,true);await flush();assert.equal(actions.busy,false);
});

test('a stuck action stops blocking recovery after the UI timeout without cancelling the payment',async context=>{
 context.mock.timers.enable({apis:['setTimeout']});
 const done=deferred();let completed=false;
 const handle=makeHandle('auto-stuck',async emit=>{await done.promise;completed=true;const result={railId:'test'};emit({status:'settled',result});return result;});
 const actions=page.pageActions(()=>{});actions.track(handle);
 await Promise.resolve();context.mock.timers.tick(30*60_000);await flush();
 assert.equal(actions.busy,false);assert.equal(completed,false);assert.equal(handle.status,'pending');
 done.resolve();await handle.settled();assert.equal(handle.status,'settled');
});

test('first-run creation persists one wallet only after explicit creation',()=>{
 const storage=storageOf();assert.equal(storage.length,0);
 const before=Date.now(),secret=createPageWallet(storage);
 assert.match(secret,/^[a-f0-9]{64}$/);assert.equal(storage.getItem(SECRET),secret);
 assert.equal(storage.getItem(BORN),'new');assert.ok(Number(storage.getItem(CREATED))>=before);
 assert.throws(()=>createPageWallet(storage),/already exists/);assert.equal(storage.getItem(SECRET),secret);
});

test('creation failure cannot persist a wallet before its birth metadata',()=>{
 const storage=storageOf();const write=storage.setItem;
 storage.setItem=(key,value)=>{if(key===CREATED)throw new Error('storage full');write(key,value);};
 assert.throws(()=>createPageWallet(storage),/storage full/);assert.equal(storage.getItem(SECRET),null);
 storage.setItem=write;assert.match(createPageWallet(storage),/^[a-f0-9]{64}$/);
});

test('startup retries transient creation without repeating preparation and closes the one successful wallet',async()=>{
 let prepares=0,creates=0,disposals=0;const errors:unknown[]=[],terminal:unknown[]=[],failure=new ProviderUnavailableError('Arkade server info is unavailable and no cached snapshot exists');
 const session=openPageWallet(async()=>++prepares,async value=>{
  assert.equal(value,1);if(++creates===1)throw failure;return {dispose:async()=>{disposals++;}};
 },undefined,{delayMs:1,onError:error=>errors.push(error),onTerminal:error=>terminal.push(error)});
 assert.ok(await session.ready);assert.equal(prepares,1);assert.equal(creates,2);assert.deepEqual(errors,[failure]);assert.deepEqual(terminal,[]);
 await session.close();await session.close();assert.equal(disposals,1);
});

test('startup cancellation wakes retry backoff without another creation',async()=>{
 let creates=0;const failed=deferred();
 const session=openPageWallet(async()=>1,async()=>{creates++;throw Object.assign(new Error('limited'),{status:429});},undefined,{delayMs:60_000,onError:()=>failed.resolve()});
 await Promise.race([session.ready.catch(()=>{}),failed.promise]);await session.close();
 assert.equal(await session.ready,undefined);assert.equal(creates,1);
});

test('startup does not retry a definitive refusal or invalid wallet data',async()=>{
 for(const failure of [Object.assign(new Error('denied'),{status:403}),new Error('invalid secret')]){
  let creates=0;const terminal:unknown[]=[];const session=openPageWallet(async()=>1,async()=>{creates++;throw failure;},undefined,{delayMs:1,onTerminal:error=>terminal.push(error)});
  await assert.rejects(session.ready,error=>error===failure);await session.close();assert.equal(creates,1);assert.deepEqual(terminal,[failure]);
 }
});

test('a transient setup failure cannot recreate a native wallet that already started payment work',async()=>{
 let creates=0;const failure=new ProviderUnavailableError('companion unavailable'),terminal:unknown[]=[];
 const session=openPageWallet(async()=>1,async()=>{creates++;throw failure;},undefined,{delayMs:1,shouldRetry:()=>false,onTerminal:error=>terminal.push(error)});
 await assert.rejects(session.ready,error=>error===failure);await session.close();assert.equal(creates,1);assert.deepEqual(terminal,[failure]);
});

test('a transient pool startup notice keeps automatic retry alive without reporting a terminal failure',async context=>{
 context.mock.timers.enable({apis:['setTimeout']});
 const controller=new AbortController(),failure=new Error('The pool did not answer (503).'),notices:unknown[]=[],terminal:unknown[]=[];let reads=0;
 const opening=page.retryPageRead(async()=>{if(++reads===1)throw failure;return 'ready';},controller.signal,{delayMs:1,onError:error=>notices.push(error),onTerminal:error=>terminal.push(error)});
 await flush();assert.equal(reads,1);assert.deepEqual(notices,[failure]);assert.deepEqual(terminal,[]);
 context.mock.timers.tick(2);assert.equal(await opening,'ready');assert.equal(reads,2);assert.deepEqual(terminal,[]);
});

test('a definitive pool startup failure reports terminal once and does not retry',async()=>{
 const controller=new AbortController(),failure=Object.assign(new Error('denied'),{status:403}),terminal:unknown[]=[];let reads=0;
 await assert.rejects(page.retryPageRead(async()=>{reads++;throw failure;},controller.signal,{delayMs:1,onTerminal:error=>terminal.push(error)}),error=>error===failure);
 assert.equal(reads,1);assert.deepEqual(terminal,[failure]);
});

test('a startup read tries again after a page from the edge, and stops at a refusal the pool sent',async t=>{
 const refusal=(body?:unknown)=>rollupApi('/status',undefined,(async()=>body===undefined?new Response('<html>Gateway</html>',{status:403,headers:{'Content-Type':'text/html'}}):Response.json(body,{status:403})) as typeof fetch,1,'https://edge-start.test').then(()=>undefined,(error:unknown)=>error);
 const edge=await refusal(),own=await refusal({error:'This pool page is closed.'});
 t.mock.timers.enable({apis:['setTimeout']});
 const controller=new AbortController();let reads=0;
 const opening=page.retryPageRead(async()=>{if(++reads===1)throw edge;return 'ready';},controller.signal,{delayMs:1});
 await flush();assert.equal(reads,1);
 t.mock.timers.tick(2);assert.equal(await opening,'ready');assert.equal(reads,2);
 const terminal:unknown[]=[];let again=0;
 await assert.rejects(page.retryPageRead(async()=>{again++;throw own;},controller.signal,{delayMs:1,onTerminal:error=>terminal.push(error)}),error=>error===own);
 assert.equal(again,1);assert.deepEqual(terminal,[own]);
});

test('retiring a page inside retry callbacks cannot report a terminal startup failure',async()=>{
 for(const retiring of ['notice','policy']){
  const controller=new AbortController(),terminal:unknown[]=[];let reads=0;
  const result=await page.retryPageRead(async()=>{reads++;throw Object.assign(new Error('unavailable'),{status:503});},controller.signal,{onError:()=>{if(retiring==='notice')controller.abort();},shouldRetry:()=>{if(retiring==='policy')controller.abort();return false;},onTerminal:error=>terminal.push(error)});
  assert.equal(result,undefined);assert.equal(reads,1);assert.deepEqual(terminal,[]);
 }
});

test('one sealed answer the relays lost keeps the opening status read retrying',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const controller=new AbortController(),terminal:unknown[]=[];let reads=0;
 // What rollupApi throws for it: the sealed error's own words, with it as the cause.
 const lost=new SealedFetchError('unavailable','No relay brought an answer in time.');
 const failure=Object.assign(new Error(lost.message),{cause:lost});
 const opening=page.retryPageRead(async()=>{if(++reads===1)throw failure;return 'ready';},controller.signal,{delayMs:1,onTerminal:error=>terminal.push(error)});
 await flush();assert.equal(reads,1);assert.deepEqual(terminal,[]);
 t.mock.timers.tick(2);assert.equal(await opening,'ready');assert.equal(reads,2);
});

test('a submission the relays may have carried still ends the read it came from',async()=>{
 const controller=new AbortController(),terminal:unknown[]=[];
 const unknown=new SealedFetchError('outcome-unknown','The request went out and no answer came back, so it may have run.');
 const maybe=Object.assign(new Error(unknown.message),{cause:unknown});let reads=0;
 await assert.rejects(page.retryPageRead(async()=>{reads++;throw maybe;},controller.signal,{delayMs:1,attempts:3,onTerminal:error=>terminal.push(error)}),error=>error===maybe);
 assert.equal(reads,1);assert.deepEqual(terminal,[maybe]);
});

test('a rate-limited origin keeps an explorer read retrying instead of failing the page',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1_000_000});
 const refusal=new Error('Failed to fetch UTXOs: Too Many Requests');
 const terminal=new AbortController(),seen:unknown[]=[];let reads=0;
 await assert.rejects(page.retryPageRead(async()=>{reads++;throw refusal;},terminal.signal,{delayMs:1,onTerminal:error=>seen.push(error)}),error=>error===refusal);
 assert.equal(reads,1);assert.deepEqual(seen,[refusal]);
 reportRateLimit('https://mempool.retry.example/api/address/a/utxo','2');
 const open=new AbortController();reads=0;
 const read=page.retryPageRead(async()=>{if(++reads===1)throw refusal;return 'caught up';},open.signal,{delayMs:1});
 for(let i=0;i<4;i++)await flush();
 t.mock.timers.tick(5_000);
 assert.equal(await read,'caught up');assert.equal(reads,2);
});

test('a rate limit on one page reader pauses them all and resumes once after the shared delay',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:9_000_000});t.mock.method(Math,'random',()=>0);
 let balances=0,histories=0,limited=true;const seen:Record<string,string>[]=[];
 const refresh=page.pageRefresh({
  balance:async()=>{balances++;if(limited)throw Object.assign(new Error('Failed to fetch UTXOs: Too Many Requests'),{status:429});return 12;},
  history:async()=>{histories++;return [];},
 },(_values,errors)=>seen.push({...errors}),{retry:true,delayMs:1});
 refresh.request();await flush();
 assert.deepEqual([balances,histories],[1,1],'each reader asked once');
 assert.equal(seen.at(-1)!.balance,'Showing your saved balance. The wallet’s servers are busy; trying again within a minute.');assert.equal(refresh.waitingMs,page.PAGE_BUSY_MS);
 refresh.request();await flush();
 assert.deepEqual([balances,histories],[1,1],'the sibling read that succeeded did not lift the pause, and nothing fired inside it');
 t.mock.timers.tick(page.PAGE_BUSY_MS-1);await flush();
 assert.deepEqual([balances,histories],[1,1],'nothing resumes before the delay');
 limited=false;t.mock.timers.tick(1);await flush();
 assert.equal(histories,2,'the held reader resumes exactly once');
 assert.deepEqual([balances,histories],[3,2],'the refused reader also serves the round queued behind the pause');
 assert.deepEqual(seen.at(-1),{});
 t.mock.timers.tick(page.PAGE_BUSY_MAX_MS);await flush();
 assert.deepEqual([balances,histories],[3,2],'a lifted pause arms nothing further');
 await refresh.close();
});

test('a refusal that only names the limit in its text pauses the page, as on a transport that records none',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:13_000_000});t.mock.method(Math,'random',()=>0);
 let reads=0;const seen:Record<string,string>[]=[];
 const refresh=page.pageRefresh({balance:async()=>{reads++;throw new Error('Failed to fetch UTXOs: Too Many Requests');}},(_values,errors)=>seen.push({...errors}),{retry:true,delayMs:1});
 refresh.request();await flush();
 assert.equal(reads,1);assert.ok(page.isPageBusy(seen.at(-1)!.balance!),seen.at(-1)!.balance);
 t.mock.timers.tick(page.PAGE_BUSY_MS);await flush();assert.equal(reads,2);
 await refresh.close();
});

test('a refusal the native transport already recorded as a rate limit pauses the page even without 429 in its text',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:14_000_000});t.mock.method(Math,'random',()=>0);
 // #165 writes this store only from a 429 status, so a blank reason phrase still names a refusal; the cooldown it leaves is absolute, so the tests below run on a later clock.
 reportRateLimit('https://mempool.paced.example/api/address/a/utxo','45');
 let reads=0;const seen:Record<string,string>[]=[];
 const refresh=page.pageRefresh({balance:async()=>{reads++;throw new Error('Failed to fetch UTXOs: ');}},(_values,errors)=>seen.push({...errors}),{retry:true,delayMs:1});
 refresh.request();await flush();
 assert.equal(reads,1);
 assert.equal(seen.at(-1)!.balance,page.pageBusyText(45_000));assert.equal(refresh.waitingMs,45_000,'it waits out the Retry-After the transport recorded, not its own shorter floor');
 t.mock.timers.tick(45_000);await flush();assert.equal(reads,2);
 await refresh.close();
});

test('a paced page read gives up inside one round rather than retrying a refusal forever',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:15_000_000});t.mock.method(Math,'random',()=>0);
 let reads=0;const seen:Record<string,string>[]=[];
 const refresh=page.pageRefresh({balance:async()=>{reads++;throw Object.assign(new Error('Too Many Requests'),{status:429});}},(_values,errors)=>seen.push({...errors}),{retry:true,delayMs:1});
 refresh.request();await flush();
 for(let i=0;i<12;i++){t.mock.timers.tick(page.PAGE_BUSY_MAX_MS);await flush();}
 assert.equal(reads,page.PAGE_READ_ATTEMPTS);
 assert.equal(seen.at(-1)!.balance,'Showing your saved balance. The wallet’s servers are busy; trying again within 5 minutes.','the longest pause, named once');
 await refresh.close();
});

test('a pull to sync inside a rate-limit pause reports the wait instead of reading',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:16_000_000});t.mock.method(Math,'random',()=>0);
 let reads=0;
 const refresh=page.pageRefresh({balance:async()=>{reads++;throw Object.assign(new Error('Too Many Requests'),{status:429});}},()=>{},{retry:true,delayMs:1});
 assert.equal(refresh.waitingMs,0);
 refresh.request();await flush();assert.equal(reads,1);
 assert.equal(refresh.waitingMs,page.PAGE_BUSY_MS);
 t.mock.timers.tick(10_000);
 assert.equal(refresh.waitingMs,page.PAGE_BUSY_MS-10_000);
 await refresh.close();
});

test('an explicit permanent refusal stays itself while another origin is cooling down',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:17_000_000});t.mock.method(Math,'random',()=>0);
 reportRateLimit('https://mempool.cooling.example/api/address/a/utxo','45');
 const denied=Object.assign(new Error('Native network route is not approved'),{status:403});
 let reads=0;const seen:Record<string,string>[]=[];
 const refresh=page.pageRefresh({balance:async()=>{reads++;throw denied;}},(_values,errors)=>seen.push({...errors}),{retry:true,delayMs:1});
 refresh.request();await flush();
 assert.equal(reads,1,'a 403 is not retried behind someone else’s cooldown');
 assert.equal(seen.at(-1)!.balance,page.errorText(denied),'and it reads as itself, not as a busy wait');
 assert.equal(refresh.waitingMs,0,'nor does it extend the shared pause');
 t.mock.timers.tick(page.PAGE_BUSY_MAX_MS);await flush();assert.equal(reads,1);
 await refresh.close();
});

test('a stored read cannot reset the pause a network refusal set',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:18_000_000});t.mock.method(Math,'random',()=>0);
 let stored=0,histories=0;
 const limited=()=>Object.assign(new Error('Too Many Requests'),{status:429});
 const refresh=page.pageRefresh({
  balance:async(network:boolean)=>{stored++;return network?1:2;},
  // The retry's answer is slow, so the stored read of the same round lands inside it rather than after its refusal.
  history:async()=>{if(++histories===1)throw limited();await new Promise(r=>setTimeout(r,1_000));throw limited();},
 },()=>{},{retry:true,delayMs:1,stored:['balance']});
 refresh.request();await flush();
 assert.deepEqual([stored,histories],[1,1]);
 assert.equal(refresh.waitingMs,page.PAGE_BUSY_MS,'the first refusal opens the pause');
 refresh.request();await flush();
 assert.deepEqual([stored,histories],[1,1],'both are held');
 t.mock.timers.tick(page.PAGE_BUSY_MS);await flush();
 assert.deepEqual([stored,histories],[2,2],'the stored read answered while the retry still waits');
 t.mock.timers.tick(1_000);await flush();
 assert.equal(refresh.waitingMs,2*page.PAGE_BUSY_MS,'the second refusal doubled rather than restarting from a stored success');
 await refresh.close();
});

test('the busy line names its bound once: within a minute, or the minutes rounded up',()=>{
 const line=(ms:number)=>page.pageBusyText(ms).slice('Showing your saved balance. The wallet’s servers are busy; trying again '.length);
 assert.deepEqual([30_000,60_000,60_001,150_000,300_000].map(line),['within a minute.','within a minute.','within 2 minutes.','within 3 minutes.','within 5 minutes.']);
 for(const ms of [30_000,300_000])assert.ok(page.isPageBusy(page.pageBusyText(ms)));
 assert.equal(page.isPageBusy('Showing your saved balance.'),false);
});

test('a busy wait and a real failure are reported apart, never as one classified string',()=>{
 const busy=page.pageBusyText(40_000);
 assert.deepEqual(page.pageReadErrors({balance:busy,history:'History unavailable'}),{busy,error:'History unavailable'});
 assert.deepEqual(page.pageReadErrors({history:'History unavailable',balance:busy}),{busy,error:'History unavailable'});
 assert.deepEqual(page.pageReadErrors({balance:busy}),{busy,error:''});
 assert.deepEqual(page.pageReadErrors({coins:'Indexer unavailable',history:'Indexer unavailable'}),{busy:'',error:'Indexer unavailable'});
 assert.deepEqual(page.pageReadErrors({}),{busy:'',error:''});
});

test('a refresh reads the network on its first round and after a forced one, and the store in between',async()=>{
 const rounds:boolean[]=[];
 const refresh=page.pageRefresh({balance:async(network:boolean)=>{rounds.push(network);return 1;}},()=>{});
 await refresh.request();await refresh.request();
 await refresh.request(true);await refresh.request();
 assert.deepEqual(rounds,[true,false,true,false]);
 await refresh.close();
});

test('pool startup retries an outage and does not publish a read completed after cancellation',async()=>{
 const controller=new AbortController();let reads=0;
 assert.equal(await page.retryPageRead(async()=>{if(++reads===1)throw new Error('The pool did not answer (503).');return 'ready';},controller.signal,{delayMs:1}),'ready');
 const pending=deferred<string>(),read=page.retryPageRead(()=>pending.promise,controller.signal);
 controller.abort();pending.resolve('obsolete');assert.equal(await read,undefined);
});

test('refresh publishes independent successes and clears only recovered read errors',async()=>{
 let broken=true;const hang=deferred<number>(),seen:{values:Record<string,unknown>;errors:Record<string,string>}[]=[];
 const refresh=page.pageRefresh({balance:async()=>{if(broken)throw new Error('explorer down');return 12;},address:async()=>'ark',history:()=>hang.promise,lightning:async()=>['incoming']},(values,errors)=>seen.push({values:{...values},errors:{...errors}}));
 refresh.request();await flush();
 assert.equal(seen.at(-1)!.values.address,'ark');assert.deepEqual(seen.at(-1)!.values.lightning,['incoming']);assert.equal(seen.at(-1)!.errors.balance,'explorer down');
 hang.resolve(1);await flush();broken=false;refresh.request();await flush();
 assert.equal(seen.at(-1)!.values.balance,12);assert.deepEqual(seen.at(-1)!.errors,{});await refresh.close();
});

test('a failed explorer refresh retains its last value and recovers without clearing another failure',async()=>{
 let balance=12,broken=false,historyBroken=false;const seen:{values:Record<string,unknown>;errors:Record<string,string>}[]=[];
 const refresh=page.pageRefresh({balance:async()=>{if(broken)throw new FetchError('private address',{url:'https://mempool.mutinynet.arkade.sh/.shielded-native-session/5/api/address/private/utxo',method:'GET'});return balance;},history:async()=>{if(historyBroken)throw new Error('history unavailable');return [];}},(values,errors)=>seen.push({values,errors}));
 refresh.request();await flush();assert.equal(seen.at(-1)!.values.balance,12);
 broken=true;historyBroken=true;refresh.request();await flush();
 assert.equal(seen.at(-1)!.values.balance,12);assert.match(seen.at(-1)!.errors.balance!,/Bitcoin explorer/);
 broken=false;balance=13;refresh.request();await flush();
 assert.equal(seen.at(-1)!.values.balance,13);assert.deepEqual(seen.at(-1)!.errors,{history:'history unavailable'});await refresh.close();
});

test('native read refresh recovers a transient provider failure without another page event',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let reads=0;const seen:{values:Record<string,unknown>;errors:Record<string,string>}[]=[];
 const refresh=page.pageRefresh({balance:async()=>{if(++reads===1)throw new FetchError('network unavailable',{method:'GET'});return 12;}},(values,errors)=>seen.push({values,errors}),{retry:true,delayMs:1});
 refresh.request();await flush();assert.equal(reads,1);assert.equal(seen.length,1);assert.ok(seen.at(-1)!.errors.balance);
 t.mock.timers.tick(2);await flush();assert.equal(reads,2);assert.equal(seen.at(-1)!.values.balance,12);assert.deepEqual(seen.at(-1)!.errors,{});await refresh.close();
});

test('closing native read refresh cancels retry backoff without another request or publication',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let reads=0,published=0;
 const refresh=page.pageRefresh({balance:async()=>{reads++;throw new FetchError('network unavailable',{method:'GET'});}},()=>{published++;},{retry:true,delayMs:1});
 refresh.request();await flush();assert.equal(reads,1);assert.equal(published,1);
 await refresh.close();t.mock.timers.tick(60_000);await flush();assert.equal(reads,1);assert.equal(published,1);
});

test('native read refresh does not retry a policy or financial refusal',async()=>{
 for(const error of [new Error('Native network route is not approved'),Object.assign(new Error('Deposits are paused.'),{code:'fee-paused'})]){
  let reads=0;const seen:Record<string,string>[]=[];
  const refresh=page.pageRefresh({balance:async()=>{reads++;throw error;}},(_values,errors)=>seen.push(errors),{retry:true,delayMs:1});
  refresh.request();await flush();await refresh.close();assert.equal(reads,1);assert.deepEqual(seen,[{balance:page.errorText(error)}]);
 }
});

test('refresh coalesces notifications and drains an active read without publishing after close',async()=>{
 const first=deferred<number>(),second=deferred<number>();let reads=0,active=0,maximum=0,published=0;
 const refresh=page.pageRefresh({value:async()=>{maximum=Math.max(maximum,++active);const value=await (++reads===1?first:second).promise;active--;return value;}},()=>{published++;});
 refresh.request();await flush();refresh.request();refresh.request();assert.equal(reads,1);
 first.resolve(1);await flush();assert.equal(reads,2);assert.equal(maximum,1);assert.equal(published,1);
 refresh.request();let closed=false;const close=refresh.close().then(()=>{closed=true;});await flush();assert.equal(closed,false);
 second.resolve(2);await close;assert.equal(reads,2);assert.equal(published,1);refresh.request();await flush();assert.equal(reads,2);
});

test('a forced refresh returns only after its coalesced read completes',async()=>{
 const pending=deferred<number>();let settled=false;
 const refresh=page.pageRefresh({value:()=>pending.promise},()=>{});
 const request=refresh.request().then(()=>{settled=true;});await flush();assert.equal(settled,false);
 pending.resolve(1);await request;assert.equal(settled,true);await refresh.close();
});

test('a pending explorer read does not delay later Lightning refreshes or overlap itself',async()=>{
 const slow=deferred<number>();let explorerReads=0,lightningReads=0;const seen:number[]=[];
 const refresh=page.pageRefresh({explorer:async()=>{explorerReads++;return slow.promise;},lightning:async()=>++lightningReads},data=>{if(data.lightning!==undefined)seen.push(data.lightning);});
 refresh.request();await flush();refresh.request();await flush();
 assert.equal(explorerReads,1);assert.equal(lightningReads,2);assert.equal(seen.at(-1),2);
 const close=refresh.close();slow.resolve(1);await close;assert.equal(explorerReads,1);
});

test('wallet disposal drains its own readers before closing resources even when a replacement refresh starts',async()=>{
 const oldRead=deferred(),newRead=deferred(),events:string[]=[],wallet={},replacement={};let published=0;
 const refreshes=new WeakMap<object,{close:()=>Promise<void>}>();
 const old=page.pageRefresh({history:async()=>{events.push('read');await oldRead.promise;events.push('read done');return 1;}},()=>{published++;});
 refreshes.set(wallet,old);old.request();await flush();
 const closed=page.disposeAfterPageReads(wallet,refreshes,async()=>{events.push('wallet');events.push('companion');events.push('journal');});
 const next=page.pageRefresh({history:async()=>{await newRead.promise;return 2;}},()=>{published++;});
 refreshes.set(replacement,next);next.request();const parallel=old.close();await flush();
 assert.deepEqual(events,['read']);assert.equal(published,0);
 oldRead.resolve();await Promise.all([closed,parallel]);
 assert.deepEqual(events,['read','read done','wallet','companion','journal']);assert.equal(published,0);
 newRead.resolve();await flush();assert.equal(published,1);await next.close();
});

test('a cancelled asynchronous preparation never creates an auto-shielding wallet',async()=>{
 const prepared=deferred<number>();let creates=0;
 const session=openPageWallet(()=>prepared.promise,async()=>{creates++;return {dispose:async()=>{}};});
 const closed=session.close();prepared.resolve(1);
 assert.equal(await session.ready,undefined);await closed;assert.equal(creates,0);
});

test('a wallet returned after cancellation is disposed once and never published',async()=>{
 const created=deferred<{dispose:()=>Promise<void>}>();let disposals=0;
 const session=openPageWallet(async()=>1,()=>created.promise);
 await flush();const closed=session.close();created.resolve({dispose:async()=>{disposals++;}});
 assert.equal(await session.ready,undefined);await closed;await session.close();assert.equal(disposals,1);
});

test('closing a wallet drains its private receive watcher before disposing its wallets and journal',async()=>{
 const events:string[]=[],release=deferred();
 const owned={dispose:async()=>{events.push('wallet');}};
 const session=openPageWallet(async()=>undefined,async()=>owned,async wallet=>{
  events.push('watcher');await release.promise;await wallet.dispose();events.push('companion');events.push('journal');
 });
 await session.ready;const closed=session.close();await flush();assert.deepEqual(events,['watcher']);
 release.resolve();await closed;await session.close();
 assert.deepEqual(events,['watcher','wallet','companion','journal']);
});

test('restore drains an accepted cache write and rejects later action-finish writes',async()=>{
 const repo=new InMemoryShieldedNoteRepository(),entered=deferred(),release=deferred(),events:string[]=[];
 const save=repo.saveAccount.bind(repo);repo.saveAccount=async(...args)=>{entered.resolve();await release.promise;await save(...args);events.push('saved');};
 const clear=repo.clear.bind(repo);repo.clear=async()=>{events.push('clear');await clear();};
 const cache=pageCache(repo),storage=storageOf();storage.setItem(SECRET,'old');storage.setItem(SENT,'legacy');storage.setItem(BORN+':pool','10');
 const write=cache.repository.saveAccount('pool',snapshot);await entered.promise;
 const restored=restorePageWallet('11'.repeat(32),{cache,storage,stop:async()=>{events.push('stopped');},reload:()=>{events.push('reload');}});
 await flush();assert.deepEqual(events,['stopped']);assert.equal(storage.getItem(SECRET),'old');
 await assert.rejects(cache.repository.saveAccount('pool',snapshot),/closed/i);
 release.resolve();await write;await restored;
 assert.deepEqual(events,['stopped','saved','clear','reload']);assert.equal(await repo.getAccount('pool'),undefined);
 assert.equal(storage.getItem(SECRET),'11'.repeat(32));assert.equal(storage.getItem(SENT),null);assert.equal(storage.getItem(BORN+':pool'),null);
 await assert.rejects(cache.repository.saveAccount('pool',snapshot),/closed/i);assert.equal(await repo.getAccount('pool'),undefined);
});

test('restore parses before stopping and preserves the secret and sent log on a failed clear',async()=>{
 const storage=storageOf(),repo=new InMemoryShieldedNoteRepository(),cache=pageCache(repo);let stops=0,reloads=0;
 storage.setItem(SECRET,'old');storage.setItem(SENT,'legacy');
 const options={cache,storage,stop:async()=>{stops++;},reload:()=>{reloads++;}};
 await assert.rejects(restorePageWallet('invalid',options));assert.equal(stops,0);
 await cache.repository.saveAccount('pool',snapshot);
 repo.clear=async()=>{throw new Error('clear denied');};
 await assert.rejects(restorePageWallet('22'.repeat(32),options),/clear denied/);
 assert.equal(stops,1);assert.equal(reloads,0);assert.equal(storage.getItem(SECRET),'old');assert.equal(storage.getItem(SENT),'legacy');
 assert.ok(await repo.getAccount('pool'));await assert.rejects(cache.repository.saveAccount('pool',snapshot),/closed/i);
});

for(const perPage of [false,true])test(`restore waits for pending creation, ${perPage?'page':'batch'} checkpoint and legacy save before clearing`,async()=>{
 const applying=deferred(),release=deferred(),created=deferred(),events:string[]=[];
 const store=storageOf(),repo=new InMemoryShieldedNoteRepository(),cache=pageCache(repo);
 store.setItem(SECRET,'old');store.setItem(SENT,JSON.stringify({'7':{to:'recipient'}}));
 const mutable={batchCount:0,apply:async()=>{applying.resolve();await release.promise;mutable.batchCount++;events.push('applied');}};
 const account=mutable as unknown as EpochAccount;
 const wallet={account,repositoryError:undefined as string|undefined,recordSent:()=>{},dispose:async()=>{events.push('disposed');},save:async()=>{
  try{await cache.repository.saveAccount('pool',snapshot);}catch{wallet.repositoryError='cache closed';}events.push('save returned');
 }};
 const checkpoint=()=>wallet.save();
 const syncing=epochCatchUp(account,async()=>({total:1,batches:[{}]}) as never,perPage?undefined:checkpoint,perPage?checkpoint:undefined);
 await applying.promise;let restoring=false;
 const legacy=importLegacySent(wallet,store,()=>!restoring);
 const session=openPageWallet(async()=>undefined,async()=>{await created.promise;return wallet;});await flush();
 const clear=repo.clear.bind(repo);repo.clear=async()=>{events.push('clear');await clear();};
 const restored=restorePageWallet('33'.repeat(32),{cache,storage:store,reload:()=>{events.push('reload');},stop:async()=>{
  restoring=true;const owned=await session.close();await legacy;if(owned)await epochIdle(owned.account,()=>undefined);
 }});
 await flush();assert.deepEqual(events,[]);created.resolve();await flush();assert.deepEqual(events,['disposed']);
 assert.equal(store.getItem(SECRET),'old');release.resolve();await syncing;await restored;
 assert.deepEqual(events,['disposed','applied','save returned','save returned','clear','reload']);
 await wallet.save();assert.equal(await repo.getAccount('pool'),undefined);assert.equal(wallet.repositoryError,'cache closed');
});

test('legacy migration waits for catch-up and retains its log when saving fails or restore starts',async()=>{
 const applying=deferred(),release=deferred(),storage=storageOf(),events:string[]=[];
 const mutable={batchCount:0,apply:async()=>{applying.resolve();await release.promise;mutable.batchCount++;events.push('applied');}};
 const account=mutable as unknown as EpochAccount;
 const syncing=epochCatchUp(account,async()=>({total:1,batches:[{}]}) as never);
 await applying.promise;storage.setItem(SENT,JSON.stringify({'7':{to:'recipient'}}));
 let restoring=false;
 const wallet={account,repositoryError:undefined as string|undefined,recordSent:()=>{events.push('recorded');},save:async()=>{events.push('saved');wallet.repositoryError='storage denied';}};
 const migrated=importLegacySent(wallet,storage,()=>!restoring);await flush();assert.deepEqual(events,['recorded']);
 release.resolve();await syncing;await migrated;assert.deepEqual(events,['recorded','applied','saved']);assert.ok(storage.getItem(SENT));
 wallet.save=async()=>{wallet.repositoryError=undefined;restoring=true;};await importLegacySent(wallet,storage,()=>!restoring);assert.ok(storage.getItem(SENT));
 restoring=false;wallet.save=async()=>{};await importLegacySent(wallet,storage,()=>!restoring);assert.equal(storage.getItem(SENT),null);
});

test('replacing a sheet unsubscribes, while dismissing it keeps tracking until the outcome',()=>{
 const states:unknown[]=[],callbacks:((s:{status:'pending'|'sent'})=>void)[]=[];let off=0;
 const fake=()=>({subscribe:(cb:typeof callbacks[number])=>{callbacks.push(cb);cb({status:'pending'});return()=>{off++;};},settled:pending}) as never;
 const sheet=pageSheet(s=>states.push(s)),first=fake();const a=sheet.watch(first,'A');sheet.watch(fake(),'B');
 assert.equal(off,1);callbacks[0]!({status:'sent'});a.fail('old failure');assert.equal(states.length,2);
 assert.equal((states.at(-1) as {title:string}).title,'B');assert.equal(sheet.watch(first,'A'),a);assert.equal(states.length,2);
 sheet.clear();callbacks[1]!({status:'sent'});assert.equal(off,1);assert.equal(states.at(-1),undefined);
});

test('a dismissed soundbar publishes the terminal payment outcome after the user returns',()=>{
 const states:any[]=[];let update:(state:any)=>void=()=>{};
 const handle={subscribe:(fn:typeof update)=>{update=fn;fn({status:'pending'});return()=>{};},settled:pending} as never;
 const sheet=pageSheet(s=>states.push(s));sheet.watch(handle,'Paying');
 sheet.clear();assert.equal(states.at(-1),undefined);
 update({status:'settled'});assert.equal(states.at(-1).done,true);assert.equal(states.at(-1).title,'Paying');
});

test('the page words a paused deposit wherever the pause sits in the error, and passes every other message through',()=>{
 const paused=Object.assign(new Error('Deposits are paused: accept it with acceptDepositFee({fixedSats:500,bps:0}).'),{code:'fee-paused'});
 assert.equal(page.errorText(paused),PAUSED_ERROR);
 assert.equal(page.errorText(new Error(paused.message,{cause:paused})),PAUSED_ERROR,'a reservation wraps it');
 assert.equal(page.errorText(new Error('The pool dropped this spend.')),'The pool dropped this spend.');
 assert.equal(page.errorText(Object.assign(new Error('A deposit owes a fee.'),{code:'fee-missing'})),'A deposit owes a fee.');
 assert.equal(page.errorText('pool refused'),'pool refused');
 assert.equal(page.errorText({code:'fee-paused-not'}),'The action failed.');
});

test('native SDK read failures identify the service without exposing addresses or session URLs',()=>{
 for(const suffix of ['/utxo','/txs']){
  const url='https://mempool.mutinynet.arkade.sh/.shielded-native-session/5/api/address/private-address'+suffix;
  for(const cause of ['unexpected failure at '+url,'toString']){
   const failure=new FetchError('Network request failed: GET '+url,{url,method:'GET',cause});
   assert.equal(page.errorText(failure),'Bitcoin explorer could not be reached. Wallet data may be out of date.');
  }
 }
 const url='https://mutinynet.arkade.sh/.shielded-native-session/5/v1/indexer/vtxos?scripts=private-script';
 assert.equal(page.errorText(new FetchError('Network request failed: GET '+url,{url,method:'GET',cause:'Tor connection failed'})),'Wallet indexer could not be reached. Wallet data may be out of date. The Tor connection failed.');
 assert.equal(page.errorText(new FetchError('Network request failed: GET '+url,{url,method:'GET',cause:'Tor connection failed: network directory is expired.'})),'Wallet indexer could not be reached. Wallet data may be out of date. The Tor connection failed (network directory is expired).');
 assert.equal(page.errorText(new FetchError('Network request failed: GET '+url,{url,method:'GET',cause:'Tor connection failed: '+url})),'Wallet indexer could not be reached. Wallet data may be out of date.');
 assert.equal(page.errorText(new FetchError('bad URL with private data',{url:'not a URL',method:'GET'})),'Wallet service could not be reached. Wallet data may be out of date.');
});

test('a paused native indexer read uses connection wording shared by both modes',()=>{
 const url='https://mutinynet.arkade.sh/.shielded-native-session/5/v1/indexer/vtxos';
 const cause='Native network generation is retired or paused';
 assert.equal(page.errorText(new FetchError('Network request failed: GET '+url,{url,method:'GET',cause})),'Wallet indexer could not be reached. Wallet data may be out of date. The connection was paused.');
});

test('a failed native mutation keeps its unknown outcome and paused deposit wording',()=>{
 const url='https://mutinynet.arkade.sh/.shielded-native-session/5/v1/tx/submit';
 assert.equal(page.errorText(new FetchError('Network request failed: POST '+url,{url,method:'POST'})),'The wallet service request did not finish. Its outcome may be unknown. Check its status before trying again.');
 const paused=Object.assign(new Error('Deposits are paused.'),{code:'fee-paused'});
 assert.equal(page.errorText(new FetchError('Network request failed: POST '+url,{url,method:'POST',cause:paused})),PAUSED_ERROR);
});

test('a shielded handle that fails on a paused deposit shows the page\'s words on its sheet, and any other failure keeps its message',async()=>{
 const paused=Object.assign(new Error('Deposits are paused: accept it with acceptDepositFee({fixedSats:500,bps:0}).'),{code:'fee-paused'});
 for(const [failure,text,updates] of [[new Error(paused.message,{cause:paused}),PAUSED_ERROR,3],[paused,PAUSED_ERROR,3],[new Error('The pool dropped this spend.'),'The pool dropped this spend.',2]] as const){
  const states:unknown[]=[],handle=shieldedHandle({title:'Shielding 500 sats',steps:['Prepare','Included'],railId:'shielded-deposit'},async()=>{throw failure;});
  pageSheet(s=>states.push(s)).watch(handle,'Shielding 500 sats');
  await handle.settled().catch(()=>{});await flush();
  assert.equal((states.at(-1) as {error:string}).error,text);assert.equal(states.length,updates,'the start, the handle\'s own failure, and a rewording only when there is one');
 }
});

test('the run\'s verdict stays on the sheet when the handle\'s own watcher reports again, and without one the sheet carries none',()=>{
 const states:any[]=[];let update:(state:any)=>void=()=>{};
 const handle={subscribe:(fn:typeof update)=>{update=fn;fn({status:'pending'});return()=>{};},settled:pending} as never;
 const owner=pageSheet(s=>states.push(s)).watch(handle,'Sending');
 owner.fail(new Error('Not a shielded address.'),false);
 assert.equal(states.at(-1).unknown,false);assert.equal(states.at(-1).error,'Not a shielded address.');
 update({status:'failed',error:'late'});assert.equal(states.at(-1).unknown,false,'a later watcher state keeps the proof');
 const other:any[]=[];pageSheet(s=>other.push(s)).begin('Renewing your coins').fail(new Error('x'));
 assert.equal('unknown' in other.at(-1),false,'no proof, no verdict');
});

test('the retry hint belongs only to the wallet\'s own shielding whose failure is proven: never to a user\'s Shielding again, never to an unresolved one',async()=>{
 const failing=(release:boolean,o:{id?:string;steps?:readonly string[];railId?:string}={})=>shieldedHandle({...o,title:'Shielding 500 sats',steps:o.steps??shieldedSteps.shield,railId:o.railId??'shielded-deposit'},async()=>{throw Object.assign(new Error('refused'),{release});});
 const last=async(o:{release:boolean;wallet:boolean;id?:string;steps?:readonly string[];railId?:string})=>{const states:any[]=[],sheet=pageSheet(s=>states.push(s)),handle=failing(o.release,o);if(o.wallet)sheet.announce(handle,handle.title,false);else sheet.watch(handle,'Shielding again');await handle.settled().catch(()=>{});await flush();return states.at(-1);};
 assert.deepEqual([(await last({release:true,wallet:true})).unknown,(await last({release:true,wallet:true})).retries],[false,true]);
 assert.equal((await last({release:false,wallet:true})).retries,undefined,'unresolved: amber, no hint');
 assert.equal((await last({release:true,wallet:false})).retries,undefined,'a user action is not retried by the wallet');
 // A Lightning payout's deposit names its record, not its rail, and the shielding pass starts it again under a fresh id.
 assert.equal((await last({release:true,wallet:true,id:'lightning-shield-ab:0',railId:'shielded-lightning-deposit'})).retries,true);
 assert.equal((await last({release:true,wallet:true,steps:shieldedSteps.send,railId:'shielded'})).retries,undefined,'a payment the wallet announced is not shielding');
 assert.ok(readFileSync('src/shielded/wallet.ts','utf8').includes("shieldedHandle({title:shieldTitle(plan,this.depositFeeOnPlan(plan)),steps:shieldedSteps.shield,railId:'shielded-deposit'}"),'the steps the wallet gives its shield() handle, which auto-shield runs');
 assert.ok(readFileSync('src/shielded/wallet.ts','utf8').includes("steps:shieldedSteps.shield,railId:'shielded-lightning-deposit'"),'and the ones it gives a Lightning payout’s deposit');
});

test('any action the wallet started, proven not sent, is a failure; unproven it stays unconfirmed; the hint stays the auto-shield\'s',async()=>{
 const {soundbarItem}=await import('../app/src/wallet-soundbar.tsx');
 const merge=async(release:boolean)=>{const states:any[]=[],handle=shieldedHandle({title:'Merging two notes',steps:['Pick two notes','Included'],railId:'shielded-merge'},async()=>{throw Object.assign(new Error('refused'),{release});});pageSheet(s=>states.push(s)).announce(handle,handle.title,false);await handle.settled().catch(()=>{});await flush();return soundbarItem({sheet:states.at(-1),recovering:false,inFlight:false,recoveryLine:''});};
 const proven=await merge(true);assert.deepEqual([proven?.title,proven?.line,proven?.state],['Merging two notes didn’t go through.','refused','failed']);
 const unproven=await merge(false);assert.deepEqual([unproven?.title,unproven?.state],['Not confirmed yet','unknown']);
});

test('Try again after a failed pull redoes its private sync, and its error clears only when that sync succeeds',async()=>{
 const calls:string[]=[],run=(sync?:()=>Promise<unknown>,refresh=async()=>{calls.push('refresh');})=>page.retryReads({sync,refresh});
 assert.equal(await run(async()=>{calls.push('sync');throw new Error('Failed to fetch');}),page.OFFLINE_TEXT,'failing again, the notice stays with the new error');
 assert.equal(await run(async()=>{calls.push('sync');}),'');
 assert.equal(await run(),'','no failed pull, nothing to redo');
 assert.deepEqual(calls,['sync','refresh','sync','refresh','refresh'],'the sync first, then the reads, every time');
 assert.equal(await run(undefined,async()=>{throw new Error('closed');}),'','a read that throws cannot leave Trying… behind');
});

test('a plain failed handle retains its string error when the page catches settlement',async()=>{
 const release=deferred();const states:unknown[]=[];
 const handle=makeHandle('plain',async emit=>{emit({status:'sent'});await release.promise;throw 'pool refused';});
 const owner=pageSheet(s=>states.push(s)).watch(handle,'Sending');
 release.resolve();try{await handle.settled();}catch(error){owner.fail(error);}
 assert.equal((states.at(-1) as {error:string}).error,'pool refused');assert.equal((states.at(-1) as {current:number}).current,1);
});

test('zero-sat asset activities preserve the actual SDK sent and received direction',async()=>{
 for(const type of [TxType.TxSent,TxType.TxReceived]){
  const tx:ArkTransaction={key:{arkTxid:'asset',boardingTxid:'',commitmentTxid:''},type,amount:0,settled:true,createdAt:1,assets:[{assetId:'aa'.repeat(34),amount:9007199254740993n}]};
  const wallet={getTransactionHistory:async()=>[tx],activity:new ActivityRegistry()};
  const rows=await Wallet.prototype.getActivityHistory.call(wallet as never) as Activity[];
  assert.equal(rows[0]!.amount,0);assert.equal(activityReceived(rows[0]!),type===TxType.TxReceived);
 }
});

test('a shield or merge row keeps the sats in the wallet, so History shows it neither in nor out',()=>{
 const row=(kind:string|undefined,amount:number,type:TxType)=>({id:kind??'arkade',amount,createdAt:1,settled:true,...(kind?{intent:{kind,label:kind}}:{}),txs:[{key:{arkTxid:'aa'.repeat(32),boardingTxid:'',commitmentTxid:''},type,amount:Math.abs(amount),settled:true,createdAt:1}]}) as Activity;
 assert.deepEqual([row('shield',-50_000,TxType.TxSent),row(undefined,50_000,TxType.TxReceived),row('unshield',-1_000,TxType.TxSent),row('merge',0,TxType.TxSent)].map(page.historyDirection),['own','in','out','own']);
});

const quoteOf=(railId:string,send:()=>Promise<unknown>=async()=>undefined)=>({railId,amount:500,fee:0,total:500,send}) as RouteQuote;

test('a Taproot request never drops to the batch rail while swaps start, even with other payment parameters',async()=>{
 const router=new PaymentRouter({wallet:{} as Wallet,prefs:{priority:['shielded','onchain-swap','onchain']}});
 let exits=0;
 router.use({id:'onchain',match:()=>true,quote:async()=>{exits++;return quoteOf('onchain');}});
 const to='tb1pqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0slua5fd';
 const raw='bitcoin:'+to+'?amount=0.000005&shielded=invalid';
 await assert.rejects(page.pagePaymentRoute(router,{raw}),/Bitcoin swaps are unavailable/);
 assert.equal(exits,0);
 router.use({id:'onchain-swap',match:()=>true,quote:async()=>quoteOf('onchain-swap')});
 assert.equal((await page.pagePaymentRoute(router,{raw})).railId,'onchain-swap');
 router.use({id:'shielded',match:()=>true,quote:async()=>quoteOf('shielded')});
 assert.equal((await page.pagePaymentRoute(router,{raw})).railId,'shielded');
 assert.equal(exits,0);
});

test('a payment link is paid at the amount it asks for, whichever rail would carry it',async()=>{
 let asked=0;const tr='tb1pqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0slua5fd',wpkh='tb1qmt3ue2senlg6ddgmr76hwsk0rdvdk4rgeaen7l';
 const router=new PaymentRouter({wallet:{} as Wallet,prefs:{priority:['shielded','shielded-exit','onchain-swap']}});
 for(const id of ['shielded','shielded-exit','onchain-swap'])router.use({id,match:()=>true,quote:async()=>{asked++;return quoteOf(id);}});
 const asset='ab'.repeat(34);
 for(const raw of [`bitcoin:${wpkh}?amount=0.0001`,`bitcoin:${tr}?amount=0.0001`,`bitcoin:${tr}?amount=0.0001&ark=${asset}`,`bitcoin:${wpkh}?amount=0.0001&shielded=${asset}`])
  await assert.rejects(page.pagePaymentRoute(router,{raw,amount:5000}),/asks for 10,000 sats, not the 5,000 sats typed/,raw);
 assert.equal(asked,0,'neither amount is quoted');
 assert.equal((await page.pagePaymentRoute(router,{raw:`bitcoin:${wpkh}?amount=0.0001&assetid=${asset}`,amount:330,assets:[{assetId:asset,amount:5n}]})).railId,'shielded','an asset link names units, not the carrier sats');
 assert.equal((await page.pagePaymentRoute(router,{raw:`bitcoin:${wpkh}?amount=0.0001`,amount:10_000})).railId,'shielded');
});

test('Bitcoin funding releases only the form while the swap is still confirming',async()=>{
 const gate=deferred(),result={railId:'onchain-swap',swapId:'rfq:paid',txid:'aa'.repeat(32)};
 const handle=makeHandle('btc',async emit=>{
  emit({status:'sent',result});await gate.promise;emit({status:'settled',result});return result;
 });
 assert.equal(await page.paymentStage(handle),'funded');
 assert.equal(handle.status,'sent');
 gate.resolve();await handle.settled();assert.equal(handle.status,'settled');
 for(const partial of [{...result,railId:'lightning'},{...result,txid:undefined},{...result,swapId:undefined}]){
  const next=makeHandle('test',async emit=>{
   emit({status:'sent',result:partial});await Promise.resolve();throw new Error('incomplete');
  });
  await assert.rejects(page.paymentStage(next),/incomplete/);
 }
});

test('only mounted activity lists format rows, leaving the full history available',()=>{
 const rows=Array.from({length:1000},(_,i):Activity=>({id:String(i),amount:i+1,createdAt:1000-i,settled:true,txs:[]}));
 const preview=rows.slice(0,3);
 for(const docked of [true,false]){
  assert.deepEqual(page.activityRowsForView(rows,'home',docked),preview);
  for(const tab of ['receive','send'] as const){
   assert.deepEqual(page.activityRowsForView(rows,tab,docked),docked?preview:[]);
  }
  assert.equal(page.activityRowsForView(rows,'activity',docked),rows);
  assert.equal(rows.length,1000);
  assert.equal(rows.at(-1)?.id,'999');
 }
 assert.deepEqual(page.activityRowsForView(rows.slice(0,1),'home',false),[rows[0]]);
 assert.deepEqual(page.activityRowsForView([],'home',true),[]);
});

test('the Bitcoin receipt stays pending until the claim confirms, including when history arrives later',()=>{
 const tx={key:{arkTxid:'funding',boardingTxid:'',commitmentTxid:''},type:TxType.TxSent,amount:1100,settled:true,createdAt:100};
 const withdrawal:Activity={id:'pool',amount:-1100,createdAt:100,settled:true,txs:[tx],intent:{kind:'unshield',metadata:{batch:2}}};
 const receipt:Activity={...withdrawal,id:'bitcoin',settled:false,intent:{kind:'onchain-swap',outcome:'pending',metadata:{fundingTxid:'funding',delivered:1000}}};
 const withdrawalFirst=page.pageActivityNotice([withdrawal],page.pageActivityNotice([],undefined,3).seen,3);
 assert.equal(withdrawalFirst.notice?.text,'Withdrew 1,100 sats');
 assert.equal(page.pageActivityNotice(page.pageActivityHistory([withdrawal],[receipt]),withdrawalFirst.seen,3).notice?.text,'Sending 1,100 sats');
 const first=page.pageActivityHistory([],[receipt]);
 assert.deepEqual(first,[receipt]);
 const start=page.pageActivityNotice(first,page.pageActivityNotice([],undefined,3).seen,3);
 assert.equal(start.notice?.text,'Sending 1,100 sats');
 assert.equal(start.notice?.detail,'Awaiting Bitcoin confirmation');
 const joined=page.pageActivityHistory([withdrawal],[receipt]);
 assert.equal(joined.length,1);assert.equal(joined[0]!.settled,false);
 assert.equal(joined[0]!.intent?.metadata?.batch,2);
 assert.equal(page.pageActivityNotice(joined,start.seen,3).notice,undefined);
 const boarding:Activity={...withdrawal,id:'boarding',amount:900,intent:{kind:'lightning-receive',metadata:{rail:'bitcoin',stage:'boarding'}}};
 assert.equal(page.pageActivityNotice([boarding],start.seen,3).notice,undefined);
});

test('receipts match distinct withdrawals, including repeated transaction keys and ambiguous funding',()=>{
 const tx=(arkTxid:string)=>({key:{arkTxid,boardingTxid:'',commitmentTxid:''},type:TxType.TxSent,amount:500,settled:true,createdAt:100});
 const withdrawal:Activity={id:'pool',amount:-500,createdAt:100,settled:true,txs:[tx('a'),tx('a')],intent:{kind:'unshield'}};
 const bitcoin:Activity={...withdrawal,id:'bitcoin',settled:false,intent:{kind:'onchain-swap',outcome:'pending',metadata:{fundingTxid:'a'}}};
 const paid:Activity={...withdrawal,id:'paid',intent:{kind:'lightning-send',outcome:'paid',metadata:{fundingTxid:'b'}}};
 const mixed={...withdrawal,txs:[tx('a'),tx('b')]};
 assert.deepEqual(page.pageActivityHistory([withdrawal],[bitcoin]),[bitcoin]);
 assert.deepEqual(page.pageActivityHistory([mixed],[bitcoin,paid]),[mixed]);
 assert.deepEqual(page.pageActivityHistory([withdrawal,mixed],[bitcoin,paid]),[withdrawal,mixed]);
 assert.deepEqual(page.pageActivityHistory([withdrawal],[bitcoin,{...bitcoin,id:'second'}]),[withdrawal]);
 assert.deepEqual(page.pageActivityHistory([withdrawal],[{...bitcoin,amount:-501}]),[withdrawal,{...bitcoin,amount:-501}]);
});

test('history checks each funding transaction a bounded number of times even for equal amounts',()=>{
 let reads=0;
 const history:Activity[]=Array.from({length:128},(_,i)=>({id:String(i),amount:-500,createdAt:i,settled:true,intent:{kind:'unshield'},
  txs:[{key:{get arkTxid(){reads++;return String(i);},boardingTxid:'',commitmentTxid:''},type:TxType.TxSent,amount:500,settled:true,createdAt:i}]}));
 const receipts:Activity[]=history.map(row=>({...row,id:'swap-'+row.id,settled:false,intent:{kind:'onchain-swap',outcome:'pending',metadata:{fundingTxid:row.id}}}));
 const rows=page.pageActivityHistory(history,receipts);
 assert.equal(rows.length,history.length);
 assert.ok(rows.every((row,i)=>!row.settled&&row.id==='swap-'+(history.length-1-i)));
 assert.ok(reads<=history.length*3,`read ${reads} transaction keys for ${history.length} withdrawals`);
});

test('only pool-funded rails skip the unrelated Arkade balance read before confirmation',()=>{
 for(const id of ['shielded','shielded-withdraw','onchain-swap','lightning','lnurl-shielded','lnurl-lightning','lnurl-arkade'])assert.equal(page.readsArkCoins(id),false);
 for(const id of ['ark','ark-asset','onchain','shielded-exit','future-rail'])assert.equal(page.readsArkCoins(id),true);
});

test('a paid Lightning receipt enriches exactly one matching withdrawal without duplicating its debit',()=>{
 const tx={key:{arkTxid:'funding',boardingTxid:'',commitmentTxid:''},type:TxType.TxSent,amount:2113,settled:true,createdAt:100};
 const withdrawal:Activity={id:'pool-row',amount:-2113,createdAt:100,settled:true,txs:[tx],intent:{kind:'unshield',label:'Withdrawn from the pool',metadata:{batch:146,notes:1}}};
 const receipt:Activity={id:'receipt',amount:-2113,createdAt:200,settled:true,txs:[tx],intent:{kind:'lightning-send',label:'Sent over Lightning',outcome:'paid',metadata:{fundingTxid:'funding',delivered:2100,description:'Two coffees'}}};
 const incoming:Activity={id:'incoming',amount:2000,createdAt:150,settled:false,txs:[],intent:{kind:'lightning-receive',outcome:'shielding'}};
 const rows=page.pageActivityHistory([withdrawal],[receipt,incoming]);assert.equal(rows.length,2);assert.equal(rows[0],incoming);
 const paid=rows[1]!;assert.equal(paid.id,withdrawal.id);assert.equal(paid.amount,-2113);assert.equal(paid.txs,withdrawal.txs);
 assert.deepEqual(paid.intent,{kind:'lightning-send',label:'Sent over Lightning',outcome:'paid',metadata:{batch:146,notes:1,fundingTxid:'funding',delivered:2100,description:'Two coffees'}});assert.equal(activityReceived(paid),false);
 assert.deepEqual(page.pageActivityHistory([withdrawal],[receipt,incoming]),rows);
 for(const unbound of [{...receipt,amount:-2000},{...receipt,intent:{...receipt.intent!,metadata:{fundingTxid:'other'}}}]){
  const untouched=page.pageActivityHistory([withdrawal],[unbound,incoming]);assert.equal(untouched.length,2);assert.equal(untouched[1],withdrawal);
 }
 const ambiguous=page.pageActivityHistory([withdrawal,{...withdrawal,id:'another'}],[receipt]);assert.equal(ambiguous.length,2);assert.ok(ambiguous.every(row=>row.intent?.label==='Withdrawn from the pool'));
});

test('a Lightning receipt merged with its pool withdrawal never shows the swap address',()=>{
 const tx={key:{arkTxid:'funding',boardingTxid:'',commitmentTxid:''},type:TxType.TxSent,amount:2113,settled:true,createdAt:100};
 const withdrawal:Activity={id:'pool-row',amount:-2113,createdAt:100,settled:true,txs:[tx],intent:{kind:'unshield',label:'Withdrawn from the pool',metadata:{batch:146,to:'tark1swap'}}};
 const receipt=(extra:object):Activity=>({id:'receipt',amount:-2113,createdAt:200,settled:true,txs:[tx],intent:{kind:'lightning-send',label:'Sent over Lightning',outcome:'paid',metadata:{fundingTxid:'funding',...extra}}});
 const merged=page.pageActivityHistory([withdrawal],[receipt({})])[0]!.intent!.metadata!;
 assert.equal(Object.hasOwn(merged,'to'),false);assert.equal(merged.batch,146);
 assert.equal(page.pageActivityHistory([withdrawal],[receipt({to:'alice@pay.example'})])[0]!.intent!.metadata!.to,'alice@pay.example');
});

test('same-funds pool, watchdog and quote-read notifications preserve one slow quote and its explicit confirmation',async()=>{
 let routes=0,sends=0;const quotes=pageQuotes(()=>{}),pending=deferred<RouteQuote>();
 const snapshot={token:'pool',batch:1,notes:[{nullifier:1n,asset:0n,amount:1000n}],inFlight:new Set<bigint>()};
 const funds=page.pageQuoteFunds(()=>snapshot,quotes.clear),coins=[{txid:'a',vout:0,value:100},{txid:'b',vout:1,value:200}];
 funds.update(coins);const context={wallet:{},revision:funds.revision,key:'invoice:500'};
 quotes.load(context,()=>{routes++;return pending.promise;});await flush();
 snapshot.batch++;funds.update([...coins].reverse());funds.update();funds.update(coins.map(coin=>({...coin})));
 assert.equal(funds.revision,context.revision);assert.equal(quotes.read(context).pending,true);assert.equal(routes,1);
 const displayed=quoteOf('lightning',async()=>{sends++;return 'paid';});pending.resolve(displayed);await flush();
 funds.update();assert.equal(quotes.read(context).quote,displayed);assert.equal(sends,0);
 assert.equal(await quotes.send({...context,revision:funds.revision},displayed),'paid');assert.equal(sends,1);assert.equal(routes,1);
});

for(const change of ['note','reservation','native-outpoint','native-asset','pool'] as const)test(`an actual ${change} change invalidates a quote even without a balance change`,async()=>{
 let sends=0;const quotes=pageQuotes(()=>{}),snapshot={token:'pool',notes:[{nullifier:1n,asset:0n,amount:1000n}],inFlight:new Set<bigint>()};
 const coins=[{txid:'a',vout:0,value:100,assets:[{assetId:'asset',amount:3n}]}],funds=page.pageQuoteFunds(()=>snapshot,quotes.clear);
 funds.update(coins);const context={wallet:{},revision:funds.revision,key:'recipient:500'},displayed=quoteOf('shielded',async()=>{sends++;});
 quotes.load(context,async()=>displayed);await flush();
 if(change==='note')snapshot.notes[0]!.nullifier=2n;
 if(change==='reservation')snapshot.inFlight.add(1n);
 if(change==='native-outpoint')coins[0]!.txid='replacement';
 if(change==='native-asset')coins[0]!.assets[0]!.amount=2n;
 if(change==='pool')snapshot.token='replacement-pool';
 const revision=funds.update(coins);assert.notEqual(revision,context.revision);assert.equal(quotes.read(context).quote,undefined);
 await assert.rejects(quotes.send({...context,revision},displayed),/changed/);assert.equal(sends,0);
});

test('a quote refused while the notes were unchecked is dropped once they are checked',async()=>{
 const quotes=pageQuotes(()=>{}),snapshot={token:'pool',notes:[],inFlight:new Set<bigint>(),unchecked:true};
 const funds=page.pageQuoteFunds(()=>snapshot,quotes.clear),context={wallet:{},revision:funds.revision,key:'invoice:500'};
 quotes.load(context,async()=>{throw new Error(UNCHECKED_NOTES);});await flush();
 assert.equal(quotes.read(context).error,UNCHECKED_NOTES);
 snapshot.unchecked=false;const revision=funds.update();
 assert.notEqual(revision,context.revision);assert.equal(quotes.read(context).error,undefined);
 assert.ok(walletSource().includes('inFlight:created.inFlight,unchecked:created.unchecked}),'),'the page\'s funds read the flip');
});

test('fresh confirmation reads reject a changed native coin before sending the displayed quote',async()=>{
 let sends=0;const quotes=pageQuotes(()=>{}),funds=page.pageQuoteFunds(()=>({token:'pool',notes:[],inFlight:new Set<bigint>()}),quotes.clear);
 const coins=[{txid:'original',vout:0,value:500}],read=deferred<typeof coins>();funds.update(coins);
 const context={wallet:{},revision:funds.revision,key:'recipient:500'},displayed=quoteOf('ark',async()=>{sends++;});
 quotes.load(context,async()=>displayed);await flush();
 const sending=(async()=>quotes.send({...context,revision:funds.update(await read.promise)},displayed))();
 read.resolve([{txid:'replacement',vout:0,value:500}]);await assert.rejects(sending,/changed/);assert.equal(sends,0);
});

test('an actual reservation change suppresses a late quote result without another remote quote',async()=>{
 let routes=0;const pending=deferred<RouteQuote>(),quotes=pageQuotes(()=>{}),inFlight=new Set<bigint>();
 const funds=page.pageQuoteFunds(()=>({token:'pool',notes:[{nullifier:1n,asset:0n,amount:500n}],inFlight}),quotes.clear),context={wallet:{},revision:funds.revision,key:'invoice:500'};
 quotes.load(context,()=>{routes++;return pending.promise;});await flush();inFlight.add(1n);funds.update();
 pending.resolve(quoteOf('lightning'));await flush();assert.equal(routes,1);assert.equal(quotes.read({...context,revision:funds.revision}).quote,undefined);
});

test('editing a payment invalidates a pending quote without requesting another one',async()=>{
 let routes=0;const result=deferred<RouteQuote>(),quotes=pageQuotes(()=>{});
 const context={wallet:{},revision:1,key:'invoice:500'};
 quotes.invalidate(context);assert.equal(routes,0);
 quotes.load(context,()=>{routes++;return result.promise;});
 assert.equal(quotes.read(context).pending,true);await flush();assert.equal(routes,1);
 const edited={...context,key:'invoice:600'};quotes.invalidate(edited);
 assert.equal(quotes.read(edited).pending,undefined);assert.equal(quotes.read(context).pending,undefined);
 result.resolve(quoteOf('lightning'));await flush();
 assert.equal(routes,1);assert.equal(quotes.read(context).quote,undefined);assert.equal(quotes.read(edited).quote,undefined);
});

test('the page builds its router through the review guard, so a closed review asks nobody again',()=>{
 assert.ok(readFileSync('app/src/RollupWallet.tsx','utf8').includes('return pageQuoteRoute(()=>pagePaymentRoute(wallet.router(assertCurrent),request,assertCurrent,to.trim()),()=>startingRef.current,assertCurrent);'));
});

test('a cancelled review never starts routing in the queued microtask',async()=>{
 const quotes=pageQuotes(()=>{}),context={wallet:{},revision:1,key:'alice:500'};let routes=0;
 const stop=quotes.load(context,async()=>{routes++;return quoteOf('lightning');});
 stop();await flush();
 assert.equal(routes,0);assert.deepEqual(quotes.read(context),{});
});

test('closing Send cancels the pending review before a delayed lookup can disclose the amount',async()=>{
 const context={wallet:{},revision:1,key:'alice:500'},quotes=pageQuotes(()=>{}),lookup=deferred();
 let callbacks=0;
 quotes.load(context,async assertCurrent=>{
  await lookup.promise;assertCurrent();callbacks++;
  return quoteOf('lnurl-shielded');
 });
 await flush();
 quotes.invalidate(context,true);assert.equal(quotes.read(context).pending,true);
 quotes.invalidate(context,false);assert.deepEqual(quotes.read(context),{});
 const replacement=quoteOf('lightning');
 quotes.load(context,async()=>replacement);
 lookup.resolve();await flush();
 assert.equal(callbacks,0);assert.equal(quotes.read(context).quote,replacement);
});

test('closing Send keeps a reviewed quote valid through a confirmation balance read',async()=>{
 const context={wallet:{},revision:1,key:'recipient:500'},quotes=pageQuotes(()=>{}),balance=deferred();
 let sends=0;const reviewed=quoteOf('ark',async()=>{sends++;return 'paid';});
 quotes.load(context,async()=>reviewed);await flush();
 const sending=balance.promise.then(()=>quotes.send(context,reviewed));
 quotes.invalidate(context,false);assert.equal(quotes.read(context).quote,reviewed);
 balance.resolve();assert.equal(await sending,'paid');assert.equal(sends,1);
});

test('only the current payment retries when a slow Lightning startup finishes',async()=>{
 const start=deferred(),quotes=pageQuotes(()=>{}),context={wallet:{},revision:1,key:'alice:500'},edited={...context,key:'bob:500'};
 const calls:string[]=[];let ready=false;
 const review=(request:typeof context)=>quotes.load(request,assertCurrent=>pageQuoteRoute(async()=>{
  calls.push(request.key);if(!ready)throw new Error('Waiting for Lightning');
  return quoteOf('lightning');
 },()=>start.promise,assertCurrent));
 review(context);await flush();quotes.invalidate(edited);
 review(edited);await flush();assert.equal(quotes.read(edited).pending,true);
 ready=true;start.resolve();await flush();
 assert.deepEqual(calls,['alice:500','bob:500','bob:500']);
 assert.equal(quotes.read(edited).quote?.railId,'lightning');assert.deepEqual(quotes.read(context),{});
});

test('a funds change during Bitcoin rail selection stops the swap quote before dispatch',async()=>{
 const quotes=pageQuotes(()=>{}),ready=deferred<boolean>(),router=new PaymentRouter({wallet:{} as Wallet,prefs:{priority:['onchain-swap']}});
 const raw='tb1pqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0slua5fd',context={wallet:{},revision:1,key:raw};
 let checks=0,requests=0;
 router.use({id:'onchain-swap',match:()=>true,available:()=>{checks++;return ready.promise;},quote:async()=>{requests++;return quoteOf('onchain-swap');}});
 quotes.load(context,assertCurrent=>page.pagePaymentRoute(router,{raw,amount:500},assertCurrent));
 await flush();assert.equal(checks,1);
 quotes.invalidate({...context,revision:2});ready.resolve(true);await flush();
 assert.equal(requests,0);assert.deepEqual(quotes.read(context),{});
});

test('a pending quote cannot publish after the request, funds or wallet changes',async()=>{
 const quotes=pageQuotes(()=>{}),wallet={},context={wallet,revision:1,key:'alice:500'},first=deferred<RouteQuote>();
 const stop=quotes.load(context,()=>first.promise);
 assert.equal(quotes.read(context).quote,undefined);
 const next={...context,key:'bob:500'},second=quoteOf('shielded');
 stop();quotes.load(next,async()=>second);await flush();first.resolve(quoteOf('ark'));await flush();
 assert.equal(quotes.read(next).quote,second);assert.equal(quotes.read(context).quote,undefined);
 assert.equal(quotes.read({...next,revision:2}).quote,undefined);
 assert.equal(quotes.read({...next,wallet:{}}).quote,undefined);
 let reject!:(error:unknown)=>void;
 const old=quotes.load(context,()=>new Promise<RouteQuote>((_,fail)=>{reject=fail;}));await flush();old();
 quotes.load(next,async()=>second);await flush();reject('obsolete refusal');await flush();
 assert.equal(quotes.read(next).quote,second);assert.equal(quotes.read(next).error,undefined);
});

test('confirmation sends only the displayed quote and cannot reroute or reuse an invalidated quote',async()=>{
 let routes=0,privateSends=0,publicSends=0;
 const context={wallet:{},revision:1,key:'recipient:500'},quotes=pageQuotes(()=>{});
 const privateQuote=quoteOf('shielded-withdraw',async()=>{privateSends++;return 'private';});
 const route=async()=>{routes++;return routes===1?privateQuote:quoteOf('ark',async()=>{publicSends++;});};
 quotes.load(context,route);await flush();const displayed=quotes.read(context).quote!;
 await assert.rejects(quotes.send({...context,key:'different:500'},displayed),/changed/);
 await assert.rejects(quotes.send({...context,revision:2},displayed),/changed/);
 assert.equal(await quotes.send(context,displayed),'private');
 assert.deepEqual([routes,privateSends,publicSends],[1,1,0]);
 await assert.rejects(quotes.send(context,displayed),/changed/);
 quotes.load(context,route);await flush();quotes.clear();
 await assert.rejects(quotes.send(context,displayed),/changed/);
 assert.deepEqual([routes,privateSends,publicSends],[2,1,0]);
});

test('a funds notification clears the displayed quote before a replacement route resolves',async()=>{
 const context={wallet:{},revision:1,key:'recipient:500'},quotes=pageQuotes(()=>{}),replacement=deferred<RouteQuote>();
 const first=quoteOf('shielded-withdraw');quotes.load(context,async()=>first);await flush();
 quotes.clear();assert.equal(quotes.read(context).quote,undefined);
 const current={...context,revision:2};quotes.load(current,()=>replacement.promise);
 await assert.rejects(quotes.send(context,first),/changed/);
 replacement.resolve(quoteOf('ark'));await flush();assert.equal(quotes.read(current).quote?.railId,'ark');
});

test('a shown quote expires on screen at its deadline, while a cleared or replaced one does not',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:1_000_000_000});
 let renders=0;const context={wallet:{},revision:1,key:'invoice'},quotes=pageQuotes(()=>{renders++;},()=>Date.now());
 const expiring={...quoteOf('lightning'),meta:{expiresAt:1_000_005}} as RouteQuote;
 quotes.load(context,async()=>expiring);await flush();
 t.mock.timers.tick(4_999);assert.deepEqual([quotes.read(context).quote,quotes.confirmable(context)],[expiring,true]);
 const before=renders;t.mock.timers.tick(1);
 assert.deepEqual([quotes.read(context).quote,quotes.read(context).error,renders,quotes.confirmable(context)],[undefined,'The fee and total have expired. Review again for current ones.',before+1,false]);
 quotes.load(context,async()=>({...expiring,meta:{expiresAt:1_000_010}}) as RouteQuote);await flush();quotes.clear();t.mock.timers.tick(10_000);assert.deepEqual(quotes.read(context),{});
 quotes.load(context,async()=>({...expiring,meta:{expiresAt:1_000_030}}) as RouteQuote);await flush();
 const plain=quoteOf('shielded');quotes.load(context,async()=>plain);await flush();t.mock.timers.tick(10_000);assert.equal(quotes.read(context).quote,plain);
});

test('late renewal success and failure leave a replacement action sheet untouched',async()=>{
 for(const failed of [false,true]){
  const states:any[]=[],sheet=pageSheet(s=>states.push(s)),release=deferred();
  const renewing=renewPageCoins(async started=>{started();await release.promise;if(failed)throw 'renew refused';return 'renewed';},sheet);
  assert.equal(states.at(-1).title,'Renewing your coins');assert.equal(states.at(-1).current,0);
  const replacement=sheet.begin('Shielding');replacement.update(s=>({...s,steps:['Prove','Done'],current:0}));
  release.resolve();if(failed)await assert.rejects(renewing,error=>error==='renew refused');else assert.equal(await renewing,'renewed');
  assert.equal(states.at(-1).title,'Shielding');assert.equal(states.at(-1).done,undefined);assert.equal(states.at(-1).error,undefined);
 }
});

test('renewal shows its own completed step or string error when it still owns the sheet',async()=>{
 const states:any[]=[],sheet=pageSheet(s=>states.push(s));
 assert.equal(await renewPageCoins(async()=>'tx',sheet),'tx');assert.equal(states.at(-1).done,true);assert.equal(states.at(-1).current,1);
 await assert.rejects(renewPageCoins(async()=>{throw 'renew refused';},sheet),error=>error==='renew refused');
 assert.equal(states.at(-1).error,'renew refused');assert.equal(states.at(-1).done,undefined);
});

test('an empty renewal shows no completed step',async()=>{
 const states:any[]=[],sheet=pageSheet(s=>states.push(s));
 assert.equal(await renewPageCoins(async()=>undefined,sheet),undefined);
 assert.ok(states.every(state=>!state?.done),'nothing settled, so the sheet cannot say Renewed');
});

test('a renewal that fails before it starts reads as failed unless its error is unknown by nature, and one that fails after it stays unknown',async()=>{
 const last=async(error:unknown,start:boolean)=>{
  const states:any[]=[],sheet=pageSheet(s=>states.push(s));
  await assert.rejects(renewPageCoins(async started=>{if(start)started();throw error;},sheet),thrown=>thrown===error);
  return states.at(-1);
 };
 const read=new FetchError('network unavailable',{url:'https://indexer.example/v1/indexer/vtxos',method:'GET'});
 assert.deepEqual([(await last(read,false)).unknown,(await last(read,false)).error],[false,page.errorText(read)]);
 assert.match(page.errorText(read),/could not be reached/,'the read keeps its own words');
 assert.equal((await last(new FetchError('network unavailable',{method:'POST'}),false)).unknown,true,'a write with no answer may have run');
 assert.equal((await last(new Error('settle refused'),true)).unknown,true);
});

const lightningFakes=()=>{
 const events:string[]=[];
 return {events,companion:{dispose:async()=>{events.push('companion');}},swaps:{[Symbol.asyncDispose]:async()=>{events.push('swaps');}},lnurl:{dispose:async()=>{events.push('lnurl');}}};
};
const reasons=(errors:unknown[])=>errors.map(error=>(error as Error).message);

test('a Lightning start pairing after the page closed disposes the companion nobody took',async()=>{
 const {events,companion,swaps,lnurl}=lightningFakes(),paired=deferred<typeof companion>(),errors:unknown[]=[];let starts=0,active=true;
 const start=startPageLightning({pairing:paired.promise,swaps:async()=>{starts++;return swaps;},lnurl:async()=>lnurl,signal:new AbortController().signal,active:()=>active,handOver:()=>{events.push('handOver');},report:error=>errors.push(error)});
 active=false;paired.resolve(companion);
 assert.equal(await start,undefined);assert.deepEqual(events,['companion']);assert.equal(starts,0);assert.deepEqual(errors,[]);
});

test('cancelling while pairing is pending disposes the companion when it arrives',async()=>{
 const {events,companion}=lightningFakes(),paired=deferred<typeof companion>(),controller=new AbortController();
 const start=startPageLightning({pairing:paired.promise,swaps:async()=>{throw new Error('swaps must not start');},lnurl:async()=>{throw new Error('address must not start');},signal:controller.signal,active:()=>true,handOver:()=>{},report:()=>{}});
 controller.abort();assert.equal(await start,undefined);assert.deepEqual(events,[]);
 paired.resolve(companion);await flush();assert.deepEqual(events,['companion']);
});

test('a Lightning start finishing after the page closed disposes everything it made, newest first, and reports nothing',async()=>{
 for(const [during,disposed] of [['swaps',['lnurl','swaps','companion']],['failing swaps',['lnurl','companion']],['address',['lnurl','swaps','companion']]] as const){
  const {events,companion,swaps,lnurl}=lightningFakes(),gate=deferred(),errors:unknown[]=[];let active=true,addresses=0;
  const start=startPageLightning({
   pairing:Promise.resolve(companion),
   swaps:async()=>{if(during!=='address')await gate.promise;if(during==='failing swaps')throw new Error('the journal was disposed');return swaps;},
   lnurl:async()=>{addresses++;if(during==='address')await gate.promise;return lnurl;},
   signal:new AbortController().signal,active:()=>active,handOver:()=>{events.push('handOver');},report:error=>errors.push(error),
  });
  await flush();active=false;gate.resolve();
  assert.equal(await start,undefined);assert.deepEqual(events,[...disposed]);
  assert.equal(addresses,1);assert.deepEqual(errors,[]);
 }
});

test('a Lightning start that fails while the page is open reports only the cause once and disposes what it made',async()=>{
 for(const [failing,cause] of [['swaps','swaps refused'],['lnurl','lnurl refused'],['pairing','pairing refused'],['pairing','']] as const){
  const {events,companion,swaps,lnurl}=lightningFakes(),errors:unknown[]=[],refused=new Error(cause);
  const start=startPageLightning({
   pairing:failing==='pairing'?Promise.reject<typeof companion>(refused):Promise.resolve(companion),
   swaps:failing==='swaps'?()=>Promise.reject<typeof swaps>(refused):async()=>swaps,
   lnurl:failing==='lnurl'?()=>Promise.reject<typeof lnurl>(refused):async()=>lnurl,
    signal:new AbortController().signal,active:()=>true,handOver:()=>{events.push('handOver');},report:error=>errors.push(error),
  });
  assert.equal(await start,undefined);
  assert.deepEqual(events,failing==='pairing'?[]:failing==='swaps'?['lnurl','companion']:['swaps','companion']);
  assert.deepEqual(reasons(errors),[cause||'The action failed.']);
 }
});

test('a Lightning start that lands hands the page its companion, swaps and address service',async()=>{
 const {events,companion,swaps,lnurl}=lightningFakes(),taken:unknown[]=[],errors:unknown[]=[];
 const start=startPageLightning({pairing:Promise.resolve(companion),swaps:async()=>swaps,lnurl:async()=>lnurl,signal:new AbortController().signal,active:()=>true,handOver:parts=>taken.push(parts),report:error=>errors.push(error)});
 const parts=await start;
 assert.equal(parts?.companion,companion);assert.equal(parts?.swaps,swaps);assert.equal(parts?.lnurl,lnurl);
 assert.equal(taken.length,1);assert.equal(taken[0],parts);assert.deepEqual(events,[]);assert.deepEqual(errors,[]);
});

test('a Lightning start exposes the address service before the swap service finishes initializing',async()=>{
 const {events,companion,swaps,lnurl}=lightningFakes(),gate=deferred(),exposed:unknown[]=[],taken:unknown[]=[];
 let pending:Promise<unknown>|undefined;
 const start=startPageLightning({
  pairing:Promise.resolve(companion),
  swaps:async()=>{await gate.promise;return swaps;},
  lnurl:async(_companion,pendingSwaps)=>{pending=pendingSwaps;return lnurl;},
  onLnurl:service=>exposed.push(service),
   signal:new AbortController().signal,active:()=>true,handOver:parts=>taken.push(parts),report:()=>{},
 });
 await flush();
 assert.equal(pending instanceof Promise,true);assert.deepEqual(exposed,[lnurl]);assert.deepEqual(taken,[]);assert.deepEqual(events,[]);
 gate.resolve();await start;
 assert.deepEqual(taken,[{companion,swaps,lnurl}]);
});

test('a later swap failure disposes the address service exposed early',async()=>{
 const {events,companion,lnurl}=lightningFakes(),gate=deferred(),exposed:unknown[]=[],errors:unknown[]=[];
 const start=startPageLightning({
  pairing:Promise.resolve(companion),
  swaps:async()=>{await gate.promise;throw new Error('swap startup failed');},
   lnurl:async()=>lnurl,onLnurl:service=>exposed.push(service),signal:new AbortController().signal,active:()=>true,handOver:()=>{},report:error=>errors.push(error),
 });
 await flush();assert.deepEqual(exposed,[lnurl]);gate.resolve();assert.equal(await start,undefined);
 assert.deepEqual(events,['lnurl','companion']);assert.deepEqual(reasons(errors),['swap startup failed']);
});

test('an address service created after the page closes is never exposed',async()=>{
 const {events,companion,swaps,lnurl}=lightningFakes(),gate=deferred(),exposed:unknown[]=[];let active=true;
 const start=startPageLightning({
  pairing:Promise.resolve(companion),swaps:async()=>swaps,
   lnurl:async()=>{await gate.promise;return lnurl;},onLnurl:service=>exposed.push(service),signal:new AbortController().signal,active:()=>active,handOver:()=>{},report:()=>{},
 });
 await flush();active=false;gate.resolve();assert.equal(await start,undefined);
 assert.deepEqual(exposed,[]);assert.deepEqual(events,['lnurl','swaps','companion']);
});

test('closing the page cancels waiting for a stalled swap start',async()=>{
 const {events,companion,swaps,lnurl}=lightningFakes(),gate=deferred(),controller=new AbortController();
 const start=startPageLightning({
  pairing:Promise.resolve(companion),swaps:async(_companion,signal)=>new Promise<typeof swaps>((resolve,reject)=>{
   signal.addEventListener('abort',()=>{gate.resolve();reject(new Error('swap start cancelled'));},{once:true});
   void gate.promise.then(()=>resolve(swaps));
  }),lnurl:async()=>lnurl,
  signal:controller.signal,active:()=>true,handOver:()=>{},report:()=>{},
 });
 await flush();controller.abort();assert.equal(await start,undefined);
 assert.deepEqual(events,['lnurl','companion']);
 gate.resolve();await flush();assert.deepEqual(events,['lnurl','companion']);
});

test('cancellation drains a swap resource that resolves after the abort before closing its companion',async()=>{
 const {events,companion,swaps,lnurl}=lightningFakes(),gate=deferred(),controller=new AbortController();
 const start=startPageLightning({
  pairing:Promise.resolve(companion),swaps:async(_companion,signal)=>{
   signal.addEventListener('abort',()=>gate.resolve(),{once:true});await gate.promise;return swaps;
  },lnurl:async()=>lnurl,signal:controller.signal,active:()=>true,handOver:()=>{},report:()=>{},
 });
 await flush();controller.abort();assert.equal(await start,undefined);
 assert.deepEqual(events,['lnurl','swaps','companion']);
});

test('a quote refused without a Lightning rail routes once more after the start settles',async()=>{
 const settled=deferred();let attempts=0;
 const quote=pageQuoteRoute(async()=>{if(++attempts===1)throw new Error('no rail for: lnbc1');return 'quoted';},()=>settled.promise);
 await flush();assert.equal(attempts,1);
 settled.resolve();assert.equal(await quote,'quoted');
 attempts=0;
 await assert.rejects(pageQuoteRoute(async()=>{attempts++;throw new Error('no rail for: lnbc1');},()=>undefined),/no rail for/);
 assert.equal(attempts,1);
 await assert.rejects(pageQuoteRoute(async()=>{attempts++;throw new Error('still no rail');},()=>Promise.resolve()),/still no rail/);
 assert.equal(attempts,3);
 attempts=0;
 assert.equal(await pageQuoteRoute(async()=>{if(++attempts===1)throw new Error('A private on-chain exit needs the recoverable companion wallet');return 'quoted';},()=>Promise.resolve()),'quoted');
 assert.equal(attempts,2);
 attempts=0;
 assert.equal(await pageQuoteRoute(async()=>{if(++attempts===1)throw new Error('no rail for: lnbc1');return 'quoted';},()=>Promise.reject(new Error('swap startup failed'))),'quoted');
 assert.equal(attempts,2);
});

test('a phrase restore removes the asset cache with the birth markers',async()=>{
 const storage=storageOf(),cache=pageCache(new InMemoryShieldedNoteRepository());
 storage.setItem(SECRET,'old');storage.setItem(BORN+':pool','10');
 storage.setItem('shielded-asset-metadata-v1:'+'ab'.repeat(34),'{}');storage.setItem('other','keep');
 await restorePageWallet('11'.repeat(32),{cache,storage,stop:async()=>{},reload:()=>{}});
 assert.equal(storage.getItem('shielded-asset-metadata-v1:'+'ab'.repeat(34)),null);assert.equal(storage.getItem('other'),'keep');
});

test('a quote cannot be confirmed in the first moment it is shown, so a double activation of Get quote does not send',async()=>{
 let clock=1_000,sends=0;const quotes=pageQuotes(()=>{},()=>clock),context={wallet:{},revision:1,key:'recipient:500'};
 const submit=()=>{const {quote}=quotes.read(context);if(quote&&quotes.confirmable(context))void quotes.send(context,quote);};
 assert.equal(quotes.confirmable(context),false,'nothing is shown');
 quotes.load(context,async()=>quoteOf('shielded',async()=>{sends++;}));await flush();
 clock+=page.QUOTE_SETTLE_MS-1;submit();await flush();assert.equal(sends,0);
 clock+=1;submit();await flush();assert.equal(sends,1);
});

test('an action the wallet announces while a user payment owns the sheet leaves that payment\'s progress and failure on it',()=>{
 const states:any[]=[],fake=()=>({subscribe:(cb:(s:{status:'pending'})=>void)=>{cb({status:'pending'});return()=>{};},settled:pending}) as never;
 const sheet=pageSheet(s=>states.push(s)),payment=fake();
 sheet.begin('Private payment');sheet.announce(payment,'Sending 500 sats',true);
 const owner=sheet.watch(payment,'Private payment');assert.equal(states.at(-1).title,'Sending 500 sats','the handle keeps its own title');
 sheet.announce(fake(),'Shielding 330 sats',true);
 owner.fail(new Error('Something changed after you reviewed this payment. Review it again.'));
 assert.equal(states.at(-1).title,'Sending 500 sats');assert.equal(states.at(-1).error,'Something changed after you reviewed this payment. Review it again.');
 sheet.announce(fake(),'Merging two notes',false);assert.equal(states.at(-1).title,'Merging two notes','with no user action running, a wallet action still shows');
});

const background=(title:string)=>{const gate=deferred<Error|undefined>();const handle=shieldedHandle({title,steps:['Prepare','Included'],railId:'shielded-deposit'},async()=>{const error=await gate.promise;if(error)throw error;return {};});return {handle,finish:(error?:Error)=>gate.resolve(error)};};
test('a handle that settles after the page stops being live still reports success once',async()=>{
 const states:any[]=[],sheet=pageSheet(s=>states.push(s)),payment=background('Payment');
 let live=true,settled=0;
 const paying=page.runPageAction(sheet,'Payment',async()=>payment.handle,{live:()=>live,settled:()=>{settled++;}});
 await flush();
 const before=states.at(-1);
 live=false;payment.finish();
 const result=await paying;
 assert.deepEqual([before?.title,before?.done],['Payment',undefined],'the handle was on the sheet and still settling when the page stopped');
 assert.deepEqual([result,settled],[true,1]);
});

test('a funded Bitcoin swap frees the page while the sheet follows it to its confirmation',async()=>{
 const states:any[]=[],sheet=pageSheet(s=>states.push(s)),gate=deferred(),calls:string[]=[],result={railId:'onchain-swap',swapId:'rfq:paid',txid:'aa'.repeat(32)};
 const handle=makeHandle('btc',async emit=>{emit({status:'sent',result});await gate.promise;emit({status:'settled',result});return result;});
 const call=(name:string)=>()=>{calls.push(name);};
 assert.equal(await page.runPageAction(sheet,'Bitcoin swap',async()=>handle,{settled:call('settled'),funded:call('funded'),finished:call('finished')}),false,'funded is not settled');
 assert.deepEqual([calls,!!states.at(-1).done],[['funded','finished'],false]);
 gate.resolve();await handle.settled();await flush();
 assert.equal(states.at(-1).done,true);
 // The page keeps the same handle after this returns, so the funded panel can still take how the swap ended.
 const {SwapPaymentFailedError}=await import('@arkade-os/swap'),stop=deferred();
 const ended=makeHandle('btc',async emit=>{emit({status:'sent',result});await stop.promise;throw new SwapPaymentFailedError('onchain-swap','refunded' as never,{id:'swap-1'} as never);});
 assert.equal(await page.runPageAction(sheet,'Bitcoin swap',async()=>ended,{funded:call('funded')}),false);
 stop.resolve();
 const REFUND='The payment did not happen. The sats came back. Activity shows when they are in your private balance.';
 assert.deepEqual(page.failedSend(await ended.settled().catch((error:unknown)=>error),true),{unknown:false,error:REFUND});
 await flush();
 const {soundbarItem}=await import('../app/src/wallet-soundbar.tsx');
 assert.deepEqual(soundbarItem({sheet:states.at(-1),recovering:false,inFlight:false,recoveryLine:''}),
  {title:'Bitcoin swap didn’t go through.',line:REFUND,state:'failed',steps:states.at(-1)},'the bar says what the panel says, with no run() left to word it');
});

test('an empty renewal keeps a running background action on the sheet through completion',async()=>{
 const states:any[]=[],sheet=pageSheet(s=>states.push(s)),bg=background('Shielding 330 sats');
 sheet.announce(bg.handle,'Shielding 330 sats',false);
 const before=states.at(-1),changesBefore=states.length;
 const txid=await renewPageCoins(async()=>undefined,sheet);
 const during=states.slice(changesBefore);
 bg.finish();await bg.handle.settled();await flush();
 assert.deepEqual([before?.title,before?.done,txid],['Shielding 330 sats',undefined,undefined]);
 assert.deepEqual(during,[],'the empty press leaves the background progress on screen');
 assert.deepEqual([states.at(-1)?.title,states.at(-1)?.done],['Shielding 330 sats',true]);
});

test('an empty press leaves a running background action showing its progress',async()=>{
 const states:any[]=[],sheet=pageSheet(s=>states.push(s)),bg=background('Shielding 330 sats');
 sheet.announce(bg.handle,'Shielding 330 sats',false);
 assert.equal(await page.runPageAction(sheet,'Merge',async()=>undefined),false);
 bg.finish();await bg.handle.settled();await flush();
 assert.equal(states.at(-1).title,'Shielding 330 sats');
 assert.equal(states.at(-1).done,true);
});

test('an empty press releases a wallet announcement in its finally',async()=>{
 const states:any[]=[],sheet=pageSheet(s=>states.push(s)),bg=background('Shielding 330 sats');
 let busy=true;
 assert.equal(await page.runPageAction(sheet,'Merge',async()=>{
  sheet.announce(bg.handle,'Shielding 330 sats',busy);
  assert.equal(states.length,0);
  return undefined;
 },{finished:()=>{busy=false;}}),false);
 assert.equal(busy,false);
 assert.equal(states.at(-1).title,'Shielding 330 sats');
 bg.finish();await bg.handle.settled();
});

for(const kind of ['handle','throw'] as const){
 test(`the user's ${kind} takes priority over an announcement during the press`,async()=>{
  const states:any[]=[],sheet=pageSheet(s=>states.push(s)),bg=background('Shielding 330 sats'),own=background('Merge');
  const pressing=page.runPageAction(sheet,'Merge',async()=>{
   sheet.announce(bg.handle,'Shielding 330 sats',true);
   if(kind==='throw')throw new Error('Merge failed');
   return own.handle;
  });
  own.finish();assert.equal(await pressing,kind==='handle');
  assert.equal(states.at(-1).title,'Merge');
  assert.equal(states.at(-1).error,kind==='throw'?'Merge failed':undefined);
  sheet.clear();assert.equal(states.at(-1).title,'Shielding 330 sats');
  bg.finish();await bg.handle.settled();
 });

 test(`a ${kind} from an old session leaves the replacement sheet alone`,async()=>{
  const states:any[]=[],sheet=pageSheet(s=>states.push(s)),old=background('Old merge'),replacement=background('New shielding'),start=deferred();
  let failures=0;
  const pressing=page.runPageAction(sheet,'Old merge',async()=>{
   await start.promise;
   if(kind==='throw')throw new Error('Old failure');
   return old.handle;
  },{failed:()=>{failures++;}});
  sheet.stop();sheet.announce(replacement.handle,'New shielding',false);
  start.resolve();old.finish();assert.equal(await pressing,false);
  assert.equal(failures,0);
  assert.ok(states.length>0&&states.every(state=>state.title==='New shielding'));
  replacement.finish();await replacement.handle.settled();
 });
}

const userPayment=async(sheet:ReturnType<typeof pageSheet>,outcome:'ok'|'fail')=>{
 const gate=deferred(),own=shieldedHandle({title:'Sending 500 sats',steps:['Prove','Sent'],railId:'shielded'},async()=>{await gate.promise;if(outcome==='fail')throw new Error('Something changed after you reviewed this payment. Review it again.');return {};});
 sheet.begin('Private payment');sheet.announce(own,'Sending 500 sats',true);const owner=sheet.watch(own,'Private payment');
 return {own,owner,end:async()=>{gate.resolve();await own.settled().catch(error=>owner.fail(error));await flush();}};
};
test('a background action deferred behind a user payment and still running takes the sheet once the payment\'s outcome is dismissed',async()=>{
 const states:any[]=[],sheet=pageSheet(s=>states.push(s)),pay=await userPayment(sheet,'ok'),bg=background('Shielding 330 sats');
 sheet.announce(bg.handle,'Shielding 330 sats',true);await pay.end();sheet.release();
 assert.equal(states.at(-1).title,'Sending 500 sats');assert.equal(states.at(-1).done,true,'the payment\'s own outcome shows first');
 sheet.clear();assert.equal(states.at(-1).title,'Shielding 330 sats');
 bg.finish(new Error('The pool dropped this spend.'));await bg.handle.settled().catch(()=>{});await flush();
 assert.equal(states.at(-1).error,'The pool dropped this spend.');
});
test('a background action that failed while deferred shows its failure after the payment\'s failure is dismissed',async()=>{
 const states:any[]=[],sheet=pageSheet(s=>states.push(s)),pay=await userPayment(sheet,'fail'),bg=background('Shielding 330 sats');
 sheet.announce(bg.handle,'Shielding 330 sats',true);bg.finish(new Error('The pool dropped this spend.'));await bg.handle.settled().catch(()=>{});
 await pay.end();sheet.release();assert.equal(states.at(-1).error,'Something changed after you reviewed this payment. Review it again.');
 sheet.clear();assert.equal(states.at(-1).title,'Shielding 330 sats');assert.equal(states.at(-1).error,'The pool dropped this spend.');
});
test('a background action that succeeded while deferred shows nothing more',async()=>{
 const states:any[]=[],sheet=pageSheet(s=>states.push(s)),pay=await userPayment(sheet,'ok'),bg=background('Shielding 330 sats');
 sheet.announce(bg.handle,'Shielding 330 sats',true);bg.finish();await bg.handle.settled();await pay.end();sheet.release();sheet.clear();await flush();
 assert.equal(states.at(-1),undefined);assert.ok(!states.some(s=>s?.title==='Shielding 330 sats'));
});
test('an action replayed while the wallet is still being created is watched as soon as ownership ends',async()=>{
 const states:any[]=[],sheet=pageSheet(s=>states.push(s)),bg=background('Merging two notes');
 sheet.announce(bg.handle,'Merging two notes',true);assert.equal(states.length,0);
 sheet.release();assert.equal(states.at(-1).title,'Merging two notes');
 bg.finish(new Error('merge refused'));await bg.handle.settled().catch(()=>{});await flush();assert.equal(states.at(-1).error,'merge refused');
});

test('the confirm guard runs on a monotonic clock, so a wall clock stepped backwards does not hold it shut',async t=>{
 const wall=Date.now(),clock=t.mock.method(Date,'now',()=>wall);
 const quotes=pageQuotes(()=>{}),context={wallet:{},revision:1,key:'recipient:500'};
 quotes.load(context,async()=>quoteOf('shielded'));await flush();
 clock.mock.mockImplementation(()=>wall-3_600_000);
 await new Promise(resolve=>setTimeout(resolve,page.QUOTE_SETTLE_MS+20));
 assert.equal(quotes.confirmable(context),true);
});
test('the newest deferred handle that has not succeeded is shown, even when a newer one succeeded',async()=>{
 const states:any[]=[],sheet=pageSheet(s=>states.push(s)),a=background('Shielding A'),b=background('Shielding B'),c=background('Shielding C');
 for(const {handle} of [a,b,c])sheet.announce(handle,handle.title,true);
 a.finish(new Error('A refused'));b.finish(new Error('B refused'));c.finish();
 for(const {handle} of [a,b,c])await handle.settled().catch(()=>{});await flush();
 sheet.release();assert.equal(states.at(-1)?.title,'Shielding B');assert.equal(states.at(-1).error,'B refused');
 sheet.clear();assert.equal(states.at(-1),undefined,'the list was cleared, so A does not follow');
});
