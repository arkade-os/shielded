import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {Transaction} from '@arkade-os/sdk';
import {AmbiguousDestination,UnsupportedRoute,btcOn,type Market} from '@arkade-os/swap';
import {marketOf,resolveRoute} from '@arkade-os/swap/advanced';
import {base64,bech32,hex} from '@scure/base';
import {rollupWitness} from '../src/rollup/covenant.ts';
import {batchWitnessOutput,witnessOutput} from './fixtures/batch-witness.ts';
import {deferred} from './fixtures/deferred.ts';
import {COMBINE_LINE,INVOICES_OFF,NO_SWAP_LINE,PAUSED_ERROR,PAUSED_LINE,arkAssetHoldings,claimTokenError,claimUrl,depositFeeAmountLine,depositFeeBanner,depositFeeLine,depositFeeOutsideLine,historyFeeLookup,holdingsText,invoiceBounds,invoiceCarriesAmount,invoiceFeeClause,invoiceInRange,invoiceLimitsLine,invoiceQr,isInvoice,lightningAddressQr,lightningMinimumLine,lightningShieldFeeOf,listedAssetLine,listingBlocked,noSwapErrorText,noteCapped,openPaymentRequest,pausedErrorText,payTarget,routeCopy,satsText,sendLimitFor,sendLimitLine,sheetLine,shieldFeeOf,shieldFeeOfTx,shortValue,type SendKind} from '../app/src/rollup-client.ts';
import {HELD_NOTES,UNCHECKED_NOTES,batchStatements,bornAtFor,checkSigningRequest,depositFeeFor,pickNote,planFeeOf,poolApiOf,rollupApi,shieldableWithFee,shieldPlan,waitForSpend,type ArkCoin,type ShieldPlan,type SpendStatus} from '../src/shielded/pool.ts';
import type {OwnedNote} from '../packages/protocol/src/rollup/account.ts';
import type {EpochHistoryEntry,EpochOwnedNote} from '../packages/protocol/src/rollup/epoch-account.ts';
import {encodeClaimToken} from '../packages/protocol/src/rollup/bearer.ts';
import {rollupAddressOf} from '../packages/protocol/src/rollup/wallet.ts';
import {Soundbar,soundbarItem} from '../app/src/wallet-soundbar.tsx';
import {WalletExpiryNotice,WalletExpiryReceive} from '../app/src/wallet-expiry.tsx';
import {SendLimit,invoiceSats} from '../app/src/SendLimit.tsx';
import {readPrivateReceiveNotice,updateReceiveError,visibleReceiveError,type ReceiveError} from '../app/src/receive-diagnostics.ts';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {SHIELD_FLOOR_MS,ShieldedWallet,coinExpiry,shieldTitle} from '../src/shielded/wallet.ts';
import {sheets,walletSource} from './fixtures/styles.ts';

const note=(amount:bigint,nullifier:bigint):OwnedNote=>({amount,asset:0n,rho:1n,index:0,nullifier});
const tx=(inputs:{txid:string;index:number;script:Uint8Array}[])=>{
 const t=new Transaction({allowUnknownOutputs:true});
 for(const i of inputs)t.addInput({txid:i.txid,index:i.index,witnessUtxo:{script:i.script,amount:1000n}});
 t.addOutput({script:hex.decode('0014'+'11'.repeat(20)),amount:1000n});
 return t;
};
const psbt=(t:Transaction)=>base64.encode(t.toPSBT());

test('a wallet skips the history before its birth in one pool, and reads every batch of the next',()=>{
 const store=new Map<string,string>(),storage={getItem:(k:string)=>store.get(k)??null,setItem:(k:string,v:string)=>{store.set(k,v);},removeItem:(k:string)=>{store.delete(k);}};
 store.set('born','new');
 assert.equal(bornAtFor(storage,'born',{token:'g1',batches:13}),13,'a fresh wallet skips what came before it');
 assert.equal(bornAtFor(storage,'born',{token:'g1',batches:20}),13,'and remembers where it was born');
 assert.equal(bornAtFor(storage,'born',{token:'g2',batches:4}),0,'a new pool is read from its first batch');
 store.clear();store.set('born','13');
 assert.equal(bornAtFor(storage,'born',{token:'g2',batches:5}),0,'a genesis-1 marker does not carry over');
});

test('a spend takes the smallest single note that covers it, skipping notes already in flight',()=>{
 const notes=[note(500n,1n),note(120n,2n),note(300n,3n)];
 assert.equal(pickNote(notes,250n,new Set())?.amount,300n);
 assert.equal(pickNote(notes,250n,new Set([3n]))?.amount,500n);
 assert.equal(pickNote(notes,600n,new Set()),undefined);
});

test('a depositor signs only a batch that spends the pool head first, its own coin at its input, and carries its statement',()=>{
 const pool=hex.decode('0014'+'aa'.repeat(20)),user=hex.decode('0014'+'bb'.repeat(20)),coin={txid:'cc'.repeat(32),vout:1},statement=0xffffn;
 const head=tx([{txid:'dd'.repeat(32),index:0,script:pool}]),mine=tx([{txid:coin.txid,index:coin.vout,script:user}]);
 const inputs=[{txid:head.id,index:0,script:pool},{txid:mine.id,index:0,script:user}];
 const carrying=(statements:bigint[])=>{const t=tx(inputs);t.addOutput(batchWitnessOutput(statements));return psbt(t);};
 const request:SpendStatus={status:'signing',arkTx:carrying([7n,statement]),checkpoints:[psbt(head),psbt(mine)],checkpoint:psbt(mine),vin:1};
 checkSigningRequest(request,coin,hex.encode(pool),statement);
 assert.throws(()=>checkSigningRequest(request,coin,hex.encode(user),statement),/pool head/);
 assert.throws(()=>checkSigningRequest(request,{...coin,vout:0},hex.encode(pool),statement),/deposit coin/);
 const elsewhere=tx([{txid:head.id,index:0,script:pool},{txid:'ee'.repeat(32),index:0,script:user}]);
 assert.throws(()=>checkSigningRequest({...request,arkTx:psbt(elsewhere)},coin,hex.encode(pool),statement),/deposit coin/);
 assert.throws(()=>checkSigningRequest({...request,arkTx:carrying([7n,statement+1n])},coin,hex.encode(pool),statement),/carry this deposit/);
 assert.throws(()=>checkSigningRequest({...request,arkTx:psbt(tx(inputs))},coin,hex.encode(pool),statement),/witness cannot be read/);
});

test('batchStatements reads every slot of a witness rollupWitness wrote, last slot first, and refuses one it cannot read',()=>{
 const fixture=JSON.parse(readFileSync('tools/vm/testdata/rollup-epoch-covenant-snarkjs.json','utf8')),[slot]=fixture.slots,publics=slot.publicSignals.map(BigInt);
 const other=[publics[0]+1n,...publics.slice(1)],items=rollupWitness(fixture.batch.proof,[{proof:slot.proof,publics},{proof:slot.proof,publics:other}]);
 const witnessed=(witness:Uint8Array[])=>{const t=tx([{txid:'dd'.repeat(32),index:0,script:hex.decode('0014'+'aa'.repeat(20))}]);t.addOutput(witnessOutput(witness));return t;};
 assert.deepEqual(batchStatements(witnessed(items)),[other[0],publics[0]]);
 for(const bad of [items.slice(0,8),items.slice(0,-1)])assert.throws(()=>batchStatements(witnessed(bad)),/witness cannot be read/);
 assert.throws(()=>batchStatements(tx([{txid:'dd'.repeat(32),index:0,script:hex.decode('0014'+'aa'.repeat(20))}])),/witness cannot be read/);
});

test('waiting on a spend signs each distinct batch once and stops when it is settled',async()=>{
 const replies:SpendStatus[]=[{status:'pending'},{status:'signing',arkTx:'A'},{status:'signing',arkTx:'A'},{status:'pending'},{status:'signing',arkTx:'B'},{status:'included',batch:4,txid:'t'}];
 const signed:string[]=[];
 const final=await waitForSpend('id',async s=>{signed.push(s.arkTx!);},async()=>replies.shift() as never,0);
 assert.deepEqual(signed,['A','B']);
 assert.deepEqual(final,{status:'included',batch:4,txid:'t'});
});

test('the API client retries outages, but reports a refusal at once',async()=>{
 let calls=0;
 const flaky=(async()=>{calls++;if(calls===1)throw new TypeError('fetch failed');if(calls===2)return new Response('{}',{status:502});return new Response('{"ok":1}',{status:200});}) as unknown as typeof fetch;
 assert.deepEqual(await rollupApi('/status',undefined,flaky,0),{ok:1});
 assert.equal(calls,3);
 const refusing=(async()=>new Response('{"error":"Invalid client proof."}',{status:400})) as unknown as typeof fetch;
 await assert.rejects(rollupApi('/spends',{},refusing,0),/Invalid client proof/);
 const seen:string[]=[],spy=(async(url:string)=>{seen.push(url);return new Response('{}');}) as unknown as typeof fetch;
 await rollupApi('/status',undefined,spy,0);await rollupApi('/status',undefined,spy,0,'http://pool.test');await poolApiOf('http://pool.test',spy)('/status');
 assert.deepEqual(seen,['/api/rollup/status','http://pool.test/api/rollup/status','http://pool.test/api/rollup/status'],'a page keeps relative URLs; a Node caller names the pool by origin');
});

test('a refusal keeps the pool\'s rejection code, so a lost race reads differently from other errors',async()=>{
 const refusing=(async()=>new Response(JSON.stringify({error:'The note is already spent or pending.',code:'double-spend'}),{status:400})) as unknown as typeof fetch;
 await assert.rejects(rollupApi('/spends',{},refusing,0),(error:Error&{status?:number;code?:string})=>error.status===400&&error.code==='double-spend'&&/already spent/.test(error.message));
});

test('auto-shield takes every spendable coin the pool will still accept, BTC first, then listed assets one coin at a time',()=>{
 const now=1_000_000,x='ee'.repeat(34),y='ff'.repeat(34);
 const coin=(n:number,value:number,hours:number,assets?:{assetId:string;amount:bigint}[])=>({txid:String(n).repeat(64).slice(0,64),vout:0,value,expiresAt:now+hours*3600_000,...(assets?{assets}:{})});
 const fresh=[coin(1,600,100),coin(2,500,100),coin(3,330,100,[{assetId:x,amount:9n}]),coin(4,330,100,[{assetId:y,amount:5n}]),coin(5,900,20)];
 assert.deepEqual(shieldPlan(fresh,new Set([x]),now,25*3600_000),{kind:'btc',coins:[fresh[0],fresh[1]],amount:1100},'expiring and asset coins stay out of the BTC deposit');
 assert.deepEqual(shieldPlan(fresh.slice(2),new Set([x]),now,25*3600_000),{kind:'asset',coin:fresh[2],assetId:x,units:9n},'only a listed asset');
 assert.equal(shieldPlan([coin(1,329,100),coin(5,900,20)],new Set(),now,25*3600_000),undefined,'below the dust, or expiring');
});

const flat={fixedSats:100,bps:0},feeAddress=rollupAddressOf({owner:1n,viewPublic:new Uint8Array(32).fill(7)});
const coinOf=(n:number,value:number,assets?:ArkCoin['assets']):ArkCoin=>({txid:String(n).repeat(64).slice(0,64),vout:0,value,...(assets?{assets}:{})});
const planned=(coins:ArkCoin[],fee?:Parameters<typeof shieldPlan>[4],listed:string[]=[])=>shieldPlan(coins,new Set(listed),0,0,fee);

test('past the coin cap, a fee the soonest coins cannot cover takes the largest coins instead',()=>{
 const soon=Array.from({length:20},(_,i)=>({...coinOf(i+10,330),expiresAt:1_000})),big={...coinOf(9,20_000),expiresAt:2_000};
 const plan=shieldPlan([...soon,big],new Set(),0,0,{schedule:{fixedSats:7_000,bps:0}},20);
 assert.ok(plan?.kind==='btc'&&plan.coins.length===20&&plan.coins.includes(big),JSON.stringify(plan?.kind));
 assert.deepEqual(shieldPlan([...soon,big],new Set(),0,0,{},20),{kind:'btc',coins:soon,amount:6_600},'with no fee, the soonest to expire still go first');
});

test('when no merged group nets past the fee, the largest pool payout goes alone, fee-free',()=>{
 const early=Array.from({length:20},(_,i)=>({...coinOf(i+10,400),expiresAt:1_000})),payout={...coinOf(9,330),expiresAt:2_000};
 assert.deepEqual(shieldPlan([...early,payout],new Set(),0,0,{schedule:{fixedSats:8_000,bps:0},exempt:c=>c===payout},20),{kind:'btc',coins:[payout],amount:330},'past the cap');
 const large={...coinOf(8,5_000)},plainCoin=coinOf(7,400);
 assert.deepEqual(shieldPlan([large,plainCoin],new Set(),0,0,{schedule:{fixedSats:10_000,bps:0},exempt:c=>c===large}),{kind:'btc',coins:[large],amount:5_000},'and uncapped');
});

test('with a fee on, a plan whose coins are all pool payouts deposits the largest alone, so it keeps its exemption',()=>{
 const [a,b,c]=[coinOf(1,500),coinOf(2,900),coinOf(3,700)],exempt=()=>true;
 assert.deepEqual(planned([a,b,c],{schedule:flat,exempt}),{kind:'btc',coins:[b],amount:900});
 assert.deepEqual(planned([a,b,c],{schedule:flat,exempt:coin=>coin!==c}),{kind:'btc',coins:[a,b,c],amount:2100},'one coin that is not a payout leaves them merged');
 for(const fee of [{schedule:flat},{exempt},{schedule:{fixedSats:0,bps:0},exempt}])assert.deepEqual(planned([a,b,c],fee),{kind:'btc',coins:[a,b,c],amount:2100},'with no fee charging, or no exemption known, they merge as ever');
 assert.deepEqual(planned([c],{schedule:flat,exempt}),{kind:'btc',coins:[c],amount:700});
 const [small,large]=[coinOf(5,330),coinOf(6,400)],half=[coinOf(7,200),coinOf(8,200)];
 assert.deepEqual(planned([small,large],{schedule:flat,exempt}),{kind:'btc',coins:[large],amount:400},'the largest payout goes first, fee-free');
 assert.deepEqual(planned([small],{schedule:flat,exempt}),{kind:'btc',coins:[small],amount:330},'and the other alone on a later pass');
 assert.equal(planned(half,{schedule:flat,exempt:coin=>coin===half[0]}),undefined,'one coin that pays makes the whole plan pay: 400 less 100 is under the minimum');
});

test('a plan the fee would leave under the dust minimum is not shielded, and an asset coin behind it still is',()=>{
 const x='ee'.repeat(34),asset=coinOf(2,330,[{assetId:x,amount:9n}]),small=coinOf(1,400);
 assert.equal(planned([small],{schedule:flat}),undefined,'400 less the 100 fee leaves 300');
 assert.deepEqual(planned([small]),{kind:'btc',coins:[small],amount:400},'with no fee it shields as ever');
 assert.deepEqual(planned([small,asset],{schedule:flat},[x]),{kind:'asset',coin:asset,assetId:x,units:9n});
 assert.deepEqual([330,429,430].map(value=>planned([coinOf(3,value)],{schedule:flat})?.kind),[undefined,undefined,'btc'],'the plan keeps exactly the minimum, and plain sats get no free allowance');
 assert.deepEqual([659,660].map(value=>planned([coinOf(3,value)],{schedule:{fixedSats:0,bps:5_000}})?.kind),[undefined,'btc'],'the bps share rounds up');
 assert.deepEqual([329,330,429].map(value=>planned([coinOf(3,value)],{schedule:flat,exempt:()=>true})?.kind),[undefined,'btc','btc'],'a pool payout pays no fee, so only the dust minimum gates it');
 assert.equal(planned([small],{schedule:flat,exempt:()=>false}),undefined,'a coin that is not a payout still pays');
});

test('an asset coin shields when its carrier is free or the fee still leaves a dust carrier',()=>{
 const x='ee'.repeat(34),asset=(value:number)=>coinOf(1,value,[{assetId:x,amount:9n}]),carriers=[300,330,331,400,430,1000];
 assert.deepEqual(carriers.map(value=>shieldableWithFee({kind:'asset',coin:asset(value),assetId:x,units:9n},flat)),[true,true,false,false,true,true]);
 assert.deepEqual(carriers.map(value=>planned([asset(value)],{schedule:flat},[x])?.kind),['asset','asset',undefined,undefined,'asset','asset'],'the plan agrees');
 const returning=()=>true;
 assert.ok(carriers.every(value=>shieldableWithFee({kind:'asset',coin:asset(value),assetId:x,units:9n},flat,returning)),'a returning payout owes no carrier fee');
 assert.deepEqual([returning,()=>false].map(exempt=>planned([asset(400)],{schedule:flat,exempt},[x])?.kind),['asset',undefined]);
 const paying=coinOf(2,1000,[{assetId:x,amount:3n}]);
 assert.deepEqual(planned([asset(400),paying],{schedule:flat},[x]),{kind:'asset',coin:paying,assetId:x,units:3n},'a coin the fee would eat does not hold back the next one');
});

test('a plan owes the schedule\'s fee, and nothing when every coin in it is exempt',()=>{
 const x='ee'.repeat(34),schedule={fixedSats:100,bps:50},[a,b]=[coinOf(1,60_000),coinOf(2,40_000)],btc:ShieldPlan={kind:'btc',coins:[a,b],amount:100_000};
 const carrier=(value:number):ShieldPlan=>({kind:'asset',coin:coinOf(3,value,[{assetId:x,amount:9n}]),assetId:x,units:9n});
 assert.deepEqual([planFeeOf(btc,schedule),planFeeOf(btc,schedule,()=>true),planFeeOf(btc,schedule,coin=>coin===a),planFeeOf(btc,undefined)],[500n,0n,500n,0n],'one coin that pays makes the plan pay on the whole amount');
 assert.deepEqual([330,400].map(value=>planFeeOf(carrier(value),schedule)),[0n,100n],'a dust carrier is free and a bigger one pays the whole fee');
 assert.equal(planFeeOf(carrier(400),schedule,()=>true),0n);
});

test('a pool that advertises a malformed fee is read as no fee',()=>{
 const status=(depositFee:unknown)=>({pool:{depositFee}}) as never,good={fixedSats:100,bps:25,address:feeAddress};
 assert.deepEqual(depositFeeFor(status(good)),good);
 for(const bad of [{fixedSats:1,bps:99_999,address:feeAddress},{...good,fixedSats:0,bps:0},{...good,address:'shrol2xyz'},'fee',null,undefined])assert.equal(depositFeeFor(status(bad)),undefined,JSON.stringify(bad));
 assert.equal(depositFeeFor(undefined),undefined);
 assert.equal(depositFeeFor({} as never),undefined);
});

test('waiting on a spend gives up at its deadline, so a stalled batch cannot hold the wallet',async(t)=>{
 t.mock.timers.enable({apis:['Date']});
 let polls=0;
 const api=(async()=>{polls++;t.mock.timers.tick(15);return {status:'pending'};}) as never;
 await assert.rejects(waitForSpend('ab',async()=>{},api,1,20),/has not confirmed this yet/);
 assert.equal(polls,2);
});

test('an invoice takes a typed amount only when it pins none, and Lightning addresses are not invoices',()=>{
 const pinned='lntbs10u1p4dpdhppp5mrkkvsl380k972sd7admdw8f2q27a3afwkz4hhcneq6ycsx62dysdqqcqzzsxqyz5vqsp5vga9lqg0c6dlele06x7zduqwjeevhwyur8erfhr073vttlsrwh0s9qxpqysgq';
 const open='lntbs1p4dpdhppp5mrkkvsl380k972sd7admdw8f2q27a3afwkz4hhcneq6ycsx62dysdqqcqzzsxqyz5vqsp5vga9lqg0c6dlele06x7zduqwjeevhwyur8erfhr073vttlsrwh0s9qxpqysgq';
 assert.deepEqual([pinned,`lightning:${pinned}`,'LNBCRT2500U1PXYZ'].map(invoiceCarriesAmount),[true,true,true]);
 assert.deepEqual([open,'lnbc1pxyz','alice@lnurl.mutinynet.arkade.sh','LNURL1DP68GURN8GHJ7','tark1qq'].map(invoiceCarriesAmount),[false,false,false,false,false]);
 assert.deepEqual(['alice@pay.example','LNURL1DP68GURN8GHJ7',open].map(isInvoice),[false,false,true]);
});

test('the send limit checks an invoice at its own amount, an amountless one at the typed amount, and an undecodable one at none',()=>{
 const hash=bech32.toWords(new Uint8Array(32).fill(1)),words=[...Array(7).fill(0),1,hash.length>>5,hash.length&31,...hash,...Array(104).fill(0)];
 const pinned=bech32.encode('lntbs21u',words,false),open=bech32.encode('lntbs',words,false),broken=pinned.slice(0,-1)+(pinned.endsWith('q')?'p':'q');
 assert.deepEqual([pinned,`lightning:${pinned}`,`bitcoin:?lightning=${pinned}`,pinned.toUpperCase(),`LIGHTNING:${pinned.toUpperCase()}`].map(raw=>invoiceSats(raw,5n)),[2100n,2100n,2100n,2100n,2100n],'a scanned code is often upper case');
 assert.deepEqual([invoiceSats(open,5n),invoiceSats(open),invoiceSats(broken,5n)],[5n,undefined,undefined]);
});

test('the status sheet names the step in progress, then the outcome',()=>{
 const a={steps:['Pick notes','Prove the payment on this device','Submit to the pool'],current:1};
 assert.equal(sheetLine(a),'Step 2 of 3: Prove the payment on this device');
 assert.equal(sheetLine({...a,current:3,done:true}),'Done');
 assert.equal(sheetLine({...a,error:'The pool dropped this spend.'}),'The pool dropped this spend.');
});

test('the send line says why one payment cannot take the whole balance, only when the note limit is the reason',()=>{
 const line=(max:bigint,balance:bigint,notes:number,unit='sats')=>sendLimitLine(max,unit,noteCapped(max,balance,notes));
 assert.equal(line(99_850n,100_000n,4),'You can send up to 99,850 sats privately in one payment.');
 assert.equal(line(900n,1_200n,5,'units'),'You can send up to 900 units privately in one payment.');
 assert.equal(line(100_000n,100_000n,3),'Up to 100,000 sats available privately.');
 assert.equal(line(50_000n,70_000n,2),'Up to 50,000 sats available privately.','a note in flight or awaiting recovery is another gap');
 assert.equal(line(0n,700n,4),'Up to 0 sats available privately.','notes the wallet cannot anchor yet are not the limit');
});

test('the send limit formats asset decimals',()=>{
 assert.equal(sendLimitLine(1_250_000n,'USDT',false,6),'Up to 1.25 USDT available privately.');
 assert.equal(sendLimitLine(1_250_000n,'USDT',true,6),'You can send up to 1.25 USDT privately in one payment.');
 assert.equal(sendLimitLine(1_250_000n,'units',false),'Up to 1,250,000 units available privately.');
});

test('the send limit names the route\'s own limit, blocks Review where only pool notes can pay, and offers Merge only where merging two notes makes room',()=>{
 const free={count:4,largest:400n,topThree:900n,total:1000n},held={count:5,largest:500n,topThree:1200n,total:1500n},few={count:2,largest:300n,topThree:500n,total:500n};
 const limit=(kind:SendKind,amount?:bigint,o:Partial<Parameters<typeof sendLimitFor>[0]>={})=>{const {line,reviewable,combine}=sendLimitFor({kind,amount,free,all:free,unchecked:false,privateBrowser:false,lightning:true,unit:'sats',...o});return [line,reviewable,combine];};
 const capped='You can send up to 900 sats privately in one payment.',lightning='Lightning pays from one note, fee included. Your largest note holds 400 sats.',upTo='Up to 500 sats available privately.',off='This server does not carry Lightning payments over private networking yet.';
 assert.deepEqual([undefined,900n,901n,1000n,1001n].map(amount=>limit('private',amount)),[[capped,true,true],[capped,true,false],[capped,false,true],[capped,false,true],[capped,false,false]]);
 assert.deepEqual([901n,1200n,1201n].map(amount=>limit('private',amount,{all:held})),[[HELD_NOTES,false,false],[HELD_NOTES,false,false],[capped,false,false]]);
 assert.deepEqual([undefined,501n].map(amount=>limit('private',amount,{free:few,all:few})),[[upTo,true,false],[upTo,false,false]]);
 assert.deepEqual([undefined,400n,401n,1000n,1001n].map(amount=>limit('invoice',amount)),[[lightning,true,false],[lightning,true,false],[lightning,false,true],[lightning,false,true],[lightning,false,false]]);
 assert.deepEqual([401n,500n,501n].map(amount=>limit('invoice',amount,{all:held})),[[HELD_NOTES,false,false],[HELD_NOTES,false,false],[lightning,false,true]]);
 assert.deepEqual(limit('invoice',400n,{free:few,all:few}),['Lightning pays from one note, fee included. Your largest note holds 300 sats.',false,true],'two free notes are enough to merge');
 assert.deepEqual((['bitcoin','arkade'] as const).map(kind=>limit(kind,401n)),[['A Bitcoin payment leaves the pool from one note, fee included. Your largest note holds 400 sats.',true,true],['An Arkade payment leaves the pool from one note. Your largest note holds 400 sats.',true,true]]);
 const taprootOnly='Private networking carries Bitcoin payments only to Taproot addresses, which start with tb1p.',noBitcoin='Private networking does not carry Bitcoin payments yet.';
 assert.deepEqual([limit('bitcoin',401n,{privateBrowser:true}),limit('bitcoin',401n,{privateBrowser:true,unchecked:true}),limit('bitcoin',401n,{privateBrowser:true,lightning:false}),limit('swap',400n,{privateBrowser:true,lightning:false})],[[taprootOnly,false,false],[taprootOnly,false,false],[noBitcoin,false,false],[noBitcoin,false,false]]);
 const swap='A Bitcoin payment leaves the pool from one note, fee included. Your largest note holds 400 sats.';
 for(const privateBrowser of [false,true])assert.deepEqual([undefined,400n,401n,1001n].map(amount=>limit('swap',amount,{privateBrowser})),[[swap,true,false],[swap,true,false],[swap,false,true],[swap,false,false]],'only a pool note pays a swap');
 assert.deepEqual(limit('swap',401n,{all:held}),[HELD_NOTES,false,false]);
 assert.deepEqual(limit('arkade',undefined,{unit:'USDT',decimals:2}),['An Arkade payment leaves the pool from one note. Your largest note holds 4 USDT.',true,false]);
 assert.deepEqual([undefined,5000n].map(amount=>limit('other',amount)),[[capped,true,true],[capped,true,false]],'a Lightning address keeps today\'s line');
 assert.deepEqual((['private','invoice','swap','other','bitcoin','arkade'] as const).map(kind=>limit(kind,100n,{unchecked:true})),[[UNCHECKED_NOTES,false,false],[UNCHECKED_NOTES,false,false],[UNCHECKED_NOTES,false,false],[UNCHECKED_NOTES,false,false],[UNCHECKED_NOTES,true,false],[UNCHECKED_NOTES,true,false]]);
 assert.deepEqual([limit('invoice',100n,{lightning:false}),limit('invoice',100n,{lightning:false,unchecked:true}),limit('other',5000n,{lightning:false})],[[off,false,false],[off,false,false],[capped,true,false]]);
 assert.deepEqual([limit('swap',400n,{needs:450n}),limit('swap',400n,{needs:1001n}),limit('invoice',400n,{needs:401n}),limit('other',5000n,{needs:450n})],
  [[swap,false,true],[swap,false,false],[lightning,false,true],[capped,false,true]],'a quoted total no free note covers answers for one note, whatever the class');
 assert.deepEqual([limit('swap',400n,{needs:400n}),limit('swap',400n,{needs:450n,unchecked:true})],[[swap,true,false],[UNCHECKED_NOTES,false,false]]);
 assert.deepEqual([undefined,900n,901n,1001n].map(amount=>limit('lnaddress',amount)),[[capped,true,true],[capped,true,false],[capped,false,true],[capped,false,false]],'a Lightning address is paid from three notes');
 assert.deepEqual([limit('lnaddress',901n,{all:held}),limit('lnaddress',100n,{unchecked:true}),limit('lnaddress',100n,{lightning:false})],[[HELD_NOTES,false,false],[UNCHECKED_NOTES,false,false],[off,false,false]]);
});

test('the Send form takes its limit from the note summary and the destination\'s class, gates Review and Send as a link on it, and Merge keeps the amount',()=>{
 const wallet=walletSource();
 assert.ok(wallet.includes('sendNotes=wallet?.noteSummary(sendField),maxSend=sendNotes?.free.topThree??0n;'));
 assert.ok(wallet.includes('const sendTo=sendTarget(sendAsset,to,assetId?units:sendSats,maxSend),sendClass=sendKind(sendTo,!!assetId);'));
 assert.ok(wallet.includes('const sendLimit=sendNotes&&sendAsset?.shielded!==0n?sendLimitFor({kind:sendClass,amount:assetId?units:sendClass===\'invoice\'?invoiceSats(sendTo,sendSats):sendSats,needs:quoteNeeds===undefined?undefined:BigInt(quoteNeeds),...sendNotes,unchecked:!!wallet?.unchecked,privateBrowser:!batchStreams,lightning:lightningOn,unit,decimals}):undefined;'));
 assert.ok(wallet.includes('const {quote,error:quoteError,needs:quoteNeeds,pending:quoting,expired:expiredQuote}=quotes.read(quoteContext);'),'the limit reads the shortfall total the standing refusal carries');
 assert.ok(wallet.includes('sendSats!==undefined&&!invoiceCarriesAmount(to)?{amount:Number(sendSats)}:{}'),'the quote drops a typed amount the invoice overrides, as the limit does');
 assert.ok(wallet.includes('<SendLimit limit={sendLimit} busy={walletBusy} onCombine={()=>combineNotes()} combineReason='));
 assert.match(wallet,/run\(\(\)=>wallet!\.mergeLargest\(sendField,[^\n]+,'Merging two notes',undefined,\(\)=>false\)/);
 assert.match(wallet,/<button className="stock-primary" disabled=\{reviewDisabled\|\|sendLimit\?\.reviewable===false\}/,'Review');
 assert.match(wallet,/<button type="button" className="stock-ghost" disabled=\{[^}]*\|\|sendLimit\?\.reviewable===false\|\|[^}]*\}[^\n]*>Send as a link/,'Send as a link');
 assert.doesNotMatch(wallet,/\.merge\(|sendCapped/);
 assert.equal(COMBINE_LINE,'One payment can use up to three notes, or one note for Lightning invoices, Bitcoin and Arkade payments. Merging your two largest notes into one raises the limit.');
 assert.equal(renderToStaticMarkup(createElement(SendLimit,{limit:{line:'Up to 5 sats available privately.',combine:true},onCombine:()=>{}})),`<p class="stock-muted">Up to 5 sats available privately.</p><p class="stock-muted">${COMBINE_LINE}</p><p><button type="button" class="stock-ghost stock-mini">Merge two notes</button></p>`);
 assert.match(renderToStaticMarkup(createElement(SendLimit,{limit:{line:'x',combine:true},busy:true,onCombine:()=>{}})),/<button type="button" class="stock-ghost stock-mini" disabled="">Merge two notes<\/button>/);
});

test('the Merge answer appears after its button and disappears when the limit hides the button',()=>{
 const render=(combine:boolean)=>renderToStaticMarkup(createElement(SendLimit,{limit:{line:'Up to 5 sats available privately.',combine},onCombine:()=>{},combineReason:'too-few-notes'}));
 assert.match(render(true),/>Merge two notes<\/button><\/p><p class="stock-blocked" role="status">There aren&#x27;t two free notes to merge right now\.<\/p>/);
 assert.doesNotMatch(render(false),/Merge two notes|free notes to merge/);
 const wallet=walletPage();
 assert.match(wallet,/<SendLimit [^\n]*combineReason=\{combineNote\?\.asset===sendField\?combineNote\.reason:undefined\}/);
 assert.doesNotMatch(readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8'),/<WalletActionAnswer action="combine"/);
});

test('Merge clears its answer on another press or when the button disappears',()=>{
 const wallet=walletPage();
 assert.match(wallet,/const combineVisible=sendVisible&&sendLimit\?\.combine===true&&!shownReview&&!shownLink&&!sent\?\.result;/);
 assert.match(wallet,/useEffect\(\(\)=>\{if\(!combineVisible&&combineNote\)setCombineNote\(undefined\);\},\[combineVisible,combineNote\]\);/);
 assert.match(wallet,/const combineNotes=\(\)=>\{\s*setCombineNote\(undefined\);[\s\S]*?wallet!\.mergeLargest\(sendField,reason=>\{if\(current\(\)\)setCombineNote\(\{asset:sendField,reason\}\);\}\)/);
});

test('every wallet change updates the page\'s quote funds, so the unchecked-to-checked flip reaches the quote fingerprint',()=>{
 const wallet=walletSource();
 assert.ok(wallet.includes('unwatch.push(created.onShieldedChange(()=>{if(current()){funds.update();setTick(t=>t+1);}}));'));
});

test('the renew button hands the wallet\'s start signal to the renewal sheet, so a failure after settle began stays unknown',()=>{
 const wallet=walletSource();
 assert.equal(wallet.match(/renewPageCoins\(/g)?.length,1,'one renewal call site');
 assert.match(wallet,/renewPageCoins\((\w+)=>wallet\.renew\(\1,[^\n]+\),sheetOwner\)/,'the callback renewPageCoins gives is the one wallet.renew receives');
});

test('Renew uses the engine reason and shows it beside the action in the view that started it',()=>{
 const wallet=walletPage();
 assert.match(wallet,/const renew=async\(place:'home'\|'receive'\)/);
 assert.match(wallet,/quotes\.clear\(\);setRenewNote\(undefined\);/);
 assert.match(wallet,/wallet\.renew\(started,reason=>\{if\(current\(\)\)setRenewNote\(\{place,reason\}\);\}\)/);
 for(const place of ['home','receive'])assert.match(wallet,new RegExp(`renewNote\\?\\.place==='${place}'&&<WalletActionAnswer action="renew" reason=\\{renewNote\\.reason\\}`));
});

test('Shield again clears its answer on the next press before saving the pressed coins',()=>{
 const wallet=walletPage();
 assert.match(wallet,/setShieldNote\(undefined\);const current=sheetOwner\.session\(\),key=shieldCoinKey\(coins\);\s+void run\(\(\)=>wallet!\.shield\(coins,reason=>\{if\(current\(\)\)setShieldNote\(\{key,place,reason\}\);\}\)/);
 for(const [coins,place] of [['paidOut',"'btc'"],['a.coins','a.assetId']])assert.ok(wallet.includes(`shieldAgain(${coins},${place})`));
});

const walletPage=()=>walletSource();

test('a Shield again answer matches the same outpoints in any order and leaves a changed row',async()=>{
 const {shieldCoinKey}=await import('../app/src/rollup-client.ts');
 const a={txid:'a1'.repeat(32),vout:1},b={txid:'b2'.repeat(32),vout:0};
 const key=shieldCoinKey([a,b]);
 assert.equal(key,shieldCoinKey([{...b},{...a}]));
 assert.notEqual(key,shieldCoinKey([a]));
 assert.notEqual(key,shieldCoinKey([a,{...b,vout:1}]));
 const wallet=walletPage();
 for(const [coins,place] of [['paidOut',"'btc'"],['a.coins','a.assetId']])assert.ok(wallet.includes(`shieldNote?.place===${place}&&shieldNote.key===shieldCoinKey(${coins})&&<WalletActionAnswer action="shield"`));
});

test('ReceivePortal gets the description decided by the wallet invoice description rule',()=>{
 const wallet=walletPage();
 assert.ok(/const receiveDescription=[^\r\n]*:!receiveStatus\.showDescription\|\|!showReceiveDescription\(receivePayload,shownInvoice\?\.outcome\)\?undefined:/.test(wallet),'both the code status and invoice outcome control receiveDescription');
 assert.ok(/<ReceivePortal\b[^\r\n]*\bdescription=\{receiveDescription\}/.test(wallet),'ReceivePortal receives the computed description');
});

for(const [writer,line] of [
 ['receiver failure', "if(methodsFailure(error))setTick(t=>t+1);else setReceiveError(source,noSwapErrorText(error)??readErrorText(error));"],
 ['hidden watchdog', 'if(document.hidden){setReceiverError(`${message} Return to Shielded and restart private receive.`);return;}'],
 ['manual watchdog restart', 'if(!storage||!claimPrivateReceiveRestart(storage)){setReceiverError(`${message} Use Restart private receive.`);return;}'],
 ['automatic watchdog restart', 'setReceiverError(`${message} Restarting private receive automatically once.`);'],
 ['deferred watchdog restart', "setUnifiedStage('Private receive stalled');\n      setReceiverError(`${message} Use Restart private receive.`);"],
 ['activation retry', 'setReceiverError(`${readErrorText(error)} Retrying privately…`);'],
] as const){
 test(`the ${writer} writes the receiver error`,()=>{
  assert.ok(walletPage().includes(line),line);
 });
}

for(const [clear,pattern] of [
 ['manual retry', /lnBusyRef\.current=true;setLnBusy\(true\);setReceiverError\(''\);/],
 ['stalled restart', /if\(receiveStalled\(\)\)\{[^\r\n]*setReceiverError\(''\);setUnifiedStage\('Restarting private receive'\);reload\(\);/],
] as const){
 test(`the ${clear} clears the receiver error`,()=>{
  assert.ok(pattern.test(walletPage()),String(pattern));
 });
}

test('a swap service that never arrives offers the restart without taking it, and a late one takes the offer back',()=>{
 const wallet=walletPage(),watchdog=/const swapsWatchdog=createProgressWatchdog\(PRIVATE_RECEIVE_STALL_MS,\(\)=>\{([\s\S]*?)\n   \}\);/.exec(wallet)?.[1]??'';
 assert.ok(watchdog.includes('setReceiverError(SWAPS_STALLED);'),'the swap service has a watchdog of its own, since the address service can be up without it');
 assert.doesNotMatch(watchdog,/restartStalled|reload|claimPrivateReceiveRestart/,'a landed bind clears the restart stamp, so an automatic reload here would repeat for ever');
 assert.ok(watchdog.includes('swapsStalledRef.current=true;if(unifiedStalledRef.current)return;'),'it is marked even while the address is stalled too, and leaves the address its own text');
 assert.match(wallet,/const showReceiver=[^\r\n]*unifiedStalledRef\.current=false;setUnifiedStalled\(swapsStalledRef\.current\);[^\r\n]*setReceiverError\(swapsStalledRef\.current\?SWAPS_STALLED:''\);\}\};/,'an address that lands keeps the notice of a swap service that has not');
 assert.ok(wallet.includes('const receiveStalled=()=>unifiedStalledRef.current||swapsStalledRef.current;'),'either mark lets the button restart');
 assert.ok(wallet.includes('startupWatchdog.arm();swapsWatchdog.arm();'),'it is armed with the start');
 assert.ok(wallet.includes("handOver:parts=>{swapsWatchdog.stop();if(swapsStalledRef.current&&!unifiedStalledRef.current){setUnifiedStalled(false);setReceiverError('');}swapsStalledRef.current=false;"),'the hand-over disarms it and clears its own mark, never one the missing address left');
});

test('Lightning startup failure disarms every watchdog and the queued restart',()=>{
 const wallet=walletPage();
 assert.match(wallet,/const reportLightningStartError=\(error:unknown\)=>\{\s*if\(session\.active\(\)&&!restoring\.current&&mounted\.current\)\{\s*lightningStartupFailed=true;stopReceiveRestarts\(\);setLightningStartError\(errorText\(error\)\);/,'an active terminal failure stops the restart machinery before recording the error');
 assert.match(wallet,/const stopReceiveRestarts=\(\)=>\{\s*stopReceiveWatchdogs\(\);if\(autoRestartTimer!==undefined\)clearTimeout\(autoRestartTimer\);autoRestartTimer=undefined;/,'stopping restarts also cancels the queued reload');
 assert.ok(wallet.includes('stopReceiveWatchdogs=()=>{startupWatchdog.stop();activationWatchdog.stop();swapsWatchdog.stop();};'),'every watchdog disarms');
 assert.ok(/handOver:[^\r\n]*,report:reportLightningStartError,/.test(wallet),'Lightning startup receives the startup callback');
});

test('Lightning startup failure removes only a contention notice',()=>{
 assert.match(walletPage(),/setLightningStartError\(errorText\(error\)\);\s*setLightningNotice\(current=>current\?\.busy\?undefined:current\);/,'an ordinary notice survives terminal startup failure');
});

test('a terminal startup failure supersedes the queued restart label',()=>{
 assert.match(walletPage(),/:unifiedStage==='Restarting private receive'&&!receiveStatus\.showStartupFailure\?'Restarting private receive…':receiveStatus\.addressUnavailable\?'Unified address unavailable':/);
});

test('Lightning runtime reports write only the notice and retain whether the session is busy',()=>{
 const wallet=walletPage();
 assert.match(wallet,/const reportLightningNotice=\(error:unknown\)=>\{\s*if\(session\.active\(\)&&!restoring\.current&&mounted\.current\)\{\s*const notice=\{message:errorText\(error\),busy:error instanceof LightningSessionBusy\};\s*if\(notice\.busy&&lightningStartupFailed\)return;\s*setLightningNotice\(current=>notice\.busy&&current&&!current\.busy\?current:notice\);/,'contention retains an ordinary notice and is dropped after terminal startup failure');
 assert.ok(/createPrivateLightning\(\{[^\r\n]*,onError:reportLightningNotice,/.test(wallet),'the Lightning service receives the runtime callback');
});

test('publishing a receiver leaves maintenance and state-read errors intact',()=>{
 const wallet=walletPage(),showReceiver=wallet.split('\n').find(line=>line.includes('const showReceiver='))??'';
 assert.match(wallet,/const setReceiverError=\(message:string\)=>setReceiveError\('receiver',message\);/);
 assert.match(showReceiver,/setUnifiedStage\('Unified address ready'\);setReceiverError\(swapsStalledRef\.current\?SWAPS_STALLED:''\);/);
 assert.doesNotMatch(showReceiver,/setLightning(?:StartError|Notice)\(/);
});

test('only a landed bind clears the one automatic restart, never a saved address shown at launch',()=>{
 const wallet=walletPage(),showReceiver=wallet.split('\n').find(line=>line.includes('const showReceiver='))??'';
 assert.doesNotMatch(showReceiver,/clearPrivateReceiveRestart|clearReceiveRestart/);
 assert.match(wallet,/const clearReceiveRestart=\(\)=>\{const storage=receiveRecoveryStorage\(\);if\(storage\)clearPrivateReceiveRestart\(storage\);\};/);
 assert.equal((wallet.match(/clearPrivateReceiveRestart\(/g)??[]).length,1,'only that helper reaches the stored guard');
 assert.match(wallet,/const owned=await service\.claimName\(\{privately:true\}\);clearReceiveRestart\(\);showReceiver\(service,owned\);/,'a retry clears it once its bind has landed');
 assert.match(wallet,/activationWatchdog\.stop\(\);clearReceiveRestart\(\);/,'a resolved activation clears it');
 assert.equal((wallet.match(/if\(methodsFailure\(error\)&&receiveCurrent\(service\)\)\{\s*clearReceiveRestart\(\);/g)??[]).length,2,'a methods failure is reported only after the bind');
});

test('a private receive state read reports its own error and clears it on success',()=>{
 const wallet=walletPage();
 assert.match(wallet,/readPrivateReceiveNotice\(service,\(\)=>!stop&&receiveCurrent\(service\),setPrivateNotice,message=>setReceiveError\('state',message\)\)/);
});

test('receiver maintenance reports and clears the operation that finished',()=>{
 const wallet=walletPage();
 assert.match(wallet,/service\.start\(\(error,source\)=>\{\s*if\(current\(\)&&receiveCurrent\(service\)\)/);
 assert.match(wallet,/source=>\{if\(current\(\)&&receiveCurrent\(service\)\)setReceiveError\(source,''\);\}\);/);
});

test('a maintenance methods failure clears that operation before refreshing the private notice',()=>{
 assert.match(walletPage(),/service\.start\(\(error,source\)=>\{\s*if\(current\(\)&&receiveCurrent\(service\)\)\{\s*if\(methodsFailure\(error\)\)setReceiveError\(source,''\);\s*lnFail\(error,source\);/);
});

test('the receiver alert uses the shared error selector',()=>{
 assert.match(walletPage(),/const receiverError=visibleReceiveError\(receiveErrors\);/);
});

test('publication, listener registration, and private receive state settle independently',async()=>{
 let errors:ReceiveError[]=[],notice='';
 const report=(source:ReceiveError['source'],message:string)=>{errors=updateReceiveError(errors,source,message);};
 const saved=deferred<string>(),registered=deferred<void>();
 const state={on:false,pending:false,refused:true,withdrawing:false,listed:null};
 const firstRead=deferred<typeof state>(),nextRead=deferred<typeof state>();
 const read=(promise:Promise<typeof state>)=>readPrivateReceiveNotice({privateReceiveState:()=>promise},()=>true,message=>{notice=message;},message=>report('state',message));
 const publication=saved.promise.then(()=>report('receiver',''));
 const registration=registered.promise.then(()=>report('listener',''));
 const first=read(firstRead.promise);
 report('receiver','Waiting for the saved address');
 report('listener','Listener could not start');
 firstRead.reject(new Error('Private receive state is unavailable'));await first;
 const recovery=read(nextRead.promise);
 assert.equal(visibleReceiveError(errors),'Private receive state is unavailable');
 saved.resolve('saved@example.com');await publication;
 assert.deepEqual(errors.map(error=>error.source),['listener','state']);
 nextRead.resolve(state);await recovery;
 assert.match(notice,/did not keep the private receive address/);
 assert.equal(visibleReceiveError(errors),'Listener could not start');
 report('poll','Listener could not start');
 registered.resolve();await registration;
 assert.deepEqual(errors,[{source:'poll',message:'Listener could not start'}]);
 report('poll','');
 assert.equal(visibleReceiveError(errors),'');
});

for(const outcome of ['resolved','rejected'] as const){
 test(`an obsolete ${outcome} private receive read leaves the current notice and error intact`,async()=>{
  const state={on:false,pending:false,refused:true,withdrawing:false,listed:null};
  const result=deferred<typeof state>(),notices:string[]=[],reports:string[]=[];
  const reading=readPrivateReceiveNotice({privateReceiveState:()=>result.promise},()=>false,message=>notices.push(message),message=>reports.push(message));
  if(outcome==='resolved')result.resolve(state);else result.reject(new Error('Private receive state is unavailable'));
  await reading;
  assert.deepEqual(notices,[]);
  assert.deepEqual(reports,[]);
 });
}

test('clearing an absent receive error preserves the current array',()=>{
 const errors:ReceiveError[]=[{source:'listener',message:'Listener could not start'}];
 assert.strictEqual(updateReceiveError(errors,'poll',''),errors);
});

test('starting a wallet session clears all three Lightning states',()=>{
 const reset=walletPage().split('\n').find(line=>line.includes("unifiedAddressRef.current='';payoutWatchRevision.current=0;"))??'';
 assert.ok(/setUnifiedAddress\(''\);setReceiveErrors\(\[\]\);setLightningStartError\(''\);setLightningNotice\(undefined\);/.test(reset),'the address and all three Lightning states reset together');
});

test('Receive gets the helper decisions for both code areas and all error controls',()=>{
 const wallet=walletPage(),portal=/<ReceivePortal\b[\s\S]*?<\/ReceivePortal>/.exec(wallet)?.[0]??'';
 assert.ok(wallet.includes('const receiveStatus=showReceiveStatus(receivePayload,{receiverError:!!receiverError,lightningStartError:!!lightningStartError,unifiedStalled,unifiedAddress:!!unifiedAddress,swaps:!!wallet?.swaps,startupError:!!startupError});'),'the helper receives the active payload, Receive errors, and wallet readiness');
 assert.match(wallet,/const receiveAction=receiveBlocked\?undefined:receivePayload==='bitcoin'[\s\S]{0,600}?\n  :receivePayload==='bitcoin'[^\n]+\n  :receiveStatus\.showRestart\?/,'the helper controls the Restart action');
 assert.match(wallet,/bitcoin\.error\?<><button[\s\S]{0,400}?New Bitcoin address<\/button><\/>/,'an address that cannot be read still offers a new one');
 assert.ok(/:receivePayload==='invoice'\?receiveStatus\.startupStatus\?\?/.test(wallet),'the helper controls the invoice startup line');
 assert.ok(/:bitcoin\.error\?\?receiveStatus\.startupStatus\?\?/.test(wallet),'the same helper controls the Bitcoin startup line');
 assert.ok(/:receiveStatus\.addressUnavailable\?'Unified address unavailable':/.test(wallet),'the helper controls the unavailable address line');
 assert.ok(/\bloading=\{receiveLoading\}[^\r\n]*\baction=\{receiveAction\}/.test(portal),'ReceivePortal receives the computed loading line and action');
 assert.ok(/\{!receiveBlocked&&receiveStatus\.showStartupFailure&&<section className="stock-warning" role="alert">/.test(portal),'the helper controls the startup failure alert');
 assert.ok(portal.includes('{!receiveBlocked&&receiveStatus.showReceiverError&&<p className="stock-blocked" role="alert">{receiverError}</p>}'),'the helper controls the receiver alert');
 assert.match(portal,/\{privateNotice&&<p className="stock-blocked" role="alert">\{privateNotice\}<\/p>\}\s*<\/>\}\s*\{!receiveBlocked&&receiveStatus\.showStartupFailure/,'both alerts sit outside the unified-only part, so the Bitcoin view reaches them');
 assert.doesNotMatch(portal,/\blightningNotice\b/);
});

test('the Bitcoin line, the code and the reopen sentence all follow the helper and the request',()=>{
 const wallet=walletPage();
 assert.ok(wallet.includes('const bitcoinLine=showBitcoinDescription({paused:!!feePaused,received:!!bitcoin.received,terms:!!bitcoinTerms,tooSmall:!!bitcoinTerms?.tooSmall,error:!!bitcoin.error,unavailable:receiveStatus.bitcoinUnavailable});'),'every state the line depends on reaches the helper');
 assert.ok(wallet.includes(":receivePayload==='bitcoin'?!bitcoinLine?undefined:bitcoin.received?DETECTED_LINE:bitcoin.value&&bitcoinAllowed?`Use once on Mutinynet. Minimum ${satsText(bitcoinTerms.minSats)}. Up to ${satsText(bitcoin.value.maxFee)} is taken to move the deposit in. ${reopenLine(bitcoin.value.maxFee)}`:'A fresh address for one Bitcoin payment.'"),'the page obeys the helper, names both fees from the schedule, and asks only the unpaid address to be opened again');
 assert.ok(wallet.includes("const DETECTED_LINE='Keep this wallet open. The money moves into your private balance once the payment is confirmed.';"),'a detected payment asks for the one thing that moves it in');
 assert.doesNotMatch(wallet.slice(wallet.indexOf('const receiveDescription='),wallet.indexOf('const receiveAction=')),/executor|to board/,'no main-screen line below the address names the executor or boarding');
 assert.ok(wallet.includes(":receivePayload==='bitcoin'?bitcoinAllowed?bitcoin.value?.address??'':''"),'no code, QR or payment link while the typed amount is below the minimum');
});

test('a deposit on its way in from Bitcoin reads by its own stage, not by the payout wording',()=>{
 const wallet=walletPage();
 assert.ok(wallet.includes("const BOARDING_STATUS:Record<string,string>={...LIGHTNING_STATUS,received:'Waiting for a Bitcoin confirmation',shielding:'Received; being moved in',expiring:'It is renewed first, then moved in',stuck:'Received; it has not moved in yet'};"),'each stage of a Bitcoin deposit says where the money stands');
 assert.ok(wallet.includes("kind==='lightning-receive'?(item.intent?.metadata?.stage==='boarding'?BOARDING_STATUS:LIGHTNING_STATUS)[item.intent?.outcome??'received']"),'and only a deposit still coming in reads from that map');
});

test('invoice updates replace the prior failure with the latest snapshot failure',()=>{
 const update=walletPage().split('\n').find(line=>line.includes('parts.swaps.onUpdate'))??'';
 assert.ok(update.includes('if(current()&&lnurlRef.current===parts.lnurl)setInvoice(i=>i?.id===swap.id?{...i,outcome,failure:swap.failure}:i);'),'a matching snapshot replaces failure even when it is absent');
});

test('Lightning runtime reports appear as a status on Home',()=>{
 assert.ok(walletPage().includes("{(docked?!sheetOpen:tab==='home')&&lightningNotice&&<section className=\"stock-warning\" role=\"status\">"),'the notice is visible only on Home');
});

test('only an ordinary Lightning notice offers Reload',()=>{
 assert.match(walletPage(),/\{!lightningNotice\.busy&&<button type="button" className="stock-ghost stock-mini" disabled=\{lightningReloadDisabled\(\)\} onClick=\{reloadLightning\}>Reload<\/button>\}/);
});

test('Lightning recovery actions share the reload guard on click and while displayed',()=>{
 const wallet=walletPage();
 assert.ok(wallet.includes('const lightningReloadDisabled=(target=wallet)=>busyRef.current||handleBusy.current||actions.current!.busy||invoiceBusyRef.current||lnBusyRef.current||target?.swaps?.recoveryRunning()===true;'),'reload reads live wallet, invoice, receiver and recovery work');
 assert.match(wallet,/invoiceBusyRef\.current=true;setInvoiceBusy\(true\);[\s\S]*?finally\{if\(mounted\.current\)\{invoiceBusyRef\.current=false;setInvoiceBusy\(false\);\}\}/);
 assert.match(wallet,/lnBusyRef\.current=true;setLnBusy\(true\);[\s\S]*?finally\{if\(mounted\.current&&lnurlRef\.current===service\)\{lnBusyRef\.current=false;setLnBusy\(false\);\}\}/);
 assert.ok(wallet.includes('const reloadLightning=()=>{if(!lightningReloadDisabled())reload();};'),'a press rechecks the guard before reloading');
 for(const button of ['Reload','Try again']){
  assert.ok(wallet.includes(`disabled={lightningReloadDisabled()} onClick={reloadLightning}>${button}</button>`),`${button} uses the guarded reload and disables while busy`);
 }
});

test('Restart private receive disables while a stalled restart would interrupt wallet work',()=>{
 const action=walletPage().split('\n').find(line=>line.includes('receiveStatus.showRestart?'))??'';
 assert.match(action,/disabled=\{[^}]*\|\|\(unifiedStalled&&lightningReloadDisabled\(\)\)\}/);
});

test('Restart private receive disables during a handle, including the in-place retry',()=>{
 const wallet=walletPage(),action=wallet.split('\n').find(line=>line.includes('receiveStatus.showRestart?'))??'';
 assert.match(action,/disabled=\{lnBusy\|\|walletBusy\|\|/);
 assert.match(wallet,/const walletBusy=busy\|\|handleBusy\.current\|\|!!actions\.current\?\.busy;/);
 assert.match(wallet,/const retryPrivateReceive=\(\):boolean=>\{\s*if\(busyRef\.current\|\|handleBusy\.current\|\|actions\.current!\.busy\)return false;/);
});

test('the queued receiver restart rechecks the stall and falls back while Lightning work is busy',()=>{
 assert.match(walletPage(),/autoRestartTimer=setTimeout\(\(\)=>\{\s*autoRestartTimer=undefined;\s*if\(!stillCurrent\(\)\|\|!unifiedStalledRef\.current\)return;\s*if\(lightningReloadDisabled\(created\)\)\{deferRestart\(\);return;\}\s*restartWhenVisible\(\(\)=>document\.hidden,reload,deferRestart\);/,'the timer cannot reload an advanced or busy wallet');
});

test('claim retry focuses the claim card after showing progress',()=>{
 const page=walletPage();
 assert.ok(page.includes('{claim&&<section className="stock-card" tabIndex={-1}><h2>'));
 assert.match(page,/onClick=\{event=>\{const target=event\.currentTarget\.closest<HTMLElement>\('section\.stock-card'\);flushSync\(\(\)=>\{setClaimView\(undefined\);setClaimRead\(n=>n\+1\);\}\);target\?\.focus\(\);\}\}>Try again/);
});

test('invoice limits retry focuses the Receive code area after clearing the error',()=>{
 const page=walletPage();
 assert.match(page,/onClick=\{\(\)=>\{flushSync\(readLnBounds\);focusReceiveCode\(\);\}\}>Try again<\/button><\/p><details><summary>Details<\/summary>\{lnBoundsError\}/);
 assert.match(page,/const focusReceiveCode=\(\)=>pageNode\.current\?\.querySelector<HTMLElement>\('\.receive-stage'\)\?\.focus\(\)/);
});

test('invoice retry focuses the Receive code area after clearing the error',()=>{
 assert.match(walletPage(),/onClick=\{\(\)=>\{flushSync\(\(\)=>\{invoiceTried\.current=undefined;setInvoiceError\(''\);setInvoiceRetry\(n=>n\+1\);\}\);focusReceiveCode\(\);\}\}>Try again/);
});

test('transaction retry focuses the live read region after showing progress',()=>{
 const page=readFileSync(new URL('../app/src/tx-details.tsx',import.meta.url),'utf8');
 assert.match(page,/onClick=\{event=>\{const target=event\.currentTarget\.closest<HTMLElement>\('div\.tx-sheet-read'\);flushSync\(\(\)=>\{setRead\(undefined\);setAttempt\(n=>n\+1\);\}\);target\?\.focus\(\);\}\}>Check again/);
});

test('private receive restart focuses the Receive code area on the in-place path',()=>{
 const page=walletPage(),action=page.slice(page.indexOf('const receiveAction='),page.indexOf('const receiveLoading='));
 assert.doesNotMatch(action,/unifiedStalledRef\.current\|\|!wallet\?\.swaps\|\|!lnurlRef\.current/);
 assert.match(action,/onClick=\{\(\)=>\{if\(flushSync\(retryPrivateReceive\)\)focusReceiveCode\(\);\}\}>Restart private receive/);
 const retry=/const retryPrivateReceive=\(\):boolean=>\{([\s\S]*?)\n \};/.exec(page)?.[1];
 assert.equal(retry,`
  if(busyRef.current||handleBusy.current||actions.current!.busy)return false;
  if(receiveStalled()){if(!lightningReloadDisabled())void retryUnified();return false;}
  if(wallet?.swaps&&lnurlRef.current){unifiedRetry.current??=retryUnified().finally(()=>{unifiedRetry.current=undefined;});void unifiedRetry.current;return true;}
  if(startupError||receiverError)reloadLightning();
  return false;`);
});

for(const [notice,handler] of [
 ['release note',/event=>dismissSection\(event\.currentTarget,\(\)=>setReleaseNote\(''\)\)/],
 ['release error',/event=>dismissSection\(event\.currentTarget,\(\)=>setReleaseError\(''\)\)/],
 ['empty passkey note',/event=>dismissSection\(event\.currentTarget,\(\)=>\{try\{storage\.setItem\(EMPTY_RESTORE_DISMISSED,'1'\);\}catch\{\}setEmptyDismissed\(true\);\}\)/],
 ['renew note',/event=>dismissSection\(event\.currentTarget,\(\)=>setRenewNote\(undefined\)\)/],
 ['Lightning notice',/event=>dismissSection\(event\.currentTarget,\(\)=>setLightningNotice\(undefined\)\)/],
 ['claim card',/event=>dismissSection\(event\.currentTarget,leaveClaim\)/],
] as const){
 test(`dismissing the ${notice} moves focus past the dismissed section`,()=>{
  const page=walletPage();
  assert.match(page,new RegExp(notice==='renew note'?`onDismiss=\\{${handler.source}\\}/>`:`onClick=\\{${handler.source}\\}>Dismiss`));
  assert.match(page,/const dismissSection=[\s\S]*?const next=[\s\S]*?DOCUMENT_POSITION_FOLLOWING[\s\S]*?!section\.contains\(target\)[\s\S]*?!target\.matches\(':disabled,\[tabindex\^="-"\],\[aria-disabled="true"\]'\)[\s\S]*?flushSync\(dismiss\);\s*if\(next\?\.isConnected\)\{next\.focus\(\);return;\}\s*const main=page\?\.querySelector\('main'\);\s*if\(main\)\{main\.tabIndex=-1;main\.focus\(\);\}/);
 });
}

test('showing the view key focuses its copy button',()=>{
 assert.match(walletPage(),/onClick=\{event=>\{const section=event\.currentTarget\.closest\('section'\);flushSync\(\(\)=>setShowView\(true\)\);section\?\.querySelector<HTMLElement>\('\.stock-copy button\[aria-label="Copy to clipboard"\]'\)\?\.focus\(\);\}\}>Show view key/);
});

test('showing the full viewing key focuses its copy button',()=>{
 assert.match(walletPage(),/onClick=\{event=>\{const section=event\.currentTarget\.closest\('section'\);flushSync\(\(\)=>setShowFull\(true\)\);section\?\.querySelector<HTMLElement>\('\.stock-copy button\[aria-label="Copy to clipboard"\]'\)\?\.focus\(\);\}\}>Show full viewing key/);
});

test('creating a reveal link focuses the new activity link',()=>{
 assert.match(walletPage(),/onClick=\{event=>\{const cell=event\.currentTarget\.closest\('dd'\);flushSync\(\(\)=>setRevealed\(r=>\(\{\.\.\.r,\[item\.id\]:link\}\)\)\);cell\?\.querySelector<HTMLElement>\('button\.stock-txlink'\)\?\.focus\(\);\}\}>Create a reveal link/);
});

test('opening Stop waiting confirmation focuses Keep waiting',()=>{
 const page=walletPage();
 assert.match(page,/onClick=\{\(\)=>\{flushSync\(\(\)=>\{setReleaseNote\(''\);setReleaseError\(''\);setConfirmRelease\(true\);\}\);releaseFocus\.current\?\.focus\(\);\}\}>Stop waiting/);
 assert.match(page,/<button ref=\{releaseFocus\}[^\n]*>Keep waiting<\/button>/);
});

test('cancelling Stop waiting confirmation focuses Stop waiting',()=>{
 const page=walletPage();
 assert.match(page,/onClick=\{\(\)=>\{flushSync\(\(\)=>setConfirmRelease\(false\)\);releaseFocus\.current\?\.focus\(\);\}\}>Keep waiting/);
 assert.match(page,/:<p><button ref=\{releaseFocus\}[^\n]*>Stop waiting<\/button>/);
});
test('metadata comes from the wallet\'s own indexer, and its arrival re-renders without a network refresh',()=>{
 const wallet=walletPage(),assets=readFileSync(new URL('../app/src/wallet-assets.ts',import.meta.url),'utf8');
 const onChange=/assetMetadata\(\{storage,details:id=>wallet\.assetManager\.getAssetDetails\(id\),onChange:\(\)=>\{([^}]*)\}\}\)/.exec(wallet)?.[1]??'';
 assert.match(onChange,/setAssetRevision\(/);
 assert.doesNotMatch(onChange,/setTick/,'a tick starts a network refresh');
 assert.equal(wallet.match(/getAssetDetails/g)?.length,1);
 assert.doesNotMatch(assets,/fetch\(|https?:\/\//);
 assert.ok(wallet.includes('const referenced=new Set([...held.map(h=>h.assetId),...rows.flatMap(row=>row.txs.flatMap(tx=>tx.assets??[]).map(a=>a.assetId)),...reserves])'),'never an id only a scanned or pasted link names');
 assert.ok(wallet.includes('useEffect(()=>{metadata?.want(referenced);},[metadata,referencedKey,tick]);'));
 const early=wallet.indexOf('if(!secret||!wallet&&!localReady)return'),history=wallet.indexOf('const historyItems=');
 for(const hook of ['assetMetadata(','metadata?.want('])assert.ok(wallet.includes(hook)&&wallet.indexOf(hook)<Math.min(early,history),hook);
});

test('the Home list names every held asset with its kind and the Unverified mark',()=>{
 const wallet=walletPage(),card=/const balanceCard=\(\)=>([\s\S]*?)<\/section>;/.exec(wallet)?.[1]??'';
 assert.ok(wallet.includes('const held=heldAssets({reserves,shielded:assetUnits,coins});'));
 assert.ok(card.includes('{(unshielded>0||held.length>0)&&<div className="stock-balance-side">'));
 assert.ok(card.includes('{held.map(h=>{const meta=metadata?.get(h.assetId);return <div key={h.assetId}><small>{assetTitle(h.assetId,meta)} · {KIND_TEXT[holdingKind(h)]} · {UNVERIFIED}</small><b>{maskAmount(`${formatAssetAmount(h.shielded+h.unshielded,meta?.decimals??0)} ${markedUnit(meta)}`,balanceHidden)}</b></div>;})}'));
 assert.ok(wallet.includes('<b>{formatAssetAmount(a.units,meta?.decimals??0)} {markedUnit(meta)}</b>'),'the Receive holdings amount');
 assert.doesNotMatch(wallet,/\bassetUnit\(/,'no asset amount on the page goes unmarked');
 assert.doesNotMatch(wallet,/shownAssets/,'shownAssets is gone');
 const titles=wallet.match(/assetTitle\(/g)?.length??0;
 assert.ok(titles>0);
 assert.equal(wallet.match(/\{assetTitle\([^)]*\)\} · [^<]*\{UNVERIFIED\}(?:<\/(?:small|option)>|`)/g)?.length,titles,'every asset title on the page carries the mark');
});

test('no asset amount on the page skips the formatter',()=>{
 const wallet=walletPage();
 for(const raw of [/units of \$\{assetName/,/\} units<\/b>/,/const assetName=/,/sats\(n\.amount\)\} units/,/sats\(a\.units\)/])assert.doesNotMatch(wallet,raw,String(raw));
 assert.match(wallet,/<span>\{assetText\(n\.amount,id,metadata\?\.get\(id\)\)\}<\/span>[^\n]*?<code>\{short\(id\)\}<\/code><\/div>\)\)\}/,'a note row keeps the asset id beside its amount');
 const history=/const historyItems=activityRowsForView\(rows,tab,docked\)\.map\(item=>\{([\s\S]*?)const historyContent=/.exec(wallet)?.[1]??'',snapshot=/onResumeSnapshot\(\{([\s\S]*?)\}\)\},checkedAt\);/.exec(wallet)?.[1]??'';
 for(const body of [history,snapshot])assert.match(body,/assetText\(/);
 assert.ok(wallet.includes('const assetLabel=(id:string,amount:bigint)=>assetText(amount,id,metadata?.get(id));'));
 const claims=wallet.match(/holdingsText\(/g)?.length??0;
 assert.ok(claims>0);
 assert.equal(wallet.match(/,field=>wallet\?\.assetIdOf\(field\),assetLabel\)/g)?.length,claims,'every claim text names its asset through the formatter');
});

test('the transaction sheet of an asset row names its full asset id',()=>{
 assert.ok(walletPage().includes(`facts:[['Amount',amount],...(asset?[['Asset',asset.assetId] as const]:[]),['Status',status],['Time',when(item.createdAt)]]`));
});

test('an asset send reads display units, keys its quote on the atomic units, and refuses what only an Arkade address can take',()=>{
 const wallet=walletPage(),form=/<form className="stock-send"[\s\S]*?<\/form>/.exec(wallet)?.[0]??'',early=wallet.indexOf('if(!secret||!wallet&&!localReady)return');
 assert.ok(wallet.includes('units=assetId?parseAssetAmount(amount,decimals):undefined'));
 assert.ok(wallet.includes('const requestKey=JSON.stringify([tab,to,amount,assetId,carrier,String(units)]);'),'details arriving change the units, so the quote is redone');
 assert.ok(wallet.includes('{raw:sendTarget(sendAsset,to,assetId?units:sendSats,maxSend),...(assetId?{amount:Number(carrierSats??DUST),assets:[{assetId,amount:units!}]}'),'a unified link pays on its Arkade leg an Arkade-only asset, or an amount above the private limit');
 assert.doesNotMatch(wallet,/amount:BigInt\(amount\)|raw:to\.trim\(\)/);
 assert.ok(form.includes(`{held.length>0&&<label>Asset<select value={assetId} onChange={e=>{setAssetId(e.target.value);setAmount('');setPendingLink(undefined);setCodeError(c=>c===ASSET_DETAILS_PENDING?'':c);}}><option value="">Bitcoin</option>{held.map(h=>{const meta=metadata?.get(h.assetId);return <option key={h.assetId} value={h.assetId}>{assetTitle(h.assetId,meta)} · {UNVERIFIED}</option>;})}</select></label>}`));
 assert.doesNotMatch(form,/reserves\.map/);
 assert.ok(form.includes(`inputMode={decimals>0?'decimal':'numeric'}`));
 assert.ok(wallet.includes(`unit=assetId?markedUnit(sendMeta):'sats'`),'the label, both limit lines and the amount error carry the mark');
 assert.ok(wallet.includes('recipientError=assetRecipientError(sendAsset,to)'));
 assert.ok(form.includes('{recipientError&&<p id="stock-recipient-error" className="stock-blocked" role="alert">{recipientError}</p>}'));
 assert.ok(form.includes('{!to.trim()&&sendAsset?.shielded!==0n&&<button type="button" className="stock-ghost"'),'no claim link for units outside the pool');
 assert.ok(wallet.includes('wallet!.mintLink(assetId?units!:sendSats!,assetId||undefined)'));
 for(const hook of [`useEffect(()=>{if(assetId&&!sendAsset){setAssetId('');setAmount('');}},[assetId,!!sendAsset]);`,`if(id===assetId&&was!==decimals)setAmount('');`])assert.ok(wallet.includes(hook)&&wallet.indexOf(hook)<early,hook);
});

test('a payment link for an asset waits for the first coin read and its details, then fills only through the held and read-decimals checks',()=>{
 const wallet=walletPage(),fill=/const fill=\(code:string,replace=false\)=>\{[\s\S]*?\n \};/.exec(wallet)?.[0]??'',early=wallet.indexOf('if(!secret||!wallet&&!localReady)return');
 assert.ok(wallet.includes('if(data.coins){setCoins(data.coins);setCoinsRead(true);}'));
 assert.ok(wallet.includes('holdingsKnown=!!wallet&&coinsRead'));
 assert.ok(fill.includes('linked=target.asset&&assetLinkFill(target.asset,holdingsKnown?held:undefined,metadata?.get(target.asset.assetId));}catch(error){setPendingLink(undefined);stop(errorText(error));return;}'),'inside the try, so an asset not held is refused like an unreadable link, and stops waiting');
 assert.ok(fill.includes('if(target.asset&&!linked){if(pendingLink?.code!==code||pendingLink?.replace!==replace){setPendingLink({code,replace});stop(ASSET_DETAILS_PENDING);}return;}'),'waiting again on the same link changes nothing, so a replay cannot loop');
 assert.ok(fill.includes(`setPendingLink(undefined);setCodeError(linked?.error??'');setTo(target.to);`));
 assert.ok(fill.includes('if(linked){setAssetId(linked.assetId);setAmount(linked.amount);'));
 const rerun='useEffect(()=>{if(pendingLink&&holdingsKnown)fill(pendingLink.code,pendingLink.replace);},[pendingLink,holdingsKnown,assetRevision]);';
 assert.ok(wallet.includes(rerun)&&wallet.indexOf(rerun)<early,'it replays at the first coin read and whenever details arrive');
 assert.doesNotMatch(wallet,/if\(sendMeta&&!pendingLink\)/,'the replay replaces the waiting message itself');
 assert.ok(wallet.includes(`onChange={e=>{setTo(e.target.value);setCodeError('');setPendingLink(undefined);}}`),'typing another recipient drops a waiting link');
});

test('details arriving clear the typed digits before a waiting link replays, so the replayed amount stays',()=>{
 const wallet=walletPage(),reset=wallet.indexOf('useEffect(()=>{const [id,was]=amountScale.current;'),replay=wallet.indexOf('useEffect(()=>{if(pendingLink&&holdingsKnown)');
 assert.ok(reset>=0&&replay>=0,'both effects are found');
 assert.ok(reset<replay,'effects run in declaration order');
});

test('while a payment link waits, neither a quote nor a claim link can start',()=>{
 const wallet=walletPage(),form=/<form className="stock-send"[\s\S]*?<\/form>/.exec(wallet)?.[0]??'';
 assert.ok(wallet.includes('sendBlocked=!!pendingLink||(!!assetId&&(!sendAsset||units===undefined))'));
 assert.match(wallet,/const quoteBlocked=\(working:boolean\)=>!wallet\|\|tab!=='send'[^\n]*\|\|sendBlocked\|\|!!recipientError\|\|!!carrierError\|\|/);
 assert.match(wallet,/if\(!wallet\|\|quoteBlocked\(busyRef\.current\)\|\|funds\?\.wallet!==wallet\)return;/);
 assert.match(wallet,/const reviewDisabled=quoteBlocked\(/);
 assert.match(form,/<button className="stock-primary" disabled=\{reviewDisabled\|\|sendLimit\?\.reviewable===false\}/);
 assert.match(form,/<button type="button" className="stock-ghost" disabled=\{[^}]*\|\|!amount\|\|sendBlocked\} onClick=\{\(\)=>setLinkReview\(linkNow&&\{\.\.\.linkNow,at:performance\.now\(\)\}\)\}>Send as a link/);
});

test('a receive request names only an asset whose details are read, and asks in its units',()=>{
 const wallet=walletPage(),early=wallet.indexOf('if(!secret||!wallet&&!localReady)return');
 assert.ok(wallet.includes(`requestIds=requestAssets(receiveMode,held,reserves,id=>!!metadata?.get(id)),requestAsset=requestIds.includes(chosenRequestAsset)?chosenRequestAsset:''`));
 assert.ok(wallet.includes(`receiveMode!=='unified'&&amountNow?amountQrValue(receiveMode,receiveValue,amountNow,requestMeta&&{assetId:requestAsset,decimals:requestMeta.decimals})`),'the requested asset\'s decimals, not the send form\'s');
 assert.ok(wallet.includes("label:`${assetTitle(id,meta)} · ${UNVERIFIED}`,unit:markedUnit(meta),decimals:meta?.decimals??0"));
 assert.ok(wallet.includes("request={{options:requestOptions,assetId:requestAsset,onAsset:id=>{setRequestAsset(id);setLnAmount('');}}}"));
 const clear="useEffect(()=>{setLnAmount('');},[requestAsset,requestMeta?.decimals]);";
 assert.ok(wallet.includes(clear)&&wallet.indexOf(clear)<early,'a tab switch or a lost holding changes the asset without a pick');
 assert.ok(wallet.includes('Requested {requestMeta?assetText(parseAssetAmount(amountNow,requestMeta.decimals)!,requestAsset,requestMeta):satsText(requestedAmount!)}.'),'a whole-number asset amount never reads as sats');
});

test('a typed receive amount renders only in the unit it was typed in, even in the render that switches tabs',()=>{
 const wallet=walletPage();
 assert.ok(wallet.includes('amountNow=typedAmount(lnAmount,lnAmountFor,requestAsset)'));
 assert.ok(wallet.includes(`amount={amountNow} onAmount={typed=>{setLnAmount(typed);setLnAmountFor(requestAsset);}}`),'typing records the unit in view');
 assert.ok(wallet.includes(`wantsInvoice=receiveMode==='unified'&&receiveAmount(typedAmount(lnAmount,lnAmountFor,''))!==undefined`),'Unified only ever shows sats');
 assert.ok(wallet.includes('requestedAmount=receiveAmount(amountNow),invoiceAmount=invoiceRequestAmount(amountNow,lnBounds)'));
 assert.doesNotMatch(wallet,/receiveAmount\(lnAmount\)|invoiceRequestAmount\(lnAmount|amountQrValue\([^)]*lnAmount|parseAssetAmount\(lnAmount/,'no QR, link, invoice or Requested line reads the raw digits');
 assert.equal(wallet.match(/\blnAmount\b/g)?.length,4,'its declaration, the two typedAmount reads and the invoice reset on edit; any other raw read must come through here');
});

test('withdrawn asset units are listed apart from the rest, so the wallet never promises to shield them',()=>{
 const a='aa'.repeat(34),b='bb'.repeat(34),coin=(txid:string,assetId?:string,amount=0n)=>({txid,vout:0,value:330,...(assetId?{assets:[{assetId,amount}]}:{})});
 const rows=arkAssetHoldings([coin('paid',a,39n),coin('own',a,10n),coin('own2',b,5n),coin('sats')],c=>c.txid==='paid');
 assert.deepEqual(rows.map(r=>[r.assetId,r.payout,r.units,r.coins.map(c=>c.txid)]),[[a,true,39n,['paid']],[a,false,10n,['own']],[b,false,5n,['own2']]]);
});

test('the status sheet renders a step state the handle produced, title and all',()=>{
 const state={title:'Sending privately',steps:['Pick notes','Prove the payment on this device','Submit to the pool'],current:1};
 assert.equal(sheetLine(state),'Step 2 of 3: Prove the payment on this device');
 assert.equal(sheetLine({...state,current:2,done:true}),'Done');
 assert.equal(sheetLine({...state,error:'The pool dropped this spend.'}),'The pool dropped this spend.');
});

test('the soundbar shows actions and recovery, leaving passive sync in the wallet view',()=>{
 const sheet={title:shieldTitle({kind:'btc',coins:[],amount:3000}),steps:['Prepare the deposit coin','Prove the deposit on this device'],current:1};
 const idle={recovering:false,inFlight:false,recoveryLine:'Recovering notes.'};
 assert.equal(soundbarItem(idle),undefined);
 assert.deepEqual(soundbarItem({...idle,sheet,recovering:true,inFlight:true}),{title:'Shielding 3,000 sats',line:'Step 2 of 2: Prove the deposit on this device',state:'active',steps:sheet});
 assert.equal(soundbarItem({...idle,sheet:{...sheet,done:true}})?.state,'done');
 assert.deepEqual(soundbarItem({...idle,sheet:{...sheet,done:true,error:'The pool dropped this spend.',unknown:false}}),{title:'Shielding 3,000 sats didn’t go through.',line:'The pool dropped this spend.',state:'failed',steps:{...sheet,done:true,error:'The pool dropped this spend.',unknown:false}});
 assert.equal(soundbarItem({...idle,sheet:{...sheet,error:'The pool dropped this spend.',unknown:false,retries:true}})?.line,'The pool dropped this spend. It tries again in a minute.','only the wallet\'s own shielding, proven not to have gone in, is retried');
 assert.deepEqual(soundbarItem({...idle,recovering:true,inFlight:true}),{title:'Recovering',line:'Recovering notes.',state:'active'});
 assert.equal(soundbarItem({...idle,inFlight:true})?.title,'Payments in progress');
});

test('a failed action is red only on the run\'s proof that nothing was sent; without it, it may still go through',()=>{
 const idle={recovering:false,inFlight:false,recoveryLine:''},sheet={title:'Sending privately',steps:['Pick notes','Submit to the pool'],current:1};
 assert.deepEqual(soundbarItem({...idle,sheet:{...sheet,error:'The spend did not settle in time; the pool may still include it.',unknown:true}}),{title:'Not confirmed yet',line:'Sending privately may still go through. Check Activity.',state:'unknown',steps:{...sheet,error:'The spend did not settle in time; the pool may still include it.',unknown:true}});
 assert.equal(soundbarItem({...idle,sheet:{...sheet,error:'Failed to fetch'}})?.state,'unknown','a handle the wallet started has no run to prove it, so it is not called a failure');
 assert.deepEqual(soundbarItem({...idle,sheet:{...sheet,error:'Not a shielded address.',unknown:false}}),{title:'Sending privately didn’t go through.',line:'Not a shielded address.',state:'failed',steps:{...sheet,error:'Not a shielded address.',unknown:false}});
 assert.equal(soundbarItem({...idle,sheet:{...sheet,title:'Shielding 3,000 sats',error:PAUSED_ERROR}})?.state,'failed','the paused line says itself that the deposit did not go through');
});

test('the bar keeps the raw text under its steps, never as the main line',()=>{
 const sheet={title:'Sending privately',steps:['Pick notes','Submit to the pool'],current:1,error:'The pool answered 503.',unknown:true};
 const html=renderToStaticMarkup(createElement(Soundbar,{item:soundbarItem({sheet,recovering:false,inFlight:false,recoveryLine:''}),onDismiss(){}}));
 assert.match(html,/<ol class="stock-steps" id="stock-soundbar-steps">.*<li>The pool answered 503\.<\/li><\/ol>/);
 assert.match(html,/class="stock-soundbar is-unknown is-idle|class="stock-soundbar is-unknown"/);
 assert.match(html,/<b>Not confirmed yet<\/b><span>Sending privately may still go through\. Check Activity\.<\/span>/,'the words the Send result uses, and one bold line');
 assert.equal(soundbarItem({sheet:{...sheet,title:'Shielding 3,000 sats'},recovering:false,inFlight:false,recoveryLine:''})?.line,'Shielding 3,000 sats may still go through. Check Activity.','a coin whose attempt is unresolved stays out until the wallet reopens');
 assert.doesNotMatch(html,/class="error"/,'no red step under an amber bar');
 assert.match(renderToStaticMarkup(createElement(Soundbar,{item:soundbarItem({sheet:{...sheet,unknown:false},recovering:false,inFlight:false,recoveryLine:''}),onDismiss(){}})),/<li class="error"><i><\/i>Submit to the pool<\/li>/);
});

test('amber mirrors the failed bar\'s rules, each right after its sibling',()=>{
 const stock=sheets(),glass=sheets();
 for(const [css,pair] of [[stock,['.stock-soundbar.is-failed{box-shadow:inset 0 0 0 1px rgba(240,138,162,.8),0 22px 44px -20px rgba(16,53,84,.7)}','.stock-soundbar.is-unknown{box-shadow:inset 0 0 0 1px rgba(228,196,108,.8),0 22px 44px -20px rgba(16,53,84,.7)}']],[stock,['.stock-soundbar.is-failed .stock-eq i{animation:none;background:#f08aa2;transform:scaleY(.32)}','.stock-soundbar.is-unknown .stock-eq i{animation:none;background:var(--or-light);transform:scaleY(.32)}']],[glass,['.stock-page .stock-soundbar.is-failed{--soundbar-accent:var(--gules);border-color:rgba(143,29,58,.3)}','.stock-page .stock-soundbar.is-unknown{--soundbar-accent:var(--or);border-color:rgba(184,134,43,.32)}']],[glass,[' .stock-page .stock-sheet-status-dot.is-failed+span{white-space:normal;overflow:visible}',' .stock-page .stock-sheet-status-dot.is-unknown+span{white-space:normal;overflow:visible}']],[glass,[' .stock-page .stock-sheet-status-dot.is-failed{background:var(--gules)}',' .stock-page .stock-sheet-status-dot.is-unknown{background:var(--or)}']]] as const)assert.ok(css.includes(pair[0]+'\n'+pair[1]),pair[1]);
 assert.ok(stock.includes('.stock-soundbar.is-open .stock-soundbar-text span,.stock-soundbar.is-failed .stock-soundbar-text span,.stock-soundbar.is-unknown .stock-soundbar-text span{white-space:normal}'));
});

test('the run hands the bar failedSend\'s own verdict',()=>{
 const page=readFileSync(new URL('../app/src/shielded-page.ts',import.meta.url),'utf8');
 assert.match(page,/catch\(error\)\{\s+if\(live\(\)\)\{\s+\(owner\?\?sheet\.begin\(title\)\)\.fail\(error,outcomeUnknown\(error,!!handle\)\);\s+options\.failed\?\.\(error\);/);
 assert.match(page,/let handle:PaymentHandle\|undefined[^;]*;\s+try\{\s+handle=await start\(\);/,'the catch knows whether the payment exists');
});

test('a scanned or pasted payment code becomes a destination, and a payment link\'s amount comes with it',()=>{
 const invoice='lnbc10u1pjexample';
 assert.deepEqual(payTarget(' lightning:'+invoice.toUpperCase()+'\n'),{to:invoice});
 assert.deepEqual(payTarget('LIGHTNING:'+invoice),{to:invoice});
 assert.deepEqual(payTarget('bitcoin:bc1qexample?amount=0.00001&ark=tark1abc&lightning='+invoice),{to:'tark1abc',amount:1000});
 assert.deepEqual(payTarget('BITCOIN:BC1QEXAMPLE?AMOUNT=1.5&LIGHTNING='+invoice.toUpperCase()),{to:invoice,amount:150_000_000});
 assert.deepEqual(payTarget('bitcoin:bc1qexample?amount=0.000000001'),{to:'bc1qexample'});
 assert.deepEqual(payTarget('bitcoin:bc1qvisible?address=bc1qhidden'),{to:'bc1qvisible'});
 assert.deepEqual(payTarget('arkade:tark1abc?amount=0.00001'),{to:'tark1abc',amount:1000});
 assert.deepEqual(payTarget('ARKADE://TARK1ABC?ADDRESS=TARK1ABC&AMOUNT=1.5'),{to:'tark1abc',amount:150_000_000});
 assert.deepEqual(payTarget('SHROL21ABC'),{to:'shrol21abc'});
 assert.deepEqual(payTarget('Satoshi@example.com'),{to:'Satoshi@example.com'});
 assert.throws(()=>payTarget('bitcoin:bc1qexample?amount=0.0001&req-pop=callback%3A'),/req-pop/);
 assert.throws(()=>payTarget('BITCOIN:BC1QEXAMPLE?REQ-SOMETHING=1'),/req-something/);
 assert.equal(invoiceQr(invoice),'LIGHTNING:'+invoice.toUpperCase());
 assert.deepEqual(payTarget(lightningAddressQr('satoshi@example.com')),{to:'satoshi@example.com'});
 assert.throws(()=>payTarget('bitcoin:?amount=0.001'),/no destination/);
 assert.deepEqual(payTarget('bitcoin:?lightning=lnbc1x=y'),{to:'lnbc1x=y'});
});

test('a payment link with a shielded and an Arkade leg is kept whole for the router, as if typed',()=>{
 assert.deepEqual(payTarget(' bitcoin:?ark=tark1abc&shielded=shrol21abc&amount=0.00001 '),{to:'bitcoin:?ark=tark1abc&shielded=shrol21abc&amount=0.00001',amount:1000});
 assert.deepEqual(payTarget('arkade:?address=tark1abc&lightning=lnbc1x&shielded=shrol21abc&amount=0.00001'),{to:'tark1abc',amount:1000});
 assert.deepEqual(payTarget('arkade:?address=tark1abc&lightning=lnbc1x'),{to:'tark1abc'});
 assert.deepEqual(payTarget('bitcoin:bc1qexample?lightning=lnbc1x&ark=tark1abc'),{to:'tark1abc'});
});

test('a payment request opens Send before it fills the destination',()=>{
 const calls:string[]=[];
 const callbacks={docked:true,openPanel:()=>calls.push('panel'),selectTab:()=>calls.push('tab'),fill:()=>calls.push('fill')};
 openPaymentRequest(callbacks);
 assert.deepEqual(calls,['panel','fill']);
 calls.length=0;
 openPaymentRequest({...callbacks,docked:false});
 assert.deepEqual(calls,['tab','fill']);
});

test('a pool whose reserves are full refuses another listing instead of swallowing it',()=>{
 const pool=(reserves:number,maxReserves?:number)=>({token:'t',address:'a',script:'s',batches:0,root:'0',head:{txid:'ab',vout:0,value:1000},pending:0,padding:0,
  reserves:Object.fromEntries(Array.from({length:reserves},(_,i)=>[i.toString(16).padStart(2,'0').repeat(34),'1'])),...(maxReserves===undefined?{}:{maxReserves})});
 assert.equal(listingBlocked(pool(7,8)),undefined);
 assert.match(listingBlocked(pool(8,8))??'',/already lists 8 assets/);
 assert.match(listingBlocked(pool(9,8))??'',/would lose/,'a pool over its cap stays closed, not just at it');
 assert.equal(listingBlocked(pool(8)),undefined,'a pool that does not report a cap is not second-guessed');
 assert.equal(listingBlocked(undefined),undefined);
});

test('the route preview names what each rail makes public, and never leaves a rail unexplained',()=>{
 assert.deepEqual(routeCopy('shielded'),{title:'Private payment',detail:'The amount and both parties stay private.'});
 assert.equal(routeCopy('shielded-withdraw').title,'Withdraw from the pool');
 assert.match(routeCopy('shielded-withdraw').detail,/become public/);
 assert.equal(routeCopy('ark').title,'Arkade payment');
 assert.equal(routeCopy('ark-asset').title,'Arkade payment');
 assert.equal(routeCopy('onchain').title,'On-chain exit');
 const exit=routeCopy('shielded-exit');
 assert.equal(exit.title,'Withdraw on-chain');
 for(const claim of [/fresh key used only for this exit/,/amount and the destination become public/,/not linked to your deposit address/])assert.match(exit.detail,claim);
 assert.doesNotMatch(exit.detail,/your own Arkade address|linked to that address/,'the old disclosure must not outlive the fix');
 assert.match(routeCopy('lightning').detail,/One pool note pays a swap.*public/);
 assert.doesNotMatch(routeCopy('lightning').detail,/Arkade balance|whatever it lacks/,'the old top-up route must not outlive the fix');
 assert.deepEqual(routeCopy('lnurl-lightning'),routeCopy('lightning'));
 const shielded=routeCopy('lnurl-shielded');
 assert.equal(shielded.title,'Pay the Lightning address privately');
 for(const claim of [/private inside the pool/i,/shielded address its owner registered/,/address service sees the amount you request/,/also learns that you pay from the pool/])assert.match(shielded.detail,claim);
});

test('the deposit-fee line names a fixed fee, a share, or both, and says nothing when there is no fee',()=>{
 assert.equal(depositFeeLine(undefined),'');
 assert.equal(depositFeeLine({fixedSats:0,bps:0}),'');
 assert.match(depositFeeLine({fixedSats:100,bps:0}),/100-sat deposit fee/);
 assert.match(depositFeeLine({fixedSats:0,bps:50}),/0\.5% of each deposit/);
 assert.match(depositFeeLine({fixedSats:100,bps:50}),/100 sats or 0\.5%.*whichever is more/);
 assert.equal(depositFeeLine({fixedSats:2500,bps:0}),'This pool charges a 2,500-sat deposit fee.');
 assert.equal(depositFeeLine({fixedSats:0,bps:1}),'This pool charges a deposit fee of 0.01% of each deposit.');
 assert.equal(depositFeeLine({fixedSats:1500,bps:125}),'This pool charges a deposit fee of 1,500 sats or 1.25% of each deposit, whichever is more.');
});

test('the pause banner reads as a new fee when nothing was accepted, and as a rise when a lower fee was',()=>{
 const tail=' Nothing new moves into the pool until you accept it.',fixed={fixedSats:100,bps:0},both={fixedSats:100,bps:50};
 for(const accepted of [undefined,{fixedSats:0,bps:0}])assert.equal(depositFeeBanner(fixed,accepted),'This pool now charges a 100-sat deposit fee.'+tail);
 assert.equal(depositFeeBanner({fixedSats:0,bps:50},undefined),'This pool now charges a deposit fee of 0.5% of each deposit.'+tail);
 assert.equal(depositFeeBanner({fixedSats:300,bps:0},fixed),'This pool raised its deposit fee to 300 sats.'+tail);
 assert.equal(depositFeeBanner({fixedSats:0,bps:100},{fixedSats:0,bps:50}),'This pool raised its deposit fee to 1% of each deposit.'+tail);
 assert.equal(depositFeeBanner(both,fixed),'This pool raised its deposit fee to 100 sats or 0.5% of each deposit, whichever is more.'+tail);
 assert.equal(depositFeeBanner({fixedSats:0,bps:0},undefined),'');
 for(const text of [depositFeeLine(both),depositFeeBanner(both,undefined),depositFeeBanner(both,fixed)])assert.doesNotMatch(text,/bps|schedule|basis point/i);
});

test('a paused deposit reads in the page\'s words wherever the pause sits in the error, and no other error does',()=>{
 const paused=Object.assign(new Error('Deposits are paused: accept it with acceptDepositFee({fixedSats:500,bps:0}), or pass maxDepositFee of at least that.'),{code:'fee-paused'});
 assert.equal(pausedErrorText(paused),PAUSED_ERROR);
 assert.equal(pausedErrorText(new Error(paused.message,{cause:paused})),PAUSED_ERROR,'a reservation wraps it');
 assert.equal(pausedErrorText(new Error('outer',{cause:new Error('middle',{cause:paused})})),PAUSED_ERROR);
 for(const other of [new Error('plain'),Object.assign(new Error('owes a fee'),{code:'fee-missing'}),new Error('wrapped',{cause:new Error('other')}),'fee-paused',undefined,null,{code:'other'}])assert.equal(pausedErrorText(other),undefined);
 assert.doesNotMatch(PAUSED_ERROR,/acceptDepositFee|maxDepositFee|bps|schedule/,'the SDK\'s wording stays out of the page');
 assert.match(PAUSED_ERROR,/changed its deposit fee.*Accept the new fee.*Shielding is paused/);
 assert.ok(PAUSED_ERROR.includes(PAUSED_LINE),'it says what the banner and the funding card say');
 const idle={recovering:false,inFlight:false,syncing:false,recoveryLine:''},sheet={title:'Shielding 3,000 sats',steps:['Prepare the deposit coin'],current:0};
 assert.equal(soundbarItem({...idle,sheet:{...sheet,error:PAUSED_ERROR}})?.line,PAUSED_ERROR,'a paused deposit waits for the user, not for a minute');
 assert.equal(soundbarItem({...idle,sheet:{...sheet,error:'The pool dropped this spend.'}})?.line,'Shielding 3,000 sats may still go through. Check Activity.');
});

test('the amount line states the fee a deposit pays and what reaches the pool, and nothing when it pays none',()=>{
 assert.equal(depositFeeAmountLine(100n,5000),'Your next deposit of 5,000 sats pays a 100-sat fee, so 4,900 sats reach the pool.');
 assert.equal(depositFeeAmountLine(12345n,123456789),'Your next deposit of 123,456,789 sats pays a 12,345-sat fee, so 123,444,444 sats reach the pool.');
 assert.equal(depositFeeAmountLine(0n,5000),'');
});

test('a shield row\'s fee is the deposited amount less the notes it created',()=>{
 const owned=(amount:bigint,asset=0n):EpochOwnedNote=>({amount,asset,rho:1n,epoch:0,index:0,nullifier:amount}),field=7n;
 const entry=(kind:EpochHistoryEntry['kind'],amounts:EpochHistoryEntry['amounts'],created:EpochOwnedNote[]):EpochHistoryEntry=>({kind,batch:1,epoch:0,amounts,spent:[],created,slots:[0]});
 assert.equal(shieldFeeOf(entry('shield',[{asset:0n,amount:1000n}],[owned(900n)])),100n);
 assert.equal(shieldFeeOf(entry('shield',[{asset:0n,amount:1000n}],[owned(1000n)])),0n);
 assert.equal(shieldFeeOf(entry('shield',[{asset:0n,amount:1000n}],[owned(500n),owned(400n)])),100n,'every BTC note it created counts');
 assert.equal(shieldFeeOf(entry('shield',[{asset:field,amount:9n},{asset:0n,amount:400n}],[owned(9n,field),owned(300n)])),100n,'an asset group reports its carrier\'s fee, not its units');
 assert.equal(shieldFeeOf(entry('shield',[{asset:field,amount:9n},{asset:0n,amount:330n}],[owned(9n,field),owned(330n)])),0n,'a dust-sized carrier is free');
 assert.equal(shieldFeeOf(entry('shield',[{asset:field,amount:9n},{asset:0n,amount:400n}],[owned(4n,field),owned(300n)])),100n,'asset units deposited do not count');
 assert.equal(shieldFeeOf(entry('shield',[{asset:0n,amount:400n}],[owned(5n,field),owned(300n)])),100n,'nor do asset notes created');
 for(const kind of ['receive','send','withdraw','merge','renew','recover'] as const)assert.equal(shieldFeeOf(entry(kind,[{asset:0n,amount:1000n}],[owned(900n)])),undefined,kind);
});

test('a shield row\'s fee sums every deposit its batch transaction carried, and nothing else',()=>{
 const [a,b]=['aa'.repeat(32),'bb'.repeat(32)];
 const entry=(kind:EpochHistoryEntry['kind'],txid:string|undefined,deposited:bigint,kept:bigint):EpochHistoryEntry=>({kind,batch:1,epoch:0,...(txid?{txid}:{}),amounts:[{asset:0n,amount:deposited}],spent:[],created:[{amount:kept,asset:0n,rho:1n,epoch:0,index:0,nullifier:kept}],slots:[0]});
 const exempt=entry('shield',a,400n,400n),paid=entry('shield',a,10_000n,9_900n);
 assert.equal(shieldFeeOfTx([exempt,paid],a),100n,'an exempt payout listed first does not hide the fee of the deposit beside it');
 assert.equal(shieldFeeOfTx([paid,exempt],a),100n);
 assert.equal(shieldFeeOfTx([paid,entry('shield',a,5_000n,4_800n)],a),300n,'two paid deposits add up');
 assert.equal(shieldFeeOfTx([paid],a),100n);
 assert.equal(shieldFeeOfTx([exempt],a),0n,'a deposit that paid nothing is a fee of zero, not a missing one');
 assert.equal(shieldFeeOfTx([paid,entry('shield',b,5_000n,4_000n),entry('send',a,10_000n,9_000n),entry('receive',a,10_000n,9_000n)],a),100n,'other kinds and other transactions are ignored');
 assert.equal(shieldFeeOfTx([entry('shield',b,5_000n,4_000n),entry('send',a,10_000n,9_000n)],a),undefined);
 assert.equal(shieldFeeOfTx([],a),undefined);
 for(const txid of [undefined,7,null])assert.equal(shieldFeeOfTx([entry('shield',undefined,10_000n,9_900n),paid],txid),undefined,'a row without a transaction id matches no entry, not the entries that have none');
});

test('a Lightning payout\'s fee is that of the one deposit in its batch transaction that took its sats, and is never guessed',()=>{
 const [a,b]=['aa'.repeat(32),'bb'.repeat(32)];
 const entry=(kind:EpochHistoryEntry['kind'],txid:string|undefined,deposited:bigint,kept:bigint):EpochHistoryEntry=>({kind,batch:1,epoch:0,...(txid?{txid}:{}),amounts:[{asset:0n,amount:deposited}],spent:[],created:[{amount:kept,asset:0n,rho:1n,epoch:0,index:0,nullifier:kept}],slots:[0]});
 const payout=entry('shield',a,10_000n,9_900n),beside=entry('shield',a,5_000n,4_800n);
 assert.equal(lightningShieldFeeOf([payout],a,10_000),100n);
 assert.equal(lightningShieldFeeOf([beside,payout],a,10_000),100n,'a deposit of another amount in the same batch is not the payout');
 assert.equal(lightningShieldFeeOf([payout,beside],a,10_000),100n);
 assert.equal(lightningShieldFeeOf([payout,entry('shield',a,10_000n,9_000n)],a,10_000),undefined,'two deposits of the payout\'s amount cannot be told apart, even at different fees');
 assert.equal(lightningShieldFeeOf([payout,entry('shield',a,10_000n,10_000n)],a,10_000),undefined);
 assert.equal(lightningShieldFeeOf([entry('shield',b,10_000n,9_900n)],a,10_000),undefined,'no entry in that transaction');
 assert.equal(lightningShieldFeeOf([payout],a,9_000),undefined,'no entry took that many sats');
 assert.equal(lightningShieldFeeOf([],a,10_000),undefined);
 assert.equal(lightningShieldFeeOf([entry('send',a,10_000n,9_000n),entry('receive',a,10_000n,9_000n),payout],a,10_000),100n,'other kinds are ignored');
 assert.equal(lightningShieldFeeOf([entry('send',a,10_000n,9_000n),entry('receive',a,10_000n,9_000n)],a,10_000),undefined);
 assert.equal(lightningShieldFeeOf([entry('shield',a,10_000n,10_000n),beside],a,10_000),0n,'an exempt payout paid nothing: a fee of zero, which the page leaves unshown');
 for(const txid of [undefined,7,null])assert.equal(lightningShieldFeeOf([entry('shield',undefined,10_000n,9_900n),payout],txid,10_000),undefined,'a row without a transaction id matches no entry');
});

test('Activity reads deposit history once per render and still refuses ambiguous payout fees',()=>{
 const txid='aa'.repeat(32),other='bb'.repeat(32);
 const entry=(id:string|undefined,amount:bigint,fee:bigint):EpochHistoryEntry=>({kind:'shield',txid:id,batch:1,epoch:0,amounts:[{asset:0n,amount}],spent:[],created:[{amount:amount-fee,asset:0n,rho:1n,epoch:0,index:0,nullifier:1n}],slots:[0]});
 const entries:EpochHistoryEntry[]=[entry(txid,1000n,0n),entry(txid,500n,10n),entry(other,500n,35n),entry(undefined,500n,30n),{...entry(txid,500n,150n),kind:'receive'}];
 let reads=0;
 const read=()=>{reads++;return entries;};
 const fees=historyFeeLookup(read,true);
 assert.equal(fees.shield(undefined),undefined);assert.equal(reads,0);
 for(let i=0;i<1000;i++){
  assert.equal(fees.shield(txid),10n);
  assert.equal(fees.lightning(txid,1000),0n);
  assert.equal(fees.lightning(txid,500),10n);
  assert.equal(fees.lightning(other,500),35n);
 }
 assert.equal(reads,1);
 entries.push(entry(txid,500n,5n),entry(txid,500n,7n));
 for(const full of [true,false]){
  const refreshed=historyFeeLookup(read,full);
  assert.equal(refreshed.shield(txid),22n);
  assert.equal(refreshed.lightning(txid,500),undefined);
  assert.equal(refreshed.lightning(txid,1000),0n);
  assert.equal(refreshed.shield('missing'),undefined);
 }
});

test('a long value shows its start and end, and a short one shows whole',()=>{
 const address='tark1qqcpq7yq3e8hhsx6ml3fud93m7827qggaurtzu3zwsr4a0qs0gf85w7uvgv97lw5jy95gz0xt75dsuwl424vj7efx3kzpx0g72kmh8ccllyxes';
 assert.equal(shortValue(address),'tark1qqcpq7yq3e8hhsx…kmh8ccllyxes');
 for(const whole of ['swift-badger@lnurl.mutinynet.arkade.sh','x'.repeat(48)])assert.equal(shortValue(whole),whole);
 assert.equal(shortValue('x'.repeat(49)),`${'x'.repeat(20)}…${'x'.repeat(12)}`);
});

test('the claim card reads a link\'s token and holdings without the network',()=>{
 const token=encodeClaimToken({secret:new Uint8Array(32).fill(1),batch:5});
 assert.equal(claimTokenError(token),'');
 assert.equal(claimTokenError('nonsense'),'Not a claim link.');
 assert.equal(claimUrl('https://pool.test',token),`https://pool.test/claim#${token}`);
 const id='1e291e28'.padEnd(64,'0')+'0000',field=7n,assetIdOf=(f:bigint)=>f===field?id:undefined;
 assert.equal(holdingsText([{asset:0n,amount:600n},{asset:0n,amount:400n}],assetIdOf),'1,000 sats');
 assert.equal(holdingsText([{asset:field,amount:9n}],assetIdOf),'9 units of asset 1e291e28…0000');
 assert.equal(holdingsText([{asset:3n,amount:2n},{asset:0n,amount:1n}],assetIdOf),'2 units of an unlisted asset · Unverified and 1 sat');
 assert.equal(holdingsText([{asset:field,amount:2n**60n+1n}],assetIdOf),'1,152,921,504,606,846,977 units of asset 1e291e28…0000');
});

test('claim-link holdings take a label for assets and keep their default text',()=>{
 const id='1e291e28'.padEnd(64,'0')+'0000',assetIdOf=(f:bigint)=>f===7n?id:undefined;
 const label=(assetId:string,amount:bigint)=>`${amount} of ${assetId.slice(0,4)}`;
 assert.equal(holdingsText([{asset:7n,amount:9n},{asset:0n,amount:1n}],assetIdOf,label),'9 of 1e29 and 1 sat');
 assert.equal(holdingsText([{asset:3n,amount:2n}],assetIdOf,label),'2 units of an unlisted asset · Unverified');
});

test('an asset payment link names its asset and display amount, never sats',()=>{
 const id='ee'.repeat(34);
 assert.deepEqual(payTarget('bitcoin:?ark=tark1abc&assetid='+id+'&amount=12.5'),{to:'tark1abc',asset:{assetId:id,amount:'12.5'}});
 assert.deepEqual(payTarget('BITCOIN:?ARK=TARK1ABC&ASSETID='+id.toUpperCase()+'&AMOUNT=12.5'),{to:'tark1abc',asset:{assetId:id,amount:'12.5'}});
 assert.deepEqual(payTarget('bitcoin:?ark=tark1abc&assetid='+id),{to:'tark1abc',asset:{assetId:id}});
 assert.deepEqual(payTarget('bitcoin:?ark=tark1abc&assetid='+id+'&amount=1e3'),{to:'tark1abc',asset:{assetId:id}});
 for(const bad of ['xyz','','ee'.repeat(33)])assert.throws(()=>payTarget('bitcoin:?ark=tark1abc&assetid='+bad+'&amount=1'),{message:'This payment link names an asset this wallet cannot read.'});
 assert.deepEqual(payTarget('bitcoin:?ark=tark1abc&amount=1.5'),{to:'tark1abc',amount:150_000_000});
});

test('the keep-out line names the plain sats only the fee leaves under the minimum',()=>{
 const now=1_000_000,floor=25*3600_000,at=(n:number,value:number,hours=100):ArkCoin=>({...coinOf(n,value),expiresAt:now+hours*3600_000}),out=(coins:ArkCoin[])=>depositFeeOutsideLine(coins,flat,now,floor);
 assert.equal(out([at(1,400)]),'400 sats stay outside the pool: after the 100-sat deposit fee they would be below the 330-sat minimum.');
 assert.equal(out([at(1,200),at(2,200)]),out([at(3,400)]),'the plain coins one deposit would take count together');
 assert.match(depositFeeOutsideLine([at(1,659)],{fixedSats:0,bps:5_000},now,floor),/^659 sats .* after the 330-sat deposit fee/);
 const quiet:[ArkCoin[],string][]=[[[at(1,430)],'the fee leaves the minimum'],[[at(1,329)],'under the minimum with no fee too'],[[at(1,400,1)],'expiring, which the renew line covers'],[[],'no coins']];
 for(const [coins,why] of quiet)assert.equal(out(coins),'',why);
 const asset=coinOf(4,400,[{assetId:'ee'.repeat(34),amount:9n}]);
 assert.deepEqual([out([asset]),listedAssetLine([asset],flat,new Set(['ee'.repeat(34)]),now,floor,false)],['','This coin stays outside the pool: after the 100-sat deposit fee, its 400 sats would be below the 330-sat minimum.'],'an asset coin is told on its own card, not the funding one');
 assert.equal(depositFeeOutsideLine([at(1,400)],undefined,now,floor),'','no fee, no line');
});

test('the Lightning minimum is the smallest payout that keeps 330 sats after its own fee',()=>{
 const tail='move into the pool while this page is open; smaller payouts stay outside and are never combined automatically.';
 assert.equal(lightningMinimumLine(undefined),`Payouts of at least 330 sats ${tail}`,'no fee: the sentence as before');
 assert.equal(lightningMinimumLine(flat),`Payouts of at least 430 sats, the 330-sat minimum plus the deposit fee, ${tail}`);
 const pinned:[typeof flat,number][]=[[flat,430],[{fixedSats:0,bps:303},341],[{fixedSats:0,bps:5_000},660],[{fixedSats:2500,bps:125},2830],[{fixedSats:1,bps:9_999},3_300_000]];
 for(const [fee,least] of pinned){
  assert.match(lightningMinimumLine(fee),new RegExp(`^Payouts of at least ${least.toLocaleString('en-US')} sats,`),JSON.stringify(fee));
  assert.deepEqual([least-1,least].map(amount=>shieldableWithFee({kind:'btc',coins:[],amount},fee)),[false,true],`the wallet shields ${least} and not one sat less`);
 }
 assert.equal(lightningMinimumLine({fixedSats:0,bps:10_000}),'Payouts stay outside the pool: the deposit fee would leave each one below the 330-sat minimum.');
});

test('a listed asset coin the fee would leave under the carrier minimum says so, and while paused one it lets in waits',()=>{
 const x='ee'.repeat(34),listed=new Set([x]),now=1_000_000,floor=25*3600_000;
 const coin=(n:number,value:number,hours=100,assets=[{assetId:x,amount:9n}]):ArkCoin=>({...coinOf(n,value,assets),expiresAt:now+hours*3600_000});
 const line=(coins:ArkCoin[],fee:typeof flat|undefined,paused=false,ids:Set<string>=listed)=>listedAssetLine(coins,fee,ids,now,floor,paused);
 const out='This coin stays outside the pool: after the 100-sat deposit fee, its 400 sats would be below the 330-sat minimum.';
 assert.equal(line([coin(1,400),coin(2,330)],flat),out,'only the coin the fee keeps out');
 assert.deepEqual([line([coin(2,330)],flat,true),line([coin(1,400),coin(2,330)],flat,true),line([coin(1,400)],flat,true)],[PAUSED_LINE,`${out} ${PAUSED_LINE}`,out],'while paused a coin the fee lets in waits; one it keeps out is told only that');
 assert.equal(PAUSED_LINE,'Nothing new moves into the pool until you accept the new fee.');
 const quiet:[ArkCoin[],string][]=[[[coin(1,330)],'a dust carrier is free'],[[coin(1,430)],'the fee leaves the minimum'],[[coin(1,400,1)],'expiring'],[[coin(1,400,100,[{assetId:x,amount:9n},{assetId:'ff'.repeat(34),amount:1n}])],'a coin with two assets never shields']];
 for(const [coins,why] of quiet)assert.equal(line(coins,flat),'',why);
 assert.equal(line([coin(1,400)],flat,false,new Set()),'','an unlisted asset');
 assert.equal(line([coin(1,400)],undefined),'','no fee');
});

test('the banner says raised only when no part of the fee fell',()=>{
 const tail=' Nothing new moves into the pool until you accept it.';
 assert.equal(depositFeeBanner({fixedSats:100,bps:50},{fixedSats:200,bps:0}),'This pool changed its deposit fee to 100 sats or 0.5% of each deposit, whichever is more.'+tail);
 assert.equal(depositFeeBanner({fixedSats:200,bps:50},{fixedSats:200,bps:0}),'This pool raised its deposit fee to 200 sats or 0.5% of each deposit, whichever is more.'+tail,'a part that held is not a fall');
});

test('a waiting invoice names the deposit fee the pool takes from what arrives',()=>{
 assert.equal(invoiceFeeClause(undefined,5_050n,50n),'');
 assert.equal(invoiceFeeClause(flat,5_050n,50n),' and the deposit fee takes 100 sats');
 assert.equal(invoiceFeeClause({fixedSats:1,bps:0},1_050n,50n),' and the deposit fee takes 1 sat');
 assert.equal(invoiceFeeClause({fixedSats:0,bps:100},10_100n,100n),' and the deposit fee takes 100 sats','1% of the 10,000-sat payout, not of the 10,100 paid');
});

test('a waiting invoice names no deposit fee for a payout too small to enter the pool',()=>{
 assert.equal(invoiceFeeClause({fixedSats:2500,bps:0},1_050n,50n),'','a flat 2,500 on a 1,000-sat payout');
 assert.deepEqual([479n,480n].map(pays=>invoiceFeeClause(flat,pays,50n)),['',' and the deposit fee takes 100 sats'],'429 sats would keep 329; 430 keep the minimum');
});

test('a count of one reads as 1 sat',()=>{
 assert.deepEqual([satsText(1),satsText(1n),satsText(0),satsText(2_500n)],['1 sat','1 sat','0 sats','2,500 sats']);
 assert.equal(depositFeeLine({fixedSats:1,bps:50}),'This pool charges a deposit fee of 1 sat or 0.5% of each deposit, whichever is more.');
 assert.equal(depositFeeBanner({fixedSats:1,bps:50},{fixedSats:0,bps:50}),'This pool raised its deposit fee to 1 sat or 0.5% of each deposit, whichever is more. Nothing new moves into the pool until you accept it.');
 assert.equal(holdingsText([{asset:0n,amount:1n}],()=>undefined),'1 sat');
});

type Leg=Market['legs'][0];
const LN=btcOn('bolt11','mutinynet'),ARK=btcOn('arkade','mutinynet'),route={give:{asset:LN},take:{asset:ARK}};
const span=(min:number,max:number)=>({min:BigInt(min),max:BigInt(max)}),leg=(asset:Leg['asset'],limits:Leg['limits']):Leg=>({asset,decimals:8,limits});
const card=(...legs:[Leg,Leg]):Market=>({kind:'card',key:`${ARK}/${LN}`,backend:'rfq',source:'https://arkade-os.github.io/solver-registry/mutinynet.json',sourceType:'registry',solver:'ln-solver-mutinynet',pair:'BTC/lightning:BTC',snapshot:{fetchedAt:1,live:true,source:'live'},legs});
const lnMarket=(ark:Leg['limits'],ln:Leg['limits'])=>card(leg(ARK,ark),leg(LN,ln));

test('a Lightning receive may ask for the Arkade leg\'s range, whichever leg comes first, and the Lightning leg\'s limits do not narrow it',()=>{
 assert.deepEqual(invoiceBounds([lnMarket(span(1000,50000),span(1000,25000))],route),span(1000,50000),'Mutinynet: 1,000 to 50,000 on Arkade, 1,000 to 25,000 on Lightning');
 assert.deepEqual(invoiceBounds([card(leg(LN,span(1000,25000)),leg(ARK,span(1000,50000)))],route),span(1000,50000),'a leg is found by its asset, not its position');
 assert.deepEqual(invoiceBounds([lnMarket(span(1000,50000),span(2000,500))],route),span(1000,50000),'the Lightning leg\'s min and max set nothing');
 assert.equal(invoiceLimitsLine(span(1000,50000)),'Invoices from 1,000 to 50,000 sats.');
});

test('markets that carry no Lightning receive give no bounds',()=>{
 const onchain=btcOn('bitcoin','mutinynet'),token=`arkade:mutinynet/asset:${'11'.repeat(34)}` as Leg['asset'];
 assert.equal(invoiceBounds([],route),undefined);
 assert.equal(invoiceBounds([card(leg(ARK,span(1000,50000)),leg(onchain,span(1000,50000))),card(leg(token,span(1,9)),leg(LN,span(1000,25000))),card(leg(ARK,span(1000,50000)),{decimals:6,limits:span(1,9)})],route),undefined,'on-chain, an Arkade asset, a leg with no public id');
});

test('an Arkade leg the solver does not pay out sets no bound, and hides no live market',()=>{
 assert.deepEqual(invoiceBounds([lnMarket(span(1000,50000),null)],route),span(1000,50000),'a Lightning leg with null limits');
 assert.equal(invoiceBounds([lnMarket(null,span(1000,25000))],route),undefined,'an Arkade leg with null limits cannot pay the receiver');
 assert.deepEqual(invoiceBounds([lnMarket(null,null),lnMarket(span(1000,50000),span(1000,25000))],route),span(1000,50000),'a dead market hides no live one');
});

test('several markets on the route give the widest min and the widest max',()=>{
 const a=lnMarket(span(1000,50000),span(1000,25000)),b=lnMarket(span(500,10000),span(500,10000));
 assert.deepEqual(invoiceBounds([a,b],route),span(500,50000));
 assert.deepEqual(invoiceBounds([b,a],route),span(500,50000),'order does not matter');
 assert.deepEqual(invoiceBounds([a,lnMarket(span(100,200000),span(100,100000))],route),span(100,200000));
});

test('an invoice amount is in range from the min to the max and not a sat either side',()=>{
 assert.deepEqual([999n,1000n,50000n,50001n].map(amount=>invoiceInRange(span(1000,50000),amount)),[false,true,true,false]);
 assert.deepEqual([0n,1n,10n**30n].map(amount=>invoiceInRange(undefined,amount)),[true,true,true],'no bounds known: every amount, as before');
});

test('a receive that finds no market reads in the page\'s words, and no other error does',()=>{
 const sdk=new UnsupportedRoute('no market serves lightning:btc -> arkade:btc on the active discovery snapshot',{give:'lightning',take:'arkade'});
 assert.equal(sdk.message,'unsupported route: no market serves lightning:btc -> arkade:btc on the active discovery snapshot','what the page showed');
 assert.equal(noSwapErrorText(sdk),NO_SWAP_LINE);
 assert.equal(NO_SWAP_LINE,'No Lightning swap is taking this amount right now.');
 assert.doesNotMatch(NO_SWAP_LINE,/route|snapshot|market/i);
 for(const other of [new AmbiguousDestination('x','no corridor'),new Error('unsupported route: no market serves it'),new Error('plain'),{name:'UnsupportedRoute'},'UnsupportedRoute',undefined,null])assert.equal(noSwapErrorText(other),undefined);
});

test('the bounds are the amounts swap\'s own route resolution takes: the Arkade min and max, and 500 sats finds no market',async()=>{
 const info={name:'Bitcoin',ticker:'BTC',decimals:8},source='https://arkade-os.github.io/solver-registry/mutinynet.json';
 const solver={solver:'ln-solver-mutinynet',discovery_pubkey:'ab'.repeat(32),transports:{nostr:{relays:['wss://relay.test']}},base_asset:{id:ARK,...info},quote_asset:{id:LN,...info},fee_bps:500,min_base_amount:'1000',max_base_amount:'50000',min_quote_amount:'1000',max_quote_amount:'25000',source,sourceType:'registry' as const};
 const snapshot={markets:[solver],ref:{fetchedAt:1,live:true,source:'injected' as const}},discovery={peek:async()=>snapshot,load:async()=>snapshot};
 const resolve=(amount?:bigint)=>resolveRoute({via:'lightning',...amount?{amount,amountOn:'take' as const}:{}},{corridors:{} as never,network:'mutinynet',discovery,mode:'quote'});
 assert.deepEqual(invoiceBounds([marketOf(solver,snapshot.ref,'mutinynet')],(await resolve()).resolution),span(1000,50000));
 for(const [amount,eligible] of [[500n,0],[999n,0],[1000n,1],[50000n,1],[50001n,0]] as const)assert.equal((await resolve(amount)).resolution.eligible,eligible,`${amount} sats`);
});

test('contacts are read from this device and refreshed after a change',()=>{
 const page=walletPage();
 assert.match(page,/useMemo\(\(\)=>readContacts\(storage\),\[storage,contactsRevision\]\)/);
 assert.match(page,/useMemo\(\(\)=>readRecents\(storage\),\[storage,contactsRevision\]\)/);
 assert.match(page,/useMemo\(\(\)=>recentsOn\(storage\),\[storage,contactsRevision\]\)/);
 assert.ok(page.indexOf('readContacts(storage)')<page.indexOf('if(!secret||!wallet&&!localReady)return'),'hooks sit above the early return');
});

test('a picked contact fills To as typed, not through fill',()=>{
 const page=walletPage();
 assert.match(page,/onPick=\{address=>\{setTo\(address\);setCodeError\(''\);setPendingLink\(undefined\);\}\}/);
 assert.doesNotMatch(page,/onPick=\{[^}]*fill\(/);
});

test('a send that reached the chain records a recent or offers to save; one that failed does not',()=>{
 const page=walletPage(),submit=page.slice(page.indexOf('const submit=()=>'),page.indexOf('const fill=('));
 assert.match(submit,/const dest=to\.trim\(\);[\s\S]*void run\(/);
 assert.match(submit,/const remember=\(\)=>\{recordRecent\(storage,dest\);[\s\S]*?contactAddressError\(dest\)===undefined&&contactNameOf\(names,dest\)===undefined\)setOffer\(dest\);\};/);
 assert.equal(submit.indexOf('recordRecent(')<submit.indexOf('void run('),true,'built before the send, from the destination captured then');
 assert.match(submit,/\.then\(ok=>\{if\(!ok\)return;[\s\S]*remember\(\);/,'a settled payment');
 const funded=submit.slice(submit.indexOf('setSent({review,result:{funded:true}})'),submit.indexOf('}).then(ok=>'));
 assert.match(funded,/remember\(\);/,'and a funded swap, whose funding is already on chain');
 assert.equal(submit.match(/remember\(\);/g)?.length,2,'those two ways out and no other');
});

test('the save offer shows only while To still holds the paid address',()=>{
 assert.match(walletPage(),/offer&&offer===to\.trim\(\)&&contactNameOf\(names,offer\)===undefined&&<SaveContactOffer/,'hidden once the address is saved as a contact');
});

test('a contact changed in another tab refreshes this one, from above the onboarding return',()=>{
 const page=walletPage(),effect=page.indexOf("window.addEventListener('storage',onStorage)");
 assert.ok(effect>0&&effect<page.indexOf('if(!secret||!wallet&&!localReady)return'));
 assert.match(page,/e\.key===null\|\|e\.key===CONTACTS_KEY\|\|e\.key===RECENTS_KEY\|\|e\.key===RECENTS_ON_KEY\)setContactsRevision\(n=>n\+1\)/);
 assert.match(page,/return\(\)=>window\.removeEventListener\('storage',onStorage\)/);
});

test('the save offer shows under Send, and on Home once a docked send has closed its sheet',()=>{
 const page=walletPage(),form=page.slice(page.indexOf('<form className="stock-send"'),page.indexOf('</form>}{saveOffer}</>}'));
 assert.ok(form.length>0,'right after the send form, inside the Send branch');
 assert.doesNotMatch(form,/saveOffer|<SaveContactOffer/,'never inside the form');
 assert.match(page,/\{docked&&<>\{!sheetOpen&&saveOffer&&<section className="stock-card">\{saveOffer\}<\/section>\}\{balanceCard\(\)\}\{recentPreview\}<\/>\}/);
 assert.equal(page.match(/<SaveContactOffer/g)?.length,1);
 assert.equal(page.match(/\{saveOffer\}/g)?.length,2,'so never under Receive');
});

test('Clear wallet says it also deletes saved contacts and recent payees',()=>{
 assert.ok(walletPage().includes('<strong>This removes the wallet and its recovery secret from this device, and deletes saved contacts and recent payees.</strong>'));
});

test('a History row shows its contact name and one To row',()=>{
 const page=walletPage(),rows=page.slice(page.indexOf('const historyItems='),page.indexOf('const historyContent='));
 assert.match(rows,/contactNameOf\(names,/);
 assert.equal(rows.match(/<dt>To<\/dt>/g)?.length,1);
 assert.match(rows,/typeof item\.intent\?\.metadata\?\.to==='string'&&<><dt>To<\/dt><dd>\{name&&<strong>\{name\}<\/strong>\}<Copyable value=\{item\.intent\.metadata\.to\}\/><\/dd><\/>/);
});

test('Receive says what failed in its own words, keeps the raw text under Details, and puts each action in its own row',()=>{
 const wallet=walletSource();
 assert.ok(wallet.includes('{wantsInvoice&&lnBoundsError&&<section className="stock-warning" role="alert"><span>{INVOICES_OFF}</span><p><button type="button" className="stock-ghost stock-mini" onClick={()=>{flushSync(readLnBounds);focusReceiveCode();}}>Try again</button></p><details><summary>Details</summary>{lnBoundsError}</details></section>}'));
 assert.ok(wallet.includes(".catch(error=>{if(current())setLnBoundsError(errorText(error));});"),'the limits read involves no amount, so it keeps its own text');
 assert.ok(wallet.includes("lnBoundsError?'No invoice to show.'"),'the notice below already says why');assert.equal(INVOICES_OFF,'Lightning invoices aren’t available right now.');
 assert.ok(wallet.includes('{wantsInvoice&&invoiceAmount!==undefined&&invoiceError&&(invoiceError===NO_SWAP_LINE?<p className="stock-blocked" role="alert">{invoiceError}</p>:<section className="stock-warning" role="alert"><span>The invoice couldn’t be made.</span><p><button type="button" className="stock-ghost stock-mini" onClick={()=>{flushSync(()=>{invoiceTried.current=undefined;setInvoiceError(\'\');setInvoiceRetry(n=>n+1);});focusReceiveCode();}}>Try again</button></p><details><summary>Details</summary>{invoiceError}</details></section>)}'),'the wallet\'s own sentence stands alone');
 assert.ok(wallet.includes("invoiceError?'No invoice to show.'"),'the notice below says why');
 assert.ok(wallet.includes("},[wantsInvoice,invoiceAmount,wallet?.swaps,invoiceBusy,receiveOpen,receiveBlocked,invoice,invoiceRetry]);"),'Try again goes through the settle and the invoiceBusy guard, never straight to createInvoice');
 assert.ok(wallet.includes('`Waiting for a payment of ${sats(i.pays)} sats. The Lightning service keeps ${satsText(i.fee)}${invoiceFeeClause(fee,i.pays,i.fee)}.`'));
 assert.equal(`The Lightning service keeps 23 sats${invoiceFeeClause({fixedSats:200,bps:50},2123n,23n)}.`,'The Lightning service keeps 23 sats and the deposit fee takes 200 sats.');
 assert.ok(wallet.includes("{funding:'Paid. Receiving the sats…',funded:'Paid. Receiving the sats…',claimed:'Received.',lapsed:'It expired unpaid.'}"),'a payout below the minimum, or one while shielding is paused, does not move in');
});

test('Home and Arkade Receive share the wallet coin expiry read and the existing Renew handler',()=>{
 const wallet=walletSource();
 assert.equal(SHIELD_FLOOR_MS/3_600_000,25);
 assert.match(wallet,/expiry=wallet\?\.coinExpiry\(coins,expiryNow\)/);
 assert.match(wallet,/ready&&\(docked\?!sheetOpen:tab==='home'\)&&<WalletExpiryNotice expiry=\{expiry\} now=\{expiryNow\} \{\.\.\.expiryAction\} masked=\{balanceHidden\}\/>/);
 assert.match(wallet,/!receiveBlocked&&receiveMode==='arkade'&&<WalletExpiryReceive expiry=\{expiry\} \{\.\.\.expiryAction\} onRenew=\{\(\)=>void renew\('receive'\)\} fundingFee=\{fundingFee\}\/>/);
 assert.match(wallet,/expiryAction=\{batchStreams,renewDisabled:busy\|\|restoring.current\|\|!wallet,onRenew:\(\)=>void renew\('home'\)\}/);
});

test('Arkade Receive keeps its payout and deposit fee explanations',()=>{
 const wallet=walletSource();
 assert.ok(wallet.includes('<p className="stock-muted">These sats are outside your private balance until you move them back.{payoutFee}</p>')&&wallet.includes('<p className="stock-muted">These units are outside your private balance until you move them back.{payoutFee}</p>'));
 assert.ok(wallet.includes('` A single payout moves back into the pool without the deposit fee, and two or more together would pay it, so Shield again moves one payout at a time.${feePaused?\' Accept the new fee above to move payouts back.\':\'\'}`'),'kept: a refused exemption makes even one payout pay the fee');
});

const expiryNow=1_800_000_000_000;
const expiryProps={now:expiryNow,batchStreams:true,renewDisabled:false,onRenew:()=>{}};
const emptyExpiry={expiring:0,pastExpiry:0,swept:0};
const expiredOnly={...emptyExpiry,pastExpiry:508,swept:761};

test('Home names unshielded sats and uses the time when they first start expiring',()=>{
 const first={txid:'00'.repeat(32),vout:0,value:350,expiresAt:expiryNow+2*3_600_000};
 const later={...first,vout:1,value:11_650,expiresAt:expiryNow+24*3_600_000};
 const expiry=coinExpiry([first,later],expiryNow);
 const home=renderToStaticMarkup(createElement(WalletExpiryNotice,{...expiryProps,expiry}));
 assert.match(home,/<span>12,000 unshielded sats start expiring in 2 hours\.<\/span>/);
 assert.match(home,/<button[^>]*>Renew<\/button>/);
 assert.doesNotMatch(home,/expired\.|Renew brings/);
});

test('Home says Another for the merged expired amount and Receive keeps its own copy',()=>{
 const expiry={...expiredOnly,expiring:12_000,soonestExpiry:expiryNow+7_740_000};
 const home=renderToStaticMarkup(createElement(WalletExpiryNotice,{...expiryProps,expiry}));
 const receive=renderToStaticMarkup(createElement(WalletExpiryReceive,{...expiryProps,expiry}));
 assert.match(home,/role="status"><span>12,000 unshielded sats start expiring in 2 hours\. Another 1,269 sats expired\. Renew brings them back\.<\/span>/);
 assert.match(home,/<button[^>]*>Renew<\/button>/);
 assert.doesNotMatch(home,/Dismiss|disabled/);
 assert.match(receive,/12,000 sats expire within 25 hours, so they can’t move into your private balance\. Renew them before they expire\./);
 assert.match(receive,/<p class="stock-muted">1,269 sats expired\. Renew brings them back\.<\/p>/);
 assert.match(receive,/<button[^>]*>Renew expiring sats<\/button>/);
 assert.doesNotMatch(receive,/unshielded|Another/);
 for(const html of [home,receive]){
  assert.equal(html.match(/ sats expired\./g)?.length,1);
  assert.equal(html.match(/Renew brings them back\./g)?.length,1);
  assert.equal(html.match(/<button\b/g)?.length,1);
 }
});

test('Home calls an expired-only amount unshielded and offers Renew',()=>{
 const expiry=expiredOnly;
 const home=renderToStaticMarkup(createElement(WalletExpiryNotice,{...expiryProps,expiry}));
 assert.match(home,/<span>1,269 unshielded sats expired\. Renew brings them back\.<\/span>/);
 assert.match(home,/<button[^>]*>Renew<\/button>/);
 assert.doesNotMatch(home,/Another|start expiring|disabled/);
 const busy=renderToStaticMarkup(createElement(WalletExpiryNotice,{...expiryProps,expiry,renewDisabled:true}));
 assert.match(busy,/<button[^>]*disabled=""[^>]*>Renew<\/button>/);
});

test('expired-only Arkade Receive labels its action Renew expired sats',()=>{
 const expiry=expiredOnly;
 const receive=renderToStaticMarkup(createElement(WalletExpiryReceive,{...expiryProps,expiry}));
 assert.match(receive,/<p class="stock-muted">1,269 sats expired\. Renew brings them back\.<\/p>/);
 assert.match(receive,/<button[^>]*>Renew expired sats<\/button>/);
 assert.doesNotMatch(receive,/unshielded|Another|expire within|disabled/);
 const busy=renderToStaticMarkup(createElement(WalletExpiryReceive,{...expiryProps,expiry,renewDisabled:true}));
 assert.match(busy,/<button[^>]*disabled=""[^>]*>Renew expired sats<\/button>/);
});

test('private Home and Receive show amounts without the Renew button or promise',()=>{
 const expiry={expiring:500,pastExpiry:400,swept:419,soonestExpiry:expiryNow+60_000};
 for(const [view,details] of [[WalletExpiryNotice,'<details>'],[WalletExpiryReceive,'<details class="stock-more">']] as const){
  const html=renderToStaticMarkup(createElement(view,{...expiryProps,expiry,batchStreams:false}));
  assert.doesNotMatch(html,/<button|Renew brings them back\.|Renew them before they expire\./);
  assert.match(html,/500 (?:unshielded sats start expiring|sats expire within 25 hours)/);
  assert.match(html,/819 sats expired\./);
  assert.ok(html.includes(`${details}<summary>How to turn it off</summary>`),'each view uses its existing disclosure style');
  assert.match(html,/remove shielded-private-transport-v1 from this site&#x27;s local storage, then open this page again without \?private=1/);
 }
});

test('private Home and Receive explain renewing sats even when all are expired',()=>{
 for(const view of [WalletExpiryNotice,WalletExpiryReceive]){
  const html=renderToStaticMarkup(createElement(view,{...expiryProps,expiry:expiredOnly,batchStreams:false}));
  assert.match(html,/<p class="stock-muted">Renewing sats needs private networking off\.<\/p>/);
  assert.doesNotMatch(html,/<button|Renew brings them back\./);
 }
});

test('Home uses one status message throughout the final hour',()=>{
 for(const [delta,time] of [[1,'within the hour'],[60_000,'within the hour'],[3_599_999,'within the hour'],[3_600_000,'in 1 hour'],[7_199_999,'in 1 hour'],[7_200_000,'in 2 hours']] as const){
  const expiry={...emptyExpiry,expiring:500,soonestExpiry:expiryNow+delta};
  const html=renderToStaticMarkup(createElement(WalletExpiryNotice,{...expiryProps,expiry}));
  assert.ok(html.includes(` ${time}.</span>`),`${delta}ms`);
  assert.match(html,/<button[^>]*>Renew<\/button>/);
 }
});

test('Home masks both amounts without losing their unshielded context',()=>{
 const expiry={...expiredOnly,expiring:1234,soonestExpiry:expiryNow+3_600_000};
 const hidden=renderToStaticMarkup(createElement(WalletExpiryNotice,{...expiryProps,expiry,masked:true}));
 assert.match(hidden,/<span>••• unshielded sats start expiring in 1 hour\. Another ••• sats expired\. Renew brings them back\.<\/span>/);
 assert.doesNotMatch(hidden,/1,234|1,269|508|761/);
});

test('a sub-dust-only coin yields no notice and expiry copy uses plural forms only',()=>{
 const coin={txid:'00'.repeat(32),vout:0,value:1,expiresAt:expiryNow+1};
 for(const input of [coin,{...coin,swept:true,expiresAt:expiryNow-1}]){
  const expiry=coinExpiry([input],expiryNow);
  assert.deepEqual(expiry,emptyExpiry);
  assert.equal(renderToStaticMarkup(createElement(WalletExpiryNotice,{...expiryProps,expiry})),'');
  const receive=renderToStaticMarkup(createElement(WalletExpiryReceive,{...expiryProps,expiry}));
  assert.doesNotMatch(receive,/\b1 sat\b|\bexpired\.|<button/);
 }
 const copy=readFileSync(new URL('../app/src/wallet-expiry.tsx',import.meta.url),'utf8');
 assert.doesNotMatch(copy,/\bsingular\b|\bexpires\b|Renew brings it back/);
});

test('a swept coin without a timestamp appears in neither Home nor Arkade Receive',async()=>{
 for(const expiresAtHeight of [1500,undefined]){
  const coin={txid:'00'.repeat(32),vout:0,value:1000,isSwept:true,expiresAtHeight};
  const wallet=Object.assign(Object.create(ShieldedWallet.prototype),{
   getSpendableVtxos:async()=>[coin],used:new Set(),usedTxids:new Set(),isPoolPayout:()=>false,
  }) as ShieldedWallet;
  const expiry=wallet.coinExpiry(await wallet.coins(),expiryNow);
  assert.deepEqual(expiry,emptyExpiry);
  assert.equal(renderToStaticMarkup(createElement(WalletExpiryNotice,{...expiryProps,expiry})),'');
  const receive=renderToStaticMarkup(createElement(WalletExpiryReceive,{...expiryProps,expiry}));
  assert.match(receive,/Fees &amp; test funds/);
  assert.doesNotMatch(receive,/1,000|<button|How to turn it off/);
 }
});

test('a refusal clears when the paused fee value changes',async()=>{
 const page=walletPage();
 assert.match(page,/const feeKey=feePauseKey\(feePaused\)/);
 assert.match(page,/useEffect\(\(\)=>setFeeAnswer\(answer=>currentFeeAnswer\(answer,feeKey\)\),\[feeKey\]\);/,'clear on the paused fee value, including while shielding stays paused');
 const {WalletFeePause,acceptPageFee,currentFeeAnswer,feePauseKey}=await import('../app/src/wallet-fee.tsx');
 const initial={fixedSats:100,bps:10},raisedFixed={fixedSats:200,bps:10},raisedBps={fixedSats:100,bps:20};
 const target={depositFeePaused:initial,acceptedDepositFee:undefined,async acceptDepositFee(){throw new Error('The wallet was closed.');}};
 const answer=await acceptPageFee(target,initial);
 const shown=(paused:typeof initial)=>renderToStaticMarkup(createElement(WalletFeePause,{paused,answer:currentFeeAnswer(answer,feePauseKey(paused)),onAccept(){}}));
 assert.match(shown({...initial}),/Accept the new fee<\/button>[\s\S]*The new fee couldn’t be accepted\.[\s\S]*<details><summary>Details<\/summary>The wallet was closed\./);
 for(const later of [raisedFixed,raisedBps]){
  assert.match(shown(later),/Accept the new fee/);
  assert.doesNotMatch(shown(later),/couldn’t be accepted|The wallet was closed/);
 }
 target.depositFeePaused=raisedFixed;
 assert.equal(await acceptPageFee(target,initial),undefined,'a refusal that settles after a raise also stays out of the new notice');
});

for(const unsaved of [false,true])test(`an acceptance ${unsaved?'saved for this session':'saved'} answers below a raised fee and never reappears after a fee drop`,async()=>{
 const page=walletPage();
 assert.match(page,/\{wallet&&feePaused&&<WalletFeePause paused=\{feePaused\} accepted=\{wallet.acceptedDepositFee\} answer=\{shownFeeAnswer\} onAccept=\{\(\)=>acceptFee\(wallet,feePaused\)\}\/>\}/);
 assert.match(page,/const feeConfirmed=!feePaused&&shownFeeAnswer\?\.kind==='accepted'/);
 const {WalletFeePause,acceptPageFee,currentFeeAnswer,feePauseKey}=await import('../app/src/wallet-fee.tsx');
 const initial={fixedSats:100,bps:0},raised={fixedSats:200,bps:50},save=deferred<void>();
 const target:{depositFeePaused?:typeof initial;acceptedDepositFee?:typeof initial;acceptDepositFee:(shown:typeof initial)=>Promise<void>}={depositFeePaused:initial,acceptDepositFee(shown){this.acceptedDepositFee=shown;this.depositFeePaused=undefined;return save.promise;}};
 const accept=acceptPageFee(target,initial);
 target.depositFeePaused=raised;
 if(unsaved)save.reject(new Error('save refused'));else save.resolve();
 const answer=await accept;
 const html=renderToStaticMarkup(createElement(WalletFeePause,{paused:raised,accepted:target.acceptedDepositFee,answer:currentFeeAnswer(answer,feePauseKey(raised)),onAccept(){}}));
 assert.match(html,/Shielding is paused[\s\S]*200 sats or 0\.5%[\s\S]*Accept the new fee<\/button>[\s\S]*You accepted a 100-sat deposit fee\. The pool has since raised it\./);
 if(unsaved)assert.match(html,/Accepted for this session, but it couldn’t be saved\./);
 else assert.doesNotMatch(html,/couldn’t be saved/);
 assert.doesNotMatch(html,/couldn’t be accepted|Shielding is no longer paused/);
 assert.equal(currentFeeAnswer(answer,feePauseKey(undefined)),undefined,'a fee drop has no old acceptance to show');
});

test('an acceptance that ends the pause still says shielding resumed and distinguishes a failed save',async()=>{
 const page=walletPage();
 assert.match(page,/\{feeConfirmed&&<section className="stock-message" role="status" tabIndex=\{-1\} ref=\{viewActive&&!suspended\?focusOnMount:undefined\}>New fee accepted\. Shielding is no longer paused\.<\/section>\}/);
 assert.match(page,/\{ready&&feeNotice&&<p className="stock-blocked" role="alert">\{feeNotice\}<\/p>\}/);
 const {acceptPageFee,currentFeeAnswer,feePauseKey}=await import('../app/src/wallet-fee.tsx');
 const shown={fixedSats:100,bps:0};
 const accepted={depositFeePaused:undefined,acceptedDepositFee:shown,async acceptDepositFee(){throw new Error('save refused');}};
 const answer=await acceptPageFee(accepted,shown);
 assert.deepEqual(currentFeeAnswer(answer,feePauseKey(undefined)),{kind:'accepted',shown,pause:undefined,notice:'Accepted for this session, but it couldn’t be saved.'});
});
