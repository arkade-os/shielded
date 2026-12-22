import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {ArkAddress,PaymentRouter,SingleKey,arkRail,arkTarget,isValidArkAddress,onchainRail,type PaymentRail,type PaymentRequest} from '@arkade-os/sdk';
import {createLnurlClient,type PaymentOption} from '@arkade-os/lnurl-client';
import {buildPoseidon} from 'circomlibjs';
import {parseRollupAddress,rollupAddressOf,rollupRecipientOf} from '../packages/protocol/src/rollup/wallet.ts';
import {deriveRollupKeys2} from '../packages/protocol/src/wallet-keys.ts';
import {lightningRails,lnurlShieldedRail} from '../src/shielded/lightning.ts';
import {markSealedFetch} from '../src/shielded/network-privacy.ts';
import {ASSET_CARRIER_SHORT,ASSET_CARRIER_SHORT_BARE,POOL_FLOOR_LINE,SHIELDED_PRIORITY,assetCarrierShortfall,bitcoinTarget,poolFundedExit,shieldedRail,shieldedTargetOf,shieldedWithdrawRail,unshieldedAssetRail} from '../src/shielded/rails.ts';
import {HELD_NOTES,UNCHECKED_NOTES} from '../src/shielded/pool.ts';
import {ShieldedWallet} from '../src/shielded/wallet.ts';
import {assetRecipientError,sendTarget} from '../app/src/wallet-assets.ts';
import {payTarget,sendKind} from '../app/src/rollup-client.ts';

const poseidon=await buildPoseidon(),hash=(v:bigint[])=>BigInt(poseidon.F.toObject(poseidon(v)));
const keys=deriveRollupKeys2('11'.repeat(32),'mutinynet');
const SHROL=rollupAddressOf(rollupRecipientOf(hash,keys.ask,keys.nk,keys.viewSecret));
const POOL='tark1qqcpq7yq3e8hhsx6ml3fud93m7827qggaurtzu3zwsr4a0qs0gf84ckejct66mcfz88xtqfr9pxprckm7tkha23m0d0tnqzpw0r8gqtwfz8ete';
// A second real address under the same operator key, so the checksum holds where a hand-edited one would not.
const decoded=ArkAddress.decode(POOL);
const ELSEWHERE=new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(7),decoded.hrp).encode();
const ASSET='ee'.repeat(34),OTHER='ff'.repeat(34);

const paid:{to:string;amount:bigint;asset?:string}[]=[],exited:{to:string;amount:bigint;opts:unknown}[]=[],sent:unknown[]=[],reads:unknown[]=[];
const fake=(o:{canWithdraw?:boolean|(()=>never);max?:bigint|(()=>bigint);restore?:()=>Promise<void>;coins?:unknown[]}={})=>({
 pool:{status:{pool:{address:POOL}}},
 poolAddress:POOL,
 canWithdraw:typeof o.canWithdraw==='function'?o.canWithdraw:()=>o.canWithdraw??true,
 assertChecked:()=>{},assertPrivatePayment:()=>{},
 restoreLightningSpends:o.restore??(async()=>{}),
 maxPrivatePayment:typeof o.max==='function'?o.max:()=>o.max??1_000_000n,
 pay:async(to:string,amount:bigint,asset?:string)=>{paid.push({to,amount,...(asset?{asset}:{})});return {id:'h',status:'pending'};},
 withdraw:async(to:string,amount:bigint,opts:unknown)=>{exited.push({to,amount,opts});return {id:'h',status:'pending'};},
 getSpendableVtxos:async(filter:unknown)=>{reads.push(filter);return o.coins??[];},
 send:async(params:unknown)=>{sent.push(params);return 'cd'.repeat(32);},
} as unknown as ShieldedWallet);
const ctx=(wallet:ShieldedWallet)=>({wallet,prefs:{priority:SHIELDED_PRIORITY}} as never);
const req=(raw:string,amount?:number):PaymentRequest=>({raw,...(amount!==undefined?{amount}:{})});
const routerOf=(wallet:ShieldedWallet)=>new PaymentRouter({wallet,prefs:{priority:SHIELDED_PRIORITY}} as never)
 .use(shieldedRail(wallet)).use(shieldedWithdrawRail(wallet)).use(arkRail()).use(unshieldedAssetRail(wallet));
const coin=(units:bigint,value=330,assetId=ASSET)=>({value,assets:[{assetId,amount:units}]});

test('a real second Arkade address and the shielded address are both well formed, and differ from the pool',()=>{
 assert.equal(isValidArkAddress(ELSEWHERE),true);
 assert.notEqual(ELSEWHERE,POOL);
 assert.equal(isValidArkAddress(SHROL),false,'ArkAddress rejects a 64-byte shielded payload, so the rails cannot clash');
 assert.match(SHROL,/^shrol21/);
});

// Review Focus 1: PaymentRouter.options calls match() with no try/catch, so a throwing match kills every route.
test('the shielded rail matches only a parseable shrol2 address, and never throws on anything else',()=>{
 const rail=shieldedRail(fake()),c=ctx(fake());
 assert.equal(rail.id,'shielded');
 assert.equal(rail.match(req(SHROL),c),true);
 assert.equal(rail.match(req(`bitcoin:?shielded=${SHROL}&amount=500`),c),true,'BIP21 carries it too');
 for(const raw of ['','shrol2','shrol21','shrol1qqqq',SHROL.slice(0,-6),SHROL.toUpperCase()+'x',POOL,'tark1qqqq','lnbc2500u1x','bitcoin:bc1qxy','not an address at all','shrol21!!!!'])
  assert.doesNotThrow(()=>rail.match(req(raw),c),`match must not throw on ${JSON.stringify(raw)}`);
 assert.equal(rail.match(req('shrol1qqqq'),c),false,'a genesis-1 address is not this pool’s');
 assert.equal(rail.match(req(SHROL.slice(0,-6)),c),false,'a truncated address fails its checksum');
 assert.equal(rail.match(req(POOL),c),false);
});

test('shieldedTargetOf finds a bare address or one inside a BIP21 URI, and nothing else',()=>{
 assert.equal(shieldedTargetOf(SHROL),SHROL);
 assert.equal(shieldedTargetOf(`  ${SHROL}  `),SHROL);
 assert.equal(shieldedTargetOf(`bitcoin:bc1qxy?amount=0.001&shielded=${SHROL}`),SHROL);
 assert.equal(shieldedTargetOf('shrol1qqqq'),undefined);
 assert.equal(shieldedTargetOf(POOL),undefined);
 assert.equal(shieldedTargetOf(''),undefined);
});

test('the shielded rail quotes a zero fee and sends through wallet.pay',async()=>{
 paid.length=0;
 const wallet=fake(),rail=shieldedRail(wallet),c=ctx(wallet);
 const quote=await rail.quote(req(SHROL,500),c);
 assert.deepEqual([quote.railId,quote.amount,quote.fee,quote.total],['shielded',500,0,500]);
 await quote.send();
 assert.deepEqual(paid,[{to:SHROL,amount:500n}]);
 await assert.rejects(rail.quote(req(SHROL),c),/whole number of sats/,'an amountless request is refused at quote time');
 assert.equal(await rail.available!(req(SHROL),c),false,'and is unavailable before that');
});

// Review Focus 3: a throwing available() is swallowed and the rail vanishes, leaving `ark` to spend public funds.
test('the withdraw rail is available only when the shielded balance covers the amount, and never throws',async()=>{
 const rich=shieldedWithdrawRail(fake({canWithdraw:true})),poor=shieldedWithdrawRail(fake({canWithdraw:false}));
 assert.equal(rich.id,'shielded-withdraw');
 assert.equal(await rich.available!(req(ELSEWHERE,500),ctx(fake())),true);
 assert.equal(await poor.available!(req(ELSEWHERE,500),ctx(fake())),false);
 const broken=shieldedWithdrawRail(fake({canWithdraw:()=>{throw new Error('boom');}}));
 assert.equal(await broken.available!(req(ELSEWHERE,500),ctx(fake())),false,'a thrown answer is a false answer, not a dropped rail');
 assert.equal(await rich.available!(req(ELSEWHERE),ctx(fake())),false,'no amount, no availability');
 assert.equal(await rich.available!(req(POOL,500),ctx(fake())),false,'and never for the pool itself');
});

test('the withdraw rail refuses an Arkade address on another network or under another operator',async()=>{
 const rail=shieldedWithdrawRail(fake()),c=ctx(fake());
 const operator=await SingleKey.fromPrivateKey(new Uint8Array(32).fill(5)).xOnlyPublicKey();
 const elsewhere=[new ArkAddress(operator,new Uint8Array(32).fill(7),decoded.hrp).encode(),new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(7),'ark').encode()];
 for(const raw of elsewhere){
  assert.equal(isValidArkAddress(raw),true,'well formed, so only the operator check stops it');
  assert.equal(rail.match(req(raw),c),false,raw);
 }
});

// Review Focus 5: sending to the pool is listing, not withdrawing.
test('the withdraw rail matches an Arkade address, bare or in a BIP21 URI, but never the pool',()=>{
 const rail=shieldedWithdrawRail(fake()),c=ctx(fake());
 assert.equal(rail.match(req(ELSEWHERE),c),true);
 assert.equal(rail.match(req(`bitcoin:bc1qxy?ark=${ELSEWHERE}`),c),true,'a unified URI routes to the pool exit too');
 assert.equal(rail.match(req(POOL),c),false,'the pool address is listing, which stays listAsset');
 assert.equal(rail.match(req(`bitcoin:bc1qxy?ark=${POOL}`),c),false);
 assert.equal(rail.match(req(SHROL),c),false);
 for(const raw of ['','tark1','not an address',POOL.slice(0,-4)])assert.doesNotThrow(()=>rail.match(req(raw),c));
});

test('the wallet router ranks shielded first, withdraw second, and falls through to ark when the pool is short',async()=>{
 const rich=routerOf(fake({canWithdraw:true})),poor=routerOf(fake({canWithdraw:false}));
 assert.deepEqual((await rich.options(req(SHROL,500))).map(o=>o.railId),['shielded']);
 assert.deepEqual((await rich.options(req(ELSEWHERE,500))).map(o=>o.railId),['shielded-withdraw','ark']);
 assert.equal((await rich.route(req(ELSEWHERE,500))).railId,'shielded-withdraw');
 assert.deepEqual((await poor.options(req(ELSEWHERE,500))).map(o=>o.railId),['ark'],'a short pool leaves the public rail');
 assert.equal((await poor.route(req(ELSEWHERE,500))).railId,'ark');
 await assert.rejects(rich.route(req('shrol1qqqq',500)),/no rail for/,'a genesis-1 address routes nowhere rather than paying publicly');
});

test('an asset request carries its units in assets and its carrier in amount, on both shielded rails',async()=>{
 paid.length=0;exited.length=0;
 const wallet=fake(),asset={assetId:ASSET,amount:9n};
 const privately=await shieldedRail(wallet).quote({raw:SHROL,assets:[asset]},ctx(wallet));
 assert.deepEqual([privately.amount,privately.fee,privately.total],[0,0,0]);
 assert.deepEqual(privately.assets,{delivered:asset,spent:asset});
 await privately.send();
 assert.deepEqual(paid,[{to:SHROL,amount:9n,asset:ASSET}],'a private asset payment moves units, with no carrier');
 const out=shieldedWithdrawRail(wallet);
 assert.equal(await out.available!({raw:ELSEWHERE,amount:500,assets:[asset]},ctx(wallet)),true);
 assert.equal(await out.available!({raw:ELSEWHERE,amount:500,assets:[asset,{assetId:'ff'.repeat(34),amount:1n}]},ctx(wallet)),false,'one asset per payment');
 assert.equal(await out.available!({raw:ELSEWHERE,amount:500,assets:[{...asset,amount:0n}]},ctx(wallet)),false);
 await (await out.quote({raw:ELSEWHERE,amount:400,assets:[asset]},ctx(wallet))).send();
 assert.deepEqual(exited,[{to:ELSEWHERE,amount:9n,opts:{asset:ASSET,sats:400n}}],'the carrier size rides the request amount');
});

test('shielded targets require the whole bare address or exactly one bitcoin shielded parameter',()=>{
 const rail=shieldedRail(fake()),c=ctx(fake());
 for(const raw of [`prefix${SHROL}`,`${SHROL}x`,`pay ${SHROL}`,`bitcoin:?label=${SHROL}`,`https://example.com/?shielded=${SHROL}`,`bitcoin:?shielded=${SHROL}&shielded=${SHROL}`,`bitcoin:?shielded=${SHROL}&shielded=`,`bitcoin:?shielded=${SHROL}x`]){
  assert.equal(shieldedTargetOf(raw),undefined,raw);
  assert.doesNotThrow(()=>rail.match(req(raw),c));
  assert.equal(rail.match(req(raw),c),false,raw);
 }
 const encoded=`bitcoin:bc1qxy?shielded=${encodeURIComponent(SHROL)}&label=Private`;
 assert.equal(shieldedTargetOf(encoded),SHROL);
 assert.equal(rail.match(req(encoded),c),true);
});

test('both private rails refuse caller-selected public inputs, including an empty selection',async()=>{
 const wallet=fake(),c=ctx(wallet);
 for(const [rail,raw] of [[shieldedRail(wallet),SHROL],[shieldedWithdrawRail(wallet),ELSEWHERE]] as const)
  for(const selectedVtxos of [[],[{txid:'ab'.repeat(32),vout:0}]] as never[]){
   const request={raw,amount:500,selectedVtxos};
   assert.equal(await rail.available!(request,c),false);
   await assert.rejects(rail.quote(request,c),/selectedVtxos/);
  }
});

test('invalid and unsafe sats never become private amounts or default asset carriers',async()=>{
 const wallet=fake(),c=ctx(wallet),asset={assetId:ASSET,amount:9n};
 for(const [rail,raw] of [[shieldedRail(wallet),SHROL],[shieldedWithdrawRail(wallet),ELSEWHERE]] as const)
  for(const amount of [0,-1,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1])
   for(const assets of [undefined,[asset]]){
    const request={raw,amount,...(assets?{assets}:{})};
    assert.equal(await rail.available!(request,c),false,`${rail.id}: ${amount}`);
    await assert.rejects(rail.quote(request,c),/whole number of sats/);
   }
 const quote=await shieldedRail(wallet).quote(req(SHROL,Number.MAX_SAFE_INTEGER),c);
 assert.equal(quote.amount,Number.MAX_SAFE_INTEGER);
});

test('asset IDs and units must be valid unsigned 64-bit values before either rail is available',async()=>{
 const wallet=fake(),c=ctx(wallet);
 for(const [rail,raw] of [[shieldedRail(wallet),SHROL],[shieldedWithdrawRail(wallet),ELSEWHERE]] as const)
  for(const asset of [{assetId:ASSET,amount:0n},{assetId:ASSET,amount:-1n},{assetId:ASSET,amount:1n<<64n},{assetId:ASSET,amount:9 as unknown as bigint},{assetId:'not-an-asset',amount:9n},{assetId:'',amount:9n}]){
   const request={raw,amount:500,assets:[asset]};
   assert.equal(await rail.available!(request,c),false);
   await assert.rejects(rail.quote(request,c),/whole number of sats/);
  }
});

test('a private asset quote keeps exact uint64 units in assets and reports zero sats',async()=>{
 paid.length=0;
 const wallet=fake(),asset={assetId:ASSET,amount:(1n<<64n)-1n},request={raw:SHROL,assets:[asset]},rail=shieldedRail(wallet),c=ctx(wallet);
 assert.equal(await rail.available!(request,c),true);
 const quote=await rail.quote(request,c);
 assert.deepEqual([quote.amount,quote.fee,quote.total],[0,0,0]);
 assert.deepEqual(quote.assets,{delivered:asset,spent:asset});
 await quote.send();
 assert.deepEqual(paid,[{to:SHROL,amount:18446744073709551615n,asset:ASSET}]);
});

test('an asset withdrawal defaults to a 330-sat carrier while preserving exact units',async()=>{
 exited.length=0;
 const wallet=fake(),asset={assetId:ASSET,amount:9007199254740993n},request={raw:ELSEWHERE,assets:[asset]},rail=shieldedWithdrawRail(wallet),c=ctx(wallet);
 assert.equal(await rail.available!(request,c),true);
 const quote=await rail.quote(request,c);
 assert.deepEqual([quote.amount,quote.fee,quote.total],[330,0,330]);
 assert.deepEqual(quote.assets,{delivered:asset,spent:asset});
 await quote.send();
 assert.deepEqual(exited,[{to:ELSEWHERE,amount:9007199254740993n,opts:{asset:ASSET,sats:330n}}]);
});

test('explicit invalid URI carriers are rejected unless a valid request amount overrides them',async()=>{
 const wallet=fake(),c=ctx(wallet),assets=[{assetId:ASSET,amount:9n}];
 for(const [rail,target] of [[shieldedRail(wallet),`shielded=${SHROL}`],[shieldedWithdrawRail(wallet),`ark=${ELSEWHERE}`]] as const){
  for(const amount of ['bad','-1','0','','90071992.54740992','0.000000001']){
   const raw=`bitcoin:?${target}&amount=${amount}`,request={raw,assets};
   assert.equal(await rail.available!(request,c),false,`${rail.id}: encoded ${JSON.stringify(amount)}`);
   await assert.rejects(rail.quote(request,c),/whole number of sats/);
   const override={...request,amount:500};
   assert.equal(await rail.available!(override,c),true);
   const quote=await rail.quote(override,c);
   assert.equal(quote.amount,rail.id==='shielded'?0:500);
  }
  const encoded={raw:`bitcoin:?${target}&amount=0.000005`,assets};
  assert.equal(await rail.available!(encoded,c),true);
  assert.equal((await rail.quote(encoded,c)).amount,rail.id==='shielded'?0:500);
 }
});

test("the carrier shortfall follows the SDK's own coin choice",()=>{
 const nine=coin(9n);
 const rows:[string,Parameters<typeof assetCarrierShortfall>[0],bigint,number,number][]=[
  ['all 9 units',[nine],9n,330,0],
  ['5 units',[nine],5n,330,330],
  ['5 units, plus a 330-sat plain coin',[nine,{value:330}],5n,330,0],
  ['5 units, plus a 1000-sat coin of another asset the SDK pulls in',[nine,coin(1n,1000,OTHER)],5n,330,0],
  ['all 9 units, with a 1000-sat carrier',[nine],9n,1000,670],
  ['5 units from two 5-unit coins',[coin(5n),coin(5n)],5n,330,0],
  ['7 units from two 5-unit coins',[coin(5n),coin(5n)],7n,330,0],
  ['20 units, more than the coins hold',[nine],20n,330,0],
  ['2 units with a 1000-sat carrier take the smallest coin whole',[nine,coin(2n)],2n,1000,340],
  ['5 units with a sub-dust carrier need only carrier plus change',[nine,{value:100}],5n,100,0],
  ['all 9 units from a coin that also holds another asset',[{value:330,assets:[{assetId:ASSET,amount:9n},{assetId:OTHER,amount:1n}]}],9n,330,330],
 ];
 for(const [label,coins,units,carrier,short] of rows)assert.equal(assetCarrierShortfall(coins,ASSET,units,carrier),short,label);
});

test('an unlisted asset to an Arkade address quotes ark-asset, and a partial send the wallet cannot carry is refused at quote',async()=>{
 sent.length=0;reads.length=0;
 const router=routerOf(fake({canWithdraw:false,coins:[coin(9n)]})),send=(amount:bigint)=>({raw:ELSEWHERE,assets:[{assetId:ASSET,amount}]});
 const whole=await router.route(send(9n)),filter={withRecoverable:false,genericallySpendableOnly:true};
 assert.deepEqual([whole.railId,whole.amount,whole.total],['ark-asset',330,330]);
 await assert.rejects(router.route(send(5n)),{message:ASSET_CARRIER_SHORT});
 assert.deepEqual(reads,[filter,filter],'the coins the SDK send itself would spend');
 assert.deepEqual(sent,[]);
 await (await whole.send()).settled();
 assert.deepEqual(sent,[{address:ELSEWHERE,amount:330,assets:[{assetId:ASSET,amount:9n}]}],'only the whole send reaches wallet.send');
});

test('the refusal advises sending all of the asset only when that send would pass',async()=>{
 const refusal=(coins:unknown[],amount:bigint)=>{const wallet=fake({coins});return unshieldedAssetRail(wallet).quote({raw:ELSEWHERE,assets:[{assetId:ASSET,amount}]},ctx(wallet));};
 await assert.rejects(refusal([coin(9n)],5n),{message:ASSET_CARRIER_SHORT},'all 9 units at 330 sats would pass');
 await assert.rejects(refusal([{value:330,assets:[{assetId:ASSET,amount:4n},{assetId:OTHER,amount:1n}]}],4n),{message:ASSET_CARRIER_SHORT_BARE},'sending all of either asset is refused too');
 await assert.rejects(refusal([coin(9n,100)],5n),{message:ASSET_CARRIER_SHORT_BARE},'a lone sub-dust coin cannot carry even all of it');
});

test('an asset held in the pool and on Arkade withdraws from the pool first, and spends Arkade coins only when no note covers it',async()=>{
 reads.length=0;
 const request={raw:ELSEWHERE,assets:[{assetId:ASSET,amount:9n}]};
 const rich=routerOf(fake({canWithdraw:true,coins:[coin(9n)]})),poor=routerOf(fake({canWithdraw:false,coins:[coin(9n)]}));
 assert.deepEqual((await rich.options(request)).map(o=>o.railId),['shielded-withdraw','ark-asset']);
 assert.equal((await rich.route(request)).railId,'shielded-withdraw');
 assert.deepEqual(reads,[],'the pool route never reads the Arkade coins');
 assert.equal((await poor.route(request)).railId,'ark-asset');
});

test('an asset held only on Arkade routes a unified link on its Arkade leg, so it never quotes a private payment',async()=>{
 const unified=`bitcoin:?ark=${ELSEWHERE}&shielded=${SHROL}`,request=(raw:string)=>({raw,amount:330,assets:[{assetId:ASSET,amount:9n}]});
 const router=routerOf(fake({canWithdraw:false,coins:[coin(9n)]}));
 assert.equal((await router.route(request(unified))).railId,'shielded','the raw link quotes a private payment the pool cannot make');
 assert.equal((await router.route(request(sendTarget({assetId:ASSET,shielded:0n,unshielded:9n},unified)))).railId,'ark-asset');
 assert.equal(sendTarget({assetId:ASSET,shielded:4n,unshielded:9n},unified),unified,'an asset in the pool keeps its private route');
 assert.equal(sendTarget(undefined,` ${unified} `),unified);
});

test('an asset the pool holds too little of goes out on a unified link\'s Arkade leg; a covered amount or a single-leg target is unchanged',async()=>{
 const unified=`bitcoin:?ark=${ELSEWHERE}&shielded=${SHROL}`,held={assetId:ASSET,shielded:4n,unshielded:9n};
 const router=routerOf(fake({canWithdraw:false,coins:[coin(9n)]}));
 assert.equal(sendTarget(held,unified,9n,4n),ELSEWHERE);
 assert.equal((await router.route({raw:sendTarget(held,unified,9n,4n),amount:330,assets:[{assetId:ASSET,amount:9n}]})).railId,'ark-asset');
 assert.deepEqual([sendTarget(held,unified,4n,4n),sendTarget(held,unified,undefined,0n),sendTarget(undefined,SHROL,900n,0n),sendTarget(undefined,ELSEWHERE,900n,0n)],[unified,unified,SHROL,ELSEWHERE]);
});

test('a scanned or pasted link with a shielded and an Arkade leg reaches the router whole, as if typed',async()=>{
 const unified=`bitcoin:?ark=${ELSEWHERE}&shielded=${SHROL}`,held={assetId:ASSET,shielded:0n,unshielded:9n};
 const asset=payTarget(`${unified}&assetid=${ASSET}&amount=9`);
 assert.deepEqual(asset,{to:`${unified}&assetid=${ASSET}&amount=9`,asset:{assetId:ASSET,amount:'9'}});
 assert.equal(assetRecipientError(held,asset.to),'');
 assert.equal((await routerOf(fake({canWithdraw:false,coins:[coin(9n)]})).route({raw:sendTarget(held,asset.to),amount:330,assets:[{assetId:ASSET,amount:9n}]})).railId,'ark-asset');
 const btc=payTarget(`${unified}&amount=0.000005`);
 assert.deepEqual(btc,{to:`${unified}&amount=0.000005`,amount:500});
 assert.equal((await routerOf(fake()).route({raw:btc.to,amount:btc.amount})).railId,'shielded');
 const legs=`ark=${ELSEWHERE}&shielded=${SHROL}`;
 for(const [shape,expected] of [[`bitcoin:?ARK=${ELSEWHERE}&SHIELDED=${SHROL}`,`bitcoin:?${legs}`],[`bitcoin:?ark=${ELSEWHERE}&Shielded=${SHROL}`,`bitcoin:?${legs}`],
  [`BITCOIN:?ARK=${ELSEWHERE.toUpperCase()}&SHIELDED=${SHROL.toUpperCase()}`,`bitcoin:?ark=${ELSEWHERE.toUpperCase()}&shielded=${SHROL.toUpperCase()}`],[`bitcoin:?${legs}&message=Caf%C3%A9%20au%20lait`,`bitcoin:?${legs}&message=Caf%C3%A9%20au%20lait`]]){
  const {to}=payTarget(shape);assert.equal(to,expected,shape);
  paid.length=0;await (await (await routerOf(fake()).route({raw:to,amount:500})).send()).settled?.();
  assert.deepEqual([paid.length,parseRollupAddress(paid[0]!.to)],[1,parseRollupAddress(SHROL)],`${shape} pays the same shielded payee`);
  assert.deepEqual(ArkAddress.decode(arkTarget(to)!).pkScript,ArkAddress.decode(ELSEWHERE).pkScript,`${shape} keeps the same Arkade leg`);
 }
 const other=rollupAddressOf(rollupRecipientOf(hash,...(k=>[k.ask,k.nk,k.viewSecret] as const)(deriveRollupKeys2('22'.repeat(32),'mutinynet'))));
 const repeated=payTarget(`${unified}&shielded=${other}`);
 assert.equal((await routerOf(fake()).route({raw:repeated.to,amount:500})).railId,'shielded-withdraw','a repeated shielded leg is read by neither, so the Arkade leg pays, never the last shielded value');
 assert.deepEqual([payTarget(`bitcoin:?shielded=${SHROL}`),payTarget(`bitcoin:?ark=${ELSEWHERE}&lightning=lnbc1x`),payTarget(`arkade:?address=${ELSEWHERE}&shielded=${SHROL}`)],[{to:SHROL},{to:ELSEWHERE},{to:ELSEWHERE}],'one destination leg, or an arkade: link the router cannot read whole, keeps its extraction');
});

test("a caller's own coin selection passes the guard untouched",async()=>{
 sent.length=0;reads.length=0;
 const wallet=fake({coins:[coin(9n)]}),selectedVtxos=[{txid:'ab'.repeat(32),vout:0,...coin(9n,660)}] as never[];
 const quote=await unshieldedAssetRail(wallet).quote({raw:ELSEWHERE,assets:[{assetId:ASSET,amount:5n}],selectedVtxos},ctx(wallet));
 assert.equal(quote.railId,'ark-asset');
 await (await quote.send()).settled();
 assert.deepEqual(reads,[]);
 assert.deepEqual(sent,[{recipients:[{address:ELSEWHERE,amount:330,assets:[{assetId:ASSET,amount:5n}]}],selectedVtxos}]);
});

test('the wallet router registers the guarded rail under the same id',()=>{
 const source=readFileSync(new URL('../src/shielded/wallet.ts',import.meta.url),'utf8');
 assert.match(source,/\.use\(unshieldedAssetRail\(this\)\)/);
 assert.doesNotMatch(source,/\barkAssetRail\b/);
 assert.equal(unshieldedAssetRail(fake()).id,'ark-asset');
});

const lnurlJson=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const INVOICE='lntbs210n1p4dpvmxpp58d4nqkxz5htt4ctfhyvfqnx0947fyp4uvdyg3g9j6xhahn2dytrqdqqcqzzsxqyz5vqsp5nxkcjl99y7h0uyp34xwgw6cldflucq8r7ssk06vylsjld60lfzps9qxpqysgqrf3yfzavh34pu5t8ee9perqp35z6534k6q3m5v5xckdrm4l869yrxrm4pxslwvqtzql96m69hq7sxwptw5fry9u8h3twyrdenungqxcqafud53';
const ALICE='alice@lnurl.example';
const SHIELDED_OPTION:PaymentOption={id:'registered:shielded',type:'shielded',verifiable:false};
const ARKADE_OPTION:PaymentOption={id:'arkade',type:'arkade'},LIGHTNING_OPTION:PaymentOption={id:'lightning',type:'lightning'};
const ANSWERS:Record<string,unknown>={
 'registered:shielded':{status:'OK',paymentOption:'registered:shielded',paymentDestination:SHROL},
 arkade:{status:'OK',paymentOption:'arkade',paymentDestination:ELSEWHERE},
 lightning:{pr:INVOICE,routes:[]},
};
function lnurlService(options?:PaymentOption[]){
 const service={
  options,urls:[] as string[],
  answer:(option:string|null):Response|Promise<Response>=>lnurlJson(ANSWERS[option!]),
  fetchImpl:async(input:string|URL):Promise<Response>=>{
   const url=new URL(String(input));service.urls.push(url.href);
   return url.pathname.endsWith('/alice')
    ?lnurlJson({tag:'payRequest',callback:'https://lnurl.example/cb',minSendable:1000,maxSendable:100_000_000,metadata:'[["text/plain","alice"]]',...(service.options?{paymentOptions:service.options}:{})})
    :service.answer(url.searchParams.get('paymentOption'));
  },
 };
 return service;
}
type LnurlService=ReturnType<typeof lnurlService>;
const shieldedRailOf=(wallet:ShieldedWallet,service:LnurlService)=>lnurlShieldedRail(wallet,createLnurlClient({fetchImpl:service.fetchImpl}));
const callbacks=(service:LnurlService)=>service.urls.filter(u=>u.startsWith('https://lnurl.example/cb')).map(u=>new URL(u));

test('the lnurl-shielded rail is available only when the address advertises a shielded method',async()=>{
 const wallet=fake(),c=ctx(wallet);
 const ask=(options?:PaymentOption[],amount=1000)=>shieldedRailOf(wallet,lnurlService(options)).available!(req(ALICE,amount),c);
 assert.equal(await ask([ARKADE_OPTION,LIGHTNING_OPTION,SHIELDED_OPTION]),true);
 assert.equal(await ask([ARKADE_OPTION,LIGHTNING_OPTION]),false,'arkade and lightning only');
 assert.equal(await ask(undefined),false,'no paymentOptions at all');
 assert.equal(await ask([{...SHIELDED_OPTION,available:false}]),false);
 assert.equal(await ask([{...SHIELDED_OPTION,type:'arkade'}]),false,'the type decides, not the id');
 assert.equal(await ask([{...SHIELDED_OPTION,minSendable:5_000_000}]),false,'below the option\'s own minimum');
 assert.equal(await ask([{...SHIELDED_OPTION,maxSendable:500_000}]),false,'above the option\'s own maximum');
 assert.equal(await ask([SHIELDED_OPTION],100_001),false,'above the payRequest maximum when the option names none');
 assert.equal(await ask([{...SHIELDED_OPTION,maxSendable:200_000_000}],150_000),true,'the option\'s own bounds win over the payRequest\'s');
 const service=lnurlService([SHIELDED_OPTION]),rail=shieldedRailOf(wallet,service);
 for(const raw of [ALICE,'LNURL1DP68GURN8GHJ7'])assert.equal(rail.match(req(raw),c),true,raw);
 for(const raw of [SHROL,POOL,'lnbc2500u1x','not an address',''])assert.equal(rail.match(req(raw),c),false,raw);
 assert.deepEqual(service.urls,[],'classification is format-only');
});

test('it pays the advertised destination through the shielded rail, reporting its own railId',async()=>{
 paid.length=0;
 const wallet=fake(),rail=shieldedRailOf(wallet,lnurlService([SHIELDED_OPTION]));
 assert.equal(rail.id,'lnurl-shielded');
 const quote=await rail.quote(req(ALICE,1000),ctx(wallet));
 assert.deepEqual([quote.railId,quote.amount,quote.fee,quote.total],['lnurl-shielded',1000,0,1000]);
 assert.deepEqual(paid,[],'a quote pays nothing');
 await quote.send();
 assert.deepEqual(paid,[{to:SHROL,amount:1000n}]);
});

test('it sends paymentOption=registered:shielded and nothing else on the callback',async()=>{
 const wallet=fake(),service=lnurlService([SHIELDED_OPTION]);
 await shieldedRailOf(wallet,service).quote(req(ALICE,1000),ctx(wallet));
 const [callback,...more]=callbacks(service);
 assert.equal(more.length,0);
 assert.match(callback!.href,/paymentOption=registered%3Ashielded/);
 assert.deepEqual([...callback!.searchParams],[['amount','1000000'],['paymentOption','registered:shielded']]);
});

test('it refuses a destination that is not a parseable shielded address, or that asks for a memo, without paying',async()=>{
 paid.length=0;
 const wallet=fake(),c=ctx(wallet),NO_ADDRESS=/callback returned no shielded address/,NO_MEMO=/callback requires a memo/;
 const answers:Record<string,[object,RegExp]>={
  'an Arkade address':[{paymentDestination:ELSEWHERE},NO_ADDRESS],
  'the pool address':[{paymentDestination:POOL},NO_ADDRESS],
  'a bitcoin URI with no shielded parameter':[{paymentDestination:`bitcoin:${POOL}`},NO_ADDRESS],
  'nonsense':[{paymentDestination:'nonsense'},NO_ADDRESS],
  'an empty destination':[{paymentDestination:''},NO_ADDRESS],
  'trailing characters':[{paymentDestination:`${SHROL}x`},NO_ADDRESS],
  'no destination':[{},NO_ADDRESS],
  'a memo to attach':[{paymentDestination:SHROL,paymentDestinationTag:'order-17'},NO_MEMO],
  'an empty memo':[{paymentDestination:SHROL,paymentDestinationTag:''},NO_MEMO],
 };
 for(const [label,[fields,message]] of Object.entries(answers)){
  const service=lnurlService([SHIELDED_OPTION]);
  service.answer=()=>lnurlJson({status:'OK',paymentOption:'registered:shielded',...fields});
  const outcome=await shieldedRailOf(wallet,service).quote(req(ALICE,1000),c).catch((error:Error)=>error);
  if(!(outcome instanceof Error))await outcome.send();
  assert.deepEqual(paid,[],`${label}: nothing may reach wallet.pay`);
  assert.match(String(outcome),message,label);
 }
});

test('it refuses an answer for a different paymentOption than the one requested',async()=>{
 const wallet=fake(),c=ctx(wallet);
 const answers:[number,unknown][]=[
  [1000,{status:'OK',paymentOption:'arkade',paymentDestination:SHROL}],
  [1000,{status:'OK',paymentOption:'registered:other',paymentDestination:SHROL}],
  [21,{pr:INVOICE,paymentOption:'registered:shielded'}],
 ];
 for(const [amount,answer] of answers){
  const service=lnurlService([SHIELDED_OPTION]);
  service.answer=()=>lnurlJson(answer);
  await assert.rejects(shieldedRailOf(wallet,service).quote(req(ALICE,amount),c),/did not answer registered:shielded with a destination/,JSON.stringify(answer).slice(0,60));
 }
});

test('the router ranks lnurl-shielded above lnurl-arkade and the Lightning rails',()=>{
 const at=(id:string)=>SHIELDED_PRIORITY.indexOf(id);
 assert.ok(at('lnurl-shielded')>at('shielded-withdraw'),'listed, and after the bare-address rails');
 for(const lower of ['ark','ark-asset','lnurl-arkade','lightning','lnurl-lightning','onchain'])assert.ok(at('lnurl-shielded')<at(lower),lower);
});

test('available answers false, and never throws, when the address or the wallet fails',async()=>{
 const wallet=fake(),c=ctx(wallet),broken=fake({restore:async()=>{throw new Error('journal unreadable');}});
 const failures=[async()=>{throw new TypeError('network down');},async()=>lnurlJson({error:'Bad gateway'},502),async()=>lnurlJson({status:'ERROR',reason:'Unknown LN address'}),async()=>lnurlJson({tag:'withdrawRequest'}),async()=>new Response('<html>')];
 for(const fetchImpl of failures)assert.equal(await lnurlShieldedRail(wallet,createLnurlClient({fetchImpl})).available!(req(ALICE,1000),c),false);
 assert.equal(await shieldedRailOf(broken,lnurlService([SHIELDED_OPTION])).available!(req(ALICE,1000),ctx(broken)),false);
});

test('it is unavailable for assets, chosen coins and any amount that is not whole sats, and asks the service nothing',async()=>{
 const wallet=fake(),c=ctx(wallet),service=lnurlService([SHIELDED_OPTION]),rail=shieldedRailOf(wallet,service);
 const cases:Record<string,PaymentRequest>={
  'an asset request':{raw:ALICE,amount:1000,assets:[{assetId:ASSET,amount:9n}]},
  'a fractional amount':req(ALICE,1.5),
  'a sub-sat amount':req(ALICE,0.5),
  'no amount':req(ALICE),
  'a zero amount':req(ALICE,0),
  'a negative amount':req(ALICE,-1000),
  'an unsafe amount':req(ALICE,Number.MAX_SAFE_INTEGER+1),
  'chosen coins':{...req(ALICE,1000),selectedVtxos:[]} as never,
 };
 for(const [label,request] of Object.entries(cases)){
  assert.equal(await rail.available!(request,c),false,label);
  await assert.rejects(rail.quote(request,c),/whole number of sats/,label);
 }
 assert.deepEqual(service.urls,[]);
});

test('it is unavailable when the wallet cannot pay the amount privately, and available at exactly the limit',async()=>{
 const order:string[]=[],service=lnurlService([SHIELDED_OPTION]);
 const ask=(max:bigint)=>{
  const wallet=fake({max:()=>{order.push('max');return max;},restore:async()=>{order.push('restore');}});
  return shieldedRailOf(wallet,service).available!(req(ALICE,1000),ctx(wallet));
 };
 assert.equal(await ask(1000n),true,'exactly the limit');
 assert.deepEqual(order,['restore','max'],'recorded Lightning spends are restored before the limit is read');
 const asked=service.urls.length;
 assert.equal(await ask(999n),false);
 assert.equal(await ask(0n),false,'nothing spendable');
 assert.equal(service.urls.length,asked,'a payment the wallet cannot make is not asked about');
});

test('a failure of the shielded method hands over to Arkade, then Lightning, and a transient one does not',async t=>{
 const swaps={resolve:async()=>({eligible:1}) as never,markets:async()=>[],accept:async()=>{throw new Error('not accepted here');},onUpdate:()=>()=>{},
  quote:async()=>({id:'q',expiresAt:Math.floor(Date.now()/1000)+600,market:{kind:'card',key:'k'},take:{amount:21n},fee:{amount:1n},give:{amount:22n}}) as never};
 const service=lnurlService([SHIELDED_OPTION,ARKADE_OPTION,LIGHTNING_OPTION]);
 t.mock.method(globalThis,'fetch',service.fetchImpl);
 const wallet=fake(),routerOf=()=>{
  const router=new PaymentRouter({wallet,prefs:{priority:SHIELDED_PRIORITY}} as never);
  for(const rail of lightningRails(wallet,swaps))router.use(rail);
  return router;
 };
 const shielded=(reply:()=>Response)=>{service.answer=option=>option==='registered:shielded'?reply():lnurlJson(ANSWERS[option!]);};
 const route=(router:PaymentRouter,amount=1000)=>{service.urls.length=0;return router.route(req(ALICE,amount));};
 const asked=()=>callbacks(service).map(u=>u.searchParams.get('paymentOption'));

 const router=routerOf();
 assert.deepEqual((await router.options(req(ALICE,1000))).map(o=>o.railId),['lnurl-shielded','lnurl-arkade','lnurl-lightning']);
 assert.equal((await route(router)).railId,'lnurl-shielded');
 assert.deepEqual(asked(),['registered:shielded']);

 const refusals=[()=>lnurlJson({status:'ERROR',reason:'The shielded method is disabled'}),()=>lnurlJson({error:'Not found'},404),()=>lnurlJson({status:'OK',paymentOption:'registered:shielded',paymentDestination:'nonsense'}),
  ()=>lnurlJson({status:'OK',paymentOption:'registered:shielded',paymentDestination:SHROL,paymentDestinationTag:'order-17'})];
 for(const reply of refusals){
  shielded(reply);
  assert.equal((await route(router)).railId,'lnurl-arkade',String(reply));
  assert.deepEqual(asked(),['registered:shielded','arkade']);
 }
 service.options=[SHIELDED_OPTION,LIGHTNING_OPTION];
 shielded(refusals[0]!);
 assert.equal((await route(routerOf(),21)).railId,'lnurl-lightning','with no Arkade option, Lightning is next');
 assert.deepEqual(asked(),['registered:shielded','lightning']);

 service.options=[SHIELDED_OPTION,ARKADE_OPTION,LIGHTNING_OPTION];
 const transient:[()=>Response,RegExp][]=[
  [()=>{throw new TypeError('network down');},/Request failed/],
  [()=>lnurlJson({error:'Too many requests'},429),/Too many requests/],
  [()=>lnurlJson({error:'Bad gateway'},502),/Bad gateway/],
 ];
 for(const [reply,message] of transient){
  shielded(reply);
  await assert.rejects(route(routerOf()),message);
  assert.deepEqual(asked(),['registered:shielded'],'a blip or a rate limit is reported, not paid around');
 }
});

const LINK=`bitcoin:?shielded=${SHROL}&label=a@b.example`;
const lnurlSwaps=()=>({resolve:async()=>({eligible:1}) as never,markets:async()=>[],accept:async()=>{throw new Error('not accepted here');},onUpdate:()=>()=>{},
 quote:async()=>({id:'q',expiresAt:Math.floor(Date.now()/1000)+600,market:{kind:'card',key:'k'},take:{amount:21n},fee:{amount:1n},give:{amount:22n}}) as never});
const matching=(rails:PaymentRail[],request:PaymentRequest,c:never)=>rails.filter(rail=>rail.match(request,c)).map(rail=>rail.id);
const routerWith=(wallet:ShieldedWallet,rails:PaymentRail[])=>{
 const router=new PaymentRouter({wallet,prefs:{priority:SHIELDED_PRIORITY}} as never).use(shieldedRail(wallet));
 for(const rail of rails)router.use(rail);
 return router;
};

for(const pause of ['lookup','refusal'] as const)test(`discarding a review during a Lightning address ${pause} prevents further callbacks`,async()=>{
 const service=lnurlService([SHIELDED_OPTION,ARKADE_OPTION,LIGHTNING_OPTION]),wallet=fake();
 const answer=service.answer;
 if(pause==='refusal')service.answer=option=>option===SHIELDED_OPTION.id?lnurlJson({status:'ERROR',reason:'Disabled'}):answer(option);
 let release!:()=>void,active=true;
 const gate=new Promise<void>(resolve=>{release=resolve;});
 const fetcher=async(input:string|URL)=>{
  const reply=await service.fetchImpl(input);
  if(service.urls.length===(pause==='lookup'?1:2))await gate;
  return reply;
 };
 Object.assign(wallet,{swaps:lnurlSwaps(),lnurlFetch:fetcher});
 const router=ShieldedWallet.prototype.router.call(wallet,()=>{if(!active)throw new Error('Review cancelled');});
 const result=router.route(req(ALICE,1000)).then(q=>q.railId,()=>undefined);
 await new Promise(resolve=>setImmediate(resolve));
 const before=service.urls.slice();active=false;release();
 const quoted=await result;
 assert.equal(before.length,pause==='lookup'?1:2);
 assert.deepEqual(service.urls,before,'no amount callback or public fallback after cancellation');
 assert.equal(quoted,undefined);
});

for(const [rail,raw] of [['lightning',INVOICE],['onchain-swap','tb1pqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0slua5fd']] as const)
test(`discarding the ${rail} review during reservation checks skips the solver request`,async()=>{
 let active=true,requests=0;
 const wallet=fake({restore:async()=>{active=false;}});
 const swaps={...lnurlSwaps(),quote:async()=>{requests++;throw new Error('Unexpected quote');}};
 Object.assign(wallet,{swaps});
 const router=ShieldedWallet.prototype.router.call(wallet,()=>{if(!active)throw new Error('Review cancelled');});
 const options=await router.options(req(raw,1000));
 const option=options.find(o=>o.railId===rail);assert.ok(option);
 assert.equal(active,true);
 await assert.rejects(option.quote(),/Review cancelled/);
 assert.equal(requests,0);
});

test('a Bitcoin link the pool pays itself asks the swap registry nothing',async()=>{
 let reads=0;const wallet=fake();
 Object.assign(wallet,{swaps:{...lnurlSwaps(),markets:async()=>{reads++;return [];}}});
 const router=ShieldedWallet.prototype.router.call(wallet);
 const link=`bitcoin:tb1pqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0slua5fd?shielded=${SHROL}`;
 assert.deepEqual([(await router.route(req(link,2000))).railId,reads],['shielded',0]);
 assert.deepEqual([(await router.route(req(`bitcoin:tb1pqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0slua5fd?ark=${ELSEWHERE}`,2000))).railId,reads],['shielded-withdraw',0]);
});

test('one review shares the Lightning address lookup across all rails but each quote gets a new callback',async()=>{
 const service=lnurlService([SHIELDED_OPTION,ARKADE_OPTION,LIGHTNING_OPTION]),wallet=fake();
 const router=routerWith(wallet,lightningRails(wallet,lnurlSwaps(),service.fetchImpl as typeof fetch));
 const payment=req(' '+ALICE+' ',1000);
 const [first,second]=await Promise.all([router.options(payment),router.options(payment)]);
 for(const rails of [first,second])assert.deepEqual(rails.map(o=>o.railId),['lnurl-shielded','lnurl-arkade','lnurl-lightning']);
 assert.equal(service.urls.length,2,'two independent reviews, even with the same router and request');
 for(const option of [first[0]!,first[0]!,second[0]!])assert.equal((await option.quote()).railId,'lnurl-shielded');
 assert.deepEqual(callbacks(service).map(url=>url.searchParams.get('paymentOption')),Array(3).fill('registered:shielded'));
 assert.equal(service.urls.length,5,'two lookups and three callbacks');
});

test('a failed Lightning address lookup stays within one review and the next review can retry',async()=>{
 const service=lnurlService([SHIELDED_OPTION,ARKADE_OPTION,LIGHTNING_OPTION]),wallet=fake();
 let reads=0;
 const fetcher=async(input:string|URL)=>{
  if(++reads===1)throw new TypeError('network down');
  return service.fetchImpl(input);
 };
 const router=routerWith(wallet,lightningRails(wallet,lnurlSwaps(),fetcher as typeof fetch)),payment=req(ALICE,1000);
 assert.deepEqual(await router.options(payment),[]);
 assert.equal(reads,1);assert.deepEqual(service.urls,[]);
 assert.equal((await router.route(payment)).railId,'lnurl-shielded');
 assert.equal(reads,3);assert.equal(callbacks(service).length,1);
});

test('an old Lightning address selection refreshes the advertised methods before quoting',async t=>{
 t.mock.timers.enable({apis:['Date'],now:1_000_000});
 const service=lnurlService([SHIELDED_OPTION]),wallet=fake();
 const router=routerWith(wallet,lightningRails(wallet,lnurlSwaps(),service.fetchImpl as typeof fetch));
 const [option]=await router.options(req(ALICE,1000));
 assert.equal(option?.railId,'lnurl-shielded');
 service.options=[];t.mock.timers.tick(30_000);
 await assert.rejects(option!.quote(),/advertises no shielded method/);
 assert.equal(service.urls.length,2);assert.deepEqual(callbacks(service),[]);
});

test('no Lightning-address rail claims a payment link, so none is resolved at a label\'s own domain',async t=>{
 const service=lnurlService([SHIELDED_OPTION,ARKADE_OPTION,LIGHTNING_OPTION]);
 t.mock.method(globalThis,'fetch',service.fetchImpl);
 const wallet=fake(),c=ctx(wallet),rails=lightningRails(wallet,lnurlSwaps()),request=req(LINK,1000);
 assert.deepEqual(matching(rails,request,c),[],'isLnurl matches a whole URI whenever a parameter holds an @');
 const router=routerWith(wallet,rails);
 assert.deepEqual((await router.options(request)).map(o=>o.railId),['shielded']);
 assert.equal((await router.route(request)).railId,'shielded');
 assert.deepEqual(service.urls,[],'the link and its shielded address reached no host');
 for(const raw of [ALICE,`lightning:${ALICE}`,`LIGHTNING:${ALICE}`,'LNURL1DP68GURN8GHJ7'])
  assert.deepEqual(matching(rails,req(raw,1000),c),['lnurl-arkade','lnurl-lightning','lnurl-shielded'],raw);
 for(const raw of [LINK.toUpperCase(),`arkade:?shielded=${SHROL}&label=a@b.example`,`lightning:${LINK}`,`lightning:${LINK}`.toUpperCase(),`lightning:arkade:?shielded=${SHROL}&label=a@b.example`,'lightning:LNURL1DP68GURN8GHJ7',INVOICE])
  assert.deepEqual(matching(rails,req(raw,1000),c).filter(id=>id.startsWith('lnurl-')),[],raw);
});

test('sealed, lnurl-foreign does not claim a payment link whose shielded leg is payable',async()=>{
 const service=lnurlService([SHIELDED_OPTION,ARKADE_OPTION,LIGHTNING_OPTION]);
 const wallet=fake(),c=ctx(wallet),request=req(LINK,1000);
 const rails=lightningRails(wallet,lnurlSwaps(),markSealedFetch(service.fetchImpl as unknown as typeof fetch));
 assert.ok(rails.some(rail=>rail.id==='lnurl-foreign'),'the refusing rail is registered');
 assert.deepEqual(matching(rails,request,c),[]);
 assert.equal((await routerWith(wallet,rails).route(request)).railId,'shielded');
 assert.deepEqual(service.urls,[]);
});

const BTC='tb1qmt3ue2senlg6ddgmr76hwsk0rdvdk4rgeaen7l';
const YOUNG_FEE={intentFee:{offchainInput:"inputType == 'vtxo' && now() - birth < 86400.0 ? amount * 0.002 : 0.0"},txFeeRate:'0'};
const exitWallet=(o:{covers:boolean;arkade?:number[];privately?:boolean;held?:number;heldTotal?:number;checked?:boolean})=>{
 const exits:{sats:number;title:string;dest:{to:string;sats:number}}[]=[],filters:unknown[]=[],settled:unknown[]=[],payout={txid:'cd'.repeat(32),vout:1,value:20_041,createdAt:new Date(),isSwept:false};
 const view={getAddress:async()=>ELSEWHERE,settle:async(params:unknown)=>{settled.push(params);return 'ef'.repeat(32);}};
 const note=(value:number)=>({count:value?1:0,largest:BigInt(value),topThree:BigInt(value),total:BigInt(value)});
 const wallet={canWithdraw:()=>o.covers,canExitPrivately:()=>o.privately??true,assertBatchSwaps:()=>{},assertChecked:()=>{if(o.checked===false)throw new Error(UNCHECKED_NOTES);},
  noteSummary:()=>({free:note(0),all:{...note(o.held??0),total:BigInt(o.heldTotal??o.held??0)}}),
  getSpendableVtxos:async(filter:unknown)=>{filters.push(filter);return (o.arkade??[]).map(value=>({value}));},
  exitFromPool:(sats:number,title:string,exit:(coin:unknown,view:unknown)=>Promise<unknown>,dest:{to:string;sats:number})=>{exits.push({sats,title,dest});return exit(payout,view);}} as unknown as ShieldedWallet;
 return {wallet,exits,filters,payout,view,settled};
};

test('an on-chain send one pool note covers leaves the pool as a coin that nets the exit exactly, and only that coin exits',async()=>{
 const {wallet,exits,payout,settled}=exitWallet({covers:true}),funding:unknown[]=[];
 const ark={wallet:{getAddress:async()=>POOL,settle:async(params:unknown)=>{funding.push(params);return 'ab'.repeat(32);}}} as never;
 const quote=await poolFundedExit(wallet,onchainRail({feeInfo:async()=>YOUNG_FEE}),async()=>YOUNG_FEE).quote(req(BTC,20_000),ark);
 assert.deepEqual([quote.railId,quote.amount,quote.fee,quote.total],['shielded-exit',20_000,41,20_041]);
 assert.equal((await (await quote.send()).settled()).txid,'ef'.repeat(32));
 assert.deepEqual(exits,[{sats:20_041,title:'Sending 20,000 sats on-chain',dest:{to:BTC,sats:20_000}}],'the exit is told the address and the amount the batch swap pays');
 assert.deepEqual(settled,[{inputs:[payout],outputs:[{address:BTC,amount:20_000n}]}],'no change output returns to the Arkade address');
 assert.deepEqual(funding,[],'the offboard settles through the payout key, never the funding wallet');
 const free={intentFee:{},txFeeRate:'0'},plain=await poolFundedExit(wallet,onchainRail({feeInfo:async()=>free}),async()=>free).quote(req(BTC,20_000),ark);
 assert.deepEqual([plain.fee,plain.total],[0,20_000]);
});

test('a pool-funded exit is refused at quote time when no fresh payout key is available',async()=>{
 const {wallet,exits}=exitWallet({covers:true,privately:false}),ark={wallet:{getAddress:async()=>POOL}} as never;
 await assert.rejects(poolFundedExit(wallet,onchainRail({feeInfo:async()=>YOUNG_FEE}),async()=>YOUNG_FEE).quote(req(BTC,20_000),ark),
  /needs the recoverable companion wallet/);
 assert.deepEqual(exits,[],'the pool is never asked to pay the funding address instead');
});

test('an on-chain send no single pool note covers falls back to the Arkade balance, and is refused at quote when that cannot pay it',async()=>{
 const base=onchainRail({feeInfo:async()=>YOUNG_FEE}),ark={wallet:{}} as never;
 const rich=exitWallet({covers:false,arkade:[15_000,6_000]}),quote=await poolFundedExit(rich.wallet,base,async()=>YOUNG_FEE).quote(req(BTC,20_000),ark);
 assert.deepEqual([quote.railId,quote.total,rich.exits],['onchain',20_000,[]]);
 assert.deepEqual(rich.filters,[{withRecoverable:true,withUnrolled:false,genericallySpendableOnly:true}],'the coins the SDK exit itself would spend');
 const poor=exitWallet({covers:false,arkade:[500]});
 await assert.rejects(poolFundedExit(poor.wallet,base,async()=>YOUNG_FEE).quote(req(BTC,20_000),ark),/No single unreserved pool note covers the 20,041 sats this exit needs, and your Arkade balance holds only 500 sats/);
 const exit=(o:Parameters<typeof exitWallet>[0],amount:number)=>poolFundedExit(exitWallet(o).wallet,base,async()=>YOUNG_FEE).quote(req(BTC,amount),ark);
 await assert.rejects(exit({covers:false,arkade:[100]},329),{message:POOL_FLOOR_LINE},'below the pool minimum, not a missing note');
 await assert.rejects(exit({covers:false,arkade:[500],checked:false},20_000),{message:UNCHECKED_NOTES},'the pool has not checked this wallet, and its Arkade balance cannot pay either');
 await assert.rejects(exit({covers:false,arkade:[500],held:20_041},20_000),{message:HELD_NOTES},'a note that would cover it is held by an earlier payment');
 const shortOfFee=/No single unreserved pool note covers the 20,041 sats this exit needs/;
 await assert.rejects(exit({covers:false,arkade:[500],held:20_020},20_000),shortOfFee,'a held note short of the operator fee would not cover this exit');
 await assert.rejects(exit({covers:false,arkade:[500],held:10_000,heldTotal:40_000},20_000),shortOfFee,'nor would several held notes, which no payment joins');
});

test('the Send form classes the destination sendTarget leaves in the router\'s order, so a unified link above the private limit is an Arkade payment',()=>{
 const unified=`bitcoin:${BTC}?ark=${ELSEWHERE}&shielded=${SHROL}&lightning=${INVOICE}`,TAPROOT='tb1pqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0slua5fd';
 assert.deepEqual(['',SHROL,unified,ELSEWHERE,`bitcoin:${BTC}?ark=${ELSEWHERE}&lightning=${INVOICE}`,INVOICE,`lightning:${INVOICE}`,`bitcoin:${BTC}?lightning=${INVOICE}`,BTC,ALICE].map(raw=>sendKind(raw)),
  ['private','private','private','arkade','arkade','invoice','invoice','invoice','bitcoin','lnaddress']);
 // The address rails' own exception: a link holding an '@' is paid by the leg it names, never resolved at that parameter's domain.
 assert.deepEqual([` ${ALICE} `,`lightning:${ALICE}`,ALICE.toUpperCase(),`bitcoin:${BTC}?lightning=${ALICE}`,`bitcoin:?lightning=${ALICE}`].map(raw=>sendKind(raw)),
  ['lnaddress','lnaddress','lnaddress','bitcoin','other']);
 assert.deepEqual([TAPROOT,TAPROOT.toUpperCase(),`bitcoin:${TAPROOT}?amount=0.0001`,`bitcoin:${TAPROOT}?ark=${ELSEWHERE}`,`bitcoin:${TAPROOT}?shielded=${SHROL}`].map(raw=>sendKind(raw)),['swap','swap','swap','arkade','private'],'a swap pays a Taproot address');
 assert.deepEqual([5000n,5001n].map(amount=>sendKind(sendTarget(undefined,unified,amount,5000n))),['private','arkade']);
 assert.deepEqual([SHROL,ELSEWHERE,INVOICE,BTC,TAPROOT].map(raw=>sendKind(raw,true)),['private','arkade','other','other','other'],'an asset leaves the pool only to an Arkade address');
 // The swap note asks the class, not bitcoinTarget: each of these carries a Taproot address that nothing asks a solver about.
 for(const raw of [`bitcoin:${TAPROOT}?ark=${ELSEWHERE}`,`bitcoin:${TAPROOT}?shielded=${SHROL}`])assert.ok(bitcoinTarget(raw)&&sendKind(raw)!=='swap',raw);
 assert.ok(bitcoinTarget(TAPROOT)&&sendKind(TAPROOT,true)==='other');
});
