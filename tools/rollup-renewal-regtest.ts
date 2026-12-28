import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {cpSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import test from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {parseEnv} from 'node:util';
import {ArkAddress,asset,EsploraProvider,Extension,RestArkProvider,RestIndexerProvider,SingleKey,Transaction} from '@arkade-os/sdk';
import {schnorr} from '@noble/curves/secp256k1.js';
import {base64,hex} from '@scure/base';
import {EpochState} from '../packages/protocol/src/rollup/epoch.ts';
import {ROLLUP_STATE_PACKET,rollupEpochPoolTree} from '../src/rollup/covenant.ts';
import type {RollupArchive} from '../src/rollup/epoch-operator.ts';
import {spentCoins} from '../src/rollup/external.ts';
import {DEFAULT_VM_BINARY,loadRollupEpochLeaves} from '../src/rollup/leaves.ts';
import {openRollupRenewalJournal} from '../src/rollup/renewal-journal.ts';
import {leftoverRenewal,renewedRollupPool,renewRollupPool,rollupPoolPoints} from '../src/rollup/renewal.ts';
import {rollupSpecOf} from '../src/rollup/service.ts';
import {openCustomerArkWallet,withArkWallet} from '../src/stock/ark-wallet.ts';
import {hash,keySet,le32,scratch} from '../tests/fixtures/epoch-service.ts';

// Opt in with an isolated arkade-regtest checkout. Only its faucet funds this ephemeral operator.
test('an operator renews a pool head and its reserve, then reconstructs them from the indexer',{timeout:500_000},async t=>{
 const root=process.env.SHIELDED_REGTEST_ROOT;
 assert(root,'Set SHIELDED_REGTEST_ROOT to a local arkade-regtest checkout.');
 const envFile=resolve(root,'..','.env.regtest'),env=parseEnv(readFileSync(envFile,'utf8'));
 assert(env.REGTEST_PROJECT&&env.REGTEST_CONTAINER_PREFIX&&env.REGTEST_PROJECT!=='arkade-regtest','Use a separate regtest project and container prefix.');
 const local=(port:string)=>{assert.match(port,/^[0-9]{2,5}$/);return 'http://127.0.0.1:'+port;};
 const arkUrl=local(env.ARKD_PORT!),emulatorUrl=local(env.EMULATOR_PORT!),esplora=new EsploraProvider(local(env.MEMPOOL_WEB_PORT!)+'/api',{forcePolling:true});
 const info=async(url:string)=>(await fetch(url+'/v1/info',{redirect:'error',signal:AbortSignal.timeout(6000)})).json();
 const [ar,em]=await Promise.all([info(arkUrl),info(emulatorUrl)]);
 assert.equal(ar.network,'regtest');
 const network={network:'regtest',arkUrl,emulatorUrl} as const;
 const ark=new RestArkProvider(arkUrl),indexer=new RestIndexerProvider(arkUrl);
 const {fees}=await ark.getInfo();
 assert.equal(fees.intentFee.offchainInput,'amount * 0.01');
 assert.equal(fees.intentFee.offchainOutput,'0.0');
 const identity=SingleKey.fromHex(randomBytes(32).toString('hex')),secret=randomBytes(32);
 const open=()=>openCustomerArkWallet(identity,network,esplora);
 const balance=()=>withArkWallet(open,async w=>w.coins.reduce((sum,c)=>sum+c.amount,0));
 const {wallet}=await open();
 t.after(()=>{void wallet.dispose().catch(()=>{});});
 const boarding=await wallet.getBoardingAddress();
 assert.match(boarding,/^bcrt1/);
 const cli=(...args:string[])=>execFileSync(process.execPath,[join(root,'regtest.mjs'),...args,'--env',envFile],{cwd:root,env:{...process.env,...env}});
 cli('faucet',boarding,'0.021','--confirm');
 cli('mine','5');
 const confirmed=async()=>(await wallet.getBoardingUtxos()).some(c=>c.status.confirmed&&c.value===2_100_000);
 for(let i=0;i<60&&!await confirmed();i++)await wait(500);
 assert(await confirmed(),'The regtest faucet payment is not confirmed in Esplora.');
 await wallet.settle();
 const token=(await wallet.assetManager.issue({amount:1n})).assetId,reserve=(await wallet.assetManager.issue({amount:10n})).assetId;
 const dir=scratch('rollup-renewal-'),spec=join(dir,'spec.json');
 cpSync(keySet('epoch'),join(dir,'keys'),{recursive:true});
 writeFileSync(spec,JSON.stringify(rollupSpecOf(token,hex.encode(schnorr.getPublicKey(secret)))));
 const leaves=await loadRollupEpochLeaves(DEFAULT_VM_BINARY,spec);
 const server=hex.decode(ar.signerPubkey.slice(2)),delay=Number(ar.unilateralExitDelay);
 const pool=rollupEpochPoolTree(server,hex.decode(em.signerPubkey.slice(2)),leaves,{type:delay<512?'blocks':'seconds',value:delay});
 const recipient={address:new ArkAddress(server,pool.tree.pkScript.subarray(2),'tark').encode(),tapTree:pool.tree.encode()};
 const other=(await wallet.assetManager.issue({amount:7n})).assetId;
 const parked=await wallet.send({recipients:[{...recipient,amount:99_000,assets:[{assetId:other,amount:7n}]}]});
 const packet=Uint8Array.from([...le32(EpochState.genesis(hash,64).commitment()),...le32(0n),...le32(0n)]);
 const txid=await wallet.send({recipients:[
  {...recipient,amount:1000,assets:[{assetId:token,amount:1n}],extensions:[{type:ROLLUP_STATE_PACKET,payload:packet}]},
  {...recipient,amount:330,assets:[{assetId:reserve,amount:10n}]},
 ]});
 const raw=async(ids:string[])=>(await indexer.getVirtualTxs(ids)).txs.map(r=>Transaction.fromPSBT(base64.decode(r)));
 const verify=async(id:string)=>{
  const [tx]=await raw([id]);
  assert(tx);
  assert.equal(tx.id,id);
  const ext=Extension.fromTx(tx);
  assert.deepEqual(ext.getPacketByType(ROLLUP_STATE_PACKET)!.serialize(),packet);
  const assets=asset.Packet.fromBytes(ext.getPacketByType(asset.Packet.PACKET_TYPE)!.serialize());
  for(const [vout,assetId,amount,sats] of [[0,token,1n,1000n],[1,reserve,10n,330n]] as const){
   const out=tx.getOutput(vout);
   assert.equal(out.amount,sats);
   assert.equal(hex.encode(out.script!),hex.encode(pool.tree.pkScript));
   const group=assets.groups.find(g=>g.assetId?.toString()===assetId);
   assert.deepEqual(group?.outputs.map(o=>[o.vout,o.amount]),[[vout,amount]]);
  }
  return tx;
 };
 const tx=await verify(txid),checkpoints=Array.from({length:tx.inputsLength},(_,i)=>hex.encode(tx.getInput(i).txid!));
 const parents=await raw(checkpoints),inputs=spentCoins(tx,checkpoints.map(id=>parents.find(p=>p.id===id)!));
 const spent=(await indexer.getVtxos({outpoints:inputs})).vtxos;
 for(const [i,p] of inputs.entries()){
  const coin=spent.find(v=>v.txid===p.txid&&v.vout===p.vout);
  assert(coin?.isSpent);
  assert.equal(coin.spentBy,checkpoints[i]);
  assert.equal(coin.arkTxId,txid);
 }
 const sourceTxHex=hex.encode(tx.toBytes(true,true)),head={txid,vout:0,value:1000,sourceTxHex};
 const [otherTx]=await raw([parked]);
 assert.equal(otherTx.id,parked);
 assert.equal(otherTx.getOutput(0).amount,99_000n);
 assert.equal(hex.encode(otherTx.getOutput(0).script!),hex.encode(pool.tree.pkScript));
 const untouched={txid:parked,vout:0,value:99_000,amount:'7',sourceTxHex:hex.encode(otherTx.toBytes(true,true))};
 const carried={head,reserves:{[reserve]:{txid,vout:1,value:330,amount:'10',sourceTxHex}}};
 const archive:RollupArchive={version:1,head,reserves:{...carried.reserves,[other]:untouched},batches:0};
 const before=await balance();
 const interrupted=join(dir,'renewal.json'),saved=join(dir,'relocated.json');
 const archived=():RollupArchive=>existsSync(saved)?JSON.parse(readFileSync(saved,'utf8')):archive;
 const journal=(owner:AbortController,getVtxos?:RestIndexerProvider['getVtxos'],renewal?:Parameters<typeof openRollupRenewalJournal>[0]['renewal'])=>{
  const reader=new RestIndexerProvider(arkUrl);
  return openRollupRenewalJournal({directory:dir,signal:owner.signal,token,pool:pool.tree,arkUrl,archive:archived,renewal,
   indexer:{getVtxos:getVtxos??reader.getVtxos.bind(reader),getVirtualTxs:reader.getVirtualTxs.bind(reader)},
   relocate:async coins=>{writeFileSync(saved,JSON.stringify({...archive,...coins}),{flag:'wx'});owner.abort();},
   log:message=>t.diagnostic(message)});
 };
 const opArgs={network,identity,operatorSecret:secret,pool:pool.tree,renewLeaf:pool.renew,leaves,token,archive,reserves:[reserve],providers:{wallet:open}};
 const points=rollupPoolPoints(archive),closing=new AbortController(),delayed=new RestArkProvider(arkUrl);
 let accepted!:(hash:string)=>void;
 const expected=new Promise<string>(resolve=>{accepted=resolve;});
 delayed.registerIntent=async request=>{
  const id=await ark.registerIntent(request);
  closing.abort();
  accepted(createHash('sha256').update(id).digest('hex'));
  return id;
 };
 const observe=async(expected:Promise<string>)=>{
  const watch=new AbortController(),signal=AbortSignal.any([watch.signal,t.signal,AbortSignal.timeout(90_000)]);
  let batch='';
  try{
   for await(const e of ark.getEventStream(signal,points.map(p=>`${p.txid}:${p.vout}`))){
    if(e.type==='batch_started'&&e.intentIdHashes.includes(await expected))batch=e.id;
    if(batch&&e.type==='batch_failed'&&e.id===batch){
     assert.match(e.reason,/not enough intent confirmations/i);
     return;
    }
   }
   assert.fail('The unconfirmed registration never reached a failed batch.');
  }finally{watch.abort();}
 };
 await Promise.all([observe(expected),assert.rejects(renewRollupPool({...opArgs,providers:{wallet:open,ark:delayed},signal:closing.signal,
  onIntent:()=>assert.fail('A closed operator received the late registration.')}),e=>e instanceof Error&&e.cause instanceof DOMException&&e.cause.name==='AbortError')]);
 assert(!existsSync(interrupted));
 assert.equal(await balance(),before);
 t.diagnostic('arkd accepted the registration before shutdown. Its batch failed without confirmation, a journal write or a fee.');
 const stalled=new RestArkProvider(arkUrl),joined=new AbortController(),active=journal(joined);
 stalled.getEventStream=async function*(signal,topics){
  for await(const event of ark.getEventStream(signal,topics)){
   if(event.type==='batch_started'||event.type==='batch_failed')yield event;
  }
 };
 const readPending=()=>JSON.parse(readFileSync(interrupted,'utf8'));
 const record=(intentId:string,flushed?:true)=>active.record({intentId,head:{txid,vout:0},reserves:[reserve],flushed});
 await assert.rejects(renewRollupPool({...opArgs,providers:{wallet:open,ark:stalled},signal:joined.signal,
  onIntent:record,onBatchFailed:id=>record(id,true)}),/nonce collection/i);
 assert.equal(readPending().flushed,true);
 joined.abort();
 await journal(new AbortController()).settle();
 assert(!existsSync(interrupted));
 assert.equal(await balance(),before);
 t.diagnostic('The active listener confirmed its batch but withheld nonces. Restart recovered the observed failure without a fee.');
 const first=new AbortController(),initial=journal(first);
 const firstId=async(intentId:string)=>{
  initial.record({intentId,head:{txid,vout:0},reserves:[reserve]});
  first.abort();
  throw new Error('test shutdown before joining the batch');
 };
 await assert.rejects(renewRollupPool({...opArgs,signal:first.signal,onIntent:firstId}),/test shutdown before joining the batch/);
 const prior=readPending();
 assert(prior.intentId.length);
 const oldHead=async()=>(await new RestIndexerProvider(arkUrl).getVtxos({outpoints:[points[0]]})).vtxos.find(c=>c.txid===points[0].txid&&c.vout===points[0].vout);
 assert.equal(leftoverRenewal(prior,head,await oldHead()),'flush');
 const recovery=new AbortController();
 let reads=0;
 await assert.rejects(journal(recovery,async query=>{
  const rows=await indexer.getVtxos(query);
  return ++reads===1?rows:{...rows,vtxos:[]};
 }).settle(),/not indexed/);
 recovery.abort();
 assert.deepEqual(readPending(),{...prior,flushed:true});
 assert.throws(()=>leftoverRenewal(readPending(),head,undefined),/not indexed/);
 assert.equal(leftoverRenewal(readPending(),head,await oldHead()),'done');
 assert.equal(await balance(),before);
 t.diagnostic('A funded intent was interrupted after registration, flushed, and recovered from a persisted marker with the old head spendable. No charge for the failed batch.');
 const previous=new AbortController(),next=new AbortController(),owner=journal(next);
 let reached=()=>{},release=()=>{};
 const arrived=new Promise<void>(resolve=>{reached=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
 t.after(()=>release());
 const late=journal(previous,async query=>{
  const rows=await indexer.getVtxos(query);
  assert(rows.vtxos.some(c=>c.txid===txid&&c.vout===0&&!c.isSpent));
  reached();await gate;return rows;
 }).settle();
 await Promise.race([arrived,late.then(()=>assert.fail('expected a held lookup'))]);
 previous.abort();
 await owner.settle();
 assert.equal(owner.pending(),false);
 const missed=new RestArkProvider(arkUrl);
 let hashId!:(hash:string)=>void;
 const unseen=new Promise<string>(resolve=>{hashId=resolve;});
 missed.registerIntent=async request=>{
  const id=await ark.registerIntent(request);
  hashId(createHash('sha256').update(id).digest('hex'));
  await assert.rejects(ark.registerIntent(request),/duplicated input|already registered|already.*intent|already.*reserved/i);
  return id;
 };
 await Promise.all([observe(unseen),assert.rejects(renewRollupPool({...opArgs,providers:{wallet:open,ark:missed},signal:next.signal,onIntent:async intentId=>{
  assert.notEqual(intentId,prior.intentId);
  owner.record({intentId,head:{txid,vout:0},reserves:[reserve]});
  const recorded=readFileSync(interrupted);
  release();
  await assert.rejects(late,{name:'AbortError'});
  assert.deepEqual(readFileSync(interrupted),recorded);
  next.abort();
  throw new Error('test shutdown before observing failure');
 }}),/test shutdown before observing failure/)]);
 t.diagnostic('A delayed funded head lookup returned after handoff. The next registered intent survived byte for byte.');
 const lost=readPending(),unchanged=readFileSync(interrupted),started=Date.now();
 assert.equal(lost.flushed,undefined);
 assert.equal(await balance(),before);
 const retrying=new AbortController(),results:Awaited<ReturnType<typeof renewRollupPool>>[]=[];
 let omitted=0;
 const recoveryJournal=journal(retrying,async query=>{
  const rows=await indexer.getVtxos(query);
  const visible=rows.vtxos.filter(c=>c.txid!==parked||c.vout!==0);
  omitted+=rows.vtxos.length-visible.length;
  return {...rows,vtxos:visible};
 },{beforeMs:365*86400_000,run:async request=>{
  assert(Date.now()-started>=179_000);
  assert.equal(omitted,1);
  assert.deepEqual(readFileSync(interrupted),unchanged);
  assert.deepEqual(request.reserves,[reserve]);
  const result=await renewRollupPool({...opArgs,...request});
  results.push(result);
  retrying.abort();
  return result;
 }});
 await assert.rejects(recoveryJournal.settle(),{name:'AbortError'});
 assert.equal(results.length,1);
 const [moved]=results,current=new AbortController(),successor=journal(current);
 assert.notEqual(readPending().intentId,lost.intentId);
 assert.deepEqual(readPending(),{...lost,intentId:readPending().intentId});
 assert(!existsSync(saved));
 t.diagnostic('arkd refused a duplicate claim. After both listeners missed the failure, a due renewal replaced the saved ID and settled once.');
 const after=await balance(),fee=before-after;
 assert.equal(fee,(before+1330)/100);
 assert.notEqual(moved.head.txid,txid);
 await verify(moved.head.txid);
 const old=(await indexer.getVtxos({outpoints:rollupPoolPoints(carried)})).vtxos;
 assert.equal(old.length,2);
 for(const coin of old){assert(coin.isSpent);assert.equal(coin.settledBy,moved.commitment);}
 assert.equal(leftoverRenewal({head},head,old.find(v=>v.vout===0)),'adopt');
 const restarted=new RestIndexerProvider(arkUrl);
 await assert.rejects(renewedRollupPool(restarted,pool.tree,token,carried,txid),/settled in the renewal round/);
 const adopted=await renewedRollupPool(restarted,pool.tree,token,carried,moved.commitment);
 assert.deepEqual(adopted,{head:moved.head,reserves:moved.reserves});
 const recorded=readFileSync(interrupted);
 const incomplete=journal(current,async query=>{
  const rows=await indexer.getVtxos(query);
  return {...rows,vtxos:rows.vtxos.filter(c=>c.txid!==txid||c.vout!==1)};
 });
 await assert.rejects(incomplete.settle(),new RegExp(`${txid}:1.*${moved.commitment}`));
 assert.deepEqual(readFileSync(interrupted),recorded);
 assert(!existsSync(saved));
 t.diagnostic('With only the old reserve settlement missing, the journal stayed intact and the archive did not move.');
 await assert.rejects(successor.settle(),{name:'AbortError'});
 const expectedArchive={...archive,head:adopted.head,reserves:{...adopted.reserves,[other]:untouched}};
 assert.deepEqual(archived(),expectedArchive);
 assert.equal(successor.pending(),true);
 const reopened=journal(new AbortController(),async()=>assert.fail('recovery queried the obsolete head'));
 await reopened.settle();
 assert.equal(reopened.pending(),false);
 assert.deepEqual(archived(),expectedArchive);
 const [remaining]=(await restarted.getVtxos({outpoints:[{txid:parked,vout:0}]})).vtxos;
 assert(remaining&&!remaining.isSpent&&remaining.txid===parked&&remaining.vout===0);
 assert.equal(remaining.value,untouched.value);
 assert.deepEqual(remaining.assets?.map(c=>[c.assetId,c.amount]),[[other,7n]]);
 t.diagnostic(JSON.stringify({parked,omitted,retainedSats:remaining.value}));
 t.diagnostic('Interrupted after saving the funded replacement. Restart cleared the intent without reading the obsolete outpoint.');
 t.diagnostic(JSON.stringify({txid,commitment:moved.commitment,renewed:moved.head.txid,before,after,fee}));
});
