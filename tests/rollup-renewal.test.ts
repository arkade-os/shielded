import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {schnorr} from '@noble/curves/secp256k1.js';
import {sha256} from '@noble/hashes/sha2.js';
import {asset,Batch,DefaultVtxo,Intent,SingleKey,Transaction,UnknownPacket} from '@arkade-os/sdk';
import {base64,hex} from '@scure/base';
import {offlineNativeFixture} from './fixtures/native.ts';
import info from './fixtures/ark-info.json' with {type:'json'};
import type {StockNetworkInfo} from '../src/stock/network.ts';
import {rollupEpochPoolTree,ROLLUP_STATE_PACKET} from '../src/rollup/covenant.ts';
import {RENEW_NOTICE_AFTER_MS,rollupNotice,rollupNoticeReasons} from '../src/rollup/service.ts';
import {carriedReserves,flushRollupIntent,fundRollupRenewalFee,isRollupFeeForfeit,leftoverRenewal,MAX_CARRIED,RENEWAL_CHUNK,renewalChunks,renewedRollupPool,renewedRollupPoolCoins,renewRollupPool,rollupFeeEmulator,rollupForfeitsForArkd,rollupPoolPoints,rollupRenewalDigest,rollupRenewalDue,rollupRenewalFee,rollupRenewalSignature} from '../src/rollup/renewal.ts';

/** What mutinynet's /v1/info advertises under .fees: 0.2% of every VTXO input younger than a day, and nothing else. */
const FEES={offchainInput:"inputType == 'vtxo' && now() - birth < 86400.0 ? amount * 0.002 : 0.0",offchainOutput:'0.0',onchainInput:'0.0',onchainOutput:'0.0'};
const POOL='5120'+'99'.repeat(32),OWN='5120'+'ab'.repeat(32);
const ago=(hours:number)=>new Date(Date.now()-hours*3600_000);
const head={txid:'aa'.repeat(32),vout:0,value:6000,script:POOL,createdAt:ago(1)},repaid=[{value:6000,script:POOL}];
const own=(value:number,vout=0,hours=1)=>({txid:'f0'.repeat(31)+'0'+String(vout),vout,value,script:OWN,createdAt:ago(hours)});

// tools/vm/rollup_renewal_test.go pins the same digest for the covenant's gate.
test('the renewal gate signs the digest the covenant rebuilds',()=>{
 const head={txid:'11'.repeat(31)+'22',vout:1},digest=rollupRenewalDigest(['02aa'],head);
 assert.equal(hex.encode(digest),'6944d7770653359361fe902a84dbbc6c04215166753f1e9001da525711c4906e');
 const secret=new Uint8Array(32).fill(0x42);
 assert.equal(schnorr.verify(rollupRenewalSignature(secret,['02aa'],head),digest,schnorr.getPublicKey(secret)),true);
});

test('a renewed head and its reserves come from one checked transaction per lookup',async()=>{
 const token=asset.AssetId.create('cc'.repeat(32),0).toString(),x=asset.AssetId.create('dd'.repeat(32),0).toString();
 const transfer=(id:string,vout:number,amount:bigint)=>asset.AssetGroup.create(asset.AssetId.fromString(id),null,[asset.AssetInput.create(vout,amount)],[asset.AssetOutput.create(vout,amount)],[]);
 const packet=asset.Packet.create([transfer(token,0,1n),transfer(x,1,10n)]);
 const state=(n:number)=>new UnknownPacket(ROLLUP_STATE_PACKET,Uint8Array.of(n));
 const script=hex.decode(POOL),parent=offlineNativeFixture([{script,amount:3000n},{script,amount:330n}],[packet,state(1)]);
 const prior=(n:number)=>offlineNativeFixture([{script,amount:3000n}],[state(n)]);
 const previous=prior(1),commitment='ab'.repeat(32);
 const txid=parent.id,encoded=base64.encode(parent.toPSBT()),sourceTxHex=hex.encode(parent.toBytes(true,true));
 const head={txid,vout:0,value:3000,assets:[{assetId:token,amount:1n}],commitmentTxIds:[commitment]};
 const reserve={txid,vout:1,value:330,assets:[{assetId:x,amount:10n}],commitmentTxIds:[commitment]};
 const archive={head:{txid:previous.id,vout:0,value:3000,sourceTxHex:hex.encode(previous.toBytes(true,true))},
  reserves:{[x]:{txid:'ee'.repeat(32),vout:1,value:330,amount:'10',sourceTxHex:''}}};
 const old=[archive.head,archive.reserves[x]!].map(c=>({...c,settledBy:commitment,isSpent:true}));
 const calls:string[][]=[];
 let rows=[encoded];
 const indexer={getVtxos:async(q:object)=>({vtxos:'outpoints' in q?old:[reserve,head]}),getVirtualTxs:async(ids:string[])=>{calls.push(ids);return {txs:rows};}};
 const read=(pkScript=script)=>renewedRollupPool(indexer,{pkScript},token,archive,commitment);
 assert.deepEqual(await read(),{head:{txid,vout:0,value:3000,sourceTxHex},reserves:{[x]:{txid,vout:1,value:330,sourceTxHex,amount:'10'}}});
 assert.deepEqual(calls,[[txid]]);
 const carried=old.pop()!;
 await assert.rejects(read(),new RegExp(`${carried.txid}:${carried.vout}.*${commitment}`));
 assert.deepEqual(calls,[[txid]]);
 old.push(carried);
 assert.equal((await read()).head.txid,txid);
 rows=[encoded,encoded];
 await assert.rejects(read(),/Duplicate transaction/);
 rows=[];
 await assert.rejects(read(),/not indexed yet/);
 rows=[encoded];
 await assert.rejects(read(hex.decode(OWN)),/does not match/);
 old[1]!.settledBy='ff'.repeat(32);
 await assert.rejects(read(),/settled in the renewal round/);
 old[1]!.settledBy=commitment;
 reserve.commitmentTxIds=[];
 await assert.rejects(read(),/not live in the renewal round/);
 reserve.commitmentTxIds=[commitment];
 const different=prior(2);
 archive.head.sourceTxHex=hex.encode(different.toBytes(true,true));
 archive.head.txid=old[0]!.txid=different.id;
 await assert.rejects(read(),/archived state packet/);
 archive.head.sourceTxHex=hex.encode(previous.toBytes(true,true));
 archive.head.txid=old[0]!.txid=previous.id;
 archive.head.value++;
 await assert.rejects(read(),/archived value/);
 archive.head.value--;
 reserve.value++;
 await assert.rejects(read(),/does not match/);
 reserve.value--;
 reserve.assets[0]!.amount=11n;
 archive.reserves[x]!.amount='11';
 await assert.rejects(read(),/expected asset in the transaction/);
});

// L3 observed the renewed head and its reserve at one txid, vouts 0 and 1, in the intent's output order.
test('the renewed coins are the token head and the reserves that follow it, not whatever holds the asset',()=>{
 const token=asset.AssetId.create('cc'.repeat(32),0).toString(),x=asset.AssetId.create('dd'.repeat(32),0).toString();
 const head={txid:'ab'.repeat(32),vout:0,value:3000,assets:[{assetId:token,amount:1n}]};
 const reserve={txid:head.txid,vout:1,value:330,assets:[{assetId:x,amount:10_000n}]};
 const stranger={txid:'cd'.repeat(32),vout:0,value:330,assets:[{assetId:x,amount:1n}]};
 const renewed=renewedRollupPoolCoins(token,[[x,'10000']],[stranger,head,reserve]);
 assert.equal(renewed.head,head);
 assert.throws(()=>renewedRollupPoolCoins(token,[],[head,head]),/more than one live pool head/);
 assert.deepEqual(renewed.reserves,[{assetId:x,coin:reserve,amount:'10000'}]);
 assert.throws(()=>renewedRollupPoolCoins(token,[[x,'10000']],[head,stranger]),/not indexed yet/,'a stranger at another outpoint is not the reserve');
 assert.throws(()=>renewedRollupPoolCoins(token,[[x,'10000']],[head,{...reserve,assets:[{assetId:x,amount:9000n}]}]),/does not hold/,'a reserve short of the amount it tracked');
 assert.throws(()=>renewedRollupPoolCoins(token,[[x,'10000']],[head,{...reserve,assets:[...reserve.assets,{assetId:token,amount:1n}]}]),/does not hold/,'a reserve carrying something else too');
 assert.throws(()=>renewedRollupPoolCoins(token,[[x,'10000']],[{...head,assets:[{assetId:token,amount:2n}]},reserve]),/head is not indexed/,'a token that is not the supply-1 pool token');
});

test('renewal comes due on the soonest expiry among the head and every reserve',()=>{
 const x='bb'.repeat(34),coin=(txid:string,vout:number)=>({txid:txid.repeat(32),vout,value:330,sourceTxHex:''});
 const archive={version:1 as const,head:coin('aa',0),reserves:{[x]:{...coin('cc',1),amount:'5'}},batches:0};
 const points=rollupPoolPoints(archive);
 assert.deepEqual(points,[{txid:'aa'.repeat(32),vout:0},{txid:'cc'.repeat(32),vout:1}],'the head leads and every reserve follows, as the intent orders them');
 const now=Date.now(),window=48*3600_000,at=(p:{txid:string;vout:number},hours:number)=>({...p,expiresAt:new Date(now+hours*3600_000)});
 assert.equal(rollupRenewalDue(points,[at(points[0]!,120),at(points[1]!,30)],window,now),true,'a reserve arkd sweeps first pulls renewal forward');
 assert.equal(rollupRenewalDue(points,[at(points[1]!,120),at(points[0]!,120)],window,now),false);
 assert.throws(()=>rollupRenewalDue(points,[at(points[0]!,120)],window,now),/c{64}:1 is not indexed/,'an unreturned coin may be the one about to expire');
 assert.throws(()=>rollupRenewalDue(points,points,window,now),/no expiry/);
});

test('the renewal fee is what arkd charges for the intent, and nothing once the head is a day old',()=>{
 assert.equal(rollupRenewalFee(FEES,[head],repaid),12,'0.2% of a young head: the sum arkd demanded of the dry-run pool in INTENT_INSUFFICIENT_FEE (31)');
 assert.equal(rollupRenewalFee(FEES,[{...head,createdAt:ago(25)}],repaid),0,'past the young window the renewal owes nothing');
 assert.equal(rollupRenewalFee(FEES,[{...head,isSwept:true}],repaid),0,'a swept input is recoverable, not a vtxo input');
 assert.equal(rollupRenewalFee(FEES,[head,own(1000)],[...repaid,{value:986,script:OWN}]),14,'a young fee coin pays 0.2% of itself, and the change output is free');
 assert.equal(rollupRenewalFee(FEES,[{...head,value:5},own(5)],repaid),1,'the programs are summed over the inputs before rounding up, not rounded one by one');
 assert.equal(rollupRenewalFee({},[head],repaid),0,'a server advertising no program charges nothing');
});

const fund=(coins:readonly ReturnType<typeof own>[],pool:readonly typeof head[]=[head])=>fundRollupRenewalFee({fees:FEES,dust:330,pool,outputs:repaid,coins});
const [small,mid,big,tight,exact]=[own(400,1),own(1000,2),own(50_000,3),own(340,4),own(13,5)];

const twin={...small,txid:'f1'.repeat(32)};
test('the float rides along largest first, and the surplus comes back as one coin above dust',()=>{
 assert.deepEqual(fund([mid,big,small]),{coins:[big,mid,small],fee:115,change:51_285},'all three largest first whatever the wallet\'s order, each paying 0.2% of itself, consolidated into one change coin');
 assert.deepEqual(fund([big,mid]),{coins:[big,mid],fee:114,change:50_886});
 assert.deepEqual(fund([twin,small]),{coins:[small,twin],fee:14,change:786},'equal values are broken by outpoint, so the same wallet always funds the same way whatever order it lists them in');
 assert.deepEqual(fund([tight]),{coins:[tight],fee:340,change:0},'ponytail: a 327-sat surplus is below dust, so the coin is spent whole rather than rescued by pulling in a larger one');
 assert.deepEqual(fund([exact]),{coins:[exact],fee:13,change:0},'a coin worth exactly the fee leaves no output behind');
});

const gifts=Array.from({length:20},(_,i)=>own(330+i,20+i,25));
test('at most eight coins are carried, and gifts paid to the published address cannot crowd the float out',()=>{
 assert.equal(MAX_CARRIED,8);
 const many=fund([...gifts,oldFloat]);
 assert.equal(many.coins.length,MAX_CARRIED,'a wallet of 21 coins still spends eight inputs, so the intent cannot be grown past arkd\'s weight limit');
 assert.equal(many.coins[0],oldFloat,'the float leads, because it is the largest');
 assert.deepEqual(many.coins.slice(1).map(c=>c.value),[349,348,347,346,345,344,343],'and the seven largest gifts follow it, never the dust end');
 assert.deepEqual(fund([...gifts,oldFloat],oldHead).coins[0],oldFloat,'a renewal that owes nothing still renews the float first');
 const nine=Array.from({length:9},(_,i)=>own(5000+i,40+i,25));
 assert.deepEqual(fund(nine).coins.map(c=>c.value),[5008,5007,5006,5005,5004,5003,5002,5001],'one coin over the cap drops the smallest, not the float');
});

const oldHead=[{...head,createdAt:ago(25)}],oldFloat=own(1000,8,25);
test('a renewal that owes no fee still carries the operator float, so arkd never sweeps it',()=>{
 assert.deepEqual(fund([oldFloat],oldHead),{coins:[oldFloat],fee:0,change:1000},'an old head and an old float renew together for nothing at all');
 assert.deepEqual(fund([mid],oldHead),{coins:[mid],fee:2,change:998},'a float still inside the young window pays only its own 0.2% to be renewed');
 assert.deepEqual(fund([],oldHead),{coins:[],fee:0,change:0},'and an empty wallet still renews the pool on its own');
});

const fat=own(50_000,6,25);
test('a change output arkd charges for comes out of the change, never out of the whole coin',()=>{
 const withOutput=(offchainOutput:string)=>fundRollupRenewalFee({fees:{...FEES,offchainOutput},dust:330,pool:[head],outputs:repaid,coins:[fat]});
 const spare=fat.value-rollupRenewalFee({...FEES,offchainOutput:'1.0'},[head,fat],repaid);
 assert.deepEqual([spare,withOutput('1.0').change,withOutput('1.0').fee],[49_987,49_986,14],'the one sat the change output costs comes off the change');
 assert.deepEqual(withOutput('amount * 0.001'),{coins:[fat],fee:68,change:49_932},'a price on the amount settles where the change still covers the fee');
 assert.deepEqual(withOutput('0.0'),{coins:[fat],fee:12,change:49_988},'and with arkd\'s own free outputs the change is the whole surplus');
 assert.throws(()=>withOutput(`script == '${OWN}' ? 100000.0 : 0.0`),/^Error: The renewal would pay 49988 sats over its 12-sat fee\.$/,'a change output dearer than the surplus refuses, rather than handing arkd the coin');
 assert.throws(()=>withOutput('amount > 44980.0 ? 10.0 : 5000.0'),/would pay 44988 sats over its 5012-sat fee/,'a price falling as the amount rises leaves a change arkd would re-price at 10012 against 5022 offered: refused here, not registered and refused there');
});

const deposit=own(832,7);
test('an operator wallet that cannot cover the fee refuses the renewal before anything is registered',()=>{
 assert.throws(()=>fund([]),/^Error: The operator wallet needs 343 sats to pay the renewal fee\.$/,'the 13-sat fee plus a 330-sat float, so the deposit leaves one behind instead of being swallowed whole');
 assert.throws(()=>fund([own(12,6)]),/needs 331 sats/,'a wallet already holding 12 is asked only for the rest, its own 0.2% included');
 const rich=[{...head,value:250_000}];
 assert.throws(()=>fund([],rich),/needs 832 sats/,'asking 500 for a 500-sat fee is unpayable, since a fresh deposit is young and owes 0.2% of itself on arrival');
 assert.deepEqual(fund([deposit],rich),{coins:[deposit],fee:502,change:330},'...which that very deposit then covers, float and all');
});

async function renewalFixture(){
 const token=asset.AssetId.create('cc'.repeat(32),0).toString();
 const [server,emulator]=await Promise.all(['01','02'].map(b=>SingleKey.fromHex(b.repeat(32)).xOnlyPublicKey()));
 const leaves={batch:Uint8Array.of(0x51),batchJoin:Uint8Array.of(0x54),batchRecover:Uint8Array.of(0x55),reserve:Uint8Array.of(0x52),renew:Uint8Array.of(0x53)};
 const pool=rollupEpochPoolTree(server,emulator,leaves,{type:'seconds',value:2048});
 const tokenPacket=asset.Packet.create([asset.AssetGroup.create(asset.AssetId.fromString(token),null,[asset.AssetInput.create(0,1n)],[asset.AssetOutput.create(0,1n)],[])]);
 const parent=offlineNativeFixture([{script:pool.tree.pkScript,amount:3000n}],[tokenPacket,new UnknownPacket(ROLLUP_STATE_PACKET,new Uint8Array(64))]);
 const head={txid:parent.id,vout:0,value:3000,sourceTxHex:hex.encode(parent.toBytes())};
 const vtxo={txid:head.txid,vout:0,value:3000,script:hex.encode(pool.tree.pkScript),isSpent:false,prevTx:parent.toBytes()};
 const providers={
  ark:{getInfo:async()=>info,registerIntent:async()=>'intent-42',getEventStream:async function*(){throw new Error('the round was dropped');}},
  emulator:{submitIntent:async({proof}:{proof:string})=>proof},
  indexer:{getVtxos:async()=>({vtxos:[vtxo]}),getVirtualTxs:async()=>({txs:[]})},
  wallet:async()=>({wallet:{dispose:async()=>{}},address:'',externalProgram:'',coins:[]}),
 };
 const network={network:'mutinynet',arkUrl:'https://ark.invalid',emulatorUrl:'https://emulator.invalid'} as unknown as StockNetworkInfo;
 const args={network,identity:SingleKey.fromHex('04'.repeat(32)),operatorSecret:randomBytes(32),pool:pool.tree,renewLeaf:pool.renew,
  leaves,token,archive:{version:1 as const,head,reserves:{},batches:0},providers:providers as never};
 return {args,parent,vtxo,providers};
}

test('a renewal hands out its intent id before the round, and names it when the round fails',async()=>{
 const {args}=await renewalFixture(),seen:string[]=[],onIntent=(id:string)=>{seen.push(id);};
 await assert.rejects(renewRollupPool({...args,network:{...args.network,network:'regtest'},onIntent}),/different network/);
 assert.equal(seen.length,0);
 await assert.rejects(renewRollupPool({...args,onIntent}),/intent-42/);
 assert.deepEqual(seen,['intent-42'],'the id reaches the caller before the round, so a stranded intent can be cleared');
});

test('cancelling during final transaction validation suppresses a valid renewal result',async t=>{
 const {args,parent,vtxo,providers}=await renewalFixture(),commitment='ab'.repeat(32);
 const next=parent.clone();
 next.updateInput(0,{txid:hex.decode(parent.id)});
 const was={...vtxo,isSpent:true,settledBy:commitment};
 const live={...vtxo,txid:next.id,assets:[{assetId:args.token,amount:1n}],commitmentTxIds:[commitment]};
 let joined=false;
 t.mock.method(Batch,'join',async()=>{joined=true;return commitment;});
 for(const cancel of [false,true]){
  const owner=new AbortController();
  joined=false;
  const indexer={getVtxos:async(q:object)=>({vtxos:!joined?[vtxo]:'outpoints' in q?[was]:[live]}),
   getVirtualTxs:async(ids:string[])=>{
    assert.deepEqual(ids,[next.id]);
    if(cancel)owner.abort();
    return {txs:[base64.encode(next.toPSBT())]};
   }};
  const result=renewRollupPool({...args,providers:{...providers,indexer} as never,signal:owner.signal});
  if(cancel)await assert.rejects(result,e=>e instanceof Error&&e.cause===owner.signal.reason&&owner.signal.aborted);
  else assert.equal((await result).head.txid,next.id);
 }
});

test('a renewal chunk carries the head and only the reserves it names, and chunks follow the expiries',async()=>{
 const id=(b:string)=>asset.AssetId.create(b.repeat(32),0).toString(),token=id('cc'),[x,y,z]=[id('d1'),id('d2'),id('d3')];
 const [server,emulator]=await Promise.all(['01','02'].map(b=>SingleKey.fromHex(b.repeat(32)).xOnlyPublicKey()));
 const leaves={batch:Uint8Array.of(0x51),batchJoin:Uint8Array.of(0x54),batchRecover:Uint8Array.of(0x55),reserve:Uint8Array.of(0x52),renew:Uint8Array.of(0x53)};
 const pool=rollupEpochPoolTree(server,emulator,leaves,{type:'seconds',value:2048});
 const holds=(assetId:string,vout:number,amount:bigint)=>asset.AssetGroup.create(asset.AssetId.fromString(assetId),null,[asset.AssetInput.create(0,amount)],[asset.AssetOutput.create(vout,amount)],[]);
 const parent=offlineNativeFixture([3000n,330n,330n,330n].map(amount=>({script:pool.tree.pkScript,amount})),[asset.Packet.create([holds(token,0,1n),holds(x,1,5n),holds(y,2,6n),holds(z,3,7n)]),new UnknownPacket(ROLLUP_STATE_PACKET,new Uint8Array(64))]);
 const coin=(vout:number,value:number)=>({txid:parent.id,vout,value,sourceTxHex:hex.encode(parent.toBytes())});
 const archive={version:1 as const,head:coin(0,3000),reserves:{[x]:{...coin(1,330),amount:'5'},[y]:{...coin(2,330),amount:'6'},[z]:{...coin(3,330),amount:'7'}},batches:0};
 const vtxos=[0,1,2,3].map(vout=>({txid:parent.id,vout,value:vout?330:3000,script:hex.encode(pool.tree.pkScript),isSpent:false,prevTx:parent.toBytes()}));
 let proof='';
 const providers={
  ark:{getInfo:async()=>info,registerIntent:async()=>'intent-7',getEventStream:async function*(){throw new Error('the round was dropped');}},
  emulator:{submitIntent:async(o:{proof:string})=>(proof=o.proof)},
  indexer:{getVtxos:async({outpoints}:{outpoints:{txid:string;vout:number}[]})=>({vtxos:vtxos.filter(v=>outpoints.some(p=>p.vout===v.vout))}),getVirtualTxs:async()=>({txs:[]})},
  wallet:async()=>({wallet:{dispose:async()=>{}},address:'',externalProgram:'',coins:[]}),
 };
 const network={network:'mutinynet',arkUrl:'https://ark.invalid',emulatorUrl:'https://emulator.invalid'} as unknown as StockNetworkInfo;
 await assert.rejects(renewRollupPool({network,identity:SingleKey.fromHex('04'.repeat(32)),operatorSecret:randomBytes(32),pool:pool.tree,renewLeaf:pool.renew,
  leaves,token,archive,reserves:[z,x],providers:providers as never}),/intent-7/);
 const tx=Transaction.fromPSBT(base64.decode(proof)),spent=Array.from({length:tx.inputsLength-1},(_,i)=>tx.getInput(i+1).index);
 assert.deepEqual(spent,[0,3,1],'the head first, then the named reserves in order; the other reserve stays out');
 assert.equal(tx.outputsLength,4,'one output per carried coin, plus the extension');
 const expiry:Record<number,number>={1:30,2:10,3:20};
 assert.deepEqual(renewalChunks(archive.reserves,c=>expiry[c.vout]!),[[y,z,x]]);
 const many=Object.fromEntries(Array.from({length:RENEWAL_CHUNK+1},(_,i)=>[id(String(10+i)),coin(1,330)]));
 assert.deepEqual(renewalChunks(many,()=>0).map(c=>c.length),[RENEWAL_CHUNK,1]);
 assert.deepEqual(renewalChunks({},()=>0),[[]],'with no reserve, one intent still renews the head');
});

test('a renewal pass does not charge again for the chunk recovered at startup',()=>{
 const reserves=Object.fromEntries(Array.from({length:RENEWAL_CHUNK+1},(_,vout)=>[String(vout),{txid:'pool',vout}]));
 const ids=Object.keys(reserves);
 assert.deepEqual(renewalChunks(reserves,c=>c.vout,ids.slice(1)),[['0']]);
 assert.deepEqual(renewalChunks(reserves,c=>c.vout,['0']),[ids.slice(1)]);
 assert.deepEqual(renewalChunks({},()=>0,[]),[]);
});

test('a renewal repays every pool coin unchanged, pays the fee from an operator coin and returns its change',async()=>{
 const id=(b:string)=>asset.AssetId.create(b.repeat(32),0).toString(),token=id('cc'),x=id('d1');
 const identity=SingleKey.fromHex('04'.repeat(32));
 const [server,emulator,operator]=await Promise.all([SingleKey.fromHex('01'.repeat(32)),SingleKey.fromHex('02'.repeat(32)),identity].map(k=>k.xOnlyPublicKey()));
 const leaves={batch:Uint8Array.of(0x51),batchJoin:Uint8Array.of(0x54),batchRecover:Uint8Array.of(0x55),reserve:Uint8Array.of(0x52),renew:Uint8Array.of(0x53)};
 const pool=rollupEpochPoolTree(server!,emulator!,leaves,{type:'seconds',value:2048});
 const holds=(assetId:string,vout:number,amount:bigint)=>asset.AssetGroup.create(asset.AssetId.fromString(assetId),null,[asset.AssetInput.create(0,amount)],[asset.AssetOutput.create(vout,amount)],[]);
 const parent=offlineNativeFixture([3000n,330n].map(amount=>({script:pool.tree.pkScript,amount})),[asset.Packet.create([holds(token,0,1n),holds(x,1,5n)]),new UnknownPacket(ROLLUP_STATE_PACKET,new Uint8Array(64))]);
 const coin=(vout:number,value:number)=>({txid:parent.id,vout,value,sourceTxHex:hex.encode(parent.toBytes())});
 const archive={version:1 as const,head:coin(0,3000),reserves:{[x]:{...coin(1,330),amount:'5'}},batches:0};
 const vtxos=[0,1].map(vout=>({txid:parent.id,vout,value:vout?330:3000,script:hex.encode(pool.tree.pkScript),isSpent:false,prevTx:parent.toBytes(),createdAt:ago(1)}));
 const tree=new DefaultVtxo.Script({pubKey:operator!,serverPubKey:server!,csvTimelock:{type:'seconds',value:1024n}});
 const source=offlineNativeFixture([{script:tree.pkScript,amount:1000n}]);
 const fee={txid:source.id,vout:0,value:1000,script:hex.encode(tree.pkScript),isSpent:false,createdAt:ago(1),prevTx:source.toBytes(),tapTree:tree.encode(),forfeitTapLeafScript:tree.forfeit(),proofTapLeafScript:tree.forfeit()};
 let proof='',emulated='';
 const providers={
  ark:{getInfo:async()=>({...info,fees:{...info.fees,intentFee:FEES},dust:330n}),registerIntent:async(i:{proof:string})=>{proof=i.proof;return 'intent-5';},getEventStream:async function*(){throw new Error('the round was dropped');}},
  emulator:{submitIntent:async(o:{proof:string})=>(emulated=o.proof)},
  indexer:{getVtxos:async({outpoints}:{outpoints:{txid:string;vout:number}[]})=>({vtxos:vtxos.filter(v=>outpoints.some(p=>p.vout===v.vout))}),getVirtualTxs:async()=>({txs:[]})},
  wallet:async()=>({wallet:{dispose:async()=>{}},address:'',externalProgram:'',coins:[{amount:1000,coin:fee,funding:{}}]}),
 };
 const network={network:'mutinynet',arkUrl:'https://ark.invalid',emulatorUrl:'https://emulator.invalid'} as unknown as StockNetworkInfo;
 await assert.rejects(renewRollupPool({network,identity,operatorSecret:randomBytes(32),pool:pool.tree,renewLeaf:pool.renew,
  leaves,token,archive,providers:providers as never}),/intent-5/);
 const tx=Transaction.fromPSBT(base64.decode(proof)),at=(i:number)=>[hex.encode(tx.getOutput(i).script!),Number(tx.getOutput(i).amount)];
 assert.equal(tx.inputsLength,4,'the head, its reserve and one operator coin, after the proof\'s own input');
 assert.deepEqual([1,2,3].map(i=>`${hex.encode(tx.getInput(i).txid!)}:${tx.getInput(i).index}`),
  [`${parent.id}:0`,`${parent.id}:1`,`${source.id}:0`],'the head stays at input 1, the reserve follows it, and the fee coin comes last');
 assert.deepEqual([at(0),at(1)],[[hex.encode(pool.tree.pkScript),3000],[hex.encode(pool.tree.pkScript),330]],'the head and reserve outputs repay their inputs byte for byte');
 assert.deepEqual(at(2),[hex.encode(tree.pkScript),991],'the change returns to the operator');
 assert.deepEqual([tx.outputsLength,Number(tx.getOutput(3).amount)],[4,0],'the extension stays last, where the asset packet\'s vouts leave it');
 assert.equal(Intent.fee(tx),9,'0.2% each of the 3000 head, the 330 reserve and the 1000 fee coin, summed then rounded up');
 assert.ok(tx.getInput(3).tapScriptSig?.length,'the operator signed its own fee input in the registered proof');
 assert.equal(tx.getInput(1).tapScriptSig,undefined,'...and did not touch the pool inputs the emulator signs');
 assert.equal(Transaction.fromPSBT(base64.decode(emulated)).getInput(3).tapScriptSig,undefined,'the signature is added after the emulator, so its round trip cannot drop it');
 const forfeit=(txid:string,index:number)=>{const f=new Transaction({allowUnknownInputs:true});f.addInput({txid:hex.decode(txid),index});return f;};
 assert.equal(isRollupFeeForfeit([fee],forfeit(source.id,0)),true);
 assert.deepEqual([isRollupFeeForfeit([fee],forfeit(parent.id,0)),isRollupFeeForfeit([fee],forfeit(source.id,1)),isRollupFeeForfeit([],forfeit(source.id,0))],[false,false,false],'a pool coin, another vout and a fee-free renewal all pass straight through');
 const psbt=(tx:Transaction)=>base64.encode(tx.toPSBT());
 const emulatorSigned=(txid:string,index:number)=>{const f=forfeit(txid,index);f.addOutput({script:hex.decode(OWN),amount:1n});return psbt(f);};
 const mine=psbt(forfeit(source.id,0)),sent=[psbt(forfeit(parent.id,0)),mine,psbt(forfeit(parent.id,1))];
 const back=[emulatorSigned(parent.id,1),emulatorSigned(parent.id,0)];
 assert.deepEqual(rollupForfeitsForArkd([fee],sent,back),[back[1],mine,back[0]],'measured live: 2 forfeits in, 1 back, and arkd refusing with INTERNAL_ERROR (0): missing forfeit transactions');
 assert.deepEqual(rollupForfeitsForArkd([],[sent[0]!,sent[2]!],back),[back[1],back[0]],'each answer is placed by the coin it forfeits, so the emulator\'s order does not matter');
 assert.deepEqual(rollupForfeitsForArkd([fee],sent,[]),sent,'an emulator that answers nothing leaves ours whole and the rest for arkd to refuse');
 assert.deepEqual(rollupForfeitsForArkd([fee],sent,[...back,emulatorSigned(source.id,0)]),[back[1],mine,back[0]],'an emulator that answers for our coin too does not displace the signature only we can make');
 const asked:string[][]=[];
 const faked={submitFinalization:async(_i:unknown,f:string[])=>{asked.push(f);return {signedForfeits:f.filter(x=>x!==mine).map(x=>emulatorSigned(...(x===sent[0]?[parent.id,0]:[parent.id,1]) as [string,number]))};}};
 const spliced=await rollupFeeEmulator(faked as never,[fee]).submitFinalization({proof:'p',message:{} as never},sent,null,'commitment');
 assert.deepEqual(spliced.signedForfeits,[emulatorSigned(parent.id,0),mine,emulatorSigned(parent.id,1)],'the wrapper hands arkd one forfeit per input, with ours still signed by the operator');
 assert.deepEqual(asked,[sent],'the emulator still sees every forfeit, so nothing it validates is withheld');
 assert.equal(rollupFeeEmulator(faked as never,[]),faked,'a fee-free renewal keeps the provider the old path used');
});

test('an interrupted chunk is adopted in the order its intent carried, and only an archive reserve can be carried',()=>{
 const id=(b:string)=>asset.AssetId.create(b.repeat(32),0).toString(),token=id('cc'),[x,y,z]=[id('d1'),id('d2'),id('d3')];
 const reserves={[x]:{amount:'5'},[y]:{amount:'6'},[z]:{amount:'7'}};
 assert.deepEqual(Object.keys(carriedReserves(reserves,[z,x])),[z,x]);
 assert.deepEqual(Object.keys(carriedReserves(reserves)),[x,y,z],'a renewal.json from before chunks names no ids, so it carried every reserve');
 assert.throws(()=>carriedReserves(reserves,[z,id('ee')]),/not in the archive/);
 const txid='ef'.repeat(32),out=(vout:number,assetId:string,amount:bigint)=>({txid,vout,value:vout?330:3000,assets:[{assetId,amount}]});
 const moved=renewedRollupPoolCoins(token,Object.entries(carriedReserves(reserves,[z,x])).map(([assetId,r])=>[assetId,r.amount] as const),[out(2,x,5n),out(0,token,1n),out(1,z,7n)]);
 assert.deepEqual(moved.reserves.map(r=>[r.assetId,r.coin.vout]),[[z,1],[x,2]],'each carried reserve sits after the head in the intent\'s order');
});

test('a stranded renewal intent is confirmed in its round and cleared when that round fails',async()=>{
 const hash=hex.encode(sha256(new TextEncoder().encode('intent-42'))),confirmed:string[]=[],topics:string[][]=[];
 const ark={confirmRegistration:async(id:string)=>{confirmed.push(id);},getEventStream:async function*(_signal:AbortSignal,t:string[]){
  topics.push(t);
  yield {type:'batch_failed',id:'earlier',reason:'not enough intent confirmations received'};
  yield {type:'batch_started',id:'other',intentIdHashes:['ff'.repeat(32)]};
  yield {type:'batch_started',id:'ours',intentIdHashes:[hash]};
  yield {type:'batch_failed',id:'ours',reason:'musig2 signing session timed out (nonce collection), collected 0/1 nonces'};
 }};
 assert.equal(await flushRollupIntent({arkUrl:'https://ark.invalid',intentId:'intent-42',topics:['ab:0'],ark:ark as never}),'flushed');
 assert.deepEqual(confirmed,['intent-42']);
 assert.deepEqual(topics,[['ab:0']]);
});

test('an intent no round picks up is reported absent, without confirming anything',async()=>{
 const ark={confirmRegistration:async()=>{throw new Error('nothing to confirm');},getEventStream:async function*(signal:AbortSignal){
  yield {type:'batch_started',id:'other',intentIdHashes:[]};
  await new Promise(resolve=>signal.addEventListener('abort',resolve));
 }};
 assert.equal(await flushRollupIntent({arkUrl:'https://ark.invalid',intentId:'intent-42',topics:[],waitMs:50,ark:ark as never}),'absent');
});

test('closing a recovery cancels its stream without confirming a late event or reporting absence',async()=>{
 const owner=new AbortController(),hash=hex.encode(sha256(new TextEncoder().encode('prior')));
 let confirmations=0,stopped=false;
 const ark={confirmRegistration:async()=>{confirmations++;},getEventStream:async function*(signal:AbortSignal){
  owner.abort();stopped=signal.aborted;
  yield {type:'batch_started',id:'late',intentIdHashes:[hash]};
  yield {type:'batch_failed',id:'late',reason:'timeout'};
 }};
 await assert.rejects(flushRollupIntent({arkUrl:'https://ark.invalid',intentId:'prior',topics:[],ark:ark as never,signal:owner.signal}),{name:'AbortError'});
 assert.deepEqual({stopped,confirmations},{stopped:true,confirmations:0});
});

test('shutdown during iterator cleanup takes precedence over a successful flush',async()=>{
 const owner=new AbortController(),hash=hex.encode(sha256(new TextEncoder().encode('prior'))),confirmed:string[]=[];
 const ark={confirmRegistration:async(id:string)=>{confirmed.push(id);},getEventStream:async function*(){
  try{
   yield {type:'batch_started',id:'ours',intentIdHashes:[hash]};
   yield {type:'batch_failed',id:'ours',reason:'timeout'};
  }finally{owner.abort();}
 }};
 await assert.rejects(flushRollupIntent({arkUrl:'https://ark.invalid',intentId:'prior',topics:[],ark:ark as never,signal:owner.signal}),{name:'AbortError'});
 assert.deepEqual(confirmed,['prior']);
});

test('shutdown during flush timeout cleanup takes precedence over an absent intent',async()=>{
 const owner=new AbortController();
 const ark={confirmRegistration:async()=>assert.fail('nothing to confirm'),getEventStream:async function*(signal:AbortSignal){
  await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  owner.abort();
 }};
 await assert.rejects(flushRollupIntent({arkUrl:'https://ark.invalid',intentId:'prior',topics:[],waitMs:5,ark:ark as never,signal:owner.signal}),{name:'AbortError'});
});

test('the pool notice carries a stalled renewal as well as a stuck batch, each on its own grace',()=>{
 const now=Date.now(),old=(ms:number)=>now-ms,BATCH=30_000;
 const batch=(ms:number)=>[{message:'proving is stuck',since:old(ms)},BATCH] as const;
 const renewal=(ms:number)=>[{message:'renewal: The operator wallet needs 343 sats to pay the renewal fee.',since:old(ms)},RENEW_NOTICE_AFTER_MS] as const;
 const says=(...reasons:Parameters<typeof rollupNotice>[0])=>rollupNotice(reasons,now);
 assert.equal(RENEW_NOTICE_AFTER_MS,630_000,'a renewal retries every 10 min, so its grace covers that gap and the batch grace besides');
 assert.equal(says([undefined,BATCH],renewal(700_000)),'renewal: The operator wallet needs 343 sats to pay the renewal fee.','a renewal that cannot pay is what the pool is waiting for');
 assert.equal(says(batch(60_000),renewal(700_000)),'proving is stuck','a stuck batch still leads, since a spend waits on it first');
 assert.equal(says(batch(10_000),renewal(700_000)),'renewal: The operator wallet needs 343 sats to pay the renewal fee.','a batch blip inside its grace does not mask a renewal that is already overdue');
 assert.equal(says([undefined,BATCH],renewal(60_000)),undefined,'one failed attempt is not a stall: the next try is still minutes away');
 assert.equal(says([undefined,BATCH],[undefined,RENEW_NOTICE_AFTER_MS]),undefined);
 const stall={message:'renewal: nope',since:old(400_000)};
 assert.equal(rollupNotice(rollupNoticeReasons(undefined,stall),now),undefined,'the renewal slot is wired to the renewal grace, not the batch one');
 assert.equal(rollupNotice(rollupNoticeReasons(stall,undefined),now),stall.message,'...and the batch slot to the shorter one');
});

test('a renewal left behind by a dead process is adopted, cleared or flushed according to the head',()=>{
 const pending={intentId:'intent-42',head:{txid:'aa'.repeat(32),vout:0}};
 assert.equal(leftoverRenewal(pending,{txid:'bb'.repeat(32),vout:0},undefined),'done','the head was relocated before the process died');
 assert.equal(leftoverRenewal(pending,pending.head,{settledBy:'cc'.repeat(32)}),'adopt','the round settled the head, so its new coins exist');
 assert.equal(leftoverRenewal(pending,pending.head,{isSpent:true}),'moved','an offchain spend is not a renewal');
 assert.equal(leftoverRenewal(pending,pending.head,{isSpent:false}),'flush');
 assert.throws(()=>leftoverRenewal(pending,pending.head,undefined),/not indexed yet/);
 const flushed={...pending,flushed:true as const};
 assert.throws(()=>leftoverRenewal(flushed,pending.head,undefined),/not indexed yet/);
 assert.equal(leftoverRenewal(flushed,pending.head,{isSpent:true}),'moved');
 assert.equal(leftoverRenewal(flushed,pending.head,{isSpent:true,settledBy:'cc'.repeat(32)}),'adopt');
 assert.equal(leftoverRenewal(flushed,pending.head,{isSpent:false}),'done');
});

test('an event stream that closes before the wait ends proves nothing about the intent',async()=>{
 const ark={confirmRegistration:async()=>{},getEventStream:async function*(){yield {type:'batch_started',id:'other',intentIdHashes:[]};}};
 await assert.rejects(flushRollupIntent({arkUrl:'https://ark.invalid',intentId:'intent-42',topics:[],waitMs:5000,ark:ark as never}),/closed/);
});
