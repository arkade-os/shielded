import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import fs,{cpSync,existsSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {basename,join} from 'node:path';
import {after,test,type TestContext} from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {CSVMultisigTapscript,MultisigTapscript,RestArkProvider,RestEmulatorProvider,RestIndexerProvider,scriptFromTapLeafScript,SingleKey,Transaction,UnknownPacket,VtxoScript} from '@arkade-os/sdk';
import {x25519} from '@noble/curves/ed25519.js';
import {base64,hex} from '@scure/base';
import {randomField} from '../packages/protocol/src/rollup/account.ts';
import {BATCH_SLOTS,CHECKPOINT_EVERY,ROLLUP_DOMAIN} from '../packages/protocol/src/rollup/constants.ts';
import {parseDepositFee} from '../packages/protocol/src/rollup/deposit-fee.ts';
import {viewKeyOf} from '../packages/protocol/src/rollup/disclosure.ts';
import {anchorOf,EpochState} from '../packages/protocol/src/rollup/epoch.ts';
import {chainOnly} from '../packages/protocol/src/rollup/epoch-account.ts';
import {epochPaddingTransfer,epochTransfer} from '../packages/protocol/src/rollup/epoch-circuit.ts';
import type {RollupEpochRecord} from '../packages/protocol/src/rollup/epoch-record.ts';
import {decodeEpochScan,rotatesAt} from '../packages/protocol/src/rollup/epoch-scan.ts';
import {statementOf} from '../packages/protocol/src/rollup/notes.ts';
import {nullifierHint} from '../packages/protocol/src/rollup/scan.ts';
import {rollupAddressOf,rollupRecipientOf} from '../packages/protocol/src/rollup/wallet.ts';
import {buildRollupBatchTx,rollupEpochPoolTree,rollupWitness,type SnarkProof} from '../src/rollup/covenant.ts';
import {openRollupEpochOperator,OWN_FOLLOW_GRACE_MS,ROLLUP_RESEND_GRACE_MS} from '../src/rollup/epoch-operator.ts';
import {openRollupRenewalJournal} from '../src/rollup/renewal-journal.ts';
import {DEFAULT_VM_BINARY,loadRollupEpochLeaves} from '../src/rollup/leaves.ts';
import {EPOCH_KEY_FILES,openRollupService,rollupDepositFeeFromEnv,rollupEpochLenOf,rollupEpochPin,rollupGenesisOf,rollupProvingOf,rollupSpecOf,type RollupService} from '../src/rollup/service.ts';
import {encodeEpochSpend,openSpendStore} from '../src/rollup/spend-store.ts';
import {createRollupTransport} from '../src/rollup/transport.ts';
import {batchStatements,signDeposit} from '../src/shielded/pool.ts';
import {EngineStore} from '../src/storage.ts';
import {stockJournalFingerprint} from '../src/stock/journal.ts';
import type {StockNetworkInfo} from '../src/stock/network.ts';
import {stockCustomerSigned,stockSignedWeights,verifyStockCustomerSignatures,type StockNativeReceipt,type StockWireRequest} from '../src/stock/transport.ts';
import {epochHarness,rejection} from './fixtures/epoch.ts';
import arkInfo from './fixtures/ark-info.json' with {type:'json'};
import {offlineNativeFixture} from './fixtures/native.ts';
import {bakedPool,checkpoint,emulatorKey,EPOCH_POOL_KEYS,epochRecord,exitDelay,hash,keySet,le32,listen,offline,pendingOnDisk,POOL_KEYS,proof,ready,scratch,serverKey,sha,STATUS_KEYS,token,until} from './fixtures/epoch-service.ts';

const {deposit,dummyInput,recovery}=epochHarness(hash);
// rollupEpochPin with the inputs below, as of its introduction: once a genesis-4 pool is live, a move orphans its journal.
const EPOCH_PIN_FINGERPRINT='93a57a93d9a0f81b50838b1cbbdc3d66acbfaab916adca6e07c45a92f221458e';

const epochSpend=(w:{slot:unknown;publicSignals:bigint[]},origin?:number)=>({id:hex.encode(randomBytes(16)),slot:w.slot,publics:w.publicSignals,proof,...(origin!==undefined?{origin}:{})}) as never;
const batchesOf=(service:RollupService,from:number,limit:number)=>service.batches(from,limit).batches as unknown as RollupEpochRecord[];
type ScanPage={from:number;total:number;data:string};
type Stored={id:string;slot:{nullifiers:bigint[]};publics:bigint[]};

test('an epoch service opens an epoch pool, rotates, and lands a recover batch that reads included after a restart',async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-service-');
 const first=await ready(net,directory,keys,'64'),saved=JSON.parse(readFileSync(join(directory,'genesis.json'),'utf8'));
 const leaves=await loadRollupEpochLeaves(DEFAULT_VM_BINARY,join(directory,'spec.json')),pool=rollupEpochPoolTree(hex.decode(serverKey),hex.decode(emulatorKey),leaves,exitDelay);
 assert.deepEqual([saved.version,saved.epochLen],[2,64]);
 assert.equal(VtxoScript.decode(pool.tree.encode()).leaves.length,6);
 assert.deepEqual([net.sent[0]!.script,first.status().pool!.script],[hex.encode(pool.tree.pkScript),hex.encode(pool.tree.pkScript)],'the head funds the six-leaf tree the operator spends');
 assert.deepEqual([...net.sent[0]!.payload],[...le32(EpochState.genesis(hash,64).commitment()),...le32(0n),...le32(0n)]);
 first.close();
 // 63 batches straight through the operator, opened with the pin the service must have used, or its journal would refuse.
 const operator=await openRollupEpochOperator({directory:join(directory,'operator'),epochLen:64,genesis:saved.archive,leaves,token,serverKey:hex.decode(serverKey),emulatorKey:hex.decode(emulatorKey),exitDelay,checkpoint,hash,
  pin:rollupEpochPin({leaves,manifest:readFileSync(join(directory,'keys','manifest.json')),checkpoint:checkpoint.script,genesisTxid:saved.txid,serverKey,emulatorKey}),
  clientKey:{spend:{},join:{},recover:{}},prover:{spend:{prove:async()=>proof},join:{prove:async()=>proof},recover:{prove:async()=>proof}},transport:net.transport,signDeposits:async()=>undefined,verify:async()=>true,batchWaitMs:0});
 after(()=>operator.close());
 for(let n=0;n<63;n++){
  await operator.submit(epochSpend(deposit(operator.state,0n)));
  operator.addPadding(Array.from({length:BATCH_SLOTS-1},()=>({...epochSpend(deposit(operator.state,0n)) as object,receivedAt:Infinity}) as never));
  assert.ok('txid' in (await operator.tick())!);
 }
 const mirror=operator.state;operator.close();
 const service=await ready(net,directory,keys);
 const opened=service.status().pool!.root,follow=(from:number,count:number)=>{for(const r of batchesOf(service,from,count))mirror.applyFromChain(r.kind,r.slots.map(s=>s.nullifiers.map(BigInt)),BigInt(r.noteBlockRoot));};
 assert.deepEqual([service.status().pool!.batches,opened],[63,String(mirror.latestRoot())]);
 // Batch 63 closes epoch 0, leaving pads that open against epoch -1's root; the rotating batch 64 needs pads proved against epoch 0's.
 await service.submit(epochSpend(deposit(mirror,0n)));
 await until('batch 63 lands',()=>service.status().pool!.batches===64,net);
 follow(63,1);
 assert.equal(mirror.rotatesNext(),true);
 await service.submit(epochSpend(deposit(mirror,0n)));
 await until('the rotating spend batch lands',()=>service.status().pool!.batches===65,net);
 follow(64,1);
 assert.deepEqual([mirror.epoch,mirror.archive.has(-1)],[1,true],'batch 64 rotated');
 const recover=epochSpend(recovery(mirror,-1,dummyInput()),-1);await service.submit(recover);
 await until('the recover batch lands',()=>service.status().pool!.batches===66,net);
 const [r63,r64,r65]=batchesOf(service,63,3);
 assert.deepEqual([r63!.kind,r64!.kind,r65!.kind,r65!.slots.length,r65!.slots[0]!.origin],['spend','spend','recover',1,-1]);
 for(const s of r64!.slots)assert.equal(s.anchor,String(anchorOf(hash,mirror.prevNoteRoot,BigInt(s.rCur!.root))),'every slot of the rotating batch opens against epoch 0\'s final root');
 const recoverTx=net.landed.at(-1)!;
 assert.deepEqual(scriptFromTapLeafScript(recoverTx.getInput(0).tapLeafScript![0]!),pool.batchRecover,'the recover batch spends the head through the recover leaf');
 assert.ok(net.proved.includes('epoch-batch-recover')&&net.proved.includes('epoch-batch-spend'));
 assert.ok(net.proved.includes('epoch-spend'),'a spend batch proves its padding with the epoch spend circuit');
 follow(65,1);
 assert.equal(service.status().pool!.root,String(mirror.latestRoot()));
 assert.notEqual(service.status().pool!.root,opened);
 assert.deepEqual(service.spend((recover as {id:string}).id),{status:'included',batch:65,txid:recoverTx.id});
 const request=await listen(service);
 assert.equal((await request('/api/rollup/checkpoints/64')).status,404,'past a rotation, a global checkpoint would be wrong');
 await t.test('an epoch pool serves /scan, and its page decodes to the batches it served',async()=>{
  const answer=await request('/api/rollup/scan?from=0'),page=await answer.json() as ScanPage;
  assert.deepEqual([answer.status,answer.headers.get('cache-control'),page.from,page.total],[200,'no-store',0,66]);
  const entries=decodeEpochScan(base64.decode(page.data),0,64),served=batchesOf(service,0,66);
  assert.deepEqual(entries.map(e=>[e.batch,e.epoch,e.blockInEpoch,e.rotated]),served.map((_,n)=>[n,n<64?0:1,n%64,n===64]));
  assert.deepEqual(entries.map(e=>[e.kind,e.txid,e.at,e.root]),served.map(r=>[r.kind,r.txid,r.at,BigInt(r.noteBlockRoot)]));
  assert.deepEqual(entries.map(e=>e.slots.map(s=>s.nullifiers)),served.map(r=>r.slots.map(s=>s.nullifiers.map(nf=>nullifierHint(BigInt(nf))))));
  assert.deepEqual(entries.slice(64).map(e=>[e.kind,e.slots.length]),[['spend',BATCH_SLOTS],['recover',1]]);
  const tail=await (await request('/api/rollup/scan?from=64&limit=2')).json() as ScanPage;
  assert.deepEqual([tail.from,tail.total,decodeEpochScan(base64.decode(tail.data),tail.from,64)],[64,66,entries.slice(64)]);
 });
 await t.test('a recorded block root that the live note tree does not hold is refused, not served',()=>{
  const path=join(directory,'operator','batches','65.json'),original=readFileSync(path,'utf8'),record=JSON.parse(original) as RollupEpochRecord;
  writeFileSync(path,JSON.stringify({...record,noteBlockRoot:String(BigInt(record.noteBlockRoot)+1n)}));
  try{
   assert.throws(()=>service.scan(64,2),/live note tree/);
   assert.equal(service.scan(0,64).total,66,'a closed epoch has no live tree to differ from');
  }finally{writeFileSync(path,original);}
  assert.equal(service.scan(64,2).total,66);
 });
 const beforeRestart=service.scan(0,66);
 service.close();
 // Restore skips a record with no spend body, which leaves it to the sweep.
 pendingOnDisk(directory,recover);
 openSpendStore(join(directory,'spends')).save({id:'swept',status:'pending',nullifier:String((recover as Stored).slot.nullifiers[0]),at:Date.now()});
 const reopened=await ready(net,directory,keys);
 assert.deepEqual(reopened.scan(0,66),beforeRestart,'a replayed state passes the live-tree check and serves the same page');
 assert.deepEqual(reopened.spend((recover as Stored).id),{status:'included',batch:65,txid:recoverTx.id},'restore reads the recovered set, and the batch that carried the slot');
 await until('the sweep settles the record restore skipped',()=>reopened.spend('swept')?.status!=='pending',net);
 assert.deepEqual(reopened.spend('swept'),{status:'included'},'so does the sweep');
});

test('a live pool names its opening on /status and on a 404 for a spend id, the same on every read, and a new one once reopened',async()=>{
 const net=offline(),directory=scratch('rollup-epoch-opening-'),service=await ready(net,directory,keySet('epoch'),'64'),request=await listen(service);
 const read=async()=>{const status=await (await request('/api/rollup/status')).json(),missing=await request('/api/rollup/spends/'+'ab'.repeat(16));return [status.pool?.instance,missing.status,(await missing.json()).instance];};
 const [first,second]=[await read(),await read()],opening=first[0];
 assert.match(String(opening),/^[0-9a-f]{16}$/);
 assert.deepEqual([first,second],[[opening,404,opening],[opening,404,opening]]);
 service.close();
 const again=await reopen(net,directory),status=await (await (await listen(again))('/api/rollup/status')).json();
 assert.match(String(status.pool.instance),/^[0-9a-f]{16}$/);assert.notEqual(status.pool.instance,opening,'every opening draws its own');
});

test('a pool that is not open yet names no opening',async()=>{
 const net=offline(),service=await net.open(scratch('rollup-epoch-unopened-'),keySet('epoch'),'64'),request=await listen(service);
 try{
  const status=await (await request('/api/rollup/status')).json(),missing=await request('/api/rollup/spends/'+'ab'.repeat(16));
  assert.deepEqual([status.pool?.instance,missing.status,'instance' in await missing.json()],[undefined,503,false]);
 }finally{service.close();}
});

test('the epoch pool serves an empty /scan, and still refuses /checkpoints rather than serving a wrong frontier',async()=>{
 const net=offline(),service=await ready(net,scratch('rollup-epoch-http-'),keySet('epoch'),'64'),request=await listen(service);
 assert.deepEqual(await (await request('/api/rollup/scan?from=0')).json(),{from:0,total:0,data:''});
 assert.equal((await request('/api/rollup/checkpoints/64')).status,404);
 assert.deepEqual(await (await request('/api/rollup/times')).json(),{every:CHECKPOINT_EVERY,at:[]});
 assert.deepEqual(await (await request('/api/rollup/batches')).json(),{from:0,total:0,batches:[]});
 const status=await (await request('/api/rollup/status')).json();
 assert.deepEqual([Object.keys(status).sort(),Object.keys(status.pool).sort()],[STATUS_KEYS,[...POOL_KEYS,...EPOCH_POOL_KEYS].sort()],'a classic pool\'s keys, and the epoch fields beside them');
 assert.equal(status.pool.root,String(EpochState.genesis(hash,64).latestRoot()));
 assert.deepEqual([status.pool.epoch,status.pool.batchesInEpoch,status.pool.prevNoteRoot,status.pool.erCount,status.pool.rsCount,status.pool.nullifiers],[0,0,status.pool.root,0,1,1],'the empty epoch 0, whose previous root is its own');
});

test('epoch padding is proved against the root the next batch opens against',async()=>{
 const state=EpochState.genesis(hash,2),self=rollupRecipientOf(hash,randomField(),randomField(),x25519.utils.randomSecretKey());
 const pads=(rPrev:bigint,width:1|2)=>Promise.all(Array.from({length:BATCH_SLOTS},()=>epochPaddingTransfer(hash,{rPrev,rCur:{epoch:state.epoch,root:state.latestRoot()},self,width})));
 for(let n=0;n<2;n++)state.apply('spend',(await pads(state.nextAnchorRoot(),1)).map(p=>p.slot));
 assert.equal(state.rotatesNext(),true);
 const stale=await pads(state.prevNoteRoot,1),fresh=await pads(state.nextAnchorRoot(),1);
 assert.throws(()=>state.clone().apply('spend',stale.map(p=>p.slot)),rejection('stale-anchor'));
 for(const p of fresh){
  assert.equal(p.witness.publicSignals[0],statementOf(hash,{domain:ROLLUP_DOMAIN,...p.slot,root:p.slot.anchor}),'the proof states the slot the batch reads');
  assert.deepEqual([p.witness.input.rPrev,p.witness.input.rCur,p.witness.input.sel,'root' in p.witness.input],[state.nextAnchorRoot(),state.latestRoot(),0n,false]);
 }
 state.apply('spend',fresh.map(p=>p.slot));
 assert.equal(state.epoch,1);
 const joins=await pads(state.nextAnchorRoot(),2);
 assert.deepEqual(joins[0]!.witness.input.sel,[0n,0n]);
 state.apply('join',joins.map(p=>p.slot));
});

test('an idle pool proves nothing, and a batch proves the padding it needs itself',async()=>{
 const net=offline(),service=await ready(net,scratch('rollup-epoch-idle-'),keySet('epoch'),'64');
 await new Promise(r=>setTimeout(r,3000));
 assert.deepEqual([net.proved,service.status().pool!.padding],[[],0],'nothing is proved and nothing is in stock while nobody pays');
 await service.submit(epochSpend(deposit(anchors(service),0n)));
 await until('the batch lands',()=>service.status().pool!.batches===1,net);
 assert.deepEqual([net.proved.filter(c=>c==='epoch-spend').length,net.proved.filter(c=>c==='epoch-batch-spend').length],[BATCH_SLOTS-1,1],'nine padding proofs and one batch proof');
 assert.deepEqual([service.status().pool!.padding,batchesOf(service,0,1)[0]!.slots.length],[0,BATCH_SLOTS]);
});

test('a pool computes one spend and one batch witness at its opening, and proves nothing',async()=>{
 const net=offline(),warmed:string[]=[],inputs:unknown[]=[];
 const prover=(a:{zkey:string})=>({...net.providers.prover(a),warm:async(input:Record<string,unknown>)=>{warmed.push(basename(a.zkey,'.zkey'));inputs.push(input);}});
 const service=await ready(net,scratch('rollup-epoch-warm-'),keySet('epoch'),'64',{providers:{...net.providers,prover}});
 await until('both warm-ups are done',()=>warmed.length===2,net);
 assert.deepEqual([warmed.sort(),net.proved,service.status().pool!.batches],[['epoch-batch-spend','epoch-spend'],[],0]);
 assert.deepEqual(inputs.map(i=>typeof i),['object','object'],'each warm-up was handed a circuit input');
});

test('a warm-up that fails is reported once and the pool still lands its first batch',async()=>{
 const net=offline();
 const prover=(a:{zkey:string})=>({...net.providers.prover(a),warm:async()=>{throw new Error('the circuit file is unreadable');}});
 const service=await ready(net,scratch('rollup-epoch-warm-fail-'),keySet('epoch'),'64',{providers:{...net.providers,prover}});
 await until('the warm-up is reported',()=>net.logs.some(line=>line.startsWith('warm-up: ')),net);
 await service.submit(epochSpend(deposit(anchors(service),0n)));
 await until('the batch lands',()=>service.status().pool!.batches===1,net);
 assert.equal(net.logs.filter(line=>line.startsWith('warm-up: ')).length,1);
});

test('a warm-up that fails after the pool closed is not reported',async()=>{
 const net=offline(),fails:((error:Error)=>void)[]=[];
 const prover=(a:{zkey:string})=>({...net.providers.prover(a),warm:()=>new Promise<void>((_,reject)=>{fails.push(reject);})});
 const service=await ready(net,scratch('rollup-epoch-warm-closed-'),keySet('epoch'),'64',{providers:{...net.providers,prover}});
 await until('a warm-up runs',()=>fails.length>0,net);
 service.close();for(const fail of fails)fail(new Error('the program was ended'));await new Promise(resolve=>setTimeout(resolve,200));
 assert.deepEqual(net.logs.filter(line=>line.startsWith('warm-up: ')),[]);
});

test('the stall across a rotation is measured and the pool resumes',async t=>{
 const {net,service}=await bakedPool({epochLen:64,batches:63,record:epochRecord(64)}),pool=()=>service.status().pool!;
 const spend=()=>{const p=pool(),view={epoch:p.epoch,latestRoot:()=>BigInt(p.root),nextAnchorRoot:()=>BigInt(rotatesAt(p.batches,64)?p.root:p.prevNoteRoot!)};return epochSpend(deposit(view as unknown as EpochState,0n));};
 net.delay(100);
 await Promise.all(Array.from({length:BATCH_SLOTS},()=>service.submit(spend())));
 await until('the last batch of epoch 0 lands',()=>pool().batches===64,net);
 const final=BigInt(pool().root);
 await service.submit(spend());
 await until('the first batch of epoch 1 lands',()=>pool().batches===65,net);
 const [last,first]=batchesOf(service,63,2);
 t.diagnostic(`rotation stall ${first!.at!-last!.at!} ms with 100 ms stub proofs`);
 assert.equal(last!.slots.some(s=>s.ciphertext),false,'the last batch of the epoch took no padding');
 assert.deepEqual([pool().epoch,pool().batchesInEpoch],[1,1]);
 for(const s of first!.slots)assert.equal(s.anchor,String(anchorOf(hash,final,BigInt(s.rCur!.root))),'every slot opens against epoch 0\'s final root');
});

test('a renewal stays on disk while the indexer cannot find its prior head',async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-missing-');
 (await ready(net,directory,keys,'64')).close();
 const {archive:{head:{txid,vout}}}=JSON.parse(readFileSync(join(directory,'genesis.json'),'utf8'));
 const renewal=join(directory,'renewal.json'),pending=JSON.stringify({intentId:'intent-42',head:{txid,vout}});
 writeFileSync(renewal,pending);
 const read=net.indexer.getVtxos;
 net.indexer.getVtxos=async q=>q.outpoints?.some(p=>p.txid===txid&&p.vout===vout)?{vtxos:[]}:read(q);
 const service=await ready(net,directory,keys);
 t.after(()=>service.close());
 await until('the head is missing',()=>net.logs.includes('renewal: The pending renewal head is not indexed yet.'),net);
 assert.equal(readFileSync(renewal,'utf8'),pending);
 assert.equal(service.status().pool!.batches,0);
});

test('a fresh batch keeps its queued spend until the indexer reports the current head',async t=>{
 const net=offline(),directory=scratch('rollup-epoch-unindexed-');
 const service=await ready(net,directory,keySet('epoch'),64);
 t.after(()=>service.close());
 const {txid,vout}=service.status().pool!.head,read=net.indexer.getVtxos;
 let missing=true;
 net.indexer.getVtxos=async q=>missing&&q.outpoints?.some(p=>p.txid===txid&&p.vout===vout)?{vtxos:[]}:read(q);
 const network={arkUrl:'http://ark.test',emulatorUrl:'http://emulator.test'} as StockNetworkInfo;
 net.transport.spentBy=createRollupTransport(network,{indexer:net.providers.indexer}).spentBy;
 const spend=epochSpend(deposit(anchors(service),0n)),{id}=spend as {id:string};
 await service.submit(spend);
 await until('the current head is missing',()=>net.logs.includes('The pool head is not indexed yet.')||net.landed.length>0,net);
 assert(!existsSync(join(directory,'renewal.json')));
 assert.equal(service.spend(id)?.status,'pending');
 assert.equal(net.proved.length,0);
 assert.equal(net.landed.length,0);
 missing=false;
 await until('the original spend lands',()=>service.spend(id)?.status==='included',net);
 assert.equal(net.landed.length,1);
});

test('a queued batch waits for renewal recovery before using the archived head',async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-fenced-');
 (await ready(net,directory,keys,'64')).close();
 const {archive:{head:{txid,vout}}}=JSON.parse(readFileSync(join(directory,'genesis.json'),'utf8'));
 const renewal=join(directory,'renewal.json');
 writeFileSync(renewal,JSON.stringify({intentId:'intent-42',head:{txid,vout},flushed:true}));
 let missing=true;
 const read=net.indexer.getVtxos;
 net.indexer.getVtxos=async q=>missing&&q.outpoints?.some(p=>p.txid===txid&&p.vout===vout)?{vtxos:[]}:read(q);
 const service=await ready(net,directory,keys);
 t.after(()=>service.close());
 await until('the head is missing',()=>net.logs.includes('renewal: The pending renewal head is not indexed yet.'),net);
 const spend=epochSpend(deposit(anchors(service),0n)),{id}=spend as {id:string};
 await service.submit(spend);
 await until('the queued batch waits for the renewal',()=>net.logs.includes('A pending renewal must be resolved before another batch can start.')||service.status().pool!.batches>0,net);
 assert.equal(service.status().pool!.batches,0);
 assert.equal(service.spend(id)?.status,'pending');
 assert.equal(existsSync(renewal),true);
 assert.equal(net.proved.length,0);
 missing=false;
 await until('the queued spend is included after recovery',()=>service.spend(id)?.status==='included',net);
 assert.equal(existsSync(renewal),false);
 assert.equal(service.status().pool!.batches,1);
});

function shortFlush(t:TestContext){
 const delay=globalThis.setTimeout;
 t.mock.method(globalThis,'setTimeout',(fn:()=>void,ms:number,...args:unknown[])=>delay(fn,ms===180_000?0:ms,...args));
}

test('a flush timeout retains the intent for a matching batch after restart',async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-absent-'),path=join(directory,'renewal.json');
 const first=await ready(net,directory,keys,64),{txid,vout}=first.status().pool!.head;
 first.close();
 const intentId='queued',pending=JSON.stringify({intentId,head:{txid,vout},reserves:[]});
 writeFileSync(path,pending);
 const confirmed:string[]=[];
 let available=false;
 shortFlush(t);
 const registration=t.mock.method(RestArkProvider.prototype,'registerIntent',async()=>assert.fail('renewal is not due'));
 t.mock.method(RestArkProvider.prototype,'confirmRegistration',async(id:string)=>{confirmed.push(id);});
 t.mock.method(RestArkProvider.prototype,'getEventStream',async function*(signal:AbortSignal){
  if(!available){
   yield {type:'batch_started',id:'other',intentIdHashes:[sha('other')]};
   await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
   return;
  }
  yield {type:'batch_started',id:'ours',intentIdHashes:[sha(intentId)]};
  yield {type:'batch_failed',id:'ours',reason:'nonce collection timed out'};
 });
 const service=await ready(net,directory,keys);
 await until('the wait ends without a matching batch',()=>!existsSync(path)||net.logs.some(m=>m.includes('renewal: No matching batch')),net);
 service.close();
 assert.equal(registration.mock.callCount(),0);
 assert.deepEqual(confirmed,[]);
 assert.equal(existsSync(path),true);
 assert.equal(readFileSync(path,'utf8'),pending);
 available=true;
 const reopened=await ready(net,directory,keys);
 t.after(()=>reopened.close());
 await until('the original intent is cleared after the matching batch fails',()=>!existsSync(path),net);
 assert.deepEqual(confirmed,[intentId]);
 assert.equal(reopened.status().pool!.head.txid,txid);
});

test('a confirmed flush survives a missing index row and restart without waiting for another round',async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-flushed-');
 (await ready(net,directory,keys,'64')).close();
 const {archive:{head:{txid,vout}}}=JSON.parse(readFileSync(join(directory,'genesis.json'),'utf8'));
 const renewal=join(directory,'renewal.json'),intentId='intent-42',head={txid,vout},reserves:string[]=[];
 writeFileSync(renewal,JSON.stringify({intentId,head,reserves}));
 let streams=0,missing=false;
 const read=net.indexer.getVtxos;
 net.indexer.getVtxos=async q=>missing&&q.outpoints?.some(p=>p.txid===txid&&p.vout===vout)?{vtxos:[]}:read(q);
 t.mock.method(RestArkProvider.prototype,'confirmRegistration',async(id:string)=>{assert.equal(id,intentId);});
 t.mock.method(RestArkProvider.prototype,'getEventStream',async function*(){
  streams++;
  yield {type:'batch_started',id:'ours',intentIdHashes:[sha(intentId)]};
  missing=streams===1;
  yield {type:'batch_failed',id:'ours',reason:'nonce collection timed out'};
 });
 const service=await ready(net,directory,keys);
 await until('the post-flush lookup is incomplete',()=>net.logs.includes('renewal: The pending renewal head is not indexed yet.'),net);
 service.close();
 assert.equal(existsSync(renewal),true);
 missing=false;
 const reopened=await ready(net,directory,keys);
 t.after(()=>reopened.close());
 await until('the prior head is indexed again',()=>!existsSync(renewal),net);
 assert.equal(streams,1);
 assert.equal(reopened.status().pool!.head.txid,txid);
});

for(const intentId of [null,'   '])test('recovery retains an unusable intent ID without opening a stream: '+JSON.stringify(intentId),async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-id-'),path=join(directory,'renewal.json');
 const first=await ready(net,directory,keys,64),{txid,vout}=first.status().pool!.head;
 first.close();
 const pending=JSON.stringify({intentId,head:{txid,vout}});
 writeFileSync(path,pending);
 let streams=0;
 t.mock.method(RestArkProvider.prototype,'getEventStream',async function*(){streams++;});
 const service=await ready(net,directory,keys);
 t.after(()=>service.close());
 await until('invalid intent ID diagnosed',()=>streams>0||net.logs.includes('renewal: Invalid pending renewal intent ID.'),net);
 assert.equal(streams,0);
 assert.equal(readFileSync(path,'utf8'),pending);
});

for(const prior of ['different output','invalid output'])test('recovery checks the archived outpoint before lookup: '+prior,async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-prior-'),path=join(directory,'renewal.json');
 const first=await ready(net,directory,keys,64),{txid,vout}=first.status().pool!.head;
 first.close();
 const invalid=prior==='invalid output',pending=JSON.stringify({intentId:'prior',head:{txid,vout:invalid?String(vout):vout+1}});
 writeFileSync(path,pending);
 let obsolete=0;
 const read=net.indexer.getVtxos;
 net.indexer.getVtxos=async q=>{
  if(q.outpoints?.some(p=>p.txid===txid&&p.vout!==vout)){obsolete++;throw new Error('obsolete outpoint');}
  return read(q);
 };
 const service=await ready(net,directory,keys);
 t.after(()=>service.close());
 await nextTurn();
 assert.equal(obsolete,0);
 if(invalid)assert(net.logs.includes('renewal: Invalid pending renewal outpoint.'));
 assert.equal(existsSync(path)&&readFileSync(path,'utf8'),invalid?pending:false);
});

for(const late of ['flush','lookup'])test('a late '+late+' cannot replace or remove the next operator’s renewal',async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-handoff-'),path=join(directory,'renewal.json');
 const first=await ready(net,directory,keys,64),{txid,vout}=first.status().pool!.head,head={txid,vout};
 first.close();
 writeFileSync(path,JSON.stringify({intentId:'prior',head,flushed:late==='lookup'}));
 let reached=false,offlineAfterFlush=false,release=()=>{};
 const gate=new Promise<void>(resolve=>{release=resolve;});
 t.after(()=>release());
 const read=net.indexer.getVtxos;
 net.indexer.getVtxos=async q=>{
  if(offlineAfterFlush)throw new Error('the post-flush lookup failed');
  if(late==='lookup'&&!reached&&q.outpoints?.some(p=>p.txid===txid&&p.vout===vout)){reached=true;await gate;}
  return read(q);
 };
 t.mock.method(RestArkProvider.prototype,'confirmRegistration',async(id:string)=>assert.equal(id,'prior'));
 t.mock.method(RestArkProvider.prototype,'getEventStream',async function*(){
  yield {type:'batch_started',id:'ours',intentIdHashes:[sha('prior')]};
  if(!reached){reached=true;await gate;}
  yield {type:'batch_failed',id:'ours',reason:'timeout'};
 });
 const old=await ready(net,directory,keys);
 await until('first recovery is waiting',()=>reached,net);
 old.close();
 const current=await ready(net,directory,keys);
 t.after(()=>current.close());
 await until('new operator settled the prior renewal',()=>!existsSync(path),net);
 await nextTurn();
 const next=JSON.stringify({intentId:'next',head,reserves:[]});
 writeFileSync(path,next,{flag:'wx'});
 offlineAfterFlush=late==='flush';
 release();await nextTurn();
 assert.equal(existsSync(path)&&readFileSync(path,'utf8'),next);
});

function activeRenewal(t:TestContext,net:ReturnType<typeof offline>){
 const wallet=net.providers.wallet;
 net.providers.wallet=async()=>Object.assign(await wallet(),{coins:[]});
 t.mock.method(RestIndexerProvider.prototype,'getVtxos',net.indexer.getVtxos);
 t.mock.method(RestIndexerProvider.prototype,'getVirtualTxs',net.indexer.getVirtualTxs);
 t.mock.method(RestArkProvider.prototype,'getInfo',async()=>arkInfo);
 t.mock.method(RestEmulatorProvider.prototype,'submitIntent',async({proof}:{proof:string})=>proof);
}

function retryRows(t:TestContext){
 const directory=scratch('rollup-epoch-retry-rows-'),path=join(directory,'renewal.json'),arkUrl='http://ark.test';
 const indexer=new RestIndexerProvider(arkUrl),txid='ab'.repeat(32),owner=new AbortController();
 const head={txid,vout:0,value:1000,sourceTxHex:''},coin=(vout:number)=>({...head,vout,value:330,amount:'1'});
 const reserves={a:coin(1),b:coin(2),c:coin(3)},calls:unknown[]=[];
 const all=[head,...Object.values(reserves)].map(c=>({...c,isSpent:false,expiresAt:new Date(Date.now()+1000)}));
 let rows=all;
 shortFlush(t);
 t.mock.method(RestArkProvider.prototype,'getEventStream',async function*(signal:AbortSignal){
  await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
 });
 t.mock.method(indexer,'getVtxos',async({outpoints}:{outpoints:unknown[]})=>({vtxos:outpoints.length===1?[all[0]]:rows}));
 const journal=openRollupRenewalJournal({directory,signal:owner.signal,token,pool:{pkScript:new Uint8Array()},arkUrl,indexer,
  archive:()=>({version:1,head,reserves,batches:0}),log:()=>{},relocate:async()=>assert.fail('unexpected relocation'),
  renewal:{beforeMs:60_000,run:async request=>{calls.push(request.reserves);throw new Error('registration refused');}}});
 const blocked=async(ids:unknown,reason:RegExp)=>{
  const pending=JSON.stringify({intentId:'prior',head:{txid,vout:0},reserves:ids},null,2);
  writeFileSync(path,pending);
  await assert.rejects(journal.settle(),reason);
  assert.equal(readFileSync(path,'utf8'),pending);
 };
 return {all,calls,blocked,show:(visible:typeof all)=>{rows=visible;}};
}

test('a due retry requires live inputs and preserves the exact saved reserve order',async t=>{
 const {all,calls,blocked,show}=retryRows(t);
 for(const ids of [null,[],['a','a'],['unknown'],['constructor'],[1],'a'])await blocked(ids,/Invalid pending renewal reserves/);
 for(const rows of [all.slice(0,3),[...all,all[0]],[...all.slice(0,3),all[0]],all.map(c=>({...c,isSpent:c.vout===1}))]){
  show(rows);
  await blocked(['c','a'],/live pool inputs|not indexed/);
 }
 assert.deepEqual(calls,[]);
 show(all);
 await blocked(['c','a'],/registration refused/);
 await blocked(undefined,/registration refused/);
 assert.deepEqual(calls,[['c','a'],['a','b','c']]);
});

test('a due retry tolerates a missing unrelated reserve but still needs a known pool expiry',async t=>{
 const {all,calls,blocked,show}=retryRows(t);
 const chunk=all.filter(c=>c.vout!==2),later=chunk.map(c=>({...c,expiresAt:new Date(Date.now()+86400_000)}));
 show(chunk);
 await blocked(undefined,/live pool inputs|not indexed/);
 await blocked(['c','a'],/registration refused/);
 show(chunk.slice(1));
 await blocked(['c','a'],/not indexed/);
 show(later);
 await blocked(['c','a'],/No matching batch/);
 show([...later,{...all[2]!,txid:'de'.repeat(32)}]);
 await blocked(['c','a'],/live pool inputs|not indexed/);
 show([...later,all[2]!]);
 await blocked(['c','a'],/registration refused/);
 assert.deepEqual(calls,[['c','a'],['c','a']]);
});

for(const outcome of ['reserved','released','handoff','empty ID','same ID'])test('a due renewal retries after an unobserved failure: '+outcome,async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-retry-'),path=join(directory,'renewal.json');
 const first=await ready(net,directory,keys,64),{txid,vout}=first.status().pool!.head;
 first.close();
 const head={txid,vout},pending=JSON.stringify({intentId:'prior',head,reserves:[]});
 writeFileSync(path,pending);
 activeRenewal(t,net);shortFlush(t);
 let attempts=0,release=()=>{},accepted=false,reopened=false;
 const gate=new Promise<void>(resolve=>{release=resolve;}),confirmed:string[]=[];
 t.after(()=>release());
 t.mock.method(RestArkProvider.prototype,'registerIntent',async()=>{
  attempts++;await gate;
  if(outcome==='reserved')throw new Error('head still claimed');
  if(outcome==='same ID')return 'prior';
  if(outcome==='empty ID')return ' ';
  accepted=true;return 'replacement';
 });
 t.mock.method(RestArkProvider.prototype,'confirmRegistration',async(id:string)=>{confirmed.push(id);});
 t.mock.method(RestArkProvider.prototype,'getEventStream',async function*(signal:AbortSignal){
  if(!reopened){
   await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
   return;
  }
  yield {type:'batch_started',id:'retry',intentIdHashes:[sha('replacement')]};
  yield {type:'batch_failed',id:'retry',reason:'nonce collection timed out'};
 });
 const service=await ready(net,directory,keys,64,{renewBeforeMs:90*86400_000});
 t.after(()=>service.close());
 await until('an attempt on the same head',()=>attempts>0||net.logs.some(m=>m.includes('renewal: No matching batch')),net);
 assert.equal(attempts,1);
 assert.equal(readFileSync(path,'utf8'),pending);
 if(outcome==='handoff'){
  service.close();
  const successor=JSON.stringify({intentId:'next-owner',head});
  writeFileSync(path,successor);
  release();await nextTurn();
  assert.equal(accepted,true);
  assert.equal(readFileSync(path,'utf8'),successor);
  return;
 }
 release();await nextTurn();
 if(outcome!=='released'){
  assert(net.logs.some(m=>m.includes(outcome==='reserved'?'head still claimed':'Invalid renewal intent ID')),net.logs.slice(-4).join(' | '));
  assert.equal(readFileSync(path,'utf8'),pending);
  return;
 }
 assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),{intentId:'replacement',head,reserves:[]});
 service.close();reopened=true;
 const current=await ready(net,directory,keys);
 t.after(()=>current.close());
 await until('restart resolves only the replacement',()=>!existsSync(path),net);
 assert.deepEqual(confirmed,['replacement']);
 assert.equal(current.status().pool!.head.txid,txid);
 assert.equal(attempts,1);
});

test('a joined renewal records its own batch failure before another index read',async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-joined-'),path=join(directory,'renewal.json');
 let missing=false,streams=0;
 const read=net.indexer.getVtxos,confirmed:string[]=[];
 net.indexer.getVtxos=async q=>missing?{vtxos:[]}:read(q);
 activeRenewal(t,net);
 t.mock.method(RestArkProvider.prototype,'registerIntent',async()=>'active');
 t.mock.method(RestArkProvider.prototype,'confirmRegistration',async(id:string)=>{confirmed.push(id);});
 t.mock.method(RestArkProvider.prototype,'getEventStream',async function*(){
  if(++streams>1)throw new Error('the failed batch is not replayed');
  yield {type:'batch_started',id:'other',intentIdHashes:[sha('other')],batchExpiry:131072n};
  yield {type:'batch_failed',id:'other',reason:'unrelated failure'};
  yield {type:'batch_started',id:'ours',intentIdHashes:[sha('active')],batchExpiry:131072n};
  yield {type:'batch_failed',id:'other',reason:'late failure'};
  assert.equal(JSON.parse(readFileSync(path,'utf8')).flushed,undefined);
  missing=true;
  yield {type:'batch_failed',id:'ours',reason:'nonce collection timed out'};
 });
 const service=await ready(net,directory,keys,64,{renewBeforeMs:90*86400_000});
 await until('the post-failure read misses the head',()=>net.logs.includes('renewal: The pending renewal head is not indexed yet.')||streams>1,net);
 service.close();
 assert.deepEqual(confirmed,['active']);
 const {intentId,flushed}=JSON.parse(readFileSync(path,'utf8'));
 assert.deepEqual({intentId,flushed},{intentId:'active',flushed:true});
 missing=false;
 const reopened=await ready(net,directory,keys);
 t.after(()=>reopened.close());
 await until('restart clears the failed renewal',()=>!existsSync(path)||streams>1,net);
 assert.equal(streams,1);
});

for(const reply of ['accepted','refused'])test('a closed operator ignores a registration '+reply+' after handoff',async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-register-'),path=join(directory,'renewal.json');
 let waiting=false,release=()=>{},streams=0;
 const gate=new Promise<void>(resolve=>{release=resolve;});
 t.after(()=>release());
 activeRenewal(t,net);
 t.mock.method(RestArkProvider.prototype,'registerIntent',async()=>{
  waiting=true;await gate;
  if(reply==='refused')throw new Error('registration refused');
  return 'prior';
 });
 t.mock.method(RestArkProvider.prototype,'getEventStream',async function*(){streams++;throw new Error('unexpected stream');});
 const old=await ready(net,directory,keys,64,{renewBeforeMs:90*86400_000});
 await until('registration is in flight',()=>waiting,net);
 old.close();
 const current=await ready(net,directory,keys),{txid,vout}=current.status().pool!.head;
 t.after(()=>current.close());
 const next=JSON.stringify({intentId:'next',head:{txid,vout}});
 writeFileSync(path,next,{flag:'wx'});
 release();await nextTurn();
 assert.deepEqual({journal:readFileSync(path,'utf8'),streams},{journal:next,streams:0});
});

test('a renewal left on disk whose head another batch spent is kept and reported, not cleared',async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-moved-');
 (await ready(net,directory,keys,'64')).close();
 const saved=JSON.parse(readFileSync(join(directory,'genesis.json'),'utf8')),leaves=await loadRollupEpochLeaves(DEFAULT_VM_BINARY,join(directory,'spec.json')),stub={prove:async()=>proof};
 const other=await openRollupEpochOperator({directory:scratch('rollup-epoch-other-'),epochLen:64,genesis:saved.archive,leaves,token,serverKey:hex.decode(serverKey),emulatorKey:hex.decode(emulatorKey),exitDelay,checkpoint,hash,
  pin:rollupEpochPin({leaves,manifest:readFileSync(join(directory,'keys','manifest.json')),checkpoint:checkpoint.script,genesisTxid:saved.txid,serverKey,emulatorKey}),
  clientKey:{spend:{},join:{},recover:{}},prover:{spend:stub,join:stub,recover:stub},transport:net.transport,signDeposits:async()=>undefined,verify:async()=>true,batchWaitMs:0});
 t.after(()=>other.close());
 await other.submit(epochSpend(deposit(other.state,0n)));
 other.addPadding(Array.from({length:BATCH_SLOTS-1},()=>({...epochSpend(deposit(other.state,0n)) as object,receivedAt:Infinity}) as never));
 assert.ok('txid' in (await other.tick())!);
 const renewal=join(directory,'renewal.json');
 writeFileSync(renewal,JSON.stringify({intentId:'intent-42',head:{txid:saved.archive.head.txid,vout:saved.archive.head.vout}}));
 const service=await ready(net,directory,keys),winner=net.landed.at(-1)!.id;
 t.after(()=>service.close());
 await until('the leftover renewal is refused',()=>net.logs.includes('renewal: The pool head was spent outside this operator, which cannot follow that yet.'),net);
 assert.deepEqual([existsSync(renewal),service.status().pool!.batches],[true,0],'the intent stays for a later settle, and nothing was followed');
 assert.deepEqual(await service.external(winner),{batch:0,txid:winner});
 let obsolete=0;
 const read=net.indexer.getVtxos;
 net.indexer.getVtxos=async q=>{
  if(q.outpoints?.some(p=>p.txid===saved.archive.head.txid&&p.vout===saved.archive.head.vout)){
   obsolete++;throw new Error('the indexer no longer serves the prior head');
  }
  return read(q);
 };
 await until('recovery retries after following the competing batch',()=>obsolete>0||!existsSync(renewal),net);
 assert.deepEqual({obsolete,pending:existsSync(renewal)},{obsolete:0,pending:false});
 assert.equal(service.status().pool!.head.txid,winner);
});

const depositor=SingleKey.fromHex('03'.repeat(32)),user=await depositor.xOnlyPublicKey();
const collab=MultisigTapscript.encode({pubkeys:[user,hex.decode(serverKey)]}).script;
const userTree=new VtxoScript([collab,CSVMultisigTapscript.encode({timelock:{type:'seconds',value:2048n},pubkeys:[user]}).script]);
/** One instance per network: `answering` belongs to the adopting test alone, and a batch that must stay off the network needs an instance that never publishes. */
async function openAbandonedDeposit(){
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-abandoned-'),state=EpochState.genesis(hash,64);
 const service=await ready(net,directory,keys,'64'),pool=()=>service.status().pool!;
 const sats=1000,ref={...net.fund(userTree.pkScript,sats),tapTree:hex.encode(userTree.encode()),leaf:hex.encode(collab)};
 const spend={...epochSpend(deposit(state,BigInt(sats))) as object,coin:await service.depositCoin(ref)} as never;
 const {id,slot}=spend as Stored,sent=net.transport.submit;
 let plan:StockWireRequest|undefined;
 net.transport.submit=async request=>{plan=request;throw Object.assign(new Error('the Arkade Service refused the batch'),{refused:true});};
 await service.submit(spend,ref);
 await until('the batch asks the depositor to sign',()=>service.spend(id)?.status==='signing',net);
 service.sign(id,await signDeposit(depositor,service.spend(id)!));
 // Two refusals, each a quick-refusal grace apart, before the operator may give the batch up.
 await until('the refused batch is abandoned and its deposit reported dropped',()=>service.spend(id)?.status==='dropped',net);
 assert.deepEqual(service.spend(id),{status:'dropped',reason:'The network kept refusing the batch with this deposit.'});
 service.close();net.transport.submit=sent;
 let receipt:StockNativeReceipt|undefined;
 return {net,id,nullifier:String(slot.nullifiers[0]),directory,
  publish:async()=>receipt??=await sent(plan!,1),
  answering:(on:boolean)=>{net.transport.lookup=async()=>on?receipt:undefined;},
  copy:(prefix:string)=>{const dir=scratch(prefix);cpSync(directory,dir,{recursive:true});return dir;}};
}
let published:ReturnType<typeof openAbandonedDeposit>|undefined,offNetwork:ReturnType<typeof openAbandonedDeposit>|undefined;
const abandonedThatLanded=()=>published??=openAbandonedDeposit();
const abandonedOffNetwork=()=>offNetwork??=openAbandonedDeposit();
const reopen=(net:ReturnType<typeof offline>,directory:string)=>ready(net,directory,join(directory,'keys'));
/** Stops the service's tick loop: the tick already on a real timer runs, and every later one waits on a mocked clock that only the test moves. */
const freezeTicks=async(t:TestContext,apis:('setTimeout'|'Date')[]=['setTimeout'])=>{const wait=setTimeout;t.mock.timers.enable({apis,now:Date.now()});await new Promise(resolve=>wait(resolve,1500));};
const anchors=(service:RollupService)=>{const p=service.status().pool!;
 return {epoch:p.epoch,latestRoot:()=>BigInt(p.root),nextAnchorRoot:()=>BigInt(rotatesAt(p.batches,p.epochLen!)?p.root:p.prevNoteRoot!)} as unknown as EpochState;};

const onlyWarned=(net:ReturnType<typeof offline>,id:string)=>{const lines=net.logs.filter(line=>line.includes(id));return lines.length>0&&lines.every(line=>line.startsWith('warning: '));};
/** The store's writes of one record fail, as on a read-only volume, and with `remove` its removal too; reading it still works. */
const refuseRecord=(t:TestContext,name:string,o:{remove?:boolean}={})=>{
 const {writeFileSync:write,rmSync:remove}=fs,hit=(path:unknown)=>String(path).endsWith(`${name}.json`),fail=()=>{throw Object.assign(new Error('read-only file system'),{code:'EROFS'});};
 fs.writeFileSync=((path:fs.PathOrFileDescriptor,...rest:unknown[])=>hit(path)?fail():(write as (...args:unknown[])=>void)(path,...rest)) as typeof fs.writeFileSync;
 if(o.remove)fs.rmSync=((path:fs.PathLike,options?:fs.RmOptions)=>hit(path)?fail():remove(path,options)) as typeof fs.rmSync;
 const restore=()=>{fs.writeFileSync=write;fs.rmSync=remove;syncBuiltinESMExports();};syncBuiltinESMExports();t.after(restore);return restore;
};
const unwritable=(directory:string,id:string)=>{const path=join(directory,'spends',`${id}.json`);rmSync(path,{force:true});mkdirSync(path,{recursive:true});};
test('a spend admitted when its record cannot be written is still admitted, and lands with the rest of its batch',async()=>{
 const net=offline(),directory=scratch('rollup-epoch-unsaved-'),service=await ready(net,directory,keySet('epoch'),'64'),pool=()=>service.status().pool!;
 await service.submit(epochSpend(deposit(anchors(service),0n)));await until('a first batch lands',()=>pool().batches===1,net);
 const [unsaved,saved]=[epochSpend(deposit(anchors(service),0n)),epochSpend(deposit(anchors(service),0n))].map(s=>s as Stored);
 unwritable(directory,unsaved.id);
 await service.submit(unsaved as never);await service.submit(saved as never);
 assert.deepEqual([service.spend(unsaved.id)?.status,service.spend(saved.id)?.status],['pending','pending']);
 await until('their batch lands',()=>pool().batches===2,net);
 assert.deepEqual([service.spend(unsaved.id),service.spend(saved.id)].map(s=>[s?.status,s?.batch]),[['included',1],['included',1]],'one batch carried both');
 assert.ok(onlyWarned(net,unsaved.id),'the lost record is logged as a warning, and the landing does not fail');
});

test('a deposit whose drop can neither be written nor its stale record removed stays pending, and the pool goes on landing',async t=>{
 const net=offline(),directory=scratch('rollup-epoch-unsaved-drop-'),service=await ready(net,directory,keySet('epoch'),'64'),pool=()=>service.status().pool!;
 const sats=1000,ref={...net.fund(userTree.pkScript,sats),tapTree:hex.encode(userTree.encode()),leaf:hex.encode(collab)};
 const spend={...epochSpend(deposit(anchors(service),BigInt(sats))) as object,coin:await service.depositCoin(ref)} as never,{id}=spend as Stored,sent=net.transport.submit;
 net.transport.submit=async()=>{throw Object.assign(new Error('the Arkade Service refused the batch'),{refused:true});};
 await service.submit(spend,ref);
 await until('the batch asks the depositor to sign',()=>service.spend(id)?.status==='signing',net);
 service.sign(id,await signDeposit(depositor,service.spend(id)!));const allow=refuseRecord(t,id,{remove:true});
 await until('the refused batch is abandoned and its drop refused',()=>net.logs.some(line=>line.includes(id)&&line.includes('stays pending')),net);
 assert.equal(service.spend(id)?.status,'pending','a restart could re-admit it from its stale record, so it is not reported dropped');
 net.transport.submit=sent;const after=epochSpend(deposit(anchors(service),0n)) as Stored,landed=pool().batches;
 await service.submit(after as never);
 await until('a later spend lands',()=>service.spend(after.id)?.status==='included',net);
 assert.ok(pool().batches>landed&&onlyWarned(net,id));
 service.close();allow();
 const again=await reopen(net,directory),record=JSON.parse(readFileSync(join(directory,'spends',`${id}.json`),'utf8'));
 assert.deepEqual([record.status,again.spend(id)?.status==='dropped'],['pending',false],'the stale pending record is still there, and the spend is not served dropped');
});

test('a restart whose re-admission fails on a record it cannot rewrite still opens and reads it dropped',async t=>{
 const net=offline(),directory=scratch('rollup-epoch-unsaved-restart-');
 (await ready(net,directory,keySet('epoch'),'64')).close();
 openSpendStore(join(directory,'spends')).save({id:'broken',status:'pending',nullifier:'7',from:0,at:Date.now(),spend:{publics:['1']} as never});
 refuseRecord(t,'broken');
 const service=await reopen(net,directory);
 assert.deepEqual([service.status().phase,service.spend('broken')?.status],['ready','dropped']);
 assert.ok(onlyWarned(net,'broken'));
});

/** The pool's own batch carrying `spend` is published, its answer lost and never confirmed; `lose` then spoils the spend's record, and the pool restarts on the same directory. */
async function lostRecordBatch(t:TestContext,lose:(directory:string,id:string)=>void,atAdmission:boolean){
 const net=offline(),directory=scratch('rollup-epoch-lost-record-'),service=await ready(net,directory,keySet('epoch'),'64'),{submit}=net.transport;
 let published=false;
 net.transport.submit=async(request,first)=>{if(published)throw new Error('the emulator already knows this batch');published=true;await submit(request,first);throw new Error('proxy timeout');};
 t.after(()=>{net.transport.submit=submit;});
 const spend=epochSpend(deposit(anchors(service),0n)) as Stored,opening=service.status().pool!.instance;
 if(atAdmission)lose(directory,spend.id);await service.submit(spend as never);if(!atAdmission)lose(directory,spend.id);
 await until('the batch is published and its answer lost',()=>net.landed.length===1&&net.logs.some(line=>line.includes('proxy timeout')),net);
 service.close();
 const again=await reopen(net,directory),wait=setTimeout;
 await freezeTicks(t,['setTimeout','Date']);
 for(let s=0;s<20*60;s+=10){t.mock.timers.tick(10_000);await new Promise(resolve=>wait(resolve,20));}
 return {again,spend,opening,carried:batchStatements(net.landed[0]!).includes(BigInt(spend.publics[0]!))};
}
for(const [name,lose,atAdmission] of [
 ['cannot be written at admission',unwritable,true],
 ['is torn after admission',(directory:string,id:string)=>writeFileSync(join(directory,'spends',`${id}.json`),'{"id":'),false],
] as const)test(`a spend whose record ${name} is answered 404 after a restart only by a new opening, while the unresolved batch the pool published carries it`,async t=>{
 const {again,spend,opening,carried}=await lostRecordBatch(t,lose,atAdmission);
 assert.ok(carried,'the published batch carries the spend');
 assert.equal(again.status().pool!.batches,0,'20 minutes after the restart the count has not moved');
 assert.equal(again.spend(spend.id),undefined,'the restarted pool does not know the id');
 t.mock.timers.reset();const answer=await (await listen(again))('/api/rollup/spends/'+spend.id),body=await answer.json();
 assert.deepEqual([answer.status,body.instance===again.instance(),body.instance===opening],[404,true,false],'its 404 names another opening than the one the spend was posted to, so it cannot vouch');
});
test('control: with its record intact, a spend in an unresolved published batch reads pending after a restart',async t=>{
 const {again,spend,carried}=await lostRecordBatch(t,()=>{},false);
 assert.deepEqual([carried,again.status().pool!.batches,again.spend(spend.id)],[true,0,{status:'pending'}]);
});

test('a dropped deposit whose drop could not be written is removed, so a restart neither knows nor re-admits it',async t=>{
 const net=offline(),directory=scratch('rollup-epoch-drop-restart-'),service=await ready(net,directory,keySet('epoch'),'64'),pool=()=>service.status().pool!;
 const sats=1000,ref={...net.fund(userTree.pkScript,sats),tapTree:hex.encode(userTree.encode()),leaf:hex.encode(collab)};
 const spend={...epochSpend(deposit(anchors(service),BigInt(sats))) as object,coin:await service.depositCoin(ref)} as never,{id}=spend as Stored,sent=net.transport.submit;
 net.transport.submit=async()=>{throw Object.assign(new Error('the Arkade Service refused the batch'),{refused:true});};
 t.after(()=>{net.transport.submit=sent;});
 await service.submit(spend,ref);
 await until('the batch asks the depositor to sign',()=>service.spend(id)?.status==='signing',net);
 service.sign(id,await signDeposit(depositor,service.spend(id)!));
 refuseRecord(t,id);
 await until('the refused batch is abandoned and its deposit reported dropped',()=>service.spend(id)?.status==='dropped',net);
 assert.equal(existsSync(join(directory,'spends',`${id}.json`)),false,'the stale pending record is gone');
 service.close();net.transport.submit=sent;
 const again=await reopen(net,directory);
 assert.equal(again.spend(id),undefined,'a restart neither knows nor re-admits it');
});

test('the hour sweep of a spend whose record cannot be removed does not reject the tick',async t=>{
 const rejections:unknown[]=[],caught=(error:unknown)=>{rejections.push(error);};process.on('unhandledRejection',caught);t.after(()=>process.off('unhandledRejection',caught));
 const net=offline(),directory=scratch('rollup-epoch-sweep-'),service=await ready(net,directory,keySet('epoch'),'64'),pool=()=>service.status().pool!;
 await service.submit(epochSpend(deposit(anchors(service),0n)));await until('a first batch lands',()=>pool().batches===1,net);
 const spend=epochSpend(deposit(anchors(service),0n)) as Stored;
 unwritable(directory,spend.id);
 await service.submit(spend as never);await until('it lands',()=>service.spend(spend.id)?.status==='included',net);
 const wait=setTimeout;await freezeTicks(t,['setTimeout','Date']);ageMonotonic(t,3_700_000);
 t.mock.timers.tick(1000);await new Promise(resolve=>wait(resolve,1000));
 assert.deepEqual([rejections.map(error=>(error as Error).message),service.spend(spend.id)],[[],undefined],'the sweep reached the removal and the id left the table');
});

test('a restart over an hour-old record it cannot remove still opens',async t=>{
 const net=offline(),directory=scratch('rollup-epoch-stale-record-');
 (await ready(net,directory,keySet('epoch'),'64')).close();
 openSpendStore(join(directory,'spends')).save({id:'stale',status:'included',nullifier:'7',from:0,at:Date.now()-2*3600_000});
 const remove=fs.rmSync;fs.rmSync=((path:fs.PathLike,options?:fs.RmOptions)=>{if(String(path).endsWith('stale.json'))throw Object.assign(new Error('read-only file system'),{code:'EROFS'});return remove(path,options);}) as typeof fs.rmSync;
 syncBuiltinESMExports();t.after(()=>{fs.rmSync=remove;syncBuiltinESMExports();});
 const service=await reopen(net,directory);
 assert.deepEqual([service.status().phase,net.logs.some(line=>line.includes('stale')&&line.startsWith('warning: '))],['ready',true]);
});

/** A reopened pool whose restore() is held on its first record, a deposit's coin read; the second record is a plain spend waiting to be re-admitted. */
async function restoring(t:TestContext){
 const net=offline(),directory=scratch('rollup-epoch-restore-race-'),first=await ready(net,directory,keySet('epoch'),'64'),at=anchors(first);
 const sats=1000,ref={...net.fund(userTree.pkScript,sats),tapTree:hex.encode(userTree.encode()),leaf:hex.encode(collab)};
 const slow=epochSpend(deposit(at,BigInt(sats))) as Stored,resent=epochSpend(deposit(at,0n)) as Stored;
 first.close();
 const store=openSpendStore(join(directory,'spends')),now=Date.now();
 store.save({id:slow.id,status:'pending',nullifier:String(slow.slot.nullifiers[0]),statement:String(slow.publics[0]),from:0,at:now-2,spend:encodeEpochSpend(slow as never,ref)});
 store.save({id:resent.id,status:'pending',nullifier:String(resent.slot.nullifiers[0]),statement:String(resent.publics[0]),from:0,at:now-1,spend:encodeEpochSpend(resent as never)});
 const read=net.indexer.getVirtualTxs;let release=()=>{},reached=false,failing=false;const gate=new Promise<void>(r=>{release=r;});
 net.indexer.getVirtualTxs=async(ids:string[])=>{reached=true;await gate;if(failing)throw new Error('the indexer went away with the closed pool');return read(ids);};
 t.after(()=>{net.indexer.getVirtualTxs=read;release();});
 const again=await net.open(directory,join(directory,'keys'),'64');t.after(()=>again.close());
 const opening=again.step();
 await until('restore() is waiting on the first record',()=>reached,net);
 return {net,directory,again,slow,resent,fail:()=>{failing=true;},done:async()=>{release();await opening;net.indexer.getVirtualTxs=read;}};
}
test('nothing is admitted while restore() runs, so a resend is never served dropped while it waits to land',async t=>{
 const {net,again,resent,done}=await restoring(t);
 const admitted=await again.submit(resent as never).then(()=>true,()=>false);
 assert.deepEqual([again.ready(),admitted,again.instance()],[false,false,undefined],'a restoring pool admits nothing and names no opening');
 await done();
 const served=again.spend(resent.id);
 await until('the restored spend lands',()=>again.spend(resent.id)?.status==='included',net);
 assert.deepEqual(served,{status:'pending'},'restored from its record, never dropped');
});

test('a pool closed while restore() runs writes nothing more, names no opening and never reads ready',async t=>{
 const {directory,again,slow,resent,fail,done}=await restoring(t);
 again.close();fail();await done();
 const records=[slow,resent].map(s=>JSON.parse(readFileSync(join(directory,'spends',`${s.id}.json`),'utf8')).status);
 const admitted=await again.submit(resent as never).then(()=>true,()=>false);
 assert.deepEqual([again.instance(),again.status().pool?.instance,again.status().phase==='ready',again.ready(),admitted,records],[undefined,undefined,false,false,false,['pending','pending']]);
});

/** Every later read of performance.now() is `ms` ahead: an hour of elapsed time without touching the wall clock. */
const ageMonotonic=(t:TestContext,ms:number)=>{const now=performance.now.bind(performance);t.mock.method(performance,'now',()=>now()+ms);};
test('a pool closed while restore() runs never draws a marker, reports ready, or runs its loops',async t=>{
 const net=offline(),directory=scratch('rollup-epoch-close-restore-'),first=await ready(net,directory,keySet('epoch'),'64'),at=anchors(first);
 const sats=1000,ref={...net.fund(userTree.pkScript,sats),tapTree:hex.encode(userTree.encode()),leaf:hex.encode(collab)};
 const slow=epochSpend(deposit(at,BigInt(sats))) as Stored,probe=epochSpend(deposit(at,0n)) as Stored;
 first.close();
 openSpendStore(join(directory,'spends')).save({id:slow.id,status:'pending',nullifier:String(slow.slot.nullifiers[0]),statement:String(slow.publics[0]),from:0,at:Date.now(),spend:encodeEpochSpend(slow as never,ref)});
 // A renewal intent for a head the pool no longer has: any run() that starts settles it and deletes the file.
 const renewal=join(directory,'renewal.json');writeFileSync(renewal,JSON.stringify({intentId:'intent-old',head:{txid:'ab'.repeat(32),vout:0}}));
 const read=net.indexer.getVirtualTxs;let release=()=>{},reached=false;const gate=new Promise<void>(r=>{release=r;});
 net.indexer.getVirtualTxs=async(ids:string[])=>{reached=true;await gate;return read(ids);};
 t.after(()=>{net.indexer.getVirtualTxs=read;release();});
 const again=await net.open(directory,join(directory,'keys'),'64'),opening=again.step();
 await until('restore() is waiting on the first record',()=>reached,net);
 again.close();release();await opening;net.indexer.getVirtualTxs=read;
 await new Promise(resolve=>setTimeout(resolve,2000));
 const request=await listen(again),status=await (await request('/api/rollup/status')).json(),missing=await request('/api/rollup/spends/'+'ab'.repeat(16));
 const admitted=await again.submit(probe as never).then(()=>true,()=>false);
 assert.deepEqual([again.instance(),status.phase==='ready',status.pool?.instance,existsSync(renewal),missing.status,admitted],[undefined,false,undefined,true,503,false],'a closed pool names no opening, never reports ready, and starts no loop');
});

test('a record restore() cannot read is skipped and left on disk, and the good one beside it is restored',async()=>{
 const net=offline(),directory=scratch('rollup-epoch-restore-throw-'),first=await ready(net,directory,keySet('epoch'),'64'),at=anchors(first),good=epochSpend(deposit(at,0n)) as Stored;
 first.close();
 const store=openSpendStore(join(directory,'spends')),now=Date.now();
 store.save({id:'garbled',status:'pending',nullifier:'not-a-number',from:0,at:now-2,spend:encodeEpochSpend(epochSpend(deposit(at,0n)) as never)});
 store.save({id:good.id,status:'pending',nullifier:String(good.slot.nullifiers[0]),statement:String(good.publics[0]),from:0,at:now-1,spend:encodeEpochSpend(good as never)});
 const again=await reopen(net,directory);
 assert.deepEqual([again.status().phase,!!again.instance(),again.spend('garbled'),again.spend(good.id)?.status,existsSync(join(directory,'spends','garbled.json'))],['ready',true,undefined,'pending',true]);
 assert.equal(net.logs.filter(line=>line.includes('garbled')).length,1,'logged once');
 await until('the good one lands',()=>again.spend(good.id)?.status==='included',net);
});

test('within one opening an admitted id stays known for an hour of elapsed time, whatever the wall clock does',async t=>{
 const net=offline(),directory=scratch('rollup-epoch-clock-'),service=await ready(net,directory,keySet('epoch'),'64');
 const wait=setTimeout;await freezeTicks(t,['setTimeout','Date']);
 const spend=epochSpend(deposit(anchors(service),0n)) as Stored,opening=service.instance();
 await service.submit(spend as never);
 assert.deepEqual(service.spend(spend.id),{status:'pending'});
 // The host clock is stepped 31 minutes forward (a resumed VM, an NTP step); 30 minutes of mocked time pass.
 t.mock.timers.setTime(Date.now()+31*60_000);
 for(let s=0;s<30*60;s+=10){t.mock.timers.tick(10_000);await new Promise(resolve=>wait(resolve,5));}
 assert.ok(service.instance()===opening&&service.spend(spend.id)!==undefined,'still known to the opening that admitted it');
});

test('an id leaves the table after an hour of elapsed time in this opening',async t=>{
 const net=offline(),directory=scratch('rollup-epoch-forget-'),service=await ready(net,directory,keySet('epoch'),'64');
 const spend=epochSpend(deposit(anchors(service),0n)) as Stored;
 await service.submit(spend as never);await until('it lands',()=>service.spend(spend.id)?.status==='included',net);
 const wait=setTimeout;await freezeTicks(t,['setTimeout','Date']);
 t.mock.timers.tick(1000);await new Promise(resolve=>wait(resolve,500));
 assert.equal(service.spend(spend.id)?.status,'included','not before the hour');
 ageMonotonic(t,3_700_000);t.mock.timers.tick(1000);await new Promise(resolve=>wait(resolve,500));
 assert.equal(service.spend(spend.id),undefined);
});

test('a spend the operator still holds stays known past the hour, and its result for an hour after it lands',async t=>{
 const net=offline(),directory=scratch('rollup-epoch-held-'),service=await ready(net,directory,keySet('epoch'),'64'),sent=net.transport.submit;
 t.after(()=>{net.transport.submit=sent;});
 net.transport.submit=async()=>{throw new Error('proxy timeout');};
 const spend=epochSpend(deposit(anchors(service),0n)) as Stored;
 await service.submit(spend as never);await until('its batch waits for an answer',()=>net.logs.some(line=>line.includes('proxy timeout')),net);
 const wait=setTimeout,turn=async()=>{t.mock.timers.tick(1000);await new Promise(resolve=>wait(resolve,500));};
 await freezeTicks(t,['setTimeout','Date']);ageMonotonic(t,3_700_000);await turn();
 assert.deepEqual(service.spend(spend.id),{status:'pending'},'an hour is no reason to forget a spend that can still land');
 net.transport.submit=sent;t.mock.timers.setTime(Date.now()+ROLLUP_RESEND_GRACE_MS);
 for(let n=0;n<20&&service.spend(spend.id)?.status!=='included';n++)await turn();
 await turn();
 assert.equal(service.spend(spend.id)?.status,'included','and its result can still be read');
});

/** A pool closed while the batch that carries `spend` had no answer, and that spend was admitted two hours ago. */
async function oldUnanswered(name:string){
 const net=offline(),directory=scratch(name),service=await ready(net,directory,keySet('epoch'),'64'),{submit}=net.transport;
 net.transport.submit=async()=>{throw new Error('proxy timeout');};
 const spend=epochSpend(deposit(anchors(service),0n)) as Stored,path=join(directory,'spends',`${spend.id}.json`);
 await service.submit(spend as never);await until('its batch waits for an answer',()=>net.logs.some(line=>line.includes('proxy timeout')),net);
 service.close();net.transport.submit=submit;
 writeFileSync(path,JSON.stringify({...JSON.parse(readFileSync(path,'utf8')),at:Date.now()-2*3600_000}));
 return {net,directory,spend};
}
test('an old spend outlives a restart while the batch that carries it is unresolved, and its result for an hour after it lands',async()=>{
 const {net,directory,spend}=await oldUnanswered('rollup-epoch-old-restart-');
 const held=net.hold(),again=await reopen(net,directory);
 await until('the batch is sent again',()=>held.reached,net);
 assert.deepEqual([again.spend(spend.id),again.status().pool!.pending],[{status:'pending'},0],'its batch can still land, and it is not queued for another');
 held.release();await until('it lands',()=>again.spend(spend.id)?.status==='included',net);
 const result=again.spend(spend.id);again.close();
 assert.deepEqual((await reopen(net,directory)).spend(spend.id),result,'admitted two hours ago, settled just now');
});

test('an old spend whose landing the journal cannot store at first stays pending, and is not taken for one whose note went elsewhere',async t=>{
 const {net,directory,spend}=await oldUnanswered('rollup-epoch-old-unstored-'),{save}=EngineStore.prototype;let full=true;
 t.mock.method(EngineStore.prototype,'save',function(this:EngineStore,value:{archive:{batches:number}}){if(full&&value.archive.batches===1)throw new Error('disk full');save.call(this,value);});
 const again=await reopen(net,directory);
 await until('the landing cannot be stored',()=>net.logs.some(line=>line.includes('disk full')),net);
 await new Promise(resolve=>setTimeout(resolve,2500));
 assert.deepEqual(again.spend(spend.id),{status:'pending'});
 full=false;await until('it is settled',()=>again.spend(spend.id)?.status!=='pending',net);
 assert.deepEqual([again.spend(spend.id)?.status,again.spend(spend.id)?.batch],['included',0]);again.close();
});

/** Another operator's batch takes the head of the pool in `directory`, which is closed or has yet to notice. */
async function rivalBatch(t:TestContext,net:ReturnType<typeof offline>,directory:string){
 const saved=JSON.parse(readFileSync(join(directory,'genesis.json'),'utf8')),leaves=await loadRollupEpochLeaves(DEFAULT_VM_BINARY,join(directory,'spec.json')),stub={prove:async()=>proof};
 const rival=await openRollupEpochOperator({directory:scratch('rollup-epoch-rival-'),epochLen:64,genesis:saved.archive,leaves,token,serverKey:hex.decode(serverKey),emulatorKey:hex.decode(emulatorKey),exitDelay,checkpoint,hash,
  pin:rollupEpochPin({leaves,manifest:readFileSync(join(directory,'keys','manifest.json')),checkpoint:checkpoint.script,genesisTxid:saved.txid,serverKey,emulatorKey}),
  clientKey:{spend:{},join:{},recover:{}},prover:{spend:stub,join:stub,recover:stub},transport:net.transport,signDeposits:async()=>undefined,verify:async()=>true,batchWaitMs:0});
 t.after(()=>rival.close());
 await rival.submit(epochSpend(deposit(rival.state,0n)));
 rival.addPadding(Array.from({length:BATCH_SLOTS-1},()=>({...epochSpend(deposit(rival.state,0n)) as object,receivedAt:Infinity}) as never));
 assert.ok('txid' in (await rival.tick())!);return net.landed.at(-1)!.id;
}
test('an old spend whose batch loses the head after a restart is dropped, and never batched again',async t=>{
 const {net,directory,spend}=await oldUnanswered('rollup-epoch-old-lost-'),winner=await rivalBatch(t,net,directory);
 net.transport.submit=async()=>{throw new Error('proxy timeout');};
 const again=await reopen(net,directory);assert.deepEqual(again.spend(spend.id),{status:'pending'});
 assert.deepEqual(await again.external(winner),{batch:0,txid:winner});
 await until('it is settled',()=>again.spend(spend.id)?.status!=='pending',net);
 assert.deepEqual([again.spend(spend.id)?.status,again.status().pool!.pending,again.status().pool!.batches],['dropped',0,1]);
});

test('a deposit whose coin cannot be looked up at a restart waits for the batch that carries it, and reads included once that lands',async t=>{
 const net=offline(),directory=scratch('rollup-epoch-coin-lookup-'),service=await ready(net,directory,keySet('epoch'),'64'),{submit}=net.transport,read=net.indexer.getVirtualTxs;
 t.after(()=>{net.transport.submit=submit;net.indexer.getVirtualTxs=read;});
 const sats=1000,ref={...net.fund(userTree.pkScript,sats),tapTree:hex.encode(userTree.encode()),leaf:hex.encode(collab)};
 const spend={...epochSpend(deposit(anchors(service),BigInt(sats))) as object,coin:await service.depositCoin(ref)} as never,{id}=spend as Stored;
 net.transport.submit=async()=>{throw new Error('proxy timeout');};
 await service.submit(spend,ref);await until('the batch asks the depositor to sign',()=>service.spend(id)?.status==='signing',net);
 service.sign(id,await signDeposit(depositor,service.spend(id)!));
 await until('its batch waits for an answer',()=>net.logs.some(line=>line.includes('proxy timeout')),net);
 service.close();net.transport.submit=submit;net.indexer.getVirtualTxs=async()=>{throw new Error('the indexer does not answer');};
 const held=net.hold(),again=await reopen(net,directory);
 await until('the batch is sent again',()=>held.reached,net);
 assert.deepEqual(again.spend(id),{status:'pending'});
 held.release();await until('it lands',()=>again.spend(id)?.status==='included',net);
});

test('a spend that landed before the epoch turned reads included after a restart, though its record still says pending',async t=>{
 const {net,directory,service:first}=await bakedPool({epochLen:64,batches:62,record:epochRecord(64)}),pool=()=>first.status().pool!;
 const own=epochSpend(deposit(anchors(first),0n)) as Stored;
 await first.submit(own as never);await until('it lands',()=>first.spend(own.id)?.status==='included',net);
 for(const batches of [64,65]){for(let n=0;n<BATCH_SLOTS;n++)await first.submit(epochSpend(deposit(anchors(first),0n)));await until('a full batch lands',()=>pool().batches===batches,net);}
 const result=first.spend(own.id)!;assert.deepEqual([pool().epoch,result.batch],[1,62]);first.close();
 const store=openSpendStore(join(directory,'spends')),pending=(id:string,at:number,body=true)=>store.save({id,status:'pending',nullifier:String(own.slot.nullifiers[0]),statement:String(own.publics[0]),from:62,at,...(body?{spend:encodeEpochSpend({...own,id} as never)}:{})});
 pending(own.id,Date.now());pending('old',Date.now()-2*3600_000);pending('swept',Date.now(),false);
 // The operator reads the batches when it opens, so the fault starts with the first spend record.
 const read=fs.readFileSync;let busy=true,opened=false;
 t.mock.method(fs,'readFileSync',(...args:Parameters<typeof fs.readFileSync>)=>{const path=String(args[0]);opened||=path.includes('spends');if(busy&&opened&&path.endsWith(join('batches','62.json')))throw Object.assign(new Error('EMFILE: too many open files'),{code:'EMFILE'});return read(...args);});
 syncBuiltinESMExports();t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
 const service=await reopen(net,directory),ids=[own.id,'old','swept'],statuses=()=>ids.map(id=>service.spend(id)?.status);
 await new Promise(resolve=>setTimeout(resolve,2500));
 assert.deepEqual(statuses(),['pending','pending','pending'],'the batch that tells cannot be read');
 busy=false;await until('the sweep settles them',()=>!statuses().includes('pending'),net);
 assert.deepEqual(ids.map(id=>service.spend(id)),[result,result,result]);
});

test('a restart asks what became of a spend that waited over an hour, and forgets a result only an hour after it came',async()=>{
 const net=offline(),directory=scratch('rollup-epoch-old-records-'),first=await ready(net,directory,keySet('epoch'),'64');
 const [landed,queued]=[epochSpend(deposit(anchors(first),0n)),epochSpend(deposit(anchors(first),0n))].map(s=>s as Stored) as [Stored,Stored];
 await first.submit(landed as never);await until('it lands',()=>first.spend(landed.id)?.status==='included',net);
 const result=first.spend(landed.id);first.close();
 const store=openSpendStore(join(directory,'spends')),ago=(hours:number)=>Date.now()-hours*3600_000,kept=(id:string)=>existsSync(join(directory,'spends',`${id}.json`));
 for(const s of [landed,queued])store.save({id:s.id,status:'pending',nullifier:String(s.slot.nullifiers[0]),statement:String(s.publics[0]),from:0,at:ago(2),spend:encodeEpochSpend(s as never)});
 store.save({id:'recent',status:'included',nullifier:'7',at:ago(3),changed:ago(0.9)});store.save({id:'past',status:'included',nullifier:'7',at:ago(3),changed:ago(1.1)});
 store.save({id:'garbled',status:'pending',nullifier:'not-a-number',at:ago(2)});
 const service=await reopen(net,directory);
 assert.deepEqual(service.spend(landed.id),result,'its batch landed before the pool stopped');
 assert.deepEqual([service.spend(queued.id)?.status,service.status().pool!.pending],['dropped',0],'it is not queued again an hour after its wallet sent it');
 assert.match(service.spend(queued.id)!.reason!,/over an hour/);
 assert.deepEqual(['recent','past','garbled'].map(id=>[service.spend(id)?.status,kept(id)]),[['included',true],[undefined,false],[undefined,false]]);
});

test('a pool closed while a batch is proved reports nothing more',async()=>{
 const net=offline(),proving:((error:Error)=>void)[]=[];
 const service=await ready(net,scratch('rollup-epoch-close-proving-'),keySet('epoch'),'64',{providers:{...net.providers,prover:()=>({prove:()=>new Promise<SnarkProof>((_,reject)=>{proving.push(reject);})})} as never});
 await service.submit(epochSpend(deposit(anchors(service),0n)));await until('its proofs run',()=>proving.length>0,net);
 service.close();const lines=net.logs.length;
 for(const fail of proving)fail(new Error('the proof was ended'));await new Promise(resolve=>setTimeout(resolve,500));
 assert.deepEqual(net.logs.slice(lines),[]);
});

test('a pool closed while restore() runs settles no later record either',async t=>{
 const net=offline(),directory=scratch('rollup-epoch-close-later-'),first=await ready(net,directory,keySet('epoch'),'64');
 const landed=epochSpend(deposit(anchors(first),0n)) as Stored;
 await first.submit(landed as never);await until('it lands',()=>first.spend(landed.id)?.status==='included',net);
 const at=anchors(first),sats=1000,ref={...net.fund(userTree.pkScript,sats),tapTree:hex.encode(userTree.encode()),leaf:hex.encode(collab)};
 const slow=epochSpend(deposit(at,BigInt(sats))) as Stored;
 first.close();
 const store=openSpendStore(join(directory,'spends')),now=Date.now();
 store.save({id:slow.id,status:'pending',nullifier:String(slow.slot.nullifiers[0]),statement:String(slow.publics[0]),from:1,at:now-3,spend:encodeEpochSpend(slow as never,ref)});
 // Left dropped on disk though its batch carried it: a restore that reaches it rewrites it included.
 store.save({id:landed.id,status:'dropped',nullifier:String(landed.slot.nullifiers[0]),statement:String(landed.publics[0]),from:0,at:now-1,reason:'x'});
 const read=net.indexer.getVirtualTxs;let release=()=>{},reached=false;const gate=new Promise<void>(r=>{release=r;});
 net.indexer.getVirtualTxs=async(ids:string[])=>{reached=true;await gate;return read(ids);};
 t.after(()=>{net.indexer.getVirtualTxs=read;release();});
 const again=await net.open(directory,join(directory,'keys'),'64'),opening=again.step();
 await until('restore() is waiting on the first record',()=>reached,net);
 again.close();release();await opening;net.indexer.getVirtualTxs=read;
 assert.equal(JSON.parse(readFileSync(join(directory,'spends',`${landed.id}.json`),'utf8')).status,'dropped','the next opening owns the directory, so nothing after the close is written');
});

test('a pending record without its body and with an unreadable nullifier never reaches the sweep',async t=>{
 const rejections:unknown[]=[],caught=(error:unknown)=>{rejections.push(error);};process.on('unhandledRejection',caught);t.after(()=>process.off('unhandledRejection',caught));
 const net=offline(),directory=scratch('rollup-epoch-bodiless-');
 (await ready(net,directory,keySet('epoch'),'64')).close();
 openSpendStore(join(directory,'spends')).save({id:'bodiless',status:'pending',nullifier:'not-a-number',from:0,at:Date.now()});
 const again=await reopen(net,directory);
 await new Promise(resolve=>setTimeout(resolve,3000));
 assert.deepEqual([again.spend('bodiless'),rejections.map(error=>(error as Error).message)],[undefined,[]]);
});

test('an id whose admission is still being checked reads pending, and a second copy of it is refused',async()=>{
 const net=offline(),service=await ready(net,scratch('rollup-epoch-admitting-'),keySet('epoch'),'64'),request=await listen(service);
 const spend=epochSpend(deposit(anchors(service),0n)) as Stored,check=net.holdCheck(),admitting=service.submit(spend as never);
 await until('the proof check is held',()=>check.reached,net);
 const read=async()=>{const answer=await request('/api/rollup/spends/'+spend.id);return [answer.status,await answer.json()];};
 assert.deepEqual(await read(),[200,{status:'pending'}],'not unknown while its admission runs');
 assert.equal(await service.submit(spend as never).then(()=>'admitted',(error:Error)=>error.message),'Duplicate rollup spend id.');
 assert.deepEqual(await read(),[200,{status:'pending'}],'a refused second copy does not hide the first');
 check.release();await admitting;
 await until('it lands',()=>service.spend(spend.id)?.status==='included',net);
});

test('an admission that is refused leaves the id unknown again',async()=>{
 const net=offline(),service=await ready(net,scratch('rollup-epoch-admit-refused-'),keySet('epoch'),'64'),request=await listen(service);
 const spend=epochSpend(deposit(anchors(service),0n)) as Stored,check=net.holdCheck(),admitting=service.submit(spend as never).then(()=>true,()=>false);
 await until('the proof check is held',()=>check.reached,net);
 assert.equal(service.spend(spend.id)?.status,'pending');
 check.release(false);assert.equal(await admitting,false,'refused');
 const answer=await request('/api/rollup/spends/'+spend.id);
 assert.deepEqual([answer.status,(await answer.json()).instance],[404,service.instance()]);
});

test('a status read during restore() names no opening, and a spend read is answered not open yet',async t=>{
 const {again,done}=await restoring(t),request=await listen(again);
 const status=await (await request('/api/rollup/status')).json(),missing=await request('/api/rollup/spends/'+'ab'.repeat(16));
 assert.deepEqual([status.phase==='ready',status.pool?.instance,missing.status,'instance' in await missing.json()],[false,undefined,503,false]);
 await done();
});

test('a dropped deposit whose correction to included cannot be written still reads included after a restart',async t=>{
 const {net,id,publish,answering,copy}=await abandonedThatLanded(),receipt=await publish(),directory=copy('rollup-epoch-adopted-ro-');
 answering(true);t.after(()=>answering(false));
 refuseRecord(t,id);
 const service=await reopen(net,directory);
 await until('the kept plan is adopted',()=>service.status().pool!.batches===1,net);
 assert.deepEqual(service.spend(id),{status:'included',batch:0,txid:receipt.txid});
 service.close();assert.equal(JSON.parse(readFileSync(join(directory,'spends',`${id}.json`),'utf8')).status,'dropped','the correction was not written');
 const read=fs.readFileSync;let busy=true,opened=false;
 t.mock.method(fs,'readFileSync',(...args:Parameters<typeof fs.readFileSync>)=>{const path=String(args[0]);opened||=path.includes('spends');if(busy&&opened&&path.endsWith(join('batches','0.json')))throw Object.assign(new Error('EMFILE: too many open files'),{code:'EMFILE'});return read(...args);});
 syncBuiltinESMExports();t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
 const blind=await reopen(net,directory);
 assert.equal(blind.spend(id)?.status,'dropped','while the batch that tells cannot be read, the answer stays what it was');
 blind.close();busy=false;
 assert.deepEqual((await reopen(net,directory)).spend(id),{status:'included',batch:0,txid:receipt.txid},'a restart must not take back a landing the pool already served');
});

test('a spend whose drop can be neither written nor removed is reported once, not on every tick',async t=>{
 const net=offline(),directory=scratch('rollup-epoch-flood-'),service=await ready(net,directory,keySet('epoch'),'64'),pool=()=>service.status().pool!;
 const sats=1000,ref={...net.fund(userTree.pkScript,sats),tapTree:hex.encode(userTree.encode()),leaf:hex.encode(collab)};
 const spend={...epochSpend(deposit(anchors(service),BigInt(sats))) as object,coin:await service.depositCoin(ref)} as never,{id}=spend as Stored,sent=net.transport.submit;
 net.transport.submit=async()=>{throw Object.assign(new Error('the Arkade Service refused the batch'),{refused:true});};
 t.after(()=>{net.transport.submit=sent;});
 await service.submit(spend,ref);
 await until('the batch asks the depositor to sign',()=>service.spend(id)?.status==='signing',net);
 service.sign(id,await signDeposit(depositor,service.spend(id)!));unwritable(directory,id);
 await until('the drop is refused',()=>net.logs.some(line=>line.includes(id)&&line.includes('stays pending')),net);
 net.transport.submit=sent;
 const before=net.logs.filter(line=>line.includes(id)).length;
 await new Promise(resolve=>setTimeout(resolve,5000));
 assert.deepEqual([service.spend(id)?.status,net.logs.filter(line=>line.includes(id)).length-before],['pending',0],'each warning once per spend');
});

test('a closed instance admits nothing and names no opening',async()=>{
 const net=offline(),directory=scratch('rollup-epoch-closed-'),service=await ready(net,directory,keySet('epoch'),'64');
 const spend=epochSpend(deposit(anchors(service),0n)) as Stored;
 service.close();
 const admitted=await service.submit(spend as never).then(()=>true,()=>false);
 assert.deepEqual([service.ready(),admitted,service.instance()],[false,false,undefined]);
});

test('a deposit the abandon path reported dropped reads included once its batch is adopted, on disk too',async()=>{
 const {net,id,nullifier,publish,answering,copy}=await abandonedThatLanded(),receipt=await publish(),directory=copy('rollup-epoch-adopted-');
 answering(true);
 try{
  const service=await reopen(net,directory);
  await until('the kept plan is adopted',()=>service.status().pool!.batches===1,net);
  assert.deepEqual(service.spend(id),{status:'included',batch:0,txid:receipt.txid},'the deposit did land, so it no longer reads dropped');
  assert.deepEqual(batchesOf(service,0,1).map(r=>[r.txid,r.slots.some(s=>s.nullifiers.includes(nullifier))]),[[receipt.txid,true]],'and that batch is the one its nullifier is in');
  service.close();
  assert.deepEqual((await reopen(net,directory)).spend(id),{status:'included',batch:0,txid:receipt.txid},'the correction survives a restart');
 }finally{answering(false);}
});

test('a deposit the abandon path reported dropped reads included after a chain-only follow of the batch that carried it',async()=>{
 const {net,id,nullifier,publish,copy}=await abandonedThatLanded(),receipt=await publish(),directory=copy('rollup-epoch-chain-only-');
 rmSync(join(directory,'operator','abandoned',`${receipt.txid}.json`));
 const service=await reopen(net,directory);
 try{
  assert.deepEqual(await service.external(receipt.txid),{batch:0,txid:receipt.txid},'no plan matches, so it is followed chain-only, from the transaction alone');
  assert.deepEqual(service.spend(id),{status:'included',batch:0,txid:receipt.txid});
  assert.deepEqual(batchesOf(service,0,1).map(r=>[chainOnly(r),r.slots.some(s=>s.nullifiers.includes(nullifier))]),[[true,true]]);
 }finally{service.close();}
});

test('a followed batch whose plan was kept is adopted from that plan, not followed chain-only, and settles that deposit too',async t=>{
 const {net,id,nullifier,publish,answering,copy}=await abandonedThatLanded(),receipt=await publish(),service=await reopen(net,copy('rollup-epoch-followed-'));
 await freezeTicks(t);
 await assert.rejects(service.external(receipt.txid),/abandoned batch 0/,'refused while the network does not show it, never followed over the kept plan');
 answering(true);
 try{
  assert.deepEqual(await service.external(receipt.txid),{batch:0,txid:receipt.txid});
  assert.deepEqual(service.spend(id),{status:'included',batch:0,txid:receipt.txid});
  assert.deepEqual(batchesOf(service,0,1).map(r=>[chainOnly(r),r.slots.some(s=>s.nullifiers.includes(nullifier))]),[[false,true]]);
 }finally{answering(false);service.close();}
});

test('/external waits for the batch in flight, then follows the winner though that batch is unresolved',async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-serialized-');
 (await ready(net,directory,keys,'64')).close();
 const saved=JSON.parse(readFileSync(join(directory,'genesis.json'),'utf8')),leaves=await loadRollupEpochLeaves(DEFAULT_VM_BINARY,join(directory,'spec.json')),stub={prove:async()=>proof};
 const other=await openRollupEpochOperator({directory:scratch('rollup-epoch-winner-'),epochLen:64,genesis:saved.archive,leaves,token,serverKey:hex.decode(serverKey),emulatorKey:hex.decode(emulatorKey),exitDelay,checkpoint,hash,
  pin:rollupEpochPin({leaves,manifest:readFileSync(join(directory,'keys','manifest.json')),checkpoint:checkpoint.script,genesisTxid:saved.txid,serverKey,emulatorKey}),
  clientKey:{spend:{},join:{},recover:{}},prover:{spend:stub,join:stub,recover:stub},transport:net.transport,signDeposits:async()=>undefined,verify:async()=>true,batchWaitMs:0});
 after(()=>other.close());
 await other.submit(epochSpend(deposit(other.state,0n)));
 other.addPadding(Array.from({length:BATCH_SLOTS-1},()=>({...epochSpend(deposit(other.state,0n)) as object,receivedAt:Infinity}) as never));
 assert.ok('txid' in (await other.tick())!);
 const winner=net.landed.at(-1)!.id,service=await ready(net,directory,keys);
 const order:string[]=[],sent=net.transport.submit;
 let reached=false,release=()=>{};
 const waiting=new Promise<void>(r=>{release=r;});
 net.transport.submit=async()=>{reached=true;await waiting;order.push('batch');throw Object.assign(new Error('this operator lost the race'),{refused:true});};
 t.after(()=>{release();net.transport.submit=sent;});
 await service.submit(epochSpend(deposit(anchors(service),0n)));
 await until('this operator\'s own batch is in flight',()=>reached,net);
 const followed=service.external(winner).then(result=>{order.push('external');return result;});
 const raced=await Promise.race([followed.then(()=>'ran',()=>'ran'),new Promise<string>(r=>setTimeout(()=>r('waiting'),300))]);
 assert.deepEqual([raced,order,service.status().pool!.batches],['waiting',[],0],'/external neither follows nor refuses while the batch in flight holds the turn');
 release();
 assert.deepEqual(await followed,{batch:0,txid:winner});
 assert.deepEqual([order,service.status().pool!.batches],[['batch','external'],1],'the follow took its turn after the tick, though the submitted batch was unresolved');
 service.close();
});

/** The pool's own batch landed, its answer was lost and lookup never confirms; ticks are frozen and `first` is when /external will first see it. `dated` is the indexer's createdAt for its output 0, if any. */
async function ownBatchLost(t:TestContext,dated?:(first:number)=>Date){
 const net=offline(),service=await ready(net,scratch('rollup-epoch-undated-'),keySet('epoch'),'64'),{submit,lookup}=net.transport,{getVtxos}=net.indexer;
 let landed=false;
 net.transport.submit=async(request,first)=>{if(landed)throw new Error('the emulator already knows this batch');landed=true;await submit(request,first);throw new Error('proxy timeout');};
 net.transport.lookup=async()=>undefined;
 t.after(()=>{net.transport.submit=submit;net.transport.lookup=lookup;net.indexer.getVtxos=getVtxos;});
 const spend=epochSpend(deposit(anchors(service),0n)) as {id:string};
 await service.submit(spend as never);
 await until('the batch landed and its lost answer blocks the pool',()=>net.landed.length===1&&net.logs.some(line=>line.includes('proxy timeout')),net);
 const txid=net.landed[0]!.id;
 await freezeTicks(t,['setTimeout','Date']);
 t.mock.method(console,'warn',()=>{});
 const first=Date.now();
 if(dated)net.indexer.getVtxos=async q=>{const {vtxos}=await getVtxos(q);return {vtxos:vtxos.map(v=>v.txid===txid&&v.vout===0?{...v,createdAt:dated(first)}:v)};};
 return {service,spend,txid,first};
}
/** Refused at each offset from first sight in `refused`, followed at `followed`. */
const graceFrom=async(t:TestContext,o:{service:RollupService;txid:string;first:number},refused:number[],followed:number)=>{
 for(const at of refused){t.mock.timers.setTime(o.first+at);await assert.rejects(o.service.external(o.txid),/own batch 0/,`refused ${at/60_000} min after first sight`);}
 t.mock.timers.setTime(o.first+followed);assert.deepEqual(await o.service.external(o.txid),{batch:0,txid:o.txid},`followed ${followed/60_000} min after first sight`);
};

test('/external of the pool\'s own batch is refused while young and followed once the grace runs out, though the indexer gives no landing time',async t=>{
 const lost=await ownBatchLost(t);
 await graceFrom(t,lost,[0,20*60_000],OWN_FOLLOW_GRACE_MS+60_000);
 assert.deepEqual([lost.service.spend(lost.spend.id),chainOnly(batchesOf(lost.service,0,1)[0]!)],[{status:'included',batch:0,txid:lost.txid},false]);
});

test('an indexer landing time that is an Invalid Date keeps the own-batch grace running from first sight',async t=>{
 await graceFrom(t,await ownBatchLost(t,()=>new Date(NaN)),[0,20*60_000],OWN_FOLLOW_GRACE_MS+60_000);
});

test('an indexer landing time at the epoch (1970) keeps the own-batch grace running from first sight',async t=>{
 await graceFrom(t,await ownBatchLost(t,()=>new Date(0)),[0,20*60_000],OWN_FOLLOW_GRACE_MS+60_000);
});

test('a valid indexer landing time before first sight still wins: the grace runs from it',async t=>{
 await graceFrom(t,await ownBatchLost(t,first=>new Date(first-25*60_000)),[0],6*60_000);
});

test('an indexer landing time after first sight cannot stretch the grace: it runs from first sight',async t=>{
 await graceFrom(t,await ownBatchLost(t,first=>new Date(first+365*86400_000)),[0,20*60_000],OWN_FOLLOW_GRACE_MS+60_000);
});

/** Runs the one tick waiting on the frozen loop's mocked clock, then lets it finish. */
const oneTick=async(t:TestContext,wait:typeof setTimeout)=>{t.mock.timers.tick(1000);await new Promise(resolve=>wait(resolve,500));};
const keptPlan=(directory:string,txid:string)=>join(directory,'operator','abandoned',`${txid}.json`);

test('an old spend waits for a kept plan that cannot be read at first, and lands with it',async t=>{
 const {net,id,nullifier,publish,answering,copy}=await abandonedThatLanded(),receipt=await publish(),directory=copy('rollup-epoch-unread-plan-'),path=keptPlan(directory,receipt.txid),text=readFileSync(path,'utf8');
 const plan=JSON.parse(text) as {record:RollupEpochRecord},statement=plan.record.slots.find(s=>s.nullifiers.includes(nullifier))!.publics[0]!;
 openSpendStore(join(directory,'spends')).save({id,status:'pending',nullifier,statement,from:0,at:Date.now()-2*3600_000});
 t.mock.method(console,'warn',()=>{});writeFileSync(path,JSON.stringify({...plan,record:{}}));
 const service=await reopen(net,directory);await new Promise(resolve=>setTimeout(resolve,2500));
 assert.deepEqual(service.spend(id),{status:'pending'},'two sweeps on, it is not taken for gone');
 answering(true);t.after(()=>answering(false));writeFileSync(path,text);
 await until('the kept plan is adopted',()=>service.spend(id)?.status==='included',net);service.close();
});

test('a spend that rode the pool\'s own batch, given up past the grace and followed with the plan\'s own slots, reads included after the follow and after the next tick',async t=>{
 const net=offline(),directory=scratch('rollup-epoch-given-up-'),service=await ready(net,directory,keySet('epoch'),'64'),{submit,lookup}=net.transport,wait=setTimeout;
 let landed=false;
 net.transport.submit=async(request,first)=>{if(landed)throw new Error('the emulator already knows this batch');landed=true;await submit(request,first);throw new Error('proxy timeout');};
 net.transport.lookup=async()=>undefined;
 t.after(()=>{net.transport.submit=submit;net.transport.lookup=lookup;});
 const spend=epochSpend(deposit(anchors(service),0n)) as {id:string};
 await service.submit(spend as never);
 await until('the batch landed and its lost answer blocks the pool',()=>net.landed.length===1&&net.logs.some(line=>line.includes('proxy timeout')),net);
 const txid=net.landed[0]!.id,read={status:'included',batch:0,txid};
 await freezeTicks(t,['setTimeout','Date']);
 t.mock.method(console,'warn',()=>{});
 const first=Date.now();
 await assert.rejects(service.external(txid),/own batch 0/);
 t.mock.timers.setTime(first+OWN_FOLLOW_GRACE_MS+60_000);
 assert.deepEqual(await service.external(txid),{batch:0,txid});
 assert.deepEqual([service.spend(spend.id),chainOnly(batchesOf(service,0,1)[0]!),existsSync(keptPlan(directory,txid))],[read,false,true],'after the follow');
 await oneTick(t,wait);
 assert.deepEqual([service.spend(spend.id),existsSync(keptPlan(directory,txid))],[read,false],'after the next tick, which ran: it removed the kept plan');
});

test('a deposit whose kept plan is corrupt, given up past the grace and followed chain-only, reads included after the follow and after the next tick',async t=>{
 const {net,id,publish,copy}=await abandonedThatLanded(),receipt=await publish(),directory=copy('rollup-epoch-given-up-kept-'),wait=setTimeout,read={status:'included',batch:0,txid:receipt.txid};
 const path=keptPlan(directory,receipt.txid),plan=JSON.parse(readFileSync(path,'utf8'));
 plan.record.slots[0].ctDigest='7';writeFileSync(path,JSON.stringify(plan));
 const service=await reopen(net,directory);
 await freezeTicks(t,['setTimeout','Date']);
 const warn=t.mock.method(console,'warn',()=>{}),first=Date.now();
 try{
  await assert.rejects(service.external(receipt.txid),/abandoned batch 0/);
  t.mock.timers.setTime(first+OWN_FOLLOW_GRACE_MS+60_000);
  assert.deepEqual(await service.external(receipt.txid),{batch:0,txid:receipt.txid});
  assert.deepEqual([service.spend(id),chainOnly(batchesOf(service,0,1)[0]!),warn.mock.calls.some(c=>/do not verify/.test(String(c.arguments[0])))],[read,true,true],'after the follow');
  await oneTick(t,wait);
  assert.deepEqual([service.spend(id),existsSync(path)],[read,false],'after the next tick, which ran: it removed the kept plan');
 }finally{service.close();}
});

test('/external of the pool\'s own batch whose answer was lost settles it from its plan, and its spend reads included',async t=>{
 const net=offline(),service=await ready(net,scratch('rollup-epoch-own-'),keySet('epoch'),'64'),found=new Map<string,StockNativeReceipt>(),{submit,lookup}=net.transport;
 let indexed=false,looked=0;
 net.transport.submit=async(request,first)=>{found.set(request.arkTx,await submit(request,first));throw new Error('proxy timeout');};
 net.transport.lookup=async request=>{if(!indexed)return undefined;looked++;return found.get(request.arkTx);};
 t.after(()=>{net.transport.submit=submit;net.transport.lookup=lookup;});
 const spend=epochSpend(deposit(anchors(service),0n)) as {id:string};
 await service.submit(spend as never);
 await until('the batch landed and its lost answer blocks the pool',()=>net.landed.length===1&&net.logs.some(line=>line.includes('proxy timeout')),net);
 const txid=net.landed[0]!.id;
 await freezeTicks(t);
 indexed=true;
 assert.deepEqual(await service.external(txid),{batch:0,txid});
 assert.deepEqual([service.spend(spend.id),chainOnly(batchesOf(service,0,1)[0]!),looked],[{status:'included',batch:0,txid},false,1],'only the follow looked the batch up');
});

test('/external fills in a batch it followed chain-only, and /batches then serves the full record',async t=>{
 const net=offline(),keys=keySet('epoch'),directory=scratch('rollup-epoch-enriched-');
 (await ready(net,directory,keys,'64')).close();
 const saved=JSON.parse(readFileSync(join(directory,'genesis.json'),'utf8')),leaves=await loadRollupEpochLeaves(DEFAULT_VM_BINARY,join(directory,'spec.json')),stub={prove:async()=>proof};
 const published=scratch('rollup-epoch-publisher-');
 const other=await openRollupEpochOperator({directory:published,epochLen:64,genesis:saved.archive,leaves,token,serverKey:hex.decode(serverKey),emulatorKey:hex.decode(emulatorKey),exitDelay,checkpoint,hash,
  pin:rollupEpochPin({leaves,manifest:readFileSync(join(directory,'keys','manifest.json')),checkpoint:checkpoint.script,genesisTxid:saved.txid,serverKey,emulatorKey}),
  clientKey:{spend:{},join:{},recover:{}},prover:{spend:stub,join:stub,recover:stub},transport:net.transport,signDeposits:async()=>undefined,verify:async()=>true,batchWaitMs:0});
 t.after(()=>other.close());
 await other.submit(epochSpend(deposit(other.state,0n)));
 other.addPadding(Array.from({length:BATCH_SLOTS-1},()=>({...epochSpend(deposit(other.state,0n)) as object,receivedAt:Infinity}) as never));
 assert.ok('txid' in (await other.tick())!);
 const winner=net.landed.at(-1)!.id,record=JSON.parse(readFileSync(join(published,'batches','0.json'),'utf8')) as RollupEpochRecord;
 const service=await ready(net,directory,keys);
 assert.deepEqual(await service.external(winner),{batch:0,txid:winner},'followed chain-only from the transaction alone');
 assert.equal(chainOnly(batchesOf(service,0,1)[0]!),true);
 assert.deepEqual(await service.external(winner,record.slots as never),{batch:0,txid:winner},'its real slots fill the record in');
 const served=batchesOf(service,0,1)[0]!;
 assert.deepEqual([chainOnly(served),served.slots.map(s=>s.commitments)],[false,record.slots.map(s=>s.commitments)],'/batches serves the full record');
 assert.deepEqual(decodeEpochScan(base64.decode(service.scan(0,1).data),0,64).map(e=>e.root),[BigInt(served.noteBlockRoot)],'/scan still checks that block root against the live note tree');
 assert.deepEqual([service.status().pool!.batches,service.status().pool!.root],[1,String(other.state.latestRoot())],'nothing was followed twice, and the state is the one the batch committed to');
 service.close();
});

test('a deposit whose abandoned batch the network never saw stays dropped, even as the next batch settles',async()=>{
 const {net,id,directory}=await abandonedOffNetwork(),service=await reopen(net,directory);
 const next=epochSpend(deposit(EpochState.genesis(hash,64),0n));
 await service.submit(next);
 await until('the next batch lands',()=>service.spend((next as Stored).id)?.status==='included',net);
 assert.deepEqual(service.spend(id),{status:'dropped',reason:'The network kept refusing the batch with this deposit.'},'nothing the pool landed carried its slot');
 service.close();
});

test('a rebuilt spend of the same note that lands leaves the dropped original dropped',async()=>{
 const {net,directory,service:first}=await bakedPool({epochLen:64,batches:63,record:epochRecord(64)}),note=dummyInput();
 const stale=epochSpend(deposit(anchors(first),0n,{inputs:[note]}));
 await first.submit(epochSpend(deposit(anchors(first),0n)));
 await until('the batch that ends epoch 0 lands',()=>first.status().pool!.batches===64,net);
 const rebuilt=epochSpend(deposit(anchors(first),0n,{inputs:[note]}));
 first.close();
 pendingOnDisk(directory,stale,rebuilt);
 const [staleId,rebuiltId]=[stale,rebuilt].map(s=>(s as Stored).id) as [string,string];
 assert.equal(String((stale as Stored).slot.nullifiers[0]),String((rebuilt as Stored).slot.nullifiers[0]),'one note, two slots');
 const service=await reopen(net,directory);
 await until('the rebuild lands',()=>service.spend(rebuiltId)?.status==='included',net);
 assert.deepEqual(service.spend(rebuiltId),{status:'included',batch:64,txid:batchesOf(service,64,1)[0]!.txid},'the rebuild names the batch that carried it');
 const settled=service.spend(staleId)!;
 assert.equal(settled.status,'dropped','that batch carried the note, but not this spend\'s own slot');
 assert.match(settled.reason!,/could not be re-admitted/);
});

test('a restart and the sweep settle a pending spend by the slot a batch carried, not by its note',async()=>{
 const {net,directory,service:first}=await bakedPool({epochLen:64,batches:10,record:epochRecord(64)}),note=dummyInput();
 const twin=epochSpend(deposit(anchors(first),0n,{inputs:[note]})),landedTwin=epochSpend(deposit(anchors(first),0n,{inputs:[note]}));
 const own=epochSpend(deposit(anchors(first),0n)),[twinId,ownId]=[twin,own].map(s=>(s as Stored).id) as [string,string];
 const built=first.status().pool!.batches,spare=epochSpend(deposit(anchors(first),0n));
 for(const s of [landedTwin,own,spare]){await first.submit(s);await until('the spend lands',()=>first.spend((s as Stored).id)?.status==='included',net);}
 const settled=first.spend(ownId)!,later=first.spend((spare as Stored).id)!.batch!;
 first.close();
 // A batch a lagging indexer clock dated to the epoch: it sits above the record that carries `own`, and must not end the walk.
 const dated=join(directory,'operator','batches',`${later}.json`);
 writeFileSync(dated,JSON.stringify({...JSON.parse(readFileSync(dated,'utf8')),at:1}));
 const store=openSpendStore(join(directory,'spends'));
 const pending=(id:string,s:Stored,from:number,body=false)=>store.save({id,status:'pending',nullifier:String(s.slot.nullifiers[0]),statement:String(s.publics[0]),from,at:Date.now(),...(body?{spend:encodeEpochSpend(s as never)}:{})});
 // Left pending as a crash before settling would: `own` landed itself, `twin`'s note was spent by the copy that landed.
 pending(ownId,own as Stored,settled.batch!,true);pending(twinId,twin as Stored,built,true);
 pending('swept-own',own as Stored,settled.batch!);pending('swept-twin',twin as Stored,built);
 const service=await reopen(net,directory);
 assert.deepEqual(service.spend(ownId),settled,'restore reads the batch its own slot is in');
 assert.deepEqual([service.spend(twinId)!.status,service.spend(twinId)!.batch],['dropped',undefined],'another spend of the note landed, so this one never can');
 assert.match(service.spend(twinId)!.reason!,/can never land/);
 await until('the sweep settles the records restore skipped',()=>['swept-own','swept-twin'].every(id=>service.spend(id)?.status!=='pending'),net);
 assert.deepEqual(service.spend('swept-own'),settled,'the sweep reads the same batch');
 assert.equal(service.spend('swept-twin')!.status,'dropped','and drops the one no batch carried');
 service.close();
});

test('an epoch genesis writes version 2 and reads back as epoch',()=>{
 const head={txid:'55'.repeat(32),vout:0,value:1000,sourceTxHex:'abcd'},keys={serverKey:'66'.repeat(32),emulatorKey:'77'.repeat(32)};
 const written=JSON.stringify(rollupGenesisOf({token,head,...keys,epochLen:128}));
 assert.equal(written,`{"version":2,"token":"${token}","txid":"${'55'.repeat(32)}","serverKey":"${'66'.repeat(32)}","emulatorKey":"${'77'.repeat(32)}","archive":{"version":1,"head":{"txid":"${'55'.repeat(32)}","vout":0,"value":1000,"sourceTxHex":"abcd"},"reserves":{},"batches":0},"epochLen":128}`);
 assert.equal(rollupEpochLenOf({genesis:JSON.parse(written),epochLen:64}),128,'the persisted length, not the option');
});

test('each epoch proving name serves its own circuit',()=>{
 const files=Object.fromEntries(EPOCH_KEY_FILES.map(n=>[n,sha(n)])),pair=(c:string)=>({wasm:sha(`${c}.wasm`),zkey:sha(`${c}.zkey`)});
 assert.deepEqual(rollupProvingOf(files),{spend:pair('epoch-spend'),join:pair('epoch-join'),batch:pair('epoch-batch-spend'),batchJoin:pair('epoch-batch-join'),batchRecover:pair('epoch-batch-recover')});
});

test('the epoch journal pin keeps its fingerprint',()=>{
 const leaves={batch:Uint8Array.of(1),batchJoin:Uint8Array.of(2),reserve:Uint8Array.of(3),renew:Uint8Array.of(4),batchRecover:Uint8Array.of(5)};
 const inputs={leaves,manifest:Buffer.from('manifest'),checkpoint:Uint8Array.of(0x51),genesisTxid:'55'.repeat(32),serverKey:'66'.repeat(32),emulatorKey:'77'.repeat(32)};
 assert.equal(stockJournalFingerprint(rollupEpochPin(inputs)),EPOCH_PIN_FINGERPRINT);
});

type FeeConfig=NonNullable<Parameters<typeof openRollupService>[0]['depositFee']>;
const feeWallet=(seed:bigint)=>{const viewSecret=x25519.utils.randomSecretKey(),recipient=rollupRecipientOf(hash,seed,seed+1n,viewSecret);return {recipient,viewSecret,address:rollupAddressOf(recipient),viewKey:viewKeyOf(recipient.owner,viewSecret)};};
const feeOf=(wallet:ReturnType<typeof feeWallet>,schedule={fixedSats:100,bps:0}):FeeConfig=>({address:wallet.address,viewKey:wallet.viewKey,...schedule});
async function openBlocked(t:TestContext,depositFee:FeeConfig){
 const service=await offline().open(scratch('rollup-fee-blocked-'),keySet('epoch'),64,{depositFee});
 t.after(()=>service.close());await service.step();return service;
}

test('a pool with no deposit fee configured serves the same /status keys as before',async()=>{
 const net=offline(),service=await ready(net,scratch('rollup-fee-off-'),keySet('epoch'),'64'),{pool}=await (await (await listen(service))('/api/rollup/status')).json();
 assert.deepEqual(Object.keys(pool).sort(),[...POOL_KEYS,...EPOCH_POOL_KEYS].sort(),'as before, plus instance on purpose: the opening a wallet compares a 404 against');
 assert.equal('depositFee' in pool,false);
 assert.deepEqual(net.logs.filter(m=>/deposit fee/i.test(m)),[],'with nothing configured there is nothing to warn about');
});

test('a configured deposit fee is advertised with its address and never its view key',async()=>{
 const wallet=feeWallet(1n),service=await ready(offline(),scratch('rollup-fee-'),keySet('epoch'),'64',{depositFee:feeOf(wallet,{fixedSats:100,bps:25})}),request=await listen(service);
 const body=await (await request('/api/rollup/status')).text(),{pool}=JSON.parse(body);
 assert.deepEqual(pool.depositFee,{fixedSats:100,bps:25,address:wallet.address});
 assert.deepEqual(parseDepositFee(pool.depositFee),pool.depositFee,'a wallet reads back exactly what the pool advertises');
 assert.deepEqual(Object.keys(pool).sort(),[...POOL_KEYS,...EPOCH_POOL_KEYS,'depositFee'].sort());
 for(const secret of [wallet.viewKey,hex.encode(wallet.viewSecret)])assert.ok(!body.includes(secret),'the view key stays out of /status');
});

test('a fee address whose view key is not its own stops the pool from opening',async t=>{
 const mine=feeWallet(1n),other=feeWallet(2n),service=await openBlocked(t,{...feeOf(mine),viewKey:other.viewKey}),status=service.status();
 assert.deepEqual([status.phase,service.ready(),status.pool],['blocked',false,undefined]);
 assert.match(status.message,/view key belongs to another wallet than the deposit fee address: the owners differ/);
 assert.ok(!JSON.stringify(status).includes(other.viewKey),'the message does not repeat the key');
});

test('a fee schedule of zero sats and zero bps is not advertised, and the log says the fee is off',async()=>{
 const net=offline(),service=await ready(net,scratch('rollup-fee-'),keySet('epoch'),'64',{depositFee:feeOf(feeWallet(1n),{fixedSats:0,bps:0})});
 assert.equal('depositFee' in service.status().pool!,false);
 assert.equal(net.logs.filter(m=>/deposit fee is off/.test(m)).length,1,'one warning, when the service opens');
});

test('a malformed deposit fee configuration stops the pool from opening, and the message names the part',async t=>{
 const mine=feeWallet(1n),other=feeWallet(2n),good=feeOf(mine);
 const cases:[string,Partial<FeeConfig>,RegExp][]=[
  ['an address that does not parse',{address:'shrol2xyz'},/deposit fee address is not/],
  ['a view key and no address',{address:''},/deposit fee address is not/],
  ['a view key mistyped into the address field',{address:mine.viewKey.slice(0,-1)+(mine.viewKey.endsWith('q')?'p':'q')},/deposit fee address is not/],
  ['a view key that does not parse',{viewKey:'shview2xyz'},/deposit fee view key is not/],
  ['an address and no view key',{viewKey:''},/deposit fee view key is not/],
  ['a fixed fee and neither an address nor a view key, as the environment hands it over',{address:'',viewKey:'',fixedSats:100},/deposit fee address is not/],
  ['a misspelled variable, as the environment hands it over',{...rollupDepositFeeFromEnv({SHIELDED_DEPOSIT_FEE_BP:'25'})},/no variable SHIELDED_DEPOSIT_FEE_BP;/],
  ['a number that is not plain digits, as the environment hands it over',{...rollupDepositFeeFromEnv({SHIELDED_DEPOSIT_FEE_SATS:'0x64'})},/SHIELDED_DEPOSIT_FEE_SATS must be plain decimal digits/],
  ['this owner\'s view key with another view secret',{viewKey:viewKeyOf(mine.recipient.owner,x25519.utils.randomSecretKey())},/the view secret differs/],
  ['a zero schedule, which does not excuse another wallet\'s view key',{fixedSats:0,viewKey:other.viewKey},/the owners differ/],
  ...([['fractional',1.5],['negative',-1],['not a number',NaN],['unsafe',2**53]] as const).map(([why,fixedSats])=>[`a ${why} fixed fee`,{fixedSats},/deposit fee sats must be/] as [string,Partial<FeeConfig>,RegExp]),
  ...([['above 100%',10_001],['negative',-1],['fractional',0.5],['not a number',NaN]] as const).map(([why,bps])=>[`bps ${why}`,{bps},/deposit fee bps must be/] as [string,Partial<FeeConfig>,RegExp]),
 ];
 for(const [why,change,message] of cases){
  const config={...good,...change},service=await openBlocked(t,config),status=service.status();
  assert.equal(status.phase,'blocked',`${why}: ${status.message}`);
  assert.equal(service.ready(),false,why);
  assert.match(status.message,message,why);
  for(const text of [config.address,config.viewKey])if(text)assert.ok(!JSON.stringify(status).includes(text),`${why}: the message does not repeat what was configured`);
 }
});

test('the pool gives its operator the fee schedule and the fee wallet, so a deposit must pay that wallet what the schedule asks',async()=>{
 const net=offline(),wallet=feeWallet(1n),service=await ready(net,scratch('rollup-fee-'),keySet('epoch'),'64',{depositFee:feeOf(wallet,{fixedSats:100,bps:50})}),sats=100_000;
 const payer=rollupRecipientOf(hash,11n,13n,x25519.utils.randomSecretKey()),ref={...net.fund(userTree.pkScript,sats),tapTree:hex.encode(userTree.encode()),leaf:hex.encode(collab)};
 const shield=async(fee?:bigint)=>{
  const state=anchors(service),built=await epochTransfer(hash,{rPrev:state.nextAnchorRoot(),rCur:{epoch:state.epoch,root:state.latestRoot()},sel:[],ask:0n,nk:0n,self:payer,request:{deposit:BigInt(sats),...(fee?{to:{recipient:wallet.recipient,amount:fee}}:{})}});
  return {id:hex.encode(randomBytes(16)),slot:built.slot,publics:built.witness.publicSignals,proof,ciphertext:built.ciphertext,coin:await service.depositCoin(ref)} as never;
 };
 // 500 sats is the bps share of 100,000; swapping the two numbers would owe 1,000, and a wrong owner or view secret would read the 200 as 0.
 const owes=(paid:number)=>(error:unknown)=>rejection('fee-missing')(error)&&(error as Error).message.includes(`owes a 500-sat deposit fee to this pool; this one carries ${paid}.`);
 await assert.rejects(service.submit(await shield()),owes(0));
 await assert.rejects(service.submit(await shield(200n)),owes(200));
 const paid:{id:string}=await shield(500n);
 await service.submit(paid as never);
 assert.ok(service.spend(paid.id),'the deposit that pays the full fee is admitted and tracked');
});

test('the environment asks for a deposit fee whenever any part of one is set, and hands a misspelled name or a non-decimal number on to be refused',()=>{
 const asked=(set:Record<string,string>)=>rollupDepositFeeFromEnv(Object.fromEntries(Object.entries(set).map(([name,value])=>['SHIELDED_DEPOSIT_FEE_'+name,value])));
 const problem=(set:Record<string,string>)=>asked(set)?.problem??'';
 for(const set of [{},{SATS:'0'},{BPS:'0'},{SATS:'0',BPS:'0'},{SATS:'',BPS:' '},{ADDRESS:'',VIEW_KEY:'  '}] as Record<string,string>[])assert.equal(asked(set),undefined,`${JSON.stringify(set)} asks for no fee`);
 const none={address:'',viewKey:'',fixedSats:0,bps:0};
 assert.deepEqual(asked({ADDRESS:'a'}),{...none,address:'a'});
 assert.deepEqual(asked({VIEW_KEY:'v'}),{...none,viewKey:'v'});
 assert.deepEqual(asked({SATS:'100'}),{...none,fixedSats:100});
 assert.deepEqual(asked({BPS:'25'}),{...none,bps:25});
 assert.deepEqual(asked({ADDRESS:' a\n',VIEW_KEY:' v ',SATS:' 100\t',BPS:'25'}),{address:'a',viewKey:'v',fixedSats:100,bps:25},'the strings are trimmed');
 assert.deepEqual(asked({ADDRESS:'a',VIEW_KEY:'v'}),{address:'a',viewKey:'v',fixedSats:0,bps:0},'both numbers default to 0');
 for(const stray of ['BP','FIXED_SATS','ADRESS','SAT'])for(const rest of [{},{BPS:'0'},{ADDRESS:'a',VIEW_KEY:'v',SATS:'100'}] as Record<string,string>[])
  assert.match(problem({...rest,[stray]:'25'}),new RegExp(`no variable SHIELDED_DEPOSIT_FEE_${stray};`),`${stray} is no fee variable, and a fee it would have set must not read as off`);
 assert.match(problem({BP:''}),/no variable SHIELDED_DEPOSIT_FEE_BP;/,'a stray is refused by its name, whatever its value');
 for(const bad of ['abc','-1','1.5','Infinity','0x64','1e2',' 1 2','+5','1_000'])for(const name of ['SATS','BPS'])
  assert.match(problem({[name]:bad}),new RegExp(`SHIELDED_DEPOSIT_FEE_${name} must be plain decimal digits`),`${name}=${bad} is refused by name, not read as a number`);
 assert.match(problem({SATS:'0x64',BPS:'1e2'}),/SHIELDED_DEPOSIT_FEE_SATS and SHIELDED_DEPOSIT_FEE_BPS must be plain decimal digits/);
 assert.deepEqual(asked({SATS:'007'}),{...none,fixedSats:7},'plain digits are plain digits');
});

test("a stripped sign request is accepted, keeps only the depositor's signature, and the merged batch still verifies",async()=>{
 const dir=scratch('rollup-sign-');cpSync(keySet('epoch'),join(dir,'keys'),{recursive:true});writeFileSync(join(dir,'spec.json'),JSON.stringify(rollupSpecOf(token,serverKey)));
 const leaves=await loadRollupEpochLeaves(DEFAULT_VM_BINARY,join(dir,'spec.json')),pool=rollupEpochPoolTree(hex.decode(serverKey),hex.decode(emulatorKey),leaves,exitDelay);
 const fixture=JSON.parse(readFileSync('tools/vm/testdata/rollup-covenant-snarkjs.json','utf8')) as {newPacket:string;slots:{proof:SnarkProof;publicSignals:string[]}[];batch:{proof:SnarkProof}};
 const depositors=await Promise.all(Array.from({length:BATCH_SLOTS},async(_,i)=>{
  const key=SingleKey.fromHex((0x40+i).toString(16).repeat(32)),user=await key.xOnlyPublicKey(),collab=MultisigTapscript.encode({pubkeys:[user,hex.decode(serverKey)]}).script;
  return {key,collab,tree:new VtxoScript([collab,CSVMultisigTapscript.encode({timelock:{type:'seconds',value:2048n},pubkeys:[user]}).script])};
 }));
 // About 5.7 KB, as a pool payout's batch transaction is with its witness: the full request then carries one copy per deposit.
 const head=offlineNativeFixture([{script:pool.tree.pkScript,amount:100_330n}]),payout=offlineNativeFixture(depositors.map(d=>({script:d.tree.pkScript,amount:1000n})),[new UnknownPacket(0x7e,new Uint8Array(5_200))]);
 const built=buildRollupBatchTx({head:{txid:head.id,vout:0,value:100_330,sourceTx:head.toBytes(),tapTree:pool.tree.encode(),leaf:pool.tree.findLeaf(hex.encode(pool.batch))},token,leaves,checkpoint,
  deposits:depositors.map((d,vout)=>({txid:payout.id,vout,value:1000,sourceTx:payout.toBytes(),tapTree:d.tree.encode(),leaf:d.tree.findLeaf(hex.encode(d.collab))})),legs:depositors.map(()=>({deposit:1000n,withdraw:0n,asset:false})),
  witness:rollupWitness(fixture.batch.proof,fixture.slots.map(s=>({proof:s.proof,publics:s.publicSignals.map(BigInt)}))),newPacket:hex.decode(fixture.newPacket)});
 const arkTx=base64.encode(built.arkTx.toPSBT()),checkpoints=built.checkpoints.map(tx=>base64.encode(tx.toPSBT())),idOf=(psbt:string)=>Transaction.fromPSBT(base64.decode(psbt)).id;
 const merged=Transaction.fromPSBT(base64.decode(arkTx)),fromFull=Transaction.fromPSBT(base64.decode(arkTx)),signed=[...checkpoints],first=merged.inputsLength-depositors.length;
 for(const [i,{key}] of depositors.entries()){
  const vin=first+i,payload=await signDeposit(key,{status:'signing',arkTx,checkpoint:checkpoints[vin],checkpoints,vin}),stripped=Transaction.fromPSBT(base64.decode(payload.arkTx));
  const full=await key.sign(Transaction.fromPSBT(base64.decode(arkTx)),[vin]);
  assert.ok(Buffer.byteLength(JSON.stringify(payload))<=16_384,String(Buffer.byteLength(JSON.stringify(payload))));
  assert.ok(Buffer.byteLength(JSON.stringify({arkTx:base64.encode(full.toPSBT()),checkpoint:payload.checkpoint}))>65_536);
  assert.deepEqual([idOf(payload.arkTx),idOf(payload.checkpoint)],[idOf(arkTx),idOf(checkpoints[vin]!)]);
  assert.deepEqual(Array.from({length:stripped.inputsLength},(_,n)=>stripped.getInput(n).tapScriptSig?.map(([,sig])=>sig.length)),Array.from({length:stripped.inputsLength},(_,n)=>n===vin?[64]:undefined));
  merged.updateInput(vin,{tapScriptSig:stripped.getInput(vin).tapScriptSig});fromFull.updateInput(vin,{tapScriptSig:full.getInput(vin).tapScriptSig});signed[vin]=payload.checkpoint;
 }
 const request={arkTx:base64.encode(merged.toPSBT()),checkpoints:signed};
 assert.deepEqual(depositors.map((_,i)=>stockCustomerSigned(request,serverKey,first+i)),depositors.map(()=>true));
 verifyStockCustomerSignatures(request,serverKey);
 assert.equal(stockSignedWeights(request,true).ark,stockSignedWeights({arkTx:base64.encode(fromFull.toPSBT()),checkpoints:signed},true).ark);
});
