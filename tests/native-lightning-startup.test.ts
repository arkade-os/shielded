import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setImmediate as flush} from 'node:timers/promises';
import 'fake-indexeddb/auto';
import {DefaultVtxo,EsploraProvider,MnemonicIdentity,RestIndexerProvider,SingleKey,Wallet,getNetwork} from '@arkade-os/sdk';
import {InMemoryAssetSwapRepository,type SwapClient,type SwapClientConfig} from '@arkade-os/swap';
import {hex} from '@scure/base';
import info from './fixtures/ark-info.json' with {type:'json'};
import {recoveryPhraseOf} from '../packages/protocol/src/wallet-keys.ts';
import {AsyncQueue,IsolatedIndexerProvider,IsolatedOnchainProvider,answeredHere} from '../src/native/providers.ts';
import {createLightningWallet,createPrivateLightning,lightningOwner} from '../src/shielded/lightning-wallet.ts';
import {InMemoryLightningRepository} from '../src/shielded/lightning-repository.ts';
import {createLnurlReceive} from '../src/shielded/lnurl-receive.ts';
import type {ShieldedWallet} from '../src/shielded/wallet.ts';
import {startPageLightning} from '../app/src/shielded-page.ts';

const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};};
const realSetTimeout=setTimeout,realClearTimeout=clearTimeout;
const bounded=async<T,>(promise:Promise<T>,stage:string,timeout=30_000)=>{
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{return await Promise.race([promise,new Promise<never>((_resolve,reject)=>{timer=realSetTimeout(()=>reject(new Error(`${stage} did not complete`)),timeout);})]);}
 finally{realClearTimeout(timer);}
};
async function fixture(){
 const secret=hex.encode(crypto.getRandomValues(new Uint8Array(32))),identity=MnemonicIdentity.fromMnemonic(recoveryPhraseOf(secret),{isMainnet:false});
 const pubKey=await identity.xOnlyPublicKey(),baseline=new Set<string>(),defaultReads=[...new Set(
  [info.signerPubkey,...info.deprecatedSigners.map(row=>row.pubkey)]
   .flatMap(signer=>[info.unilateralExitDelay,info.boardingExitDelay].map(delay=>({signer,delay})))
   .map(({signer,delay})=>hex.encode(new DefaultVtxo.Script({pubKey,serverPubKey:hex.decode(signer.slice(-64)),csvTimelock:{type:'seconds',value:BigInt(delay)}}).pkScript)),
 )];
 for(const row of defaultReads)baseline.add(row);
 for(const signer of [info.signerPubkey,...info.deprecatedSigners.map(row=>row.pubkey)])for(const delay of [info.unilateralExitDelay,info.boardingExitDelay])
  baseline.add(hex.encode(new DefaultVtxo.Script({pubKey,serverPubKey:hex.decode(signer.slice(-64)),csvTimelock:{type:'seconds',value:BigInt(delay)}}).pkScript));
 const boot=deferred(),bootEntered=deferred(),payout=deferred(),payoutEntered=deferred(),readScripts=new Set<string>(),payoutScripts=new Set<string>();
 let held=true,holdPayout=false,subscribed=0;
 const base=new RestIndexerProvider('https://ark.example');
 base.getVtxos=async options=>{
  const script=options!.scripts![0]!;readScripts.add(script);
  if(!baseline.has(script)&&options!.after!==undefined&&!payoutScripts.has(script)&&held){bootEntered.resolve();await boot.promise;}
  if(!baseline.has(script)&&options!.after===undefined&&holdPayout){payoutScripts.add(script);payoutEntered.resolve();await payout.promise;}
  return {vtxos:[]};
 };
 base.subscribeForScripts=async()=>`subscription-${++subscribed}`;
 base.unsubscribeForScripts=async()=>{};
 base.getSubscription=(_id,signal)=>{const queue=new AsyncQueue();signal.addEventListener('abort',()=>queue.end(),{once:true});return queue as ReturnType<Wallet['indexerProvider']['getSubscription']>;};
 const indexer=new IsolatedIndexerProvider('https://ark.example',undefined,base,60_000);
 const providers={arkProvider:{getInfo:async()=>info},indexerProvider:indexer,onchainProvider:{getCoins:async()=>[],getTransactions:async()=>[],getChainTip:async()=>({height:1,time:1}),watchAddresses:async()=>()=>{}}};
 return {secret,pubKey,baseline,providers:providers as unknown as Parameters<typeof createLightningWallet>[1],indexer,bootEntered,payoutEntered,readScripts,
  get bootHeld(){return held;},get payoutHeld(){return holdPayout;},
  releaseBoot(){held=false;boot.resolve();},holdPayout(){holdPayout=true;},releasePayout(){holdPayout=false;payout.resolve();}};
}

test('the companion opens watching one index either side of its watermark',async t=>{
 const f=await fixture(),inspected=new Error('creation inspected');let seen:unknown;
 t.mock.method(Wallet,'create',async(config:{lookAheadWindow?:unknown})=>{seen=config.lookAheadWindow;throw inspected;});
 await assert.rejects(createLightningWallet(f.secret,f.providers),error=>error===inspected);
 assert.equal(seen,1);
});

test('a live companion has its own plain boarding addresses answered on the device, until it is disposed',async t=>{
 const f=await fixture(),asked:string[]=[];
 f.releaseBoot();
 t.mock.method(EsploraProvider.prototype,'getCoins',(async(address:string)=>{asked.push(address);return [];}) as never);
 const wallet=await createLightningWallet(f.secret,{...f.providers,lazyInitialization:true});
 const addresses=[...await answeredHere()],provider=new IsolatedOnchainProvider('https://chain.example/api');
 try{
  assert.ok(addresses.length>0);
  const boarding=new Set(await wallet.getBoardingAddresses());
  assert.ok(addresses.every(address=>boarding.has(address)),'every answered address is one of its boarding addresses');
  for(const address of addresses)assert.deepEqual(await provider.getCoins(address),[]);
  await provider.getCoins('somebody-else');
  assert.deepEqual(asked,['somebody-else']);
 }finally{await wallet.dispose();}
 await provider.getCoins(addresses[0]!);
 assert.deepEqual(asked,['somebody-else',addresses[0]]);
});

test('the companion opens without asking the explorer, also where the operator has retired keys',async t=>{
 const f=await fixture(),asked:string[]=[],read=async(address:string)=>{asked.push(address);return [];};
 f.releaseBoot();
 t.mock.method(EsploraProvider.prototype,'getCoins',read as never);t.mock.method(EsploraProvider.prototype,'getTransactions',read as never);
 t.mock.method(EsploraProvider.prototype,'watchAddresses',(async(addresses:string[])=>{asked.push(...addresses);return ()=>{};}) as never);
 const onchainProvider=Object.assign(new IsolatedOnchainProvider('https://chain.example/api'),{getChainTip:async()=>({height:1,time:1})}) as unknown as typeof f.providers.onchainProvider;
 const wallet=await createLightningWallet(f.secret,{...f.providers,onchainProvider,lazyInitialization:true});
 try{
  await flush();
  assert.equal((await answeredHere()).size,1+info.deprecatedSigners.length,'one plain boarding address for each operator key');
  assert.deepEqual(asked,[]);
 }finally{await wallet.dispose();f.indexer.retire();}
});

test('where an operator gives boarding and exit one delay, the receive script stays with the explorer',async()=>{
 const f=await fixture();f.releaseBoot();
 const arkProvider={getInfo:async()=>({...info,boardingExitDelay:info.unilateralExitDelay})} as unknown as typeof f.providers.arkProvider;
 const wallet=await createLightningWallet(f.secret,{...f.providers,arkProvider,lazyInitialization:true});
 try{
  assert.ok((await wallet.getBoardingAddresses()).includes(wallet.offchainTapscript.onchainAddress(wallet.network)),'its boarding script is the receive script');
  assert.deepEqual([...await answeredHere()],[]);
 }finally{await wallet.dispose();}
});

test('native Lightning can bind its payouts without holding the unified address behind swap startup',async t=>{
 const f=await fixture(),journal=new InMemoryLightningRepository(),stages:string[]=[];let active=true,binds=0,finished=0;
 const payoutRegistered=deferred();
 const main={self:{owner:1n},pool:{status:{pool:{token:'pool'}}},changed(){},getAddress:async()=>'test-address'} as unknown as ShieldedWallet;
 const clientFactory=()=>({ready:Promise.resolve(),start:async()=>{},onUpdate:()=>()=>{},[Symbol.asyncDispose]:async()=>{}}) as unknown as SwapClient;
 const aliases:unknown[]=[],receiver={handle:'ab'.repeat(32),username:null,lightningAddress:null,domain:'lnurl.example',status:'active',lnurl:'LNURL1SESSION',nameless:true,sessionLnurl:'LNURL1SESSION'};
 const fetcher=async(url:string,init?:RequestInit)=>{
  if(url.endsWith('/lnurl/address')){if(init?.method==='POST'){aliases.push(receiver);return Response.json(receiver);}return Response.json(aliases);}
  if(url.endsWith('/arkade')){binds++;return Response.json({ok:true});}
  throw new Error('Unexpected LNURL request');
 };
 const start=startPageLightning({
  pairing:createLightningWallet(f.secret,{...f.providers,lazyInitialization:true}),
  swaps:companion=>createPrivateLightning({wallet:main,companion,journal,clientFactory:clientFactory as (config:SwapClientConfig)=>SwapClient,repositoryFor:()=>new InMemoryAssetSwapRepository(),acquireSession:async()=>async()=>{}}),
  lnurl:async(companion,swaps)=>createLnurlReceive({identity:SingleKey.fromHex('22'.repeat(32)),companion,journal,owner:await lightningOwner(companion),pool:'pool',baseUrl:'https://lnurl.example',fetch:fetcher,watchStartupGraceMs:20,onStage:stage=>stages.push(stage),onPayouts:async rows=>{await (await swaps).registerPayouts(rows);finished++;payoutRegistered.resolve();}}),
  signal:new AbortController().signal,active:()=>active,handOver(){},report(error){throw error;},
 });
 let parts:Awaited<typeof start>;
 try{
  await bounded(f.bootEntered.promise,'first look-ahead read');
  parts=await bounded(start,'Lightning handover');assert.ok(parts);
  assert.equal(f.bootHeld,true,'handover completed with the look-ahead read held');
  t.mock.timers.enable({apis:['setTimeout']});
  f.holdPayout();const unified=parts.lnurl.ensureUnified();
  void unified.catch(()=>{});
  await bounded(f.payoutEntered.promise,'payout hydration');
  assert.deepEqual(stages.slice(0,4),[
   'Reading your saved receiver',
   'Checking the Lightning address service',
   'Registering your unified address',
   'Restoring payout watches',
  ]);
  t.mock.timers.tick(19);await flush();
  assert.equal(stages[4],undefined,'binding waited through the payout grace');
  t.mock.timers.tick(1);await flush();
  assert.equal(stages[4],'Binding your payment routes','binding started at 20 ms while payout hydration was pending');
  const result=await bounded(unified,'unified receiver binding');
  assert.equal(result.lnurl,'LNURL1SESSION');assert.equal(binds,1);
  assert.equal(finished,0);
  assert.equal(f.bootHeld,true);assert.equal(f.payoutHeld,true);
  t.mock.timers.reset();
  f.releasePayout();
  await bounded(payoutRegistered.promise,'payout registration');
  await flush();assert.equal(finished,1);
  const manager=await parts.companion.getContractManager(),[registered]=await parts.lnurl.payouts();
  assert.equal((await manager.getContracts({script:[registered!.script]}))[0]?.watch,'watched');
  f.releaseBoot();await bounded(manager.whenBooted(),'look-ahead completion');assert.equal(f.readScripts.size,7,'the companion watches one index either side of its watermark, not twenty');assert.equal(manager.getSyncState().mode,'online');
  const legacyScript=hex.encode(new DefaultVtxo.Script({pubKey:f.pubKey,serverPubKey:hex.decode(info.signerPubkey.slice(-64)),csvTimelock:{type:'seconds',value:BigInt(info.unilateralExitDelay)}}).pkScript);
   assert.ok(f.readScripts.has(legacyScript),'fixture actually read the default legacy funding script');
  }finally{
  t.mock.timers.reset();active=false;f.releaseBoot();f.releasePayout();parts??=await start;
  let disposalError:unknown;
  for(let i=0;i<10;i++){
   try{await parts?.lnurl.dispose();disposalError=undefined;break;}catch(error){disposalError=error;await new Promise(resolve=>setTimeout(resolve,10));}
  }
  await parts?.swaps[Symbol.asyncDispose]();await parts?.companion.dispose();f.indexer.retire();await journal[Symbol.asyncDispose]();
  if(disposalError)throw disposalError;
  }
});

test('the companion answers its own boarding addresses from the moment it is constructed, before its create resolves',async()=>{
 const f=await fixture();let ready=false;const opening=createLightningWallet(f.secret,f.providers).then(wallet=>{ready=true;return wallet;});
 try{
  await bounded(f.bootEntered.promise,'first look-ahead read',5_000);await new Promise(resolve=>setImmediate(resolve));
  // The SDK watches these addresses from inside create, so a registration that waits for create is too late.
  assert.deepEqual([ready,(await answeredHere()).size>0],[false,true]);
 }finally{f.releaseBoot();const wallet=await opening;await wallet.dispose();f.indexer.retire();}
});

for(const [name,boardingExitDelay] of [['under a retired operator key',info.boardingExitDelay],['when boarding and exit delays are equal',info.unilateralExitDelay]] as const)
 test(`a private transport asks the explorer for the script a receive address resolves to, ${name}`,async t=>{
  const f=await fixture(),asked:string[]=[],network=getNetwork('mutinynet'),served={...info,boardingExitDelay};
  f.releaseBoot();
  t.mock.method(EsploraProvider.prototype,'getCoins',(async(address:string)=>{asked.push(address);return [];}) as never);
  const wallet=await createLightningWallet(f.secret,{...f.providers,arkProvider:{getInfo:async()=>served} as never,lazyInitialization:true});
  try{
   const signer=boardingExitDelay===info.boardingExitDelay?info.deprecatedSigners[0]!.pubkey:served.signerPubkey;
   const receive=new DefaultVtxo.Script({pubKey:f.pubKey,serverPubKey:hex.decode(signer.slice(-64)),csvTimelock:{type:'seconds',value:BigInt(served.unilateralExitDelay)}}).onchainAddress(network);
   const provider=new IsolatedOnchainProvider('https://chain.example/api');
   assert.deepEqual(await provider.getCoins(receive),[]);
   assert.deepEqual(asked,[receive],'an address a person was given is never answered on the device');
  }finally{await wallet.dispose();f.indexer.retire();}
 });

test('a companion whose create fails after its constructor leaves nothing answered on the device',async t=>{
 const f=await fixture(),before=(await answeredHere()).size;
 f.releaseBoot();
 t.mock.method(Wallet.prototype,'getVtxoManager',async()=>{throw new Error('the boot failed');});
 try{
  await assert.rejects(createLightningWallet(f.secret,f.providers),/the boot failed/);
  assert.equal((await answeredHere()).size,before,'a registration no live wallet stands behind would hide an address for the session');
 }finally{f.indexer.retire();}
});

test('the default companion still waits for SDK HD look-ahead initialization',async()=>{
 const f=await fixture();let ready=false;const opening=createLightningWallet(f.secret,f.providers).then(wallet=>{ready=true;return wallet;});
 try{await bounded(f.bootEntered.promise,'first look-ahead read',5_000);await new Promise(resolve=>setImmediate(resolve));assert.equal(ready,false);}
 finally{f.releaseBoot();const wallet=await opening;await wallet.dispose();f.indexer.retire();}
});
