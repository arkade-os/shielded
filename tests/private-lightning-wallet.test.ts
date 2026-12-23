import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {indexedDB} from 'fake-indexeddb';
import {ArkAddress,ConditionMultisigTapscript,ConditionWitness,ContractManager,DefaultVtxo,InMemoryContractRepository,InMemoryWalletRepository,MnemonicIdentity,P2A,ProviderUnavailableError,SingleKey,Transaction,UnilateralExit,VtxoScript,contractPreimage,deriveDescriptorLeafPubKey,getNetwork,onchainRail,provisionClaimSecret,provisionRefundKey,resolveDescriptorSigner,sequenceToTimelock,setArkPsbtField,timelockToSequence,type Wallet} from '@arkade-os/sdk';
import {Script,ScriptNum} from '@scure/btc-signer';
import {ExecutorContractHandler,OperatorKeyTweak,Wallet as RealWallet,getArkPsbtFields,type VirtualCoin} from '@arkade-os/sdk';
import operatorInfo from './fixtures/ark-info.json' with {type:'json'};
import {bitcoinMinimum,forwardBitcoin} from '../src/shielded/bitcoin-receive.ts';
import {sha256} from '@noble/hashes/sha2.js';
import {ripemd160} from '@noble/hashes/legacy.js';
import {InMemoryAssetSwapRepository,UnsupportedRoute,btcOn,type Quote,type SwapClient,type SwapClientConfig,type SwapRecord,type SwapUpdate} from '@arkade-os/swap';
import {ONCHAIN_CLAIM_MARGIN_SECONDS,nextOnchainAction,preimageForSwapRecord} from '@arkade-os/swap/protocol';
import {resolveRoute} from '@arkade-os/swap/advanced';
import {schnorr} from '@noble/curves/secp256k1.js';
import {base64,hex} from '@scure/base';
import {recoveryPhraseOf} from '../packages/protocol/src/wallet-keys.ts';
import {destinationFieldOf} from '../packages/protocol/src/rollup/notes.ts';
import {rollupAddressOf} from '../packages/protocol/src/rollup/wallet.ts';
import {IndexedDbLightningRepository,InMemoryLightningRepository,type LightningRepository} from '../src/shielded/lightning-repository.ts';
import {LightningSessionBusy,artifactWallet,createPrivateLightning,exitReservation,lightningOwner,lightningSigner,materializeLightningArtifact,type PrivateLightningService} from '../src/shielded/lightning-wallet.ts';
import {PAYOUT_FLOOR_MS,ShieldedWallet} from '../src/shielded/wallet.ts';
import {checkRecoveryWitnessRepair,completeRecoveryWitnesses} from '../src/shielded/lightning-exit-witness.ts';
import {recoveryLock} from '../src/shielded/lightning-recovery.ts';
import {submitLightningSpend,validateLightningSpend,type LightningSpendRecord} from '../src/shielded/lightning-spend.ts';
import {LightningSwapRepository} from '../src/shielded/lightning-receipt.ts';
import {outcomeUnknown,pageActivityHistory,pagePaymentRoute,pageQuoteRoute,pageQuotes,paymentStage} from '../app/src/shielded-page.ts';
import {NO_SWAP_LINE,UNCHECKED_NOTES,noSwapErrorText} from '../app/src/rollup-client.ts';
import {receiveBranch,receiveDestination} from '../src/shielded/lnurl-receive.ts';
import {PRIVATE_PAYOUT_WINDOW} from '../src/shielded/network-privacy.ts';
import {IsolatedIndexerProvider} from '../src/native/providers.ts';
import {CSVMultisigTapscript,PaymentRouter,UnifiedHTLC} from '@arkade-os/sdk';
import {createSwapClient} from '@arkade-os/swap';
import {Address,OutScript} from '@scure/btc-signer';
import {lightningRails} from '../src/shielded/lightning.ts';
import {NoteShortfall,SHIELDED_PRIORITY} from '../src/shielded/rails.ts';

globalThis.indexedDB=indexedDB;
const owner='owner',pool='pool',secret='11'.repeat(32);
const root=MnemonicIdentity.fromMnemonic(recoveryPhraseOf(secret),{isMainnet:false});
const server=await SingleKey.fromPrivateKey(new Uint8Array(32).fill(3)).xOnlyPublicKey();
const script=new DefaultVtxo.Script({pubKey:await root.xOnlyPublicKey(),serverPubKey:server,csvTimelock:{type:'seconds',value:1024n}});
function companion(){return {identity:root,network:{hrp:'tark'},arkServerPublicKey:server,offchainTapscript:script,
 getBalance:async()=>{throw new Error('ordinary balance used');},send:async()=>{throw new Error('ordinary selection used');}} as unknown as Wallet;}

test('IndexedDB allocates distinct permanent artifact indices across connections and reload, including unpaid gaps',async()=>{
 const name=`ln-test-${crypto.randomUUID()}`,a=new IndexedDbLightningRepository(name),b=new IndexedDbLightningRepository(name);
 const allocated=await Promise.all(Array.from({length:12},(_,i)=>(i%2?a:b).allocateArtifact(owner,pool,'receive')));
 assert.deepEqual(allocated.map(a=>a.index).sort((a,b)=>a-b),Array.from({length:12},(_,i)=>i));
 await a[Symbol.asyncDispose]();await b[Symbol.asyncDispose]();
 const reloaded=new IndexedDbLightningRepository(name);
 assert.equal((await reloaded.allocateArtifact(owner,'different-pool','send')).index,12);
 assert.equal((await reloaded.allocateArtifact(owner,pool,'send')).index,13);
 assert.equal((await reloaded.artifacts(owner,pool)).length,13);
 await reloaded[Symbol.asyncDispose]();
});

test('the in-memory HD counter stays global when the wallet changes pools',async()=>{
 const journal=new InMemoryLightningRepository();
 assert.equal((await journal.allocateArtifact(owner,'A','send')).index,0);
 assert.equal((await journal.allocateArtifact(owner,'B','receive')).index,1);
 assert.equal((await journal.allocateArtifact(owner,'A','send')).index,2);
});

function spend(id:string,poolName=pool,nullifier='1',hash='03'.repeat(32)):LightningSpendRecord{
 const address=script.address('tark',server).encode();
 return {v:1,id,owner,pool:poolName,reference:hash,kind:'fund',paymentHash:hash,destination:address,amount:'1000',nullifiers:[nullifier],state:'prepared',
  body:{id:crypto.randomUUID().replaceAll('-',''),slot:{anchor:'0',rCur:{epoch:0,root:'0'},nullifiers:[nullifier],commitments:['0','0'],ctDigest:'0',groupId:'0',groupSize:1},publics:['0',nullifier,'0','0','1000','0',String(destinationFieldOf(ArkAddress.decode(address).pkScript.subarray(2)))],proof:{pi_a:[],pi_b:[],pi_c:[]},ciphertext:'00',program:hex.encode(ArkAddress.decode(address).pkScript.subarray(2))}};
}

for(const field of ['legacy','nf0','nf1','deposit','withdraw','asset','destination'] as const)test(`saved Lightning funding rejects inconsistent ${field} public signals without releasing its reservation`,()=>{
 const record=spend('tampered');assert.equal(validateLightningSpend(record,owner,pool),record);
 if(field==='legacy')record.body.publics=['0','0','1000','0','0'];
 else record.body.publics[{nf0:1,nf1:2,deposit:3,withdraw:4,asset:5,destination:6}[field]]='2';
 assert.throws(()=>validateLightningSpend(record,owner,pool),/invalid; its funds remain reserved/);
 assert.equal(record.state,'prepared');assert.deepEqual(record.nullifiers,['1']);
});
test('IndexedDB atomically rejects invoice and nullifier reuse, including a different pool and after reload',async()=>{
 const name=`ln-spends-${crypto.randomUUID()}`,a=new IndexedDbLightningRepository(name),b=new IndexedDbLightningRepository(name),first=spend('first');
 const results=await Promise.allSettled([a.create(first),b.create(spend('second','another-pool','2'))]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 const stored=results[0]!.status==='fulfilled'?first:spend('second','another-pool','2');
 const store=stored.id==='first'?a:b;
 await store.finish(owner,stored.pool,stored.id,{state:'included',txid:'ab'.repeat(32)});
 await assert.rejects(a.create(spend('third','third-pool','3')),/already reserved or paid/);
 if(stored.id==='first')await assert.rejects(a.create(spend('nullifier',pool,'1','04'.repeat(32))),/already reserved/);
 await a[Symbol.asyncDispose]();await b[Symbol.asyncDispose]();
 const reloaded=new IndexedDbLightningRepository(name);
 await assert.rejects(reloaded.create(spend('reloaded','fourth-pool','4')),/already reserved or paid/);
 await reloaded[Symbol.asyncDispose]();
});

test('create-if-absent returns the original durable body when the same logical artifact races',async()=>{
 const name=`ln-idempotent-${crypto.randomUUID()}`,a=new IndexedDbLightningRepository(name),b=new IndexedDbLightningRepository(name);
 const first=spend('same'),second=spend('same',pool,'2');
 const records=await Promise.all([a.create(first),b.create(second)]);
 assert.deepEqual(records[0],records[1]);assert.equal((await a.list(owner,pool)).length,1);
 await a[Symbol.asyncDispose]();await b[Symbol.asyncDispose]();
});

function serviceFixture(){
 const contracts:any[]=[],receivers=new Set<(event:any)=>void>(),funded:any[]=[],shielded:any[]=[],provisioned:string[]=[],starts:string[]=[],closed:string[]=[],live=new Set<string>(),configs:SwapClientConfig[]=[],historyReads:any[][]=[],changes:number[]=[],refreshed:unknown[]=[],watched:[string,string][]=[];
 const manager={createContract:async(params:any)=>{const old=contracts.find(c=>c.script===params.script);if(old)return old;const contract={...params,createdAt:Date.now()};contracts.push(contract);return contract;},getContracts:async()=>contracts,
  getContractsWithVtxos:async(...args:any[])=>{historyReads.push(args);return contracts.map(contract=>({contract,vtxos:contract.vtxos??[]}));},
  refreshOutpoints:async(points:unknown)=>{refreshed.push(points);return [];},setContractWatchState:async(script:string,watch:string)=>{watched.push([script,watch]);},onContractEvent:(fn:any)=>{receivers.add(fn);return()=>receivers.delete(fn);}};
 const base=Object.assign(companion(),{getContractManager:async()=>manager,getVtxos:async()=>[]});
 const ordinaryAddress=script.address('tark',server).encode();
 const wallet={pool:{status:{pool:{token:pool}}},token:pool,used:new Set(),notes:{release:()=>{}},self:{owner:owner},inFlight:new Set(),shieldedNotes:()=>[{amount:5000n,nullifier:1n}],canWithdraw:(n:bigint)=>n<=5000n,restoreLightningSpends:async()=>{},assertOpen:()=>{},reconcileLightningPayout:ShieldedWallet.prototype.reconcileLightningPayout,noteSummary:ShieldedWallet.prototype.noteSummary,assertChecked:ShieldedWallet.prototype.assertChecked,
  changed:()=>changes.push(changes.length),getAddress:async()=>ordinaryAddress,fundLightning:async(...args:any[])=>{funded.push(args);return 'ab'.repeat(32);},shieldLightning:async(...args:any[])=>{shielded.push(args);return {settled:async()=>{}};}} as unknown as ShieldedWallet;
 const repositories=new Map<string,InMemoryAssetSwapRepository>();
 const repositoryFor=(name:string)=>{let repo=repositories.get(name);if(!repo){repo=new InMemoryAssetSwapRepository();repositories.set(name,repo);}return repo;};
 const acquireSession=async(name:string)=>{if(live.has(name))throw new LightningSessionBusy();live.add(name);return async()=>{live.delete(name);};};
 let sequence=0,throwAfterPersist=false,sendOverride:Record<string,unknown>|undefined,terminalOnAccept=false;
 const clientFactory=(config:SwapClientConfig)=>{
  configs.push(config);
  const id=`client-${sequence++}`,listeners=new Set<(u:SwapUpdate)=>void>(),store=config.repository!;
  const resolution=(input:any)=>({give:{corridor:input.via?'lightning':'arkade'},take:{corridor:input.via?'arkade':'lightning'},market:{kind:'card',key:'test'},eligible:1,amount:{value:input.amount??1000n}});
  const getRecords=async()=>{const page=await store.getSwapRecordsPage({limit:100});return page.items;};
  const client={ready:Promise.resolve(),start:async()=>{starts.push(id);},stop:async()=>{},markets:async()=>[],resolve:async(input:any)=>resolution(input),
   quote:async(input:any)=>{
    const receive=!!input.via,view=config.wallet,key=receive?await provisionClaimSecret(view):await provisionRefundKey(view);
    provisioned.push(hex.encode(key.pubkey));
    const giveAsset=receive?'bolt11:mutinynet/slip44:1':'arkade:mutinynet/slip44:1',takeAsset=receive?'arkade:mutinynet/slip44:1':'bolt11:mutinynet/slip44:1';
    return {id:`quote-${sequence++}`,route:{give:{corridor:receive?'lightning':'arkade',asset:giveAsset,instrument:{kind:'wallet'}},take:{corridor:receive?'arkade':'lightning',asset:takeAsset,instrument:{kind:'wallet'}}},give:{asset:giveAsset,amount:1003n},take:{asset:takeAsset,amount:1000n},fee:{asset:giveAsset,amount:3n},lock:{hash:'01'.repeat(32)},expiresAt:Math.floor(Date.now()/1000)+600,market:{kind:'card',key:'test'},...(receive?{artifact:{kind:'invoice',bolt11:'test-invoice'}}:{})} as unknown as Quote;
   },accept:async(q:Quote)=>{
    const address=await config.wallet.getAddress(),lockupPkScript=hex.encode(script.pkScript),lockupAddress=ordinaryAddress;
    const record={...q,family:'rfq',kind:q.route.give.corridor==='arkade'?'lightning_send':'lightning_receive',state:'created',rfqId:'rfq',lockupAddress,lockupPkScript,profile:{},give:{...q.give,amount:String(q.give.amount)},take:{...q.take,amount:String(q.take.amount)},fee:{...q.fee,amount:String(q.fee.amount)},createdAt:1,updatedAt:1} as unknown as SwapRecord;
    await store.saveSwapRecord(record);
    if(throwAfterPersist){throwAfterPersist=false;throw new Error('lost acceptance response');}
    if(q.route.give.corridor==='arkade')await config.wallet.send({address:lockupAddress,amount:1003,...sendOverride});
    const swap={...q,id:`rfq:${q.id}`,family:'rfq',outcome:terminalOnAccept?'paid':'open',createdAt:1,updatedAt:1};
    if(terminalOnAccept)for(const listener of listeners)listener({swap,outcome:'paid',detail:{family:'rfq',state:'settled'}} as unknown as SwapUpdate);
    return swap;
   },onUpdate:(fn:(u:SwapUpdate)=>void)=>{listeners.add(fn);return()=>listeners.delete(fn);},swaps:async()=>getRecords(),
   [Symbol.asyncDispose]:async()=>{closed.push(id);},
  } as unknown as SwapClient;
  return client;
 };
 return {base,wallet,repositoryFor,acquireSession,clientFactory,funded,shielded,provisioned,starts,closed,live,repositories,contracts,receivers,configs,historyReads,changes,refreshed,watched,
  failAccept(){throwAfterPersist=true;},overrideSend(params:Record<string,unknown>){sendOverride=params;},terminalOnAccept(){terminalOnAccept=true;}};
}

test('explicit invoice creation loads cold discovery while startup, history and resolve stay offline',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),calls:string[]=[],unavailable=new Error('DiscoverySnapshotUnavailable');let loaded=false;
 const clientFactory=(config:SwapClientConfig)=>{
  const client=f.clientFactory(config);if(config.policy?.drive!=='readonly')return client;
  return {...client,markets:async()=>{calls.push('markets');loaded=true;return client.markets();},resolve:async(input)=>{calls.push('resolve');if(!loaded)throw unavailable;return client.resolve(input);}} as SwapClient;
 };
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  assert.deepEqual(calls,[]);await service.getActivityHistory();
  for(const listener of f.receivers)listener({type:'connection_reset'});await flushTasks();assert.deepEqual(calls,[]);
  await assert.rejects(service.resolve({give:'bitcoin',via:'lightning',amount:2000n}),error=>error===unavailable);
  assert.deepEqual(calls,['resolve']);assert.deepEqual(await journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool),[]);
  const invoice=await service.receive({via:'lightning',amount:2000n});
  assert.equal(invoice.artifact.kind,'invoice');assert.deepEqual(calls,['resolve','markets','resolve']);
  assert.equal((await journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool)).length,1);assert.equal(f.funded.length,0);
 }finally{await service[Symbol.asyncDispose]();}
});

for(const failedStage of ['markets','resolve'] as const)test(`explicit invoice discovery ${failedStage} failure preserves reservations without allocating an artifact or session`,async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),saved=spend('existing'),failure=new Error(`${failedStage} unavailable`),calls:string[]=[];
 await journal.create(saved);(f.wallet.inFlight as Set<bigint>).add(1n);
 const clientFactory=(config:SwapClientConfig)=>{
  const client=f.clientFactory(config);if(config.policy?.drive!=='readonly')return client;
  return {...client,markets:async()=>{calls.push('markets');if(failedStage==='markets')throw failure;return client.markets();},resolve:async(input)=>{calls.push('resolve');if(failedStage==='resolve')throw failure;return client.resolve(input);}} as SwapClient;
 };
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  await assert.rejects(service.receive({via:'lightning',amount:2000n}),error=>error===failure);
  assert.deepEqual(calls,failedStage==='markets'?['markets']:['markets','resolve']);
  assert.deepEqual(await journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool),[]);assert.deepEqual(await journal.list(owner,pool),[saved]);assert.deepEqual([...f.wallet.inFlight],[1n]);
  assert.equal(f.configs.length,1);assert.equal(f.contracts.length,0);assert.equal(f.live.size,0);assert.equal(f.funded.length,0);assert.equal(f.starts.length,0);
 }finally{await service[Symbol.asyncDispose]();}
});

const flushTasks=async()=>{for(let i=0;i<30;i++)await new Promise<void>(resolve=>setImmediate(resolve));};
for(const described of [false,true])test(`startup repairs an ended send receipt under its session lock without starting a payment client${described?', and reads what it delivered and its description':''}`,async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey());
 const artifact={...await journal.allocateArtifact(ownerKey,pool,'send'),state:'ended' as const,quoteId:'old-quote'};await journal.updateArtifact(ownerKey,pool,artifact);
 const name=`shielded-lightning-${ownerKey}-${pool}-${artifact.id}`,repository=new LightningSwapRepository(name),preimage=new Uint8Array(32).fill(7),paymentHash=hex.encode(sha256(preimage));
 const tx=new Transaction({allowUnknownInputs:true,allowUnknownOutputs:true}),funding='aa'.repeat(32);
 tx.addInput({txid:funding,index:1});tx.addOutput({script:script.pkScript,amount:2113n});setArkPsbtField(tx,0,ConditionWitness,[preimage]);
 const bolt11='lntbs21u1qqqqqqqpp5qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqsdqj23mk7grrdanxvet9wvqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqp5ph6l';
 const saved={id:artifact.quoteId,family:'rfq',kind:'lightning_send',state:'refunded',lockupPkScript:hex.encode(script.pkScript),lock:{hash:paymentHash},profile:{custom:'keep'},fundingTxid:funding,give:{amount:'2113'},...(described?{take:{amount:'2100'},route:{take:{instrument:{kind:'invoice',bolt11}}}}:{}),createdAt:1,updatedAt:1} as unknown as SwapRecord;
 await repository.saveSwapRecord(saved);await repository[Symbol.asyncDispose]();let reads=0;
 Object.assign(f.base,{indexerProvider:{getVtxos:async()=>{assert.equal(f.live.has(name),true);reads++;return {vtxos:[{txid:funding,vout:1,spentBy:tx.id,arkTxId:'bb'.repeat(32)}]};},getVirtualTxs:async()=>({txs:[base64.encode(tx.toPSBT())]})}});
 const service=await createPrivateLightning({...f,companion:f.base,journal,repositoryFor:db=>new LightningSwapRepository(db),legacyRecovery:false});
 try{
  const reopened=new LightningSwapRepository(name),corrected=await reopened.getSwapRecord(saved.id);assert.ok(corrected?.family==='rfq');assert.equal(corrected.state,'settled');await reopened[Symbol.asyncDispose]();
  assert.equal(reads,1);assert.equal(f.configs.length,1);assert.equal(f.starts.length,0);assert.equal(f.funded.length,0);assert.equal(f.live.size,0);
  assert.equal((await journal.artifacts(ownerKey,pool))[0]!.state,'ended');
  const history=await service.getActivityHistory();assert.equal(history.length,1);assert.equal(history[0]!.intent?.label,'Sent over Lightning');assert.equal(history[0]!.amount,-2113);
  assert.deepEqual(history[0]!.intent?.metadata,described?{fundingTxid:funding,delivered:2100,description:'Two coffees'}:{fundingTxid:funding});
  await service[Symbol.asyncDispose]();
  const restored=await createPrivateLightning({...f,companion:f.base,journal,repositoryFor:db=>new LightningSwapRepository(db),legacyRecovery:false});
  try{assert.deepEqual(await restored.getActivityHistory(),history);assert.equal(reads,1);assert.equal(f.starts.length,0);assert.equal(f.funded.length,0);}
  finally{await restored[Symbol.asyncDispose]();}
 }finally{await service[Symbol.asyncDispose]();}
});

test('startup reports only the safe receipt schema diagnostic and leaves an unsupported store unchanged',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey()),poolName=`schema-${crypto.randomUUID()}`,errors:Error[]=[];
 Object.assign(f.wallet.pool.status.pool!,{token:poolName});
 const artifact={...await journal.allocateArtifact(ownerKey,poolName,'send'),state:'ended' as const,quoteId:'old-quote'};await journal.updateArtifact(ownerKey,poolName,artifact);
 const name=`shielded-lightning-${ownerKey}-${poolName}-${artifact.id}`,original={id:artifact.quoteId,state:'refunded',profile:{signer:'must-not-leak'}};
 const db=await new Promise<IDBDatabase>((resolve,reject)=>{const request=indexedDB.open(name,6);request.onupgradeneeded=()=>request.result.createObjectStore('swapRecords',{keyPath:'id'});request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
 await new Promise<void>((resolve,reject)=>{const tx=db.transaction('swapRecords','readwrite');tx.objectStore('swapRecords').put(original);tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);});
 const service=await createPrivateLightning({...f,companion:f.base,journal,repositoryFor:name=>new LightningSwapRepository(name),legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  assert.equal(errors.length,1);assert.match(errors[0]!.message,/expected version 5.*found version 6/);assert.ok(!errors[0]!.message.includes('must-not-leak'));
  const saved=await new Promise((resolve,reject)=>{const request=db.transaction('swapRecords','readonly').objectStore('swapRecords').get(original.id);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
  assert.deepEqual(saved,original);assert.equal(f.funded.length,0);assert.equal(f.starts.length,0);assert.equal(f.live.size,0);
 }finally{db.close();await service[Symbol.asyncDispose]();}
});
async function recoveryFixture(journal:LightningRepository=new InMemoryLightningRepository()){
 const f=serviceFixture(),repository=new InMemoryContractRepository();
 Object.assign(f.base,{offchainTapscript:new DefaultVtxo.Script({pubKey:await root.xOnlyPublicKey(),serverPubKey:server,csvTimelock:{type:'blocks',value:2048n}})});
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 await service.receive({via:'lightning',amount:1000n});
 const contract=f.contracts[0]!,coin={txid:'ab'.repeat(32),vout:2,value:24887,script:contract.script,createdAt:new Date(1000),status:{isLeaf:false},isSpent:false,isSwept:false,isUnrolled:false,isPreconfirmed:true,commitmentTxIds:['cd'.repeat(32)]};
 contract.vtxos=[coin];await repository.saveContract(contract);
 const requests:unknown[]=[],broadcasts:unknown[]=[];
 Object.assign(f.base,{network:getNetwork('mutinynet'),contractRepository:repository,
  indexerProvider:{getVtxos:async(request:unknown)=>{requests.push(request);return {vtxos:[coin]};},getVtxoChain:async()=>({chain:[{txid:coin.txid,type:'INDEXER_CHAINED_TX_TYPE_ARK',spends:[]}]})},
  onchainProvider:{getCoins:async()=>[],getFeeRate:async()=>1,getTxStatus:async()=>({confirmed:true,block_height:100,block_time:1000}),broadcastTransaction:async(...args:unknown[])=>{broadcasts.push(args);throw new Error('Recovery quote broadcast');}}});
 return {...f,journal,service,contract,coin,requests,broadcasts,outpoint:`${coin.txid}:${coin.vout}`};
}

async function fundedRecoveryFixture(journal?:LightningRepository,conditional=false){
 const f=await recoveryFixture(journal),payer=SingleKey.fromHex('22'.repeat(32)),operator=SingleKey.fromHex('03'.repeat(32));
 const preimage=new Uint8Array(32).fill(7),condition=Script.encode(['SIZE',new Uint8Array([32]),'EQUALVERIFY','HASH160',ripemd160(sha256(preimage)),'EQUAL']);
 const input=conditional?new VtxoScript([ConditionMultisigTapscript.encode({conditionScript:condition,pubkeys:[await payer.xOnlyPublicKey(),server]}).script]):new DefaultVtxo.Script({pubKey:await payer.xOnlyPublicKey(),serverPubKey:server,csvTimelock:{type:'seconds',value:1024n}}),parent=new Transaction({version:3});
 parent.addInput({txid:'cd'.repeat(32),index:0,witnessUtxo:{script:input.pkScript,amount:BigInt(f.coin.value)},tapLeafScript:[conditional?input.leaves[0]!: (input as DefaultVtxo.Script).forfeit()]});
 if(conditional)setArkPsbtField(parent,0,ConditionWitness,[preimage]);
 parent.addOutput({script:hex.decode(f.coin.script),amount:BigInt(f.coin.value)});parent.addOutput(P2A);
 const signed=await operator.sign(await payer.sign(parent));f.coin.txid=signed.id;f.coin.vout=0;f.outpoint=`${signed.id}:0`;
 const confirmed=new Set<string>(),sent:string[][]=[];
 Object.assign(f.base,{signInputsByWitnessScript:(tx:Transaction)=>lightningSigner(f.base,f.contract.metadata.signingDescriptor).sign(tx)});
 Object.assign(f.base.indexerProvider,{getVtxoChain:async()=>({chain:[{txid:signed.id,type:'INDEXER_CHAINED_TX_TYPE_ARK',spends:[]}]}),getVirtualTxs:async()=>({txs:[base64.encode(signed.toPSBT())]})});
 Object.assign(f.base.onchainProvider,{getTxStatus:async(txid:string)=>{if(!confirmed.has(txid))throw new Error('not onchain');return {confirmed:true,blockHeight:100,blockTime:1000};},
  getCoins:async()=>[{txid:'ee'.repeat(32),vout:0,value:100000,status:{confirmed:true}}],getChainTip:async()=>({height:2148,time:999999}),
  broadcastTransaction:async(...txs:string[])=>{sent.push(txs);for(const raw of txs)confirmed.add(Transaction.fromRaw(hex.decode(raw)).id);return Transaction.fromRaw(hex.decode(txs[0]!)).id;}});
 return {...f,sent,confirmed,preimage,signedParent:signed};
}

function whenRecovered(wallet:ShieldedWallet,service:PrivateLightningService,outpoint:string){
 const changed=wallet.changed.bind(wallet);return new Promise<void>((resolve,reject)=>{wallet.changed=()=>{changed();void service.getRecovery(outpoint).then(record=>{if(record?.state==='complete')resolve();},reject);};});
}

test('recovery preparation retains the public hashlock witness omitted by the SDK finalizer',async()=>{
 const f=await fundedRecoveryFixture(undefined,true);
 try{
  const prepared=await f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint));
  const parent=prepared.package!.steps.find(s=>s.kind==='package')!;assert.equal(parent.kind,'package');
  const witness=Transaction.fromRaw(hex.decode(parent.parentHex)).getInput(0).finalScriptWitness!;
  assert.deepEqual(witness.at(-3),f.preimage);assert.equal(witness.length,5);assert.deepEqual(f.sent,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('resuming an old conditional package saves its witness repair before broadcast without signing again',{timeout:15000},async t=>{
 const f=await fundedRecoveryFixture(undefined,true);
 try{
  const prepared=await f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint));
  const parent=prepared.package!.steps.find(s=>s.kind==='package')!;assert.equal(parent.kind,'package');
  const unsigned=f.signedParent.clone();unsigned.finalize();parent.parentHex=unsigned.hex;
  delete (prepared as any).originalPackage;
  const rootOwner=hex.encode(await root.xOnlyPublicKey());
  await f.journal.saveReceiveState(rootOwner,'onchain-recovery','active-exit',{[f.outpoint]:prepared});
  const original=structuredClone(prepared.package),broadcast=f.base.onchainProvider.broadcastTransaction.bind(f.base.onchainProvider);
  t.mock.method(root,'sign',async()=>{throw new Error('Repair signed');});
  t.mock.method(root,'signDescriptorTransactions',async()=>{throw new Error('Repair signed descriptor');});
  t.mock.method(f.base.onchainProvider,'broadcastTransaction',async(...args:string[])=>{
   const saved=await f.service.getRecovery(f.outpoint);assert.deepEqual((saved as any).originalPackage,original);
   const step=saved!.package!.steps.find(s=>s.kind==='package')!;assert.equal(step.kind,'package');
   assert.deepEqual(Transaction.fromRaw(hex.decode(step.parentHex)).getInput(0).finalScriptWitness!.at(-3),f.preimage);
   return broadcast(...args);
  });
  const finished=whenRecovered(f.wallet,f.service,f.outpoint);await f.service.startRecovery(f.outpoint);await finished;
  assert.deepEqual((await f.service.getRecovery(f.outpoint) as any).originalPackage,original);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('a condition repair rejects a wrong public preimage before saving or broadcasting',async t=>{
 const f=await fundedRecoveryFixture(undefined,true);
 try{
  const wrong=f.signedParent.clone();wrong.updateInput(0,{unknown:undefined});setArkPsbtField(wrong,0,ConditionWitness,[new Uint8Array(32).fill(8)]);
  t.mock.method(f.base.indexerProvider,'getVirtualTxs',async()=>({txs:[base64.encode(wrong.toPSBT())]}));
  await assert.rejects(f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint)),/condition witness/);
  assert.deepEqual(f.sent,[]);assert.equal((await f.service.getRecovery(f.outpoint))!.state,'preparing');
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('repair-only export persists the original backup atomically and does not sign or broadcast',async t=>{
 const f=await fundedRecoveryFixture(undefined,true);
 try{
  const saved=await f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint)),parent=saved.package!.steps.find(s=>s.kind==='package')!;assert.equal(parent.kind,'package');
  const old=f.signedParent.clone();old.finalize();parent.parentHex=old.hex;delete saved.originalPackage;
  const rootOwner=hex.encode(await root.xOnlyPublicKey()),original=structuredClone(saved.package);
  await f.journal.saveReceiveState(rootOwner,'onchain-recovery','active-exit',{[f.outpoint]:saved});
  assert.equal((await f.service.getRecovery(f.outpoint))!.needsWitnessRepair,true);
  t.mock.method(root,'sign',async()=>{throw new Error('Repair signed');});t.mock.method(root,'signDescriptorTransactions',async()=>{throw new Error('Repair signed descriptor');});
  const write=t.mock.method(f.journal,'saveReceiveState',async()=>{throw new Error('repair disk full');});
  await assert.rejects(f.service.repairRecovery(f.outpoint),/repair disk full/);
  assert.deepEqual((await f.service.getRecovery(f.outpoint))!.package,original);assert.deepEqual(f.sent,[]);write.mock.restore();
  const repaired=await f.service.repairRecovery(f.outpoint);assert.deepEqual(repaired.originalPackage,original);assert.equal(repaired.needsWitnessRepair,false);assert.deepEqual(f.sent,[]);
  t.mock.method(f.base.indexerProvider,'getVirtualTxs',async()=>{throw new Error('repair refetched');});
  assert.deepEqual(await f.service.repairRecovery(f.outpoint),repaired);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('a conditional transaction falls back to the indexer for an input omitted from the local PSBT',async t=>{
 const f=await fundedRecoveryFixture(undefined,true);
 try{
  const saved=await f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint)),parent=saved.package!.steps.find(s=>s.kind==='package')!;assert.equal(parent.kind,'package');
  const source=new Transaction({version:3}),input=f.signedParent.getInput(0);
  for(let i=0;i<2;i++){source.addInput({txid:input.txid,index:i,witnessUtxo:input.witnessUtxo,tapLeafScript:input.tapLeafScript});setArkPsbtField(source,i,ConditionWitness,[f.preimage]);}
  for(let i=0;i<f.signedParent.outputsLength;i++)source.addOutput(f.signedParent.getOutput(i));
  const full=await SingleKey.fromHex('03'.repeat(32)).sign(await SingleKey.fromHex('22'.repeat(32)).sign(source)),partial=full.clone();partial.updateInput(1,{unknown:undefined});
  const raw=full.clone();raw.finalize();const pkg=structuredClone(saved.package!);pkg.steps=[{...parent,parentTxid:raw.id,parentHex:raw.hex}];
  let reads=0;
  const repaired=await completeRecoveryWitnesses(pkg,{virtualTxRepository:{getVirtualTx:async()=>({psbt:base64.encode(partial.toPSBT())})},indexerProvider:{getVirtualTxs:async()=>{reads++;return {txs:[base64.encode(full.toPSBT())]};}}} as never);
  const step=repaired.steps[0]!;assert.equal(step.kind,'package');const tx=Transaction.fromRaw(hex.decode(step.parentHex));
  assert.equal(reads,1);for(let i=0;i<2;i++)assert.deepEqual(tx.getInput(i).finalScriptWitness!.at(-3),f.preimage);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('a saved condition repair cannot change signatures, payments, fee children, or package totals',async()=>{
 const f=await fundedRecoveryFixture(undefined,true);
 try{
  const saved=await f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint)),original=saved.originalPackage!;
  assert.ok(original);checkRecoveryWitnessRepair(original,saved.package!);
  for(const change of ['signature','destination','child','totals'] as const){
   const altered=structuredClone(saved.package!),parent=altered.steps.find(s=>s.kind==='package')!;assert.equal(parent.kind,'package');
   if(change==='signature'){const tx=Transaction.fromRaw(hex.decode(parent.parentHex)),witness=tx.getInput(0).finalScriptWitness!;witness[0]![0]^=1;tx.updateInput(0,{finalScriptWitness:witness});parent.parentHex=tx.hex;}
   else if(change==='destination')altered.sweepAddress='tb1pforeign';
   else if(change==='child')parent.childHex+='00';
   else altered.totals.recoveredSats++;
   assert.throws(()=>checkRecoveryWitnessRepair(original,altered),/condition witness/);
  }
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('funded recovery persists the real signed package before any broadcast and resumes that exact package after service restart',{timeout:15000},async()=>{
 const name=`ln-exit-${crypto.randomUUID()}`,f=await fundedRecoveryFixture(new IndexedDbLightningRepository(name));
 try{
  const quote=await f.service.quoteRecovery(f.outpoint),prepared=await f.service.prepareRecovery(f.outpoint,quote);
  assert.equal(prepared.state,'ready');assert.equal(prepared.package!.steps[0]!.kind,'broadcast');assert.deepEqual(f.sent,[]);
  const sweep=prepared.package!.steps.find(s=>s.kind==='sweep')!;
  assert.equal(sweep.kind,'sweep');assert.equal(sweep.delay.value,2048);assert.equal(Transaction.fromRaw(hex.decode(sweep.hex)).getInput(0).sequence,2048);
  assert.deepEqual(await f.service.getRecovery(f.outpoint),prepared);
  await f.service[Symbol.asyncDispose]();await f.journal[Symbol.asyncDispose]();
  const reopened=new IndexedDbLightningRepository(name),restored=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal:reopened,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
  try{
   assert.deepEqual(await restored.getRecovery(f.outpoint),prepared);assert.deepEqual(f.sent,[]);
   const finished=whenRecovered(f.wallet,restored,f.outpoint);await restored.startRecovery(f.outpoint);await finished;
   const complete=await restored.getRecovery(f.outpoint);assert.equal(complete!.state,'complete',complete!.error??JSON.stringify(complete!.event));
   assert.equal(f.sent.length,3);assert.equal(f.sent[0]![0],prepared.package!.steps[0]!.kind==='broadcast'?prepared.package!.steps[0]!.hex:'');
   assert.equal(f.sent[2]![0],sweep.hex);assert.deepEqual(complete!.package,prepared.package);assert.equal(f.refreshed.length,2);
  }finally{await restored[Symbol.asyncDispose]();await reopened[Symbol.asyncDispose]();}
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('a failed durable package write never broadcasts and leaves shielding held across reload',async t=>{
 const f=await fundedRecoveryFixture(),save=f.journal.saveReceiveState.bind(f.journal);
 t.mock.method(f.journal,'saveReceiveState',async(owner:string,pool:string,key:string,state:any)=>{if(Object.values(state).some((r:any)=>r.package))throw new Error('disk full');return save(owner,pool,key,state);});
 try{
  const quote=await f.service.quoteRecovery(f.outpoint);await assert.rejects(f.service.prepareRecovery(f.outpoint,quote),/disk full/);
  assert.equal((await f.service.getRecovery(f.outpoint))!.state,'preparing');assert.deepEqual(f.sent,[]);
  f.base.getVtxos=async()=>[f.coin] as never;for(const listener of f.receivers)listener({type:'connection_reset'});await flushTasks();assert.deepEqual(f.shielded,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('an unresolved shield attempt blocks recovery without discarding its journal or reservation',async()=>{
 const f=await fundedRecoveryFixture(),held=shieldingRecord('ambiguous',f.coin);await f.journal.create(held);Object.assign(f.wallet,{api:async()=>({status:'pending'})});
 try{
  const quote=await f.service.quoteRecovery(f.outpoint);await assert.rejects(f.service.prepareRecovery(f.outpoint,quote),/shielding.*unresolved/i);
  assert.deepEqual(await f.journal.get(owner,pool,held.id),held);assert.deepEqual(f.sent,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('recovery refuses substituted or stale quotes and never treats failed executor events as completion',async t=>{
 const f=await fundedRecoveryFixture();
 try{
  const quote=await f.service.quoteRecovery(f.outpoint);await assert.rejects(f.service.prepareRecovery(f.outpoint,{...quote}),/quote/i);
  await f.service.prepareRecovery(f.outpoint,quote);
  t.mock.method(f.base.onchainProvider,'broadcastTransaction',async()=>{throw new Error('response lost');});
  await f.service.startRecovery(f.outpoint);await flushTasks();
  const paused=await f.service.getRecovery(f.outpoint);assert.equal(paused!.state,'paused');assert.match(paused!.error!,/response lost/);assert.ok(paused!.package);assert.deepEqual(f.sent,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('resuming a mempool parent with a missing fee child relays the exact saved pair',{timeout:15000},async t=>{
 const f=await fundedRecoveryFixture();
 try{
  const prepared=await f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint)),pkg=prepared.package!;
  const parent=pkg.steps.find(s=>s.kind==='package')!,splitter=pkg.steps[0]!;assert.equal(parent.kind,'package');assert.equal(splitter.kind,'broadcast');
  f.confirmed.add(splitter.txid);const status=f.base.onchainProvider.getTxStatus.bind(f.base.onchainProvider);
  t.mock.method(f.base.onchainProvider,'getTxStatus',async(txid:string)=>txid===parent.parentTxid&&!f.confirmed.has(txid)?{confirmed:false}:status(txid));
  const finished=whenRecovered(f.wallet,f.service,f.outpoint);await f.service.startRecovery(f.outpoint);await finished;
  assert.deepEqual(f.sent[0],[parent.parentHex,parent.childHex]);const complete=await f.service.getRecovery(f.outpoint);assert.equal(complete!.state,'complete',complete!.error??JSON.stringify(complete!.event));
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('a running recovery can be paused during a status read without broadcasting or losing its package',async t=>{
 const f=await fundedRecoveryFixture();let entered!:()=>void,release!:()=>void;
 const reading=new Promise<void>(r=>{entered=r;}),barrier=new Promise<void>(r=>{release=r;});
 try{
   assert.equal(typeof f.service.recoveryRunning,'function');
   assert.equal(f.service.recoveryRunning(),false);
  const prepared=await f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint)),saved=prepared.package;
   assert.equal(f.service.recoveryRunning(),false);
  t.mock.method(f.base.onchainProvider,'getTxStatus',async()=>{entered();await barrier;throw new Error('missing');});
  await f.service.startRecovery(f.outpoint);await reading;
   assert.equal(f.service.recoveryRunning(),true);
  const paused=f.service.pauseRecovery();release();await paused;
   assert.equal(f.service.recoveryRunning(),false);
  assert.deepEqual(f.sent,[]);assert.equal((await f.service.getRecovery(f.outpoint))!.state,'paused');assert.deepEqual((await f.service.getRecovery(f.outpoint))!.package,saved);
 }finally{release?.();await f.service[Symbol.asyncDispose]();}
});

test('recovery guards and notifies in the same tick as start',async()=>{
 const f=await fundedRecoveryFixture(),release=await f.acquireSession(`shielded-lightning-${await lightningOwner(f.base)}-onchain-exit`);
 try{
  const before=f.changes.length,started=f.service.startRecovery(f.outpoint);
  const running=f.service.recoveryRunning(),notified=f.changes.length>before;
  await assert.rejects(started,LightningSessionBusy);
  assert.equal(running,true);
  assert.equal(notified,true);
  assert.equal(f.service.recoveryRunning(),false);
 }finally{await release();await f.service[Symbol.asyncDispose]();}
});

test('recovery stays guarded through executor handoff while the receipt waits for the job',async t=>{
 const f=await fundedRecoveryFixture(),execute=UnilateralExit.execute;
 let enter!:()=>void,release!:()=>void,started:Promise<void>|undefined,runningAtHandoff:boolean|undefined;
 const executing=new Promise<void>(r=>{enter=r;}),barrier=new Promise<void>(r=>{release=r;});
 try{
  await f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint));
  t.mock.method(UnilateralExit,'execute',async(...args:Parameters<typeof execute>)=>{
   enter();await barrier;
   const executor=await execute(...args),iterate=executor[Symbol.asyncIterator].bind(executor);
   t.mock.method(executor,Symbol.asyncIterator,()=>{runningAtHandoff=f.service.recoveryRunning();return iterate();});
   return executor;
  });
  const finished=whenRecovered(f.wallet,f.service,f.outpoint);
  started=f.service.startRecovery(f.outpoint);await Promise.race([executing,started]);
  assert.equal(f.service.recoveryRunning(),true);
  assert.equal((await f.service.getRecovery(f.outpoint))?.running,false);
  release();await started;
  assert.equal(runningAtHandoff,true);
  await finished;await f.service.pauseRecovery();
  assert.equal(f.service.recoveryRunning(),false);
  assert.equal((await f.service.getRecovery(f.outpoint))?.state,'complete');
 }finally{release();await started?.catch(()=>{});await f.service[Symbol.asyncDispose]();}
});

test('closing during recovery setup prevents the executor from starting',async t=>{
 const f=await fundedRecoveryFixture(),owner=await lightningOwner(f.base),execute=UnilateralExit.execute;
 let enter!:()=>void,release!:()=>void,started:Promise<void>|undefined,iteratorStarted=false;
 const executing=new Promise<void>(r=>{enter=r;}),barrier=new Promise<void>(r=>{release=r;});
 try{
  await f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint));
  t.mock.method(UnilateralExit,'execute',async(...args:Parameters<typeof execute>)=>{
   enter();await barrier;
   const executor=await execute(...args),iterate=executor[Symbol.asyncIterator].bind(executor);
   t.mock.method(executor,Symbol.asyncIterator,()=>{iteratorStarted=true;return iterate();});
   return executor;
  });
  started=f.service.startRecovery(f.outpoint);await Promise.race([executing,started]);
  await f.service[Symbol.asyncDispose]();
  const closedStartError=await f.service.startRecovery(f.outpoint).catch((error:unknown)=>error);
  release();await started.catch(()=>{});
  assert.equal(iteratorStarted,false);
  await assert.rejects(started,/closed/);
  assert.deepEqual(f.sent,[]);
  assert.equal(f.service.recoveryRunning(),false);
  assert.equal(f.live.has(`shielded-lightning-${owner}-onchain-exit`),false);
  assert.equal(f.live.has(recoveryLock(owner,f.outpoint)),false);
  assert.match(String(closedStartError),/closed/);
 }finally{release();await started?.catch(()=>{});await f.service.pauseRecovery();await f.service[Symbol.asyncDispose]();}
});

test('a failed recovery start clears the guard and notifies after the failure',async t=>{
 const f=await fundedRecoveryFixture(),owner=await lightningOwner(f.base),notices:boolean[]=[];let failed=false;
 try{
  await f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint));
  t.mock.method(f.wallet,'changed',()=>{if(failed)notices.push(f.service.recoveryRunning());});
  t.mock.method(UnilateralExit,'execute',async()=>{failed=true;throw new Error('Executor unavailable');});
  await assert.rejects(f.service.startRecovery(f.outpoint),/Executor unavailable/);
  assert.equal(f.service.recoveryRunning(),false);
  assert.deepEqual(notices,[false]);
  assert.deepEqual(f.sent,[]);
  assert.equal(f.live.has(`shielded-lightning-${owner}-onchain-exit`),false);
  assert.equal(f.live.has(recoveryLock(owner,f.outpoint)),false);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('starting an already complete recovery clears the guard and notifies on return',async t=>{
 const f=await fundedRecoveryFixture(),owner=await lightningOwner(f.base),notices:boolean[]=[];
 try{
  const prepared=await f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint));
  await f.journal.saveReceiveState(owner,'onchain-recovery','active-exit',{[f.outpoint]:{...prepared,state:'complete'}});
  t.mock.method(f.wallet,'changed',()=>{notices.push(f.service.recoveryRunning());});
  await f.service.startRecovery(f.outpoint);
  assert.equal(f.service.recoveryRunning(),false);
  assert.deepEqual(notices,[true,false]);
  assert.deepEqual(f.sent,[]);
  assert.equal(f.live.has(`shielded-lightning-${owner}-onchain-exit`),false);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('a duplicate recovery start preserves the first start guard',async t=>{
 const f=await fundedRecoveryFixture(),owner=await lightningOwner(f.base);
 let enter!:()=>void,release!:()=>void,started:Promise<void>|undefined;
 const reading=new Promise<void>(r=>{enter=r;}),barrier=new Promise<void>(r=>{release=r;});
 try{
  t.mock.method(f.journal,'getReceiveState',async()=>{enter();await barrier;throw new Error('Recovery journal unavailable');});
  started=f.service.startRecovery(f.outpoint);await Promise.race([reading,started]);
  await assert.rejects(f.service.startRecovery(f.outpoint),/already running/);
  assert.equal(f.service.recoveryRunning(),true);
  release();await assert.rejects(started,/Recovery journal unavailable/);
  assert.equal(f.service.recoveryRunning(),false);
  assert.equal(f.live.has(`shielded-lightning-${owner}-onchain-exit`),false);
 }finally{release();await started?.catch(()=>{});await f.service[Symbol.asyncDispose]();}
});

test('stale quotes and preparation over the quoted budget are refused before any funds move',async t=>{
 const f=await fundedRecoveryFixture();
 try{
  const stale=await f.service.quoteRecovery(f.outpoint),now=Date.now(),clock=t.mock.method(Date,'now',()=>now+300_001);
  await assert.rejects(f.service.prepareRecovery(f.outpoint,stale),/Refresh.*quote/);clock.mock.restore();
  const original=UnilateralExit.prepare;t.mock.method(UnilateralExit,'prepare',async(options:Parameters<typeof original>[0])=>{const pkg=await original(options);pkg.totals.totalFeeSats+=10000;return pkg;});
  await assert.rejects(f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint)),/quoted budget/);assert.deepEqual(f.sent,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('a missing shielding status is ambiguous while an explicit drop reconciles only its exact reservation',async()=>{
 const f=await fundedRecoveryFixture(),held=shieldingRecord('old',f.coin),paths:string[]=[];
 await f.journal.create(held);Object.assign(f.wallet,{api:async(path:string)=>{paths.push(path);throw Object.assign(new Error('not found'),{status:404});}});
 try{
  const quote=await f.service.quoteRecovery(f.outpoint);await assert.rejects(f.service.prepareRecovery(f.outpoint,quote),/not found/);assert.deepEqual(await f.journal.get(owner,pool,held.id),held);
  Object.assign(f.wallet,{api:async(path:string)=>{paths.push(path);return {status:'dropped',reason:'invalid script'};}});
  await f.service.prepareRecovery(f.outpoint,quote);
  assert.deepEqual(paths,[`/spends/${held.body.id}`,`/spends/${held.body.id}`]);assert.equal((await f.journal.get(owner,pool,held.id))!.state,'dropped');assert.deepEqual(f.sent,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('a Lightning recovery quote uses the original block-delay contract without signing, allocating or changing pending shielding',async t=>{
 const f=await recoveryFixture(),sign=t.mock.method(root,'sign',async()=>{throw new Error('Recovery quote signed');}),signDescriptor=t.mock.method(root,'signDescriptorTransactions',async()=>{throw new Error('Recovery quote signed descriptor');});
 try{
  const held=shieldingRecord('held',f.coin);await f.journal.create(held);
  const artifacts=await f.journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool),payouts=await f.journal.payouts(hex.encode(await root.xOnlyPublicKey()),pool);
  const quote=await f.service.quoteRecovery(f.outpoint);
  assert.equal(quote.vtxos.length,1);assert.equal(quote.vtxos[0]!.outpoint,f.outpoint);assert.deepEqual(quote.vtxos[0]!.delay,{type:'blocks',value:2048});
  assert.equal(quote.totals.recoveredSats,f.coin.value-quote.vtxos[0]!.sweepFee!);assert.ok(quote.totals.totalFeeSats>0);assert.match(quote.fundingAddress,/^tb1p/);
  assert.deepEqual(f.requests,[{outpoints:[{txid:f.coin.txid,vout:f.coin.vout}]},{outpoints:[{txid:f.coin.txid,vout:f.coin.vout}]}]);
  assert.deepEqual(await f.journal.list(owner,pool),[held]);assert.deepEqual(await f.journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool),artifacts);assert.deepEqual(await f.journal.payouts(hex.encode(await root.xOnlyPublicKey()),pool),payouts);
  assert.equal(sign.mock.callCount(),0);assert.equal(signDescriptor.mock.callCount(),0);assert.deepEqual(f.broadcasts,[]);assert.deepEqual(f.funded,[]);assert.deepEqual(f.shielded,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('a shielding inclusion racing preparation is terminal and stays shielded in history',async()=>{
 const f=await fundedRecoveryFixture();
 try{
  const quote=await f.service.quoteRecovery(f.outpoint),held=shieldingRecord('landed',f.coin);await f.journal.create(held);await f.journal.finish(owner,pool,held.id,{state:'included',txid:'cd'.repeat(32)});
  await assert.rejects(f.service.prepareRecovery(f.outpoint,quote),/already shielded/);
  assert.equal((await f.service.getRecovery(f.outpoint))!.state,'shielded');assert.equal((await f.service.getActivityHistory())[0]!.intent!.outcome,'shielded');assert.deepEqual(f.sent,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('an older pool reservation blocks recovery without querying the new pool or releasing the old body',async()=>{
 const f=await fundedRecoveryFixture(),held={...shieldingRecord('older-pool',f.coin),pool:'previous-pool'};let reads=0;
 await f.journal.create(held);Object.assign(f.wallet,{api:async()=>{reads++;throw new Error('wrong pool queried');}});
 try{
  await assert.rejects(f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint)),/original pool.*unresolved/);
  assert.equal(reads,0);assert.deepEqual(await f.journal.get(owner,held.pool,held.id),held);assert.deepEqual(f.sent,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('a saved recovery retains its receipt and controls after the pool is reset',async()=>{
 const f=await fundedRecoveryFixture();
 try{
  const prepared=await f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint));await f.service[Symbol.asyncDispose]();
  f.wallet.pool.status.pool!.token='new-pool';Object.assign(f.wallet,{token:'new-pool'});f.contracts.length=0;
  const restored=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal:f.journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
  try{
   const rows=await restored.getActivityHistory();assert.equal(rows.length,1);assert.equal(rows[0]!.intent!.metadata!.outpoint,f.outpoint);assert.equal(rows[0]!.intent!.outcome,'onchain-recovery');
   assert.deepEqual((await restored.getRecovery(f.outpoint))!.package,prepared.package);assert.deepEqual(f.sent,[]);
  }finally{await restored[Symbol.asyncDispose]();}
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('restoring a package with a substituted wallet destination blocks execution',async()=>{
 const f=await fundedRecoveryFixture();
 try{
  await f.service.prepareRecovery(f.outpoint,await f.service.quoteRecovery(f.outpoint));const rootOwner=hex.encode(await root.xOnlyPublicKey());
  const records=await f.journal.getReceiveState<Record<string,any>>(rootOwner,'onchain-recovery','active-exit');records![f.outpoint].package.sweepAddress='foreign';
  await f.journal.saveReceiveState(rootOwner,'onchain-recovery','active-exit',records);
  await assert.rejects(f.service.startRecovery(f.outpoint),/does not match/);assert.deepEqual(f.sent,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('IndexedDB finds payout reservations across pools after closing and reopening the journal',async()=>{
 const name=`ln-exit-pools-${crypto.randomUUID()}`,first=new IndexedDbLightningRepository(name),coin={txid:'ab'.repeat(32),vout:0,value:1000,script:'00'};
 const a={...shieldingRecord('pool-a',coin),pool:'A'},b={...shieldingRecord('pool-b',coin),pool:'B'};await first.create(a);await first.create(b);await first[Symbol.asyncDispose]();
 const restored=new IndexedDbLightningRepository(name);
 try{assert.deepEqual((await restored.payoutSpends(owner,a.reference)).map(r=>r.pool).sort(),['A','B']);assert.deepEqual(await restored.payoutSpends('foreign',a.reference),[]);}
 finally{await restored[Symbol.asyncDispose]();}
});

test('pending payout ancestry quotes fee children, total funding and only confirmed fee-wallet funds',async()=>{
 const f=await recoveryFixture();
 try{
  const payer=SingleKey.fromHex('22'.repeat(32)),operator=SingleKey.fromHex('03'.repeat(32));
  const input=new DefaultVtxo.Script({pubKey:await payer.xOnlyPublicKey(),serverPubKey:server,csvTimelock:{type:'seconds',value:1024n}}),parent=new Transaction({version:3});
  parent.addInput({txid:'cd'.repeat(32),index:0,witnessUtxo:{script:input.pkScript,amount:BigInt(f.coin.value)},tapLeafScript:[input.forfeit()]});
  parent.addOutput({script:hex.decode(f.coin.script),amount:BigInt(f.coin.value)});parent.addOutput(P2A);
  const signed=await operator.sign(await payer.sign(parent));f.coin.txid=signed.id;f.coin.vout=0;
  Object.assign(f.base.indexerProvider,{getVtxoChain:async()=>({chain:[{txid:signed.id,type:'INDEXER_CHAINED_TX_TYPE_ARK',spends:[]}]}),getVirtualTxs:async()=>({txs:[base64.encode(signed.toPSBT())]})});
  Object.assign(f.base.onchainProvider,{getTxStatus:async()=>{throw new Error('not onchain');},getCoins:async()=>[{txid:'ee'.repeat(32),vout:0,value:500,status:{confirmed:true}},{txid:'ff'.repeat(32),vout:0,value:10000,status:{confirmed:false}}]});
  const quote=await f.service.quoteRecovery(`${signed.id}:0`);
  assert.equal(quote.totals.txCount,4);assert.equal(quote.currentBalanceSats,500);assert.ok(quote.totals.fundingRequiredSats>quote.totals.totalFeeSats);
  assert.equal(quote.shortfallSats,quote.totals.fundingRequiredSats-500);assert.ok(quote.shortfallSats>0);assert.deepEqual(quote.vtxos[0]!.delay,{type:'blocks',value:2048});assert.deepEqual(f.broadcasts,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

for(const state of ['foreign','wrong-outpoint','spent','spentBy','settledBy','swept','asset','contract','descriptor'] as const)test(`a recovery quote rejects ${state} payout evidence before estimating`,async t=>{
 const f=await recoveryFixture(),estimate=t.mock.method(UnilateralExit,'estimate',async()=>{throw new Error('Estimator reached');});
 try{
  if(state==='foreign')f.coin.script='5120'+'ef'.repeat(32);
  if(state==='wrong-outpoint')f.coin.vout++;
  if(state==='spent')f.coin.isSpent=true;
  if(state==='spentBy')Object.assign(f.coin,{spentBy:'cd'.repeat(32)});
  if(state==='settledBy')Object.assign(f.coin,{settledBy:'cd'.repeat(32)});
  if(state==='swept')f.coin.isSwept=true;
  if(state==='asset')Object.assign(f.coin,{assets:[{assetId:'ee'.repeat(34),amount:1n}]});
  if(state==='contract')f.contract.params.csvTimelock='4194308';
  if(state==='descriptor')f.contract.metadata.signingDescriptor='foreign';
  await assert.rejects(f.service.quoteRecovery(f.outpoint),/payout|contract|descriptor/i);assert.equal(estimate.mock.callCount(),0);assert.deepEqual(f.broadcasts,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('recovery quoting refuses an included shielding receipt and invalid or closed requests',async t=>{
 const f=await recoveryFixture(),estimate=t.mock.method(UnilateralExit,'estimate',async()=>{throw new Error('Estimator reached');});
 try{
  const held=shieldingRecord('included',f.coin);await f.journal.create(held);await f.journal.finish(owner,pool,held.id,{state:'included',txid:'cd'.repeat(32)});
  await assert.rejects(f.service.quoteRecovery(f.outpoint),/already shielded/i);
  for(const request of ['no-outpoint','ab:0',`${f.coin.txid}:-1`,`${f.coin.txid}:4294967296`])await assert.rejects(f.service.quoteRecovery(request),/outpoint/i);
  assert.equal(estimate.mock.callCount(),0);
 }finally{await f.service[Symbol.asyncDispose]();}
 await assert.rejects(f.service.quoteRecovery(f.outpoint),/closed/i);
});

test('an exit with no viable original-payout sweep is reported as unavailable',async t=>{
 const f=await recoveryFixture();t.mock.method(UnilateralExit,'estimate',async()=>({vtxos:[{outpoint:f.outpoint,skipped:'uneconomic'}]} as never));
 try{await assert.rejects(f.service.quoteRecovery(f.outpoint),/uneconomic/);assert.deepEqual(f.broadcasts,[]);}
 finally{await f.service[Symbol.asyncDispose]();}
});

function shieldingRecord(id:string,coin:{txid:string;vout:number;value:number;script:string}):LightningSpendRecord{
 const record=spend(id),reference=`${coin.txid}:${coin.vout}`,savedCoin={txid:coin.txid,vout:coin.vout,value:coin.value,tapTree:'00',leaf:'00'};
 delete record.paymentHash;delete record.body.program;
 return {...record,kind:'shield',reference,destination:coin.script,amount:String(coin.value),coin:savedCoin,
  body:{...record.body,publics:['0',record.nullifiers[0]!,'0',String(coin.value),'0','0','0'],coin:{txid:coin.txid,vout:coin.vout,tapTree:'00',leaf:'00'}}};
}

test('activity reads one validated recovery snapshot per refresh and keeps outputs of one payment distinct',async t=>{
 const f=serviceFixture(),journal=new IndexedDbLightningRepository('history-recovery-'+crypto.randomUUID()),ownerKey=await lightningOwner(f.base);
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  await service.receive({via:'lightning',amount:1000n});
  const contract=f.contracts[0]!,coin=payoutCoin(contract.script),outpoint=coin.txid+':1';
  contract.vtxos=Array.from({length:64},(_,vout)=>({...coin,vout}));
  const save=(state:string)=>journal.saveReceiveState(ownerKey,'onchain-recovery','active-exit',{[outpoint]:{v:1,pool,outpoint,createdAt:1,state,quote:{vtxos:[{value:coin.value}]}}});
  await save('preparing');
  const read=t.mock.method(journal,'getReceiveState');
  const history=async()=>{
   const before=read.mock.callCount(),rows=await service.getActivityHistory();
   assert.equal(read.mock.callCount()-before,1);
   assert.equal(rows.length,64);
   assert.equal(rows.filter(row=>row.intent?.outcome==='received').length,63);
   return rows.find(row=>row.intent?.metadata?.outpoint===outpoint)?.intent?.outcome;
  };
  assert.equal(await history(),'onchain-recovery');
  await save('shielded');
  assert.equal(await history(),'shielded');
  await save('invalid');
  await assert.rejects(service.getActivityHistory(),/Unreadable onchain recovery/);
  assert.deepEqual(f.shielded,[]);
 }finally{await service[Symbol.asyncDispose]();await journal[Symbol.asyncDispose]();}
});

test('an actual Lightning receipt survives failed shielding, retry, spent inclusion and reload exactly once',async()=>{
 const f=serviceFixture(),name=`ln-history-${crypto.randomUUID()}`,errors:Error[]=[];
 let journal=new IndexedDbLightningRepository(name);
 const options={wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:(error:Error)=>errors.push(error)};
 let service=await createPrivateLightning(options);
 try{
  await service.receive({via:'lightning',amount:1000n});await service.receive({via:'lightning',amount:1000n});
  assert.deepEqual(await service.getActivityHistory(),[],'unpaid allocations are not receipts');
  const contract=f.contracts[0]!,coin={txid:'ab'.repeat(32),vout:2,value:987,script:contract.script,createdAt:new Date('2026-10-17T12:34:56Z'),isPreconfirmed:true,isSpent:false};
  contract.vtxos=[coin,{...coin}];f.contracts.push({script:hex.encode(script.pkScript),vtxos:[{...coin,txid:'cd'.repeat(32),value:9000,script:hex.encode(script.pkScript)}]});
  f.base.getVtxos=async()=>[coin] as never;f.wallet.shieldLightning=async()=>{throw new Error('pool rejected');};
  const before=f.changes.length;
  for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:contract.script,vtxos:[coin]});
  await flushTasks();assert.equal(errors[0]?.message,'pool rejected');assert.ok(f.changes.length>=before+2,'receipt and failed shield both refresh history');
  let rows=await service.getActivityHistory();assert.equal(rows.length,1);const id=rows[0]!.id;
  assert.equal(rows[0]!.amount,987);assert.equal(rows[0]!.createdAt,coin.createdAt.getTime());assert.equal(rows[0]!.intent?.kind,'lightning-receive');assert.equal(rows[0]!.intent?.outcome,'received');
  assert.deepEqual(f.historyReads.at(-1),[undefined,undefined,{unspentOnly:false}]);
  const outpoint=`${coin.txid}:${coin.vout}`,meta=async()=>(await service.getActivityHistory())[0]!.intent?.metadata;assert.deepEqual(await meta(),{outpoint});
  const first=shieldingRecord('receipt-shield',coin);await journal.create(first);
  assert.equal((await service.getActivityHistory())[0]!.intent?.outcome,'shielding');assert.deepEqual(await meta(),{outpoint});
  await journal.finish(owner,pool,first.id,{state:'dropped',reason:'pool rejected'});
  assert.equal((await service.getActivityHistory())[0]!.intent?.outcome,'retrying');assert.deepEqual(await meta(),{outpoint});
  const retry=shieldingRecord('receipt-shield-retry',coin);await journal.create(retry);
  assert.equal((await service.getActivityHistory())[0]!.intent?.outcome,'shielding');assert.deepEqual(await meta(),{outpoint});
  await journal.finish(owner,pool,retry.id,{state:'included',txid:'ef'.repeat(32)});coin.isSpent=true;f.base.getVtxos=async()=>[];
  for(const listener of f.receivers)listener({type:'vtxo_spent',contractScript:contract.script,vtxos:[coin]});
  rows=await service.getActivityHistory();assert.equal(rows.length,1);assert.equal(rows[0]!.id,id);assert.equal(rows[0]!.amount,987);assert.equal(rows[0]!.intent?.outcome,'shielded');
  assert.deepEqual(rows[0]!.intent?.metadata,{outpoint,shieldTxid:'ef'.repeat(32)},'the included attempt names the batch that carried the deposit');
  await service[Symbol.asyncDispose]();await journal[Symbol.asyncDispose]();journal=new IndexedDbLightningRepository(name);options.journal=journal;service=await createPrivateLightning(options);
  rows=await service.getActivityHistory();assert.equal(rows.length,1);assert.equal(rows[0]!.id,id);assert.equal(rows[0]!.intent?.outcome,'shielded');assert.deepEqual(rows[0]!.intent?.metadata,{outpoint,shieldTxid:'ef'.repeat(32)});
 }finally{await service[Symbol.asyncDispose]();await journal[Symbol.asyncDispose]();}
});

test('receipt history refreshes when shielding starts before its durable submission is prepared',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 let finish!:()=>void;const pending=new Promise<void>(resolve=>{finish=resolve;});
 try{
  await service.receive({via:'lightning',amount:1000n});const contract=f.contracts[0]!,coin={txid:'ab'.repeat(32),vout:0,value:1000,script:contract.script,createdAt:new Date(1000)};
  contract.vtxos=[coin];f.base.getVtxos=async()=>[coin] as never;f.wallet.shieldLightning=async()=>({settled:()=>pending}) as never;
  const before=f.changes.length,payouts=await journal.payouts(hex.encode(await root.xOnlyPublicKey()),pool);await service.registerPayouts(payouts);
  assert.ok(f.changes.length>before);assert.equal((await service.getActivityHistory())[0]!.intent?.outcome,'shielding');assert.deepEqual(await journal.list(owner,pool),[]);
  finish();await flushTasks();assert.equal((await service.getActivityHistory())[0]!.intent?.outcome,'received');
 }finally{finish();await service[Symbol.asyncDispose]();}
});

test('a Lightning payout inside the shield floor is not shielded, and reads as expiring',async t=>{
 t.mock.timers.enable({apis:['Date'],now:1_800_000_000_000});
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],now=Date.now();
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await service.receive({via:'lightning',amount:1000n});const contract=f.contracts[0]!,coin={...payoutCoin(contract.script),expiresAt:new Date(now+PAYOUT_FLOOR_MS+1)};
  contract.vtxos=[coin];f.base.getVtxos=async()=>[coin] as never;
  const outcome=async()=>(await service.getActivityHistory())[0]!.intent?.outcome,scan=async()=>{for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:contract.script});await flushTasks();};
  assert.equal(await outcome(),'received');
  coin.expiresAt=new Date(now+PAYOUT_FLOOR_MS);await scan();
  assert.deepEqual([f.shielded.length,errors,await outcome()],[0,[],'expiring'],'the pool would drop it, so no proof is made or posted, and no error repeats');
  await journal.create(shieldingRecord('saved',coin));await scan();
  assert.deepEqual([f.shielded.length,await outcome()],[1,'shielding'],'a prepared attempt still goes on');
 }finally{await service[Symbol.asyncDispose]();}
});

test('a Lightning payout still shields in its last hour before the pool\'s 24-hour floor, since it cannot be renewed',async t=>{
 t.mock.timers.enable({apis:['Date'],now:1_800_000_000_000});
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),now=Date.now(),hour=3600_000;
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  await service.receive({via:'lightning',amount:1000n});const contract=f.contracts[0]!,base=payoutCoin(contract.script);
  const late={...base,vout:1,expiresAt:new Date(now+24*hour+5*60_000)},last={...base,vout:0,expiresAt:new Date(now+24*hour+30*60_000)};
  contract.vtxos=[last,late];f.base.getVtxos=async()=>[last,late] as never;
  for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:contract.script});await flushTasks();
  assert.deepEqual(f.shielded.map(args=>args[0].vout),[0]);
  assert.equal((await service.getActivityHistory()).find(row=>(row.intent?.metadata as {outpoint:string}).outpoint.endsWith(':1'))!.intent?.outcome,'expiring');
 }finally{await service[Symbol.asyncDispose]();}
});

test('a swept Lightning payout reads as swept in history, and one past its expiry as expired',async t=>{
 t.mock.timers.enable({apis:['Date'],now:1_800_000_000_000});
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),now=Date.now();
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  await service.receive({via:'lightning',amount:1000n});const contract=f.contracts[0]!,base=payoutCoin(contract.script),past=new Date(now-1);
  contract.vtxos=[{...base,vout:0,isSwept:true,expiresAt:past},{...base,vout:1,expiresAt:new Date(now)},{...base,vout:2,expiresAt:past,isSpent:true,spentBy:'ef'.repeat(32)},{...base,vout:3,value:329,expiresAt:new Date(now+60_000)},{...base,vout:4}];
  const outcomes=Object.fromEntries((await service.getActivityHistory()).map(row=>[(row.intent?.metadata as {outpoint:string}).outpoint.slice(-1),row.intent?.outcome]));
  assert.deepEqual(outcomes,{0:'swept',1:'expired',2:'received',3:'expiring',4:'received'},'a spent payout keeps its old reading; a coin with no expiry is unchanged');
 }finally{await service[Symbol.asyncDispose]();}
});

test('subdust Lightning receipts remain visible, distinct outpoints do not merge and unrelated events do not refresh them',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  await service.receive({via:'lightning',amount:1000n});const contract=f.contracts[0]!;
  contract.vtxos=[0,1].map(vout=>({txid:'ab'.repeat(32),vout,value:329,script:contract.script,createdAt:new Date(1000+vout),isPreconfirmed:false}));
  const rows=await service.getActivityHistory();assert.deepEqual(rows.map(row=>row.amount),[329,329]);assert.equal(new Set(rows.map(row=>row.id)).size,2);
  assert.ok(rows.every(row=>row.intent?.outcome==='below-minimum'));assert.equal(f.shielded.length,0);
  assert.deepEqual(rows.map(row=>Object.keys(row.intent!.metadata!)),[['outpoint'],['outpoint']],'a payout below the minimum has no deposit');
  const before=f.changes.length;for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:'unrelated',vtxos:[]});
  assert.equal(f.changes.length,before);
  for(const listener of f.receivers)listener({type:'connection_reset'});assert.equal(f.changes.length,before+1);
  await service.quote({to:'invoice'});const refund=f.contracts.at(-1)!;
  refund.vtxos=[{...contract.vtxos[0],txid:'cd'.repeat(32),script:refund.script,value:500}];
  assert.equal((await service.getActivityHistory()).find(row=>row.amount===500)!.intent?.label,'Lightning refund');
 }finally{await service[Symbol.asyncDispose]();}
});

test('saved Lightning shielding rejects a destination public signal without releasing its reservation',()=>{
 const record=shieldingRecord('tampered',{txid:'ab'.repeat(32),vout:0,value:1000,script:'00'});
 assert.equal(validateLightningSpend(record,owner,pool),record);record.body.publics[6]='2';
 assert.throws(()=>validateLightningSpend(record,owner,pool),/invalid; its funds remain reserved/);
 assert.equal(record.state,'prepared');assert.deepEqual(record.nullifiers,['1']);
});

test('a conclusively dropped payout shielding attempt retries under a new id with the same outpoint reference',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],attemptIds:string[]=[],references:string[]=[];
 const options={wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:(error:Error)=>errors.push(error)};
 const service=await createPrivateLightning(options);
 try{
  await service.receive({via:'lightning',amount:1000n});const payout=(await journal.payouts(hex.encode(await root.xOnlyPublicKey()),pool))[0]!;
  const coin={txid:'ab'.repeat(32),vout:0,value:1000,script:payout.script};f.base.getVtxos=async()=>[coin] as never;
  f.wallet.shieldLightning=async(_coin,_signer,store,request)=>{
   assert.ok([...f.live].some(name=>name.endsWith(`-payout-${coin.txid}:0`)));
   const old=await store.get(owner,pool,request.id);
   if(old)return {settled:async()=>{if(old.state==='dropped')throw new Error('previous attempt dropped');}} as never;
   attemptIds.push(request.id);references.push(request.reference);
   await store.create(shieldingRecord(request.id,coin));await store.finish(owner,pool,request.id,attemptIds.length===1?{state:'dropped',reason:'pool rejected'}:{state:'included',txid:'cd'.repeat(32)});
   return {settled:async()=>{if(attemptIds.length===1)throw new Error('pool rejected');}} as never;
  };
  await service.registerPayouts([payout]);await flushTasks();assert.equal(errors.length,1);
  await service.registerPayouts([payout]);await flushTasks();
  assert.equal(attemptIds.length,2);assert.notEqual(attemptIds[0],attemptIds[1]);assert.deepEqual(references,[`${coin.txid}:0`,`${coin.txid}:0`]);
  assert.deepEqual((await journal.list(owner,pool)).map(record=>record.state),['dropped','included']);
 }finally{await service[Symbol.asyncDispose]();}
});

test('payout shielding waits quietly for its lock and reports other task failures',async t=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await service.receive({via:'lightning',amount:1000n});
  const payout=(await journal.payouts(await lightningOwner(f.base),pool))[0]!,coin=payoutCoin(payout.script,1000);
  f.base.getVtxos=async()=>[coin] as never;
  const failure=new Error('Payout shield failed'),shield=t.mock.method(f.wallet,'shieldLightning',async()=>{throw failure;});
  const release=await f.acquireSession(recoveryLock(await lightningOwner(f.base),`${coin.txid}:${coin.vout}`));
  try{
   await service.registerPayouts([payout]);await flushTasks();
   assert.deepEqual(errors,[],'another holder shielding the payout does not report a Lightning error');
   assert.equal(shield.mock.callCount(),0);
  }finally{await release();}
  await service.registerPayouts([payout]);await flushTasks();
  assert.equal(shield.mock.callCount(),1,'the next scan retries after the holder releases the lock');
  assert.deepEqual(errors,[failure],'an unrelated failure in the shielding task still reaches onError');
 }finally{await service[Symbol.asyncDispose]();}
});

test('a payout below the pool minimum is reported once per cause, not on every pass',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await service.receive({via:'lightning',amount:1000n});
  const payout=(await journal.payouts(await lightningOwner(f.base),pool))[0]!,coin=payoutCoin(payout.script,200);
  f.base.getVtxos=async()=>[coin] as never;
  Object.assign(f.wallet,{isPoolPayout:()=>false});
  await service.registerPayouts([payout]);await flushTasks();
  assert.equal(errors.length,1);assert.match(errors[0]!.message,/below the pool minimum of 330 sats and cannot be shielded alone/);
  await service.registerPayouts([payout]);await flushTasks();
  assert.equal(errors.length,1,'the same payout on the next pass is not news');
  Object.assign(f.wallet,{depositFee:{fixedSats:50,bps:0}});
  await service.registerPayouts([payout]);await flushTasks();
  assert.equal(errors.length,2,'a new cause for the same payout is news');
  assert.match(errors[1]!.message,/after its 50-sat deposit fee/);
  assert.equal(f.shielded.length,0);
 }finally{await service[Symbol.asyncDispose]();}
});

test('payout shielding reports a failed lock acquisition and leaves the payout untouched',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 const ownerKey=await lightningOwner(f.base),coin={txid:'ab'.repeat(32),vout:0,value:1000};
 const lock=recoveryLock(ownerKey,`${coin.txid}:${coin.vout}`),failure=new Error('Payout lock unavailable');
 const acquireSession=async(name:string)=>{
  if(name===lock)throw failure;
  return f.acquireSession(name);
 };
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await service.receive({via:'lightning',amount:1000n});
  const payout=(await journal.payouts(ownerKey,pool))[0]!;
  f.base.getVtxos=async()=>[{...coin,script:payout.script}] as never;
  await service.registerPayouts([payout]);await flushTasks();
  assert.deepEqual(errors,[failure],'the payout lock error reaches onError');
  assert.equal(f.shielded.length,0,'shielding waits until the payout lock can be acquired');
 }finally{await service[Symbol.asyncDispose]();}
});

for(const state of ['prepared','included'] as const)test(`reload reuses the original ${state} shielding id and durable body without another POST`,async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),options={wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false};
 const first=await createPrivateLightning(options);await first.receive({via:'lightning',amount:1000n});await first[Symbol.asyncDispose]();
 const payout=(await journal.payouts(hex.encode(await root.xOnlyPublicKey()),pool))[0]!,coin={txid:'ab'.repeat(32),vout:0,value:1000,script:payout.script},id=`lightning-shield-${coin.txid}:0${state==='prepared'?'-1':''}`;
 const saved=shieldingRecord(id,coin);await journal.create(saved);if(state==='included')await journal.finish(owner,pool,id,{state,txid:'cd'.repeat(32)});
 let calls=0,posts=0;f.base.getVtxos=async()=>[coin] as never;
 f.wallet.shieldLightning=async(_coin,_signer,store,request)=>{calls++;assert.equal(request.id,id);assert.equal(request.reference,`${coin.txid}:0`);const existing=await store.get(owner,pool,id);if(!existing)posts++;assert.deepEqual(existing!.body,saved.body);return {settled:async()=>{if(state==='prepared')throw new Error('ambiguous pool reply');}} as never;};
 const restored=await createPrivateLightning(options);
 try{await flushTasks();assert.equal(calls,1);assert.equal(posts,0);assert.equal((await journal.list(owner,pool)).length,1);}finally{await restored[Symbol.asyncDispose]();}
});

test('startup rebuilds missing contracts and watches each payout once with or without a saved payout journal',async t=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),artifactOwner=hex.encode(await root.xOnlyPublicKey());
 for(let i=0;i<3;i++){const artifact=await materializeLightningArtifact(f.base,await journal.allocateArtifact(artifactOwner,pool,'receive'));await journal.updateArtifact(artifactOwner,pool,artifact);}
 const watched:string[]=[];
 t.mock.method(await f.base.getContractManager(),'setContractWatchState',async(script:string)=>{watched.push(script);});
 let scans=0;f.base.getVtxos=async()=>{scans++;assert.equal(f.contracts.length,3);return [];};
 for(const saved of [false,true]){
  f.contracts.length=0;watched.length=0;scans=0;
  assert.equal((await journal.payouts(artifactOwner,pool)).length,saved?3:0);
  const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
  try{
   assert.equal(scans,1);
   const payouts=await journal.payouts(artifactOwner,pool);assert.equal(payouts.length,3);
   assert.deepEqual(watched.sort(),payouts.map(p=>p.script).sort());
  }finally{await service[Symbol.asyncDispose]();}
 }
});

test('a saved payout with a conflicting artifact script still fails restart validation',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),key=await lightningOwner(f.base);
 const make=async()=>{
  const artifact=await materializeLightningArtifact(f.base,await journal.allocateArtifact(key,pool,'receive'));
  await journal.updateArtifact(key,pool,artifact);return artifact;
 };
 const first=await make(),other=await make();
 await journal.savePayouts(key,pool,[{id:first.id,descriptor:other.descriptor!,script:other.script!,address:other.address!}]);
 await assert.rejects(createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false}),/Lightning payout changed/);
 assert.equal(f.live.size,0);
});

test('a payout whose shielding keeps failing is reported once for each cause',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],ownerKey=await lightningOwner(f.base);
 let failure=new Error('The pool refused the proof.');
 Object.assign(f.wallet,{shieldLightning:async()=>{throw failure;}});
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await service.receive({via:'lightning',amount:1000n});
  const payout=(await journal.payouts(ownerKey,pool))[0]!;
  f.base.getVtxos=async()=>[{txid:'ab'.repeat(32),vout:0,value:1000,script:payout.script}] as never;
  for(let pass=0;pass<3;pass++){await service.registerPayouts([payout]);await flushTasks();}
  assert.deepEqual(errors.map(error=>error.message),['The pool refused the proof.'],'the same payout and cause is news once, however many passes');
  failure=new Error('The pool is unreachable.');
  await service.registerPayouts([payout]);await flushTasks();
  assert.deepEqual(errors.map(error=>error.message),['The pool refused the proof.','The pool is unreachable.'],'a new cause for the same payout is news');
 }finally{await service[Symbol.asyncDispose]();}
});

test('a pass that keeps throwing is reported once for each cause',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await service.receive({via:'lightning',amount:1000n});
  let failure=new Error('The indexer is unreachable.');
  f.base.getVtxos=async()=>{throw failure;};
  const pass=async()=>{for(const listener of f.receivers)listener({type:'connection_reset'});await flushTasks();};
  for(let turn=0;turn<3;turn++)await pass();
  assert.deepEqual(errors.map(error=>error.message),['The indexer is unreachable.'],'one notice, not one for every pass');
  failure=new Error('The contract store is unreadable.');
  await pass();
  assert.deepEqual(errors.map(error=>error.message),['The indexer is unreachable.','The contract store is unreadable.'],'a new cause is news');
 }finally{await service[Symbol.asyncDispose]();}
});

test('a saved payout whose contract cannot be rebuilt is reported once and left out, and a later pass takes it',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),key=await lightningOwner(f.base),errors:Error[]=[];
 const make=async()=>{const artifact=await materializeLightningArtifact(f.base,await journal.allocateArtifact(key,pool,'receive'));await journal.updateArtifact(key,pool,artifact);return artifact;};
 const good=await make(),broken=await make();
 await journal.savePayouts(key,pool,[good,broken].map(a=>({id:a.id,descriptor:a.descriptor!,script:a.script!,address:a.address!})));
 const manager=await f.base.getContractManager(),create=manager.createContract;
 let failures=1;
 manager.createContract=async(params:any)=>{if(params.script===broken.script&&failures-->0)throw new Error('The contract store could not be written.');return create(params);};
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await flushTasks();
  assert.deepEqual(errors.map(error=>error.message),['The contract store could not be written.'],'the one address is reported once and the start still finishes');
  assert.ok(f.contracts.some(contract=>contract.script===good.script),'the other address is watched');
  assert.ok(f.contracts.some(contract=>contract.script===broken.script),'and a later pass of the same start rebuilds the skipped one');
  f.base.getVtxos=async()=>[{txid:'ab'.repeat(32),vout:0,value:1000,script:broken.script}] as never;
  for(const listener of f.receivers)listener({type:'connection_reset'});await flushTasks();
  assert.equal(f.shielded.length,1,'so its money is shielded in this session');
  assert.equal(errors.length,1);
 }finally{manager.createContract=create;await service[Symbol.asyncDispose]();}
});

test('a saved on-chain exit whose contract cannot be rebuilt is taken by a later pass, under its reservation',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),key=await lightningOwner(f.base),errors:Error[]=[];
 const exit=await materializeLightningArtifact(f.base,await journal.allocateArtifact(key,pool,'exit'));
 await journal.updateArtifact(key,pool,exit);
 await journal.savePayouts(key,pool,[{id:exit.id,descriptor:exit.descriptor!,script:exit.script!,address:exit.address!}]);
 const manager=await f.base.getContractManager(),create=manager.createContract;
 let failures=1;
 manager.createContract=async(params:any)=>{if(params.script===exit.script&&failures-->0)throw new Error('The contract store could not be written.');return create(params);};
 const held=await f.acquireSession(exitReservation(key,exit.script!));
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await flushTasks();
  assert.deepEqual(errors.map(error=>error.message),['The contract store could not be written.'],'the exit is reported once and the start still finishes');
  assert.ok(f.contracts.some(contract=>contract.script===exit.script),'and a later pass of the same start rebuilds it');
  f.base.getVtxos=async()=>[{txid:'ab'.repeat(32),vout:0,value:1000,script:exit.script}] as never;
  for(const listener of f.receivers)listener({type:'connection_reset'});await flushTasks();
  assert.equal(f.shielded.length,0,'the rebuilt payout is still the reservation of whoever drives the exit');
  await held();
  for(const listener of f.receivers)listener({type:'connection_reset'});await flushTasks();
  assert.equal(f.shielded.length,1,'and once that is over it is shielded');
  assert.equal(errors.length,1);
 }finally{manager.createContract=create;await service[Symbol.asyncDispose]();}
});

test('startup refuses an artifact with a descriptor but incomplete payout settings',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),artifactOwner=hex.encode(await root.xOnlyPublicKey()),artifact=await journal.allocateArtifact(artifactOwner,pool,'receive');
 await journal.updateArtifact(artifactOwner,pool,{...artifact,descriptor:root.descriptor.replace('*','0')});
 await assert.rejects(createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false}),/Incomplete saved Lightning artifact/);
});

const mutiny=getNetwork('mutinynet'),keyAt=(n:number)=>schnorr.getPublicKey(new Uint8Array(32).fill(n));
const bitcoinAddress=Address(mutiny).encode({type:'tr',pubkey:keyAt(6)});
function onchainAnswer(request:any){
 const t=request.profile,now=Math.floor(Date.now()/1000),give=Number(request.amount)+50,fee=BigInt(t.max_network_fee);
 const seconds=(n:number)=>({type:'seconds' as const,value:BigInt(n)}),delay=seconds(4096);
 const shared={operatorKey:server,preimageHash:ripemd160(hex.decode(t.payment_hash))};
 const lock=UnifiedHTLC.script({...shared,rail:'arkade',sender:hex.decode(t.client_refund_pubkey),receiver:keyAt(1),
  refundLocktime:BigInt(now+720_000),claimDelay:delay,jointRefundDelay:delay,soloRefundDelay:seconds(720_384),
  senderScript:ArkAddress.decode(t.refund_address).pkScript.slice(2),receiverScript:keyAt(8),minClaimSat:BigInt(give),claimFeeCapSat:0n});
 const payout=UnifiedHTLC.script({...shared,rail:'bitcoin',sender:keyAt(7),receiver:hex.decode(t.payout_pubkey),
  refundLocktime:BigInt(now+86_400),claimDelay:seconds(360_960),jointRefundDelay:seconds(360_448),soloRefundDelay:seconds(360_448),
  minExitDelay:seconds(8192),senderScript:keyAt(9),receiverScript:hex.decode(t.payout_pk_script).slice(2),minClaimSat:BigInt(request.amount)-fee,claimFeeCapSat:fee});
 return {v:1,type:'rfq_quote',contract_version:'unified-htlc-v1',rfq_id:request.rfq_id,pair:request.pair,from_amount:give,to_amount:Number(request.amount),
  valid_until:now+3600,refund_locktime:now+720_000,solver_pubkey:hex.encode(keyAt(1)),profile:{
   lockup_address:lock.address('tark',server).encode(),receiver_pk_script:'5120'+hex.encode(keyAt(8)),htlc_pubkey:hex.encode(keyAt(7)),
   htlc_locktime:now+86_400,htlc_address:payout.onchainAddress(mutiny),min_confirmations:2,refund_without_receiver_delay:720_384,
   amount:String(give),htlc_refund_pk_script:'5120'+hex.encode(keyAt(9)),htlc_refund_delay:360_448,htlc_claim_delay:360_960,max_network_fee:String(fee)}};
}

async function bitcoinSendFixture(onList:()=>Promise<void>=async()=>{},onOwnList:()=>Promise<void>=async()=>{}){
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),requests:any[]=[],errors:Error[]=[],discovery_pubkey=hex.encode(keyAt(4)),list:number[]=[];
 const asset={name:'Bitcoin',ticker:'BTC',decimals:8},card={solver:'solver',discovery_pubkey,transports:{nostr:{relays:['wss://relay.test']}},
  base_asset:{id:btcOn('arkade','mutinynet'),...asset},quote_asset:{id:btcOn('bitcoin','mutinynet'),...asset},fee_bps:50,
  min_base_amount:'1000',max_base_amount:'1000000',min_quote_amount:'1000',max_quote_amount:'1000000',source:'https://registry.example/mutinynet.json',sourceType:'registry' as const};
 const chain={getFeeRate:async()=>2,getChainTip:async()=>({height:100,time:10}),getCoins:async()=>[],getTransactions:async()=>[]};
 const indexer={getVtxos:async()=>({vtxos:[]})},manager=await f.base.getContractManager(),reads:string[]=[];
 manager.getContracts=async filter=>f.contracts.filter(c=>!filter?.script||filter.script===c.script);
 Object.assign(f.base,{network:mutiny,getAddress:async()=>script.address('tark',server).encode(),onchainProvider:chain,getOutputIndexer:async()=>indexer,
  getTransactionHistory:async()=>{reads.push('history');return [];},getVtxos:async()=>{reads.push('payout scan');return [];},getOperatorInfo:async()=>({
  checkpointTapscript:hex.encode(CSVMultisigTapscript.encode({timelock:{type:'seconds',value:4096n},pubkeys:[server]}).script),
  signerPubkey:hex.encode(server),network:'mutinynet',dust:330n,vtxoMinAmount:0n,unilateralExitDelay:4096n,boardingExitDelay:8192n,deprecatedSigners:[]})});
 // Two notes, so the shortfall names the largest and not the sum.
 Object.assign(f.wallet,{account:{spendableNotes:()=>[{amount:100_000n},{amount:10_000n}]},canWithdraw:(n:bigint)=>n<=100_000n});
 const callbacks=new Set<(update:SwapUpdate)=>void>();
 const clientFactory=(config:SwapClientConfig)=>{
  const client=createSwapClient(config),onUpdate=client.onUpdate.bind(client);
  assert.equal((config.corridors?.onchain?.chain as {provider:unknown}).provider,chain);
  // As the library does, a payment's own client reads the market list once, with whichever of the two calls comes first.
  let loaded:Promise<void>|undefined;const load=()=>loaded??=onOwnList();
  const watched={...client,markets:async()=>{await load();return client.markets();},quote:async(...args:Parameters<SwapClient['quote']>)=>{await load();return client.quote(...args);},
   onUpdate(fn:(update:SwapUpdate)=>void){const off=onUpdate(fn);callbacks.add(fn);return ()=>{off();callbacks.delete(fn);};}} as SwapClient;
  return config.policy?.drive==='readonly'?{...watched,markets:async()=>{list.push(1);await onList();return client.markets();}} as SwapClient:watched;
 };
 const open=()=>createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,
  onError:error=>errors.push(error),discovery:{snapshot:[card]},transportFor:()=>({attestedResponder:discovery_pubkey,requestQuote:async(request:any)=>{requests.push(request);return onchainAnswer(request);},status:async()=>null,close:async()=>{}} as never)});
 const service=await open(),namespace=`shielded-lightning-${await lightningOwner(f.base)}-${pool}-lightning-0`,router=new PaymentRouter({wallet:f.wallet,prefs:{priority:SHIELDED_PRIORITY}});
 for(const rail of lightningRails(f.wallet,service))router.use(rail);
 return {...f,service,open,router,journal,requests,errors,callbacks,reads,list,repo:()=>f.repositories.get(namespace)!};
}

test('Bitcoin intent quotes and accepts with the installed swap SDK, paying one claim budget and using independent recoverable keys',async()=>{
 const f=await bitcoinSendFixture();
 try{
  const q=await f.router.route({raw:`bitcoin:${bitcoinAddress}?amount=0.0005`}),req=f.requests[0],fee=Number(req.profile.max_network_fee);
  assert.equal(q.railId,'onchain-swap');assert.equal(f.requests.length,1);assert.equal(req.amount_side,'to');assert.ok(fee>0);
  assert.equal(Number(req.amount),50_000+fee);assert.deepEqual([q.amount,q.fee,q.total],[50_000,50+fee,50_050+fee]);
  assert.notEqual(req.profile.client_refund_pubkey,req.profile.payout_pubkey);assert.deepEqual(f.reads,[]);
  const [artifact]=await f.journal.artifacts(await lightningOwner(f.base),pool);
  const view=await artifactWallet(f.base,artifact!,async()=>{throw new Error('test');},()=>0);
  assert.equal((await provisionRefundKey(view)).address,req.profile.refund_address);
  const handle=await q.send();
  for(let n=0;n<10&&!f.funded.length;n++)await flushTasks();
  assert.equal(f.funded.length,1);
  const record=await f.repo().getSwapRecord(String(q.meta?.quoteId));assert.ok(record?.family==='rfq'&&record.kind==='onchain_send');
  const kept=record.profile as {signer?:object;hashlock?:{preimageSaltHex?:string}};
  assert.equal(hex.encode(sha256(await preimageForSwapRecord(view,{...kept.signer,...kept.hashlock}))),req.profile.payment_hash);
  assert.equal(kept.hashlock?.preimageSaltHex?.length,64);
  assert.deepEqual(f.funded.map(args=>args.slice(1,4)),[[req.profile.payment_hash,record.lockupAddress,BigInt(q.total)]]);
  assert.equal(record.fundingTxid,'ab'.repeat(32));assert.equal((await f.service.getActivityHistory())[0]!.intent?.outcome,'pending');
  for(let n=0;n<10&&handle.status==='pending';n++)await flushTasks();
  assert.equal(handle.status,'sent');
  assert.equal(await paymentStage(handle),'funded');
  await f.repo().saveSwapRecord({...record,state:'settled',profile:{...record.profile,claimTxid:'cd'.repeat(32)}});
  for(const emit of f.callbacks)emit({swap:{id:`rfq:${record.id}`,fundingTxid:record.fundingTxid},outcome:'claimed'} as SwapUpdate);
  assert.equal((await handle.settled({timeoutMs:1000})).swapId,`rfq:${record.id}`);await flushTasks();
  assert.equal((await f.journal.artifacts(await lightningOwner(f.base),pool))[0]?.state,'ended');
 }finally{await f.service[Symbol.asyncDispose]();}
 const restored=await f.open();
 try{
  const [row]=await restored.getActivityHistory();assert.equal(row?.intent?.outcome,'claimed');
  assert.deepEqual(row?.intent?.metadata,{to:bitcoinAddress,delivered:50_000,fundingTxid:'ab'.repeat(32),onchainTxid:'cd'.repeat(32)});
  assert.equal(f.funded.length,1);assert.deepEqual(f.errors,[]);
 }finally{await restored[Symbol.asyncDispose]();}
});

test('a funded Bitcoin swap carries the last moment this wallet can pay, as the SDK decides it',async()=>{
 const f=await bitcoinSendFixture();
 try{
  const q=await f.service.quote({to:bitcoinAddress,amount:50_000n,amountOn:'take'});
  await f.service.accept(q);
  const record=await f.repo().getSwapRecord(q.id);assert.ok(record?.family==='rfq');
  const htlcLocktime=Number(record.profile.htlcLocktime),[row]=await f.service.getActivityHistory();
  const payBy=Number(row?.intent?.metadata?.payBy);
  assert.equal(row?.intent?.outcome,'pending');
  assert.equal(payBy,htlcLocktime-ONCHAIN_CLAIM_MARGIN_SECONDS);
  assert.equal(row?.intent?.metadata?.refundFrom,record.refundLocktime);
  const utxo={txid:'ab'.repeat(32),vout:0,value:50_000,status:{confirmed:true,block_height:99,block_time:1}} as never;
  const action=(now:number)=>nextOnchainAction({phase:{phase:'claimable',utxo},htlcLocktime,now});
  assert.equal(action(payBy),'claim','the named moment is still this wallet’s to pay');
  assert.equal(action(payBy+1),'claim_window_closed','one second later it is not');
  assert.deepEqual(f.errors,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('a Bitcoin swap names a claim that may already be public, and calls a payment failed only from its record',async t=>{
 const f=await bitcoinSendFixture();
 try{
  const q=await f.service.quote({to:bitcoinAddress,amount:50_000n,amountOn:'take'});
  await f.service.accept(q);
  const record=await f.repo().getSwapRecord(q.id);assert.ok(record?.family==='rfq');
  const payBy=Number((await f.service.getActivityHistory())[0]!.intent!.metadata!.payBy);
  // A lost answer leaves the attempt and no txid, and the receipt this row was built from predates both.
  await f.repo().saveSwapRecord({...record,profile:{...record.profile,claimSubmittedAt:payBy-3000}});
  t.mock.timers.enable({apis:['Date'],now:(payBy-600)*1000});
  const early=(await f.service.getActivityHistory())[0];
  assert.deepEqual([early?.intent?.metadata?.claimSent,early?.intent?.metadata?.unpaid],[true,undefined],'a claim that may already be public is named while the swap is still pending');
  t.mock.timers.setTime((payBy+120)*1000);
  const sent=(await f.service.getActivityHistory())[0];
  assert.equal(sent?.intent?.outcome,'pending');
  assert.deepEqual([sent?.intent?.metadata?.claimSent,sent?.intent?.metadata?.unpaid],[true,undefined]);
  await f.repo().saveSwapRecord({...record,profile:{...record.profile}});
  t.mock.timers.setTime((payBy+30)*1000);
  const racing=(await f.service.getActivityHistory())[0];
  assert.deepEqual([racing?.intent?.metadata?.claimSent,racing?.intent?.metadata?.unpaid],[undefined,undefined],'inside the grace the last claim of the driver may still be on its way, so nothing is named');
  t.mock.timers.setTime((payBy+120)*1000);
  const none=(await f.service.getActivityHistory())[0];
  assert.deepEqual([none?.intent?.metadata?.claimSent,none?.intent?.metadata?.unpaid],[undefined,true],'only a stored record with no claim at all names the payment failed');
  assert.deepEqual(f.errors,[]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('Bitcoin intent reload keeps one pending payment and its destination until the chain settles',async()=>{
 const f=await bitcoinSendFixture(),submitted:Transaction[]=[];
 let htlc:string,amount:number;
 try{
  const q=await f.service.quote({to:bitcoinAddress,amount:50_000n,amountOn:'take'});
  const swap=await f.service.accept(q);assert.equal(swap.fundingTxid,'ab'.repeat(32));
  assert.equal(f.funded.length,1);
  const record=await f.repo().getSwapRecord(q.id);assert.ok(record?.family==='rfq');
  htlc=String(record.profile.htlcAddress);amount=Number(f.requests[0].amount);
 }finally{await f.service[Symbol.asyncDispose]();}
 const funding=new Transaction();
 funding.addInput({txid:new Uint8Array(32).fill(42),index:0});
 funding.addOutput({amount:BigInt(amount),script:OutScript.encode(Address(mutiny).decode(htlc)!)});
 const chain=Object.assign(f.base.onchainProvider,{getCoins:async(address:string)=>address===htlc?[{txid:funding.id,vout:0,value:amount,status:{confirmed:true,block_height:99,block_time:1}}]:[],
  getRawTransaction:async(txid:string)=>{assert.equal(txid,funding.id);return funding.toBytes();},watchAddresses:async()=>()=>{},
  getTxStatus:async()=>({confirmed:false}),getTxOutspend:async()=>({spent:false})});
 const actual=await RealWallet.create({identity:root,walletMode:'hd',settlementConfig:false,onchainProvider:chain,
  storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository()},
  arkProvider:{getInfo:async()=>({...operatorInfo,signerPubkey:'02'+hex.encode(server),unilateralExitDelay:4096n,boardingExitDelay:8192n}),
   cosignOnchainTx:async(encoded:string)=>{const tx=Transaction.fromPSBT(base64.decode(encoded));submitted.push(tx);return tx.id;}} as never,
  indexerProvider:{getVtxos:async()=>({vtxos:[]}),subscribeForScripts:async()=>'sub',getSubscription:async function*(){},unsubscribeForScripts:async()=>{}} as never});
 f.base.cosignOnchainTx=actual.cosignOnchainTx.bind(actual);
 try{
  const resumed=await f.open();
  try{
   for(let n=0;n<10&&!submitted.length;n++)await flushTasks();
   const [row]=await resumed.getActivityHistory();
   assert.equal(row?.settled,false);assert.equal(row?.intent?.outcome,'pending');assert.equal(row?.intent?.metadata?.to,bitcoinAddress);
   assert.equal(f.funded.length,1);assert.equal(f.requests.length,1);assert.deepEqual(f.errors,[]);
   assert.equal(submitted.length,1);
   const [claim]=submitted;assert.equal(claim!.inputsLength,1);assert.equal(claim!.outputsLength,2);
   assert.equal(claim!.getOutput(1).amount,0n);
   assert.equal(hex.encode(claim!.getInput(0).txid!),funding.id);assert.equal(claim!.getOutput(0).amount,50_000n);
   assert.equal(hex.encode(claim!.getOutput(0).script!),'5120'+hex.encode(keyAt(6)));
  }finally{await resumed[Symbol.asyncDispose]();}
 }finally{await actual.dispose();}
});

test('Bitcoin intent fails locally for impossible amounts, refuses an altered payout and never retries a public exit',async()=>{
 const f=await bitcoinSendFixture();let exits=0;
 f.router.use({id:'onchain',match:()=>true,quote:async()=>{exits++;throw new Error('ordinary exit');}});
 try{
  await assert.rejects(f.router.route({raw:bitcoinAddress,amount:200_000}),/unreserved/);
  await assert.rejects(f.router.route({raw:bitcoinAddress,amount:100}),/at least 330/);
  await assert.rejects(f.router.route({raw:`bitcoin:${bitcoinAddress}?amount=0.0005`,amount:50_001}),
   {message:'This payment link asks for 50,000 sats, not the 50,001 sats typed. Set the amount to 50,000 sats to pay it.'});
  await assert.rejects(f.router.route({raw:`bitcoin:${bitcoinAddress}?amount=0.00000100`,amount:100}),/at least 330/,'a link below the swap minimum keeps its own refusal');
  assert.equal(f.requests.length,0);
  const q=await f.router.route({raw:bitcoinAddress,amount:50_000});
  const repo=f.repo(),get=repo.getSwapRecord.bind(repo);
  repo.getSwapRecord=async id=>{const record=await get(id);return record?.family==='rfq'?{...record,profile:{...record.profile,payoutPkScript:'5120'+hex.encode(keyAt(22))}}:record;};
  await assert.rejects((await q.send()).settled({timeoutMs:1000}),/saved Bitcoin payout/);
  assert.deepEqual([f.funded.length,f.requests.length,exits],[0,1,0]);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('a Bitcoin payment that only its fee puts out of reach names the total and the largest note',async()=>{
 const f=await bitcoinSendFixture();
 try{
  await assert.rejects(f.router.route({raw:bitcoinAddress,amount:100_000}),(error:unknown)=>{
   assert.ok(error instanceof NoteShortfall);
   assert.ok(error.total>100_000,`the total carries the fee: ${error.total}`);
   assert.equal(error.message,`This payment needs ${error.total.toLocaleString('en-US')} sats with its fee. Your largest free note holds 100,000 sats.`);
   return true;
  });
  assert.equal(f.requests.length,1);
  assert.equal(f.funded.length,0);
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('a Bitcoin review closed while the market list loads tells the solver nothing',async()=>{
 let release=()=>{},gate=Promise.resolve();
 const f=await bitcoinSendFixture(()=>gate);
 try{
  const seen:{closed:string;reads:number;requests:number}[]=[];
  for(const closed of ['never','before the quote','during the market list'] as const){
   gate=new Promise<void>(resolve=>{release=resolve;});
   const before=f.requests.length,read=f.list.length;
   const quotes=pageQuotes(()=>{}),context={wallet:{},revision:0,key:closed};
   quotes.load(context,assertCurrent=>{
    const router=new PaymentRouter({wallet:f.wallet,prefs:{priority:SHIELDED_PRIORITY}});
    for(const rail of lightningRails(f.wallet,f.service,undefined,assertCurrent))router.use(rail);
    return pageQuoteRoute(()=>pagePaymentRoute(router,{raw:bitcoinAddress,amount:50_000},assertCurrent),()=>undefined,assertCurrent);
   });
   if(closed==='before the quote')quotes.invalidate(context,false);
   await flushTasks();const during=f.list.length-read;
   if(closed==='during the market list')quotes.invalidate(context,false);
   release();await flushTasks();
   seen.push({closed,reads:during,requests:f.requests.length-before});
   // A quote that arrived holds a timer until it expires, which would keep this process alive.
   quotes.clear();
  }
  assert.deepEqual(seen,[{closed:'never',reads:1,requests:1},{closed:'before the quote',reads:0,requests:0},{closed:'during the market list',reads:1,requests:0}]);
 }finally{release();await f.service[Symbol.asyncDispose]();}
});

for(const list of ['shared','own'] as const)test(`a review closed while the ${list} market list loads never reaches the solver`,async()=>{
 let release=()=>{},gate=Promise.resolve(),open=true,reads=0;
 const held=()=>{reads++;return gate;},f=await (list==='shared'?bitcoinSendFixture(held):bitcoinSendFixture(undefined,held));
 try{
  gate=new Promise<void>(resolve=>{release=resolve;});
  const quoting=f.service.quote({to:bitcoinAddress,amount:50_000n,amountOn:'take'},()=>{if(!open)throw new Error('Review cancelled');});
  await flushTasks();
  assert.equal(reads,1,'the list is read before the request');
  open=false;release();
  await assert.rejects(quoting,/Review cancelled/);
  assert.equal(f.requests.length,0,'a review closed while that list loaded never reaches the solver');
  gate=Promise.resolve();
  await f.service.quote({to:bitcoinAddress,amount:50_000n,amountOn:'take'},()=>{});
  assert.equal(f.requests.length,1,'the check belongs to the call that carries it, so the next review asks as before');
 }finally{release();await f.service[Symbol.asyncDispose]();}
});

test('a saved pre-upgrade Lightning send resolves through the legacy driver without issuing new funding',async()=>{
 const {lightningSendContract,registerLockupContract}=await import('@arkade-os/swap-legacy/protocol');
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),owner=await lightningOwner(f.base),errors:Error[]=[];
 const now=Math.floor(Date.now()/1000),id='saved-vhtlc',artifact=await materializeLightningArtifact(f.base,await journal.allocateArtifact(owner,pool,'send'));
 await journal.updateArtifact(owner,pool,{...artifact,state:'accepted',quoteId:id,expiresAt:now-5});
 const preimage=new Uint8Array(32).fill(7),paymentHash=hex.encode(sha256(preimage)),funding='aa'.repeat(32);
 const lock=lightningSendContract({solverPubkey:keyAt(1),operatorPubkey:server,paymentHash,refundLocktime:now+60_000,claimDelay:4096,
  emulatorPubkey:keyAt(9),refundPkScript:hex.decode(artifact.script!),senderPubkey:deriveDescriptorLeafPubKey(artifact.descriptor!),receiverPkScript:script.pkScript});
 const lockupAddress=lock.address('tark',server).encode(),manager=await f.base.getContractManager();
 Object.assign(manager,{getUnsupportedContracts:async()=>[]});
 manager.getContracts=async filter=>f.contracts.filter(c=>!filter?.script||filter.script===c.script);
 await registerLockupContract(manager as never,lock,lockupAddress);
 const tx=new Transaction({allowUnknownInputs:true,allowUnknownOutputs:true});
 tx.addInput({txid:funding,index:1,tapLeafScript:[lock.claim()]});tx.addOutput({script:script.pkScript,amount:2113n});setArkPsbtField(tx,0,ConditionWitness,[preimage]);
 const indexer={getVtxos:async()=>({vtxos:[{txid:funding,vout:1,spentBy:tx.id,arkTxId:'bb'.repeat(32)}]}),getVirtualTxs:async()=>({txs:[base64.encode(tx.toPSBT())]})};
 Object.assign(f.base,{network:mutiny,getOutputIndexer:async()=>indexer,indexerProvider:indexer,getOperatorInfo:async()=>operatorInfo});
 const repo=f.repositoryFor(`shielded-lightning-${owner}-${pool}-${artifact.id}`),give=btcOn('arkade','mutinynet'),take=btcOn('bolt11','mutinynet');
 await repo.saveSwapRecord({id,family:'rfq',kind:'lightning_send',rfqId:'old-rfq',state:'pending',lockupAddress,lockupPkScript:hex.encode(lock.pkScript),lock:{hash:paymentHash},
  route:{give:{corridor:'arkade',asset:give,instrument:{kind:'wallet'}},take:{corridor:'lightning',asset:take,instrument:{kind:'invoice',bolt11:'stored'}}},
  profile:{hashlock:{paymentHash}},fundingTxid:funding,give:{asset:give,amount:'2113'},take:{asset:take,amount:'2100'},fee:{asset:give,amount:'13'},
  market:{kind:'restored',backend:'rfq'},createdAt:now-30,updatedAt:now-10,expiresAt:now-5} as unknown as SwapRecord);
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,discovery:{snapshot:[]},repositoryFor:f.repositoryFor,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  const updates:unknown[]=[];service.onUpdate(({swap,outcome})=>updates.push({id:swap.id,outcome}));
  await flushTasks();assert.deepEqual(errors,[]);assert.equal(f.funded.length,0);
  const saved=await repo.getSwapRecord(id);assert.ok(saved?.family==='rfq');assert.equal(saved.state,'settled');
  assert.deepEqual(updates,[{id:`rfq:${id}`,outcome:'paid'}]);
  assert.equal((await service.getActivityHistory())[0]?.intent?.outcome,'paid');
  assert.equal((await journal.artifacts(owner,pool))[0]?.state,'ended');
 }finally{await service[Symbol.asyncDispose]();}
});

test('private Lightning funds only the verified full HTLC from the pool and persists distinct unpaid receive artifacts',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository();
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  const q=await service.quote({to:'invoice'});await service.accept(q);
  assert.equal(f.funded.length,1);assert.deepEqual(f.funded[0]!.slice(1,4),['01'.repeat(32),script.address('tark',server).encode(),1003n]);
  assert.equal(f.funded[0]![6],q.expiresAt);
  const [a,b]=await Promise.all([service.receive({via:'lightning',amount:1000n}),service.receive({via:'lightning',amount:1000n})]);
  assert.notEqual(a.id,b.id);assert.equal(new Set(f.provisioned).size,3);
  assert.equal(f.shielded.length,0);assert.equal((await journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool)).length,3);
 }finally{await service[Symbol.asyncDispose]();}
 assert.equal(f.live.size,0);
});

for(const asset of ['arkade:mutinynet/slip44:1','arkade:mutinynet/slip44:0'] as const)test(`a ${asset.endsWith(':1')?'canonical':'legacy'} Mutinynet Bitcoin send funds its verified HTLC`,async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),clientFactory=(config:SwapClientConfig)=>{
  const client=f.clientFactory(config);return {...client,quote:async(input:Parameters<SwapClient['quote']>[0])=>{const quoted=await client.quote(input);return {...quoted,route:{...quoted.route,give:{...quoted.route.give,asset}},give:{...quoted.give,asset}} as Quote;}};
 };
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  const quoted=await service.quote({to:'invoice'});assert.equal(quoted.route.give.asset,asset);
  await service.accept(quoted);assert.equal(f.funded.length,1);assert.equal(f.funded[0]![2],script.address('tark',server).encode());assert.equal(f.funded[0]![3],1003n);assert.equal(f.funded[0]![6],quoted.expiresAt);
 }finally{await service[Symbol.asyncDispose]();}
});

for(const field of ['issued asset','give corridor','take corridor','deadline','program'] as const)test(`canonical Bitcoin funding still rejects a stored HTLC with an altered ${field}`,async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository();
 const repositoryFor=(name:string)=>{
  const repository=f.repositoryFor(name),get=repository.getSwapRecord.bind(repository);
  repository.getSwapRecord=async id=>{
   const record=await get(id);if(record?.family!=='rfq')return record;
   if(field==='issued asset')return {...record,route:{...record.route,give:{...record.route.give,asset:`arkade:mutinynet/asset:${'ab'.repeat(34)}`}}};
   if(field==='give corridor')return {...record,route:{...record.route,give:{...record.route.give,corridor:'lightning'}}};
   if(field==='take corridor')return {...record,route:{...record.route,take:{...record.route.take,corridor:'arkade'}}};
   if(field==='deadline')return {...record,expiresAt:record.expiresAt+1};
   return {...record,lockupPkScript:'5120'+'ab'.repeat(32)};
  };
  return repository;
 };
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{await assert.rejects(service.accept(await service.quote({to:'invoice'})),{message:'Private Lightning funding does not match its stored HTLC'});assert.equal(f.funded.length,0);}
 finally{await service[Symbol.asyncDispose]();}
});

test('acceptance ambiguity reconstructs the same durable artifact and resumes it on reload',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),options={wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false};
 const service=await createPrivateLightning(options),q=await service.quote({to:'invoice'});f.failAccept();
 await assert.rejects(service.accept(q),/lost acceptance response/);
 assert.equal(f.funded.length,0);assert.equal(f.starts.length,1);
 await service[Symbol.asyncDispose]();
 const restored=await createPrivateLightning(options);
 try{assert.equal(f.starts.length,2);assert.equal((await journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool)).length,1);}finally{await restored[Symbol.asyncDispose]();}
});

async function interruptedFunding(){
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),options={wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false};
 const service=await createPrivateLightning(options),q=await service.quote({to:'invoice'});f.failAccept();await assert.rejects(service.accept(q),/lost acceptance response/);await service[Symbol.asyncDispose]();
 const record=spend('lightning-fund-0',pool,'1','01'.repeat(32));record.amount='1003';record.body.publics[4]='1003';record.expiresAt=q.expiresAt;
 await journal.create(record);return {...f,journal,options,record};
}

test('reload resumes only an existing durable funding body for the same accepted artifact',async()=>{
 const f=await interruptedFunding(),service=await createPrivateLightning(f.options);
 try{
  for(let i=0;i<20&&!f.funded.length;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(f.funded.length,1);assert.equal(f.funded[0]![0],'lightning-fund-0');
  assert.deepEqual((await f.journal.get(owner,pool,'lightning-fund-0'))!.body,f.record.body);
  assert.equal((await f.journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool)).length,1);
 }finally{await service[Symbol.asyncDispose]();}
});

test('a funding the pool dropped is never funded a second time by a reload, and every later pass reads the record first',async()=>{
 const f=await interruptedFunding();
 await f.journal.finish(owner,pool,'lightning-fund-0',{state:'dropped',reason:'pool rejected'});
 for(const round of ['reload','restart on the same journal'] as const){
  const service=await createPrivateLightning(f.options);
  try{
   // The same wait the test above needs to see the one funding of a record that was not dropped.
   for(let i=0;i<20&&!f.funded.length;i++)await new Promise(resolve=>setTimeout(resolve,5));
   assert.equal(f.funded.length,0,round);
  }finally{await service[Symbol.asyncDispose]();}
 }
 // Every later pass goes through startSession, which reads the record first: acceptance recovery, the 20-second tick and a reload all stop there.
 const source=readFileSync(new URL('../src/shielded/lightning-wallet.ts',import.meta.url),'utf8');
 assert.match(source,/if\(!funding\|\|funding\.state==='dropped'\)\{await startClient\(session\);return;\}/);
 assert.ok(f.starts.length>=2,'the client is started again instead');
});

test('a tab whose sibling holds a swap session still opens Lightning, and leaves that swap to the sibling',async()=>{
 const f=await interruptedFunding(),errors:Error[]=[],[artifact]=await f.journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool);
 const held=`shielded-lightning-${await lightningOwner(f.base)}-${pool}-${artifact!.id}`;f.live.add(held);
 const service=await createPrivateLightning({...f.options,onError:error=>errors.push(error)});
 try{
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(f.funded.length,0,'only the tab holding the session drives the swap');
  assert.match(errors.map(e=>e.message).join('|'),/another tab/);
 }finally{await service[Symbol.asyncDispose]();}
 assert.ok(f.live.has(held));
});

test('a tab takes over a swap on the next timer pass after its sibling lets go of it',async t=>{
 const f=await interruptedFunding(),[artifact]=await f.journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool);
 const held=`shielded-lightning-${await lightningOwner(f.base)}-${pool}-${artifact!.id}`;f.live.add(held);
 t.mock.timers.enable({apis:['setTimeout']});
 const service=await createPrivateLightning(f.options);
 try{
  await flushTasks();t.mock.timers.tick(20_000);await flushTasks();
  assert.equal(f.funded.length,0,'a sibling still holding the swap keeps it');
  f.live.delete(held);t.mock.timers.tick(20_000);await flushTasks();
  assert.equal(f.funded.length,1,'the swap resumes here once the sibling lets go');assert.ok(f.live.has(held));
 }finally{await service[Symbol.asyncDispose]();t.mock.timers.reset();}
});

test('a tab taking over a swap its sibling started later also watches that swap\'s payout',async t=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),options={wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false};
 t.mock.timers.enable({apis:['setTimeout']});
 const tab=await createPrivateLightning(options);
 try{
  const sibling=await createPrivateLightning(options),q=await sibling.quote({to:'invoice'});f.failAccept();await assert.rejects(sibling.accept(q),/lost acceptance response/);await sibling[Symbol.asyncDispose]();
  const [artifact]=await journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool),watched:string[]=[];
  t.mock.method(await f.base.getContractManager(),'setContractWatchState',async(script:string)=>{watched.push(script);});
  t.mock.timers.tick(20_000);await flushTasks();
  assert.ok(watched.includes(artifact!.script!),'the payout is watched by the tab that now drives the swap');
 }finally{await tab[Symbol.asyncDispose]();t.mock.timers.reset();}
});

test('a tab also watches the payout of a swap its sibling started later and that has already ended',async t=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),options={wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false};
 t.mock.timers.enable({apis:['setTimeout']});
 const tab=await createPrivateLightning(options);
 try{
  const sibling=await createPrivateLightning(options),q=await sibling.quote({to:'invoice'});f.failAccept();await assert.rejects(sibling.accept(q),/lost acceptance response/);await sibling[Symbol.asyncDispose]();
  const key=hex.encode(await root.xOnlyPublicKey()),[artifact]=await journal.artifacts(key,pool);artifact!.state='ended';await journal.updateArtifact(key,pool,artifact!);
  const watched:string[]=[];t.mock.method(await f.base.getContractManager(),'setContractWatchState',async(script:string)=>{watched.push(script);});
  const starts=f.starts.length;t.mock.timers.tick(20_000);await flushTasks();
  assert.ok(watched.includes(artifact!.script!));assert.equal(f.starts.length,starts);assert.equal(f.funded.length,0,'an ended swap is watched, not driven');
 }finally{await tab[Symbol.asyncDispose]();t.mock.timers.reset();}
});

test('a payout watch that fails is reported once and retried, so the swap is still taken over',async t=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],options={wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:(error:Error)=>errors.push(error)};
 t.mock.timers.enable({apis:['setTimeout']});
 const tab=await createPrivateLightning(options);
 try{
  const sibling=await createPrivateLightning(options),q=await sibling.quote({to:'invoice'});f.failAccept();await assert.rejects(sibling.accept(q),/lost acceptance response/);await sibling[Symbol.asyncDispose]();
  const [artifact]=await journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool);let failures=2;
  t.mock.method(await f.base.getContractManager(),'setContractWatchState',async()=>{if(failures-->0)throw new Error('watch unavailable');});
  const starts=f.starts.length;
  for(let i=0;i<2;i++){t.mock.timers.tick(20_000);await flushTasks();}
  assert.equal(failures,0,'each pass retries the watch');assert.equal(f.starts.length,starts,'a swap is not started while its payout is unwatched');
  t.mock.timers.tick(20_000);await flushTasks();
  assert.equal(errors.filter(e=>e.message==='watch unavailable').length,1);assert.ok(f.starts.length>starts,'the swap is taken over once its watch is in place');assert.ok(f.live.has(`shielded-lightning-${await lightningOwner(f.base)}-${pool}-${artifact!.id}`));
 }finally{await tab[Symbol.asyncDispose]();t.mock.timers.reset();}
});

test('a swap that cannot open for another reason is reported once, not again on every tick',async t=>{
 const f=await interruptedFunding(),errors:Error[]=[],[artifact]=await f.journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool);
 const lock=`shielded-lightning-${await lightningOwner(f.base)}-${pool}-${artifact!.id}`;
 const acquireSession=async(name:string)=>{if(name===lock)throw new Error('locks unavailable');return f.acquireSession(name);};
 t.mock.timers.enable({apis:['setTimeout']});
 const service=await createPrivateLightning({...f.options,acquireSession,onError:error=>errors.push(error)});
 try{
  await flushTasks();t.mock.timers.tick(20_000);await flushTasks();t.mock.timers.tick(20_000);await flushTasks();
  assert.deepEqual(errors.map(e=>e.message).filter(m=>m==='locks unavailable'),['locks unavailable']);assert.equal(f.funded.length,0);
 }finally{await service[Symbol.asyncDispose]();t.mock.timers.reset();}
});

test('a swap taken over on a tick that then fails to start is reported once and its session released',async t=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],options={wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:(error:Error)=>errors.push(error)};
 const first=await createPrivateLightning(options),q=await first.quote({to:'invoice'});f.failAccept();await assert.rejects(first.accept(q),/lost acceptance response/);await first[Symbol.asyncDispose]();
 const record=spend('lightning-fund-0',pool,'1','01'.repeat(32));record.amount='999';record.body.publics[4]='999';record.expiresAt=q.expiresAt;await journal.create(record);
 const [artifact]=await journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool),held=`shielded-lightning-${await lightningOwner(f.base)}-${pool}-${artifact!.id}`;f.live.add(held);
 t.mock.timers.enable({apis:['setTimeout']});
 const service=await createPrivateLightning(options);
 try{
  f.live.delete(held);t.mock.timers.tick(20_000);await flushTasks();t.mock.timers.tick(20_000);await flushTasks();
  assert.equal(errors.filter(e=>/does not match its accepted HTLC/.test(e.message)).length,1);
  assert.equal(f.live.has(held),false);assert.equal(f.funded.length,0);
 }finally{await service[Symbol.asyncDispose]();t.mock.timers.reset();}
});

test('a tab whose sibling holds legacy recovery still opens Lightning, and leaves legacy swaps to the sibling',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],address=await f.wallet.getAddress(),held=`shielded-lightning-legacy-${address}`;f.live.add(held);
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,onError:error=>errors.push(error)});
 try{assert.equal(f.repositories.has(`shielded-swaps-${address}`),false);assert.deepEqual(errors,[]);}
 finally{await service[Symbol.asyncDispose]();}
 assert.ok(f.live.has(held));
});

test('a legacy lock that fails for another reason is reported, and legacy recovery is skipped',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],address=await f.wallet.getAddress();
 const acquireSession=async(name:string)=>{if(name.startsWith('shielded-lightning-legacy-'))throw new Error('no browser locking');return f.acquireSession(name);};
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession,onError:error=>errors.push(error)});
 try{assert.equal(f.repositories.has(`shielded-swaps-${address}`),false);assert.deepEqual(errors.map(e=>e.message),['no browser locking']);}
 finally{await service[Symbol.asyncDispose]();}
});

test('a verdict the POST already gave is kept, even where a read may ask the pool to hold it',async()=>{
 const store=new InMemoryLightningRepository(),record=spend('held-stale'),waits:(number|undefined)[]=[];
 await store.create(record);
 const final=await submitLightningSpend(record,store,{identity:SingleKey.fromPrivateKey(new Uint8Array(32).fill(5)),poolScript:'',wait:true,api:(async(_path:string,body?:unknown,_before?:()=>void,waitSecs?:number)=>{
  if(body!==undefined)throw Object.assign(new Error('stale anchor'),{code:'stale-anchor'});
  waits.push(waitSecs);throw Object.assign(new Error('not found'),{status:404});
 }) as never});
 assert.deepEqual([final.status,final.reason,waits],['dropped','stale anchor',[undefined]]);
 assert.equal((await store.get(owner,pool,'held-stale'))!.state,'dropped');
});

test('a pending verdict is spent on the read that carries it past, so the next read reaches the pool',async t=>{
 const store=new InMemoryLightningRepository(),record=spend('held-pending'),delays:number[]=[];let reads=0;
 await store.create(record);
 t.mock.method(globalThis,'setTimeout',((run:()=>void,ms:number)=>{if(delays.push(ms)>8)throw new Error('The poll never ended.');run();}) as never);
 const final=await submitLightningSpend(record,store,{identity:SingleKey.fromPrivateKey(new Uint8Array(32).fill(5)),poolScript:'',wait:true,api:(async(_path:string,body?:unknown)=>{
  if(body!==undefined)throw Object.assign(new Error('Failed to fetch'),{lost:true});
  if(++reads===1)throw Object.assign(new Error('not found'),{status:404});
  return reads<=3?{status:'pending'}:{status:'included',txid:'cd'.repeat(32)};
 }) as never});
 assert.deepEqual([final.status,delays],['included',[1000]]);
});

test('expired recovery reconciles the saved spend without creating another funding POST',async t=>{
 const f=await interruptedFunding(),errors:Error[]=[];let gets=0,posts=0;
 t.mock.timers.enable({apis:['Date'],now:(f.record.expiresAt!+1)*1000});
 f.wallet.fundLightning=async(_id,_hash,_address,_amount,store,_signal,expiresAt)=>{
  assert.equal(expiresAt,f.record.expiresAt);
  const result=await submitLightningSpend(f.record,store,{identity:SingleKey.fromPrivateKey(new Uint8Array(32).fill(5)),poolScript:'',api:async(path,body)=>{
   if(body!==undefined){posts++;throw new Error('must not post expired funding');}gets++;throw Object.assign(new Error('not found'),{status:404});
  }});return result.txid!;
 };
 const service=await createPrivateLightning({...f.options,onError:error=>errors.push(error)});
 try{
  for(let i=0;i<20&&!errors.length;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(gets,2);assert.equal(posts,0);assert.match(errors[0]!.message,/deadline expired/);
  assert.equal((await f.journal.get(owner,pool,f.record.id))!.state,'prepared');
  assert.equal((await f.journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool))[0]!.state,'accepted');
 }finally{await service[Symbol.asyncDispose]();t.mock.timers.reset();}
});

test('transient funding recovery retries the same artifact on the next timer pass',async t=>{
 const f=await interruptedFunding();let attempts=0;
 t.mock.timers.enable({apis:['setTimeout']});
 f.wallet.fundLightning=async id=>{assert.equal(id,f.record.id);attempts++;if(attempts===1)throw new Error('temporary pool outage');return 'ab'.repeat(32);};
 const service=await createPrivateLightning(f.options);
 const flush=async()=>{for(let i=0;i<100;i++)await Promise.resolve();};
 try{
  await flush();assert.equal(attempts,1);t.mock.timers.tick(20_000);await flush();assert.equal(attempts,2);
  assert.equal((await f.journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool)).length,1);
  const records=await Promise.all([...f.repositories.values()].map(async repository=>(await repository.getSwapRecordsPage({limit:100})).items));
  assert.equal(records.flat().find(record=>record.id.startsWith('quote-'))!.fundingTxid,'ab'.repeat(32));
 }finally{await service[Symbol.asyncDispose]();t.mock.timers.reset();}
});

test('a failed SDK record cannot retire a prepared funding attempt and late inclusion restores chain monitoring',async()=>{
 const f=await interruptedFunding(),artifact=(await f.journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool))[0]!;
 let recordRepository:InMemoryAssetSwapRepository|undefined;
 for(const candidate of f.repositories.values())if(await candidate.getSwapRecord(artifact.quoteId!))recordRepository=candidate;
 const record=(await recordRepository!.getSwapRecord(artifact.quoteId!))!;
 await recordRepository!.saveSwapRecord({...record,...record.family==='rfq'?{state:'failed',failure:'deadline reached before funding'}:{}} as SwapRecord);
 let resume!:(txid:string)=>void;
 f.wallet.fundLightning=async()=>new Promise(resolve=>{resume=async txid=>{await f.journal.finish(owner,pool,f.record.id,{state:'included',txid});resolve(txid);};});
 const clientFactory=(config:SwapClientConfig)=>{
  const client=f.clientFactory(config),listeners=new Set<(u:SwapUpdate)=>void>();
  const ready=(async()=>{const rows=(await config.repository!.getSwapRecordsPage({limit:100})).items;for(const row of rows)if(row.family==='rfq'&&row.state==='failed')for(const listener of listeners)listener({swap:{...row,id:`rfq:${row.id}`},outcome:'failed',detail:{family:'rfq',state:'failed'}} as unknown as SwapUpdate);})();
  return {...client,ready,onUpdate:(listener:(u:SwapUpdate)=>void)=>{listeners.add(listener);const off=client.onUpdate(listener);return()=>{listeners.delete(listener);off();};}};
 };
 const service=await createPrivateLightning({...f.options,clientFactory});
 try{
  assert.equal((await f.journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool))[0]!.state,'accepted');
  assert.ok(resume);resume('ab'.repeat(32));
  for(let i=0;i<20;i++){const latest=await recordRepository!.getSwapRecord(artifact.quoteId!);if(latest?.fundingTxid)break;await new Promise(resolve=>setTimeout(resolve,5));}
  const latest=(await recordRepository!.getSwapRecord(artifact.quoteId!))!;
  assert.equal(latest.family==='rfq'&&latest.state,'pending');assert.equal(latest.fundingTxid,'ab'.repeat(32));
  assert.equal((await f.journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool))[0]!.state,'accepted');
 }finally{await service[Symbol.asyncDispose]();}
});

test('disposing recovery aborts its wait while the exact funding record remains reserved',async()=>{
 const f=await interruptedFunding();let waiting=false;
 f.wallet.fundLightning=async(_id,_hash,_address,_amount,_store,signal)=>new Promise((_resolve,reject)=>{waiting=true;signal!.addEventListener('abort',()=>reject(new Error('closed')),{once:true});});
 const service=await createPrivateLightning(f.options);
 for(let i=0;i<20&&!waiting;i++)await new Promise(resolve=>setTimeout(resolve,5));
 assert.ok(waiting);await service[Symbol.asyncDispose]();
 assert.equal(f.live.size,0);assert.equal((await f.journal.get(owner,pool,'lightning-fund-0'))!.state,'prepared');
});

test('a rich ordinary wallet cannot fund an impossible pool payment or bypass the exact HTLC send guard',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository();let quoted=0;
 f.wallet.canWithdraw=()=>false;
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:config=>{const c=f.clientFactory(config);const original=c.quote;c.quote=async input=>{quoted++;return original(input);};return c;},acquireSession:f.acquireSession,legacyRecovery:false});
 try{await assert.rejects(service.quote({to:'invoice'}),/No single unreserved pool note/);assert.equal(quoted,0);assert.equal(f.funded.length,0);}finally{await service[Symbol.asyncDispose]();}
});

test('an unchecked wallet\'s Lightning send quote refuses, released, before it allocates or watches anything, and a receive still quotes',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository();let quoted=0;
 Object.assign(f.wallet,{offline:true});
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:config=>{const c=f.clientFactory(config);const original=c.quote;c.quote=async input=>{quoted++;return original(input);};return c;},acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  const contracts=f.contracts.length;
  await assert.rejects(service.quote({to:'invoice'}),{message:UNCHECKED_NOTES,release:true});
  assert.deepEqual([quoted,await journal.artifacts(await lightningOwner(f.base),pool),f.contracts.length],[0,[],contracts]);
  assert.ok(await service.receive({via:'lightning',amount:1000n}));
 }finally{await service[Symbol.asyncDispose]();}
});

test('a Lightning send offers the biggest spendable unreserved note, never one awaiting recovery, and nothing before the wallet can anchor',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository();let anchored=true;
 (f.wallet.inFlight as Set<bigint>).add(3n);
 Object.assign(f.wallet,{shieldedNotes:()=>[{amount:9000n,nullifier:1n},{amount:700n,nullifier:2n},{amount:800n,nullifier:3n}],
  account:{spendableNotes:(_asset:bigint,inFlight:ReadonlySet<bigint>)=>{if(!anchored)throw new Error('cannot anchor yet');return [{amount:700n,nullifier:2n},{amount:800n,nullifier:3n}].filter(n=>!inFlight.has(n.nullifier));}}});
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  await service.quote({to:'invoice'});
  const view=f.configs.find(c=>c.policy?.drive==='manual')!.wallet;
  assert.equal((await view.getBalance()).available,700,'the 9000-sat note awaits recovery and the 800-sat one is reserved');
  anchored=false;assert.equal((await view.getBalance()).available,0);
 }finally{await service[Symbol.asyncDispose]();}
});

test('an individual Lightning receive below the pool minimum refuses locally and exact minimum remains receivable',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository();let quotes=0,accepts=0;
 const clientFactory=(config:SwapClientConfig)=>{const client=f.clientFactory(config),quote=client.quote,accept=client.accept;return {...client,
  quote:async(input:Parameters<SwapClient['quote']>[0])=>{quotes++;const quoted=await quote(input);return {...quoted,take:{...quoted.take,amount:330n}};},
  accept:async(quoted:Quote)=>{accepts++;return accept(quoted);}};};
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  await assert.rejects(service.receive({via:'lightning',amount:329n}),/individual Lightning payout needs at least 330 sats/);
  assert.equal(quotes,0);assert.equal(accepts,0);assert.equal(f.funded.length,0);assert.equal((await journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool)).length,0);
  const received=await service.receive({via:'lightning',amount:330n});assert.equal(received.take.amount,330n);assert.equal(quotes,1);assert.equal(accepts,1);
 }finally{await service[Symbol.asyncDispose]();}
});

test('a receive quote whose net payout falls below the pool minimum is never accepted',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository();let accepts=0;
 const clientFactory=(config:SwapClientConfig)=>{const client=f.clientFactory(config),quote=client.quote;return {...client,
  quote:async(input:Parameters<SwapClient['quote']>[0])=>{const quoted=await quote(input);return {...quoted,take:{...quoted.take,amount:329n}};},
  accept:async()=>{accepts++;throw new Error('must not accept');}};};
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{await assert.rejects(service.receive({via:'lightning',amount:330n}),/quoted individual Lightning payout is below.*330 sats/);assert.equal(accepts,0);assert.equal(f.funded.length,0);}finally{await service[Symbol.asyncDispose]();}
});

test('a receive the deposit fee would leave under the pool minimum is refused before its invoice, and such a payout shows below the minimum',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository();let quotes=0,take:bigint|undefined;
 Object.assign(f.wallet,{depositFee:{fixedSats:100,bps:0,address:rollupAddressOf({owner:1n,viewPublic:new Uint8Array(32).fill(7)})},isPoolPayout:(c:{txid:string})=>c.txid==='cd'.repeat(32)});
 const clientFactory=(config:SwapClientConfig)=>{const client=f.clientFactory(config),quote=client.quote;return {...client,
  quote:async(input:Parameters<SwapClient['quote']>[0])=>{quotes++;const quoted=await quote(input);return take===undefined?quoted:{...quoted,take:{...quoted.take,amount:take}};}};};
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  await assert.rejects(service.receive({via:'lightning',amount:429n}),/needs at least 330 sats to enter the shielded pool, plus the pool's 100-sat deposit fee/);assert.equal(quotes,0);
  take=429n;await assert.rejects(service.receive({via:'lightning',amount:1000n}),/quoted individual Lightning payout is below the shielded pool minimum of 330 sats after the pool's 100-sat deposit fee/);
  take=430n;assert.equal((await service.receive({via:'lightning',amount:430n})).take.amount,430n,'430 sats net exactly the minimum');
  const contract=f.contracts.at(-1)!,[ab,cd]=['ab'.repeat(32),'cd'.repeat(32)];
  contract.vtxos=([[ab,0,429],[ab,1,430],[cd,0,400]] as const).map(([txid,vout,value])=>({txid,vout,value,script:contract.script,createdAt:new Date(1000+vout),isPreconfirmed:false}));
  const outcomes=Object.fromEntries((await service.getActivityHistory()).map(row=>[(row.intent?.metadata as {outpoint:string}).outpoint,row.intent?.outcome]));
  assert.deepEqual(outcomes,{[`${ab}:0`]:'below-minimum',[`${ab}:1`]:'received',[`${cd}:0`]:'received'},'an exit\'s payout the pool paid out owes no fee');
 }finally{await service[Symbol.asyncDispose]();}
});

function routedClients(f:ReturnType<typeof serviceFixture>,stale?:Record<string,string>){
 const info={name:'Bitcoin',ticker:'BTC',decimals:8},card={solver:'ln-solver-mutinynet',discovery_pubkey:'ab'.repeat(32),transports:{nostr:{relays:['wss://relay.test']}},base_asset:{id:btcOn('arkade','mutinynet'),...info},quote_asset:{id:btcOn('bolt11','mutinynet'),...info},fee_bps:500,min_base_amount:'1000',max_base_amount:'50000',min_quote_amount:'1000',max_quote_amount:'25000',source:'https://arkade-os.github.io/solver-registry/mutinynet.json',sourceType:'registry' as const};
 const corridors={claim:()=>({corridor:'lightning',instrument:{kind:'invoice'}})} as never;let readonly=0;
 return (config:SwapClientConfig)=>{const client=f.clientFactory(config);if(config.policy?.drive!=='readonly')return client;
  const snapshot={markets:[readonly++===0&&stale?{...card,...stale}:card],ref:{fetchedAt:1,live:true,source:'injected' as const}},discovery={peek:async()=>snapshot,load:async()=>snapshot};let loaded=false;
  return {...client,markets:async()=>{loaded=true;return client.markets();},resolve:async(input:any)=>{if(!loaded)throw new Error('resolve before markets reads the held snapshot');return (await resolveRoute(input,{corridors,network:'mutinynet',discovery,mode:'resolve'})).resolution;}} as SwapClient;};
}
const noMarket=(give:string,take:string)=>(error:unknown)=>error instanceof UnsupportedRoute&&error.message===`unsupported route: no market serves ${give}:btc -> ${take}:btc on the active discovery snapshot`&&error.give===give&&error.take===take&&noSwapErrorText(error)===NO_SWAP_LINE;
for(const [kind,give,take,unserved] of [['receive','lightning','arkade',[999n,50001n]],['send','arkade','lightning',[999n,25001n]]] as const)test(`a ${kind} no market serves is refused as swap's UnsupportedRoute before an artifact is allocated, watched or opened`,async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey());f.wallet.canWithdraw=()=>true;
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:routedClients(f),acquireSession:f.acquireSession,legacyRecovery:false});
 const ask=(amount:bigint)=>kind==='send'?service.quote({to:'invoice',amount,amountOn:'take'}):service.receive({via:'lightning',amount});
 try{
  for(const amount of unserved)await assert.rejects(ask(amount),noMarket(give,take),`${amount} sats`);
  assert.deepEqual(await journal.artifacts(ownerKey,pool),[]);assert.deepEqual(await journal.payouts(ownerKey,pool),[]);
  assert.deepEqual(f.configs.map(c=>c.policy?.drive),Array(1+unserved.length).fill('readonly'),'each refusal is confirmed on a fresh discovery client, and no session opens');
  assert.equal(f.closed.length,unserved.length);assert.equal(f.contracts.length,0);assert.equal(f.live.size,0);
  await ask(1000n);assert.deepEqual((await journal.artifacts(ownerKey,pool)).map(a=>[a.index,a.kind]),[[0,kind]],'in range it allocates as before, and the refusals burned no HD index');
 }finally{await service[Symbol.asyncDispose]();}
});

for(const [kind,stale] of [['receive',{max_base_amount:'1000'}],['send',{max_quote_amount:'1000'}]] as const)test(`a ${kind} missing only from the held discovery snapshot is quoted once a fresh snapshot serves it`,async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey());f.wallet.canWithdraw=()=>true;
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:routedClients(f,stale),acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  await (kind==='send'?service.quote({to:'invoice',amount:2000n,amountOn:'take'}):service.receive({via:'lightning',amount:2000n}));
  assert.deepEqual((await journal.artifacts(ownerKey,pool)).map(a=>[a.index,a.kind]),[[0,kind]]);assert.deepEqual(f.closed,['client-1']);
 }finally{await service[Symbol.asyncDispose]();}
});

test('the Lightning scan resends saved shields, but leaves a new payout waiting while paused, and outside when the fee would eat it',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],fee={fixedSats:100,bps:0,address:rollupAddressOf({owner:1n,viewPublic:new Uint8Array(32).fill(7)})};
 Object.assign(f.wallet,{depositFee:fee,depositFeePaused:fee,isPoolPayout:()=>false});
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await service.receive({via:'lightning',amount:1000n});
  const contract=f.contracts[0]!,coins=([[0,1000],[1,400],[2,400]] as const).map(([vout,value])=>({txid:'ab'.repeat(32),vout,value,script:contract.script,createdAt:new Date(1000+vout)}));
  await journal.create(shieldingRecord('saved',coins[2]));
  f.base.getVtxos=async()=>coins as never;
  for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:contract.script,vtxos:coins});
  await flushTasks();
  assert.deepEqual([...new Set(f.shielded.map(args=>(args[3] as {id:string}).id))],['saved'],'only the saved attempt is sent, though paused and under the floor');
  assert.deepEqual(errors.map(error=>error.message),['This individual Lightning payout is below the pool minimum of 330 sats after its 100-sat deposit fee and cannot be shielded alone.'],'no pause message, only the payout the fee would eat');
 }finally{await service[Symbol.asyncDispose]();}
});

test('an exit payout refused for its fee is judged with that fee, so one the fee would eat stays outside and is not retried',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],exit='cd'.repeat(32),fee={fixedSats:100,bps:0,address:rollupAddressOf({owner:1n,viewPublic:new Uint8Array(32).fill(7)})};
 Object.assign(f.wallet,{depositFee:fee,isPoolPayout:(c:{txid:string})=>c.txid===exit});
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await service.receive({via:'lightning',amount:1000n});
  const contract=f.contracts[0]!,coins=[0,1].map(vout=>({txid:exit,vout,value:400,script:contract.script,createdAt:new Date(1000+vout),isPreconfirmed:false}));
  for(const [vout,code] of [[0,'fee-missing'],[1,'window-tag']] as const){const record=shieldingRecord(`dropped-${vout}`,coins[vout]!);await journal.create(record);await journal.finish(owner,pool,record.id,{state:'dropped',reason:'refused',code});}
  contract.vtxos=coins;f.base.getVtxos=async()=>coins as never;
  for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:contract.script,vtxos:coins});
  await flushTasks();
  assert.deepEqual(f.shielded.map(args=>(args[3] as {reference:string}).reference),[`${exit}:1`],'only the payout a window-tag drop left exempt is tried again');
  assert.deepEqual(errors.map(error=>error.message),['This individual Lightning payout is below the pool minimum of 330 sats after its 100-sat deposit fee and cannot be shielded alone.']);
  const outcomes=Object.fromEntries((await service.getActivityHistory()).map(row=>[(row.intent?.metadata as {outpoint:string}).outpoint,row.intent?.outcome]));
  assert.deepEqual(outcomes,{[`${exit}:0`]:'below-minimum',[`${exit}:1`]:'retrying'});
 }finally{await service[Symbol.asyncDispose]();}
});

test('stored HTLC funding rejects altered amount, assets, extra selection and wrong destination',async()=>{
 for(const override of [{amount:1002},{assets:[]},{selectedVtxos:[]},{address:new ArkAddress(server,new Uint8Array(32).fill(9),'tark').encode()}]){
  const f=serviceFixture(),journal=new InMemoryLightningRepository();f.overrideSend(override);
  const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
  try{const q=await service.quote({to:'invoice'});await assert.rejects(service.accept(q),/verified HTLC|stored HTLC/);assert.equal(f.funded.length,0);}finally{await service[Symbol.asyncDispose]();}
 }
});

test('terminal updates during acceptance dispose once after the payment returns and keep recovery records',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository();f.terminalOnAccept();
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  const result=await service.accept(await service.quote({to:'invoice'}));assert.equal(result.outcome,'paid');
  assert.equal(f.funded.length,1);assert.equal(f.live.size,0);assert.equal(f.closed.length,1);
  assert.deepEqual((await journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool)).map(a=>[a.state,a.unaccepted]),[['ended',undefined]],'an accepted swap that ends keeps its receipt repair');
  assert.equal(f.contracts.length,1);
 }finally{await service[Symbol.asyncDispose]();}
});

test('a Lightning invoice under 330 sats is refused as below the pool floor, before anything is allocated',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository();f.wallet.canWithdraw=(n:bigint)=>n>=330n&&n<=5000n;
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  await assert.rejects(service.quote({to:'lntbs-invoice',amount:100n}),{message:'Lightning payments from the pool start at 330 sats.'});
  assert.deepEqual(await journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool),[]);
 }finally{await service[Symbol.asyncDispose]();}
});

test('a Lightning quote that fails after its artifact is allocated ends that artifact',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository();let checks=0;f.wallet.canWithdraw=()=>++checks===1;
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  await assert.rejects(service.quote({to:'invoice'}),(error:unknown)=>error instanceof NoteShortfall&&error.total===1003);
  assert.deepEqual((await journal.artifacts(hex.encode(await root.xOnlyPublicKey()),pool)).map(a=>[a.state,a.unaccepted]),[['ended',true]]);
 }finally{await service[Symbol.asyncDispose]();}
});

test('a shown Lightning quote nobody accepts is ended once it expires',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey());
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  await service.quote({to:'invoice'});
  const pass=async()=>{t.mock.timers.tick(20_000);for(let i=0;i<20;i++)await new Promise(resolve=>setImmediate(resolve));};
  await pass();assert.deepEqual((await journal.artifacts(ownerKey,pool)).map(a=>a.state),['quoted']);
  t.mock.timers.tick(600_000);await pass();
  assert.deepEqual([(await journal.artifacts(ownerKey,pool)).map(a=>[a.state,a.unaccepted]),f.live.size],[[['ended',true]],0]);
 }finally{await service[Symbol.asyncDispose]();}
});

test('a send quote that expired unpaid is not reopened for receipt repair at the next start',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey());
 const artifact=await materializeLightningArtifact(f.base,await journal.allocateArtifact(ownerKey,pool,'send')),name=`shielded-lightning-${ownerKey}-${pool}-${artifact.id}`;
 await journal.updateArtifact(ownerKey,pool,{...artifact,state:'quoted',quoteId:'q',expiresAt:Math.floor(Date.now()/1000)-1});
 const acquired:string[]=[],opened:string[]=[];
 const open=()=>createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:db=>{opened.push(db);return f.repositoryFor(db);},clientFactory:f.clientFactory,acquireSession:lock=>{acquired.push(lock);return f.acquireSession(lock);},legacyRecovery:false});
 await (await open())[Symbol.asyncDispose]();
 assert.deepEqual([acquired.filter(n=>n===name).length,opened.filter(n=>n===name)],[1,[]],'ending it takes its lock once, and the same start does not repair it');
 acquired.length=0;await (await open())[Symbol.asyncDispose]();
 assert.deepEqual([acquired.filter(n=>n===name),opened.filter(n=>n===name)],[[],[]]);
});

test('a journal write that fails while ending an expired quote still closes its session and finishes the pass',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey()),update=journal.updateArtifact.bind(journal),errors:Error[]=[];
 let failNext=false,scans=0;journal.updateArtifact=async(...args)=>{if(failNext){failNext=false;throw new Error('disk full');}return update(...args);};
 f.base.getVtxos=async()=>{scans++;return [];};
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await service.quote({to:'invoice'});const before=scans;failNext=true;
  t.mock.timers.tick(620_000);await flushTasks();
  assert.deepEqual([f.live.size,scans>before,errors.map(e=>e.message)],[0,true,['disk full']]);
  t.mock.timers.tick(20_000);await flushTasks();
  assert.deepEqual((await journal.artifacts(ownerKey,pool)).map(a=>a.state),['ended'],'the next pass ends it from the journal');
 }finally{await service[Symbol.asyncDispose]();}
});

test('a journal write that fails while ending a stale quote at startup is reported, and startup goes on',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey()),update=journal.updateArtifact.bind(journal),errors:Error[]=[];
 const artifact=await materializeLightningArtifact(f.base,await journal.allocateArtifact(ownerKey,pool,'send'));
 await journal.updateArtifact(ownerKey,pool,{...artifact,state:'quoted',quoteId:'q',expiresAt:Math.floor(Date.now()/1000)-1});
 let failNext=true;journal.updateArtifact=async(...args)=>{if(failNext){failNext=false;throw new Error('disk full');}return update(...args);};
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{assert.deepEqual([errors.map(e=>e.message).includes('disk full'),f.live.size],[true,0]);}
 finally{await service[Symbol.asyncDispose]();}
});

for(const disposeDuringRepair of [false,true])test(`live terminal receipt repair uses atomic IndexedDB persistence ${disposeDuringRepair?'while disposal waits':'and enriches payer history'}`,async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),poolName=`live-receipt-${crypto.randomUUID()}`,errors:Error[]=[];
 Object.assign(f.wallet.pool.status.pool!,{token:poolName});
 const preimage=new Uint8Array(32).fill(8),paymentHash=hex.encode(sha256(preimage)),funding='ab'.repeat(32),tx=new Transaction({allowUnknownInputs:true,allowUnknownOutputs:true});
 tx.addInput({txid:funding,index:1});tx.addOutput({script:script.pkScript,amount:1003n});setArkPsbtField(tx,0,ConditionWitness,[preimage]);
 let release!:()=>void,emit!:(update:SwapUpdate)=>void,repository!:LightningSwapRepository,name='',casEntered=false,committed=false,disposed=false,reads=0;
 const gate=new Promise<void>(resolve=>{release=resolve;});
 const repositoryFor=(db:string)=>{
  const store=new LightningSwapRepository(db);if(db.endsWith('-markets'))return store;
  repository=store;name=db;const save=store.saveSwapRecordIfUnchanged.bind(store),close=store[Symbol.asyncDispose].bind(store);
  store.saveSwapRecordIfUnchanged=async(expected,next)=>{casEntered=true;await gate;assert.equal(disposed,false);assert.ok(f.live.has(name));committed=await save(expected,next);return committed;};
  store[Symbol.asyncDispose]=async()=>{assert.equal(committed,true);disposed=true;await close();};return store;
 };
 const clientFactory=(config:SwapClientConfig)=>{
  const client=f.clientFactory(config);if(config.policy?.drive==='readonly')return client;
  return {...client,quote:async(input:Parameters<SwapClient['quote']>[0])=>({...await client.quote(input),lock:{hash:paymentHash}}),
   onUpdate:(listener:(update:SwapUpdate)=>void)=>{emit=listener;return client.onUpdate(listener);}} as SwapClient;
 };
 Object.assign(f.base,{indexerProvider:{getVtxos:async()=>{assert.ok(f.live.has(name));reads++;return {vtxos:[{txid:funding,vout:1,spentBy:tx.id,arkTxId:'bb'.repeat(32)}]};},getVirtualTxs:async()=>({txs:[base64.encode(tx.toPSBT())]})}});
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor,clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 let closing:Promise<void>|undefined;
 try{
  const quote=await service.quote({to:'invoice'});
  await service.recordLightning('another-quote','bob@pay.example');await service.recordLightning(quote.id,'alice@pay.example');
  const accepted=await service.accept(quote);
  assert.equal(accepted.outcome,'open');assert.equal(f.starts.length,1);assert.equal(f.funded.length,1);assert.equal(reads,0);assert.equal(casEntered,false);
  const stored=await repository.getSwapRecord(quote.id);assert.ok(stored?.family==='rfq');assert.equal(stored.state,'created');
  const refunded={...stored,state:'refunded' as const,fundingTxid:funding,profile:{...stored.profile,custom:'preserve-live-metadata'}};
  await repository.saveSwapRecord(refunded);
  emit({swap:{...accepted,outcome:'refunded'},outcome:'refunded',detail:{family:'rfq',state:'refunded'}} as unknown as SwapUpdate);
  await flushTasks();assert.equal(casEntered,true);assert.equal(reads,1);const pending=await repository.getSwapRecord(quote.id);assert.ok(pending?.family==='rfq');assert.equal(pending.state,'refunded');
  if(disposeDuringRepair){closing=service[Symbol.asyncDispose]();await flushTasks();}
  assert.equal(disposed,false);assert.equal(committed,false);assert.ok(f.live.has(name));assert.equal(f.closed.length,0);
  release();if(closing)await closing;else await flushTasks();
  assert.equal(committed,true);assert.equal(disposed,true);assert.equal(f.live.size,0);assert.equal(f.funded.length,1);assert.deepEqual(errors,[]);
  const reopened=new LightningSwapRepository(name);
  try{
   const corrected=await reopened.getSwapRecord(quote.id);assert.ok(corrected?.family==='rfq');assert.equal(corrected.state,'settled');
   assert.equal(corrected.settlementPreimageHex,hex.encode(preimage));assert.equal(hex.encode(sha256(hex.decode(corrected.settlementPreimageHex!))),paymentHash);
   assert.deepEqual(corrected.profile,refunded.profile);assert.equal(corrected.fundingTxid,funding);assert.equal(corrected.refundTxid,undefined);
  }finally{await reopened[Symbol.asyncDispose]();}
  const [ended]=await journal.artifacts(hex.encode(await root.xOnlyPublicKey()),poolName);assert.deepEqual([ended!.state,ended!.lightning],['ended','alice@pay.example']);
  if(!disposeDuringRepair){
   const history=await service.getActivityHistory();assert.equal(history.length,1);assert.equal(history[0]!.amount,-1003);assert.equal(history[0]!.intent?.outcome,'paid');assert.equal(history[0]!.intent?.metadata?.fundingTxid,funding);
   const withdrawal={...history[0]!,id:'pool-withdrawal',intent:{kind:'unshield' as const,label:'Withdrawn from the pool',metadata:{batch:146}}};
   const merged=pageActivityHistory([withdrawal],history);assert.equal(merged.length,1);assert.equal(merged[0]!.id,withdrawal.id);
   assert.equal(merged[0]!.amount,withdrawal.amount);assert.deepEqual(merged[0]!.txs,withdrawal.txs);
   assert.deepEqual(merged[0]!.intent,{kind:'lightning-send',label:'Sent over Lightning',outcome:'paid',metadata:{batch:146,fundingTxid:funding,delivered:1000,to:'alice@pay.example'}});
  }
 }finally{release();await closing;await service[Symbol.asyncDispose]();}
});

test('legacy recovery opens the exact previous store and disables every new funding send',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository();
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession});
 try{
  const name=`shielded-swaps-${await f.wallet.getAddress()}`;
  assert.ok(f.repositories.has(name));assert.equal(f.starts.length,1);
  const legacy=f.configs.find(c=>c.repository===f.repositories.get(name))!;
  assert.equal(await legacy.wallet.getAddress(),await f.wallet.getAddress());
  await assert.rejects(legacy.wallet.send({address:await f.wallet.getAddress(),amount:1000}),/Legacy Lightning funding is disabled/);
  assert.equal(f.funded.length,0);
 }finally{await service[Symbol.asyncDispose]();}
 assert.equal(f.live.size,0);
});

test('a private payout shields only its exact coin under its child signer while ordinary coins are ignored',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
 try{
  await service.receive({via:'lightning',amount:1000n});const contract=f.contracts[0]!,record=(await journal.payouts(hex.encode(await root.xOnlyPublicKey()),pool))[0]!;
  const own={txid:'ab'.repeat(32),vout:0,value:1000,script:record.script},ordinary={txid:'cd'.repeat(32),vout:1,value:9000,script:hex.encode(script.pkScript)};
  f.base.getVtxos=async()=>[own,ordinary] as never;
  await service.registerPayouts([record]);
  for(let i=0;i<20&&!f.shielded.length;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(f.shielded.length,1);assert.equal(f.shielded[0]![0],own);
  assert.equal(hex.encode(await f.shielded[0]![1].xOnlyPublicKey()),contract.params.pubKey);
 }finally{await service[Symbol.asyncDispose]();}
});

test('a received subdust payout reports its individual minimum and never combines it with ordinary coins',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await service.receive({via:'lightning',amount:1000n});const payout=(await journal.payouts(hex.encode(await root.xOnlyPublicKey()),pool))[0]!;
  f.base.getVtxos=async()=>[{txid:'ab'.repeat(32),vout:0,value:329,script:payout.script},{txid:'cd'.repeat(32),vout:1,value:9000,script:hex.encode(script.pkScript)}] as never;
  await service.registerPayouts([payout]);
  assert.match(errors[0]!.message,/individual Lightning payout is below.*330 sats.*cannot be shielded alone/);
  assert.equal(f.shielded.length,0);assert.equal(f.funded.length,0);
 }finally{await service[Symbol.asyncDispose]();}
});

test('payout polling reports failures and keeps retrying after a failed read',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await service.quote({to:'invoice'});let reads=0;
  f.base.getVtxos=async()=>{reads++;if(reads===1)throw new Error('temporary indexer outage');return [];};
  const flush=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
  t.mock.timers.tick(20_000);await flush();assert.equal(errors[0]?.message,'temporary indexer outage');
  t.mock.timers.tick(20_000);await flush();assert.equal(reads,2);
 }finally{await service[Symbol.asyncDispose]();t.mock.timers.reset();}
});

test('an artifact wallet\'s balance is its payout: available and total agree, and every held bucket reads 0',async()=>{
 const base=companion(),record=await materializeLightningArtifact(base,await new InMemoryLightningRepository().allocateArtifact(owner,pool,'receive'));
 const balance=await (await artifactWallet(base,record,async()=>{throw new Error('not funded');},()=>1234)).getBalance();
 assert.equal(balance.available,1234);assert.equal(balance.total,1234);
 for(const held of ['settled','preconfirmed','contractLocked','deprecatedSignerLocked','pendingSettlement','gated','intentLocked','pendingRecovery','reserved','recoverable','unrolled'] as const)assert.equal(balance[held],0,held);
});

test('real SDK refund and claim provisioning use fresh recoverable child keys and destinations for unpaid artifacts',async()=>{
 const journal=new InMemoryLightningRepository(),base=companion();
 const allocations=await Promise.all([journal.allocateArtifact(owner,pool,'send'),journal.allocateArtifact(owner,pool,'receive')]);
 const records=await Promise.all(allocations.map(a=>materializeLightningArtifact(base,a)));
 const views=await Promise.all(records.map(record=>artifactWallet(base,record,async()=>{throw new Error('not funded');},()=>1000)));
 const [refund,claim]=await Promise.all([provisionRefundKey(views[0]!),provisionClaimSecret(views[1]!)]);
 assert.notEqual(hex.encode(refund.pubkey),hex.encode(claim.pubkey));assert.notEqual(refund.address,await views[1]!.getAddress());
 assert.notEqual(refund.address,script.address('tark',server).encode());
 const recovered=await artifactWallet(companion(),records[1]!,async()=>{throw new Error('not funded');},()=>1000);
 assert.deepEqual(await preimageForSwapRecord(recovered,{signingDescriptor:claim.descriptor,preimageSaltHex:hex.encode(claim.preimageSalt!),paymentHash:hex.encode(claim.paymentHash)}),claim.preimage);
 const message=new Uint8Array(32).fill(4),sig=await recovered.identity.signMessage(message,'schnorr');
 assert.ok(schnorr.verify(sig,message,claim.pubkey));
 const received=new DefaultVtxo.Script({pubKey:claim.pubkey,serverPubKey:server,csvTimelock:sequenceToTimelock(Number(records[1]!.csvTimelock))});
 const tx=new Transaction({allowUnknownOutputs:true});tx.addInput({txid:'11'.repeat(32),index:0,witnessUtxo:{script:received.pkScript,amount:1000n},tapLeafScript:[received.forfeit()]});tx.addOutput({script:received.pkScript,amount:900n});
 const signed=await recovered.identity.sign(tx,[0]);assert.equal(signed.getInput(0).tapScriptSig!.length,1);assert.deepEqual(signed.getInput(0).tapScriptSig![0]![0].pubKey,claim.pubkey);
 await assert.rejects(recovered.signerForDescriptor('tr('+'33'.repeat(32)+')'),/artifact/);
 assert.equal(timelockToSequence(script.options.csvTimelock),4194306);
});

const claimPath=(artifact:{descriptor?:string})=>artifact.descriptor!.replace('/2/8/','/2/10/');
test('each swap draws its own random salt',async()=>{
 const base=companion();
 for(const kind of ['send','receive'] as const){
  const seen:string[]=[];
  for(let attempt=0;attempt<2;attempt++){
   const record=await materializeLightningArtifact(base,await new InMemoryLightningRepository().allocateArtifact(owner,pool,kind));
   assert.equal(record.index,0);
   const secret=await provisionClaimSecret(await artifactWallet(base,record,async()=>{throw new Error('not funded');},()=>1000));
   assert.equal(secret.mustPersistPreimage,false);assert.equal(secret.preimageSalt?.length,32,kind);
   seen.push(hex.encode(secret.paymentHash));
  }
  assert.notEqual(seen[0],seen[1],kind);
 }
});

/** A record whose claim key is named without its path and whose salt never reached the store: the preimage cannot be found again from it. */
const loseClaimSecret=(record:any)=>record&&{...record,profile:{...record.profile,signer:{...record.profile?.signer,signingDescriptor:`tr(02${'ab'.repeat(32)})`},hashlock:{}}};
const losesTheSalt=(repositoryFor:(namespace:string)=>any)=>(namespace:string)=>{
 const repository=repositoryFor(namespace),read=repository.getSwapRecord.bind(repository);
 repository.getSwapRecord=async(id:string)=>loseClaimSecret(await read(id));
 return repository;
};

test('a Bitcoin payment whose record kept no claim secret is never funded',async()=>{
 const f=await bitcoinSendFixture();
 try{
  const q=await f.service.quote({to:bitcoinAddress,amount:50_000n,amountOn:'take'});
  const repository=f.repo(),read=repository.getSwapRecord.bind(repository);
  repository.getSwapRecord=async(id:string)=>loseClaimSecret(await read(id));
  await assert.rejects(f.service.accept(q),/did not save the secret that claims it/);
  assert.equal(f.funded.length,0,'no note pays into an HTLC this wallet could not claim');
 }finally{await f.service[Symbol.asyncDispose]();}
});

test('an invoice whose record kept no claim secret is never shown',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:losesTheSalt(f.repositoryFor),clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error)});
 try{
  await assert.rejects(service.receive({via:'lightning',amount:2000n}),/did not save the secret that claims it/);
 }finally{await service[Symbol.asyncDispose]();}
});

test('a swap claims after a restart, from the salt its record keeps',async()=>{
 const base=companion(),journal=new InMemoryLightningRepository();
 for(const kind of ['send','receive'] as const){
  const record=await materializeLightningArtifact(base,await journal.allocateArtifact(owner,pool,kind));
  const secret=await provisionClaimSecret(await artifactWallet(base,record,async()=>{throw new Error('not funded');},()=>1000));
  const resumed=await artifactWallet(companion(),record,async()=>{throw new Error('not funded');},()=>1000);
  const projection={signingDescriptor:secret.descriptor,preimageSaltHex:hex.encode(secret.preimageSalt!),paymentHash:hex.encode(secret.paymentHash)};
  assert.deepEqual(await preimageForSwapRecord(resumed,projection),secret.preimage,kind);
 }
});

test('a swap saved with the old key name still claims with the secret it was given',async()=>{
 const base=companion(),journal=new InMemoryLightningRepository();
 const record=await materializeLightningArtifact(base,await journal.allocateArtifact(owner,pool,'send'));
 const view=await artifactWallet(base,record,async()=>{throw new Error('not funded');},()=>1000),old=claimPath(record);
 const preimage=await contractPreimage(view,old);
 assert.deepEqual(await preimageForSwapRecord(view,{signingDescriptor:old,paymentHash:hex.encode(sha256(preimage))}),preimage);
 assert.deepEqual(await (await view.signerForDescriptor(old)).xOnlyPublicKey(),deriveDescriptorLeafPubKey(old));
 await assert.rejects(view.signerForDescriptor(claimPath({descriptor:record.descriptor!.replace('/0)','/1)')})),/another Lightning artifact/);
});

const BTC='tb1qmt3ue2senlg6ddgmr76hwsk0rdvdk4rgeaen7l';
const YOUNG_FEE={intentFee:{offchainInput:"inputType == 'vtxo' && now() - birth < 86400.0 ? amount * 0.002 : 0.0"},txFeeRate:'0'};
const payoutCoin=(script:string,value=20_041)=>({txid:'ab'.repeat(32),vout:0,value,script,createdAt:new Date(),status:{isLeaf:false},isSpent:false,isSwept:false,isUnrolled:false,isPreconfirmed:false,commitmentTxIds:['cd'.repeat(32)]});
const exitService=(f:ReturnType<typeof serviceFixture>,journal:LightningRepository,onError?:(error:Error)=>void)=>
 createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,...(onError?{onError}:{})});

async function bitcoinFixture(){
 const f=serviceFixture(),network=getNetwork('mutinynet'),operatorPubkey='02'+hex.encode(server),batchCosignerPubkey=hex.encode(await SingleKey.fromPrivateKey(new Uint8Array(32).fill(4)).compressedPublicKey());
 const manager=await f.base.getContractManager();
 Object.assign(manager,{updateContract:async(script:string,changes:unknown)=>Object.assign(f.contracts.find(c=>c.script===script),changes)});
 const explorer={coins:[] as {txid:string;vout:number;value:number;status:{confirmed:boolean}}[],asked:[] as string[]};
 Object.assign(f.base,{network,getAddress:()=>f.wallet.getAddress(),getOperatorInfo:async()=>({network:'mutinynet',signerPubkey:operatorPubkey,boardingExitDelay:144n,unilateralExitDelay:144n,vtxoTreeExpiry:604800n}),
  onchainProvider:{getCoins:async(address:string)=>{explorer.asked.push(address);return explorer.coins;},watchAddresses:async()=>()=>{},getChainTip:async()=>({height:1,time:1})}});
 Object.assign(manager,{setContractState:async()=>{},syncOnchain:async()=>{}});
 const requests:string[]=[],posts:string[]=[],state={badAddress:false,expired:false,refuseRenewal:false,expiresAt:0,network:'mutinynet'};
 const fetch:typeof globalThis.fetch=async(url,init)=>{
  requests.push(String(url));
  if(String(url)==='https://executor.mutinynet.arkade.sh/v1/info')return Response.json({network:state.network,operatorPubkey,batchCosignerPubkey,version:'test'});
  assert.equal(String(url),'https://executor.mutinynet.arkade.sh/v1/delegation');assert.equal(init?.method,'POST');
  const {templateId,variables}=JSON.parse(String(init?.body)),num=(key:string)=>Number(ScriptNum().decode(hex.decode(variables[key])));
  const template=variables.boarding_exit_delay?'boarding':'renewal' as const;posts.push(template);
  assert.deepEqual(Object.keys(variables).sort(),template==='boarding'?['boarding_exit_delay','exit_delay','max_fee','owner','renewal_window']:['exit_delay','max_fee','owner','renewal_window']);
  if(state.refuseRenewal&&template==='renewal')return Response.json({error:'renewal refused'},{status:500});
  const watched=ExecutorContractHandler.createScript(ExecutorContractHandler.serializeParams({template,owner:hex.decode(variables.owner),
   exitDelay:num('exit_delay'),...(template==='boarding'?{boardingExitDelay:num('boarding_exit_delay')}:{}),renewalWindow:num('renewal_window'),maxFee:num('max_fee'),operatorPubKey:hex.decode(operatorPubkey),batchCosignerPubKey:hex.decode(batchCosignerPubkey)}));
  const address=state.badAddress&&template==='boarding'?BTC:template==='boarding'?watched.onchainAddress(network):watched.address(network.hrp,server).encode();
  return Response.json({delegation:{id:1,status:'active',templateId,variables,expiresAt:state.expired?1:state.expiresAt,inputs:[{name:template,address,onchain:template==='boarding',script:hex.encode(watched.pkScript)}]}});
 };
 return {f,requests,posts,state,explorer,fetch};
}

test('Bitcoin receive registers one fresh child per request, survives restart and forwards only the boarded coin into shielding',async t=>{
 const {f,requests,posts,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),ownerKey=await lightningOwner(f.base);
 t.mock.method(globalThis,'fetch',fetch);
 const service=await exitService(f,journal);
 try{
  assert.deepEqual(requests,[]);
  const request=new AbortController();
  const first=await service.receiveBitcoin!(request.signal);
  request.abort(); // Dismissing Receive must leave the saved deposit recoverable.
  const other=await service.receiveBitcoin!(undefined,true);
  assert.match(first.address,/^tb1p/);assert.notEqual(first.address,other.address);assert.equal(first.minSats,530);assert.equal(first.maxFee,100);
  const [a,b]=await journal.artifacts(ownerKey,pool);
  assert.equal(a!.boarding!.address,first.address);assert.notEqual(a!.address,b!.address);
  assert.equal((await journal.payouts(ownerKey,pool)).length,2);
  const renewals=f.contracts.filter(c=>c.params.template==='renewal');
  assert.notEqual(renewals[0].params.owner,renewals[1].params.owner);
  assert.notEqual(renewals[0].params.owner.slice(2),hex.encode(deriveDescriptorLeafPubKey(a!.descriptor!)));
  const boarded=payoutCoin(renewals[0].script),foreign=payoutCoin('5120'+'42'.repeat(32)),sent:unknown[]=[];
  f.base.getVtxos=async()=>[foreign,boarded] as never;
  f.base.send=async(...args)=>{sent.push(args[0]);return 'ef'.repeat(32);};
  for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:boarded.script});
  await flushTasks();assert.ok(first.received.aborted);assert.ok(!other.received.aborted);
  assert.deepEqual(sent,[{selectedVtxos:[boarded],recipients:[{address:a!.address,amount:boarded.value}]}]);
  await service[Symbol.asyncDispose]();f.contracts.splice(0);requests.length=0;posts.length=0;
  const payout={...payoutCoin(a!.script!),txid:'ef'.repeat(32)};
  f.base.getVtxos=async()=>[foreign,boarded,payout] as never;
  const reopened=await exitService(f,journal);
  try{
   await flushTasks();assert.deepEqual(posts,['renewal'],'a restart puts back one renewal watch at a time and moves no address');
   assert.equal(sent.length,1);assert.equal(f.shielded.length,1);
   assert.equal(f.shielded[0]![0].script,a!.script);assert.equal(f.shielded[0]![3].bitcoin,true);
   f.contracts.find(c=>c.script===a!.script).vtxos=[payout];
   const [received]=await reopened.getActivityHistory();
   assert.equal(received!.intent?.label,'Received on-chain');assert.equal(received!.intent?.metadata?.rail,'bitcoin');
  }finally{await reopened[Symbol.asyncDispose]();}
 }finally{await service[Symbol.asyncDispose]();}
});

test('Receive shows the open Bitcoin address again, and only a request makes a new one',async t=>{
 const {f,fetch,posts}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),ownerKey=await lightningOwner(f.base),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const service=await exitService(f,journal,error=>errors.push(error));
 try{
  const first=await service.receiveBitcoin!();
  assert.deepEqual(posts,['boarding','renewal']);
  const again=await service.receiveBitcoin!();
  assert.equal(again.address,first.address,'opening Receive shows the open address again');
  assert.deepEqual(posts,['boarding','renewal'],'and asks the executor for nothing');
  const next=await service.receiveBitcoin!(undefined,true);
  assert.notEqual(next.address,first.address);
  assert.deepEqual(posts,['boarding','renewal','boarding','renewal']);
  assert.equal((await service.receiveBitcoin!()).address,next.address,'the newest open address is the one shown');
  assert.equal((await journal.artifacts(ownerKey,pool)).filter(a=>a.boarding).length,2);
  assert.deepEqual(errors,[]);
 }finally{await service[Symbol.asyncDispose]();}
});

test('a Bitcoin address that saw a payment is never shown again',async t=>{
 const {f,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const service=await exitService(f,journal,error=>errors.push(error));
 try{
  const paid=await service.receiveBitcoin!();
  const renewal=f.contracts.find(c=>c.params.template==='renewal'),boarded={...payoutCoin(renewal.script),expiresAt:new Date(Date.now()+3*86_400_000)};
  renewal.vtxos=[boarded];f.base.getVtxos=async()=>[boarded] as never;f.base.send=async()=>'ef'.repeat(32);
  for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:boarded.script});
  await flushTasks();
  assert.ok(paid.received.aborted);
  const next=await service.receiveBitcoin!();
  assert.notEqual(next.address,paid.address,'a paid address is not offered again');
  await service[Symbol.asyncDispose]();
  const reopened=await exitService(f,journal,error=>errors.push(error));
  try{assert.notEqual((await reopened.receiveBitcoin!()).address,paid.address,'nor in a later session');}
  finally{await reopened[Symbol.asyncDispose]();}
 }finally{await service[Symbol.asyncDispose]();}
});

test('a fresh Bitcoin address is shown only once its boarding and its renewal are both confirmed',async t=>{
 const {f,fetch,state}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),ownerKey=await lightningOwner(f.base),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const service=await exitService(f,journal,error=>errors.push(error));
 try{
  const shown=await service.receiveBitcoin!();
  const [boarding,renewal]=['boarding','renewal'].map(template=>f.contracts.find(c=>c.params.template===template));
  assert.equal(boarding.metadata.delegationStatus,'active');assert.equal(renewal.metadata.delegationStatus,'active');
  assert.equal(ExecutorContractHandler.deserializeParams(renewal.params).renewalWindow,172800);
  assert.equal(ExecutorContractHandler.deserializeParams(boarding.params).renewalWindow,172800);
  assert.equal(shown.minSats,530,'the minimum covers the boarding and one renewal');
  state.refuseRenewal=true;
  await assert.rejects(service.receiveBitcoin!(undefined,true),/renewal refused|500/);
  const artifacts=await journal.artifacts(ownerKey,pool);
  assert.equal(artifacts.filter(a=>a.boarding).length,1,'no address is saved when its renewal is refused');
  assert.deepEqual(errors,[]);
 }finally{await service[Symbol.asyncDispose]();}
});

test('a saved Bitcoin address gets its renewal registered once at the next start, off the start path',async t=>{
 const {f,fetch,posts}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const first=await exitService(f,journal,error=>errors.push(error));
 try{await first.receiveBitcoin!();}finally{await first[Symbol.asyncDispose]();}
 const saved=f.contracts.find(c=>c.params.template==='renewal'),window=ExecutorContractHandler.deserializeParams(saved.params).renewalWindow;
 // A saved address was registered for boarding alone, as the released version left it.
 saved.metadata={...saved.metadata,delegationStatus:'local'};
 posts.length=0;
 const reopened=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.deepEqual(posts,['renewal'],'one renewal registration, and no second boarding');
  assert.equal(saved.metadata.delegationStatus,'active');
  assert.equal(ExecutorContractHandler.deserializeParams(saved.params).renewalWindow,window,'a saved address keeps the window it was made with');
  posts.length=0;await flushTasks();
  assert.deepEqual(posts,[],'a later pass does not ask again');
  assert.deepEqual(errors,[]);
 }finally{await reopened[Symbol.asyncDispose]();}
});

test('a saved Bitcoin address whose renewal is refused reports the cause once and leaves the start alone',async t=>{
 const {f,fetch,state}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const first=await exitService(f,journal,error=>errors.push(error));
 try{await first.receiveBitcoin!();}finally{await first[Symbol.asyncDispose]();}
 const saved=f.contracts.find(c=>c.params.template==='renewal');
 saved.metadata={...saved.metadata,delegationStatus:'local'};
 state.refuseRenewal=true;
 const reopened=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.equal(errors.length,1);
  assert.equal((await reopened.getActivityHistory()).length,0,'the start still finished');
  await flushTasks();assert.equal(errors.length,1,'the cause is reported once');
 }finally{await reopened[Symbol.asyncDispose]();}
});

for(const [name,left,forwarded,outcome] of [['23 hours',23*3600_000,0,'expiring'],['24 hours and 5 minutes',24*3600_000+5*60_000,0,'expiring'],['three days',3*86_400_000,1,''],['nothing',-60_000,0,'expired']] as const)
test(`a boarded Bitcoin deposit with ${name} left is moved in ${forwarded} times`,async t=>{
 const {f,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],sent:unknown[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const service=await exitService(f,journal,error=>errors.push(error));
 try{
  const shown=await service.receiveBitcoin!();
  const renewal=f.contracts.find(c=>c.params.template==='renewal');
  const boarded={...payoutCoin(renewal.script),expiresAt:new Date(Date.now()+left)};
  renewal.vtxos=[boarded];
  f.base.getVtxos=async()=>[boarded] as never;
  f.base.send=async(...args)=>{sent.push(args[0]);return 'ef'.repeat(32);};
  for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:boarded.script});
  await flushTasks();
  assert.equal(sent.length,forwarded);assert.deepEqual(errors.map(e=>e.message),[]);
  assert.ok(shown.received.aborted,'the page stops asking for this address once a payment is there');
  const row=(await service.getActivityHistory()).find(r=>r.intent?.metadata?.stage==='boarding');
  if(outcome){assert.equal(row?.intent?.label,'Bitcoin deposit');assert.equal(row?.intent?.outcome,outcome);}
  else assert.equal(row,undefined,'a deposit that moved in leaves no waiting row');
 }finally{await service[Symbol.asyncDispose]();}
});

test('a boarded deposit another tab is forwarding is not reported, and this tab forwards it once that tab lets go',async t=>{
 const {f,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],ownerKey=await lightningOwner(f.base);
 t.mock.method(globalThis,'fetch',fetch);
 const service=await exitService(f,journal,error=>errors.push(error));
 try{
  await service.receiveBitcoin!();
  const renewal=f.contracts.find((c:any)=>c.params.template==='renewal'),boarded=payoutCoin(renewal.script),sent:unknown[]=[];
  let failure:Error|undefined;
  f.base.getVtxos=async()=>[boarded] as never;
  f.base.send=async(...args)=>{if(failure)throw failure;sent.push(args[0]);return 'ef'.repeat(32);};
  const pass=async()=>{for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:boarded.script});await flushTasks();};
  const release=await f.acquireSession(`shielded-lightning-${ownerKey}-${pool}-boarding-${boarded.txid}:${boarded.vout}`);
  await pass();
  assert.deepEqual(errors,[],'a boarding lock another tab holds is the normal case, not a problem to show');
  assert.equal(sent.length,0);
  await release();
  failure=new Error('The boarded Bitcoin output cannot be forwarded.');
  await pass();
  assert.deepEqual(errors,[failure],'a real forwarding failure still reaches onError');
  renewal.vtxos=[boarded];
  await pass();
  assert.equal(errors.length,1,'the same cause on the next pass is not news');
  const changed=new Error('The saved Bitcoin payout changed.');failure=changed;
  await pass();
  assert.deepEqual(errors.slice(1),[changed],'a new cause for the same deposit is news');
  failure=undefined;
  await pass();
  assert.equal(sent.length,1,'a pass after the lock is free forwards the deposit here');
 }finally{await service[Symbol.asyncDispose]();}
});

test('a saved address that cannot be rebuilt is reported and skipped while the rest of the start goes on',async t=>{
 const {f,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),ownerKey=await lightningOwner(f.base),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const mine=await exitService(f,journal);
 try{
  await mine.receiveBitcoin!();
  const held=await mine.exitPayout();
  // A saved Bitcoin address whose rebuilt scripts no longer match, as a changed SDK template would leave it.
  const renewal=f.contracts.find((c:any)=>c.params.template==='renewal');
  renewal.params={...renewal.params,owner:renewal.params.owner.slice(0,2)+(renewal.params.owner.slice(2,4)==='00'?'ff':'00')+renewal.params.owner.slice(4)};
  const saved=await journal.artifacts(ownerKey,pool),exit=saved.find(a=>a.kind==='exit')!,skipped=saved.find(a=>a.kind==='bitcoin')!;
  f.base.getVtxos=async()=>[payoutCoin(exit.script!),{...payoutCoin(skipped.script!),txid:'cd'.repeat(32)}] as never;
  const other=await exitService(f,journal,error=>errors.push(error));
  try{
   await flushTasks();
   assert.deepEqual(errors.map(error=>error.message),['Bitcoin watch belongs to another key.'],'the one address that cannot be rebuilt is reported once');
   assert.deepEqual(f.shielded.map(call=>call[0].script),[skipped.script],'the skipped address keeps its payout, while an exit rebuilt after it still holds the reservation that keeps its own payout out of shielding');
   assert.equal(f.shielded[0]![3].bitcoin,true,'the payout of an address whose watch failed is still shown as Bitcoin');
  }finally{await other[Symbol.asyncDispose]();}
  await held.release({spent:false});
 }finally{await mine[Symbol.asyncDispose]();}
});

test('a boarding lock that fails for anything but a busy tab is reported, and nothing is forwarded',async t=>{
 const {f,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],acquire=f.acquireSession;
 t.mock.method(globalThis,'fetch',fetch);
 f.acquireSession=async(name:string)=>{if(name.includes('-boarding-'))throw new Error('Browser locking is unavailable.');return acquire(name);};
 const service=await exitService(f,journal,error=>errors.push(error));
 try{
  await service.receiveBitcoin!();
  const boarded=payoutCoin(f.contracts.find((c:any)=>c.params.template==='renewal').script),sent:unknown[]=[];
  f.base.getVtxos=async()=>[boarded] as never;
  f.base.send=async(...args)=>{sent.push(args[0]);return 'ef'.repeat(32);};
  for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:boarded.script});
  await flushTasks();
  assert.deepEqual(errors.map(error=>error.message),['Browser locking is unavailable.']);
  assert.equal(sent.length,0);
 }finally{f.acquireSession=acquire;await service[Symbol.asyncDispose]();}
});

test('each cause is reported once for each deposit, however the causes take turns',async t=>{
 const {f,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const service=await exitService(f,journal,error=>errors.push(error));
 try{
  await service.receiveBitcoin!();await service.receiveBitcoin!(undefined,true);
  const [one,two]=f.contracts.filter((c:any)=>c.params.template==='renewal');
  const first=payoutCoin(one.script),second={...payoutCoin(two.script),txid:'cd'.repeat(32)};
  one.vtxos=[first];two.vtxos=[second];
  const forwarding=new Error('The boarded Bitcoin output cannot be forwarded.'),changed=new Error('The saved Bitcoin payout changed.');
  let failure=forwarding,coins=[first];
  f.base.getVtxos=async()=>coins as never;
  f.base.send=async()=>{throw failure;};
  const pass=async()=>{for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:first.script});await flushTasks();};
  for(const turn of [forwarding,changed,forwarding,changed]){failure=turn;await pass();}
  assert.deepEqual(errors.map(error=>error.message),[forwarding.message,changed.message],'a cause that comes round again is not news');
  coins=[first,second];failure=forwarding;
  await pass();
  assert.deepEqual(errors.map(error=>error.message),[forwarding.message,changed.message,forwarding.message],'the same cause on another deposit is news');
 }finally{await service[Symbol.asyncDispose]();}
});

test('a saved Bitcoin watch that failed once is rebuilt later in the same session, so its boarded deposit is still forwarded',async t=>{
 const {f,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const first=await exitService(f,journal);
 await first.receiveBitcoin!();
 const boarded=payoutCoin(f.contracts.find((c:any)=>c.params.template==='renewal').script),sent:unknown[]=[];
 await first[Symbol.asyncDispose]();
 const manager=await f.base.getContractManager(),list=manager.getContracts;let reads=0;
 manager.getContracts=async(filter?:any)=>{if(filter?.type==='executor'&&++reads===1)throw new Error('The contract store could not be read.');return list(filter);};
 f.base.getVtxos=async()=>[boarded] as never;
 f.base.send=async(...args)=>{sent.push(args[0]);return 'ef'.repeat(32);};
 const service=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.deepEqual(errors.map(error=>error.message),['The contract store could not be read.'],'the failed read is reported once');
  for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:boarded.script});
  await flushTasks();
  assert.equal(sent.length,1,'the rebuilt watch forwards the boarded deposit in this session');
  assert.equal(errors.length,1,'the rebuild that worked is not news');
 }finally{manager.getContracts=list;await service[Symbol.asyncDispose]();}
});

test('a start cancelled while a saved address is rebuilt still ends the start',async t=>{
 const {f,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),ownerKey=await lightningOwner(f.base),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const first=await exitService(f,journal);
 await first.receiveBitcoin!();
 await first[Symbol.asyncDispose]();
 assert.equal((await journal.artifacts(ownerKey,pool)).length,1);
 const cancel=new AbortController(),manager=await f.base.getContractManager(),list=manager.getContracts;
 manager.getContracts=async(filter?:any)=>{if(filter?.type==='executor')cancel.abort();return list(filter);};
 try{
  await assert.rejects(createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,signal:cancel.signal,onError:error=>errors.push(error)}),/cancelled/);
  assert.equal(f.live.size,0,'a cancelled start leaves no session held');
  await flushTasks();
  assert.deepEqual(errors,[],'a cancelled start says so by failing, not by a notice about one address');
 }finally{manager.getContracts=list;}
});

const DAY=86_400_000,BITCOIN_START=Date.UTC(2026,0,5,9,30);
const seenCoin=(confirmed=true,block_time?:number)=>({txid:'ab'.repeat(32),vout:0,value:20_041,status:{confirmed,...(block_time!==undefined?{block_time}:{})}});
/** The released version saved no end for a Bitcoin address, so its rows take one from their own age. */
const olderJournal=(journal:LightningRepository)=>new Proxy(journal,{get(target,key){
 if(key==='artifacts')return async(owner:string,poolToken:string)=>(await target.artifacts(owner,poolToken)).map(a=>a.kind==='bitcoin'?{...a,expiresAt:undefined}:a);
 const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
}}) as LightningRepository;

/** The fixture's own manager forgets watch and state; the real one keeps them, and a retained script is not read by a watched-only query. */
async function watchedBitcoinFixture(){
 const parts=await bitcoinFixture(),manager:any=await parts.f.base.getContractManager();
 manager.setContractWatchState=async(script:string,watch:string)=>{parts.f.watched.push([script,watch]);const row=parts.f.contracts.find((c:any)=>c.script===script);if(row)row.watch=watch;};
 manager.setContractState=async(script:string,state:string)=>{const row=parts.f.contracts.find((c:any)=>c.script===script);if(row)row.state=state;};
 return parts;
}
const watchStates=(f:ReturnType<typeof serviceFixture>)=>f.contracts.map((c:any)=>`${c.type==='executor'?c.params.template:'payout'}:${c.watch??'watched'}`);
const bitcoinRows=async(service:PrivateLightningService)=>(await service.getActivityHistory()).filter(row=>row.intent?.label==='Bitcoin deposit').map(row=>[row.intent?.outcome,row.amount]);
/** The real SDK wallet and contract manager over one journal, opened and closed as a person opens and closes the app. */
async function bitcoinLife(t:{mock:{method:Function;timers:{setTime(at:number):void}}},coins:Record<string,unknown>[]){
 const {f,fetch,explorer,posts,state}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),errors:string[]=[],forwards:string[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const actual=await RealWallet.create({identity:root,walletMode:'hd',settlementConfig:false,
  storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository()},
  arkProvider:{getInfo:async()=>({...operatorInfo,signerPubkey:'02'+hex.encode(server),unilateralExitDelay:144n,boardingExitDelay:144n}),
   submitTx:async(encoded:string)=>{forwards.push(encoded);throw new Error('test submission stopped');}} as never,
  indexerProvider:{getVtxos:async(query:{scripts?:string[]})=>({vtxos:coins.filter(coin=>query.scripts?.includes(String(coin.script)))}),subscribeForScripts:async()=>'sub',getSubscription:async function*(){},unsubscribeForScripts:async()=>{}} as never,
  onchainProvider:{getCoins:async()=>explorer.coins,getTransactions:async()=>[],getChainTip:async()=>({height:1,time:1}),watchAddresses:async()=>()=>{},getTxOutspends:async()=>[]} as never});
 const open=()=>createPrivateLightning({wallet:f.wallet,companion:actual,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,onError:error=>errors.push(error.message)});
 const executor=async(template:string)=>(await (await actual.getContractManager()).getContracts()).find(row=>row.type==='executor'&&row.params.template===template)!;
 const visit=async(at:number)=>{
  t.mock.timers.setTime(at);
  const service=await open();
  try{for(let pass=0;pass<6;pass++)await flushTasks();return {rows:await bitcoinRows(service),forwards:forwards.length};}
  finally{await service[Symbol.asyncDispose]();}
 };
 const unexpected=()=>errors.filter(message=>!/test submission stopped/.test(message));
 return {f,journal,errors,unexpected,forwards,actual,open,executor,explorer,posts,state,visit};
}

test('a deposit boarded after its address was let go is still found, and forwarded',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const coins:Record<string,unknown>[]=[],life=await bitcoinLife(t,coins),ownerKey=await lightningOwner(life.actual);
 try{
  const first=await life.open();await first.receiveBitcoin!();await first[Symbol.asyncDispose]();
  const renewal=await life.executor('renewal'),artifact=(await life.journal.artifacts(ownerKey,pool))[0]!;
  assert.deepEqual(await life.visit(BITCOIN_START+7*DAY),{rows:[],forwards:0},'a day after its end the address is still watched');
  assert.notEqual((await life.journal.getReceiveState<{retired?:boolean}>(ownerKey,pool,`bitcoin-address:${artifact.id}`))?.retired,true,'the executor could still board a payment, so nothing is let go yet');
  await life.visit(BITCOIN_START+8.5*DAY);
  assert.equal((await life.journal.getReceiveState<{retired?:boolean}>(ownerKey,pool,`bitcoin-address:${artifact.id}`))?.retired,true,'past the executor\'s own seven days an empty address is let go');
  coins.push({...payoutCoin(String(renewal.script)),status:{confirmed:true},expiresAt:new Date(BITCOIN_START+16*DAY)});
  const late=await life.visit(BITCOIN_START+9.6*DAY);
  assert.deepEqual(late.rows,[['shielding',20_041]],'the daily look reads the two Arkade scripts as well, so a boarded deposit is named');
  assert.ok(late.forwards>0,'and the watch is put back, so it is forwarded');
  assert.deepEqual(life.unexpected(),[]);
 }finally{await life.actual.dispose();}
});

test('an explorer that is down does not hide a deposit the executor has already boarded',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const coins:Record<string,unknown>[]=[],life=await bitcoinLife(t,coins);
 try{
  const first=await life.open();await first.receiveBitcoin!();await first[Symbol.asyncDispose]();
  const renewal=await life.executor('renewal');
  await life.visit(BITCOIN_START+8.5*DAY);
  coins.push({...payoutCoin(String(renewal.script)),status:{confirmed:true},expiresAt:new Date(BITCOIN_START+16*DAY)});
  Object.defineProperty(life.explorer,'coins',{get(){throw new Error('explorer is down');}});
  const late=await life.visit(BITCOIN_START+9.6*DAY);
  assert.ok(late.forwards>0,'the Arkade side is read all the same, so the deposit is forwarded');
  assert.deepEqual(life.unexpected(),['explorer is down']);
 }finally{await life.actual.dispose();}
});

test('a failed explorer read lets no Bitcoin address go, and is made up for an hour later',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),ownerKey=await lightningOwner(f.base),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const read=(f.base as any).onchainProvider.getCoins,visit=async(at:number,down=false)=>{
  t.mock.timers.setTime(at);explorer.asked.length=0;
  (f.base as any).onchainProvider.getCoins=async(address:string)=>{const coins=await read(address);if(down)throw new Error('explorer is down');return coins;};
  const service=await exitService(f,journal,error=>errors.push(error));
  try{await flushTasks();return explorer.asked.length;}finally{await service[Symbol.asyncDispose]();}
 };
 const opened=await exitService(f,journal,error=>errors.push(error));
 await opened.receiveBitcoin!();
 await opened[Symbol.asyncDispose]();
 const artifact=(await journal.artifacts(ownerKey,pool))[0]!,retired=async()=>(await journal.getReceiveState<{retired?:boolean}>(ownerKey,pool,`bitcoin-address:${artifact.id}`))?.retired;
 await visit(BITCOIN_START+8.5*DAY,true);
 assert.notEqual(await retired(),true,'half an answer lets nothing go');
 await visit(BITCOIN_START+8.5*DAY+3700_000);
 assert.equal(await retired(),true);
 assert.equal(await visit(BITCOIN_START+10*DAY,true),1);
 assert.equal(await visit(BITCOIN_START+10*DAY+60_000),0,'an explorer that is down is not asked at every start');
 assert.equal(await visit(BITCOIN_START+10*DAY+3900_000),1,'but again after an hour, not after a day');
 assert.deepEqual(errors.map(error=>error.message),['explorer is down','explorer is down']);
});

test('a payment made before the end of a Bitcoin address is found as soon as the executor boards it',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const coins:Record<string,unknown>[]=[],life=await bitcoinLife(t,coins),end=BITCOIN_START+6*DAY;
 try{
  const first=await life.open();await first.receiveBitcoin!();await first[Symbol.asyncDispose]();
  const renewal=await life.executor('renewal');
  await life.visit(end-600_000);
  life.explorer.coins=[seenCoin(false)];
  assert.deepEqual(await life.visit(end+60_000),{rows:[],forwards:0},'a payment the executor has not taken yet moves nothing');
  life.explorer.coins=[];coins.push({...payoutCoin(String(renewal.script)),status:{confirmed:true},expiresAt:new Date(end+7*DAY)});
  assert.ok((await life.visit(end+3600_000)).forwards>0,'and is forwarded as soon as the executor has boarded it, an hour after the end');
  assert.deepEqual(life.unexpected(),[]);
 }finally{await life.actual.dispose();}
});

test('a Bitcoin address whose contracts cannot be rebuilt is never let go',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const coins:Record<string,unknown>[]=[],life=await bitcoinLife(t,coins),ownerKey=await lightningOwner(life.actual);
 try{
  const first=await life.open();await first.receiveBitcoin!();await first[Symbol.asyncDispose]();
  const renewal=await life.executor('renewal'),artifact=(await life.journal.artifacts(ownerKey,pool))[0]!;
  coins.push({...payoutCoin(String(renewal.script)),status:{confirmed:true},expiresAt:new Date(BITCOIN_START+16*DAY)});
  const manager:any=await life.actual.getContractManager(),list=manager.getContracts.bind(manager);
  let broken=true;
  manager.getContracts=async(filter:{type?:string})=>{if(broken&&filter?.type==='executor')throw new Error('store busy');return list(filter);};
  await life.visit(BITCOIN_START+8.5*DAY);
  assert.notEqual((await life.journal.getReceiveState<{retired?:boolean}>(ownerKey,pool,`bitcoin-address:${artifact.id}`))?.retired,true,'without its rebuilt contracts nothing says where the deposit lies');
  broken=false;
  assert.ok((await life.visit(BITCOIN_START+9*DAY)).forwards>0,'and a healthy start still finds the boarded deposit');
 }finally{await life.actual.dispose();}
});

test('a Bitcoin watch that could not be put back fully is repaired by a later start',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const first=await exitService(f,journal,error=>errors.push(error));
 await first.receiveBitcoin!();
 await first[Symbol.asyncDispose]();
 t.mock.timers.setTime(BITCOIN_START+8.5*DAY);
 const ending=await exitService(f,journal,error=>errors.push(error));
 await flushTasks();
 await ending[Symbol.asyncDispose]();
 assert.deepEqual(watchStates(f).filter(entry=>entry.endsWith(':retained')).length,3,'the three scripts of the empty address stop being watched');
 explorer.coins=[seenCoin()];
 t.mock.timers.setTime(BITCOIN_START+10*DAY);
 const manager:any=await f.base.getContractManager(),set=manager.setContractWatchState.bind(manager);
 const renewal=f.contracts.find((c:any)=>c.params.template==='renewal');
 let fail=true;
 manager.setContractWatchState=async(script:string,watch:string)=>{if(fail&&script===renewal.script&&watch==='watched'){fail=false;throw new Error('store busy');}return set(script,watch);};
 const failing=await exitService(f,journal,error=>errors.push(error));
 await flushTasks();
 await failing[Symbol.asyncDispose]();
 t.mock.timers.setTime(BITCOIN_START+11.2*DAY);
 const healthy=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.deepEqual(watchStates(f).filter(entry=>entry.endsWith(':retained')),[],'a later start puts every script of a revived address back under watch');
 }finally{await healthy[Symbol.asyncDispose]();}
});

test('a swept Bitcoin deposit keeps its row and its address',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const first=await exitService(f,journal,error=>errors.push(error));
 await first.receiveBitcoin!();
 await first[Symbol.asyncDispose]();
 const renewal=f.contracts.find((c:any)=>c.params.template==='renewal');
 renewal.vtxos=[{...payoutCoin(renewal.script),isSwept:true,expiresAt:new Date(BITCOIN_START+7*DAY)}];
 t.mock.timers.setTime(BITCOIN_START+8.5*DAY);
 const later=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.deepEqual(await bitcoinRows(later),[['swept',20_041]],'the outcome of a deposit that expired outside the pool stays on the screen');
 }finally{await later[Symbol.asyncDispose]();}
});

test('a Bitcoin deposit too small for its own fees costs no request and claims no row',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch,posts,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const first=await exitService(f,journal,error=>errors.push(error));
 const shown=await first.receiveBitcoin!();
 await first[Symbol.asyncDispose]();
 explorer.coins=[{txid:'ab'.repeat(32),vout:0,value:shown.minSats-1,status:{confirmed:true}}];
 t.mock.timers.setTime(BITCOIN_START+8.5*DAY);
 posts.length=0;
 const later=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.deepEqual(await bitcoinRows(later),[],'a coin below the minimum cannot reach the pool, so nothing is promised about it');
  assert.deepEqual(posts,[],'and the executor is told nothing about it');
 }finally{await later[Symbol.asyncDispose]();}
});

test('a confirmation less than an hour old is left to the executor',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:BITCOIN_START});
 const {f,fetch,posts,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 explorer.coins=[seenCoin(true,Math.floor((BITCOIN_START-60_000)/1000))];
 const service=await exitService(f,journal,error=>errors.push(error));
 try{
  await service.receiveBitcoin!(undefined,true);
  posts.length=0;
  t.mock.timers.setTime(BITCOIN_START+30*60_000);t.mock.timers.tick(20_000);await flushTasks();
  assert.deepEqual(posts,[],'a payment confirmed a minute before the wallet opened is still the executor\'s to take');
  t.mock.timers.setTime(BITCOIN_START+2*3600_000);t.mock.timers.tick(20_000);await flushTasks();
  assert.deepEqual(posts,['boarding','renewal'],'one it has not taken within the hour asks for both watches again');
 }finally{await service[Symbol.asyncDispose]();}
});

test('a waiting Bitcoin deposit carries the time of the payment and links its Bitcoin transaction',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:BITCOIN_START});
 const {f,fetch,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const service=await exitService(f,journal,error=>errors.push(error));
 try{
  await service.receiveBitcoin!(undefined,true);
  explorer.coins=[seenCoin(false)];
  t.mock.timers.setTime(BITCOIN_START+2*3600_000);t.mock.timers.tick(20_000);await flushTasks();
  const [row]=(await service.getActivityHistory()).filter(entry=>entry.intent?.metadata?.stage==='boarding');
  assert.equal(row?.intent?.outcome,'received','a payment without a confirmation is still waiting for one');
  assert.equal(row?.createdAt,BITCOIN_START+2*3600_000+20_000,'the row is timed by the pass that found the payment, not by the age of the address');
  assert.deepEqual(row?.txs[0]?.key,{boardingTxid:'ab'.repeat(32),commitmentTxid:'',arkTxid:''},'and its link leads to the Bitcoin transaction');
  explorer.coins=[seenCoin(true,Math.floor((BITCOIN_START+3600_000)/1000))];
  t.mock.timers.setTime(BITCOIN_START+4*3600_000);t.mock.timers.tick(20_000);await flushTasks();
  assert.deepEqual(await bitcoinRows(service),[['shielding',20_041]],'a confirmed payment is on its way in');
  const [confirmed]=(await service.getActivityHistory()).filter(entry=>entry.intent?.metadata?.stage==='boarding');
  assert.equal(confirmed?.createdAt,BITCOIN_START+3600_000,'and its block says it was paid before this wallet first looked');
  assert.deepEqual(errors.map(error=>error.message),[]);
 }finally{await service[Symbol.asyncDispose]();}
});

test('a payment the executor never takes is asked for five times, then the row says so',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch,posts,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 explorer.coins=[seenCoin(true,Math.floor((BITCOIN_START-2*3600_000)/1000))];
 const first=await exitService(f,journal,error=>errors.push(error));
 await first.receiveBitcoin!(undefined,true);
 await flushTasks();
 await first[Symbol.asyncDispose]();
 const after=posts.length;
 let rows:unknown[]=[];
 for(let session=1;session<=7;session++){
  t.mock.timers.setTime(BITCOIN_START+session*2*3600_000);
  const service=await exitService(f,journal,error=>errors.push(error));
  try{await flushTasks();rows=await bitcoinRows(service);}finally{await service[Symbol.asyncDispose]();}
 }
 assert.equal(posts.length-after,10,'five more registrations for one coin, each of two watches, and no sixth');
 assert.deepEqual(rows,[['stuck',20_041]],'the row stops promising a move nobody is working on');
});

test('a payment whose tries are used up does not hide a later one to the same Bitcoin address',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch,posts,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const visit=async(at:number,use=async(_service:PrivateLightningService)=>{})=>{
  t.mock.timers.setTime(at);
  const service=await exitService(f,journal,error=>errors.push(error));
  try{await use(service);await flushTasks();}finally{await service[Symbol.asyncDispose]();}
 };
 await visit(BITCOIN_START,async service=>{await service.receiveBitcoin!(undefined,true);});
 explorer.coins=[seenCoin(true,Math.floor((BITCOIN_START-2*3600_000)/1000))];
 for(let session=1;session<=6;session++)await visit(BITCOIN_START+session*2*3600_000);
 posts.length=0;
 explorer.coins=[...explorer.coins,{...seenCoin(true,Math.floor(BITCOIN_START/1000)),txid:'cd'.repeat(32)}];
 await visit(BITCOIN_START+14*3600_000);
 assert.deepEqual(posts,['boarding','renewal'],'the second coin still asks for both watches again');
 assert.deepEqual(errors,[]);
});

test('an address past its end that holds a boarded deposit keeps its renewal registered',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch,posts}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const first=await exitService(f,journal,error=>errors.push(error));
 await first.receiveBitcoin!();
 const renewal=f.contracts.find((c:any)=>c.params.template==='renewal'),boarded={...payoutCoin(renewal.script),expiresAt:new Date(BITCOIN_START+9*DAY)};
 renewal.vtxos=[boarded];f.base.getVtxos=async()=>[boarded] as never;f.base.send=async()=>{throw new Error('interrupted');};
 for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:renewal.script});
 await flushTasks();
 await first[Symbol.asyncDispose]();
 posts.length=0;
 // As the released version left its rows, so the executor is asked rather than the saved row believed.
 renewal.metadata={...renewal.metadata,delegationStatus:'local'};
 t.mock.timers.setTime(BITCOIN_START+7*DAY);
 const later=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.ok(posts.includes('renewal'),'a deposit the executor still holds is renewed past the end of its address');
 }finally{await later[Symbol.asyncDispose]();}
});

test('the waiting row of a deposit goes as soon as the executor has boarded it',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],sent:unknown[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 explorer.coins=[{...seenCoin(),txid:'12'.repeat(32)}];
 const first=await exitService(f,journal,error=>errors.push(error));
 await first.receiveBitcoin!(undefined,true);
 await first[Symbol.asyncDispose]();
 t.mock.timers.setTime(BITCOIN_START+2*3600_000);
 const service=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.deepEqual(await bitcoinRows(service),[['shielding',20_041]],'the payment waits in Activity while it is still on the chain');
  const renewal=f.contracts.find((c:any)=>c.params.template==='renewal');
  const boarded={...payoutCoin(renewal.script),expiresAt:new Date(BITCOIN_START+16*DAY)};
  explorer.coins=[];renewal.vtxos=[boarded];f.base.getVtxos=async()=>[boarded] as never;
  f.base.send=async(...args:unknown[])=>{sent.push(args[0]);return 'ef'.repeat(32);};
  for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:renewal.script});
  await flushTasks();
  assert.equal(sent.length,1,'the boarded deposit is moved in');
  assert.deepEqual(await bitcoinRows(service),[],'and the row it waited in goes with it');
  assert.deepEqual(errors.map(error=>error.message),[]);
 }finally{await service[Symbol.asyncDispose]();}
});

test('the open Bitcoin address is offered again until two days before its end',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const service=await exitService(f,journal,error=>errors.push(error));
 try{
  const first=await service.receiveBitcoin!();
  assert.equal(first.expiresAt,Math.floor(BITCOIN_START/1000)+6*86400,'an address ends six days after it was made');
  t.mock.timers.setTime(BITCOIN_START+3*DAY);
  assert.equal((await service.receiveBitcoin!()).address,first.address,'on day three the open address is shown again');
  t.mock.timers.setTime(BITCOIN_START+4*DAY+1000);
  const later=await service.receiveBitcoin!();
  assert.notEqual(later.address,first.address,'inside the last two days Receive asks for a new one');
  assert.equal(later.expiresAt,Math.floor((BITCOIN_START+4*DAY+1000)/1000)+6*86400);
  assert.deepEqual(errors,[]);
 }finally{await service[Symbol.asyncDispose]();}
});

test('locking the wallet does not wait for a slow explorer read',async t=>{
 const {f,fetch}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const first=await exitService(f,journal,error=>errors.push(error));
 await first.receiveBitcoin!();
 await first[Symbol.asyncDispose]();
 let release:()=>void=()=>{};
 const hanging=new Promise<void>(resolve=>{release=resolve;});
 Object.assign(f.base.onchainProvider,{getCoins:async()=>{await hanging;return [];}});
 const service=await exitService(f,journal,error=>errors.push(error));
 await flushTasks();
 const started=performance.now();
 await service[Symbol.asyncDispose]();
 const took=performance.now()-started;
 release();
 assert.ok(took<5000,`locking waited ${Math.round(took)} ms for the explorer`);
});

test('a Bitcoin address whose renewal the executor no longer has is not offered again',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 let refusals=0;
 t.mock.method(globalThis,'fetch',async(url:Parameters<typeof fetch>[0],init?:Parameters<typeof fetch>[1])=>{
  const body=String(init?.body??'');
  if(refusals>0&&body.includes('renewal_window')&&!body.includes('boarding_exit_delay')){refusals--;return Response.json({error:'renewal refused'},{status:500});}
  return fetch(url,init);
 });
 const one=await exitService(f,journal,error=>errors.push(error));
 const shown=await one.receiveBitcoin!();
 await one[Symbol.asyncDispose]();
 f.contracts.find((c:any)=>c.params.template==='renewal').metadata.delegationStatus='local';
 t.mock.timers.setTime(BITCOIN_START+DAY);
 refusals=1;
 const two=await exitService(f,journal,error=>errors.push(error));
 try{
  assert.notEqual((await two.receiveBitcoin!()).address,shown.address,'the line under an address promises a renewal, so one without it is passed over');
 }finally{await two[Symbol.asyncDispose]();}
});

test('a Bitcoin address whose contracts cannot be rebuilt is passed over, and Receive still answers',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const one=await exitService(f,journal,error=>errors.push(error));
 const shown=await one.receiveBitcoin!();
 await one[Symbol.asyncDispose]();
 f.contracts.find((c:any)=>c.params.template==='renewal').script='5120'+'43'.repeat(32);
 const two=await exitService(f,journal,error=>errors.push(error));
 try{
  assert.notEqual((await two.receiveBitcoin!()).address,shown.address,'Receive goes on to a new address instead of refusing');
 }finally{await two[Symbol.asyncDispose]();}
});

test('a Bitcoin address paid after Receive was closed is not offered again',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const service=await exitService(f,journal,error=>errors.push(error));
 try{
  const shown=await service.receiveBitcoin!();
  explorer.coins=[seenCoin(false)];
  t.mock.timers.setTime(BITCOIN_START+4*60_000);
  assert.notEqual((await service.receiveBitcoin!()).address,shown.address,'a look right before it is offered again finds the payment');
 }finally{await service[Symbol.asyncDispose]();}
});

test('a Bitcoin address with nothing on it stops being watched, and a later payment brings it back',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch,posts,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),ownerKey=await lightningOwner(f.base),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const opened=await exitService(f,journal,error=>errors.push(error));
 const row=await opened.receiveBitcoin!();
 const [renewal,boarding]=['renewal','boarding'].map(template=>f.contracts.find((c:any)=>c.params.template===template));
 const artifact=(await journal.artifacts(ownerKey,pool))[0]!;
 await opened[Symbol.asyncDispose]();
 t.mock.timers.setTime(BITCOIN_START+8.5*DAY);
 explorer.asked.length=0;posts.length=0;f.watched.length=0;
 const manager:any=await f.base.getContractManager();let syncs=0;manager.syncOnchain=async()=>{syncs++;};
 const ended=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.deepEqual(explorer.asked,[row.address],'one read of the address');
  assert.deepEqual(f.watched.filter(([,state])=>state==='retained').map(([script])=>script).sort(),[artifact.script,renewal.script,boarding.script].sort(),'its three scripts stop being watched');
  assert.deepEqual(f.contracts.map((c:any)=>c.state),['inactive','inactive','inactive'],'and none of them is offered or swept again');
  assert.equal(syncs,1,'the explorer is told once for the whole round, not once for each address');
  assert.equal((await journal.getReceiveState<{retired?:boolean}>(ownerKey,pool,`bitcoin-address:${artifact.id}`))!.retired,true);
 }finally{await ended[Symbol.asyncDispose]();}
 t.mock.timers.setTime(BITCOIN_START+9.6*DAY);
 explorer.coins=[seenCoin()];explorer.asked.length=0;posts.length=0;f.watched.length=0;
 const late=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.deepEqual(explorer.asked,[row.address],'an ended address is looked at once a day');
  assert.deepEqual(posts,['boarding','renewal'],'a late payment registers both watches again');
  assert.deepEqual(f.watched.filter(([,state])=>state==='watched').map(([script])=>script).sort(),[artifact.script,boarding.script,renewal.script].sort(),'and puts its three scripts back under watch');
  const deposit=(await late.getActivityHistory()).find(entry=>entry.intent?.label==='Bitcoin deposit');
  assert.equal(deposit?.amount,20_041);assert.equal(deposit?.intent?.outcome,'shielding');
  assert.deepEqual(errors,[]);
 }finally{await late[Symbol.asyncDispose]();}
});

for(const where of ['on the chain','in the pool'] as const)
test(`a Bitcoin address past its end with a payment ${where} is not let go`,async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),ownerKey=await lightningOwner(f.base),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const opened=await exitService(f,journal,error=>errors.push(error));
 await opened.receiveBitcoin!();
 const artifact=(await journal.artifacts(ownerKey,pool))[0]!;
 await opened[Symbol.asyncDispose]();
 if(where==='on the chain')explorer.coins=[seenCoin(false)];
 else{const renewal=f.contracts.find((c:any)=>c.params.template==='renewal');
  renewal.vtxos=[{...payoutCoin(renewal.script),expiresAt:new Date(BITCOIN_START+16*DAY)}];
  f.base.send=async()=>'ef'.repeat(32);}
 t.mock.timers.setTime(BITCOIN_START+8.5*DAY);
 f.watched.length=0;
 const later=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.deepEqual(f.watched.filter(([,state])=>state==='retained'),[],'money nobody has moved in keeps all three scripts watched');
  assert.notEqual((await journal.getReceiveState<{retired?:boolean}>(ownerKey,pool,`bitcoin-address:${artifact.id}`))?.retired,true);
 }finally{await later[Symbol.asyncDispose]();}
});

test('a payment the executor leaves lying is asked for again at most once an hour, however often the wallet is opened',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:BITCOIN_START});
 const {f,fetch,posts,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 explorer.coins=[seenCoin(true,Math.floor((BITCOIN_START-2*3600_000)/1000))];
 const first=await exitService(f,journal,error=>errors.push(error));
 await first.receiveBitcoin!(undefined,true);
 posts.length=0;
 t.mock.timers.tick(20_000);await flushTasks();
 await first[Symbol.asyncDispose]();
 assert.deepEqual(posts,['boarding','renewal'],'a payment confirmed two hours ago is asked for once');
 t.mock.timers.setTime(BITCOIN_START+5*60_000);
 const again=await exitService(f,journal,error=>errors.push(error));
 await flushTasks();
 await again[Symbol.asyncDispose]();
 assert.deepEqual(posts,['boarding','renewal'],'and not again when the wallet is opened five minutes later');
 t.mock.timers.setTime(BITCOIN_START+65*60_000);
 const later=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.deepEqual(posts,['boarding','renewal','boarding','renewal'],'an hour on it is asked for a second time');
  assert.deepEqual(errors.map(error=>error.message),[]);
 }finally{await later[Symbol.asyncDispose]();}
});

test('an ended Bitcoin address is still looked at long after its end',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch,posts,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const opened=await exitService(f,journal,error=>errors.push(error));
 const row=await opened.receiveBitcoin!();
 await opened[Symbol.asyncDispose]();
 t.mock.timers.setTime(BITCOIN_START+8.5*DAY);
 const ended=await exitService(f,journal,error=>errors.push(error));
 await flushTasks();
 await ended[Symbol.asyncDispose]();
 t.mock.timers.setTime(BITCOIN_START+40*DAY);
 explorer.coins=[seenCoin()];explorer.asked.length=0;posts.length=0;
 const long=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.deepEqual(explorer.asked,[row.address],'the daily look goes on for as long as the journal holds the address');
  assert.deepEqual(posts,['boarding','renewal'],'and a payment found that late still registers both watches again');
  assert.deepEqual(errors,[]);
 }finally{await long[Symbol.asyncDispose]();}
});

test('saved Bitcoin addresses register their renewals one at a time, not in one burst',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:BITCOIN_START});
 t.mock.method(Math,'random',()=>0);
 const {f,fetch,posts}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const first=await exitService(f,journal,error=>errors.push(error));
 try{for(let index=0;index<3;index++)await first.receiveBitcoin!(undefined,true);}
 finally{await first[Symbol.asyncDispose]();}
 // As the released version left them: no saved end, and a renewal watch it never registered.
 for(const row of f.contracts)if(row.params.template==='renewal')row.metadata.delegationStatus='local';
 t.mock.timers.setTime(BITCOIN_START+DAY);posts.length=0;
 const service=await exitService(f,olderJournal(journal),error=>errors.push(error));
 try{
  await flushTasks();
  assert.deepEqual(posts,['renewal'],'the first saved address is registered alone');
  t.mock.timers.tick(60_000);await flushTasks();
  assert.deepEqual(posts,['renewal','renewal'],'the next only after a pause of at least a minute');
  t.mock.timers.tick(60_000);await flushTasks();
  assert.deepEqual(posts,['renewal','renewal','renewal'],'and the last after another');
  assert.deepEqual(errors,[]);
 }finally{await service[Symbol.asyncDispose]();}
});

test('five Bitcoin addresses from the released version are let go one at a time, and cost a later start nothing',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:BITCOIN_START});
 t.mock.method(Math,'random',()=>0);
 const {f,fetch,posts,explorer}=await watchedBitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],addresses:string[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const first=await exitService(f,journal,error=>errors.push(error));
 try{for(let index=0;index<5;index++)addresses.push((await first.receiveBitcoin!(undefined,true)).address);}
 finally{await first[Symbol.asyncDispose]();}
 for(const row of f.contracts)if(row.params.template==='renewal')row.metadata.delegationStatus='local';
 const older=olderJournal(journal);
 t.mock.timers.setTime(BITCOIN_START+40*DAY);
 explorer.asked.length=0;posts.length=0;f.watched.length=0;
 const ending=await exitService(f,older,error=>errors.push(error));
 try{
  await flushTasks();
  assert.equal(explorer.asked.length,1,'the round starts with one address, not with all five');
  for(let pass=0;pass<5;pass++){t.mock.timers.tick(60_000);await flushTasks();}
  assert.deepEqual(explorer.asked.slice().sort(),addresses.slice().sort(),'one read for each address, a pause apart');
  assert.equal(f.watched.filter(([,state])=>state==='retained').length,15,'three scripts of each address stop being watched, whatever their age');
  assert.deepEqual(posts,[],'and no address past its end tells the executor its key');
 }finally{await ending[Symbol.asyncDispose]();}
 t.mock.timers.setTime(BITCOIN_START+40*DAY+3600_000);
 explorer.asked.length=0;posts.length=0;f.watched.length=0;
 let reads=0;
 const counted=new Proxy(older,{get(target,key){const value=Reflect.get(target,key,target);
  return key==='artifacts'?(...args:[string,string])=>{reads++;return (value as Function).apply(target,args);}:value;}}) as LightningRepository;
 const idle=await exitService(f,counted,error=>errors.push(error));
 try{
  await flushTasks();
  const passes=reads;
  for(let pass=0;pass<3;pass++){t.mock.timers.tick(20_000);await flushTasks();}
  assert.ok(reads-passes>=3,'the three passes of one idle minute ran');
  assert.equal(explorer.asked.length,0,'an hour after the round they read nothing');
  assert.deepEqual(posts,[],'and asks the executor for nothing');
  assert.deepEqual(f.watched,[],'and watches nothing of theirs');
  const fresh=await idle.receiveBitcoin!();
  assert.ok(!addresses.includes(fresh.address),'Receive offers a new address, not an ended one');
  assert.deepEqual(errors,[]);
 }finally{await idle[Symbol.asyncDispose]();}
});

test('a Bitcoin address paid while the wallet was closed is never offered again',async t=>{
 t.mock.timers.enable({apis:['Date'],now:BITCOIN_START});
 const {f,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[],ownerKey=await lightningOwner(f.base);
 t.mock.method(globalThis,'fetch',fetch);
 const one=await exitService(f,journal,error=>errors.push(error));
 const shown=await one.receiveBitcoin!();
 const artifact=(await journal.artifacts(ownerKey,pool))[0]!;
 await one[Symbol.asyncDispose]();
 t.mock.timers.setTime(BITCOIN_START+DAY);
 const renewal=f.contracts.find((c:any)=>c.params.template==='renewal');
 const boarded={...payoutCoin(renewal.script),expiresAt:new Date(BITCOIN_START+6*DAY)};
 let coins:any[]=[boarded];
 f.base.getVtxos=async()=>coins as never;
 f.base.send=async()=>{coins=[{...boarded,isSpent:true,spentBy:'ef'.repeat(32)}];return 'ef'.repeat(32);};
 const two=await exitService(f,journal,error=>errors.push(error));
 await flushTasks();await new Promise(resolve=>setTimeout(resolve,200));await flushTasks();
 assert.equal((await journal.getReceiveState<{paid?:boolean}>(ownerKey,pool,`bitcoin-address:${artifact.id}`))?.paid,true,'the deposit boarded while the wallet was closed is remembered');
 await two[Symbol.asyncDispose]();
 const three=await exitService(f,journal,error=>errors.push(error));
 try{
  await flushTasks();
  assert.notEqual((await three.receiveBitcoin!()).address,shown.address,'a later session offers a new address');
 }finally{await three[Symbol.asyncDispose]();}
});

test('a second tab shows the open Bitcoin address and registers no second one',async t=>{
 const {f,fetch,posts}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const one=await exitService(f,journal,error=>errors.push(error));
 try{
  const row=await one.receiveBitcoin!();
  posts.length=0;
  const two=await exitService(f,journal,error=>errors.push(error));
  try{
   await flushTasks();
   assert.equal((await two.receiveBitcoin!()).address,row.address,'the second tab shows the same address');
   assert.ok(!posts.includes('boarding'),'no second address is registered');
   assert.equal((await journal.artifacts(await lightningOwner(f.base),pool)).length,1);
   assert.deepEqual(errors,[]);
  }finally{await two[Symbol.asyncDispose]();}
 }finally{await one[Symbol.asyncDispose]();}
});

test('Bitcoin receive refuses a different network, address substitution, expired watches and cancelled requests',async t=>{
 const {f,state,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository();
 t.mock.method(globalThis,'fetch',fetch);
 const service=await exitService(f,journal);
 try{
  state.network='bitcoin';await assert.rejects(service.receiveBitcoin!(),/executor runs on/);
  state.network='mutinynet';state.badAddress=true;await assert.rejects(service.receiveBitcoin!(),/derived a different address/);
  state.badAddress=false;state.expired=true;await assert.rejects(service.receiveBitcoin!(),/watch expired/);
  await assert.rejects(service.receiveBitcoin!(AbortSignal.abort()),/abort/i);
  assert.deepEqual(await journal.payouts(await lightningOwner(f.base),pool),[]);
  assert.equal(bitcoinMinimum({fixedSats:99,bps:10}),629);assert.equal(bitcoinMinimum({fixedSats:10,bps:5000}),860);
  assert.throws(()=>bitcoinMinimum({fixedSats:0,bps:10000}),/too little/);
 }finally{await service[Symbol.asyncDispose]();}
});

test('Bitcoin receive shares one address per open request and stops its isolated watch on payment or dismissal',async t=>{
 const {f,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),request=new AbortController();
 t.mock.method(globalThis,'fetch',fetch);
 const observed:string[][]=[];let stopped=0,emit!:(txs:unknown[])=>void;
 Object.assign(f.base,{onchainProvider:{watchAddresses:async(addresses:string[],callback:typeof emit)=>{observed.push(addresses);emit=callback;return ()=>{stopped++;};}}});
 const service=await exitService(f,journal);
 try{
  const [a,b]=await Promise.all([service.receiveBitcoin!(request.signal),service.receiveBitcoin!(request.signal)]);
  assert.equal(a,b);assert.deepEqual(observed,[[a.address]]);
  emit([{vout:[{scriptpubkey_address:BTC,value:9000}]}]);assert.equal(a.received.aborted,false);
  emit([{vout:[{scriptpubkey_address:a.address,value:9000}]}]);assert.equal(a.received.aborted,true);assert.equal(stopped,1);
  const rotated=await service.receiveBitcoin!(request.signal);
  assert.notEqual(rotated.address,a.address);assert.deepEqual(observed,[[a.address],[rotated.address]]);
  request.abort();assert.equal(stopped,2);assert.equal(rotated.received.aborted,false);
  await assert.rejects(service.receiveBitcoin!(request.signal),/abort/i);
 }finally{await service[Symbol.asyncDispose]();}
});

test('the same open Bitcoin request rechecks fees and expiry without registering another address',async t=>{
 const {f,fetch,requests,state}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),request=new AbortController();
 t.mock.method(globalThis,'fetch',fetch);
 state.expiresAt=Math.floor(Date.now()/1000)+600;
 const service=await exitService(f,journal);
 try{
  const open=()=>service.receiveBitcoin!(request.signal);
  const original=await open(),calls=requests.length;
  assert.equal(original.minSats,530);
  const fee={fixedSats:200,bps:0};
  Object.assign(f.wallet,{depositFee:fee});
  const updated=await open();
  assert.equal(updated.address,original.address);assert.equal(updated.received,original.received);
  assert.equal(updated.minSats,730);assert.equal(original.minSats,530);
  Object.assign(f.wallet,{depositFeePaused:fee});
  await assert.rejects(open(),/deposit fee|pool fee/);
  Object.assign(f.wallet,{depositFeePaused:undefined,depositFee:{fixedSats:0,bps:10000}});
  await assert.rejects(open(),/too little/);
  Object.assign(f.wallet,{depositFee:undefined});
  assert.equal(await open(),original);
  t.mock.method(Date,'now',()=>state.expiresAt*1000);
  await assert.rejects(open(),/new Bitcoin address/);
  assert.equal(requests.length,calls);
 }finally{request.abort();await service[Symbol.asyncDispose]();}
});

test('Bitcoin receive drops a cached result when its service is cancelled before delivery',async t=>{
 const {f,fetch}=await bitcoinFixture(),request=new AbortController(),lifetime=new AbortController();
 t.mock.method(globalThis,'fetch',fetch);
 const service=await createPrivateLightning({wallet:f.wallet,companion:f.base,journal:new InMemoryLightningRepository(),repositoryFor:f.repositoryFor,
  clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,signal:lifetime.signal});
 try{
  await service.receiveBitcoin!(request.signal);
  const cached=service.receiveBitcoin!(request.signal);
  lifetime.abort();
  await assert.rejects(cached,/abort/i);
 }finally{request.abort();await service[Symbol.asyncDispose]();}
});

test('Bitcoin receive checks an uncertain forwarding spend against its own script before retrying',async t=>{
 const {f,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),errors:Error[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const service=await exitService(f,journal,e=>errors.push(e));
 try{
  await service.receiveBitcoin!();
  const row=f.contracts.find(c=>c.params.template==='renewal'),coin=payoutCoin(row.script),sends:unknown[]=[];
  f.base.getVtxos=async()=>[coin] as never;
  f.base.send=async(...args)=>{sends.push(args[0]);throw new Error('interrupted');};
  const notify=async()=>{for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:coin.script});await flushTasks();};
  await notify();assert.equal(sends.length,1);assert.equal(errors[0]?.message,'interrupted');
  row.vtxos=[{...coin,isSpent:true}];await notify();assert.equal(sends.length,1);
  assert.deepEqual(f.historyReads.at(-1),[{script:[row.script]},undefined,{maxSyncAgeMs:0,unspentOnly:true,requireSynced:true}]);
  row.vtxos=[coin];await notify();assert.equal(sends.length,2);assert.deepEqual(sends[0],sends[1]);
  const [activity]=await service.getActivityHistory();assert.equal(activity!.intent?.label,'Bitcoin deposit');assert.equal(activity!.settled,false);
 }finally{await service[Symbol.asyncDispose]();}
});

test('the SDK signs the full boarded output with its child key and includes its operator tweak',async t=>{
 const {f,fetch}=await bitcoinFixture(),journal=new InMemoryLightningRepository(),coins:VirtualCoin[]=[],submitted:Transaction[]=[];
 t.mock.method(globalThis,'fetch',fetch);
 const actual=await RealWallet.create({identity:root,walletMode:'hd',settlementConfig:false,
  storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository()},
  arkProvider:{getInfo:async()=>({...operatorInfo,signerPubkey:'02'+hex.encode(server),unilateralExitDelay:144n,boardingExitDelay:144n}),
   submitTx:async(encoded:string)=>{submitted.push(Transaction.fromPSBT(base64.decode(encoded)));throw new Error('test submission stopped');}} as never,
  indexerProvider:{getVtxos:async(query:{scripts:string[]})=>({vtxos:coins.filter(c=>query.scripts.includes(c.script))}),subscribeForScripts:async()=>'sub',getSubscription:async function*(){},unsubscribeForScripts:async()=>{}} as never,
  onchainProvider:{getCoins:async()=>[],getTransactions:async()=>[],getChainTip:async()=>({height:1,time:1}),watchAddresses:async()=>()=>{}} as never});
 try{
  const service=await createPrivateLightning({wallet:f.wallet,companion:actual,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false});
  try{
   const receive=await service.receiveBitcoin!();
   const [artifact]=await journal.artifacts(await lightningOwner(actual),pool),manager=await actual.getContractManager();
   const renewal=(await manager.getContracts()).find(c=>c.type==='executor'&&c.params.template==='renewal')!;
   assert.equal(artifact!.boarding!.address,receive.address);
   coins.push({...payoutCoin(renewal.script),status:{confirmed:true},expiresAt:new Date(Date.now()+604800000)});
   const [coin]=await actual.getVtxos({withRecoverable:false});
   assert.ok(coin?.operatorKeyTweaks?.length);
   await assert.rejects(forwardBitcoin(actual,coin,{script:renewal.script,address:artifact!.address!},journal,await lightningOwner(actual),pool,new AbortController().signal));
   assert.equal(submitted.length,1);
   const tx=submitted[0]!,input=tx.getInput(0);
   assert.equal(tx.inputsLength,1);assert.equal(hex.encode(tx.getOutput(0).script!),artifact!.script);assert.equal(tx.getOutput(0).amount,BigInt(coin.value));
   assert.deepEqual(getArkPsbtFields(tx,0,OperatorKeyTweak),[coin.operatorKeyTweaks]);
   assert.equal(hex.encode(input.tapScriptSig![0]![0].pubKey),renewal.params.owner!.slice(2));
  }finally{await service[Symbol.asyncDispose]();}
 }finally{await actual.dispose();}
});

test('an exit payout reserves a fresh HD key, persists it before the pool is asked, and holds it from the payout scan',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey());
 const service=await exitService(f,journal);
 try{
  const first=await service.exitPayout();
  const [saved,...rest]=await journal.artifacts(ownerKey,pool);
  assert.deepEqual([rest.length,saved?.kind,saved?.address],[0,'exit',first.address]);
  assert.deepEqual(await journal.payouts(ownerKey,pool),[{id:saved!.id,descriptor:saved!.descriptor!,address:saved!.address!,script:saved!.script!}],'durable before any withdrawal is submitted');
  assert.notEqual(first.address,await f.wallet.getAddress(),'never the static funding address deposits arrive at');
  const coin=payoutCoin(saved!.script!);f.base.getVtxos=async()=>[coin] as never;
  for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:coin.script});
  await flushTasks();
  assert.equal(f.shielded.length,0,'a reserved payout is never shielded while its exit runs');
  assert.equal((await first.coin(coin.value))?.txid,coin.txid);
  assert.equal(await first.coin(coin.value+1),undefined,'only a coin of the withdrawn size counts as the payout');
  await first.release({spent:false});await flushTasks();
  assert.equal(f.shielded.length,1,'released unspent, it shields back into the pool like a stranded Lightning payout');
  assert.equal(f.shielded[0]![0].script,coin.script);
  const second=await service.exitPayout();
  assert.notEqual(second.address,first.address,'no two exits share a payout key');
  assert.deepEqual((await journal.artifacts(ownerKey,pool)).map(a=>a.index),[0,1]);
 }finally{await service[Symbol.asyncDispose]();}
});

test('an exit payout keyed to another server is refused before it is saved, watched or held, and a reload never watches it',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey()),body=new Uint8Array(32).fill(7);
 const service=await exitService(f,journal),contracts=f.contracts.length,held=f.live.size;
 try{
  await assert.rejects(service.exitPayout(new ArkAddress(await root.xOnlyPublicKey(),body,'tark').encode()),error=>/another Arkade server/.test((error as Error).message)&&outcomeUnknown(error,true),'a public service method is not marked released');
  const [refused]=await journal.artifacts(ownerKey,pool);
  assert.deepEqual([refused?.kind,refused?.state,refused?.descriptor],['exit','ended',undefined]);
  assert.deepEqual([await journal.payouts(ownerKey,pool),f.contracts.length,f.live.size],[[],contracts,held]);
  const payout=await service.exitPayout(new ArkAddress(server,body,'tark').encode());
  assert.equal((await journal.artifacts(ownerKey,pool))[1]?.address,payout.address);
  await payout.release({spent:true});
 }finally{await service[Symbol.asyncDispose]();}
 const restored=await exitService(f,journal);
 try{await flushTasks();assert.equal(f.contracts.some(c=>c.script===undefined||c.address===undefined),false);assert.deepEqual((await journal.payouts(ownerKey,pool)).length,1);}
 finally{await restored[Symbol.asyncDispose]();}
});

test('a spent exit payout is left alone, while a reload shields an unreleased one back into the pool',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey());
 const service=await exitService(f,journal);
 const payout=await service.exitPayout(),saved=(await journal.artifacts(ownerKey,pool))[0]!;
 await payout.release({spent:true});
 assert.equal(f.shielded.length,0,'a payout the exit spent is never shielded back');
 const stranded=await service.exitPayout(),second=(await journal.artifacts(ownerKey,pool))[1]!;
 assert.notEqual(stranded.address,payout.address);
 const coin=payoutCoin(second.script!);f.base.getVtxos=async()=>[coin] as never;
 await service[Symbol.asyncDispose]();
 assert.equal(f.shielded.length,0,'disposal alone shields nothing');
 const restored=await exitService(f,journal);
 try{
  await flushTasks();
  assert.equal(f.shielded.length,1,'startup re-registers the saved payout and shields it back');
  assert.equal(f.shielded[0]![0].script,coin.script);
 }finally{await restored[Symbol.asyncDispose]();}
});

test('the real onchain rail offboards an exit payout through the payout key the SDK resolves and signs with',async()=>{
 const journal=new InMemoryLightningRepository(),base=companion();
 const artifact=await materializeLightningArtifact(base,await journal.allocateArtifact(owner,pool,'exit'));
 const leaf=deriveDescriptorLeafPubKey(artifact.descriptor!);
 const payoutScript=new DefaultVtxo.Script({pubKey:leaf,serverPubKey:server,csvTimelock:sequenceToTimelock(Number(artifact.csvTimelock))});
 assert.equal(hex.encode(payoutScript.pkScript),artifact.script,'the watched script is the one this descriptor keys');
 // What Wallet.signerForDescriptor delegates to, so InputSignerRouter routes the payout input here.
 assert.deepEqual(await (await resolveDescriptorSigner(artifact.descriptor!,root)).xOnlyPublicKey(),leaf);
 const settled:any[]=[],signer=lightningSigner(base,artifact.descriptor!);
 const signing=Object.assign(companion(),{settle:async(params:any)=>{
  settled.push(params);
  const input=params.inputs[0],tx=new Transaction({allowUnknownOutputs:true});
  tx.addInput({txid:input.txid,index:input.vout,witnessUtxo:{script:payoutScript.pkScript,amount:BigInt(input.value)},tapLeafScript:[payoutScript.forfeit()]});
  tx.addOutput({script:payoutScript.pkScript,amount:params.outputs[0].amount});
  const signed=await signer.sign(tx,[0]);
  assert.deepEqual(signed.getInput(0).tapScriptSig![0]![0].pubKey,leaf,'the payout input carries the payout key signature');
  return 'ef'.repeat(32);
 }});
 const view=await artifactWallet(signing,artifact,async()=>{throw new Error('an exit offboards its payout; it never sends it');},()=>20_041);
 const coin=payoutCoin(artifact.script!);
 const quote=await onchainRail({feeInfo:async()=>YOUNG_FEE}).quote({raw:BTC,amount:20_000,selectedVtxos:[coin] as never},{wallet:view,prefs:{priority:['onchain']}} as never);
 assert.deepEqual([quote.amount,quote.fee,quote.total],[20_000,41,20_041],'the fresh key leaves the exit arithmetic alone');
 assert.equal((await (await quote.send()).settled()).txid,'ef'.repeat(32));
 assert.deepEqual(settled,[{inputs:[coin],outputs:[{address:BTC,amount:20_000n}]}],'only the payout coin, with no change output');
 await assert.rejects(view.send({address:BTC,amount:20_000} as never),/never sends it/);
});

test('a tab opened mid-exit skips the payout from the moment it is published, then shields it once released',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey()),errors:Error[]=[];
 const mine=await exitService(f,journal);
 try{
  const payout=await mine.exitPayout(),saved=(await journal.artifacts(ownerKey,pool))[0]!;
  const coin=payoutCoin(saved.script!);f.base.getVtxos=async()=>[coin] as never;
  // The other tab opens after the payout is published but before this exit has seen the coin.
  const other=await exitService(f,journal,error=>errors.push(error));
  try{
   await flushTasks();
   assert.equal(f.shielded.length,0,'the script reservation holds before coin() takes the outpoint lock');
   assert.equal((await payout.coin(coin.value))?.txid,coin.txid);
   for(const listener of f.receivers)listener({type:'vtxo_received',contractScript:coin.script});
   await flushTasks();
   assert.equal(f.shielded.length,0,'and still holds once the exit owns the coin');
   assert.deepEqual(errors,[],'the other tab skips quietly rather than failing the exit after the pool paid');
  }finally{await other[Symbol.asyncDispose]();}
  await payout.release({spent:false});await flushTasks();
  assert.equal(f.shielded.length,1,'once the exit releases it unspent, the payout shields back into the pool');
  assert.equal(f.shielded[0]![0].script,coin.script);
 }finally{await mine[Symbol.asyncDispose]();}
});

test('a completed exit leaves no payout row in history, while a stranded payout still shows one',async()=>{
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey());
 const service=await exitService(f,journal);
 const rowsOf=async()=>(await service.getActivityHistory()).filter(row=>row.intent?.kind==='lightning-receive');
 try{
  const done=await service.exitPayout(),spent=(await journal.artifacts(ownerKey,pool))[0]!;
  f.contracts.find(c=>c.script===spent.script)!.vtxos=[{...payoutCoin(spent.script!),isSpent:true,spentBy:'ef'.repeat(32)}];
  await done.release({spent:true});
  assert.deepEqual(await rowsOf(),[],'the offboard already spent it, and the SDK history carries that spend');
  const stranded=await service.exitPayout(),unspent=(await journal.artifacts(ownerKey,pool))[1]!;
  f.contracts.find(c=>c.script===unspent.script)!.vtxos=[payoutCoin(unspent.script!)];
  await stranded.release({spent:false});
  const rows=await rowsOf();
  assert.equal(rows.length,1,'a payout still sitting on its key stays visible for recovery');
  assert.deepEqual([rows[0]!.intent?.label,rows[0]!.amount],['On-chain exit payout',20_041]);
 }finally{await service[Symbol.asyncDispose]();}
});

// Four months of daily Lightning address payouts and some finished swaps, plus one swap still open, as a long-lived wallet has them.
const PAYOUTS=120,SWAPS=20;
async function longLivedWallet(sealed:boolean){
 const f=serviceFixture(),journal=new InMemoryLightningRepository(),ownerKey=hex.encode(await root.xOnlyPublicKey()),manager=await f.base.getContractManager(),freshReads:string[]=[];
 const read=manager.getContractsWithVtxos,fail={retire:new Set<string>(),read:new Set<string>()},ended:string[]=[];
 Object.assign(manager,{setContractWatchState:async(target:string,watch:string)=>{if(watch==='retained'&&fail.retire.has(target))throw new Error('write failed');const contract=f.contracts.find(c=>c.script===target);if(contract)contract.watch=watch;},
  getContractsWithVtxos:async(filter?:{script?:string[]},_pageSize?:number,options?:{requireSynced?:boolean})=>{if(filter?.script?.some(script=>fail.read.has(script))){if(options?.requireSynced)throw new Error('sync failed');return read(filter);}freshReads.push(...filter?.script??[]);return read(filter);}});
 const branch=receiveBranch(root.descriptor,{serverPubKey:hex.encode(server),hrp:'tark',exitDelay:{type:'seconds',value:1024}});
 const payout=async(i:number)=>{const row=receiveDestination(branch,i);await manager.createContract({type:'default',watch:'awaiting-funds',script:row.script,address:row.address,params:row.params!,metadata:{signingDescriptor:row.descriptor}});return row;};
 const rows=[];for(let i=0;i<PAYOUTS;i++)rows.push(await payout(i));
 await journal.savePayouts(ownerKey,pool,rows.map(({id,descriptor,address,script})=>({id,descriptor,address,script})));
 for(let i=0;i<=SWAPS;i++){const artifact=await materializeLightningArtifact(f.base,await journal.allocateArtifact(ownerKey,pool,i%2?'send':'receive'));await journal.updateArtifact(ownerKey,pool,i<SWAPS?{...artifact,state:'ended'}:artifact);if(i<SWAPS)ended.push(artifact.script!);}
 const open=()=>createPrivateLightning({wallet:f.wallet,companion:f.base,journal,repositoryFor:f.repositoryFor,clientFactory:f.clientFactory,acquireSession:f.acquireSession,legacyRecovery:false,sealed});
 const polled=()=>f.contracts.filter(contract=>contract.watch!=='retained').map(contract=>contract.script as string);
 return {f,journal,ownerKey,open,polled,rows,payout,freshReads,fail,ended,settle:async(left=PRIVATE_PAYOUT_WINDOW+2)=>{for(let i=0;i<500&&polled().length>left;i++)await new Promise(resolve=>setImmediate(resolve));}};
}

test(`sealed, ${PAYOUTS} Lightning address payouts and ${SWAPS} finished swaps poll only the newest ${PRIVATE_PAYOUT_WINDOW+1} payouts and the open swap: ${3*(PRIVATE_PAYOUT_WINDOW+2)} polling reads a minute, not ${3*(PAYOUTS+SWAPS+1)}`,async t=>{
 const w=await longLivedWallet(true),service=await w.open();
 await w.settle();await service[Symbol.asyncDispose]();
 const polled=w.polled(),newest=w.rows.slice(-(PRIVATE_PAYOUT_WINDOW+1)).map(row=>row.script);
 assert.equal(polled.length,PRIVATE_PAYOUT_WINDOW+2);assert.ok(newest.every(script=>polled.includes(script)),'the current payout and the 8 before it stay watched');
 assert.equal(w.freshReads.length,SWAPS,'each finished swap is read once before it is retained');
 const again=await w.open();await flushTasks();
 assert.deepEqual([w.polled(),w.freshReads.length],[polled,SWAPS],'a retained swap script stays retained across a restart, unread');
 const {id,descriptor,address,script}=await w.payout(PAYOUTS);await again.registerPayouts([{id,descriptor,address,script}]);await again[Symbol.asyncDispose]();
 assert.deepEqual([w.polled().includes(script),w.polled().includes(newest[0]!),w.polled().length],[true,false,PRIVATE_PAYOUT_WINDOW+2],'a new payout pushes the oldest watched one out of the window');
 t.mock.method(Math,'random',()=>0.5);t.mock.timers.enable({apis:['setTimeout']});
 const reads:string[]=[],provider=new IsolatedIndexerProvider('https://indexer.example',undefined,{getVtxos:async({scripts}:{scripts:string[]})=>{reads.push(scripts[0]!);return {vtxos:[]};}} as never,20_000,0),stop=new AbortController();
 provider.getSubscription(await provider.subscribeForScripts(polled),stop.signal);
 for(let ms=0;ms<60_000;ms+=1000){t.mock.timers.tick(1000);for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));}
 stop.abort();
 assert.equal(reads.length,3*(PRIVATE_PAYOUT_WINDOW+2),`${reads.length} sealed reads in a minute`);
});

test(`sealed, two payouts registered at once still leave only the newest ${PRIVATE_PAYOUT_WINDOW+1} watched`,async()=>{
 const w=await longLivedWallet(true),service=await w.open();await w.settle();
 const added=[await w.payout(PAYOUTS),await w.payout(PAYOUTS+1)];
 await Promise.all(added.map(({id,descriptor,address,script})=>service.registerPayouts([{id,descriptor,address,script}])));await service[Symbol.asyncDispose]();
 const polled=w.polled();
 assert.deepEqual([polled.length,polled.includes(w.rows[PAYOUTS-PRIVATE_PAYOUT_WINDOW]!.script),added.every(row=>polled.includes(row.script))],[PRIVATE_PAYOUT_WINDOW+2,false,true]);
});

test('sealed, quotes left unpaid by a closed tab are ended at startup and stop being polled, unless another tab still holds one',async t=>{
 const w=await longLivedWallet(true),now=Date.now(),stale:string[]=[];
 const add=async(state:'quoted'|'allocated',at=now)=>{
  t.mock.method(Date,'now',()=>at);const allocated=await w.journal.allocateArtifact(w.ownerKey,pool,'send');t.mock.restoreAll();
  const artifact={...await materializeLightningArtifact(w.f.base,allocated),state,...state==='quoted'?{quoteId:`q-${allocated.id}`,expiresAt:Math.floor(now/1000)-1}:{}};
  await w.journal.updateArtifact(w.ownerKey,pool,artifact);return artifact;
 };
 for(let i=0;i<5;i++)stale.push((await add('quoted')).id);
 stale.push((await add('allocated',now-11*60_000)).id);
 const held=await add('quoted');w.f.live.add(`shielded-lightning-${w.ownerKey}-${pool}-${held.id}`);
 const service=await w.open();await w.settle(PRIVATE_PAYOUT_WINDOW+3);await service[Symbol.asyncDispose]();
 const states=new Map((await w.journal.artifacts(w.ownerKey,pool)).map(a=>[a.id,a.state+(a.unaccepted?' unaccepted':'')]));
 assert.deepEqual([stale.map(id=>states.get(id)),states.get(held.id)],[stale.map(()=>'ended unaccepted'),'quoted']);
 assert.deepEqual([w.polled().length,w.polled().includes(held.script!)],[PRIVATE_PAYOUT_WINDOW+3,true],'the open swap, a fresh allocation, stays watched as before');
});

test('unsealed, every payout and swap script stays watched, as before',async()=>{
 const w=await longLivedWallet(false),service=await w.open();await flushTasks();await service[Symbol.asyncDispose]();
 assert.deepEqual([w.polled().length,w.freshReads.length],[PAYOUTS+SWAPS+1,0]);
});

test('sealed, a finished swap whose retirement fails holds up none after it, and is tried again',async()=>{
 const w=await longLivedWallet(true);w.fail.retire.add(w.ended[0]!);w.fail.read.add(w.ended[1]!);
 const service=await w.open();await w.settle(PRIVATE_PAYOUT_WINDOW+4);await service[Symbol.asyncDispose]();
 const polled=w.polled();
 assert.ok(polled.includes(w.ended[0]!)&&polled.includes(w.ended[1]!),'the two that failed stay watched, the unsynced one too although its stored rows show no coin');
 assert.equal(polled.length,PRIVATE_PAYOUT_WINDOW+4,'every other finished swap was retired past them');
 w.fail.retire.clear();w.fail.read.clear();
 const again=await w.open();await w.settle();await again[Symbol.asyncDispose]();
 assert.equal(w.polled().length,PRIVATE_PAYOUT_WINDOW+2,'a later pass retires them');
});

// A real SDK ContractManager over a counting indexer, with the first `watched` contracts watched and the rest retained.
async function realManager(count:number,watched:number){
 const reads:string[]=[],outage={on:false},idle=(_id:string,signal:AbortSignal)=>({[Symbol.asyncIterator](){return this;},next:()=>new Promise(resolve=>signal.addEventListener('abort',()=>resolve({done:true,value:undefined}),{once:true}))});
 const indexer={getVtxos:async({scripts}:{scripts?:string[]})=>{if(outage.on)throw new ProviderUnavailableError('indexer request failed');reads.push(...scripts??[]);return {vtxos:[]};},subscribeForScripts:async()=>'sub',unsubscribeForScripts:async()=>{},getSubscription:idle};
 const manager=await ContractManager.create({indexerProvider:indexer as never,contractRepository:new InMemoryContractRepository(),walletRepository:new InMemoryWalletRepository(),vtxoSyncMaxAgeMs:15_000});
 const branch=receiveBranch(root.descriptor,{serverPubKey:hex.encode(server),hrp:'tark',exitDelay:{type:'seconds',value:1024}}),rows=Array.from({length:count},(_,i)=>receiveDestination(branch,i));
 for(const [i,row] of rows.entries()){await manager.createContract({type:'default',watch:'watched',script:row.script,address:row.address,params:row.params!,metadata:{signingDescriptor:row.descriptor}});if(i>=watched)await manager.setContractWatchState(row.script,'retained');}
 await flushTasks();reads.length=0;
 return {manager,reads,rows,outage,dispose:()=>(manager as unknown as {dispose?:()=>Promise<void>}).dispose?.()};
}

test('sealed, the retirer\'s read of one script rejects while the indexer is down, where the SDK alone would answer from its store',async()=>{
 const {manager,reads,rows,outage,dispose}=await realManager(2,2),scope={script:[rows[0]!.script]},options={maxSyncAgeMs:0,unspentOnly:true};
 try{
  assert.equal((await manager.getContractsWithVtxos(scope,undefined,{...options,requireSynced:true})).length,1);assert.deepEqual(reads,scope.script);
  outage.on=true;
  await assert.rejects(manager.getContractsWithVtxos(scope,undefined,{...options,requireSynced:true}),/requires an online contract sync/);
  assert.equal((await manager.getContractsWithVtxos(scope,undefined,options)).length,1);
 }finally{await dispose();}
});

test('sealed, a read of every companion contract syncs only the watched ones and still returns them all',async()=>{
 const {manager,reads,rows,dispose}=await realManager(12,3);
 try{
  assert.equal((await manager.getContractsWithVtxos(undefined,undefined,{maxSyncAgeMs:0})).length,12);
  assert.deepEqual([...new Set(reads)].sort(),rows.slice(0,3).map(row=>row.script).sort(),'the SDK syncs the three watched and reads the nine retained from the store');
  reads.length=0;await manager.getContractsWithVtxos({script:[rows[5]!.script]},undefined,{maxSyncAgeMs:0});
  assert.deepEqual(reads,[rows[5]!.script],'a scoped read is left as asked');
 }finally{await dispose();}
});

test('sealed, a contract whose watch state moves during a full read comes back exactly once',async()=>{
 const {manager,rows,dispose}=await realManager(12,3),read=manager.getContractsWithVtxos.bind(manager);let moved=false;
 // The first inner read lets the other take its snapshot, then moves one contract each way before it reads.
 manager.getContractsWithVtxos=async(...args)=>{if(!moved){moved=true;await new Promise(resolve=>setImmediate(resolve));await manager.setContractWatchState(rows[0]!.script,'retained');await manager.setContractWatchState(rows[5]!.script,'watched');}return read(...args);};
 try{
  const scripts=(await manager.getContractsWithVtxos()).map(row=>row.contract.script);
  assert.ok(moved);assert.deepEqual([...scripts].sort(),rows.map(row=>row.script).sort());
 }finally{await dispose();}
});
