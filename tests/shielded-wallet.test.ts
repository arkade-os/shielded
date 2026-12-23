import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test,type TestContext} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {ArkAddress,InMemoryContractRepository,InMemoryWalletRepository,Ramps,SingleKey,Transaction,Wallet,makeHandle,type SendParams} from '@arkade-os/sdk';
import {base64,bech32,hex} from '@scure/base';
import {buildPoseidon} from 'circomlibjs';
import info from './fixtures/ark-info.json' with {type:'json'};
import {EpochAccount} from '../packages/protocol/src/rollup/epoch-account.ts';
import type {EpochBuiltSpend} from '../packages/protocol/src/rollup/epoch-circuit.ts';
import {BATCH_SLOTS,BTC_ASSET,ROLLUP_DOMAIN} from '../packages/protocol/src/rollup/constants.ts';
import type {DepositFee,DepositFeeSchedule} from '../packages/protocol/src/rollup/deposit-fee.ts';
import type {RollupEpochRecord} from '../packages/protocol/src/rollup/epoch-record.ts';
import {assetFieldOfId,destinationFieldOf,noteOf} from '../packages/protocol/src/rollup/notes.ts';
import {openRollupNotes,parseRollupAddress} from '../packages/protocol/src/rollup/wallet.ts';
import {shieldedHandle,type ShieldedPaymentHandle} from '../src/shielded/handle.ts';
import {InMemoryShieldedNoteRepository,type SentRecord} from '../src/shielded/repository.ts';
import {PAYOUT_FLOOR_MS,ShieldedWallet,programOf,shieldedKeysOf,shieldedSteps,type ShieldedProver} from '../src/shielded/wallet.ts';
import {WATCHDOG_MS,epochCatchUp} from '../src/shielded/epoch-sync.ts';
import {epochFreshAccount,epochMatchesPool} from '../src/shielded/epoch-checkpoint.ts';
import {epochTransferBody,type EpochSpendBody} from '../src/shielded/epoch-pool.ts';
import type {SubmitMember} from '../src/shielded/submit.ts';
import {HELD_NOTES,UNCHECKED_NOTES,poolApiOf,rejected,type ArkCoin,type PoolApi,type RollupPoolStatus} from '../src/shielded/pool.ts';
import {POOL_FLOOR_LINE} from '../src/shielded/rails.ts';
import {recentPoolStatus} from '../src/shielded/pool.ts';
import {epochLeafPool,epochPool,fromBody,posted,type PoolSpend} from './fixtures/epoch-pool.ts';
import {errorText,failedSend,historyDirection,openPageWallet,outcomeUnknown,pageActivityHistory,pageActivityNotice,pageQuotes,pageSheet} from '../app/src/shielded-page.ts';
import {createLnurlClient} from '@arkade-os/lnurl-client';
import {lightningRails,lnurlShieldedRail} from '../src/shielded/lightning.ts';
import {contactNameOf,contactNames} from '../app/src/wallet-contacts.ts';
import {PAUSED_ERROR,payTarget} from '../app/src/rollup-client.ts';
import {sendTarget} from '../app/src/wallet-assets.ts';
import type {SyncProgressObserver} from '../src/shielded/sync-progress.ts';
import {NATIVE_GRACE_MS,REFUSED_CODES,TRACKED_MS} from '../src/native/mutations.ts';
import {markPrivateFetch,markPrivatePoolApi,markPrivatePoolPage,markSealedFetch} from '../src/shielded/network-privacy.ts';
import {batchWitnessOutput} from './fixtures/batch-witness.ts';

const poseidon=await buildPoseidon(),hash=(v:bigint[])=>BigInt(poseidon.F.toObject(poseidon(v)));
const TOKEN='2df7aa3628161299e03ef35e71916d68952490aa7b37423e358ab32bbe26a7de0000';
const POOL_SCRIPT='5120e2d99617ad6f0911ce658123284c11e2dbf2ed7eaa3b7b5eb9804173c674016e';
const POOL_ADDRESS='tark1qqcpq7yq3e8hhsx6ml3fud93m7827qggaurtzu3zwsr4a0qs0gf84ckejct66mcfz88xtqfr9pxprckm7tkha23m0d0tnqzpw0r8gqtwfz8ete';
const EPOCH_LEN=128,{pool:genesis}=await epochPool(hash,EPOCH_LEN).api<RollupPoolStatus>('/status');
const status=(batches:number,root=genesis!.root,depositFee?:DepositFee):RollupPoolStatus=>({phase:'ready',message:'',proving:{spend:{wasm:'a',zkey:'b'},join:{wasm:'c',zkey:'d'},batch:{wasm:'e',zkey:'f'},batchJoin:{wasm:'g',zkey:'h'}},
 pool:{token:TOKEN,address:POOL_ADDRESS,script:POOL_SCRIPT,batches,root,head:{txid:'ab'.repeat(32),vout:0,value:1000},pending:0,padding:0,reserves:{},epoch:0,epochLen:EPOCH_LEN,prevNoteRoot:genesis!.prevNoteRoot,...(depositFee?{depositFee}:{})}});
const chainOnlyRecord=(txid:string):RollupEpochRecord=>({kind:'spend',noteBlockRoot:'0',txid,slots:Array.from({length:BATCH_SLOTS},(_,s)=>({anchor:'0',nullifiers:[String(s+1)],commitments:['0','0'] as [string,string],ctDigest:'0',groupId:'0',groupSize:0,publics:[]}))});

const prover:ShieldedProver={prove:async()=>({pi_a:[],pi_b:[],pi_c:[]})};
const ark={serverUrl:'https://mutinynet.arkade.sh',getInfo:async()=>info} as never;
const indexer={getVtxos:async()=>({vtxos:[],page:undefined}),getVirtualTxs:async()=>({txs:[]}),
 subscribeForScripts:async()=>'sub',getSubscription:async function*(){},unsubscribeForScripts:async()=>{}} as never;
const onchain={getCoins:async()=>[],getTransactions:async()=>[],getFeeRate:async()=>1,broadcastTransaction:async()=>'x',getChainTip:async()=>({height:1,time:1}),watchAddresses:async()=>()=>{}} as never;

/** Counts what the pool was asked for, so a resumed wallet can be shown not to re-read the published batches. */
function poolFetcher(batches:number,root?:string,depositFee?:DepositFee){
 const paths:string[]=[];let empty=0;
 const fetcher=(async(url:string)=>{
  const path=String(url).replace('/api/rollup','');
  paths.push(path);
  empty=path.startsWith('/batches')&&Number(/from=(\d+)/.exec(path)?.[1])<batches?empty+1:0;
  if(empty>3)throw new Error('the wallet kept asking for pages after an empty one');
  const body=path==='/status'?status(batches,root,depositFee):path.startsWith('/batches')?{total:batches,batches:[]}:{};
  return new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}});
 }) as unknown as typeof fetch;
 return {fetcher,paths};
}
const fetcherOf=(api:PoolApi)=>(async(url:string)=>{
 try{return new Response(JSON.stringify(await api(String(url).replace('/api/rollup',''))),{status:200});}
 catch(error){return new Response(JSON.stringify({error:(error as Error).message}),{status:(error as {status?:number}).status??404});}
}) as unknown as typeof fetch;
const opening=(o:{batches?:number;status?:RollupPoolStatus;repository?:InMemoryShieldedNoteRepository;fetcher?:typeof fetch;secret?:string;bornAt?:number;onArkAddress?:(address:string)=>void;depositFee?:DepositFee;maxDepositFee?:DepositFeeSchedule;indexer?:object;networkPrivacy?:boolean;onSyncProgress?:SyncProgressObserver;origin?:string;signal?:AbortSignal}={})=>
 ShieldedWallet.create({identity:SingleKey.fromHex(o.secret??'11'.repeat(32)),arkProvider:ark,indexerProvider:(o.indexer??indexer) as never,onchainProvider:onchain,
  storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository()},settlementConfig:false,walletMode:'static',
  pool:{origin:o.origin??'',status:o.status??status(o.batches??0,undefined,o.depositFee)},secret:o.secret??'11'.repeat(32),hash,prover,signal:o.signal,
  fetcher:o.fetcher??poolFetcher(o.batches??0,undefined,o.depositFee).fetcher,networkPrivacy:o.networkPrivacy,onSyncProgress:o.onSyncProgress,...(o.repository?{shieldedRepository:o.repository}:{}),...(o.bornAt?{bornAt:o.bornAt}:{}),...(o.onArkAddress?{onArkAddress:o.onArkAddress}:{}),...(o.maxDepositFee?{maxDepositFee:o.maxDepositFee}:{})});
/** Start-up finished, which is what most tests assume; `opening` is for the few that watch it run. */
const open=async(o:Parameters<typeof opening>[0]={})=>{const wallet=await opening(o);await wallet.started;return wallet;};

// The spec's written-first test: the inherited factory must produce the subclass against the patched SDK.
test('ShieldedWallet.create returns a ShieldedWallet, which is also a Wallet',async()=>{
 const wallet=await open();
 try{
  assert.ok(wallet instanceof ShieldedWallet,'the patched `new this(` must construct the subclass');
  assert.ok(wallet instanceof Wallet,'and it is still a real SDK wallet');
  assert.ok(wallet.account instanceof EpochAccount);
  assert.match(wallet.shieldedAddress(),/^shrol21/);
  assert.match(wallet.viewKey(),/^shview2/);
  assert.match(wallet.fullViewingKey(),/^shfvk2/);
  assert.equal(wallet.shieldedBalance(),0n);
  assert.equal(wallet.batchCount(),0);
  assert.equal(wallet.resumed,false);
  assert.equal(wallet.repositoryError,undefined);
  assert.ok((await wallet.getAddress()).startsWith('tark1'));
 }finally{await wallet.dispose();}
});

test('ShieldedWallet.create announces its Arkade address once, before it reads the pool',async()=>{
 const {fetcher,paths}=poolFetcher(0),announced:{address:string;reads:number}[]=[];
 const wallet=await open({fetcher,onArkAddress:address=>announced.push({address,reads:paths.length})});
 try{assert.deepEqual(announced,[{address:await wallet.getAddress(),reads:0}]);}
 finally{await wallet.dispose();}
});

test('private startup reuses its supplied status once, but later account reloads read fresh status',async()=>{
 const {fetcher,paths}=poolFetcher(0),progress:Parameters<SyncProgressObserver>[0][]=[];
 const wallet=await open({fetcher,networkPrivacy:true,onSyncProgress:p=>{progress.push(p);}});
 try{
  assert.ok(paths[0]?.startsWith('/batches?from=0&'),'the supplied status served the account load');
  assert.equal(paths.filter(path=>path==='/status').length,1,'the first auto-shield reads one, to see whether the pool moved');
  assert.ok(progress.some(p=>p.stage==='verified'));
  paths.length=0;
  await (wallet as unknown as {load():Promise<void>}).load();
  assert.equal(paths.filter(path=>path==='/status').length,1);
 }finally{await wallet.dispose();}
});

test('private startup resumes a compatible saved snapshot, and only its first auto-shield reads a status',async()=>{
 const repository=new InMemoryShieldedNoteRepository(),first=await open({repository,networkPrivacy:true});
 try{await first.save();}finally{await first.dispose();}
 const {fetcher,paths}=poolFetcher(0),second=await open({repository,networkPrivacy:true,fetcher});
 try{assert.equal(second.resumed,true);assert.deepEqual(paths,['/batches?from=0&limit=50','/status'],'the resume itself reads no status');}
 finally{await second.dispose();}
});

for(const mode of ['browser','native','sealed'])test(`a fresh ${mode} pool status opens an unchanged wallet before the background read`,async t=>{
 const repository=new InMemoryShieldedNoteRepository(),first=await open({repository});
 try{await first.save();}finally{await first.dispose();}
 const served=poolFetcher(0),gate=deferred<void>();
 t.mock.method(Wallet.prototype,'notifyIncomingFunds',async()=>{await gate.promise;return ()=>{};});
 const fetcher=mode==='browser'?served.fetcher:mode==='native'?markPrivateFetch(served.fetcher):markSealedFetch(markPrivateFetch(served.fetcher));
 const status=await poolApiOf('',fetcher)<RollupPoolStatus>('/status');
 const second=await opening({repository,fetcher,status});
 try{
  assert.equal(second.resumed,true);
  assert.deepEqual(served.paths,['/status']);
  gate.resolve();await second.started;
  // A private wallet's first auto-shield asks whether the pool moved; unchanged, it reads no page at all.
  assert.deepEqual(served.paths,mode==='browser'?['/status','/batches?from=0&limit=50']:['/status','/status']);
 }finally{gate.resolve();await second.dispose();}
});

test('a pool status counts its minute from the answer, not from the request',async t=>{
 let clock=1_000_000;t.mock.method(Date,'now',()=>clock);
 const fetcher=(async()=>{clock+=20_000;return new Response(JSON.stringify(status(0)),{status:200,headers:{'content-type':'application/json'}});}) as unknown as typeof fetch;
 const answered=await poolApiOf('',fetcher)<RollupPoolStatus>('/status');
 clock+=50_000;
 assert.equal(recentPoolStatus(answered,'',false),true,'a status 20 s on the wire is still recent 50 s after it arrived');
 clock+=11_000;
 assert.equal(recentPoolStatus(answered,'',false),false,'and is old a minute after that answer');
});

test('a status answered 50 s ago still opens a saved wallet without a page, and its first auto-shield applies the batch the pool has added since',async t=>{
 const fake=epochPool(hash,4),{keys,self}=shieldedKeysOf(hash,'11'.repeat(32)),repository=new InMemoryShieldedNoteRepository();
 const saved=EpochAccount.owning(hash,keys,{epochLen:4});
 fake.land('spend',[await fake.deposit(self,500n)]);
 await epochCatchUp(saved,fake.api);
 await repository.saveAccount(TOKEN,{v:2,token:TOKEN,account:saved.snapshot(),sent:{},listings:[],links:[]});
 const asked:string[]=[],api=(async(path:string)=>{asked.push(path);const result=await fake.api<RollupPoolStatus>(path);return path==='/status'?{...result,pool:{...result.pool,token:TOKEN,script:POOL_SCRIPT,address:POOL_ADDRESS}}:result;}) as PoolApi;
 const fetcher=markPrivateFetch(fetcherOf(api));
 const status=await poolApiOf('',fetcher)<RollupPoolStatus>('/status');
 const gate=deferred<void>();
 t.mock.method(Wallet.prototype,'notifyIncomingFunds',async()=>{await gate.promise;return ()=>{};});
 const real=Date.now();t.mock.method(Date,'now',()=>real+50_000);
 fake.land();asked.length=0;
 const wallet=await opening({repository,fetcher,status,networkPrivacy:true});
 try{
  assert.deepEqual([wallet.resumed,asked],[true,[]],'the 50 s old status resumed the saved account with no read of its own');
  gate.resolve();await wallet.started;
  assert.equal(wallet.batchCount(),fake.state.batchCount,'and the first auto-shield applied the batch the pool added in those 50 s');
 }finally{gate.resolve();await wallet.dispose();}
});

for(const mode of ['native','sealed','browser'] as const)test(`a resumed ${mode} wallet asks whether the pool moved before it chooses a note`,async t=>{
 const fake=epochPool(hash,4),{keys,self}=shieldedKeysOf(hash,'11'.repeat(32)),repository=new InMemoryShieldedNoteRepository();
 const saved=EpochAccount.owning(hash,keys,{epochLen:4});
 fake.land('spend',[await fake.deposit(self,500n)]);
 await epochCatchUp(saved,fake.api);
 await repository.saveAccount(TOKEN,{v:2,token:TOKEN,account:saved.snapshot(),sent:{},listings:[],links:[]});
 const asked:string[]=[],api=(async(path:string)=>{asked.push(path);const result=await fake.api<RollupPoolStatus>(path);return path==='/status'?{...result,pool:{...result.pool,token:TOKEN,script:POOL_SCRIPT,address:POOL_ADDRESS}}:result;}) as PoolApi;
 const plain=fetcherOf(api),fetcher=mode==='browser'?plain:mode==='native'?markPrivateFetch(plain):markSealedFetch(markPrivateFetch(plain));
 const status=await poolApiOf('',fetcher)<RollupPoolStatus>('/status');
 const gate=deferred<void>();
 t.mock.method(Wallet.prototype,'notifyIncomingFunds',async()=>{await gate.promise;return ()=>{};});
 const real=Date.now();t.mock.method(Date,'now',()=>real+50_000);
 // An earlier session's spend lands in this batch: the saved snapshot is a note behind whatever the pool has recorded since.
 fake.land();asked.length=0;
 const wallet=await opening({repository,fetcher,status,networkPrivacy:mode!=='browser'});
 try{
  assert.deepEqual([wallet.resumed,asked],[true,[]],'the open itself still reads nothing');
  const handle=await wallet.pay(wallet.shieldedAddress(),200n);
  await handle.settled().catch(()=>{});
  assert.equal(asked[0],mode==='browser'?'/batches?from=1&limit=50':'/status','the payment read the pool before it chose a note');
  assert.equal(wallet.batchCount(),fake.state.batchCount,'and chose against what the pool had recorded');
 }finally{gate.resolve();await wallet.dispose();}
});

test('a native wallet closes at once while the pool holds its read, and asks nothing after the late answer',async()=>{
 const fake=epochPool(hash,4),{keys,self}=shieldedKeysOf(hash,'11'.repeat(32)),repository=new InMemoryShieldedNoteRepository(),saved=EpochAccount.owning(hash,keys,{epochLen:4});
 fake.land('spend',[await fake.deposit(self,500n)]);await epochCatchUp(saved,fake.api);
 await repository.saveAccount(TOKEN,{v:2,token:TOKEN,account:saved.snapshot(),sent:{},listings:[],links:[]});
 const reading=deferred<void>(),held=deferred<void>(),asked:string[]=[];
 const up=fetcherOf((async(path:string)=>{const result=await fake.api<RollupPoolStatus>(path);return path==='/status'?{...result,pool:{...result.pool,token:TOKEN,script:POOL_SCRIPT,address:POOL_ADDRESS}}:result;}) as PoolApi);
 const fetcher=markPrivateFetch((async(url:string,init?:RequestInit)=>{
  const path=new URL(url,'https://pool.test').pathname.replace('/api/rollup','');asked.push(path);
  if(!path.startsWith('/spends'))return up(url,init);
  if(path==='/spends')return Response.json({status:'pending'},{status:202});
  reading.resolve();await held.promise;return Response.json({status:'pending'});
 }) as typeof fetch);
 const wallet=await opening({repository,fetcher,status:await poolApiOf('',fetcher)<RollupPoolStatus>('/status'),networkPrivacy:true});
 const paid=settledOf(await wallet.pay(wallet.shieldedAddress(),200n));await reading.promise;
 assert.equal(await Promise.race([wallet.dispose().then(()=>'closed'),new Promise(resolve=>setTimeout(()=>resolve('waits'),2_000))]),'closed');
 asked.length=0;held.resolve();
 assert.equal((await paid)?.message,'The wallet was closed.');assert.deepEqual([asked,wallet.inFlight.size],[[],1],'its note stays reserved for the next session to settle');
});

test('a disposed wallet does not publish delayed sync progress',async()=>{
 const served=poolFetcher(0),entered=deferred<void>(),release=deferred<void>(),progress:Parameters<SyncProgressObserver>[0][]=[];let hold=false;
 const fetcher=(async(url:string)=>{if(hold&&String(url).includes('/batches?')){entered.resolve();await release.promise;}return served.fetcher(url);}) as typeof fetch;
 const wallet=await open({fetcher,onSyncProgress:p=>{progress.push(p);}});
 hold=true;const pending=wallet.sync();
 try{
  await entered.promise;await wallet.dispose();const before=progress.length;
  release.resolve();await pending;
  assert.equal(progress.length,before);
 }finally{release.resolve();await pending;await wallet.dispose();}
});

test('ShieldedWallet.create starts its contract manager while it reads the pool',async()=>{
 let subscribed=()=>{},first=true,waited=false;const started=new Promise<void>(resolve=>{subscribed=resolve;});
 const {fetcher:pool}=poolFetcher(0),fetcher=(async(url:string)=>{if(first){first=false;waited=await Promise.race([started.then(()=>false),new Promise<boolean>(r=>setTimeout(()=>r(true),2000))]);}return pool(url);}) as unknown as typeof fetch;
 const wallet=await open({fetcher,indexer:{...indexer as object,subscribeForScripts:async()=>{subscribed();return 'sub';}}});
 try{assert.equal(waited,false,'the first pool read found the manager already subscribing');}
 finally{await wallet.dispose();}
});

test('ShieldedWallet.create resolves before a stalled watch setup finishes',async()=>{
 const gate=deferred<void>();let done=false;
 const wallet=await opening({indexer:{...indexer as object,subscribeForScripts:async()=>{await gate.promise;return 'sub';}}});
 const settled=wallet.started.then(()=>{done=true;});
 try{
  assert.deepEqual([wallet.batchCount(),wallet.shieldedBalance(),wallet.resumed],[0,0n,false],'the account is loaded and usable');
  await flush();assert.equal(done,false,'the watch setup is still waiting on the indexer');
  gate.resolve();await settled;assert.equal(done,true,'and `started` resolves once it is through');
 }finally{gate.resolve();await wallet.dispose();}
});

test('a watch setup that fails rejects started, not create, and leaves the watchdog armed',async t=>{
 const unhandled:unknown[]=[],note=(error:unknown)=>{unhandled.push(error);};process.on('unhandledRejection',note);
 t.mock.method(Wallet.prototype,'notifyIncomingFunds',async()=>{throw new Error('the indexer refused the funds watch');});
 const wallet=await opening();
 try{
  assert.ok((wallet as any).timer,'armed before the watch setup, so a failed setup still leaves a tick to retry');
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.deepEqual(unhandled,[],'a caller that never reads `started` must not raise an unhandled rejection');
  await assert.rejects(wallet.started,/refused the funds watch/);
 }finally{process.off('unhandledRejection',note);await wallet.dispose();}
});

test('a wallet closed while its watch setup waits registers nothing once that setup resumes',async t=>{
 const entered=deferred<void>(),gate=deferred<void>();let off=0;
 t.mock.method(Wallet.prototype,'notifyIncomingFunds',async()=>{entered.resolve();await gate.promise;return ()=>{off++;};});
 const wallet=await opening();
 await entered.promise;await wallet.dispose();
 gate.resolve();await wallet.started;await flush();
 assert.deepEqual([off,(wallet as any).unwatch.length],[1,0],'the late incoming-funds watch was stopped, never kept');
});

test('self-native withdrawal keeps its SDK receipt while external withdrawals in the same batch remain visible',async t=>{
 const wallet=await open(),txid='cd'.repeat(32),assetId='ee'.repeat(34),field=assetFieldOfId(assetId);
 try{
  const address=await wallet.getAddress(),script=hex.encode(ArkAddress.decode(address).pkScript),nativeDestination=destinationFieldOf(programOf(address)),externalDestination=destinationFieldOf(new Uint8Array(32).fill(7)),manager=await wallet.getContractManager(),[contract]=await manager.getContracts({script});assert.ok(contract);
  t.mock.method(manager,'getContractsWithVtxos',async()=>[{contract,vtxos:[{txid,vout:0,value:1000,script,createdAt:new Date(2000),status:{isLeaf:false},isPreconfirmed:true,isSpent:false,isUnrolled:false,commitmentTxIds:[]}]}] as never);
  wallet.pool.status.pool!.reserves={[assetId]:'reserve'};wallet.account.txids.add(txid);
  const base={kind:'withdraw' as const,batch:3,epoch:0,txid,at:1000,spent:[7n],created:[]};
  wallet.account.history.push({...base,destination:nativeDestination,amounts:[{asset:0n,amount:1000n}],slots:[0]},
   {...base,destination:externalDestination,amounts:[{asset:0n,amount:2113n}],slots:[1]},
   {...base,destination:externalDestination,amounts:[{asset:field,amount:9n},{asset:0n,amount:330n}],slots:[2,3]});
  const items=await wallet.getActivityHistory();assert.equal(items.length,3);assert.deepEqual(items.map(item=>item.amount),[1000,-2113,-330]);assert.ok(items.every(item=>item.intent?.kind==='unshield'));
  assert.deepEqual(items[2]!.txs[0]!.assets,[{assetId,amount:9n}]);assert.deepEqual((await wallet.getActivityHistory()).map(item=>item.id),items.map(item=>item.id));
 }finally{await wallet.dispose();}
});

/** Stands in for the companion's fresh-key payouts: a new address per exit, and the coin only once the pool has paid. */
function exitPayouts(hrp='tark',serverPubKey=ArkAddress.decode(POOL_ADDRESS).serverPubKey){
 const log:string[]=[],views:unknown[]=[];let next=0,paid=false;
 const address=(n:number)=>new ArkAddress(serverPubKey,new Uint8Array(32).fill(n+1),hrp).encode();
 const exitPayout=async()=>{
  const n=next++,view={view:n};views.push(view);log.push(`reserve ${n}`);
  return {address:address(n),wallet:view as never,
   coin:async(value:number)=>paid?{...coin('cd'.repeat(32),value),vout:1} as never:undefined,
   release:async({spent}:{spent:boolean})=>{log.push(`release ${n} ${spent}`);}};
 };
 const swaps={exitPayout,markets:async()=>[],resolve:async()=>({eligible:1}),accept:async()=>{throw new Error('not accepted here');},onUpdate:()=>()=>{},[Symbol.asyncDispose]:async()=>{}};
 return {swaps:swaps as unknown as ShieldedWallet['swaps'],log,views,address,pay(){paid=true;}};
}
const exitHandle=()=>makeHandle('onchain',async emit=>{const result={railId:'onchain',txid:'ef'.repeat(32)};emit({status:'settled',result});return result;});
const DEST={to:'tb1qvfnn7k2a4xnr2vnjeadnknmjmvkppk3qp2rnkt',sats:1000};

test('an exit from the pool pays a fresh single-use key, holds auto-shield off, then exits that payout alone',async()=>{
 const wallet=await open(),withdrawn:[string,bigint][]=[],records:unknown[]=[],exited:unknown[][]=[],p=exitPayouts();
 let during=-1;
 wallet.swaps=p.swaps;
 (wallet as any).withdrawal=(to:string,amount:bigint,opts?:{record?:unknown})=>{withdrawn.push([to,amount]);records.push(opts?.record);p.log.push('withdraw');p.pay();return {settled:async()=>({railId:'shielded-withdraw',txid:'cd'.repeat(32)})};};
 const exit=async(c:unknown,view:unknown)=>{exited.push([c,view]);during=(wallet as any).nativeOperations;return exitHandle();};
 try{
  const result=await wallet.exitFromPool(1002,'Sending 1,000 sats on-chain',exit,DEST).settled();
  assert.deepEqual(records,[{to:DEST.to,onchainSats:1000,onchainTxid:'ef'.repeat(32)}],'the withdrawal records where the exit went, what arrived and its on-chain transaction');
  assert.deepEqual(withdrawn,[[p.address(0),1002n]],'the whole amount, to the fresh key and not to the funding address');
  assert.notEqual(p.address(0),await wallet.getAddress(),'the address deposits arrive at is never the payout');
  assert.deepEqual(p.log,['reserve 0','withdraw','release 0 true'],'the key is reserved before the withdrawal is submitted');
  assert.deepEqual([exited[0]![0],result.txid,during,(wallet as any).nativeOperations],[{...coin('cd'.repeat(32),1002),vout:1},'ef'.repeat(32),1,0]);
  assert.equal(exited[0]![1],p.views[0],'the payout signs with its own descriptor wallet, not the funding identity');
 }finally{await wallet.dispose();}
});

test('a second exit takes another fresh key, so no two exits share a payout address',async()=>{
 const wallet=await open(),withdrawn:string[]=[],p=exitPayouts();
 wallet.swaps=p.swaps;
 (wallet as any).withdrawal=(to:string)=>{withdrawn.push(to);p.pay();return {settled:async()=>({railId:'shielded-withdraw'})};};
 try{
  for(const i of [0,1])assert.equal((await wallet.exitFromPool(1002,`Exit ${i}`,async()=>exitHandle(),DEST).settled()).txid,'ef'.repeat(32));
  assert.deepEqual(withdrawn,[p.address(0),p.address(1)]);
  assert.equal(new Set([...withdrawn,await wallet.getAddress()]).size,3,'both payouts and the funding address are distinct');
 }finally{await wallet.dispose();}
});

test('an exit that fails after the payout keeps it registered for recovery and says so',async()=>{
 const wallet=await open(),records:unknown[]=[],p=exitPayouts();
 wallet.swaps=p.swaps;
 (wallet as any).withdrawal=(_to:string,_amount:bigint,opts?:{record?:unknown})=>{records.push(opts?.record);p.pay();return {settled:async()=>({railId:'shielded-withdraw'})};};
 try{
  await assert.rejects(wallet.exitFromPool(1002,'Again',async()=>{throw new Error('batch swap failed');},DEST).settled(),
   /after the pool paid 1,002 sats to a fresh single-use key: batch swap failed[\s\S]*shield back into the pool/);
  assert.deepEqual(p.log,['reserve 0','release 0 false'],'the unspent payout is handed back for auto-shielding');
  assert.deepEqual(records,[{to:DEST.to,onchainSats:1000}],'a failed exit records no on-chain transaction');
  assert.equal((wallet as any).nativeOperations,0);
 }finally{await wallet.dispose();}
});

test('a settled exit resolves and cleans up even when saving its transaction hangs',async()=>{
 const wallet=await open(),p=exitPayouts();
 wallet.swaps=p.swaps;
 (wallet as any).withdrawal=()=>{p.pay();return {settled:async()=>({railId:'shielded-withdraw'})};};
 (wallet as any).persist=()=>new Promise(()=>{});
 try{
  const outcome=await Promise.race([wallet.exitFromPool(1002,'Sending',async()=>exitHandle(),DEST).settled(),new Promise(r=>setTimeout(()=>r('hung'),2000))]);
  assert.deepEqual(outcome,{railId:'shielded-exit',txid:'ef'.repeat(32)});
  assert.deepEqual([p.log,(wallet as any).nativeOperations],[['reserve 0','release 0 true'],0]);
 }finally{await wallet.dispose();}
});

test('a tab that saved before an exit settled keeps the settled transaction when it saves again',async()=>{
 const repository=new InMemoryShieldedNoteRepository(),a=await open({repository}),b=await open({repository});
 try{
  a.recordSent([[7n,{to:DEST.to,onchainSats:1000}]]);await a.save();await b.save();
  a.sentOf(7n)!.onchainTxid='ef'.repeat(32);await a.save();await b.save();
  const c=await open({repository});
  try{assert.deepEqual([b.sentOf(7n),c.sentOf(7n)].map(r=>r?.onchainTxid),['ef'.repeat(32),'ef'.repeat(32)]);}
  finally{await c.dispose();}
 }finally{await a.dispose();await b.dispose();}
});

test('a tab whose spend of the same note lost takes the settled exit whole, destination included',async()=>{
 const repository=new InMemoryShieldedNoteRepository(),a=await open({repository}),b=await open({repository});
 const settled={to:DEST.to,onchainSats:1000,onchainTxid:'ef'.repeat(32)};
 try{
  a.recordSent([[7n,{to:DEST.to,onchainSats:1000}]]);await a.save();
  b.recordSent([[7n,{to:'tb1qq0ser',onchainSats:500}]]);await b.save();
  a.sentOf(7n)!.onchainTxid=settled.onchainTxid;await a.save();await b.save();
  const c=await open({repository});
  try{assert.deepEqual([b.sentOf(7n),c.sentOf(7n)],[settled,settled]);}
  finally{await c.dispose();}
 }finally{await a.dispose();await b.dispose();}
});

test('an exit refuses rather than fall back to the funding address when no fresh key is available',async()=>{
 const wallet=await open(),withdrawn:string[]=[];
 (wallet as any).withdrawal=(to:string)=>{withdrawn.push(to);return {settled:async()=>({railId:'shielded-withdraw'})};};
 try{
  assert.equal(wallet.canExitPrivately(),false);
  await assert.rejects(wallet.exitFromPool(1002,'No companion',async()=>exitHandle(),DEST).settled(),/needs the recoverable companion wallet/);
  const foreign=exitPayouts('ark');wallet.swaps=foreign.swaps;
  assert.equal(wallet.canExitPrivately(),true);
  await assert.rejects(wallet.exitFromPool(1002,'Foreign key',async()=>exitHandle(),DEST).settled(),/belongs to another Arkade server/);
  assert.deepEqual(withdrawn,[],'nothing leaves the pool on either refusal');
  assert.deepEqual(foreign.log,['reserve 0','release 0 false']);
 }finally{await wallet.dispose();}
});

test('the router carries the shielded rails ahead of the public ones',async()=>{
 const wallet=await open();
 try{
  const router=wallet.router();
  assert.deepEqual((await router.options({raw:wallet.shieldedAddress(),amount:500})).map(o=>o.railId),['shielded']);
  assert.deepEqual((await router.options({raw:POOL_ADDRESS,amount:500})).map(o=>o.railId),['ark'],'the pool itself is never a withdrawal');
 }finally{await wallet.dispose();}
});

test("two wallets on one repository keep each other's sent entries",async()=>{
 const repository=new InMemoryShieldedNoteRepository();
 const [a,b]=await Promise.all([open({repository}),open({repository})]);
 try{
  a.recordSent([[1n,{to:'shrol21a'}]]);await a.save();
  b.recordSent([[2n,{to:'shrol21b'}]]);await b.save();
  assert.deepEqual(Object.keys((await repository.getAccount(TOKEN))!.sent).sort(),['1','2']);
  assert.equal(b.sentOf(1n)?.to,'shrol21a');
 }finally{await Promise.all([a.dispose(),b.dispose()]);}
});

test('a second open resumes from the repository and does not re-read the published batches',async()=>{
 const repository=new InMemoryShieldedNoteRepository();
 const first=await open({repository,batches:3});
 try{await first.account.apply(chainOnlyRecord('01'.repeat(32)));await first.save();}finally{await first.dispose();}
 const stored=await repository.getAccount(TOKEN);
 assert.ok(stored,'the snapshot is keyed by the pool token');
 assert.equal(stored!.account.v,2);
 const {fetcher,paths}=poolFetcher(1,String(first.account.latestRoot()));
 const second=await open({repository,fetcher});
 try{
  assert.equal(second.resumed,true);
  assert.equal(second.repositoryError,undefined);
  assert.equal(second.batchCount(),1,'the stored cursor, not a replay from zero');
  assert.deepEqual(paths,['/status','/batches?from=1&limit=50','/batches?from=1&limit=50'],'one status read checks the stored head, and only the sync after the watches follows');
 }finally{await second.dispose();}
});

for(const networkPrivacy of [false,true])test(`the catch-up at load is saved, so a ${networkPrivacy?'private':'public'} wallet killed before any tick or action does not replay it`,async()=>{
 const fake=epochPool(hash,4),{keys,self}=shieldedKeysOf(hash,'11'.repeat(32)),repository=new InMemoryShieldedNoteRepository();
 const stale=EpochAccount.owning(hash,keys,{epochLen:4});
 fake.land('spend',[await fake.deposit(self,500n)]);
 while(fake.state.batchCount<3)fake.land();
 await epochCatchUp(stale,fake.api);
 await repository.saveAccount(TOKEN,{v:2,token:TOKEN,account:stale.snapshot(),sent:{},listings:[],links:[]});
 while(fake.state.batchCount<6)fake.land();
 const asked:string[]=[],api=(async(path:string)=>{asked.push(path);return fake.api(path);}) as PoolApi;
 // opening(), not open(): start() skips sync() for a confirmed account and no tick has fired, so only load() can have saved.
 const first=await opening({repository,networkPrivacy,fetcher:fetcherOf(api)});
 await first.dispose();
 assert.equal(first.batchCount(),6,'the load caught the stale snapshot up');
 assert.equal((await repository.getAccount(TOKEN))?.account.batch,6,'and saved it, rather than waiting for the first watchdog tick');
 asked.length=0;
 const second=await opening({repository,networkPrivacy,fetcher:fetcherOf(api)});
 try{
  assert.deepEqual([second.resumed,second.batchCount(),second.shieldedBalance()],[true,6,500n]);
  assert.ok(!asked.some(path=>path.includes('from=3')),`the saved batches are not read again: ${asked.join(' ')}`);
 }finally{await second.dispose();}
});

test('a private load the pool\'s root does not confirm leaves the saved account untouched',async()=>{
 const fake=epochPool(hash,4),{keys,self}=shieldedKeysOf(hash,'11'.repeat(32)),repository=new InMemoryShieldedNoteRepository();
 const stale=EpochAccount.owning(hash,keys,{epochLen:4});
 fake.land('spend',[await fake.deposit(self,500n)]);
 while(fake.state.batchCount<3)fake.land();
 await epochCatchUp(stale,fake.api);
 await repository.saveAccount(TOKEN,{v:2,token:TOKEN,account:stale.snapshot(),sent:{},listings:[],links:[]});
 while(fake.state.batchCount<6)fake.land();
 const api=(async(path:string)=>{const result=await fake.api<RollupPoolStatus>(path);return path.startsWith('/status')?{...result,pool:{...result.pool,root:'1'}}:result;}) as PoolApi;
 await (await opening({repository,networkPrivacy:true,fetcher:fetcherOf(api)})).dispose();
 assert.equal((await repository.getAccount(TOKEN))?.account.batch,3);
});

test('a snapshot from another seed is ignored, reported once, and the wallet syncs instead',async()=>{
 const repository=new InMemoryShieldedNoteRepository();
 const theirs=await open({repository,secret:'22'.repeat(32)});
 try{await theirs.save();}finally{await theirs.dispose();}
 const mine=await open({repository,secret:'11'.repeat(32)});
 try{
  assert.equal(mine.resumed,false);
  assert.match(mine.repositoryError!,/another key/i);
  assert.equal(mine.shieldedBalance(),0n);
 }finally{await mine.dispose();}
});

test('a pool that stops answering after an online open leaves no live wallet behind',async()=>{
 const fetcher=(async(url:string)=>{if(!String(url).endsWith('/status'))throw new TypeError('fetch failed');return new Response(JSON.stringify(status(0)),{status:200});}) as unknown as typeof fetch;
 const dispose=ShieldedWallet.prototype.dispose;let disposed=0;
 ShieldedWallet.prototype.dispose=function(){disposed++;return dispose.call(this);};
 try{await assert.rejects(open({fetcher}),/fetch failed|did not answer/);}finally{ShieldedWallet.prototype.dispose=dispose;}
 assert.equal(disposed,1);
});

test('a wallet created while its pool is unreachable opens with the reason, and the first tick that reaches the pool checks it and catches up',async()=>{
 const fake=epochPool(hash,4),{keys,self}=shieldedKeysOf(hash,'11'.repeat(32)),repository=new InMemoryShieldedNoteRepository(),asked:string[]=[];let down=true;
 while(fake.state.batchCount<8)fake.land();
 // Born at batch 8, it replays from epoch 1 and learns that epoch's final root only on crossing into epoch 2.
 await repository.saveAccount(TOKEN,{v:2,token:TOKEN,account:(await epochFreshAccount(hash,keys,8,fake.api)).snapshot(),sent:{},listings:[],links:[]});
 fake.land('spend',[await fake.deposit(self,700n)]);
 const up=fetcherOf(fake.api),fetcher=(async(url:string)=>{if(down)throw new TypeError('fetch failed');asked.push(String(url).replace('/api/rollup',''));return up(url);}) as unknown as typeof fetch;
 const wallet=await open({repository,fetcher});
 try{
  clearTimeout((wallet as any).timer);
  assert.deepEqual([wallet.repositoryError,wallet.resumed,wallet.batchCount(),wallet.maxPrivatePayment()],['Opened without the pool, so the saved notes are unchecked: fetch failed',true,4,0n]);
  wallet.recordSent([[7n,{to:'shrol21offline'}]]);
  down=false;await (wallet as any).tick();await wallet.notes.pick(async()=>undefined,()=>[]);
  assert.deepEqual(asked.slice(0,4),['/status','/status','/batches?from=4&limit=50','/batches?from=9&limit=50'],'the tick, the resume check, then the tick\'s sync');
  assert.deepEqual([wallet.repositoryError,wallet.batchCount(),wallet.shieldedBalance(),wallet.maxPrivatePayment(),wallet.sentOf(7n)?.to],[undefined,9,700n,700n,'shrol21offline']);
 }finally{await wallet.dispose();}
});

/** 500 sats at batch 6 of a 4-batch pool, opened from their snapshot while the pool 404s; `drift` corrupts the saved previous-epoch root. */
const offlineWallet=async(drift=false,seen:(path:string)=>void=()=>{},networkPrivacy=false)=>{
 const fake=epochPool(hash,4),{keys,self}=shieldedKeysOf(hash,'11'.repeat(32)),repository=new InMemoryShieldedNoteRepository(),saved=EpochAccount.owning(hash,keys,{epochLen:4}),pool={down:true};
 fake.land('spend',[await fake.deposit(self,500n)]);
 while(fake.state.batchCount<6)fake.land();
 await epochCatchUp(saved,fake.api);
 await repository.saveAccount(TOKEN,{v:2,token:TOKEN,account:{...saved.snapshot(),...(drift?{prevNoteRoot:String(saved.prevNoteRoot()!+1n)}:{})},sent:{},listings:[],links:[]});
 const wallet=await open({repository,networkPrivacy,fetcher:fetcherOf((async(path:string)=>{if(pool.down)throw new Error('The pool did not answer.');seen(path);return fake.api(path);}) as PoolApi)});
 clearTimeout((wallet as any).timer);
 return {wallet,pool};
};

test('private offline startup retains a saved snapshot when supplied status has incompatible history metadata',async()=>{
 const {wallet}=await offlineWallet(false,()=>{},true);
 try{
  assert.equal(wallet.resumed,true);assert.equal(wallet.account.epochLen,4);assert.equal(wallet.batchCount(),6);
  assert.match(wallet.repositoryError!,/^Opened without the pool, so the saved notes are unchecked/);
 }finally{await wallet.dispose();}
});

test('an offline open leaves the notes unchecked, and the tick whose load checks them tells the change listeners',async()=>{
 const {wallet,pool}=await offlineWallet(),seen:boolean[]=[];
 try{
  assert.equal(wallet.unchecked,true);
  wallet.onShieldedChange(()=>seen.push(wallet.unchecked));
  pool.down=false;await (wallet as any).tick();
  assert.deepEqual([wallet.unchecked,seen.includes(false)],[false,true]);
 }finally{await wallet.dispose();}
});

test('the numbers are dated with the pool\'s last answer, and carry no time while the notes are unchecked or behind',async()=>{
 const {wallet,pool}=await offlineWallet();
 try{
  assert.equal(wallet.checkedAt,undefined);
  pool.down=false;const from=Date.now();await (wallet as any).tick();const answered=wallet.checkedAt!;
  assert.ok(answered>=from&&answered<=Date.now());
  pool.down=true;while(Date.now()===answered)await setImmediate();await (wallet as any).tick();
  assert.equal(wallet.checkedAt,answered,'a read that fails does not make them newer');
  const {status}=wallet.pool;wallet.pool.status={...status,pool:{...status.pool!,batches:wallet.batchCount()+1}};
  assert.equal(wallet.checkedAt,undefined,'a batch this account has not read may have changed them');
 }finally{await wallet.dispose();}
});

test('an opening nobody waits for any more ends at once, behind a pool limit too',async()=>{
 let limited=0,asked!:()=>void;const refused=new Promise<void>(resolve=>{asked=resolve;});
 const fetcher=(async(url:string)=>{if(String(url).endsWith('/status'))return Response.json(status(4));limited++;asked();return new Response('error code: 1015',{status:429,headers:{'Retry-After':'12'}});}) as unknown as typeof fetch;
 const session=openPageWallet(async()=>undefined,(_,signal)=>opening({batches:4,origin:'https://closing-opening.test',fetcher,networkPrivacy:true,signal}));session.ready.catch(()=>{});
 await refused;await setImmediate();
 const from=performance.now();await session.close();
 assert.ok(performance.now()-from<8_000,'the limit is 12 s');assert.equal(limited,1);
});

test('the note summary reads the notes a payment may choose now apart from held ones, per asset, and is empty, not a throw, until the account can anchor',async()=>{
 const wallet=await open();
 try{
  await fundPrivate(wallet,[{amount:100n},{amount:200n},{amount:300n},{amount:400n},{amount:40n,asset:assetFieldOfId(TOKEN)}]);
  wallet.notes.inFlight.add(wallet.account.notes().find(n=>n.amount===400n)!.nullifier);
  assert.deepEqual(wallet.noteSummary(),{free:{count:3,largest:300n,topThree:600n,total:600n},all:{count:4,largest:400n,topThree:900n,total:1000n}});
  assert.deepEqual([wallet.noteSummary(assetFieldOfId(TOKEN)).free,wallet.maxPrivatePayment()],[{count:1,largest:40n,topThree:40n,total:40n},600n]);
  wallet.account.spendableNotes=()=>{throw new Error('cannot anchor yet');};
  const none={count:0,largest:0n,topThree:0n,total:0n};
  assert.deepEqual([wallet.noteSummary(),wallet.maxPrivatePayment()],[{free:none,all:none},0n]);
 }finally{await wallet.dispose();}
});

test('the note summary\'s all view leaves out a slow-path note, as a payment cannot choose it either',async()=>{
 const fake=epochPool(hash,4),{keys,self}=shieldedKeysOf(hash,'11'.repeat(32)),repository=new InMemoryShieldedNoteRepository(),saved=EpochAccount.owning(hash,keys,{epochLen:4});
 fake.land('spend',[await fake.deposit(self,900n)]);
 while(fake.state.batchCount<8)fake.land();
 fake.land('spend',await Promise.all([100n,200n].map(amount=>fake.deposit(self,amount))));
 await epochCatchUp(saved,fake.api);
 await repository.saveAccount(TOKEN,{v:2,token:TOKEN,account:saved.snapshot(),sent:{},listings:[],links:[]});
 const wallet=await open({repository,fetcher:fetcherOf(fake.api)});
 try{
  clearTimeout((wallet as any).timer);
  assert.deepEqual([wallet.account.notes().map(n=>n.amount).sort(),wallet.noteSummary().all],[[100n,200n,900n],{count:2,largest:200n,topThree:300n,total:300n}]);
 }finally{await wallet.dispose();}
});

test('once the pool answers, an offline wallet whose saved previous-epoch root drifted reports it and is not adopted',async()=>{
 const {wallet,pool}=await offlineWallet(true);
 try{
  const unchecked=wallet.account;
  assert.match(wallet.repositoryError!,/^Opened without the pool, so the saved notes are unchecked/);
  pool.down=false;await (wallet as any).tick();
  assert.match(wallet.repositoryError!,/drifted across a rotation/);
  assert.equal(wallet.account,unchecked);
  await assert.rejects((await wallet.pay(shieldedKeysOf(hash,'22'.repeat(32)).address,100n)).settled(),/drifted across a rotation/);
  assert.equal(wallet.inFlight.size,0);
 }finally{await wallet.dispose();}
});

test('until a tick checks it, an offline wallet builds no Lightning funding and no automatic shield deposit',async()=>{
 const {wallet}=await offlineWallet(),rows:unknown[]=[],announced:string[]=[];
 const journal={get:async()=>undefined,list:async()=>[],create:async(r:unknown)=>{rows.push(r);return r;},finish:async()=>{}} as never;
 const p=ArkAddress.decode(POOL_ADDRESS),htlc=new ArkAddress(p.serverPubKey,new Uint8Array(32).fill(9),p.hrp).encode();
 try{
  await assert.rejects(wallet.fundLightning('ln-1','33'.repeat(32),htlc,330n,journal),/Opened without the pool/);
  wallet.onAction(handle=>announced.push(handle.title));wallet.coins=async()=>[{txid:'aa'.repeat(32),vout:0,value:1000}];
  await (wallet as any).tick();await new Promise(resolve=>setTimeout(resolve,20));
  assert.deepEqual([rows,announced,wallet.inFlight.size],[[],[],0]);
 }finally{await wallet.dispose();}
});

test('a wallet closed while its reconnect check runs sends nothing more once the check returns',async()=>{
 const asked:string[]=[];let closing:Promise<void>|undefined;
 const {wallet,pool}=await offlineWallet(false,path=>{asked.push(path);if(path.startsWith('/batches'))closing??=wallet.dispose();});
 try{
  pool.down=false;await (wallet as any).tick();
  assert.deepEqual(asked,['/status','/status','/batches?from=6&limit=50']);
 }finally{await (closing??wallet.dispose());}
});

test('disposal stops the watchdog, so the process can exit',async()=>{
 const wallet=await open();
 const timer=(wallet as any).timer,statusTimer=(wallet as any).statusTimer;
 assert.ok(timer);assert.ok(statusTimer);
 await wallet.dispose();
 await wallet.dispose();
 assert.equal(timer._destroyed,true,'the watchdog was cancelled, not merely made inert');
 assert.equal(statusTimer._destroyed,true);
 assert.equal((wallet as any).timer,undefined);
 assert.equal((wallet as any).statusTimer,undefined);
 assert.equal(wallet.batchCount(),0);
});

const deferred=<T,>()=>{let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return {promise,resolve};};
const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
const coin=(txid='aa'.repeat(32),value=500)=>({txid,vout:0,value});
const fakeSpend=()=>({witness:{slot:{root:0n,nullifiers:[1n],commitments:[2n,3n],ctDigest:4n,groupId:0n,groupSize:0},publicSignals:[],input:{}},slot:{anchor:0n,rCur:{epoch:0,root:0n},nullifiers:[1n],commitments:[2n,3n],ctDigest:4n,groupId:0n,groupSize:0},ciphertext:new Uint8Array(),change:0n} as unknown as EpochBuiltSpend);
function readyDeposit(wallet:ShieldedWallet){
 const requests:unknown[]=[];
 (wallet as any).depositCoin=async(txid:string,value:number)=>({...coin(txid,value),tapTree:'aa',leaf:'bb'});
 wallet.account.spend=async request=>{requests.push(request);return fakeSpend();};
 wallet.account.depositAsset=async()=>[fakeSpend(),fakeSpend()];
 return requests;
}

for(const asset of [false,true]){
 test(`${asset?'asset':'BTC'} shielding submits each reserved sibling outpoint`,async()=>{
  const wallet=await open(),a={...coin(),...(asset?{assets:[{assetId:TOKEN,amount:5n}]}:{}),tapTree:new Uint8Array([1]),proofTapLeafScript:[{},new Uint8Array([0x51,0xc0])]},b={...a,vout:1};
  const submitted:number[]=[];
  wallet.pool.status.pool!.reserves={[TOKEN]:'10'};
  wallet.getSpendableVtxos=async()=>[b,a] as never;
  (wallet as any).submit=async(members:SubmitMember[])=>{const vout=members[0]!.coin!.vout;submitted.push(vout);return {txid:String(vout)};};
  try{
   const one=(await wallet.shield([a]))!,two=(await wallet.shield([b]))!;
   assert.ok(one);assert.ok(two);assert.equal(await wallet.shield([a,b]),undefined);
   assert.deepEqual(new Set((wallet as any).used),new Set([`${a.txid}:0`,`${a.txid}:1`]));
   assert.deepEqual((await Promise.all([one.settled(),two.settled()])).map(result=>result.txid),['0','1']);
   assert.deepEqual(submitted.sort(),[0,1]);
  }finally{await wallet.dispose();}
 });

 test(`${asset?'asset':'BTC'} shielding waits for its exact output while an equal sibling is visible`,async()=>{
  const wallet=await open(),sibling={...coin(),...(asset?{assets:[{assetId:TOKEN,amount:5n}]}:{}),tapTree:new Uint8Array([1]),proofTapLeafScript:[{},new Uint8Array([0x51,0xc0])]},selected={...sibling,vout:1};
  let reads=0;const submitted:number[]=[];
  wallet.pool.status.pool!.reserves={[TOKEN]:'10'};
  wallet.getSpendableVtxos=async()=>{
   reads++;assert.deepEqual(submitted,[],'no deposit is submitted before the selected output appears');
   return (reads===1?[sibling]:[sibling,selected]) as never;
  };
  (wallet as any).submit=async(members:SubmitMember[])=>{submitted.push(members[0]!.coin!.vout);return {};};
  try{
   const handle=(await wallet.shield([selected]))!;assert.ok(handle);await handle.settled();
   assert.equal(reads,2);assert.deepEqual(submitted,[1]);
  }finally{await wallet.dispose();}
 });
}

test('consolidated shielding discovers an unknown output vout under its whole transaction reservation',async t=>{
 const wallet=await open(),a=coin('a'.repeat(64),200),b=coin('b'.repeat(64),300),output={...coin(),vout:3,tapTree:new Uint8Array([1]),proofTapLeafScript:[{},new Uint8Array([0x51,0xc0])]};
 let sent=false;const submitted:number[]=[];
 wallet.getSpendableVtxos=async()=>{
  if(sent){assert.ok((wallet as any).usedTxids.has(output.txid));return [output] as never;}
  return [a,b] as never;
 };
 t.mock.method(Wallet.prototype,'send',async()=>{sent=true;return output.txid;});
 (wallet as any).submit=async(members:SubmitMember[])=>{submitted.push(members[0]!.coin!.vout);return {};};
 try{
  const handle=(await wallet.shield([a,b]))!;assert.ok(handle);await handle.settled();
  assert.deepEqual(submitted,[3]);assert.equal(wallet.planFor([output],false),undefined);
 }finally{await wallet.dispose();}
});

test('self-send selects exactly the plan inputs and reserves its output before discovery',async t=>{
 const wallet=await open(),a=coin('a'.repeat(64),200),b=coin('b'.repeat(64),300),output=coin();
 const discovered=deferred<void>();let selected:unknown,announced=0;
 readyDeposit(wallet);
 wallet.getSpendableVtxos=async()=>[a,b,coin('c'.repeat(64),800)] as never;
 t.mock.method(Wallet.prototype,'send',async(...args:Parameters<Wallet['send']>)=>{const params=args[0];assert.ok('recipients' in params);selected=params.selectedVtxos;return output.txid;});
 (wallet as any).depositCoin=async()=>{await discovered.promise;return {...output,tapTree:'aa',leaf:'bb'};};
 wallet.prover={prove:async()=>{throw new Error('proof failed');}};
 wallet.onAction(()=>{announced++;});
 try{
  const handle=(await wallet.shield([a,b]))!;await flush();
  assert.equal(await wallet.shield([output]),undefined,'self-send output cannot start another deposit');
  assert.deepEqual(selected,[a,b]);assert.equal(announced,1);
  discovered.resolve();await assert.rejects(handle.settled(),/proof failed/);await flush();
  assert.ok(wallet.planFor([output],false),'pre-POST failure releases the discovered output');
 }finally{discovered.resolve();await wallet.dispose();}
});

test('unknown POST and polling outcomes keep deposit reservations, but pre-POST and dropped failures release',async()=>{
 for(const outcome of ['proof','post','poll','dropped','included-sync'] as const){
  const wallet=await open(),input=coin();readyDeposit(wallet);
  wallet.prover={prove:async()=>{if(outcome==='proof')throw new Error('proof');return {pi_a:[],pi_b:[],pi_c:[]};}};
  wallet.api=(async(path:string)=>{
   if(path==='/spends'){if(outcome==='post')throw new Error('post');return {};}
   if(path.startsWith('/spends/')){if(outcome==='poll')throw new Error('poll');return {status:outcome==='dropped'?'dropped':'included',reason:'dropped'};}
   throw new Error('included-sync');
  }) as never;
  try{
   const handle=(await wallet.shield([input]))!;
   if(outcome==='included-sync')await handle.settled();else await assert.rejects(handle.settled(),new RegExp(outcome));await flush();
   assert.equal(!!wallet.planFor([input],false),outcome==='proof'||outcome==='dropped',outcome);
  }finally{await wallet.dispose();}
 }
});

test('one dropped group member never releases another member with an unknown outcome',async()=>{
 const wallet=await open(),input={...coin(),assets:[{assetId:TOKEN,amount:5n}]};readyDeposit(wallet);
 wallet.pool.status.pool!.reserves={[TOKEN]:'5'};
 const ids:string[]=[];
 wallet.api=(async(path:string,body?:{id:string})=>{
  if(path==='/spends'){ids.push(body!.id);return {};}
  if(path.endsWith(ids[0]!))return {status:'dropped',reason:'dropped'};
  throw new Error('sibling unknown');
 }) as never;
 try{
  const handle=(await wallet.shield([input]))!;
  await assert.rejects(handle.settled(),/sibling unknown/);await flush();
  assert.equal(wallet.planFor([input],false),undefined);
 }finally{await wallet.dispose();}
});

test('a lost response to the second group POST retains the deposit reserved by the first',async()=>{
 const wallet=await open(),input={...coin(),assets:[{assetId:TOKEN,amount:5n}]};readyDeposit(wallet);
 wallet.pool.status.pool!.reserves={[TOKEN]:'5'};let posts=0;
 wallet.api=(async(path:string)=>{
  assert.equal(path,'/spends');if(++posts===2)throw new Error('second reply lost');return {};
 }) as never;
 try{
  const handle=(await wallet.shield([input]))!;
  await assert.rejects(handle.settled(),/second reply lost/);await flush();
  assert.equal(posts,2);assert.equal(wallet.planFor([input],false),undefined);
 }finally{await wallet.dispose();}
});

test('settle timeouts and a finite polling deadline retain reservations until a pool verdict',async t=>{
 const wallet=await open(),input=coin(),pending=deferred<{status:string}>();readyDeposit(wallet);
 wallet.api=(async(path:string)=>path==='/spends'?{}:pending.promise) as never;
 clearTimeout((wallet as any).timer);
 t.mock.timers.enable({apis:['setTimeout','Date']});
 try{
  const handle=(await wallet.shield([input]))!;await flush();
  const timeout=assert.rejects(handle.settled({timeoutMs:10}),/timeout/);
  t.mock.timers.tick(30*60_000+1);await timeout;await flush();
  assert.equal(handle.status,'pending');assert.equal(wallet.planFor([input],false),undefined);
  pending.resolve({status:'pending'});await flush();t.mock.timers.tick(1000);await flush();
  assert.equal(handle.status,'failed','every action has a finite polling deadline');
  assert.equal(wallet.planFor([input],false),undefined);
 }finally{pending.resolve({status:'included'});t.mock.timers.tick(1000);await flush();t.mock.timers.reset();await wallet.dispose();}
});

test('dispose during deposit discovery cannot resurrect the contract manager',async t=>{
 const wallet=await open();clearTimeout((wallet as any).timer);t.mock.timers.enable({apis:['setTimeout']});
 const handle=(await wallet.shield([coin()]))!;
 await wallet.dispose();t.mock.timers.tick(1000);await flush();
 try{
  assert.equal((wallet as any)._contractManager,undefined);
  assert.equal(handle.status,'failed');await assert.rejects(handle.settled(),/closed/);
  await assert.rejects(wallet.shield([coin()]),/closed/);
 }finally{t.mock.timers.tick(30_000);await flush();t.mock.timers.reset();await wallet.dispose();}
});

test('auto-shield catches up before planning a newly received pool payout',async()=>{
 const wallet=await open(),input=coin();let posts=0;readyDeposit(wallet);
 wallet.getSpendableVtxos=async()=>[input] as never;
 wallet.api=(async(path:string)=>{
  if(path.startsWith('/batches'))return {total:1,batches:[chainOnlyRecord(input.txid)]};
  posts++;throw new Error('payout submitted');
 }) as never;
 try{
  await (wallet as any).autoShield();await flush();
  assert.equal(wallet.isPoolPayout(input),true);assert.equal(posts,0);
  assert.equal((wallet as any).used.size,0);
 }finally{await wallet.dispose();}
});

const FEE=shieldedKeysOf(hash,'33'.repeat(32)),feeOf=(fixedSats:number,bps=0):DepositFee=>({fixedSats,bps,address:FEE.address});
const feeTo=(amount:bigint)=>({recipient:parseRollupAddress(FEE.address),amount});
/** A pool advertising `fee` that answers its first `refused` POSTs fee-missing and includes the rest. */
function feePool(fee?:DepositFee,refused=0){
 const bodies:EpochSpendBody[]=[],asked:string[]=[];
 const api=(async(path:string,body?:EpochSpendBody)=>{
  asked.push(path);
  if(path==='/status')return status(0,undefined,fee);
  if(path==='/spends'){bodies.push(body!);if(bodies.length<=refused)throw Object.assign(new Error('This deposit owes a deposit fee to this pool. Reload the page to shield at the current fee.'),{status:400,code:'fee-missing'});return {};}
  return path.startsWith('/spends/')?{status:'included',txid:'cc'.repeat(32)}:{total:0,batches:[]};
 }) as PoolApi;
 return {api,bodies,asked};
}
/** Undefined unless `promise` settles within `ms`, so a regression fails the test rather than hanging it. */
const within=<T,>(promise:Promise<T>,ms=3000)=>{let timer:ReturnType<typeof setTimeout>|undefined;return Promise.race([promise,new Promise<undefined>(resolve=>{timer=setTimeout(resolve,ms,undefined);})]).finally(()=>clearTimeout(timer));};

test('a deposit on a pool with a fee pays it to the fee address in output 0 and keeps the change',async()=>{
 const fee=feeOf(100),wallet=await open({depositFee:fee,maxDepositFee:fee}),pool=feePool(fee),requests:unknown[]=[];
 (wallet as any).depositCoin=async(txid:string,value:number)=>({...coin(txid,value),tapTree:'aa',leaf:'bb'});
 const spend=wallet.account.spend.bind(wallet.account);wallet.account.spend=async(request,...rest)=>{requests.push(request);return spend(request,...rest);};
 wallet.api=pool.api;
 try{
  await (await wallet.shield([coin('aa'.repeat(32),10_000)]))!.settled();
  assert.deepEqual(requests,[{deposit:10_000n,to:feeTo(100n)}]);
  const [body]=pool.bodies,record=hex.decode(body!.ciphertext),[paid]=await openRollupNotes(record,FEE.keys.viewSecret),[,change]=await openRollupNotes(record,shieldedKeysOf(hash,'11'.repeat(32)).keys.viewSecret);
  assert.deepEqual([body!.publics[3],paid?.amount,paid?.asset,change?.amount],['10000',100n,0n,9_900n]);
  assert.equal(noteOf(hash,ROLLUP_DOMAIN,paid!.amount,0n,FEE.self.owner,paid!.rho),BigInt(body!.slot.commitments[0]!),'output 0 commits to the fee note, as the operator checks');
 }finally{await wallet.dispose();}
});

test('a pool with no fee builds the same deposit as before',async()=>{
 const wallet=await open(),requests=readyDeposit(wallet),pool=feePool(),input=coin('aa'.repeat(32),10_000),deposited={...input,tapTree:'aa',leaf:'bb'};
 wallet.api=pool.api;
 try{
  await (await wallet.shield([input]))!.settled();
  assert.deepEqual(requests,[{deposit:10_000n}]);
  assert.deepEqual(pool.bodies,[epochTransferBody(pool.bodies[0]!.id,fakeSpend(),{pi_a:[],pi_b:[],pi_c:[]},{coin:deposited})]);
 }finally{await wallet.dispose();}
});

test('a deposit of a coin the pool paid out carries no fee',async()=>{
 const fee=feeOf(100),wallet=await open({depositFee:fee,maxDepositFee:fee}),requests=readyDeposit(wallet),payout=coin('ab'.repeat(32),400),plain=coin('cd'.repeat(32),10_000);
 wallet.account.txids.add(payout.txid);wallet.api=feePool(fee).api;
 try{
  assert.deepEqual([wallet.depositFeeOnPlan(wallet.planFor([payout],false)!),wallet.depositFeeOnPlan(wallet.planFor([plain])!)],[0n,100n],'what the page shows for each');
  assert.equal(await wallet.shield([coin('ef'.repeat(32),400)]),undefined,'a plain coin of the same 400 sats stays outside, since the fee would eat it');
  await (await wallet.shield([payout]))!.settled();
  assert.deepEqual(requests,[{deposit:400n}],'charged, 400 sats would net under the minimum');
 }finally{await wallet.dispose();}
});

test('the sheet of a deposit names the fee its plan pays, never the schedule, and reads as before when it pays none',async()=>{
 const fee=feeOf(100),charging=await open({depositFee:fee,maxDepositFee:fee}),free=await open(),payout=coin('ab'.repeat(32),400),plain=coin('cd'.repeat(32),10_000);
 const carried=(txid:string,value:number)=>({...coin(txid,value),assets:[{assetId:TOKEN,amount:5n}]});
 for(const wallet of [charging,free]){readyDeposit(wallet);wallet.api=feePool(wallet===charging?fee:undefined).api;wallet.pool.status.pool!.reserves={[TOKEN]:'10'};}
 charging.account.txids.add(payout.txid);
 const sheet=async(wallet:ShieldedWallet,input:{txid:string;vout:number;value:number}):Promise<[string,readonly string[]]>=>{const handle=(await wallet.shield([input]))!;await handle.settled();return [handle.title,handle.steps];};
 try{
  assert.deepEqual(await sheet(charging,plain),['Shielding 10,000 sats with a 100-sat deposit fee',shieldedSteps.shield]);
  assert.deepEqual(await sheet(charging,payout),['Shielding 400 sats',shieldedSteps.shield],'a pool payout pays none, so the sheet names none');
  assert.deepEqual(await sheet(charging,carried('a1'.repeat(32),1000)),['Shielding 5 units of asset 2df7aa36…0000 with a 100-sat deposit fee',shieldedSteps.shield],'the carrier pays');
  assert.deepEqual(await sheet(charging,carried('a2'.repeat(32),330)),['Shielding 5 units of asset 2df7aa36…0000',shieldedSteps.shield],'a dust carrier is free');
  assert.deepEqual(await sheet(free,plain),['Shielding 10,000 sats',shieldedSteps.shield],'a pool with no fee');
  assert.deepEqual(await sheet(free,carried('a3'.repeat(32),1000)),['Shielding 5 units of asset 2df7aa36…0000',shieldedSteps.shield]);
 }finally{await charging.dispose();await free.dispose();}
});

test('an asset deposit pays the carrier fee on its BTC leg, and nothing on a dust carrier',async()=>{
 const fee=feeOf(100),wallet=await open({depositFee:fee,maxDepositFee:fee}),carriers:unknown[]=[];
 try{
  const [,carrier]=await wallet.account.depositAsset(assetFieldOfId(TOKEN),5n,1000n,wallet.self,feeTo(100n));
  assert.equal((await openRollupNotes(carrier.ciphertext,FEE.keys.viewSecret))[0]?.amount,100n,'the carrier leg\'s output 0 is the fee note');
  readyDeposit(wallet);wallet.api=feePool(fee).api;wallet.pool.status.pool!.reserves={[TOKEN]:'10'};
  wallet.account.depositAsset=async(...args)=>{carriers.push(args[4]);return [fakeSpend(),fakeSpend()];};
  for(const [txid,value] of [['a1'.repeat(32),1000],['a2'.repeat(32),330]] as const)await (await wallet.shield([{...coin(txid,value),assets:[{assetId:TOKEN,amount:5n}]}]))!.settled();
  assert.deepEqual(carriers,[feeTo(100n),undefined]);
 }finally{await wallet.dispose();}
});

test('an asset deposit on a pool with no fee builds both legs as before',async()=>{
 const wallet=await open(),requests=readyDeposit(wallet);
 wallet.account.depositAsset=EpochAccount.prototype.depositAsset;wallet.api=feePool().api;wallet.pool.status.pool!.reserves={[TOKEN]:'10'};
 try{
  await (await wallet.shield([{...coin('a1'.repeat(32),1000),assets:[{assetId:TOKEN,amount:5n}]}]))!.settled();
  assert.deepEqual((requests as {dummy?:unknown}[]).map(({dummy:_,...request})=>request),[{asset:assetFieldOfId(TOKEN),deposit:5n},{deposit:1000n}]);
 }finally{await wallet.dispose();}
});

test('an asset group refused for its fee is rebuilt once with the carrier fee, and freed when refused again',async()=>{
 for(const refusals of [1,Infinity]){
  const fee=feeOf(100),wallet=await open({depositFee:fee,maxDepositFee:fee}),carriers:unknown[]=[],posts:EpochSpendBody[]=[],input={...coin('a1'.repeat(32),1000),assets:[{assetId:TOKEN,amount:5n}]};
  readyDeposit(wallet);wallet.pool.status.pool!.reserves={[TOKEN]:'10'};wallet.account.txids.add(input.txid);
  wallet.account.depositAsset=async(...args)=>{carriers.push(args[4]);return [fakeSpend(),fakeSpend()];};
  let refused=0;
  // The carrier completes the unit, so it is the member the pool refuses; the asset member before it was admitted.
  wallet.api=(async(path:string,body?:EpochSpendBody)=>{
   if(path==='/status')return status(0,undefined,fee);
   if(path==='/spends'){posts.push(body!);if(!body!.asset&&refused++<refusals)throw Object.assign(new Error('Its group does not carry the deposit fee it owes; rebuild the group with the fee.'),{status:400,code:'fee-missing'});return {};}
   return path.startsWith('/spends/')?{status:'included',txid:'cc'.repeat(32)}:{total:0,batches:[]};
  }) as never;
  try{
   const settled=(await wallet.shield([input]))!.settled();
   if(refusals===1)assert.equal((await settled).txid,'cc'.repeat(32));else{await assert.rejects(settled,/deposit fee/);await flush();}
   assert.deepEqual([carriers,posts.map(p=>p.asset)],[[undefined,feeTo(100n)],[TOKEN,undefined,TOKEN,undefined]],'both members, then the group once more with the fee');
   if(refusals!==1)assert.equal((wallet as any).used.has(`${input.txid}:0`),false,'refused again, the coin is free');
  }finally{await wallet.dispose();}
 }
});

test('auto-shield pauses when the advertised fee exceeds the accepted one, and resumes once the shown fee is accepted',async()=>{
 const wallet=await open({depositFee:feeOf(100)}),requests=readyDeposit(wallet),pool=feePool(feeOf(500)),input=coin('aa'.repeat(32),10_000),resumed=deferred<ShieldedPaymentHandle>();
 clearTimeout((wallet as any).timer);
 try{
  assert.deepEqual(wallet.depositFeePaused,feeOf(100),'a wallet that accepted nothing pauses on any fee');
  await wallet.acceptDepositFee(feeOf(100));await flush();
  assert.deepEqual([wallet.acceptedDepositFee,wallet.depositFeePaused],[{fixedSats:100,bps:0},undefined]);
  wallet.api=pool.api;
  await (wallet as any).tick();clearTimeout((wallet as any).timer);
  assert.deepEqual(wallet.depositFeePaused,feeOf(500));
  wallet.coins=async()=>[input];wallet.onAction(h=>resumed.resolve(h));
  assert.equal(await (wallet as any).autoShield(),undefined);await flush();
  assert.deepEqual([pool.bodies.length,requests.length],[0,0],'paused: nothing built or submitted');
  await assert.rejects(wallet.shield([input]),/500 sats.*acceptDepositFee\(\{fixedSats:500,bps:0\}\).*maxDepositFee/);
  await wallet.acceptDepositFee(feeOf(100));await flush();
  assert.deepEqual([wallet.depositFeePaused,pool.bodies.length],[feeOf(500),0],'a banner the tick made stale accepts only what it showed');
  await wallet.acceptDepositFee(feeOf(500));
  await (await within(resumed.promise))!.settled();
  assert.deepEqual([requests,pool.bodies.length],[[{deposit:10_000n,to:feeTo(500n)}],1]);
 }finally{await wallet.dispose();}
});

test('a fee-missing refusal refreshes the schedule and rebuilds the deposit once, with the fee',async()=>{
 const fee=feeOf(100),wallet=await open({depositFee:fee,maxDepositFee:fee}),requests=readyDeposit(wallet),pool=feePool(fee,1),payout=coin('ab'.repeat(32),10_000);
 wallet.account.txids.add(payout.txid);wallet.api=pool.api;
 try{
  assert.equal((await (await wallet.shield([payout]))!.settled()).txid,'cc'.repeat(32));
  assert.deepEqual(requests,[{deposit:10_000n},{deposit:10_000n,to:feeTo(100n)}],'the wallet took the coin for its payout and the pool did not, so the rebuild pays');
  assert.deepEqual(pool.asked.filter(p=>p==='/spends'||p==='/status'),['/spends','/status','/spends']);
 }finally{await wallet.dispose();}
});

test('a fee-missing rebuild submits nothing when the new fee is not accepted or eats the deposit, and frees the coin',async()=>{
 for(const [value,advertised,refusal] of [[10_000,feeOf(500),/acceptDepositFee/],[400,feeOf(100),/330-sat minimum after its 100-sat deposit fee/]] as const){
  const wallet=await open({maxDepositFee:feeOf(100)}),requests=readyDeposit(wallet),pool=feePool(advertised,Infinity),input=coin('aa'.repeat(32),value);
  wallet.api=pool.api;
  try{
   await assert.rejects((await wallet.shield([input]))!.settled(),refusal);await flush();
   assert.deepEqual([pool.bodies.length,requests.length],[1,1],'the one refused deposit, and no rebuild');
   assert.equal((wallet as any).used.has(`${input.txid}:0`),false,'the coin is free again');
  }finally{await wallet.dispose();}
 }
});

const PAUSED_500='Deposits are paused: this pool now charges a deposit fee of 500 sats or 0 bps of the deposit, whichever is more, which is above what this wallet has accepted. Once it is shown, accept it with acceptDepositFee({fixedSats:500,bps:0}), or pass maxDepositFee of at least that.';

test('the fee-paused refusal keeps its message, carries a stable code through a rebuild\'s wrapping, and the page hears of the pause',async()=>{
 const wallet=await open({maxDepositFee:feeOf(100)}),requests=readyDeposit(wallet),pool=feePool(feeOf(500),Infinity),input=coin('aa'.repeat(32),10_000),heard:(number|undefined)[]=[];
 clearTimeout((wallet as any).timer);wallet.api=pool.api;wallet.onShieldedChange(()=>heard.push(wallet.depositFeePaused?.fixedSats));
 try{
  const failure:any=await (await wallet.shield([input]))!.settled().catch((error:unknown)=>error);await flush();
  assert.equal(failure.message,PAUSED_500);
  assert.equal(failure.cause.code,'fee-paused','the reservation wraps it; the code is on its cause');
  assert.ok(heard.includes(500),'the refresh that left deposits paused told the page');
  assert.equal(heard[0],500,'and it did so before anything else did');
  assert.equal(requests.length,1,'the rebuild built nothing');
  await assert.rejects(wallet.shield([input]),error=>(error as {code?:string}).code==='fee-paused'&&(error as Error).message===PAUSED_500);
 }finally{await wallet.dispose();}
});

test('a status refresh tells the page only when the paused fee changes',async()=>{
 const wallet=await open({maxDepositFee:feeOf(100)}),heard:(number|undefined)[]=[];
 clearTimeout((wallet as any).timer);wallet.onShieldedChange(()=>heard.push(wallet.depositFeePaused?.fixedSats));
 const refresh=async(fee?:DepositFee)=>{wallet.api=feePool(fee).api;await (wallet as any).refreshStatus();};
 try{
  await refresh();await refresh(feeOf(100));
  assert.deepEqual(heard,[],'no fee, then one already accepted: nothing paused before or after');
  await refresh(feeOf(500));await refresh(feeOf(500));
  assert.deepEqual(heard,[500],'newly paused once, not again for the same fee');
  await refresh(feeOf(500,10));
  assert.deepEqual(heard,[500,500],'a bps-only change reaches the page');
  await refresh(feeOf(900));await refresh(feeOf(100));
  assert.deepEqual(heard,[500,500,900,undefined],'a different fee to accept, then back within what was accepted');
 }finally{await wallet.dispose();}
});

test('an auto-shield stopped by a raised fee reaches the sheet in the page\'s words, with the pause already in the wallet',async()=>{
 const wallet=await open({maxDepositFee:feeOf(100)}),input=coin('aa'.repeat(32),10_000),seen:[boolean,string|undefined][]=[],started=deferred<ShieldedPaymentHandle>();
 readyDeposit(wallet);clearTimeout((wallet as any).timer);wallet.api=feePool(feeOf(500),Infinity).api;wallet.coins=async()=>[input];
 const sheet=pageSheet(state=>seen.push([!!wallet.depositFeePaused,state?.error]));
 wallet.onAction(handle=>{sheet.watch(handle,handle.title);started.resolve(handle);});
 try{
  await (wallet as any).autoShield();
  await (await within(started.promise))!.settled().catch(()=>{});await flush();
  assert.deepEqual(seen.slice(-2),[[true,PAUSED_500],[true,PAUSED_ERROR]],'the handle\'s own failure with the banner already due, then the page\'s words');
 }finally{await wallet.dispose();}
});

test('accepting the fee a rebuild stopped on shields at once, without the retry wait',async()=>{
 const wallet=await open({maxDepositFee:feeOf(100)}),requests=readyDeposit(wallet),pool=feePool(feeOf(500),1),input=coin('aa'.repeat(32),10_000),resumed=deferred<ShieldedPaymentHandle>();
 clearTimeout((wallet as any).timer);wallet.api=pool.api;wallet.coins=async()=>[input];
 try{
  const stopped=(await wallet.shield([input]))!;
  await assert.rejects(stopped.settled(),/acceptDepositFee/);await flush();
  assert.ok((wallet as any).retryAt>Date.now(),'a failed shield holds auto-shield off for a while');
  wallet.onAction(h=>{if(h!==stopped)resumed.resolve(h);});
  await wallet.acceptDepositFee(feeOf(500));
  await (await within(resumed.promise))!.settled();
  assert.deepEqual(requests,[{deposit:10_000n},{deposit:10_000n,to:feeTo(500n)}]);
 }finally{await wallet.dispose();}
});

test('the accepted fee schedule survives a reopen and merges upward across tabs',async()=>{
 const repository=new InMemoryShieldedNoteRepository(),fee=feeOf(500),a=await open({repository,depositFee:fee});
 try{
  await a.acceptDepositFee(fee);
  const b=await open({repository,depositFee:fee});
  try{
   assert.deepEqual([b.acceptedDepositFee,b.depositFeePaused],[{fixedSats:500,bps:0},undefined]);
   await repository.saveAccount(TOKEN,{...(await repository.getAccount(TOKEN))!,feeAccepted:{fixedSats:100,bps:30}});
   await b.save();await a.save();
   assert.deepEqual([b.acceptedDepositFee,a.acceptedDepositFee,(await repository.getAccount(TOKEN))!.feeAccepted],[{fixedSats:500,bps:30},{fixedSats:500,bps:30},{fixedSats:500,bps:30}],'neither tab lowers what the other accepted');
  }finally{await b.dispose();}
 }finally{await a.dispose();}
});

test('a stored or configured fee ceiling that is not a whole, in-range schedule is never trusted',async()=>{
 for(const bad of [{fixedSats:1.5,bps:0},{fixedSats:100,bps:10_001},{fixedSats:-1,bps:0}])await assert.rejects(open({maxDepositFee:bad}).then(wallet=>wallet.dispose()),/maxDepositFee/,JSON.stringify(bad));
 const zero=await open({maxDepositFee:{fixedSats:0,bps:0},depositFee:feeOf(100)});
 try{
  await assert.rejects(zero.acceptDepositFee({fixedSats:-1,bps:0}),/accepted schedule must be/);
  assert.deepEqual([zero.acceptedDepositFee,zero.depositFeePaused],[{fixedSats:0,bps:0},feeOf(100)]);
 }finally{await zero.dispose();}
 for(const bad of [{fixedSats:'500',bps:0},{fixedSats:null,bps:0},{fixedSats:100,bps:10_001},'all']){
  const repository=new InMemoryShieldedNoteRepository(),first=await open({repository});
  try{await first.save();}finally{await first.dispose();}
  await repository.saveAccount(TOKEN,{...(await repository.getAccount(TOKEN))!,feeAccepted:bad as never});
  const wallet=await open({repository,depositFee:feeOf(100)});
  try{
   assert.deepEqual([wallet.resumed,wallet.acceptedDepositFee,wallet.depositFeePaused],[true,undefined,feeOf(100)],JSON.stringify(bad));
   await wallet.save();assert.equal((await repository.getAccount(TOKEN))!.feeAccepted,undefined);
  }finally{await wallet.dispose();}
 }
});

test('merge can be asked to consolidate down to a single note, and never past it',async()=>{
 const wallet=await open(),lone=await open();
 try{
  await fundPrivate(wallet,[{amount:400n},{amount:500n}]);await fundPrivate(lone,[{amount:400n}]);
  wallet.prover={prove:async()=>{throw new Error('not proving here');}};
  assert.equal(await wallet.merge(BTC_ASSET),undefined,'two notes are under the default threshold');
  for(const above of [0,-1,Number.NaN])assert.equal(await lone.merge(BTC_ASSET,above),undefined,`one note has nothing to merge with (above ${above})`);
  const handle=await wallet.merge(BTC_ASSET,1);
  assert.equal(handle?.title,'Merging two notes');await assert.rejects(handle!.settled(),/not proving here/);
 }finally{await wallet.dispose();await lone.dispose();}
});

test('mergeLargest joins the two largest free notes now, though merge is backing off, and a failed mergeLargest backs merge off',async()=>{
 const wallet=await open(),seen:string[]=[];
 try{
  await fundPrivate(wallet,[{amount:100n},{amount:200n},{amount:300n},{amount:400n}]);
  wallet.prover={prove:async()=>{throw new Error('not proving here');}};
  wallet.notes.inFlight.add(wallet.account.notes().find(n=>n.amount===400n)!.nullifier);
  (wallet as any).mergeRetryAt=Date.now()+60_000;
  assert.equal(await wallet.merge(BTC_ASSET,1),undefined);
  wallet.onAction(handle=>seen.push(handle.title));
  const handle=await wallet.mergeLargest(BTC_ASSET);
  const held=wallet.account.notes().filter(n=>wallet.inFlight.has(n.nullifier)).map(n=>n.amount).sort();
  assert.deepEqual([handle?.title,held,seen.at(-1)],['Merging two notes',[200n,300n,400n],'Merging two notes']);
  (wallet as any).mergeRetryAt=0;
  await assert.rejects(handle!.settled(),/not proving here/);
  assert.ok((wallet as any).mergeRetryAt>Date.now());
  await flush();
  assert.deepEqual(wallet.account.notes().filter(n=>wallet.inFlight.has(n.nullifier)).map(n=>n.amount),[400n],'the failed merge frees both its notes');
 }finally{await wallet.dispose();}
});

test('a mergeLargest that lands makes the joined note the largest free note and leaves no note reserved',async()=>{
 const wallet=await open();
 try{
  const pool=await fundPrivate(wallet,[{amount:100n},{amount:200n},{amount:300n},{amount:400n}]);
  (wallet as any).submit=async(members:SubmitMember[])=>{await wallet.account.apply(pool.land('join',members.map(m=>posted(m.built))));return {};};
  await (await wallet.mergeLargest(BTC_ASSET))!.settled();await flush();
  assert.deepEqual([wallet.account.notes().map(n=>n.amount).sort(),wallet.noteSummary().free.largest,wallet.inFlight.size],[[100n,200n,700n],700n,0]);
 }finally{await wallet.dispose();}
});

for(const method of ['merge','mergeLargest'] as const)for(const reason of ['stopped','too-few-notes'] as const){
 test(`${method} reports ${reason} once when it cannot start`,async()=>{
  const wallet=await open(),skips:string[]=[];
  const skipped=(value:string)=>{skips.push(value);};
  try{
   if(reason==='stopped')await wallet.dispose();
   else await fundPrivate(wallet,[{amount:400n}]);
   const result=method==='merge'?await wallet.merge(BTC_ASSET,1,skipped):await wallet.mergeLargest(BTC_ASSET,skipped);
   assert.deepEqual([result,skips],[undefined,[reason]]);
  }finally{if(reason!=='stopped')await wallet.dispose();}
 });
}

test('merge reports cooling once after a failed merge',async()=>{
 const wallet=await open(),skips:string[]=[];
 try{
  await fundPrivate(wallet,[{amount:400n},{amount:500n}]);
  wallet.prover={prove:async()=>{throw new Error('proof failed');}};
  const handle=await wallet.merge(BTC_ASSET,1);
  assert.ok(handle);await assert.rejects(handle.settled(),/proof failed/);
  const result=await wallet.merge(BTC_ASSET,1,reason=>{skips.push(reason);});
  assert.deepEqual([result,skips],[undefined,['cooling']]);
 }finally{await wallet.dispose();}
});

test('accepting a lower schedule never lowers the one already accepted',async()=>{
 const wallet=await open({depositFee:feeOf(500)});
 try{
  await wallet.acceptDepositFee(feeOf(500));await wallet.acceptDepositFee(feeOf(100));
  assert.deepEqual([wallet.acceptedDepositFee,wallet.depositFeePaused],[{fixedSats:500,bps:0},undefined]);
 }finally{await wallet.dispose();}
});

test('accepting a fee rejects when its own save fails, though the acceptance holds for the session',async()=>{
 const repository=new InMemoryShieldedNoteRepository(),fee=feeOf(500),wallet=await open({repository,depositFee:fee});let changes=0;
 try{
  repository.saveAccount=async()=>{throw new Error('disk full');};wallet.onShieldedChange(()=>{changes++;});
  await assert.rejects(wallet.acceptDepositFee(fee),/disk full/);
  assert.deepEqual([wallet.acceptedDepositFee,wallet.depositFeePaused,(await repository.getAccount(TOKEN))?.feeAccepted,changes],[{fixedSats:500,bps:0},undefined,undefined,1],'the page still hears of the acceptance it can use');
 }finally{await wallet.dispose();}
});

test('start auto-shields coins already waiting and isolates action listeners',async()=>{
 const shield=ShieldedWallet.prototype.shield;let starts=0;
 ShieldedWallet.prototype.shield=async()=>{starts++;return undefined;};
 let wallet:ShieldedWallet;
 try{wallet=await open();}finally{ShieldedWallet.prototype.shield=shield;}
 readyDeposit(wallet!);wallet!.api=(async(path:string)=>path==='/spends'?{}:path.startsWith('/spends/')?{status:'included'}:{total:0,batches:[]}) as never;
 let received:ShieldedPaymentHandle|undefined;
 wallet!.onAction(()=>{throw new Error('bad listener');});wallet!.onAction(h=>{received=h;});
 try{
  assert.equal(starts,1);
  const handle=(await wallet!.shield([coin()]))!;await handle.settled();
  assert.equal(received,handle);
 }finally{await wallet!.dispose();}
});

test('pool script stays pinned across a status without a pool',async()=>{
 const wallet=await open();
 try{wallet.pool.status={phase:'starting',message:'restarting'};assert.equal((wallet as any).deps().poolScript,POOL_SCRIPT);}
 finally{await wallet.dispose();}
});

test('a listener attached after create receives the initial auto-shield handle',async()=>{
 const spendable=ShieldedWallet.prototype.getSpendableVtxos,deposit=(ShieldedWallet.prototype as any).depositCoin,input=coin();
 ShieldedWallet.prototype.getSpendableVtxos=async()=>[input] as never;
 (ShieldedWallet.prototype as any).depositCoin=async()=>({...input,tapTree:'aa',leaf:'bb'});
 let wallet:ShieldedWallet|undefined,posts=0;
 const fetcher=(async(url:string,init?:RequestInit)=>{
  const path=String(url).replace('/api/rollup','');
  if(init?.method==='POST'&&path==='/spends')posts++;
  const body=path==='/status'?status(0):path.startsWith('/batches')?{total:0,batches:[]}:path.startsWith('/spends/')?{status:'included',txid:'cc'.repeat(32)}:{};
  return new Response(JSON.stringify(body),{status:200});
 }) as typeof fetch;
 try{
  wallet=await open({fetcher});
  let received:ShieldedPaymentHandle|undefined;
  wallet.onAction(()=>{throw new Error('replay listener');});wallet.onAction(h=>{received=h;});
  assert.ok(received,'startup publishes before create resolves, so subscribe must replay');
  await received.settled();assert.equal(posts,1);
  await wallet.dispose();let stale=false;wallet.onAction(()=>{stale=true;});assert.equal(stale,false);
 }finally{
  ShieldedWallet.prototype.getSpendableVtxos=spendable;(ShieldedWallet.prototype as any).depositCoin=deposit;
  await wallet?.dispose();
 }
});

test('note holds survive timeouts and unknown submission failures and isolate onFail',async t=>{
 const wallet=await open(),pending=deferred<{txid?:string}>();
 clearTimeout((wallet as any).timer);
 t.mock.timers.enable({apis:['setTimeout']});
 wallet.notes.inFlight.add(1n);
 const handle=shieldedHandle({title:'test',steps:['wait','done'],railId:'test'},()=>pending.promise);
 (wallet as any).hold([1n],handle,()=>{throw new Error('listener');});
 try{
  t.mock.timers.tick(30*60_000+1);await flush();assert.ok(wallet.inFlight.has(1n));
  pending.resolve({});await handle.settled();await flush();assert.equal(wallet.inFlight.size,0);
  wallet.notes.inFlight.add(2n);wallet.api=(async()=>{throw new Error('unknown POST');}) as never;
  const failed=shieldedHandle({title:'test',steps:['wait','done'],railId:'test'},step=>(wallet as any).submit([{built:fakeSpend()}],step));
  (wallet as any).hold([2n],failed,()=>{throw new Error('listener');});
  await assert.rejects(failed.settled(),/unknown POST/);await flush();assert.ok(wallet.inFlight.has(2n));
  for(const outcome of ['proof','dropped','stale-anchor']){
   wallet.notes.inFlight.add(3n);
   wallet.prover={prove:async()=>{if(outcome==='proof')throw new Error('proof');return {pi_a:[],pi_b:[],pi_c:[]};}};
   wallet.api=(async(path:string)=>{
    if(path!=='/spends')return {status:'dropped',reason:'dropped'};
    if(outcome==='stale-anchor')throw Object.assign(new Error('stale-anchor'),{status:400,code:'stale-anchor'});
    return {};
   }) as never;
   const safe=shieldedHandle({title:'test',steps:['wait','done'],railId:'test'},step=>(wallet as any).submit([{built:fakeSpend()}],step));
   (wallet as any).hold([3n],safe,()=>{throw new Error('listener');});
   await assert.rejects(safe.settled(),new RegExp(outcome));await flush();assert.equal(wallet.inFlight.has(3n),false);
  }
 }finally{pending.resolve({});t.mock.timers.reset();await wallet.dispose();}
});

test('a contract manager finishing creation across disposal is closed and never returned',async()=>{
 const wallet=await open(),ready=deferred<Awaited<ReturnType<Wallet['getContractManager']>>>(),resume=deferred<void>();
 await Wallet.prototype.dispose.call(wallet);
 const initialize=(wallet as any).initializeContractManager;
 (wallet as any).initializeContractManager=async()=>{
  const manager=await initialize.call(wallet);ready.resolve(manager);await resume.promise;return manager;
 };
 const acquiring=wallet.getContractManager(),follower=wallet.getContractManager();
 const manager=await ready.promise;
 (wallet as any)._restoreInFlight=acquiring;
 const disposing=wallet.dispose();resume.resolve();
 try{
  await Promise.all([assert.rejects(acquiring,/closed/),assert.rejects(follower,/closed/)]);await disposing;
  assert.equal(await manager.isWatching(),false);assert.equal((wallet as any)._contractManager,undefined);
  await assert.rejects(wallet.getContractManager(),/closed/);
 }finally{resume.resolve();await disposing;manager.dispose();await wallet.dispose();}
});

test('SDK self-send output events cannot plan another shield before its database update returns',async t=>{
 const wallet=await open(),a=coin('aa'.repeat(32),200),b=coin('bb'.repeat(32),300),output=coin('cc'.repeat(32)),other=coin('dd'.repeat(32));
 const database=deferred<void>(),entered=deferred<void>(),verdict=deferred<{status:string}>(),lookup=deferred<ReturnType<typeof coin>[]>();
 readyDeposit(wallet);wallet.getSpendableVtxos=async()=>lookup.promise as never;
 const earlier=wallet.shield();
 wallet.getSpendableVtxos=async()=>[a,b] as never;
 (wallet as any)._buildAndSubmitOffchainTx=async()=>({arkTxid:output.txid,signedCheckpointTxs:[]}) as never;
 (wallet as any).updateDbAfterOffchainTx=async()=>{entered.resolve();await database.promise;};
 t.mock.method(Wallet.prototype,'send',async()=>(Wallet.prototype as any)._submitOffchainSpend.call(wallet,[],[],{}));
 wallet.api=(async(path:string)=>path==='/spends'?{}:path.startsWith('/spends/')?verdict.promise:{total:0,batches:[]}) as never;
 const announced:ShieldedPaymentHandle[]=[];wallet.onAction(h=>{announced.push(h);});
 try{
  const first=(await wallet.shield([a,b]))!;await entered.promise;
  wallet.getSpendableVtxos=async()=>[output] as never;
  lookup.resolve([output]);assert.equal(await earlier,undefined,'coin reads begun before self-send must recheck the guard');
  await (wallet as any).autoShield();
  assert.equal(announced.length,1,'the SDK tail has not returned the self-send txid yet');
  assert.equal(await wallet.shield([other]),undefined,'explicit planning is guarded too');
  database.resolve();await flush();
  assert.equal(await wallet.shield([output]),undefined,'the txid reservation takes over before planning resumes');
  const second=await wallet.shield([other]);assert.ok(second,'unrelated coins can shield during the original pool wait');
  verdict.resolve({status:'included'});await Promise.all([first.settled(),second.settled()]);
 }finally{lookup.resolve([]);database.resolve();verdict.resolve({status:'included'});await flush();await wallet.dispose();}
});

test('real SDK persistence after an in-flight self-send cannot reopen a disposed wallet',async t=>{
 const wallet=await open(),a=coin('aa'.repeat(32),200),b=coin('bb'.repeat(32),300),entered=deferred<void>();
 const transport=deferred<{arkTxid:string;signedCheckpointTxs:string[]}>();
 wallet.getSpendableVtxos=async()=>[a,b] as never;
 (wallet as any)._buildAndSubmitOffchainTx=async()=>{entered.resolve();return transport.promise;};
 t.mock.method(Wallet.prototype,'send',async()=>(Wallet.prototype as any)._submitOffchainSpend.call(wallet,[],[],{
  offchainTapscript:(wallet as any).offchainTapscript,serverPubKey:(wallet as any).arkServerPublicKey,changeAmount:0n,sentAmount:500,changeVout:0,
 }));
 t.mock.method(console,'warn',()=>{});
 try{
  const handle=(await wallet.shield([a,b]))!;await entered.promise;
  await wallet.dispose();assert.equal((wallet as any)._contractManager,undefined);
  transport.resolve({arkTxid:'cc'.repeat(32),signedCheckpointTxs:[]});
  await assert.rejects(handle.settled(),/closed/);
  assert.equal((wallet as any)._contractManager,undefined,'real updateDbAfterOffchainTx must not recreate a watcher');
  await assert.rejects(wallet.getContractManager(),/closed/);
 }finally{transport.resolve({arkTxid:'cc'.repeat(32),signedCheckpointTxs:[]});await wallet.dispose();}
});

test('native entrypoints reject shield reservations and the unknown self-send output phase before reaching the SDK',async t=>{
 const wallet=await open(),input=coin(),sameTxid={...input,vout:1};let submitted=0;
 for(const name of ['send','settle','sendSelectedVtxosToSelf'] as const)t.mock.method(Wallet.prototype,name,async()=>{submitted++;return 'native';});
 const attempts=(selected:typeof input)=>[
  ()=>wallet.send({recipients:[{address:POOL_ADDRESS,amount:330}],selectedVtxos:[selected] as never}),
  ()=>wallet.settle({inputs:[selected] as never,outputs:[]}),
  ()=>wallet.sendSelectedVtxosToSelf([selected] as never),
 ];
 try{
  (wallet as any).used.add(`${input.txid}:0`);
  for(const attempt of attempts(input))await assert.rejects(attempt(),/reserved/i);
  (wallet as any).usedTxids.add(input.txid);
  for(const attempt of attempts(sameTxid))await assert.rejects(attempt(),/reserved/i);
  (wallet as any).used.clear();(wallet as any).usedTxids.clear();(wallet as any).selfSending=true;
  for(const attempt of attempts(input))await assert.rejects(attempt(),/prepar/i);
  (wallet as any).selfSending=false;await wallet.dispose();
  for(const attempt of attempts(input))await assert.rejects(attempt(),/closed/i);
  assert.equal(submitted,0);
 }finally{await wallet.dispose();}
});

test('generic native selection excludes shield inputs and output txids while discovery still sees them',async t=>{
 const wallet=await open(),input=coin(),output=coin('bb'.repeat(32)),other=coin('cc'.repeat(32)),proof=deferred<void>();
 readyDeposit(wallet);wallet.prover={prove:async()=>{await proof.promise;throw new Error('proof cancelled');}};
 const filters:unknown[]=[];
 t.mock.method(Wallet.prototype,'getSpendableVtxos',async(filter:unknown)=>{filters.push(filter);return [input,output,other] as never;});
 const handle=(await wallet.shield([input]))!,finished=assert.rejects(handle.settled(),/proof cancelled/);
 try{
  (wallet as any).usedTxids.add(output.txid);
  const filter={genericallySpendableOnly:true,requireSynced:true,maxSyncAgeMs:5};
  assert.deepEqual(await wallet.getSpendableVtxos(filter),[other]);assert.equal(filters.at(-1),filter);
  assert.deepEqual(await wallet.getSpendableVtxos(),[input,output,other]);
  assert.deepEqual(await wallet.getSpendableVtxos({genericallySpendableOnly:false}),[input,output,other]);
 }finally{proof.resolve();await finished;await wallet.dispose();}
});

test('wallet coin expiry excludes payouts and each application reservation',async()=>{
 const wallet=await open(),now=1_000_000;
 const due=(byte:string,value:number)=>({...coin(byte.repeat(32),value),expiresAt:now+1});
 const pending=due('aa',1000),used=due('bb',2000),selfSend=due('cc',4000),payout=due('dd',8000);
 const coins=[pending,{...pending,vout:1,value:520},used,{...used,vout:1,value:530},selfSend,{...selfSend,vout:1},payout];
 try{
  (wallet as any).pendingOutpoints=()=>new Set([`${pending.txid}:0`]);
  (wallet as any).used.add(`${used.txid}:0`);
  (wallet as any).usedTxids.add(selfSend.txid);
  wallet.account.txids.add(payout.txid);
  assert.deepEqual(wallet.coinExpiry(coins,now),{expiring:1050,pastExpiry:0,swept:0,soonestExpiry:now+1});
 }finally{await wallet.dispose();}
});

test('wallet coin expiry leaves the summary empty while its reservation journal cannot be read',async()=>{
 const wallet=await open(),now=1_000_000;
 const coins=[{...coin('aa'.repeat(32),1000),expiresAt:now+1}];
 let unavailable=true;
 try{
  (wallet as any).pendingOutpoints=()=>{
   if(unavailable)throw new Error('The payment journal cannot be read.');
   return new Set();
  };
  assert.deepEqual(wallet.coinExpiry(coins,now),{expiring:0,pastExpiry:0,swept:0});
  unavailable=false;
  assert.deepEqual(wallet.coinExpiry(coins,now),{expiring:1000,pastExpiry:0,swept:0,soonestExpiry:now+1});
 }finally{await wallet.dispose();}
});

test('overlapping native operations block shielding across coin lookup and keep the guard until both finish',async t=>{
 const wallet=await open(),input=coin(),lookup=deferred<ReturnType<typeof coin>[]>(),sent=deferred<string>(),settled=deferred<string>();
 readyDeposit(wallet);wallet.prover={prove:async()=>{throw new Error('unexpected shield');}};
 let sendArgs:unknown,settleArgs:unknown,coinReads=0;
 wallet.coins=async()=>{coinReads++;return lookup.promise;};
 t.mock.method(Wallet.prototype,'send',async(...args:unknown[])=>{sendArgs=args;return sent.promise;});
 t.mock.method(Wallet.prototype,'settle',async(...args:unknown[])=>{settleArgs=args;return settled.promise;});
 const earlier=wallet.shield(),recipient={address:POOL_ADDRESS,amount:330},callback=()=>{};
 const sending=wallet.send(recipient),settling=wallet.settle(undefined,callback);
 try{
  lookup.resolve([input]);assert.equal(await earlier,undefined,'coin reads begun first must recheck native activity');
  assert.equal(await wallet.shield([input]),undefined);assert.equal(await wallet.renew(),undefined);assert.equal(coinReads,1);
  sent.resolve('sent');assert.equal(await sending,'sent');assert.equal(await wallet.shield([input]),undefined);
  settled.resolve('settled');assert.equal(await settling,'settled');
  assert.deepEqual(sendArgs,[recipient]);assert.deepEqual(settleArgs,[undefined,callback]);
  const handle=await wallet.shield([input]);assert.ok(handle);await assert.rejects(handle.settled(),/unexpected shield/);
 }finally{lookup.resolve([]);sent.resolve('sent');settled.resolve('settled');await Promise.all([sending,settling]);await wallet.dispose();}
});

for(const method of ['shield','renew'] as const)for(const timing of ['before','after'] as const){
 test(`${method} reports busy once ${timing} reading coins`,async t=>{
  const wallet=await open(),lookup=deferred<ArkCoin[]>(),sent=deferred<string>(),skips:string[]=[];
  let reads=0;
  wallet.coins=async()=>{reads++;return lookup.promise;};
  t.mock.method(Wallet.prototype,'send',async()=>sent.promise);
  const skipped=(reason:string)=>{skips.push(reason);};
  const start=()=>method==='shield'?wallet.shield(undefined,skipped):wallet.renew(undefined,skipped);
  const earlier=timing==='after'?start():undefined;
  const sending=wallet.send({address:POOL_ADDRESS,amount:330});
  try{
   const attempt=earlier??start();
   lookup.resolve([{...coin(),...(method==='renew'?{expiresAt:Date.now()}: {})}]);
   assert.deepEqual([await attempt,reads,skips],[undefined,timing==='after'?1:0,['busy']]);
  }finally{lookup.resolve([]);sent.resolve('sent');await sending;await wallet.dispose();}
 });
}

const shieldReasons=[
 ['explicit empty input','nothing-to-shield'],['empty coin discovery','nothing-to-shield'],['automatic payouts','nothing-to-shield'],
 ['held outpoint','already-moving'],['held transaction','already-moving'],['pending outpoint','already-moving'],
 ['expiring payout','near-expiry'],['already-expired payout','near-expiry'],['small payout','below-minimum'],
 ['unlisted asset','unlisted-asset'],['two listed assets','mixed-assets'],
] as const;
for(const [input,reason] of shieldReasons){
 test(`shield reports ${reason} once for ${input}`,async()=>{
  const wallet=await open(),skips:string[]=[];
  const candidate:ArkCoin=coin(),otherAsset='bb'.repeat(32);
  let coins:ArkCoin[]|undefined=[candidate];
  try{
   switch(input){
   case 'explicit empty input':coins=[];break;
   case 'empty coin discovery':coins=undefined;wallet.coins=async()=>[];break;
   case 'automatic payouts':coins=undefined;wallet.account.txids.add(candidate.txid);wallet.coins=async()=>[candidate];break;
   case 'held outpoint':(wallet as any).used.add(`${candidate.txid}:${candidate.vout}`);break;
   case 'held transaction':(wallet as any).usedTxids.add(candidate.txid);break;
   case 'pending outpoint':(wallet as any).pendingOutpoints=()=>new Set([`${candidate.txid}:${candidate.vout}`]);break;
   case 'expiring payout':wallet.account.txids.add(candidate.txid);candidate.expiresAt=Date.now()+24*3600_000;break;
   case 'already-expired payout':wallet.account.txids.add(candidate.txid);candidate.expiresAt=Date.now()-24*3600_000;candidate.swept=true;break;
   case 'small payout':wallet.account.txids.add(candidate.txid);candidate.value=329;break;
   case 'unlisted asset':candidate.assets=[{assetId:TOKEN,amount:1n}];break;
   case 'two listed assets':
    wallet.pool.status.pool!.reserves={[TOKEN]:'10',[otherAsset]:'10'};
    candidate.assets=[{assetId:TOKEN,amount:1n},{assetId:otherAsset,amount:1n}];
    break;
   }
   const result=await wallet.shield(coins,value=>{skips.push(value);});
   assert.deepEqual([result,skips],[undefined,[reason]]);
  }finally{await wallet.dispose();}
 });
}

test('shield forwards its coins, payout setting and skip callback to the public planner',async()=>{
 const wallet=await open(),explicit=[coin(undefined,329)],discovered=[coin(undefined,328)];
 const calls:unknown[][]=[],skips:string[]=[];
 const skipped=(reason:string)=>{skips.push(reason);};
 wallet.coins=async()=>discovered;
 wallet.planFor=(coins,skipPayouts,report?:(reason:'near-expiry')=>void)=>{
  calls.push([coins,skipPayouts,report&&report===skipped]);
  report?.('near-expiry');
  return undefined;
 };
 try{
  assert.equal(await wallet.shield(explicit,skipped),undefined);
  assert.equal(await wallet.shield(undefined,skipped),undefined);
  assert.equal(await wallet.shield(explicit),undefined);
  assert.deepEqual(calls,[[explicit,false,true],[discovered,true,true],[explicit,false,undefined]]);
  assert.deepEqual(skips,['near-expiry','near-expiry']);
 }finally{await wallet.dispose();}
});

test('each native entrypoint releases its guard on failure and forwards explicit arguments unchanged',async t=>{
 const wallet=await open(),input=coin(),now={type:'height',value:1} as never;
 const send:SendParams={recipients:[{address:POOL_ADDRESS,amount:330}],selectedVtxos:[input] as never};
 const settle={inputs:[input] as never,outputs:[]};
 const cases:[keyof Wallet,unknown[],()=>Promise<string>][]=[
  ['send',[send],()=>wallet.send(send)],['settle',[settle],()=>wallet.settle(settle)],
  ['sendSelectedVtxosToSelf',[[input],now],()=>wallet.sendSelectedVtxosToSelf([input] as never,now)],
 ];
 try{
  for(const [name,args,run] of cases){
   const stub=t.mock.method(Wallet.prototype,name as 'send',async(...received:unknown[])=>{assert.deepEqual(received,args);throw new Error('native failed');});
   await assert.rejects(run(),/native failed/);assert.equal((wallet as any).nativeOperations,0);stub.mock.restore();
  }
 }finally{await wallet.dispose();}
});

test('listing captures its pool, persists the transaction and refuses missing or closed pools before sending',async t=>{
 const repository=new InMemoryShieldedNoteRepository(),wallet=await open({repository}),sent=deferred<string>();let sends=0,request:unknown;
 t.mock.method(Wallet.prototype,'send',async(...args:unknown[])=>{sends++;request=args[0];return sent.promise;});
 try{
  const listing=wallet.listAsset(TOKEN);wallet.pool.status={phase:'starting',message:'restart'};
  sent.resolve('listed');assert.equal(await listing,'listed');
  assert.deepEqual(request,{recipients:[{address:POOL_ADDRESS,amount:330,assets:[{assetId:TOKEN,amount:1n}]}]});
  assert.deepEqual((await repository.getAccount(TOKEN))!.listings,['listed']);
  await assert.rejects(wallet.listAsset(TOKEN),/pool.*not available/i);
  await wallet.dispose();await assert.rejects(wallet.listAsset(TOKEN),/closed/);assert.equal(sends,1);
 }finally{sent.resolve('listed');await wallet.dispose();}
});

test('Ramps refuses an exit input reserved by shielding while it awaits a change address',async t=>{
 const wallet=await open(),input=coin('aa'.repeat(32),1000),entered=deferred<void>(),change=deferred<string>(),proof=deferred<void>();
 readyDeposit(wallet);wallet.prover={prove:async()=>{await proof.promise;throw new Error('proof cancelled');}};
 t.mock.method(Wallet.prototype,'getSpendableVtxos',async()=>[input] as never);
 t.mock.method(wallet,'getAddress',async()=>{entered.resolve();return change.promise;});
 let settled=0;t.mock.method(Wallet.prototype,'settle',async()=>{settled++;return 'exit';});
 const destinationAddress=bech32.encode('tb',[0,...bech32.toWords(new Uint8Array(20).fill(1))]);
 const exiting=new Ramps(wallet).offboardExact({destinationAddress,amount:400n,feeInfo:{intentFee:{},txFeeRate:'0'}});
 const refused=assert.rejects(exiting,/reserved/i);
 let handle:ShieldedPaymentHandle|undefined;
 try{
  await entered.promise;handle=await wallet.shield([input]);assert.ok(handle);
  change.resolve(POOL_ADDRESS);await refused;assert.equal(settled,0);
 }finally{change.resolve(POOL_ADDRESS);proof.resolve();if(handle)await assert.rejects(handle.settled(),/proof cancelled/);await wallet.dispose();}
});

async function fundPrivate(wallet:ShieldedWallet,notes:{amount:bigint;asset?:bigint}[]){
 const deposits=await Promise.all(notes.map(n=>wallet.account.spend({deposit:n.amount,asset:n.asset},wallet.self))),pool=epochPool(hash,EPOCH_LEN);
 await wallet.account.apply(pool.land('spend',deposits.map(posted)));
 return pool;
}
const recipient=shieldedKeysOf(hash,'22'.repeat(32));

test('a two-leg link pays privately when the pool covers it, on its Arkade leg when only that balance can, and says why when neither can',async()=>{
 const wallet=await open(),decoded=ArkAddress.decode(POOL_ADDRESS),elsewhere=new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(7),decoded.hrp).encode();
 const link=payTarget(`bitcoin:?ark=${elsewhere}&shielded=${wallet.shieldedAddress()}&amount=0.000005`).to,target=()=>sendTarget(undefined,link,500n,wallet.maxPrivatePayment());
 const route=()=>wallet.router().route({raw:target(),amount:500});
 try{
  await assert.rejects(route(),{message:'No single note in the pool covers this amount, and your Arkade balance holds only 0 sats.'});
  wallet.getSpendableVtxos=async()=>[{value:500}] as never;
  assert.deepEqual([target(),(await route()).railId],[elsewhere,'ark'],'the payee and rail a scanned link got on main');
  await fundPrivate(wallet,[{amount:500n}]);
  assert.deepEqual([target(),(await route()).railId],[link,'shielded']);
 }finally{await wallet.dispose();}
});

test('a two-leg link with an on-chain path pays its shielded or Arkade leg, never the path',async()=>{
 const wallet=await open(),decoded=ArkAddress.decode(POOL_ADDRESS),elsewhere=new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(7),decoded.hrp).encode(),onchain='tb1qmt3ue2senlg6ddgmr76hwsk0rdvdk4rgeaen7l';
 const link=payTarget(`bitcoin:${onchain}?ark=${elsewhere}&shielded=${wallet.shieldedAddress()}&amount=0.000005`).to,paid:unknown[][]=[],sent:unknown[]=[];
 wallet.pay=(async(...args:unknown[])=>{paid.push(args);return {id:'h'};}) as never;wallet.send=(async(params:unknown)=>{sent.push(params);return 'ab'.repeat(32);}) as never;
 const pay=async()=>{const quote=await wallet.router().route({raw:sendTarget(undefined,link,500n,wallet.maxPrivatePayment()),amount:500});await (await quote.send() as {settled?:()=>Promise<unknown>}).settled?.();return quote.railId;};
 try{
  assert.equal(link,`bitcoin:${onchain}?ark=${elsewhere}&shielded=${wallet.shieldedAddress()}&amount=0.000005`);
  wallet.getSpendableVtxos=async()=>[{value:500}] as never;
  assert.deepEqual([await pay(),sent],['ark',[{address:elsewhere,amount:500}]],'the pool cannot cover it, so the Arkade leg pays');
  await fundPrivate(wallet,[{amount:500n}]);
  assert.deepEqual([await pay(),paid],['shielded',[[wallet.shieldedAddress(),500n,undefined]]]);
  assert.ok(![...paid.flat(),...sent.map(s=>(s as {address:string}).address)].includes(onchain));
 }finally{await wallet.dispose();}
});

test('a Lightning payout keeps the pool\'s own deposit floor plus ten minutes for proving and the batch',()=>{
 const floor=/DEPOSIT_FLOOR_MS=(\d+)\*3600_000[,;]/.exec(readFileSync(new URL('../src/rollup/service.ts',import.meta.url),'utf8'));
 assert.ok(floor,'service.ts still names DEPOSIT_FLOOR_MS in hours');
 assert.equal(PAYOUT_FLOOR_MS,Number(floor[1])*3600_000+10*60_000);
});

test('an Arkade payment the pool leaves to the public rail is refused at quote time when the Arkade balance is short',async()=>{
 const wallet=await open(),decoded=ArkAddress.decode(POOL_ADDRESS),elsewhere=new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(7),decoded.hrp).encode();
 try{
  await assert.rejects(wallet.router().route({raw:elsewhere,amount:8000}),{message:'No single note in the pool covers this amount, and your Arkade balance holds only 0 sats.'});
  await fundPrivate(wallet,[{amount:500n}]);
  await assert.rejects(wallet.router().route({raw:POOL_ADDRESS,amount:500}),{message:'Your Arkade balance holds only 0 sats.'});
  wallet.getSpendableVtxos=async()=>[{value:300},{value:200}] as never;
  assert.equal((await wallet.router().route({raw:POOL_ADDRESS,amount:500})).railId,'ark');
  await assert.rejects(wallet.router().route({raw:POOL_ADDRESS,amount:501}),{message:'No single note in the pool covers this amount, and your Arkade balance holds only 500 sats.'});
  wallet.getSpendableVtxos=async()=>[] as never;
  await assert.rejects(wallet.router().route({raw:POOL_ADDRESS,amount:329}),{message:POOL_FLOOR_LINE},'below the pool minimum, not a missing note');
  wallet.notes.inFlight.add(wallet.account.notes().find(n=>n.amount===500n)!.nullifier);
  await assert.rejects(wallet.router().route({raw:POOL_ADDRESS,amount:500}),{message:HELD_NOTES},'a note that would cover it is held by an earlier payment');
 }finally{await wallet.dispose();}
});

test('an unchecked wallet hears the pool\'s own check, and still pays from its Arkade balance when that can',async()=>{
 const {wallet}=await offlineWallet(),decoded=ArkAddress.decode(POOL_ADDRESS);
 const elsewhere=new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(7),decoded.hrp).encode();
 try{
  assert.equal(wallet.unchecked,true);
  await assert.rejects(wallet.router().route({raw:elsewhere,amount:8000}),{message:UNCHECKED_NOTES},'not a missing note: the saved snapshot is only unchecked');
  wallet.getSpendableVtxos=async()=>[{value:8000}] as never;
  assert.equal((await wallet.router().route({raw:elsewhere,amount:8000})).railId,'ark');
 }finally{await wallet.dispose();}
});

test('existing and new routers keep the original pool excluded after status loses or changes its address',async()=>{
 const wallet=await open(),router=wallet.router(),decoded=ArkAddress.decode(POOL_ADDRESS);
 const elsewhere=new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(7),decoded.hrp).encode();
 try{
  await fundPrivate(wallet,[{amount:500n}]);wallet.getSpendableVtxos=async()=>[{value:500}] as never;
  assert.equal(wallet.canWithdraw(500n),true);
  assert.equal((await router.route({raw:POOL_ADDRESS,amount:500})).railId,'ark');
  for(const latest of [{phase:'starting',message:'restart'} as RollupPoolStatus,{...status(1),pool:{...status(1).pool!,address:elsewhere}}]){
   wallet.pool.status=latest;
   for(const current of [router,wallet.router()]){
    for(const raw of [POOL_ADDRESS,POOL_ADDRESS.toUpperCase(),`bitcoin:?ark=${POOL_ADDRESS}`])
     assert.equal((await current.route({raw,amount:500})).railId,'ark');
    assert.equal((await current.route({raw:elsewhere,amount:500})).railId,'shielded-withdraw');
   }
  }
 }finally{await wallet.dispose();}
});

test('the router sends a Bitcoin address out of the pool when one note covers it, and refuses without a fresh key',async()=>{
 const wallet=await open(),raw=bech32.encode('tb',[0,...bech32.toWords(new Uint8Array(20).fill(1))]);
 try{
  await fundPrivate(wallet,[{amount:500n}]);
  await assert.rejects(wallet.router().route({raw,amount:500}),/needs the recoverable companion wallet/,'no companion, no exit: never the funding address');
  wallet.swaps=exitPayouts().swaps;
  assert.equal((await wallet.router().route({raw,amount:500})).railId,'shielded-exit');
 }finally{await wallet.dispose();}
});

test('pay and withdraw announce handles before a shortfall fails at the note selection step',async()=>{
 const wallet=await open(),announced:ShieldedPaymentHandle[]=[];
 wallet.onAction(h=>{announced.push(h);assert.equal(h.stepState().current,0);});
 try{
  for(const run of [()=>wallet.pay(recipient.address,500n),()=>wallet.withdraw(POOL_ADDRESS,500n),()=>wallet.withdraw(POOL_ADDRESS,1n,{asset:TOKEN})]){
   const handle=await run();assert.equal(announced.at(-1),handle);
   await assert.rejects(handle.settled(),/No (three|single) note/);
   assert.equal(handle.status,'failed');assert.equal(handle.stepState().current,0);assert.match(handle.stepState().error!,/No (three|single) note/);
  }
  assert.equal(wallet.inFlight.size,0);
 }finally{await wallet.dispose();}
});

test('a joined payment holds both inputs against a queued payment and records one recipient output',async()=>{
 const repository=new InMemoryShieldedNoteRepository(),wallet=await open({repository}),proof=deferred<void>(),started=deferred<EpochBuiltSpend>();
 let published:RollupEpochRecord|undefined;
 wallet.prover={joinReady:()=>true,prove:async(built,circuit)=>{assert.equal(circuit,'join');started.resolve(built);await proof.promise;return {pi_a:[],pi_b:[],pi_c:[]};}};
 wallet.api=(async(path:string)=>{
  if(path==='/spends')return {};
  if(path.startsWith('/spends/'))return {status:'included',txid:'ef'.repeat(32)};
  const batches=published?[published]:[];published=undefined;
  return {total:2,batches};
 }) as never;
 try{
  const pool=await fundPrivate(wallet,[{amount:400n},{amount:500n}]);
  assert.equal(wallet.maxPrivatePayment(),900n);assert.equal(wallet.canWithdraw(400n),true);
  const first=await wallet.pay(recipient.address,800n),built=await started.promise;
  assert.equal(wallet.inFlight.size,2);assert.deepEqual(new Set(built.witness.slot.nullifiers),wallet.inFlight);
  assert.equal(wallet.maxPrivatePayment(),0n);assert.equal(wallet.canWithdraw(330n),false);
  const second=await wallet.pay(recipient.address,300n);await assert.rejects(second.settled(),/notes are held by an earlier payment/);
  assert.equal(wallet.inFlight.size,2,'the rejected second action must not release the first action inputs');
  const stored=(await repository.getAccount(TOKEN))!,[firstNf,secondNf]=built.witness.slot.nullifiers;
  assert.deepEqual(Object.keys(stored.sent),[String(firstNf)]);assert.equal(wallet.sentOf(secondNf!),undefined);
  const sent=stored.sent[String(firstNf)]!;assert.equal(sent.to,recipient.address);assert.equal(sent.note!.amount,'800');
  assert.equal(noteOf(hash,ROLLUP_DOMAIN,BigInt(sent.note!.amount),BigInt(sent.note!.asset),recipient.self.owner,BigInt(sent.note!.rho)),built.witness.slot.commitments[0]);
  published=pool.land('join',[posted(built)]);proof.resolve();await first.settled();await flush();
  assert.equal(wallet.inFlight.size,0);assert.equal(wallet.shieldedBalance(),100n);assert.equal(wallet.shieldedHistory().at(-1)!.slots.length,1);
  assert.equal(wallet.shieldedHistory().at(-1)!.spent.length,2);
 }finally{proof.resolve();await wallet.dispose();}
});

test('private action reservations release only after a safe outcome',async()=>{
 for(const action of ['pay','withdraw','withdraw-btc'] as const)for(const outcome of ['proof','post','poll','signing','dropped','included-sync'] as const){
  const wallet=await open();let posts=0;
  try{
   await fundPrivate(wallet,action==='pay'?[{amount:400n},{amount:500n}]:action==='withdraw'?[{amount:40n,asset:assetFieldOfId(TOKEN)},{amount:500n}]:[{amount:500n}]);
   wallet.prover={joinReady:()=>true,prove:async()=>{if(outcome==='proof')throw new Error('proof');return {pi_a:[],pi_b:[],pi_c:[]};}};
   wallet.api=(async(path:string,body?:{program?:string;asset?:string;publics:string[];slot:{groupSize:number}})=>{
    if(path==='/spends'){
     if(action!=='pay'){
      assert.equal(body!.program,'e2d99617ad6f0911ce658123284c11e2dbf2ed7eaa3b7b5eb9804173c674016e');
      assert.equal(body!.asset,action==='withdraw'&&posts===0?TOKEN:undefined);
      assert.equal(body!.publics[4],action==='withdraw'?(posts===0?'40':'400'):'400');
      assert.equal(body!.slot.groupSize,action==='withdraw'?2:0);
     }
     posts++;if(outcome==='post')throw new Error('post');return {};
    }
    if(path.startsWith('/spends/')){
     if(outcome==='poll')throw new Error('poll');
     return outcome==='signing'?{status:'signing',arkTx:'unexpected'}:{status:outcome==='dropped'?'dropped':'included',reason:'dropped'};
    }
    throw new Error('included-sync');
   }) as never;
   const handle=await (action==='pay'?wallet.pay(recipient.address,800n):action==='withdraw'?wallet.withdraw(POOL_ADDRESS,40n,{asset:TOKEN,sats:400n}):wallet.withdraw(POOL_ADDRESS,400n));
   if(outcome==='included-sync')await handle.settled();else await assert.rejects(handle.settled(),outcome==='signing'?/no deposit coin/:new RegExp(outcome));await flush();
   const safe=outcome==='proof'||outcome==='dropped';
   assert.equal(wallet.inFlight.size,safe?0:action==='withdraw-btc'?1:2,`${action}: ${outcome}`);
   assert.equal(action==='pay'?wallet.maxPrivatePayment():action==='withdraw'?wallet.canWithdraw(40n,{asset:TOKEN}):wallet.canWithdraw(400n),action==='pay'?(safe?900n:0n):safe);
  }finally{await wallet.dispose();}
 }
});

test('every pre-admission refusal releases its notes, and a double-spend refusal keeps them',async()=>{
 const refused=(message:string,o:{status?:number;code?:string;cause?:unknown;transient?:boolean})=>Object.assign(new Error(message),o),sealed=(code:string)=>refused('The pool did not answer.',{transient:true,cause:refused(code,{code})});
 const refusals=[...[...REFUSED_CODES].filter(code=>code!=='stale-anchor'&&code!=='fee-missing').map(code=>refused(code,{status:400,code})),refused('Malformed epoch slot.',{status:400}),refused('Too many requests from this address; try again in a minute.',{status:429,code:'admission-rate-limit',transient:true}),sealed('unavailable'),sealed('too-large')];
 for(const refusal of [...refusals,refused('The note is already spent or pending.',{status:400,code:'double-spend'})]){
  const wallet=await open();
  try{
   await fundPrivate(wallet,[{amount:500n}]);
   wallet.api=(async(path:string)=>{if(path==='/spends')throw refusal;throw new Error('nothing was admitted to read');}) as never;
   await assert.rejects((await wallet.withdraw(POOL_ADDRESS,400n)).settled(),error=>(error as Error).message===refusal.message);await flush();
   assert.equal(wallet.inFlight.size,(refusal as {code?:string}).code==='double-spend'?1:0,refusal.message);
  }finally{await wallet.dispose();}
 }
 const wallet=await open();let posts=0;
 try{
  await fundPrivate(wallet,[{amount:500n}]);
  const [note]=wallet.account.notes();Object.defineProperty(wallet,'recovering',{get:()=>[note]});wallet.account.recover=async()=>fakeSpend();
  wallet.api=(async(path:string)=>{if(path==='/spends'){posts++;throw refused('recover-unarchived',{status:400,code:'recover-unarchived'});}throw new Error(path);}) as never;
  await (wallet as any).recoverNotes();await flush();await (wallet as any).recoverNotes();await flush();
  assert.equal(posts,2,'a refused recovery is picked again');
 }finally{await wallet.dispose();}
});

let directOrigins=0;
const realNow=performance.now.bind(performance),monoOf=new WeakMap<TestContext,{seen:{monoBehind:number}}>();
/** A funded wallet on a real default-mode poolApiOf: `post` answers each attempt at POST /spends (undefined: its answer is lost), `read` each GET of that id. */
async function directPool(t:TestContext,post:(attempt:number)=>Promise<Response|undefined>|Response|undefined,read:(round:number,land:()=>string)=>Response|Promise<Response>,mode?:'native'|'sealed'){
 const wallet=await open();clearTimeout((wallet as any).timer);
 const pool=await fundPrivate(wallet,[{amount:500n}]),up=fetcherOf(pool.api as PoolApi),seen={posts:0,reads:0,signs:0,postedAt:0,ids:new Set<string>(),read:new Set<string>(),searches:[] as string[],down:false,monoBehind:0,instance:undefined as string|undefined,onBatches:undefined as (()=>void)|undefined,signWith:(()=>Response.json({})) as (sign:number)=>Response|undefined,body:undefined as EpochSpendBody|undefined};
 const land=()=>{pool.land('spend',[fromBody(seen.body!)]);return pool.records.at(-1)!.txid!;};
 const raw=(async(url:string,init?:RequestInit)=>{
  const {pathname,search}=new URL(url),path=pathname.replace('/api/rollup','');
  if(path==='/spends'){seen.body=JSON.parse(String(init!.body));seen.ids.add(seen.body!.id);const answer=await post(++seen.posts);seen.postedAt=Date.now();if(!answer)throw new TypeError('Failed to fetch');return answer;}
  if(path.endsWith('/sign')){const answer=seen.signWith(++seen.signs);if(!answer)throw new TypeError('Failed to fetch');return answer;}
  if(path===`/spends/${seen.body?.id}`){seen.read.add(seen.body!.id);seen.searches.push(search);return read(++seen.reads,land);}
  if(path.startsWith('/batches'))seen.onBatches?.();
  if(seen.down&&path.startsWith('/batches'))throw new TypeError('Failed to fetch');
  if(seen.instance&&path==='/status'){const status=await (await up(path)).json();status.pool.instance=seen.instance;return Response.json(status);}
  return up(path+search);
 }) as typeof fetch;
 wallet.api=poolApiOf(`https://direct-${++directOrigins}.test`,mode?markPrivateFetch(mode==='sealed'?markSealedFetch(raw):raw):raw);if(mode==='sealed')(wallet as any).sealedTransport=true;
 t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
 // The monotonic clock follows the mocked one, `monoBehind` behind it, so a test can step the two apart.
 // One mock per test: a second t.mock.method on the same method outlives the test and carries the first into every later one.
 let clock=monoOf.get(t);if(clock)clock.seen=seen;else{const own={seen};clock=own;monoOf.set(t,own);t.mock.method(performance,'now',()=>Date.now()-own.seen.monoBehind);}
 // Note encryption runs on the threadpool, so a busy machine can spend ticks before the work it waits for exists: only real time bounds the wait.
 const until=async(done:()=>boolean,ms=60_000)=>{const began=realNow();for(let at=0;;at+=1000){for(let i=0;i<8;i++)await setImmediate();if(done())return;if(at>=ms&&realNow()-began>30_000)throw new Error('never happened');t.mock.timers.tick(1000);}};
 return {wallet,seen,until,pool};
}
const settledOf=(handle:ShieldedPaymentHandle)=>handle.settled().then(()=>undefined,(error:Error)=>error);
const unknownSpend=()=>Response.json({error:'Unknown spend; it may have expired or the server restarted.'},{status:404});
const OPENING='0a0b0c0d0e0f1011',RESTARTED='1112131415161718';
/** A 404 from the pool opening `instance`; none names no opening, as an older pool does. */
const unknownTo=(instance?:string)=>()=>Response.json({error:'Unknown spend; it may have expired or the server restarted.',...(instance?{instance}:{})},{status:404});
const opened=(wallet:ShieldedWallet,instance:string)=>{wallet.pool={...wallet.pool,status:{...wallet.pool.status,phase:'ready',pool:{...wallet.pool.status.pool!,instance}}};};

test('a resent spend POST answered "Duplicate rollup spend id." is polled by its id, so a landed payment never reads as failed',async t=>{
 let landed=false;const {wallet,seen,until}=await directPool(t,attempt=>attempt===1?undefined:Response.json({error:'Duplicate rollup spend id.'},{status:400}),(_,land)=>Response.json(landed?{status:'included',txid:land()}:{status:'pending'}));
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>seen.reads>=1||handle.status!=='pending');
  assert.deepEqual([seen.posts,handle.status,wallet.inFlight.size],[2,'pending',1]);
  landed=true;
  await until(()=>handle.status!=='pending');
  assert.equal(await done,undefined);await flush();
  assert.deepEqual([seen.posts,wallet.inFlight.size,wallet.shieldedHistory().at(-1)!.kind],[2,0,'withdraw']);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a spend POST whose every attempt fails is resolved by its id',async t=>{
 const {wallet,seen,until}=await directPool(t,()=>undefined,(_,land)=>Response.json({status:'included',txid:land()}));
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>handle.status!=='pending');
  assert.deepEqual([await done,seen.posts,seen.reads],[undefined,5,1]);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a spend POST the opening it was posted to never saw reads as pending for the grace, then as not sent, and only then releases',async t=>{
 {
  const {wallet,seen,until}=await directPool(t,()=>undefined,unknownTo(OPENING));opened(wallet,OPENING);
  try{
   const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
   await until(()=>seen.posts===5);const ended=seen.postedAt;
   await until(()=>Date.now()-ended>=NATIVE_GRACE_MS-1000||handle.status!=='pending',NATIVE_GRACE_MS);
   assert.deepEqual([handle.status,wallet.inFlight.size],['pending',1]);
   await until(()=>handle.status!=='pending',10_000);await flush();
   assert.deepEqual([(await done)?.message,wallet.inFlight.size],['The pool never received this, so nothing was sent.',0]);
   assert.ok(seen.searches.length>1&&seen.searches.every(search=>search==='?wait=20'),seen.searches.join('|'));
  }finally{t.mock.timers.reset();await wallet.dispose();}
 }
 const {wallet,seen,until}=await directPool(t,attempt=>attempt===1?new Promise(resolve=>setTimeout(resolve,TRACKED_MS/2)):undefined,unknownTo(OPENING));opened(wallet,OPENING);
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle),sent=Date.now();
  await until(()=>seen.posts===5,TRACKED_MS);const ended=seen.postedAt;
  await until(()=>Date.now()-ended>NATIVE_GRACE_MS+5000||handle.status!=='pending',NATIVE_GRACE_MS+10_000);
  assert.ok(Date.now()-sent>=TRACKED_MS-NATIVE_GRACE_MS);
  assert.deepEqual([handle.status,wallet.inFlight.size],['pending',1],'past the pool\'s hour a 404 cannot tell never-sent from forgotten');
  await until(()=>handle.status!=='pending',30*60_000);await flush();
  assert.doesNotMatch((await done)!.message,/never received/);assert.equal(wallet.inFlight.size,1);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

const admissionLimit=()=>Response.json({error:'Too many requests from this address; try again in a minute.',code:'admission-rate-limit'},{status:429,headers:{'Retry-After':'1'}});
test('a 404 asked for before the grace ended reads pending, however late it is answered',async t=>{
 let held:ReturnType<typeof deferred<Response>>|undefined;
 // Every read after the held one stays open, so the late answer is the only one the rule is read from.
 const {wallet,seen,until}=await directPool(t,()=>undefined,()=>{const asked=Date.now()-seen.postedAt;if(!held&&seen.posts>0&&asked>NATIVE_GRACE_MS-20_000&&asked<=NATIVE_GRACE_MS){held=deferred<Response>();return held.promise;}return held?new Promise<Response>(()=>{}):unknownTo(OPENING)();});opened(wallet,OPENING);
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>!!held||handle.status!=='pending',NATIVE_GRACE_MS);
  await until(()=>Date.now()-seen.postedAt>NATIVE_GRACE_MS+2000);
  held!.resolve(unknownTo(OPENING)());for(let i=0;i<20;i++)await setImmediate();await flush();
  assert.deepEqual([handle.status,wallet.inFlight.size],['pending',1]);
  void done;
 }finally{held?.resolve(unknownTo(OPENING)());t.mock.timers.reset();await wallet.dispose();}
});

test('a 404 past the grace for a spend the pool admitted (202) does not read nothing sent while the spend can still land',async t=>{
 let landIt:(()=>string)|undefined;
 const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),(_,land)=>{landIt??=land;return unknownSpend();});
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>handle.status!=='pending'||seen.posts>0&&Date.now()-seen.postedAt>NATIVE_GRACE_MS+60_000,NATIVE_GRACE_MS+70_000);await flush();
  const early=handle.status==='pending'?undefined:(await done)?.message;
  assert.deepEqual([early,wallet.inFlight.size],[undefined,1],'an admitted spend whose record the pool lost may be in a batch the pool has not resolved: it stays pending, its note held');
  landIt!();
  await until(()=>handle.status!=='pending',NATIVE_GRACE_MS);await flush();
  assert.deepEqual([await done,wallet.inFlight.size],[undefined,0]);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a 404 from another opening than the one before the POST reads pending, then included once the account shows the spend',async t=>{
 let landNow=false,landed=false;
 const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),(_,land)=>{if(landNow&&!landed){land();landed=true;}return unknownTo(RESTARTED)();});opened(wallet,OPENING);
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>seen.posts>0&&Date.now()-seen.postedAt>NATIVE_GRACE_MS+60_000||handle.status!=='pending',NATIVE_GRACE_MS+70_000);await flush();
  assert.deepEqual([handle.status,wallet.inFlight.size],['pending',1],'a restarted pool cannot vouch for what it never saw');
  landNow=true;await until(()=>handle.status!=='pending');await flush();
  assert.deepEqual([await done,wallet.inFlight.size,wallet.shieldedHistory().at(-1)!.kind],[undefined,0,'withdraw']);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a landed claim whose id a restarted pool no longer knows reads included once the account shows its statement',async t=>{
 const pool=sharedPool(),alice=await open(),bob=await open({secret:'33'.repeat(32)});alice.api=pool.api;
 try{
  await pool.fund(alice,[{amount:500n}]);await (await alice.mintLink(100n)).settled();const [link]=alice.links();
  clearTimeout((bob as any).timer);opened(bob,OPENING);
  let polled=false;
  bob.api=(async(path:string,body?:{id:string})=>{
   if(path==='/spends'){const answer=await pool.api(path,body);await pool.api(`/spends/${body!.id}`);return answer;}
   if(path.startsWith('/spends/')){
    polled=true;
    throw Object.assign(new Error('Unknown spend; it may have expired or the server restarted.'),{status:404,instance:RESTARTED});
   }
   return pool.api(path,body);
  }) as PoolApi;
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});t.mock.method(performance,'now',()=>Date.now());
  const handle=await bob.claimLink(link!.token),done=settledOf(handle),deadline=realNow()+30_000;
  while(!polled&&handle.status==='pending'&&realNow()<deadline)await setImmediate();
  if(polled){
   await setImmediate();
   t.mock.timers.tick(NATIVE_GRACE_MS+1);
  }
  while(handle.status==='pending'&&realNow()<deadline)await setImmediate();
  await flush();
  assert.deepEqual([handle.status==='pending'?'pending':await done,bob.shieldedBalance()],[undefined,100n],'the claim landed, and the account shows its own statement');
 }finally{t.mock.timers.reset();await alice.dispose();await bob.dispose();}
});

test('a 404 from another opening reads pending even when a fresh status read shows the account at the pool count',async t=>{
 const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),unknownTo(RESTARTED));opened(wallet,OPENING);
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n);void settledOf(handle);
  await until(()=>seen.posts>0&&Date.now()-seen.postedAt>=NATIVE_GRACE_MS-10_000,NATIVE_GRACE_MS);
  await (wallet as any).refreshPoolStatus();assert.equal(wallet.pool.status.pool?.batches,wallet.account.batchCount);
  await until(()=>Date.now()-seen.postedAt>NATIVE_GRACE_MS+30_000||handle.status!=='pending',NATIVE_GRACE_MS);await flush();
  assert.deepEqual([handle.status,wallet.inFlight.size],['pending',1],'the account at the pool count is no proof the spend did not land');
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a status that is not ready gives a submit no baseline, so a 404 carrying its marker reads pending',async t=>{
 const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),unknownTo(OPENING));
 opened(wallet,OPENING);wallet.pool={...wallet.pool,status:{...wallet.pool.status,phase:'starting'}};
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n);void settledOf(handle);
  await until(()=>seen.posts>0&&Date.now()-seen.postedAt>NATIVE_GRACE_MS+60_000||handle.status!=='pending',NATIVE_GRACE_MS+70_000);await flush();
  assert.deepEqual([handle.status,wallet.inFlight.size],['pending',1],'a restoring pool may name its opening before it knows every id');
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

const MIN=60_000;
/** A spend posted to the opening its 404s name, with the two clocks stepped apart by `split` once the POST is out; `posted` holds the POST's answer until `split` has run. */
async function splitClocks(t:TestContext,split:(seen:{monoBehind:number})=>void,until:(wall:number)=>boolean,holdPost=false){
 let answer=()=>{};const held=new Promise<void>(r=>{answer=r;});
 const {wallet,seen,until:wait}=await directPool(t,async()=>{if(holdPost)await held;return Response.json({status:'pending'},{status:202});},unknownTo(OPENING));opened(wallet,OPENING);
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n);void settledOf(handle);
  await wait(()=>seen.posts>0);const sent=Date.now();split(seen);answer();
  await wait(()=>until(Date.now()-sent)||handle.status!=='pending',60*MIN);await flush();
  return [handle.status,wallet.inFlight.size];
 }finally{t.mock.timers.reset();await wallet.dispose();}
}
test('a forward step of the wallet wall clock does not skip the grace',async t=>{
 assert.deepEqual(await splitClocks(t,seen=>{t.mock.timers.setTime(Date.now()+16*MIN);seen.monoBehind+=16*MIN;},wall=>wall>16*MIN+30_000),['pending',1],'15 minutes have not passed on the monotonic clock');
});
test('a backward step of the wallet wall clock does not skip the grace on the monotonic clock either',async t=>{
 assert.deepEqual(await splitClocks(t,seen=>{seen.monoBehind-=16*MIN;},wall=>wall>30_000),['pending',1],'15 minutes have not passed on the wall clock');
});
test('a backward step of the wallet wall clock does not stretch the window',async t=>{
 assert.deepEqual(await splitClocks(t,seen=>{seen.monoBehind-=31*MIN;},wall=>wall>20*MIN),['pending',1],'once 15 minutes have passed on the wall clock, 45 have passed on the monotonic one');
});
test('a wallet that slept through its POST does not stretch the window on the monotonic clock',async t=>{
 assert.deepEqual(await splitClocks(t,seen=>{t.mock.timers.setTime(Date.now()+31*MIN);seen.monoBehind+=31*MIN;},wall=>wall>48*MIN,true),['pending',1],'the grace passes only once 45 minutes have passed on the wall clock');
});

test('a 404 the pool cannot vouch for never reads included for another spend of the same note',async t=>{
 const twin=await open(),{wallet,seen,until,pool}=await directPool(t,()=>undefined,unknownTo(RESTARTED));opened(wallet,OPENING);
 try{
  await twin.account.apply(pool.records[0]!);const [note]=twin.account.notes();
  const other=await twin.account.spend({input:note!,withdraw:400n,program:new Uint8Array(32).fill(7)},twin.self);
  const handle=await wallet.withdraw(POOL_ADDRESS,400n);void settledOf(handle);
  await until(()=>seen.posts===5);pool.land('spend',[posted(other)]);
  await until(()=>wallet.shieldedHistory().at(-1)?.kind==='withdraw');
  await until(()=>seen.posts>0&&Date.now()-seen.postedAt>NATIVE_GRACE_MS+60_000||handle.status!=='pending',NATIVE_GRACE_MS+70_000);await flush();
  assert.deepEqual([handle.status,wallet.inFlight.size,wallet.shieldedHistory().at(-1)?.kind],['pending',1,'withdraw'],'the account shows the same note spent by another spend, not by this one');
 }finally{t.mock.timers.reset();await wallet.dispose();await twin.dispose();}
});

test('a history entry without statements, as one loaded from a snapshot, never vouches for a spend',async t=>{
 let landed=false;const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),(_,land)=>{if(!landed){land();landed=true;}return unknownTo(RESTARTED)();});opened(wallet,OPENING);
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n);void settledOf(handle);
  await until(()=>landed);await wallet.sync();for(const entry of wallet.account.history)delete (entry as {statements?:unknown}).statements;
  await until(()=>seen.posts>0&&Date.now()-seen.postedAt>NATIVE_GRACE_MS+60_000||handle.status!=='pending',NATIVE_GRACE_MS+70_000);await flush();
  assert.deepEqual([handle.status,wallet.inFlight.size],['pending',1]);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a 404 reads included as soon as the account shows this spend, before the grace',async t=>{
 let answer=()=>{};const held=new Promise<void>(r=>{answer=r;});
 const {wallet,seen,until,pool}=await directPool(t,async attempt=>{if(attempt===1)await held;return undefined;},unknownTo(RESTARTED));opened(wallet,OPENING);
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>seen.posts>0);pool.land('spend',[fromBody(seen.body!)]);await wallet.sync();answer();
  await until(()=>handle.status!=='pending'||seen.posts>4&&Date.now()-seen.postedAt>2*60_000,NATIVE_GRACE_MS);await flush();
  assert.deepEqual([handle.status==='pending'?'pending':await done,wallet.inFlight.size],[undefined,0],'no grace to wait out once the account shows it');
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a signed deposit whose id reads 404 reads included once the account shows its statement',async t=>{
 let statement=0n,sign!:ReturnType<typeof depositSigning>;
 const {wallet,seen,until,pool}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),round=>round===1?Response.json(sign.signing()):unknownTo(RESTARTED)());
 opened(wallet,OPENING);const real=EpochAccount.prototype.spend.bind(wallet.account);sign=depositSigning(wallet,()=>statement);
 wallet.account.spend=(async(request:Parameters<typeof real>[0],self:Parameters<typeof real>[1])=>{const built=await real(request,self);statement=built.witness.publicSignals[0]!;return built;}) as typeof real;
 try{
  const handle=(await wallet.shield([sign.input]))!,done=settledOf(handle);
  await until(()=>seen.signs===1&&seen.reads>1||handle.status!=='pending');
  pool.land('spend',[fromBody(seen.body!)]);await wallet.sync();
  await until(()=>handle.status!=='pending'||Date.now()-seen.postedAt>2*60_000,NATIVE_GRACE_MS);await flush();
  assert.deepEqual([handle.status==='pending'?'pending':await done,seen.signs],[undefined,1]);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a 404 from a pool that names no opening reads pending while the account does not show the spend',async t=>{
 const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),unknownTo());
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n);void settledOf(handle);
  await until(()=>seen.posts>0&&Date.now()-seen.postedAt>NATIVE_GRACE_MS+60_000||handle.status!=='pending',NATIVE_GRACE_MS+70_000);
  assert.deepEqual([handle.status,wallet.inFlight.size],['pending',1]);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a 404 past the grace for a spend the account shows landed reads included, not nothing sent',async t=>{
 let landed=false;const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),(_,land)=>{if(!landed){land();landed=true;}return unknownSpend();});
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>handle.status!=='pending',NATIVE_GRACE_MS+60_000);await flush();
  assert.deepEqual([await done,wallet.inFlight.size,wallet.shieldedHistory().at(-1)!.kind],[undefined,0,'withdraw']);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a 404 the pool cannot vouch for stays pending while the account cannot show the spend: a failed sync, an offline wallet',async t=>{
 for(const cause of ['sync fails','offline'] as const){
  let landed=false;const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),(_,land)=>{if(!landed){land();landed=true;}return unknownSpend();});
  try{
   const handle=await wallet.withdraw(POOL_ADDRESS,400n);void settledOf(handle);
   await until(()=>seen.reads>0);seen.down=cause==='sync fails';if(cause==='offline')(wallet as any).offline=true;
   await until(()=>Date.now()-seen.postedAt>NATIVE_GRACE_MS+60_000||handle.status!=='pending',NATIVE_GRACE_MS+70_000);
   assert.deepEqual([handle.status,wallet.inFlight.size],['pending',1],cause);
  }finally{t.mock.timers.reset();await wallet.dispose();}
 }
});

test('a submit compares the opening it held before its first POST, never one a status read brought in meanwhile',async t=>{
 for(const [answered,expected] of [[RESTARTED,['pending',1]],[OPENING,['The pool never received this, so nothing was sent.',0]]] as const){
  const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),unknownTo(answered));opened(wallet,OPENING);
  try{
   const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
   await until(()=>seen.reads>0);seen.instance=RESTARTED;await (wallet as any).refreshPoolStatus();assert.equal(wallet.pool.status.pool?.instance,RESTARTED);
   await until(()=>Date.now()-seen.postedAt>NATIVE_GRACE_MS+30_000||handle.status!=='pending',NATIVE_GRACE_MS+40_000);await flush();
   assert.deepEqual([handle.status==='pending'?'pending':(await done)?.message,wallet.inFlight.size],expected,`a 404 from ${answered}`);
  }finally{t.mock.timers.reset();await wallet.dispose();}
 }
});

test('a wallet closed while a 404 past the grace is being decided rejects as closed, concludes nothing and releases nothing',async t=>{
 const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),unknownSpend);
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>seen.posts>0&&Date.now()-seen.postedAt>=NATIVE_GRACE_MS-10_000,NATIVE_GRACE_MS);
  seen.onBatches=()=>{seen.onBatches=undefined;void wallet.dispose();};
  await until(()=>handle.status!=='pending',NATIVE_GRACE_MS);await flush();
  assert.deepEqual([(await done)?.message,wallet.inFlight.size],['The wallet was closed.',1]);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a 404 past the grace for a deposit whose signature was offered stays pending, and its coin stays reserved',async t=>{
 const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),round=>round===1?Response.json(signing):unknownTo(OPENING)());opened(wallet,OPENING);
 const input=coin(),script=hex.decode(POOL_SCRIPT),user=hex.decode('0014'+'bb'.repeat(20));
 const tx=(inputs:{txid:string;script:Uint8Array}[])=>{const x=new Transaction({allowUnknownOutputs:true});for(const i of inputs)x.addInput({txid:i.txid,index:0,witnessUtxo:{script:i.script,amount:1000n}});x.addOutput({script:user,amount:1000n});return x;};
 const head=tx([{txid:'dd'.repeat(32),script}]),mine=tx([{txid:input.txid,script:user}]),ark=tx([{txid:head.id,script},{txid:mine.id,script:user}]);ark.addOutput(batchWitnessOutput([1n]));
 const signing={status:'signing',arkTx:base64.encode(ark.toPSBT()),checkpoints:[base64.encode(head.toPSBT()),base64.encode(mine.toPSBT())],checkpoint:base64.encode(mine.toPSBT()),vin:1};
 readyDeposit(wallet);wallet.account.spend=async()=>{const s=fakeSpend();return {...s,witness:{...s.witness,publicSignals:[1n]}} as never;};
 (wallet as any).identity={sign:async(x:Transaction)=>x};
 try{
  const handle=(await wallet.shield([input]))!;void settledOf(handle);
  await until(()=>seen.posts>0&&Date.now()-seen.postedAt>NATIVE_GRACE_MS+60_000||handle.status!=='pending',NATIVE_GRACE_MS+70_000);
  assert.deepEqual([seen.signs,handle.status,wallet.planFor([input],false)],[1,'pending',undefined]);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('the account shows a landed merge by the nullifiers it spent',async()=>{
 const pool=sharedPool(),wallet=await open();wallet.api=pool.api;wallet.prover={...prover,joinReady:()=>true};
 try{
  await pool.fund(wallet,[{amount:400n},{amount:500n}]);const inputs=wallet.account.notes().map(n=>n.nullifier);
  await (await wallet.merge(BTC_ASSET,1))!.settled();
  assert.equal((wallet as any).landedSpend(inputs)?.status,'included');
 }finally{await wallet.dispose();}
});

/** A deposit wallet whose signing requests spend `input` at vin 1; `rebuilt` adds an output, so the batch is another transaction. */
function depositSigning(wallet:ShieldedWallet,statement:bigint|(()=>bigint)=1n){
 const input=coin(),script=hex.decode(POOL_SCRIPT),user=hex.decode('0014'+'bb'.repeat(20));
 const tx=(inputs:{txid:string;script:Uint8Array}[])=>{const x=new Transaction({allowUnknownOutputs:true});for(const i of inputs)x.addInput({txid:i.txid,index:0,witnessUtxo:{script:i.script,amount:1000n}});x.addOutput({script:user,amount:1000n});return x;};
 const head=tx([{txid:'dd'.repeat(32),script}]),mine=tx([{txid:input.txid,script:user}]);
 const signing=(rebuilt=false)=>{const ark=tx([{txid:head.id,script},{txid:mine.id,script:user}]);ark.addOutput(batchWitnessOutput([typeof statement==='function'?statement():statement]));if(rebuilt)ark.addOutput({script:user,amount:1n});return {status:'signing',arkTx:base64.encode(ark.toPSBT()),checkpoints:[base64.encode(head.toPSBT()),base64.encode(mine.toPSBT())],checkpoint:base64.encode(mine.toPSBT()),vin:1};};
 readyDeposit(wallet);wallet.account.spend=async()=>{const s=fakeSpend();return {...s,witness:{...s.witness,publicSignals:[1n]}} as never;};
 (wallet as any).identity={sign:async(x:Transaction)=>x};
 return {input,signing};
}
const noRound=()=>Response.json({error:'This spend has no open signing round.'},{status:409});
test('a signature whose answer is lost is decided by the id: a stored copy, a round still open, a rebuilt round',async t=>{
 for(const [name,signWith,reads,signs] of [
  ['stored, then refused 409',(n:number)=>n===1?undefined:noRound(),(round:number,s:(r?:boolean)=>unknown)=>round===1?s():{status:'included',txid:'ef'.repeat(32)},2],
  ['every copy lost while the round stays open',(n:number)=>n<=5?undefined:Response.json({}),(_:number,s:(r?:boolean)=>unknown,signed=0)=>signed<6?s():{status:'included',txid:'ef'.repeat(32)},6],
  ['refused 409 as the round was rebuilt',(n:number)=>n===1?noRound():Response.json({}),(_:number,s:(r?:boolean)=>unknown,signed=0)=>signed===0?s():signed===1?s(true):{status:'included',txid:'ef'.repeat(32)},2],
 ] as const){
  let sign!:ReturnType<typeof depositSigning>;
  const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),round=>Response.json((reads as (round:number,s:(r?:boolean)=>unknown,signed:number)=>unknown)(round,sign.signing,seen.signs)));
  sign=depositSigning(wallet);seen.signWith=signWith;
  try{
   const handle=(await wallet.shield([sign.input]))!,done=settledOf(handle);
   await until(()=>handle.status!=='pending');
   assert.deepEqual([await done,seen.signs],[undefined,signs],name);
  }finally{t.mock.timers.reset();await wallet.dispose();}
 }
});

test('a native or sealed signature write that fails, and a signing request that does not carry the deposit, still fail the deposit at once',async t=>{
 for(const [name,mode,statement,error] of [['native',('native' as const),1n,'Failed to fetch'],['sealed',('sealed' as const),1n,'Failed to fetch'],['direct, not this deposit',undefined,2n,'The batch does not carry this deposit; not signing.']] as const){
  let sign!:ReturnType<typeof depositSigning>;
  const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),()=>Response.json(sign.signing()),mode);
  sign=depositSigning(wallet,statement);seen.signWith=()=>undefined;
  try{
   const handle=(await wallet.shield([sign.input]))!,done=settledOf(handle);
   await until(()=>handle.status!=='pending',10*60_000);await flush();
   assert.deepEqual([(await done)?.message,seen.signs,wallet.planFor([sign.input],false)],[error,mode?1:0,undefined],name);
  }finally{t.mock.timers.reset();await wallet.dispose();}
 }
});

test('a spend POST refused by the admission limit after a lost copy is resolved by its id',async t=>{
 let landed=false;const {wallet,seen,until}=await directPool(t,attempt=>attempt<5?undefined:admissionLimit(),(_,land)=>Response.json(landed?{status:'included',txid:land()}:{status:'pending'}));
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>seen.reads>=1||handle.status!=='pending');
  assert.deepEqual([seen.posts,handle.status,wallet.inFlight.size],[5,'pending',1]);
  landed=true;
  await until(()=>handle.status!=='pending');
  assert.equal(await done,undefined);await flush();
  assert.deepEqual([wallet.inFlight.size,wallet.shieldedHistory().at(-1)!.kind],[0,'withdraw']);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('an admission limit as the first answer fails at once, releases the notes and never reads the id',async t=>{
 const {wallet,seen,until}=await directPool(t,admissionLimit,unknownSpend);
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>handle.status!=='pending');await flush();
  assert.deepEqual([(await done)?.message,seen.posts,seen.reads,wallet.inFlight.size],['Too many requests from this address; try again in a minute.',5,0,0]);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

const poolBusy=()=>Response.json({error:'The pool is busy checking other spends; try again in a moment.'},{status:503});
const staleAnchor=()=>Response.json({error:'Rebuild against the current root.',code:'stale-anchor'},{status:400});
test('a stale anchor after the pool said it was busy is rebuilt at once, as no copy was admitted',async t=>{
 const {wallet,seen,until}=await directPool(t,attempt=>attempt===1?poolBusy():attempt===2?staleAnchor():Response.json({status:'pending'},{status:202}),(_,land)=>Response.json({status:'included',txid:land()}));
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>handle.status!=='pending');const [first]=seen.ids;
  assert.deepEqual([await done,seen.posts,seen.ids.size,seen.read.has(first!)],[undefined,3,2,false]);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test("five busy answers fail at once in the pool's own words, release the notes and never read the id",async t=>{
 const {wallet,seen,until}=await directPool(t,poolBusy,unknownSpend);
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>handle.status!=='pending');await flush();
  assert.deepEqual([(await done)?.message,seen.posts,seen.reads,wallet.inFlight.size],['The pool is busy checking other spends; try again in a moment.',5,0,0]);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a lost copy, then busy, then the admission limit is resolved by its id',async t=>{
 let landed=false;const {wallet,seen,until}=await directPool(t,attempt=>attempt===1?undefined:attempt===2?poolBusy():admissionLimit(),(_,land)=>Response.json(landed?{status:'included',txid:land()}:{status:'pending'}));
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>seen.reads>=1||handle.status!=='pending');
  assert.deepEqual([seen.posts,handle.status,wallet.inFlight.size],[5,'pending',1]);
  landed=true;await until(()=>handle.status!=='pending');
  assert.equal(await done,undefined);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a spend still unconfirmed at its deadline reaches the caller as an outcome-unknown error and keeps its notes',async t=>{
 const {wallet,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),()=>Response.json({status:'pending'}));
 try{
  const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
  await until(()=>handle.status!=='pending',31*60_000);await flush();
  const error=await done;
  assert.deepEqual([error?.message,rejected(error,'outcome-unknown'),wallet.inFlight.size],['The pool has not confirmed this yet. It may still go through: check Activity before you try again.',true,1]);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a stale anchor or a fee refusal after a lost copy is polled, never rebuilt, and keeps the notes at the deadline',async t=>{
 for(const lost of [()=>undefined,()=>new Response('<html>502 Bad Gateway</html>',{status:503,headers:{'content-type':'text/html'}})])for(const refusal of [staleAnchor,()=>Response.json({error:'Pay the fee.',code:'fee-missing'},{status:400})]){
  const {wallet,seen,until}=await directPool(t,attempt=>attempt===1?lost():refusal(),()=>Response.json({status:'pending'}));
  try{
   const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
   await until(()=>handle.status!=='pending',31*60_000);await flush();
   assert.match((await done)!.message,/has not confirmed this yet/);
   assert.deepEqual([seen.posts,seen.ids.size,wallet.inFlight.size],[2,1,1]);
  }finally{t.mock.timers.reset();await wallet.dispose();}
 }
});

test('a read carries its hold beside the path, so a spend the pool dropped frees its notes with the wait and without',async t=>{
 const reason='The batch builder refused it.';
 for(const [mode,searches] of [[undefined,['?wait=20']],['sealed',['']]] as const){
  const {wallet,seen,until}=await directPool(t,()=>Response.json({status:'pending'},{status:202}),()=>Response.json({status:'dropped',reason}),mode);
  try{
   const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
   await until(()=>handle.status!=='pending',10*60_000);await flush();
   assert.deepEqual([(await done)?.message,seen.searches,wallet.inFlight.size],[reason,searches,0],String(mode));
  }finally{t.mock.timers.reset();await wallet.dispose();}
 }
});

test('in native and sealed modes a lost POST answer and a 404 on its id still fail at once, and stay held',async t=>{
 for(const mode of ['native','sealed'] as const)for(const [post,error] of [[()=>undefined,'Failed to fetch'],[()=>Response.json({status:'pending'},{status:202}),'Unknown spend; it may have expired or the server restarted.'],[poolBusy,'The pool did not answer (503).']] as const){
  const {wallet,seen,until}=await directPool(t,post,unknownSpend,mode);
  try{
   const handle=await wallet.withdraw(POOL_ADDRESS,400n),done=settledOf(handle);
   await until(()=>handle.status!=='pending',10*60_000);await flush();
   assert.deepEqual([(await done)?.message,seen.posts,wallet.inFlight.size],[error,1,1],`${mode}: ${error}`);
  }finally{t.mock.timers.reset();await wallet.dispose();}
 }
});

test('a spend rebuilt after a stale anchor onto fewer notes releases the note it no longer spends once it lands and syncs',async()=>{
 const wallet=await open();let builds=0,posts=0;
 try{
  const pool=await fundPrivate(wallet,[{amount:400n},{amount:500n}]),reserved=wallet.account.notes().map(n=>n.nullifier),pay=wallet.account.pay.bind(wallet.account);
  wallet.prover={...prover,joinReady:()=>true};
  wallet.account.pay=((to,amount,...rest)=>pay(to,++builds===1?amount:300n,...rest)) as typeof wallet.account.pay;
  wallet.api=(async(path:string,body?:EpochSpendBody)=>{
   if(path==='/spends'){if(++posts===1)throw Object.assign(new Error('stale anchor'),{status:400,code:'stale-anchor'});pool.land('spend',[fromBody(body!)]);return {};}
   if(path.startsWith('/spends/'))return {status:'included',txid:pool.records.at(-1)!.txid};
   return pool.api(path);
  }) as never;
  await (await wallet.pay(recipient.address,800n)).settled();await flush();
  assert.deepEqual([builds,posts,reserved.filter(nf=>wallet.account.owns(nf)).length,wallet.inFlight.size],[2,2,1,0]);
 }finally{await wallet.dispose();}
});

test('notes held after a landed spend whose sync failed are freed by the next sync that succeeds, the unused one spendable again',async()=>{
 const wallet=await open();let builds=0,posts=0,down=false;
 try{
  const pool=await fundPrivate(wallet,[{amount:400n},{amount:500n}]),reserved=wallet.account.notes().map(n=>n.nullifier),pay=wallet.account.pay.bind(wallet.account);
  wallet.prover={...prover,joinReady:()=>true};
  wallet.account.pay=((to,amount,...rest)=>pay(to,++builds===1?amount:300n,...rest)) as typeof wallet.account.pay;
  wallet.api=(async(path:string,body?:EpochSpendBody)=>{
   if(path==='/spends'){if(++posts===1)throw Object.assign(new Error('stale anchor'),{status:400,code:'stale-anchor'});pool.land('spend',[fromBody(body!)]);down=true;return {};}
   if(path.startsWith('/spends/'))return {status:'included',txid:pool.records.at(-1)!.txid};
   if(down)throw new Error('The pool did not answer.');
   return pool.api(path);
  }) as never;
  await (await wallet.pay(recipient.address,800n)).settled();await flush();
  assert.deepEqual([builds,wallet.inFlight.size],[2,2]);
  down=false;await wallet.sync();await flush();
  const unused=reserved.filter(nf=>wallet.account.owns(nf));
  assert.deepEqual([unused.length,wallet.inFlight.size,wallet.account.spendableNotes(BTC_ASSET,wallet.inFlight).some(n=>n.nullifier===unused[0])],[1,0,true]);
 }finally{await wallet.dispose();}
});

test('a second private payment started the moment the first says Sent takes another note, never the one that spend took',async()=>{
 const wallet=await open({networkPrivacy:true}),status=deferred<void>();let blocked=false;
 try{
  const pool=await fundPrivate(wallet,[{amount:500n},{amount:600n}]);
  wallet.api=markPrivatePoolPage(markPrivatePoolApi((async(path:string,body?:EpochSpendBody)=>{
   if(path==='/spends'){pool.land('spend',[fromBody(body!)]);return {};}
   if(path.startsWith('/spends/'))return {status:'included',batch:pool.records.length-1,txid:pool.records.at(-1)!.txid};
   if(path==='/status'&&blocked)await status.promise;
   return pool.api(path);
  }) as PoolApi),50) as never;
  blocked=true;
  const first=await wallet.pay(recipient.address,500n);
  assert.deepEqual(await first.settled(),{railId:'shielded',txid:pool.records.at(-1)!.txid,unsynced:true},'the pool\'s verdict ends the payment, with the catch-up still owed');
  await flush();
  const taken=[...wallet.inFlight];
  assert.equal(taken.length,1,'the landed spend keeps its note while its catch-up waits on a status');
  assert.equal(wallet.account.owns(taken[0]!),true,'the account has not applied that batch, so only the hold keeps the note out of reach');
  const second=await wallet.pay(recipient.address,500n);
  for(let i=0;i<200&&wallet.inFlight.size<2;i++)await setImmediate();
  assert.deepEqual([wallet.inFlight.size,wallet.inFlight.has(taken[0]!)],[2,true],'the second payment took the other note, and the first one is still held');
  assert.throws(()=>wallet.assertPrivatePayment(500n),{message:HELD_NOTES},'and a third is refused in the wallet\'s own words');
  blocked=false;status.resolve();
  await second.settled();
 }finally{status.resolve();await wallet.dispose();}
});

test('a note one sync freed and a new payment reserved stays reserved when an overlapping sync ends',async()=>{
 const wallet=await open(),pages:{resolve:(v:unknown)=>void}[]=[];
 try{
  const pool=await fundPrivate(wallet,[{amount:500n}]),[note]=wallet.account.notes();
  wallet.notes.inFlight.add(note!.nullifier);(wallet as any).heldUntilSync=new Map([[note!.nullifier,1]]);
  wallet.api=(async(path:string)=>path.startsWith('/batches')?new Promise(resolve=>pages.push({resolve:()=>resolve(pool.api(path))})):pool.api(path)) as never;
  const first=wallet.sync(),second=wallet.sync();
  for(let i=0;i<50&&!pages.length;i++)await setImmediate();pages.shift()!.resolve(undefined);await first;
  assert.equal(wallet.inFlight.has(note!.nullifier),false,'the first sync frees it');
  await wallet.notes.pick(async()=>note!.nullifier,nf=>[nf]);
  for(let i=0;i<50&&!pages.length;i++)await setImmediate();pages.shift()?.resolve(undefined);await second;
  assert.equal(wallet.inFlight.has(note!.nullifier),true,'the new reservation survives the overlapping sync');
 }finally{await wallet.dispose();}
});

test("a later sync that fails leaves a landed spend's notes held, and the next one that succeeds frees them",async()=>{
 const wallet=await open();let down=false;
 try{
  const pool=await fundPrivate(wallet,[{amount:500n}]),[note]=wallet.account.notes();
  wallet.api=(async(path:string,body?:EpochSpendBody)=>{
   if(path==='/spends'){pool.land('spend',[fromBody(body!)]);down=true;return {};}
   if(path.startsWith('/spends/'))return {status:'included',txid:pool.records.at(-1)!.txid};
   if(down)throw new Error('The pool did not answer.');
   return pool.api(path);
  }) as never;
  await (await wallet.withdraw(POOL_ADDRESS,400n)).settled();await flush();
  await assert.rejects(wallet.sync(),/did not answer/);await flush();assert.equal(wallet.inFlight.size,1);
  down=false;await wallet.sync();await flush();
  assert.deepEqual([wallet.inFlight.size,wallet.account.owns(note!.nullifier)],[0,false]);
 }finally{await wallet.dispose();}
});

test('a landed spend whose sync fails is reported sent and its notes stay held until a sync shows them spent',async()=>{
 const wallet=await open();let down=true;
 try{
  const pool=await fundPrivate(wallet,[{amount:500n}]),[note]=wallet.account.notes();
  wallet.api=(async(path:string,body?:EpochSpendBody)=>{
   if(path==='/spends'){pool.land('spend',[fromBody(body!)]);return {};}
   if(path.startsWith('/spends/'))return {status:'included',txid:pool.records.at(-1)!.txid};
   if(down)throw new Error('The pool did not answer.');
   return pool.api(path);
  }) as never;
  assert.equal((await (await wallet.withdraw(POOL_ADDRESS,400n)).settled()).txid,pool.records.at(-1)!.txid);await flush();
  assert.deepEqual([wallet.inFlight.has(note!.nullifier),wallet.canWithdraw(400n)],[true,false]);
  down=false;await wallet.sync();await flush();
  assert.deepEqual([wallet.account.notes().some(n=>n.nullifier===note!.nullifier),wallet.shieldedHistory().at(-1)!.kind],[false,'withdraw']);
 }finally{await wallet.dispose();}
});

test('a lost answer to an admitted deposit still signs and lands',async t=>{
 const {wallet,seen,until}=await directPool(t,attempt=>attempt===1?undefined:Response.json({error:'Duplicate rollup spend id.'},{status:400}),round=>Response.json(round===1?signing:{status:'included',txid:'ef'.repeat(32)}));
 const input=coin(),script=hex.decode(POOL_SCRIPT),user=hex.decode('0014'+'bb'.repeat(20));
 const tx=(inputs:{txid:string;script:Uint8Array}[])=>{const x=new Transaction({allowUnknownOutputs:true});for(const i of inputs)x.addInput({txid:i.txid,index:0,witnessUtxo:{script:i.script,amount:1000n}});x.addOutput({script:user,amount:1000n});return x;};
 const head=tx([{txid:'dd'.repeat(32),script}]),mine=tx([{txid:input.txid,script:user}]),ark=tx([{txid:head.id,script},{txid:mine.id,script:user}]);ark.addOutput(batchWitnessOutput([1n]));
 const signing={status:'signing',arkTx:base64.encode(ark.toPSBT()),checkpoints:[base64.encode(head.toPSBT()),base64.encode(mine.toPSBT())],checkpoint:base64.encode(mine.toPSBT()),vin:1};
 readyDeposit(wallet);wallet.account.spend=async()=>{const s=fakeSpend();return {...s,witness:{...s.witness,publicSignals:[1n]}} as never;};
 (wallet as any).identity={sign:async(x:Transaction)=>x};
 try{
  const handle=(await wallet.shield([input]))!,done=settledOf(handle);
  await until(()=>handle.status!=='pending');
  assert.deepEqual([await done,seen.posts,seen.signs],[undefined,2,1]);
  assert.equal(wallet.planFor([input],false),undefined);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('withdrawal availability is total and respects asset and carrier reservations',async()=>{
 const wallet=await open();
 try{
  await fundPrivate(wallet,[{amount:40n,asset:assetFieldOfId(TOKEN)},{amount:500n}]);
  assert.equal(wallet.canWithdraw(1n,{asset:'bad'}),false);
  assert.equal(wallet.canWithdraw(0n,{asset:TOKEN}),false);assert.equal(wallet.canWithdraw(329n),false);
  assert.equal(wallet.canWithdraw(40n,{asset:TOKEN}),true);assert.equal(wallet.canWithdraw(41n,{asset:TOKEN}),false);
  assert.equal(wallet.canWithdraw(40n,{asset:TOKEN,sats:501n}),false);
  wallet.notes.inFlight.add(wallet.account.notes()[0]!.nullifier);
  assert.equal(wallet.canWithdraw(40n,{asset:TOKEN}),false);
  const handle=await wallet.withdraw(POOL_ADDRESS,40n,{asset:TOKEN});await assert.rejects(handle.settled(),/notes are held by an earlier payment/);
  assert.equal(handle.stepState().current,0);
 }finally{await wallet.dispose();}
});

test('pay and withdraw cannot select notes after disposal or persist a selection that finishes after disposal',async()=>{
 for(const action of ['pay','withdraw'] as const){
  const repository=new InMemoryShieldedNoteRepository(),wallet=await open({repository}),picked=deferred<void>(),resume=deferred<void>();
  await fundPrivate(wallet,[{amount:500n}]);
  const spend=wallet.account.spend.bind(wallet.account);
  wallet.account.spend=async(...args)=>{const built=await spend(...args);picked.resolve();await resume.promise;return built;};
  const run=()=>action==='pay'?wallet.pay(recipient.address,400n):wallet.withdraw(POOL_ADDRESS,400n);
  try{
   const handle=await run();await picked.promise;await wallet.dispose();resume.resolve();
   await assert.rejects(handle.settled(),/closed/);await flush();
   assert.equal(wallet.inFlight.size,0);assert.equal(await repository.getAccount(TOKEN),undefined);
   const after=await run();await assert.rejects(after.settled(),/closed/);assert.equal(after.stepState().current,0);
  }finally{resume.resolve();await wallet.dispose();}
 }
});

test('private persistence waits for catch-up and refuses a new snapshot after disposal',async()=>{
 for(const action of ['pay','withdraw'] as const)for(const closed of [false,true]){
  const repository=new InMemoryShieldedNoteRepository(),wallet=await open({repository}),resume=deferred<void>(),picked=deferred<void>();
  await fundPrivate(wallet,[{amount:500n}]);
  const barrier=epochCatchUp(wallet.account,(async()=>{await resume.promise;return {total:1,batches:[]};}) as never);
  const spend=wallet.account.spend.bind(wallet.account);let snapshots=0,posts=0;
  wallet.account.spend=async(...args)=>{const result=await spend(...args);picked.resolve();return result;};
  const snapshot=wallet.account.snapshot.bind(wallet.account);wallet.account.snapshot=()=>{snapshots++;return snapshot();};
  wallet.api=(async(path:string)=>{assert.equal(path,'/spends');posts++;throw new Error('post');}) as never;
  try{
   const handle=await (action==='pay'?wallet.pay(recipient.address,400n):wallet.withdraw(POOL_ADDRESS,400n));await picked.promise;await flush();
   assert.equal(snapshots,0);assert.equal(posts,0);
   if(closed)await wallet.dispose();resume.resolve();await barrier;
   await assert.rejects(handle.settled(),closed?/closed/:/post/);await flush();
   assert.equal(snapshots,closed?0:1);assert.equal(posts,closed?0:1);assert.equal(wallet.inFlight.size,closed?0:1);
   assert.equal(!!await repository.getAccount(TOKEN),!closed);
  }finally{resume.resolve();await barrier;await wallet.dispose();}
 }
});

for(const failure of ['none','fetch','apply'] as const)test(`sync checkpoints complete pages with ${failure} failure`,async()=>{
 const repository=new InMemoryShieldedNoteRepository(),wallet=await open({repository});
 const batches=Array.from({length:123},(_,i)=>chainOnlyRecord(String(i+1)));
 if(failure==='apply'){batches[51]=chainOnlyRecord('malformed');batches[51].slots[0]!.nullifiers=['not a field'];}
 const save=repository.saveAccount.bind(repository),read=repository.getAccount.bind(repository),saved:number[]=[],requested:number[]=[];
 let reads=0,changed=0;
 repository.getAccount=async token=>{reads++;return read(token);};
 repository.saveAccount=async(token,snapshot)=>{saved.push(snapshot.account.batch);await save(token,snapshot);};
 wallet.onShieldedChange(()=>{changed++;});
 (wallet as any).api=async(path:string)=>{
  const from=Number(/from=(\d+)/.exec(path)![1]);requested.push(from);
  if(failure==='fetch'&&from===50)throw new Error('next page failed');
  return {total:batches.length,batches:batches.slice(from,from+50)};
 };
 try{
  if(failure==='none')await wallet.sync();else await assert.rejects(wallet.sync(),failure==='fetch'?/next page failed/:/BigInt/);
  assert.deepEqual(saved,failure==='none'?[50,100,123]:[50]);
  assert.equal(reads,saved.length,'one repository merge read per checkpoint');
  assert.equal(changed,failure==='none'?1:0);
  const stored=(await read(TOKEN))!.account;
  assert.equal(stored.batch,failure==='none'?123:50);
  assert.equal(wallet.batchCount(),failure==='none'?123:failure==='fetch'?50:51);
  if(failure==='apply'){
   assert.ok(wallet.account.txids.has('51')&&!wallet.account.txids.has('malformed'),'the live account is past the stored page, and the rejected record left nothing in it');
   assert.ok(!stored.txids.includes('malformed'));assert.ok(!stored.txids.includes('51'));
  }
  const root=EpochAccount.fromSnapshot(hash,shieldedKeysOf(hash,'11'.repeat(32)).keys,stored,EPOCH_LEN).latestRoot();
  const reopened=await open({repository,fetcher:poolFetcher(stored.batch,String(root)).fetcher});
  try{
   assert.equal(reopened.resumed,true);assert.deepEqual(reopened.account.snapshot(),stored);
   if(failure==='none')assert.deepEqual(reopened.account.snapshot(),wallet.account.snapshot());
  }finally{await reopened.dispose();}
  if(failure==='none'){
   const before=reads;await wallet.sync();assert.equal(reads,before);assert.deepEqual(saved,[50,100,123]);assert.equal(changed,1);
   assert.deepEqual(requested,[0,50,100,123]);
  }
 }finally{await wallet.dispose();}
});

/** One pool several wallets share: posted spends join the next batch, which the first poll closes; a reused nullifier is refused as the operator would. */
function sharedPool(){
 const pool=epochPool(hash,EPOCH_LEN);let queued:PoolSpend[]=[];
 const api=(async(path:string,body?:EpochSpendBody)=>{
  if(path==='/spends'){
   const used=new Set([...pool.records.flatMap(r=>r.slots.flatMap(s=>s.nullifiers)),...queued.flatMap(q=>q.slot.nullifiers.map(String))]);
   if(body!.slot.nullifiers.some(nf=>used.has(nf)))throw Object.assign(new Error('The note is already spent or pending.'),{status:400,code:'double-spend'});
   const {slot,publics,ciphertext}=fromBody(body!);queued.push({slot,publics,ciphertext});return {id:body!.id,status:'pending'};
  }
  if(path.startsWith('/spends/')){if(queued.length){pool.land(queued[0]!.slot.nullifiers.length===2?'join':'spend',queued);queued=[];}return {status:'included',txid:pool.records.at(-1)!.txid};}
  return pool.api(path);
 }) as PoolApi;
 return {api,records:pool.records,
  async fund(wallet:ShieldedWallet,notes:{amount:bigint;asset?:bigint}[]){
   const deposits=await Promise.all(notes.map(n=>wallet.account.spend({deposit:n.amount,asset:n.asset},wallet.self)));
   pool.land('spend',deposits.map(posted));await wallet.sync();
  }};
}
const listed=(wallet:ShieldedWallet)=>{wallet.pool={...wallet.pool,status:{...status(0),pool:{...status(0).pool!,reserves:{[TOKEN]:'100'}}}};};

test('a claim link goes to whoever claims it first, and its minter sees it claimed',async()=>{
 const pool=sharedPool(),alice=await open(),bob=await open({secret:'22'.repeat(32)}),carol=await open({secret:'33'.repeat(32)});
 for(const w of [alice,bob,carol])w.api=pool.api;
 try{
  await pool.fund(alice,[{amount:600n},{amount:500n}]);
  await (await alice.pay(bob.shieldedAddress(),50n)).settled();
  assert.deepEqual(alice.links(),[],'an ordinary private payment is not a link');
  await (await alice.mintLink(1000n)).settled();
  const [link]=alice.links();
  assert.deepEqual([link!.state,link!.amount,link!.asset,link!.batch,alice.links().length],['unclaimed','1000','0',2,1]);
  assert.match(link!.token,/^shnote21/);
  const seen=await bob.inspectLink(link!.token);
  assert.deepEqual([seen.mine,seen.notes.reduce((sum,n)=>sum+n.amount,0n)],[false,1000n]);
  assert.equal((await alice.inspectLink(link!.token)).mine,true);
  for(const code of ['double-spend','group-invalid']){
   carol.api=(async(path:string,body?:unknown)=>path==='/spends'?Promise.reject(Object.assign(new Error('Refused by the pool.'),{status:400,code})):pool.api(path,body)) as PoolApi;
   await assert.rejects((await carol.claimLink(link!.token)).settled(),/Someone claimed this link first/,code);
  }
  await (await bob.claimLink(link!.token)).settled();
  const [a,b,...pads]=pool.records.at(-1)!.slots;
  assert.ok(a!.groupSize===2&&b!.groupSize===2&&a!.groupId===b!.groupId&&a!.groupId!=='0'&&pads.every(s=>s.groupId==='0'&&!s.ciphertext),'bob\'s claim landed as one group, and the rest of the batch is padding');
  assert.equal(bob.shieldedBalance(),1050n);
  await alice.sync();
  assert.equal(alice.links()[0]!.state,'claimed');
  carol.api=pool.api;
  await assert.rejects((await carol.claimLink(link!.token)).settled(),/empty or already claimed/);
  await assert.rejects(bob.inspectLink('shnote21qqqq'),/Not a claim link/);
 }finally{for(const w of [alice,bob,carol])await w.dispose();}
});

test('a minter takes an asset link back, and the phrase alone rebuilds the link list',async()=>{
 const pool=sharedPool(),repository=new InMemoryShieldedNoteRepository(),alice=await open({repository});alice.api=pool.api;listed(alice);
 try{
  await pool.fund(alice,[{amount:40n,asset:assetFieldOfId(TOKEN)},{amount:500n}]);
  await (await alice.mintLink(9n,TOKEN)).settled();
  const [link]=alice.links();
  assert.deepEqual([link!.asset,link!.amount],[String(assetFieldOfId(TOKEN)),'9']);
  const handle=await alice.claimLink(link!.token);
  assert.equal(handle.title,'Taking back a link');
  await handle.settled();
  assert.deepEqual([alice.links()[0]!.state,alice.shieldedBalance(assetFieldOfId(TOKEN))],['taken-back',40n]);
  const resumed=await open({repository,fetcher:fetcherOf(pool.api)});
  try{assert.deepEqual([resumed.resumed,resumed.links().map(l=>[l.key,l.state])],[true,[[link!.key,'taken-back']]],'a resumed wallet keeps its links');}finally{await resumed.dispose();}
  const restored=await open();restored.api=pool.api;
  try{await restored.sync();assert.deepEqual(restored.links().map(l=>[l.key,l.state,l.token]),[[link!.key,'taken-back',link!.token]]);}finally{await restored.dispose();}
 }finally{await alice.dispose();}
});

test('saving keeps what another tab has already seen of a link',async()=>{
 const pool=sharedPool(),repository=new InMemoryShieldedNoteRepository(),alice=await open({repository});alice.api=pool.api;
 try{
  await pool.fund(alice,[{amount:500n}]);
  await (await alice.mintLink(100n)).settled();
  const stored=(await repository.getAccount(TOKEN))!;
  await repository.saveAccount(TOKEN,{...stored,links:stored.links!.map(l=>({...l,open:[],tookBack:true}))});
  await alice.save();
  assert.deepEqual([alice.links().map(l=>l.state),(await repository.getAccount(TOKEN))!.links!.map(l=>[l.open,l.tookBack])],[['taken-back'],[[[],true]]]);
 }finally{await alice.dispose();}
});

test('a link claimed while its minter was closed shows claimed once the reopened wallet is checked against the pool',async()=>{
 const pool=sharedPool(),repository=new InMemoryShieldedNoteRepository(),alice=await open({repository}),bob=await open({secret:'22'.repeat(32)});
 alice.api=pool.api;bob.api=pool.api;
 try{
  await pool.fund(alice,[{amount:500n}]);
  await (await alice.mintLink(100n)).settled();
  const [link]=alice.links();await alice.dispose();
  await (await bob.claimLink(link!.token)).settled();
  const reopened=await open({repository,fetcher:fetcherOf(pool.api)});
  try{assert.deepEqual([reopened.resumed,reopened.links().map(l=>l.state)],[true,['claimed']]);}finally{await reopened.dispose();}
 }finally{await alice.dispose();await bob.dispose();}
});

test('a snapshot an older client saved without links is replayed, so the link list comes back',async()=>{
 const pool=sharedPool(),repository=new InMemoryShieldedNoteRepository(),alice=await open({repository});alice.api=pool.api;
 try{
  await pool.fund(alice,[{amount:500n}]);
  await (await alice.mintLink(100n)).settled();
  const {links:_,...old}=(await repository.getAccount(TOKEN))!;
  await repository.saveAccount(TOKEN,old);
  const reopened=await open({repository});
  try{
   reopened.api=pool.api;await reopened.sync();
   assert.deepEqual([reopened.resumed,reopened.links().map(l=>l.key)],[false,alice.links().map(l=>l.key)]);
  }finally{await reopened.dispose();}
 }finally{await alice.dispose();}
});

test('saving never merges another key\'s links or sends',async()=>{
 const pool=sharedPool(),repository=new InMemoryShieldedNoteRepository(),alice=await open({repository});alice.api=pool.api;
 try{
  await pool.fund(alice,[{amount:500n}]);
  const stored=(await repository.getAccount(TOKEN))!;
  await repository.saveAccount(TOKEN,{...stored,account:{...stored.account,owner:'1'},sent:{'9':{to:'x'}},links:[{key:'5',batch:0,asset:'0',amount:'1',nullifiers:['6'],open:['6']}]});
  await alice.save();
  assert.deepEqual([alice.links(),alice.sentOf(9n),(await repository.getAccount(TOKEN))!.links],[[],undefined,[]]);
 }finally{await alice.dispose();}
});

test('a mint the pool drops lists no link and frees its notes',async()=>{
 const pool=sharedPool(),alice=await open();alice.api=pool.api;
 try{
  await assert.rejects((await alice.mintLink(0n)).settled(),/above zero/);
  await pool.fund(alice,[{amount:500n}]);
  alice.api=(async(path:string,body?:unknown)=>path.startsWith('/spends/')?{status:'dropped',reason:'The batch builder refused it.'}:pool.api(path,body)) as PoolApi;
  await assert.rejects((await alice.mintLink(100n)).settled(),/refused/);
  await flush();
  assert.deepEqual([alice.links(),alice.inFlight.size],[[],0]);
 }finally{await alice.dispose();}
});

for(const {shape,notes,amount,kind} of [{shape:'one note',notes:[1000n],amount:300,kind:'renew'},{shape:'two joined notes',notes:[600n,500n],amount:800,kind:'merge'},{shape:'two grouped notes',notes:[600n,500n],amount:800,kind:'renew'}])test(`a payment to your own shielded address from ${shape} is one row, sent to yourself, with no toast`,async()=>{
 const pool=sharedPool(),wallet=await open(),read=async()=>pageActivityHistory(await wallet.getActivityHistory(),[]);wallet.api=pool.api;
 if(kind==='merge')wallet.prover={...prover,joinReady:()=>true};
 try{
  await pool.fund(wallet,notes.map(n=>({amount:n})));
  const seen=pageActivityNotice(await read(),undefined,1).seen;
  await (await wallet.pay(wallet.shieldedAddress(),BigInt(amount))).settled();
  const rows=await read(),landed=wallet.shieldedHistory().at(-1)!;
  assert.deepEqual(rows.map(row=>[row.intent?.kind,row.intent?.label,row.amount,historyDirection(row)]),[['self-send','Sent to yourself',-amount,'own']]);
  assert.equal(pageActivityNotice(rows,seen,1).notice,undefined);
  assert.deepEqual([landed.kind,landed.spent.length],[kind,notes.length]);
 }finally{await wallet.dispose();}
});

test('a pool withdrawal recorded for a Lightning address is one row, sent to that address',async()=>{
 const pool=sharedPool(),wallet=await open(),decoded=ArkAddress.decode(POOL_ADDRESS),to=new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(7),decoded.hrp).encode();wallet.api=pool.api;
 try{
  await pool.fund(wallet,[{amount:1000n}]);
  await (await wallet.withdraw(to,400n,{record:{to,lightning:'alice@pay.example'}})).settled();
  const rows=pageActivityHistory(await wallet.getActivityHistory(),[]);
  assert.deepEqual(rows.map(row=>[row.intent?.kind,row.intent?.label,row.intent?.metadata?.to,row.amount,historyDirection(row)]),[['lnurl-arkade','Sent to a Lightning address','alice@pay.example',-400,'out']]);
 }finally{await wallet.dispose();}
});

test('an on-chain exit names where it went only once it paid out, so a failed one names no one',async()=>{
 const pool=sharedPool(),wallet=await open(),decoded=ArkAddress.decode(POOL_ADDRESS),fresh=new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(7),decoded.hrp).encode();wallet.api=pool.api;
 const record:SentRecord={to:'tb1qdest',onchainSats:990},rows=async()=>(await wallet.getActivityHistory()).map(row=>[row.intent?.kind,row.intent?.label,row.intent?.metadata?.to,row.intent?.metadata?.onchainTxid,row.intent?.metadata?.onchainSats]);
 try{
  await pool.fund(wallet,[{amount:1000n}]);
  await (await wallet.withdraw(fresh,400n,{record})).settled();
  assert.deepEqual(await rows(),[['unshield','Withdrawn from the pool',undefined,undefined,undefined]]);
  record.onchainTxid='ef'.repeat(32);
  assert.deepEqual(await rows(),[['onchain-exit','Sent on-chain','tb1qdest','ef'.repeat(32),990]]);
 }finally{await wallet.dispose();}
});

test('a private payment to a Lightning address records that address, so History names its contact',async()=>{
 const pool=sharedPool(),wallet=await open(),bob=shieldedKeysOf(hash,'22'.repeat(32)).address;wallet.api=pool.api;
 const fetchImpl=async(input:string|URL)=>Response.json(new URL(String(input)).pathname.endsWith('/bob')
  ?{tag:'payRequest',callback:'https://pay.example/cb',minSendable:1000,maxSendable:100_000_000,metadata:'[["text/plain","bob"]]',paymentOptions:[{id:'registered:shielded',type:'shielded'}]}
  :{status:'OK',paymentOption:'registered:shielded',paymentDestination:bob});
 try{
  await pool.fund(wallet,[{amount:1000n}]);
  const quote=await lnurlShieldedRail(wallet,createLnurlClient({fetchImpl})).quote({raw:'bob@pay.example',amount:50},{} as never);
  await (await quote.send()).settled();
  const sent=wallet.sentOf(wallet.shieldedHistory().at(-1)!.spent[0]!),rows=(await wallet.getActivityHistory()).map(row=>[row.intent?.kind,row.intent?.metadata?.to]);
  assert.deepEqual([sent?.to,sent?.lightning],[bob,'bob@pay.example'],'the record still names the shielded address the note paid');
  assert.deepEqual(rows,[['shielded-send','bob@pay.example']]);
  assert.equal(contactNameOf(contactNames([{address:'bob@pay.example',name:'Bob',at:1}]),String(rows[0]![1])),'Bob');
 }finally{await wallet.dispose();}
});

test('a withdrawal never takes its payee from a private payment record left on the note it spent',async()=>{
 const pool=sharedPool(),wallet=await open(),decoded=ArkAddress.decode(POOL_ADDRESS),to=new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(7),decoded.hrp).encode();wallet.api=pool.api;
 const rows=async()=>(await wallet.getActivityHistory()).map(row=>[row.intent?.kind,row.intent?.metadata?.to]);
 try{
  await pool.fund(wallet,[{amount:1000n}]);
  await (await wallet.withdraw(to,400n)).settled();
  assert.deepEqual(await rows(),[['unshield',to]]);
  wallet.recordSent([[wallet.shieldedHistory().at(-1)!.spent[0]!,{to:shieldedKeysOf(hash,'22'.repeat(32)).address,lightning:'bob@pay.example',note:{amount:'50',asset:'0',rho:'1'}}]]);
  assert.deepEqual(await rows(),[['unshield',undefined]],'a failed payment\'s record, as when its note later funds a Lightning swap');
 }finally{await wallet.dispose();}
});

test('a withdrawal to another destination ignores a stale withdraw record left on the note it spent',async()=>{
 const pool=sharedPool(),wallet=await open(),decoded=ArkAddress.decode(POOL_ADDRESS),addr=(b:number)=>new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(b),decoded.hrp).encode(),a=addr(7),b=addr(9);wallet.api=pool.api;
 const rows=async()=>(await wallet.getActivityHistory()).map(row=>[row.intent?.kind,row.intent?.metadata?.to]);
 try{
  await pool.fund(wallet,[{amount:1000n}]);
  await (await wallet.withdraw(a,400n,{record:{to:a}})).settled();
  assert.deepEqual(await rows(),[['unshield',a]],'a withdrawal to A still names A');
  const spent=wallet.shieldedHistory().at(-1)!.spent[0]!;
  wallet.recordSent([[spent,{to:b}]]);
  assert.deepEqual(await rows(),[['unshield',undefined]],'a record naming another destination');
  wallet.recordSent([[spent,{to:b,lightning:'alice@pay.example'}]]);
  assert.deepEqual(await rows(),[['unshield',undefined]],'a stale Lightning record is not lnurl-arkade');
 }finally{await wallet.dispose();}
});

test('a wallet started from a checkpoint watches for links in the batches it catches up while loading',async t=>{
 const world=epochLeafPool(hash,EPOCH_LEN,70);
 const fetcher=(async(url:string)=>{
  try{return new Response(JSON.stringify(await world.api(String(url).replace('/api/rollup',''))),{status:200});}
  catch{return new Response('{}',{status:404});}
 }) as unknown as typeof fetch;
 const watched:number[]=[],watch=(ShieldedWallet.prototype as any).watchLinks;
 t.mock.method(ShieldedWallet.prototype as any,'watchLinks',function(this:ShieldedWallet,number:number,...rest:unknown[]){watched.push(number);return watch.call(this,number,...rest);});
 const wallet=await open({fetcher,bornAt:66});
 try{assert.deepEqual([watched,world.asked.filter(p=>p.startsWith('/batches?from=0')),wallet.batchCount()],[[64,65,66,67,68,69],[],70]);}
 finally{await wallet.dispose();}
});

test('a pool that stops answering is reported after two missed refreshes, with the head expiry the indexer shows',async t=>{
 const wallet=await open(),expires=Date.parse('2026-10-20T12:00:00Z'),down=()=>wallet.operatorDown;let up=true,lookups=0;
 clearTimeout((wallet as any).timer);
 wallet.api=(async(path:string)=>{if(!up)throw new Error('fetch failed');return path==='/status'?status(0):{total:0,batches:[]};}) as never;
 (wallet as any).indexerProvider={...(indexer as object),getVtxos:async()=>{lookups++;return {vtxos:[{txid:'cd'.repeat(32),vout:0,value:330,assets:[{assetId:'ee'.repeat(34),amount:5n}]},{txid:'ab'.repeat(32),vout:0,value:1000,assets:[{assetId:TOKEN,amount:1n}],expiresAt:new Date(expires)}],page:undefined};}};
 t.mock.timers.enable({apis:['Date'],now:Date.now()});
 try{
  up=false;await (wallet as any).tick();
  assert.equal(down(),undefined,'one missed refresh is not an outage');
  t.mock.timers.tick(2*WATCHDOG_MS);await (wallet as any).tick();
  assert.equal(down()?.headExpiresAt,expires,'the token-carrying coin is the head');
  await (wallet as any).tick();
  assert.equal(lookups,1,'the expiry is looked up once per outage');
  up=true;await (wallet as any).tick();
  assert.equal(down(),undefined,'an answer clears it');
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('an outage whose head expiry cannot be found is still looked up only once, and the banner falls back',async t=>{
 const wallet=await open(),down=()=>wallet.operatorDown;let lookups=0;
 clearTimeout((wallet as any).timer);
 wallet.api=(async()=>{throw new Error('fetch failed');}) as never;
 // The head is gone (expired and swept), so the indexer returns no token-carrying coin.
 (wallet as any).indexerProvider={...(indexer as object),getVtxos:async()=>{lookups++;return {vtxos:[{txid:'cd'.repeat(32),vout:0,value:330,assets:[{assetId:'ee'.repeat(34),amount:5n}]}],page:undefined};}};
 t.mock.timers.enable({apis:['Date'],now:Date.now()});
 try{
  t.mock.timers.tick(2*WATCHDOG_MS);await (wallet as any).tick();
  assert.equal(down()?.headExpiresAt,undefined,'no head coin means no deadline to show');
  await (wallet as any).tick();await (wallet as any).tick();
  assert.equal(lookups,1,'an unavailable expiry is not retried every tick');
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('public status stays fresh while the watchdog waits for private catch-up',async t=>{
 const wallet=await open(),pending=deferred<number>();let reads=0,syncs=0,upkeep=0,notifications=0;
 assert.equal(await epochMatchesPool(wallet.account,wallet.api),true);
 clearTimeout((wallet as any).timer);clearTimeout((wallet as any).statusTimer);
 wallet.api=(async()=>{reads++;return status(0);}) as PoolApi;
 wallet.onShieldedChange(()=>{notifications++;});
 t.mock.method(wallet,'sync',()=>{syncs++;return pending.promise;});
 t.mock.method(wallet as any,'finishStart',async()=>{});
 for(const method of ['autoShield','merge','renewNotes','recoverNotes'])t.mock.method(wallet as any,method,async()=>{upkeep++;});
 t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
 try{
  await wallet.start();
  for(let i=0;i<4;i++){t.mock.timers.tick(WATCHDOG_MS);await flush();}
  assert.equal(wallet.operatorDown,undefined,'a responsive pool is not reported stale');
  assert.ok(reads>=3,'public status checks continue during the same private sync');
  assert.ok(notifications>=3,'the page receives heartbeat updates before catch-up finishes');
  assert.equal(syncs,1,'history work does not accumulate behind the blocked sync');
  assert.equal(upkeep,0,'financial upkeep still waits for the existing sync');
 }finally{pending.resolve(0);await flush();await wallet.dispose();t.mock.timers.reset();}
});

test('maintenance and heartbeat share a status read whose late result cannot revive a disposed wallet',async t=>{
 const wallet=await open(),pending=deferred<RollupPoolStatus>(),before=wallet.pool.status,since=(wallet as any).statusAt;let reads=0,changes=0,upkeep=0;
 clearTimeout((wallet as any).timer);clearTimeout((wallet as any).statusTimer);
 (wallet as any).headExpiry=123;
 wallet.api=(async()=>{reads++;return pending.promise;}) as PoolApi;
 t.mock.method(wallet,'changed',()=>{changes++;});
 for(const method of ['autoShield','merge','renewNotes','recoverNotes'])t.mock.method(wallet as any,method,async()=>{upkeep++;});
 t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
 const maintenance=(wallet as any).tick(),heartbeat=(wallet as any).statusTick();
 try{
  await flush();assert.equal(reads,1);
  await wallet.dispose();pending.resolve(status(1));await Promise.all([maintenance,heartbeat]);
  assert.equal(wallet.pool.status,before);assert.equal((wallet as any).statusAt,since);
  assert.equal((wallet as any).headExpiry,123);assert.equal(changes,0);assert.equal(upkeep,0);
  assert.equal((wallet as any).timer,undefined);assert.equal((wallet as any).statusTimer,undefined);
  t.mock.timers.tick(4*WATCHDOG_MS);await flush();assert.equal(reads,1);
 }finally{pending.resolve(status(0));await Promise.allSettled([maintenance,heartbeat]);await wallet.dispose();t.mock.timers.reset();}
});

test('a fee refresh prevents a late expiry lookup from replacing newer status',async t=>{
 const wallet=await open(),pending=deferred<number>();let up=false,notifications=0;
 clearTimeout((wallet as any).timer);clearTimeout((wallet as any).statusTimer);
 wallet.api=(async(path:string)=>{if(!up)throw new Error('fetch failed');return path==='/status'?status(0):{total:0,batches:[]};}) as PoolApi;
 t.mock.method(wallet as any,'fetchHeadExpiry',()=>pending.promise);
 wallet.onShieldedChange(()=>{notifications++;});
 t.mock.timers.enable({apis:['Date'],now:Date.now()});
 try{
  t.mock.timers.tick(2*WATCHDOG_MS);
  const maintenance=(wallet as any).tick();await flush();
  up=true;await (wallet as any).refreshStatus();
  assert.equal(notifications,1,'recovering stale status notifies before the older lookup finishes');
  pending.resolve(123);await maintenance;
  assert.equal(wallet.operatorDown,undefined);assert.equal((wallet as any).headExpiry,undefined);
 }finally{pending.resolve(123);await wallet.dispose();t.mock.timers.reset();}
});

test('a fee refresh waits for an older heartbeat then reads the post-refusal status',async()=>{
 const wallet=await open(),older=deferred<RollupPoolStatus>(),fresh=deferred<RollupPoolStatus>();let reads=0,finished=false;
 clearTimeout((wallet as any).timer);clearTimeout((wallet as any).statusTimer);
 wallet.api=(async()=>++reads===1?older.promise:fresh.promise) as PoolApi;
 const heartbeat=(wallet as any).refreshPoolStatus(),fee=(wallet as any).refreshStatus().then(()=>{finished=true;});
 try{
  await flush();assert.equal(reads,1,'the fee refresh waits for the pre-refusal read');
  older.resolve(status(0,undefined,feeOf(100)));await heartbeat;await flush();
  assert.equal(reads,2);assert.equal(finished,false);assert.equal(wallet.depositFee?.fixedSats,100);
  fresh.resolve(status(0,undefined,feeOf(500)));await fee;
  assert.equal(wallet.depositFee?.fixedSats,500);
 }finally{older.resolve(status(0));fresh.resolve(status(0));await Promise.allSettled([heartbeat,fee]);await wallet.dispose();}
});

test('a fee refresh waiting for an older heartbeat rejects when the wallet closes',async()=>{
 const wallet=await open(),older=deferred<RollupPoolStatus>(),before=wallet.pool.status;let reads=0;
 clearTimeout((wallet as any).timer);clearTimeout((wallet as any).statusTimer);
 wallet.api=(async()=>{reads++;return older.promise;}) as PoolApi;
 const heartbeat=(wallet as any).refreshPoolStatus(),fee=(wallet as any).refreshStatus().then(()=>undefined,(error:Error)=>error);
 try{
  await flush();await wallet.dispose();older.resolve(status(0,undefined,feeOf(500)));await heartbeat;
  assert.match((await fee)?.message??'resolved',/wallet was closed/);
  assert.equal(reads,1);assert.equal(wallet.pool.status,before);
 }finally{older.resolve(status(0));await Promise.allSettled([heartbeat,fee]);await wallet.dispose();}
});

test('once a payment exists, only the wallet\'s own released verdict reads as not sent',async t=>{
 let last:unknown;
 const outcome=async(api:(pool:ReturnType<typeof epochPool>)=>PoolApi,drive?:(settled:Promise<unknown>)=>Promise<void>)=>{
  const wallet=await open(),pool=await fundPrivate(wallet,[{amount:500n}]);clearTimeout((wallet as any).timer);
  wallet.api=api(pool);if(drive)t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  try{
   const handle=await wallet.pay(recipient.address,100n),settled=handle.settled().then(()=>undefined,(error:unknown)=>error);
   await drive?.(settled);
   const error=await settled;assert.ok(error,'the payment failed');last=error;
   return {unknown:outcomeUnknown(error,true),message:(error as Error).message};
  }finally{t.mock.timers.reset();await wallet.dispose();}
 };
 {
  const wallet=await open(),pool=await fundPrivate(wallet,[{amount:500n}]);clearTimeout((wallet as any).timer);let down=true;
  const [paid]=wallet.account.notes();
  wallet.api=(async(path:string,body?:unknown)=>path==='/spends'?(pool.land('spend',[fromBody(body as EpochSpendBody)]),{}):path.startsWith('/spends/')?{status:'included',batch:1,txid:pool.records.at(-1)!.txid}:down?(()=>{throw new Error('The pool did not answer (network error).');})():pool.api(path,body as never)) as PoolApi;
  try{
   const handle=await wallet.pay(recipient.address,100n);
   assert.ok(await handle.settled(),'it landed, then the sync failed: sent');await flush();
   assert.ok(wallet.inFlight.size>0,'its notes stay reserved until a sync succeeds');
   down=false;await wallet.sync();await flush();assert.deepEqual([wallet.inFlight.size,wallet.account.owns(paid!.nullifier)],[0,false],'and that sync, which sees the spend, frees them');
  }finally{await wallet.dispose();}
 }
 const refused=await outcome(pool=>(async(path:string,body?:unknown)=>path==='/spends'?(()=>{throw Object.assign(new Error('stale-anchor'),{status:400,code:'stale-anchor'});})():pool.api(path,body as never)) as PoolApi);
 assert.deepEqual(refused,{unknown:false,message:'stale-anchor'},'refused before admission twice, and released: not sent');
 const late=await outcome(()=>(async(path:string)=>path==='/spends'?{}:{status:'pending'}) as PoolApi,async settled=>{let done=false;void settled.then(()=>{done=true;});const began=performance.now();for(let i=0;!done&&(i<400||performance.now()-began<30_000);i++){await setImmediate();t.mock.timers.tick(60_000);}});
 const deadline='The pool has not confirmed this yet. It may still go through: check Activity before you try again.';
 assert.deepEqual(late,{unknown:true,message:deadline},'pending at its deadline: may be in');
 assert.equal(rejected(last,'outcome-unknown'),true,'coded, so the page can tell it from a failure');
 assert.deepEqual(failedSend(last,true),{unknown:true,error:deadline,own:true},'the Send sheet shows Not confirmed yet in the wallet\'s own words');
 const quotes=pageQuotes(()=>{}),before=await quotes.send({wallet:{},revision:0,key:'k'},{} as never).then(()=>undefined,(error:unknown)=>error);
 assert.equal(outcomeUnknown(before,false),false,'nothing exists before the handle: not sent');
});

test('a settle timeout on a pending spend carries no verdict, so only the payment having started makes it may be in',async()=>{
 const wallet=await open();await fundPrivate(wallet,[{amount:500n}]);clearTimeout((wallet as any).timer);
 let stopped=false;
 wallet.api=(async(path:string)=>{if(stopped)throw new Error('test over');return path==='/spends'?{}:{status:'pending'};}) as never;
 try{
  const handle=await wallet.pay(recipient.address,100n),error=await handle.settled({timeoutMs:50}).then(()=>undefined,(e:unknown)=>e);
  assert.match((error as Error).message,/settle timeout/,'the SDK\'s own timeout, not a ReservationFailure');
  assert.equal((error as {release?:unknown}).release,undefined);
  assert.deepEqual([outcomeUnknown(error,true),outcomeUnknown(error,false)],[true,false]);
 }finally{stopped=true;await wallet.dispose();}
});

const failureOf=async(handle:{settled():Promise<unknown>})=>await handle.settled().then(()=>assert.fail('expected a failure'),(error:unknown)=>error) as Error;

test('a withdrawal refused before its notes are chosen reads as not sent, and one whose POST went unanswered stays unknown',async()=>{
 const pool=sharedPool(),wallet=await open();wallet.api=pool.api;
 try{
  for(const [amount,text] of [[100n,'Withdraw at least 330 sats.'],[500n,'No single note covers this amount.']] as const){
   const error=await failureOf(await wallet.withdraw(POOL_ADDRESS,amount));
   assert.deepEqual([error.message,outcomeUnknown(error,true),wallet.inFlight.size],[text,false,0]);
  }
  await pool.fund(wallet,[{amount:600n}]);
  wallet.api=(async(path:string,body?:unknown)=>path==='/spends'?Promise.reject(new Error('no answer')):pool.api(path,body)) as PoolApi;
  const after=await failureOf(await wallet.withdraw(POOL_ADDRESS,500n));
  assert.deepEqual([outcomeUnknown(after,true),wallet.inFlight.size],[true,1],'the POST may have landed, so its note stays held');
 }finally{await wallet.dispose();}
});

test('a link refused before anything is sent reads as not sent, and a claim the pool refused as already spent stays unknown',async()=>{
 const pool=sharedPool(),alice=await open(),carol=await open({secret:'33'.repeat(32)});
 for(const w of [alice,carol])w.api=pool.api;
 try{
  const zero=await failureOf(await alice.mintLink(0n));
  assert.deepEqual([zero.message,outcomeUnknown(zero,true),alice.inFlight.size],['A claim link needs an amount above zero.',false,0]);
  await pool.fund(alice,[{amount:600n}]);await (await alice.mintLink(500n)).settled();
  const token=alice.links()[0]!.token;
  carol.api=(async(path:string,body?:unknown)=>path==='/spends'?Promise.reject(Object.assign(new Error('Refused by the pool.'),{status:400,code:'double-spend'})):pool.api(path,body)) as PoolApi;
  const race=await failureOf(await carol.claimLink(token));
  assert.deepEqual([race.message,outcomeUnknown(race,true)],['Someone claimed this link first, or an earlier claim of it is still pending.',true]);
  carol.api=pool.api;await (await carol.claimLink(token)).settled();
  const empty=await failureOf(await carol.claimLink(token));
  assert.deepEqual([empty.message,outcomeUnknown(empty,true)],['This link is empty or already claimed.',false]);
 }finally{for(const w of [alice,carol])await w.dispose();}
});

test('a shielding whose coin went before its self-send reads as not sent; a failed self-send, or a failure after it, stays unknown',async t=>{
 const a=coin('a'.repeat(64),200),b=coin('b'.repeat(64),300);
 for(const stage of ['gone','send','after'] as const){
  const wallet=await open();
  wallet.getSpendableVtxos=async()=>(stage==='gone'?[a]:[a,b]) as never;
  const send=t.mock.method(Wallet.prototype,'send',async()=>{if(stage==='send')throw new Error('send refused');return 'c'.repeat(64);});
  (wallet as any).depositCoin=async()=>{throw new Error('The deposit coin did not appear in your Arkade wallet.');};
  try{
   const error=await failureOf((await wallet.shield([a,b]))!);await flush();
   const held=[a,b].filter(c=>(wallet as any).used.has(`${c.txid}:${c.vout}`)).length;
   if(stage==='gone')assert.deepEqual([error.message,outcomeUnknown(error,true),held,send.mock.callCount()],['A selected deposit coin is no longer spendable.',false,0,0]);
   else assert.deepEqual([outcomeUnknown(error,true),send.mock.callCount()],[true,1],stage);
   if(stage==='send')assert.equal(held,2,'a self-send that may have gone keeps its coins');
  }finally{send.mock.restore();await wallet.dispose();}
 }
});

test('an exit refused before its withdrawal reads as not sent; one whose withdrawal went unanswered, or that failed after the pool paid, stays unknown',async()=>{
 const wallet=await open(),withdrawn:string[]=[];
 (wallet as any).withdrawal=(to:string)=>{withdrawn.push(to);return {settled:async()=>({railId:'shielded-withdraw'})};};
 try{
  const none=await failureOf(wallet.exitFromPool(1002,'No companion',async()=>exitHandle(),DEST));
  assert.deepEqual([none.message,outcomeUnknown(none,true)],['A private on-chain exit needs the recoverable companion wallet, which is not open. Reload and try again.',false]);
  const foreign=exitPayouts('ark');wallet.swaps=foreign.swaps;
  const key=await failureOf(wallet.exitFromPool(1002,'Foreign key',async()=>exitHandle(),DEST));
  assert.deepEqual([key.message,outcomeUnknown(key,true),withdrawn,foreign.log],['The exit payout key belongs to another Arkade server.',false,[],['reserve 0','release 0 false']]);
  const unanswered=exitPayouts();wallet.swaps=unanswered.swaps;
  (wallet as any).withdrawal=()=>({settled:async()=>{throw Object.assign(new Error('no answer'),{release:false});}});
  const lost=await failureOf(wallet.exitFromPool(1002,'Unanswered',async()=>exitHandle(),DEST));
  assert.deepEqual([lost.message,outcomeUnknown(lost,true)],['no answer',true],'the withdrawal\'s own verdict passes through');
  const paid=exitPayouts();wallet.swaps=paid.swaps;
  (wallet as any).withdrawal=()=>{paid.pay();return {settled:async()=>({railId:'shielded-withdraw'})};};
  const after=await failureOf(wallet.exitFromPool(1002,'Paid',async()=>{throw new Error('batch swap failed');},DEST));
  assert.match(after.message,/^The exit failed after the pool paid 1,002 sats to a fresh single-use key: batch swap failed\. /);
  assert.equal(outcomeUnknown(after,true),true);
 }finally{await wallet.dispose();}
});

test('the shared native guards are not marked: once a payment exists their refusals still read unknown',async t=>{
 const wallet=await open(),input=coin();t.mock.method(Wallet.prototype,'send',async()=>'native');
 const refusal=(run:()=>Promise<unknown>)=>run().then(()=>assert.fail('expected a refusal'),(error:unknown)=>error as Error);
 try{
  (wallet as any).used.add(`${input.txid}:0`);
  const reserved=await refusal(()=>wallet.send({recipients:[{address:POOL_ADDRESS,amount:330}],selectedVtxos:[input] as never}));
  (wallet as any).used.clear();(wallet as any).selfSending=true;
  const preparing=await refusal(()=>wallet.send({recipients:[{address:POOL_ADDRESS,amount:330}]}));
  (wallet as any).selfSending=false;(wallet as any).batchSwaps=false;
  const stream=await refusal(()=>wallet.settle());
  assert.deepEqual([reserved,preparing,stream].map(e=>[e.message.split(' ').slice(0,4).join(' '),outcomeUnknown(e,true)]),[['A selected coin is',true],['A shield deposit coin',true],['Renewal and on-chain exits',true]]);
 }finally{await wallet.dispose();}
});

const refusedChoice=[
 ['No three notes together cover this amount.',(w:ShieldedWallet)=>w.pay(recipient.address,1000n)],
 ['No single note of this asset covers the amount.',(w:ShieldedWallet)=>w.withdraw(POOL_ADDRESS,50n,{asset:TOKEN,sats:400n})],
 ['No three notes together cover this amount.',(w:ShieldedWallet)=>w.mintLink(1000n)],
] as const;

test('a payment the account refuses while choosing its notes reads as not sent, in its own words',async()=>{
 for(const [text,run] of refusedChoice){
  const wallet=await open();let posts=0;
  try{
   const pool=await fundPrivate(wallet,[{amount:40n,asset:assetFieldOfId(TOKEN)},{amount:400n},{amount:500n}]);
   wallet.api=(async(path:string,body?:unknown)=>{if(path==='/spends')posts++;return pool.api(path,body as never);}) as PoolApi;
   let thrown:unknown;const seen=(e:unknown)=>{thrown=e;throw e;},pay=wallet.account.pay.bind(wallet.account),withdrawAsset=wallet.account.withdrawAsset.bind(wallet.account);
   wallet.account.pay=(...args)=>pay(...args).catch(seen);wallet.account.withdrawAsset=(...args)=>withdrawAsset(...args).catch(seen);
   const error=await failureOf(await run(wallet));
   assert.deepEqual([error.message,outcomeUnknown(error,true),(error as {release?:unknown}).release,wallet.inFlight.size,posts],[text,false,true,0,0]);
   assert.deepEqual(failedSend(error,true),{unknown:false,error:text},'the Send sheet says Not sent, with the account\'s own sentence');
   assert.equal(error.cause,thrown,'the mark keeps the account\'s own error as its cause, so a code down its chain still counts');
  }finally{await wallet.dispose();}
 }
});

test('the mark reaches only the first choice: a failure before it, and a rebuild that fails after an attempt, keep their own verdict',async()=>{
 for(const [text,run] of refusedChoice){
  const before=await open();
  try{
   await fundPrivate(before,[{amount:40n,asset:assetFieldOfId(TOKEN)},{amount:400n},{amount:500n}]);(before as any).offline=true;
   const error=await failureOf(await run(before));
   assert.deepEqual([error.message,outcomeUnknown(error,true)],['The pool has not checked this wallet yet.',true],`what runs before the choice keeps today's verdict, instead of: ${text}`);
  }finally{await before.dispose();}
 }
 for(const run of [(w:ShieldedWallet)=>w.pay(recipient.address,100n),(w:ShieldedWallet)=>w.mintLink(100n),(w:ShieldedWallet)=>w.withdraw(POOL_ADDRESS,400n)]){
  const wallet=await open(),refused=new Error('the rebuilt leg would not balance');let builds=0;
  try{
   const pool=await fundPrivate(wallet,[{amount:500n}]),spend=wallet.account.spend.bind(wallet.account);
   wallet.account.spend=((...args:Parameters<typeof spend>)=>++builds===1?spend(...args):Promise.reject(refused)) as typeof wallet.account.spend;
   wallet.api=(async(path:string,body?:unknown)=>path==='/spends'?(()=>{throw Object.assign(new Error('stale anchor'),{status:400,code:'stale-anchor'});})():pool.api(path,body as never)) as PoolApi;
   const error=await failureOf(await run(wallet));
   assert.deepEqual([error.message,builds,error.cause===refused,outcomeUnknown(error,true)],['the rebuilt leg would not balance',2,true,false],'submit wrapped the rebuild once, and the first choice\'s mark did not');
  }finally{await wallet.dispose();}
 }
 const already=await open();
 try{
  const low=await failureOf(await already.withdraw(POOL_ADDRESS,100n));
  assert.deepEqual([low.message,outcomeUnknown(low,true),(low.cause as {release?:unknown}).release],['Withdraw at least 330 sats.',false,undefined],'the flow\'s own released refusal passes through, its plain cause not wrapped twice');
 }finally{await already.dispose();}
});

const HELD_TEXT='Some of your notes are held by an earlier payment or wallet task, so this amount is not available right now. Check Activity before you try again.';
const causes=(error:unknown)=>{const out:string[]=[];for(let e=error,n=0;e instanceof Error&&n<16;e=e.cause,n++)out.push(e.message);return out;};
const heldCases=[
 ['a payment',[{amount:200n},{amount:200n},{amount:200n}],(w:ShieldedWallet)=>w.pay(recipient.address,500n),'No three notes together cover this amount.'],
 ['a claim link',[{amount:200n},{amount:200n},{amount:200n}],(w:ShieldedWallet)=>w.mintLink(500n),'No three notes together cover this amount.'],
 ['a withdrawal',[{amount:500n}],(w:ShieldedWallet)=>w.withdraw(POOL_ADDRESS,400n),'No single note covers this amount.'],
 ['an asset withdrawal',[{amount:40n,asset:assetFieldOfId(TOKEN)},{amount:500n}],(w:ShieldedWallet)=>w.withdraw(POOL_ADDRESS,40n,{asset:TOKEN}),'Withdrawing an asset needs a BTC note of at least 330 sats for its carrier.'],
] as const;

test('a refusal only held notes cause says the notes are held, and keeps the account\'s own refusal as its cause',async()=>{
 const seen:unknown[]=[];
 for(const [label,notes,run,refusal] of heldCases){
  const wallet=await open();let posts=0;
  try{
   const pool=await fundPrivate(wallet,[...notes]);
   wallet.api=(async(path:string,body?:unknown)=>{if(path==='/spends')posts++;return pool.api(path,body as never);}) as PoolApi;
   wallet.notes.inFlight.add(wallet.account.notes()[0]!.nullifier);
   const before=new Set(wallet.inFlight),error=await failureOf(await run(wallet));
   seen.push([label,error.message,(error as {release?:unknown}).release,outcomeUnknown(error,true),failedSend(error,true),causes(error).includes(refusal),posts,[...wallet.inFlight].join()===[...before].join()]);
  }finally{await wallet.dispose();}
 }
 assert.deepEqual(seen,heldCases.map(([label])=>[label,HELD_TEXT,true,false,{unknown:false,error:HELD_TEXT},true,0,true]));
});

test('a hold the journal alone reports still reads as held, through the getter the choice calls',async()=>{
 const wallet=await open();
 try{
  await fundPrivate(wallet,[{amount:500n}]);
  const held=new Set([wallet.account.notes()[0]!.nullifier]);(wallet as any).pendingNullifiers=()=>held;
  const error=await failureOf(await wallet.withdraw(POOL_ADDRESS,400n));
  assert.deepEqual([error.message,wallet.notes.inFlight.size,causes(error).includes('No single note covers this amount.')],[HELD_TEXT,0,true]);
 }finally{await wallet.dispose();}
});

test('a refusal only freeing both holds would fix still says the notes are held',async()=>{
 const wallet=await open();
 try{
  await fundPrivate(wallet,[{amount:200n},{amount:200n},{amount:200n}]);
  for(const note of wallet.account.notes().slice(0,2))wallet.notes.inFlight.add(note.nullifier);
  const error=await failureOf(await wallet.pay(recipient.address,500n));
  assert.deepEqual([error.message,wallet.notes.inFlight.size,causes(error).includes('No three notes together cover this amount.')],[HELD_TEXT,2,true]);
 }finally{await wallet.dispose();}
});

test('a hold released while the choice runs still reads as held',async()=>{
 const wallet=await open();
 try{
  await fundPrivate(wallet,[{amount:300n},{amount:300n}]);
  const note=wallet.account.notes()[0]!.nullifier;wallet.notes.inFlight.add(note);
  const account=wallet.account,real=account.pay.bind(account);let calls=0;
  account.pay=((...args:Parameters<typeof real>)=>++calls>1?real(...args):real(...args).catch((error:unknown)=>{wallet.notes.inFlight.delete(note);throw error;})) as typeof account.pay;
  const error=await failureOf(await wallet.pay(recipient.address,500n));
  assert.deepEqual([error.message,calls],[HELD_TEXT,2]);
 }finally{await wallet.dispose();}
});

test('two payments started together never choose one note, and the second says the note is held',async()=>{
 const wallet=await open(),proof=deferred<void>(),reached=deferred<void>();
 let proofs=0,posts=0;
 // Only the first proof waits: a second choice of the same note must then reach the pool and be counted, not block on this gate.
 wallet.prover={prove:async()=>{if(++proofs===1){reached.resolve();await proof.promise;}return {pi_a:[],pi_b:[],pi_c:[]};}};
 try{
  const pool=await fundPrivate(wallet,[{amount:500n}]);
  wallet.api=(async(path:string,body?:unknown)=>{if(path==='/spends'){posts++;throw new Error('a second copy reached the pool');}return pool.api(path,body as never);}) as PoolApi;
  (wallet as any).pendingNullifiers=()=>new Set<bigint>();
  const first=wallet.pay(recipient.address,400n),second=wallet.pay(recipient.address,400n);
  const [,handle]=await Promise.all([first,second]);await reached.promise;
  const error=await failureOf(handle);
  assert.deepEqual([error.message,posts,wallet.notes.inFlight.size],[HELD_TEXT,0,1],'the first holds the only note; the second is told so and never posts');
 }finally{proof.resolve();await wallet.dispose();}
});

test('a shortfall that holds would not fix keeps the account\'s own sentence, and runs the choice once when nothing is held',async()=>{
 for(const [label,held,expected,builds] of [['held but still short',true,'No three notes together cover this amount.',2],['nothing held',false,'No three notes together cover this amount.',1]] as const){
  const wallet=await open();let runs=0;
  try{
   await fundPrivate(wallet,[{amount:300n},{amount:300n},{amount:300n},{amount:300n}]);
   const pay=wallet.account.pay.bind(wallet.account);
   wallet.account.pay=((...args:Parameters<typeof pay>)=>{runs++;return pay(...args);}) as typeof wallet.account.pay;
   if(held)wallet.notes.inFlight.add(wallet.account.notes()[0]!.nullifier);
   const error=await failureOf(await wallet.pay(recipient.address,1000n));
   assert.deepEqual([error.message,runs,(error as {release?:unknown}).release],[expected,builds,true],label);
  }finally{await wallet.dispose();}
 }
});

test('a refusal whose cause says the outcome is open stays open, and is never re-run',async()=>{
 const wallet=await open(),open_=new Error('lost',{cause:Object.assign(new Error('no answer'),{release:false})});let runs=0;
 try{
  await fundPrivate(wallet,[{amount:500n},{amount:500n}]);
  wallet.account.pay=(()=>{runs++;return Promise.reject(open_);}) as typeof wallet.account.pay;
  wallet.notes.inFlight.add(wallet.account.notes()[0]!.nullifier);
  const error=await failureOf(await wallet.pay(recipient.address,400n));
  assert.deepEqual([error.message,outcomeUnknown(error,true),runs],['lost',true,1]);
 }finally{await wallet.dispose();}
});

const UNCHECKED_TEXT='Payments from the pool wait until it has checked this wallet\'s notes.';
const INVOICE='lntbs210n1p4dpvmxpp58d4nqkxz5htt4ctfhyvfqnx0947fyp4uvdyg3g9j6xhahn2dytrqdqqcqzzsxqyz5vqsp5nxkcjl99y7h0uyp34xwgw6cldflucq8r7ssk06vylsjld60lfzps9qxpqysgqrf3yfzavh34pu5t8ee9perqp35z6534k6q3m5v5xckdrm4l869yrxrm4pxslwvqtzql96m69hq7sxwptw5fry9u8h3twyrdenungqxcqafud53';
const refusedAs=(message:string)=>(error:unknown)=>{assert.deepEqual([errorText(error),(error as {release?:unknown}).release,outcomeUnknown(error,true)],[message,true,false]);return true;};

test('a private payment above the three largest free notes is refused at its quote, released, as held when held notes would cover it, else in the Send form\'s limit line',async()=>{
 const wallet=await open(),route=(amount:number,units?:bigint)=>wallet.router().route({raw:recipient.address,amount,...(units?{assets:[{assetId:TOKEN,amount:units}]}:{})});
 try{
  await fundPrivate(wallet,[{amount:100n},{amount:200n},{amount:300n},{amount:400n},{amount:500n},{amount:9_007_199_254_740_993n,asset:assetFieldOfId(TOKEN)}]);
  wallet.notes.inFlight.add(wallet.account.notes().find(n=>n.amount===500n)!.nullifier);
  assert.deepEqual([(await route(900)).railId,(await route(330,9_007_199_254_740_993n)).railId],['shielded','shielded']);
  for(const amount of [901,1200])await assert.rejects(route(amount),refusedAs(HELD_TEXT),String(amount));
  await assert.rejects(route(1201),refusedAs('You can send up to 900 sats privately in one payment.'));
  await assert.rejects(route(330,9_007_199_254_740_994n),refusedAs('Up to 9,007,199,254,740,993 units available privately.'));
  assert.equal(wallet.inFlight.size,1,'no quote chose a note');
 }finally{await wallet.dispose();}
});

test('an unchecked wallet refuses every quote its notes would pay, released, before choosing one; each Lightning rail\'s own quote asks no Lightning-address service first; Arkade coins still pay',async()=>{
 const {wallet}=await offlineWallet(),decoded=ArkAddress.decode(POOL_ADDRESS),elsewhere=new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(7),decoded.hrp).encode(),btc=bech32.encode('tb',[0,...bech32.toWords(new Uint8Array(20).fill(1))]),asked:string[]=[];
 const fetchImpl=async(input:string|URL)=>{
  const url=new URL(String(input)),option=url.searchParams.get('paymentOption');asked.push(url.pathname);
  return Response.json(url.pathname.endsWith('/bob')?{tag:'payRequest',callback:'https://pay.example/cb',minSendable:1000,maxSendable:100_000_000,metadata:'[["text/plain","bob"]]',paymentOptions:['shielded','arkade','lightning'].map(type=>({id:type,type}))}
   :option==='lightning'?{pr:INVOICE,routes:[]}:{status:'OK',paymentOption:option,paymentDestination:option==='shielded'?recipient.address:elsewhere});
 };
 try{
  for(const raw of [recipient.address,elsewhere,btc])await assert.rejects(wallet.router().route({raw,amount:400}),refusedAs(UNCHECKED_TEXT),raw);
  for(const rail of lightningRails(wallet,exitPayouts().swaps!,fetchImpl as typeof fetch))
   await assert.rejects(rail.quote({raw:rail.id==='lightning'?INVOICE:'bob@pay.example',amount:21},{} as never),refusedAs(UNCHECKED_TEXT),rail.id);
  assert.deepEqual(asked,[]);
  wallet.getSpendableVtxos=async()=>[{value:1000}] as never;
  assert.deepEqual([(await wallet.router().route({raw:POOL_ADDRESS,amount:500})).railId,(await wallet.router().route({raw:btc,amount:600})).railId,wallet.inFlight.size],['ark','onchain',0]);
 }finally{await wallet.dispose();}
});

test('the withdrawal\'s own build is marked whatever it says, and a synchronous refusal of the choice is marked too',async()=>{
 const built=await open();
 try{
  await fundPrivate(built,[{amount:500n}]);
  built.account.spend=(()=>Promise.reject(new Error('the prover said no'))) as typeof built.account.spend;
  const error=await failureOf(await built.withdraw(POOL_ADDRESS,400n));
  assert.deepEqual([error.message,(error as {release?:unknown}).release],['the prover said no',true]);
 }finally{await built.dispose();}
 const sync=await open();
 try{
  await fundPrivate(sync,[{amount:500n}]);
  sync.prover={...prover,joinReady:()=>{throw new Error('join flag unreadable');}};
  const error=await failureOf(await sync.pay(recipient.address,400n));
  assert.deepEqual([error.message,(error as {release?:unknown}).release],['join flag unreadable',true]);
 }finally{await sync.dispose();}
});

test('renew says it started only right before it settles, and passes every error through as it came',async t=>{
 const wallet=await open(),read=new Error('read failed'),refused=new Error('settle refused');let calls=0,seen=-1,fail=false;
 const started=()=>{calls++;};
 t.mock.method(Wallet.prototype,'settle',async()=>{seen=calls;if(fail)throw refused;return 'renewed';});
 (wallet as any).sync=async()=>0;
 try{
  wallet.coins=async()=>{throw read;};
  assert.equal(await wallet.renew(started).catch((error:unknown)=>error),read);assert.equal(calls,0);
  wallet.coins=async()=>[coin()];
  assert.equal(await wallet.renew(started),undefined);assert.equal(calls,0,'nothing needed renewing');
  wallet.coins=async()=>[{...coin(),expiresAt:Date.now()}];(wallet as any).nativeOperations=1;
  assert.equal(await wallet.renew(started),undefined);assert.equal(calls,0,'held off by a native operation');
  (wallet as any).nativeOperations=0;
  assert.equal(await wallet.renew(started),'renewed');assert.deepEqual([seen,calls],[1,1]);
  fail=true;
  assert.equal(await wallet.renew(started).catch((error:unknown)=>error),refused);assert.deepEqual([seen,calls],[2,2]);
 }finally{await wallet.dispose();}
});

test('renew reports nothing-due once without starting settlement',async()=>{
 const wallet=await open(),skips:string[]=[];let starts=0;
 wallet.coins=async()=>[coin()];
 try{
  const result=await wallet.renew(()=>{starts++;},reason=>{skips.push(reason);});
  assert.deepEqual([result,starts,skips],[undefined,0,['nothing-due']]);
 }finally{await wallet.dispose();}
});

async function setRenewalVtxos(t:TestContext,wallet:ShieldedWallet,states:readonly {isSwept:boolean;expiresAt?:Date;expiresAtHeight?:number}[]){
 const script=hex.encode(ArkAddress.decode(await wallet.getAddress()).pkScript),manager=await wallet.getContractManager();
 const [contract]=await manager.getContracts({script});
 assert.ok(contract);
 const vtxos=states.map((state,vout)=>({...coin(),vout,script,createdAt:new Date(1),isSpent:false,isUnrolled:false,isPreconfirmed:true,commitmentTxIds:[],...state}));
 t.mock.method(manager,'getContractsWithVtxos',async()=>[{contract,vtxos}]);
}

test('coin discovery keeps swept state even without a timestamp',async t=>{
 const wallet=await open(),expiry=new Date(1);
 try{
  await setRenewalVtxos(t,wallet,[{isSwept:true,expiresAt:expiry},{isSwept:false,expiresAt:expiry},{isSwept:true,expiresAtHeight:123},{isSwept:true}]);
  assert.deepEqual(await wallet.coins(),[
   {...coin(),swept:true,expiresAt:1},
   {...coin(),vout:1,swept:false,expiresAt:1},
   {...coin(),vout:2,swept:true},
   {...coin(),vout:3,swept:true},
  ]);
 }finally{await wallet.dispose();}
});

for(const [name,state,shouldRenew] of [
 ['a swept coin due by timestamp',{isSwept:true,expiresAt:new Date(1)},true],
 ['a past-expiry unswept coin',{isSwept:false,expiresAt:new Date(1)},true],
 ['a swept coin with height-only expiry',{isSwept:true,expiresAtHeight:123},false],
 ['a swept coin without expiry',{isSwept:true},false],
 ['a swept coin outside the renewal window',{isSwept:true,expiresAt:new Date(Date.now()+26*3600_000)},false],
] as const)test(`renew ${shouldRenew?'calls settle once with':'leaves alone'} ${name}`,async t=>{
 const wallet=await open();
 try{
  await setRenewalVtxos(t,wallet,[state]);
  const settle=t.mock.method(wallet,'settle',async()=>'renewed');
  assert.equal((await wallet.coins()).length,1);
  assert.deepEqual([await wallet.renew(),settle.mock.calls.map(call=>call.arguments)],shouldRenew?['renewed',[[]]]:[undefined,[]]);
 }finally{await wallet.dispose();}
});
