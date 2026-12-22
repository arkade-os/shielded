import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ArkAddress,PaymentRouter,SingleKey,makeHandle,type PaymentRail,type PaymentRequest,type RouteQuote} from '@arkade-os/sdk';
import {AmbiguousDestination,createSwapClient,type SwapRailClient} from '@arkade-os/swap';
import {decodeBolt11} from '@arkade-os/swap/advanced';
import {bech32} from '@scure/base';
import {FOREIGN_LNURL,LNURL_BASE,lightningRails,poolFunded} from '../src/shielded/lightning.ts';
import {markSealedFetch} from '../src/shielded/network-privacy.ts';
import {DUST} from '../src/shielded/pool.ts';
import {NoteShortfall,SHIELDED_PRIORITY,shieldedRail,shieldedWithdrawRail} from '../src/shielded/rails.ts';
import type {ShieldedWallet} from '../src/shielded/wallet.ts';

const INVOICE='lntbs210n1p4dpvmxpp58d4nqkxz5htt4ctfhyvfqnx0947fyp4uvdyg3g9j6xhahn2dytrqdqqcqzzsxqyz5vqsp5nxkcjl99y7h0uyp34xwgw6cldflucq8r7ssk06vylsjld60lfzps9qxpqysgqrf3yfzavh34pu5t8ee9perqp35z6534k6q3m5v5xckdrm4l869yrxrm4pxslwvqtzql96m69hq7sxwptw5fry9u8h3twyrdenungqxcqafud53';
const POOL='tark1qqcpq7yq3e8hhsx6ml3fud93m7827qggaurtzu3zwsr4a0qs0gf84ckejct66mcfz88xtqfr9pxprckm7tkha23m0d0tnqzpw0r8gqtwfz8ete';
const decoded=ArkAddress.decode(POOL),PAYEE=new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(7),decoded.hrp).encode();
const BTC='tb1qmt3ue2senlg6ddgmr76hwsk0rdvdk4rgeaen7l';
const handle=()=>makeHandle('lightning',async emit=>{const result={railId:'lightning',txid:'ab'.repeat(32)};emit({status:'settled',result});return result;});

function fakeWallet(o:{arkade:number;canWithdraw?:boolean}){
 const topUps:{need:number;title:string}[]=[],checked:bigint[]=[];
 const wallet={
  poolAddress:POOL,
  assertChecked:()=>{},
  restoreLightningSpends:async()=>{},
  arkadeSats:async()=>o.arkade,
  canWithdraw:(amount:bigint)=>{checked.push(amount);return o.canWithdraw??true;},
  exitFromPool:(need:number,title:string,pay:()=>Promise<unknown>)=>{topUps.push({need,title});return pay();},
 } as unknown as ShieldedWallet;
 return {wallet,topUps,checked};
}
const later=()=>Math.floor(Date.now()/1000)+600;
function fakeRail(quotes:{total:number;send:()=>ReturnType<typeof handle>;expiresAt?:number}[]){
 let quoted=0;const sent:number[]=[];
 const rail:PaymentRail={id:'lightning',match:()=>true,available:async()=>true,
  quote:async()=>{const i=Math.min(quoted++,quotes.length-1),q=quotes[i]!;
   return {railId:'lightning',amount:q.total-3,fee:3,total:q.total,meta:{expiresAt:q.expiresAt??later()},send:async()=>{sent.push(i);return q.send();}} as RouteQuote;}};
 return {rail,quoted:()=>quoted,sent};
}
const req=(raw:string,amount?:number):PaymentRequest=>({raw,...(amount!==undefined?{amount}:{})});

test('a Lightning payment uses the full pool amount even when the ordinary Arkade wallet is rich',async()=>{
 const {wallet,topUps}=fakeWallet({arkade:5000}),inner=fakeRail([{total:1003,send:handle}]);
 await (await (await poolFunded(wallet,inner.rail).quote(req(INVOICE),{} as never)).send()).settled();
 assert.deepEqual([topUps,inner.sent],[[],[0]]);
});

test('the full Lightning cost must fit one pool note, without topping up an ordinary wallet',async()=>{
 const rich=fakeWallet({arkade:900}),quote=await poolFunded(rich.wallet,fakeRail([{total:1003,send:handle}]).rail).quote(req(INVOICE),{} as never);
 assert.deepEqual(rich.checked,[1003n]);
 await (await quote.send()).settled();
 assert.deepEqual(rich.topUps,[]);
 const poor=fakeWallet({arkade:50_000,canWithdraw:false});
 await assert.rejects(poolFunded(poor.wallet,fakeRail([{total:5003,send:handle}]).rail).quote(req(INVOICE),{} as never),/No single unreserved pool note covers the 5,003 sats/);
});

test('an expired quote refuses payment without silently requesting another remote quote',async()=>{
 const {wallet}=fakeWallet({arkade:0}),past=Math.floor(Date.now()/1000)-1;
 const fresh=fakeRail([{total:1003,send:handle},{total:1003,send:handle}]);
 await (await (await poolFunded(wallet,fresh.rail).quote(req(INVOICE),{} as never)).send()).settled();
 assert.deepEqual([fresh.quoted(),fresh.sent],[1,[0]],'a live quote is sent as it is');
 const stale=fakeRail([{total:1003,send:handle,expiresAt:past},{total:1003,send:handle}]);
 await assert.rejects((await poolFunded(wallet,stale.rail).quote(req(INVOICE),{} as never)).send(),/quote expired/);
 assert.deepEqual([stale.quoted(),stale.sent],[1,[]]);
});

test('a locally impossible explicit amount is refused before any quote disclosure',async()=>{
 const {wallet}=fakeWallet({arkade:50_000,canWithdraw:false}),remote=fakeRail([{total:1003,send:handle}]);
 await assert.rejects(poolFunded(wallet,remote.rail).quote(req(INVOICE,1000),{} as never),/No single unreserved pool note/);
 assert.equal(remote.quoted(),0);
});

test('a Lightning payment under 330 sats is refused as below the pool floor, not as a missing note',async()=>{
 const {wallet}=fakeWallet({arkade:0}),floored={...wallet,canWithdraw:(amount:bigint)=>amount>=330n} as ShieldedWallet,remote=fakeRail([{total:103,send:handle}]);
 await assert.rejects(poolFunded(floored,remote.rail).quote(req(INVOICE,100),{} as never),{message:'Lightning payments from the pool start at 330 sats.'});
 assert.equal(remote.quoted(),0);
 await assert.rejects(poolFunded(floored,remote.rail).quote(req(INVOICE),{} as never),{message:'Lightning payments from the pool start at 330 sats.'});
});

test('a note-shortfall refusal reaches the form with its total, for the Lightning rail too',async()=>{
 const {wallet}=fakeWallet({arkade:0});
 const rail:PaymentRail={id:'lightning',match:()=>true,available:async()=>true,quote:async()=>{throw new NoteShortfall(50_625,50_000);}};
 await assert.rejects(poolFunded(wallet,rail).quote(req(INVOICE,50_000),{} as never),(error:unknown)=>{
  assert.ok(error instanceof NoteShortfall);
  assert.deepEqual([error.total,error.message],[50_625,'This payment needs 50,625 sats with its fee. Your largest free note holds 50,000 sats.']);
  return true;
 });
});

test('a Lightning address whose Arkade destination the pool cannot pay hands over to its Lightning option',async t=>{
 const foreign=new ArkAddress(await SingleKey.fromPrivateKey(new Uint8Array(32).fill(5)).xOnlyPublicKey(),new Uint8Array(32).fill(7),decoded.hrp).encode();
 let offline=false;
 t.mock.method(globalThis,'fetch',async(url:string|URL)=>{
  const u=new URL(String(url));
  if(offline&&u.searchParams.get('paymentOption')==='arkade')throw new TypeError('network down');
  const body=u.pathname.endsWith('/alice')?{tag:'payRequest',callback:'https://pay.example/cb',minSendable:1000,maxSendable:100_000_000,metadata:'[["text/plain","alice"]]',
   paymentOptions:[{id:'arkade',type:'arkade'},{id:'lightning',type:'lightning'}]}
   :u.searchParams.get('paymentOption')==='arkade'?{status:'OK',paymentOption:'arkade',paymentDestination:foreign}:{pr:INVOICE,routes:[]};
  return new Response(JSON.stringify(body),{headers:{'content-type':'application/json'}});
 });
 const calls:string[]=[],swaps={resolve:async()=>({eligible:1}) as never,markets:async()=>[],accept:async()=>{calls.push('accept');throw new Error('not accepted here');},onUpdate:()=>()=>{},
  recordLightning:async(quoteId:string,lightning:string)=>{calls.push(`${quoteId} pays ${lightning}`);},
  quote:async()=>({id:'q',expiresAt:Math.floor(Date.now()/1000)+600,market:{kind:'card',key:'k'},take:{amount:21n},fee:{amount:1n},give:{amount:22n}}) as never};
 const {wallet}=fakeWallet({arkade:0}),router=new PaymentRouter({wallet,prefs:{priority:SHIELDED_PRIORITY}} as never);
 for(const rail of lightningRails(wallet,swaps))router.use(rail);
 const quote=await router.route(req(' alice@pay.example ',21));
 assert.deepEqual([quote.railId,quote.total],['lnurl-lightning',22],'another operator\'s Arkade address is never paid from the pool');
 await assert.rejects((await quote.send()).settled(),/not accepted here/);
 assert.deepEqual(calls,['q pays alice@pay.example','accept'],'the swap learns which address it pays before it is accepted');
 offline=true;
 await assert.rejects(router.route(req('alice@pay.example',21)),/Request failed/,'a network blip is reported, not paid around with a swap fee');
});

test('the wallet router sends an invoice to lightning, and a Lightning address to its Arkade option before Lightning',async t=>{
 let warmed=0;
 const swaps={resolve:async()=>{if(!warmed)throw new Error('nothing is cached');return {eligible:1} as never;},markets:async()=>{warmed++;return [];},
  quote:async()=>{throw new Error('not quoted here');},accept:async()=>{throw new Error('not accepted here');},onUpdate:()=>()=>{}} satisfies SwapRailClient&{markets:unknown};
 t.mock.method(globalThis,'fetch',async(url:string|URL)=>{
  assert.equal(String(url),'https://pay.example/.well-known/lnurlp/alice');
  return new Response(JSON.stringify({tag:'payRequest',callback:'https://pay.example/cb',minSendable:1000,maxSendable:100_000_000,metadata:'[["text/plain","alice"]]',
   paymentOptions:[{id:'arkade',type:'arkade'},{id:'lightning',type:'lightning'}]}),{headers:{'content-type':'application/json'}});
 });
 const routerOf=(canWithdraw:boolean)=>{
  const {wallet}=fakeWallet({arkade:0,canWithdraw}),router=new PaymentRouter({wallet,prefs:{priority:SHIELDED_PRIORITY}} as never)
   .use(shieldedRail(wallet)).use(shieldedWithdrawRail(wallet));
  for(const rail of lightningRails(wallet,swaps))router.use(rail);
  return router;
 };
 const router=routerOf(true);
 assert.deepEqual((await router.options(req(INVOICE))).map(o=>o.railId),['lightning'],'the registry is fetched before the offline resolve');
 assert.deepEqual((await router.options(req('alice@pay.example',2000))).map(o=>o.railId),['lnurl-arkade','lnurl-lightning']);
 assert.deepEqual((await router.options(req(PAYEE,2000))).map(o=>o.railId),['shielded-withdraw'],'an Arkade address still leaves the pool directly');
 assert.deepEqual((await routerOf(false).options(req('alice@pay.example',2000))).map(o=>o.railId),['lnurl-lightning'],'a pool that cannot pay it whole leaves the Lightning option first');
});

test('no Lightning address service is asked about an asset, and no address rail offers to pay one',async()=>{
 const asked:string[]=[];
 const fetcher=(async(url:string|URL)=>{asked.push(String(url));return new Response(JSON.stringify({tag:'payRequest',callback:'https://pay.example/cb',minSendable:1000,maxSendable:100_000_000,metadata:'[["text/plain","alice"]]',
  paymentOptions:[{id:'arkade',type:'arkade'},{id:'lightning',type:'lightning'}]}),{headers:{'content-type':'application/json'}});}) as unknown as typeof fetch;
 const swaps={resolve:async()=>({eligible:1}) as never,markets:async()=>[],quote:async()=>{throw new Error('not quoted here');},accept:async()=>{throw new Error('not accepted here');},onUpdate:()=>()=>{}};
 const {wallet}=fakeWallet({arkade:0}),router=new PaymentRouter({wallet,prefs:{priority:SHIELDED_PRIORITY}} as never);
 for(const rail of lightningRails(wallet,swaps,fetcher))router.use(rail);
 const assets=[{assetId:'1e291e28'.padEnd(64,'0')+'0000',amount:7n}];
 assert.deepEqual((await router.options({raw:'alice@pay.example',amount:330,assets})).map(o=>o.railId),[]);
 assert.equal(asked.length,0,'nothing was resolved for the asset');
 assert.deepEqual((await router.options(req('alice@pay.example',2000))).map(o=>o.railId),['lnurl-arkade','lnurl-lightning'],'the same address without an asset still routes');
});

test('a refused invoice says why, without echoing the invoice, while a link with an on-chain leg still pays on-chain',async()=>{
 const refused=(to:string)=>new AmbiguousDestination(to,'lightning: the invoice expired 30s ago');
 const swaps={resolve:async(input:{to:string})=>{throw refused(input.to);},markets:async()=>[],quote:async(input:{to:string})=>{throw refused(input.to);},accept:async()=>{throw new Error('not accepted here');},onUpdate:()=>()=>{}};
 const {wallet}=fakeWallet({arkade:0}),router=new PaymentRouter({wallet,prefs:{priority:SHIELDED_PRIORITY}} as never);
 router.use({id:'onchain',match:req=>/^bitcoin:tb1/.test(req.raw),available:async()=>true,quote:async()=>({railId:'onchain',amount:1000,fee:0,total:1000,send:async()=>handle()})});
 for(const rail of lightningRails(wallet,swaps as never))router.use(rail);
 const error=await router.route(req(INVOICE)).then(()=>undefined,(e:Error)=>e);
 assert.equal(error?.message,'This Lightning invoice cannot be paid: the invoice expired 30s ago.');
 assert.ok(!error.message.includes(INVOICE));
 assert.equal((await router.route(req(`bitcoin:${BTC}?amount=0.00001&lightning=${INVOICE}`))).railId,'onchain');
});

test('through the real swap library, a mistyped invoice is refused without any part of it, and a readable reason is kept',async t=>{
 t.mock.method(globalThis,'fetch',async()=>{throw new Error('offline');});
 const swaps=createSwapClient({wallet:{getOperatorInfo:async()=>({network:'mutinynet',signerPubkey:'02'+'11'.repeat(32),unilateralExitDelay:'512',dust:330n,deprecatedSigners:[]})} as never,policy:{drive:'readonly'}});
 const {wallet}=fakeWallet({arkade:0}),router=new PaymentRouter({wallet,prefs:{priority:SHIELDED_PRIORITY}} as never);
 for(const rail of lightningRails(wallet,swaps))router.use(rail);
 const refusal=(raw:string)=>router.route(req(raw)).then(()=>'',(e:Error)=>e.message);
 try{
  for(const raw of [INVOICE.slice(0,-3),INVOICE.slice(0,-1)+(INVOICE.endsWith('q')?'p':'q')]){
   const message=await refusal(raw);
   assert.equal(message,'This Lightning invoice cannot be paid. Check that all of it was copied.');
   for(let i=0;i+12<=raw.length;i+=6)assert.ok(!message.includes(raw.slice(i,i+12)),message);
  }
  assert.match(await refusal(INVOICE),/^This Lightning invoice cannot be paid: the invoice expired \d+s ago\.$/);
  assert.equal(await refusal('lnbc'+INVOICE.slice(5)),'This Lightning invoice cannot be paid: this is a bitcoin invoice and the wallet is on mutinynet.');
  t.mock.timers.enable({apis:['Date'],now:(decodeBolt11(INVOICE).expiresAt-100)*1000});
  assert.equal(await refusal(bech32.encode('lntbs',bech32.decode(INVOICE as `${string}1${string}`,2000).words,2000)),'This Lightning invoice cannot be paid: the invoice names no amount, and a send route needs one.');
 }finally{await swaps[Symbol.asyncDispose]();}
});

test('a Lightning address paid on its Arkade option records the address with the pool withdrawal',async t=>{
 t.mock.method(globalThis,'fetch',async(url:string|URL)=>new Response(JSON.stringify(new URL(String(url)).pathname.endsWith('/alice')?{tag:'payRequest',callback:'https://pay.example/cb',minSendable:1000,maxSendable:100_000_000,metadata:'[["text/plain","alice"]]',
  paymentOptions:[{id:'arkade',type:'arkade'},{id:'lightning',type:'lightning'}]}:{status:'OK',paymentOption:'arkade',paymentDestination:PAYEE}),{headers:{'content-type':'application/json'}}));
 const swaps={resolve:async()=>({eligible:1}) as never,markets:async()=>[],quote:async()=>{throw new Error('not quoted here');},accept:async()=>{throw new Error('not accepted here');},onUpdate:()=>()=>{}};
 const {wallet}=fakeWallet({arkade:0}),withdrawn:unknown[]=[],router=new PaymentRouter({wallet,prefs:{priority:SHIELDED_PRIORITY}} as never);
 Object.assign(wallet,{withdraw:async(...args:unknown[])=>{withdrawn.push(args);return handle();}});
 for(const rail of lightningRails(wallet,swaps))router.use(rail);
 const quote=await router.route(req(' alice@pay.example ',2000));
 await (await quote.send()).settled();
 assert.deepEqual([quote.railId,withdrawn],['lnurl-arkade',[[PAYEE,2000n,{record:{to:PAYEE,lightning:'alice@pay.example'}}]]]);
});

test('a Lightning address no single note can pay is refused before the service is asked for an invoice, with its total',async t=>{
 const asked:string[]=[];
 t.mock.method(globalThis,'fetch',async(url:string|URL)=>{asked.push(String(url));return new Response(JSON.stringify({tag:'payRequest',callback:'https://pay.example/cb',minSendable:1000,maxSendable:100_000_000,metadata:'[["text/plain","alice"]]',
  paymentOptions:[{id:'lightning',type:'lightning'}]}),{headers:{'content-type':'application/json'}});});
 const swaps={resolve:async()=>({eligible:1}) as never,markets:async()=>[],quote:async()=>{throw new Error('not quoted here');},accept:async()=>{throw new Error('not accepted here');},onUpdate:()=>()=>{}};
 const {wallet}=fakeWallet({arkade:0,canWithdraw:false});
 Object.assign(wallet,{noteSummary:()=>({free:{count:3,largest:10_000n,topThree:30_000n,total:30_000n},all:{count:3,largest:10_000n,topThree:30_000n,total:30_000n}})});
 const router=new PaymentRouter({wallet,prefs:{priority:SHIELDED_PRIORITY}} as never);
 for(const rail of lightningRails(wallet,swaps))router.use(rail);
 await assert.rejects(router.route(req('alice@pay.example',25_000)),(error:unknown)=>{
  assert.ok(error instanceof NoteShortfall);
  assert.deepEqual([error.total,error.message],[25_000,'This payment needs more than 25,000 sats with its fee. Your largest free note holds 10,000 sats.']);
  return true;
 });
 assert.deepEqual(asked,['https://pay.example/.well-known/lnurlp/alice'],'the lookup happened, the callback with the amount did not');
 await assert.rejects(router.route(req('alice@pay.example',329)),{message:`Lightning payments from the pool start at ${DUST} sats.`},'below the pool minimum the note is not the reason');
});

test('sealed, a Lightning address at another service is refused before any request, while invoices and its own service\'s addresses still route',async()=>{
 const asked:string[]=[],own=`alice@${new URL(LNURL_BASE).host}`;
 const sealed=markSealedFetch((async(url:string|URL)=>{asked.push(String(url));return new Response(JSON.stringify({tag:'payRequest',callback:LNURL_BASE+'/.well-known/lnurlp/alice/callback',minSendable:1000,maxSendable:100_000_000,metadata:'[["text/plain","alice"]]',
  paymentOptions:[{id:'arkade',type:'arkade'},{id:'lightning',type:'lightning'}]}),{headers:{'content-type':'application/json'}});}) as unknown as typeof fetch);
 const swaps={resolve:async()=>({eligible:1}) as never,markets:async()=>[],accept:async()=>{throw new Error('not accepted here');},onUpdate:()=>()=>{},
  quote:async()=>({id:'q',expiresAt:Math.floor(Date.now()/1000)+600,market:{kind:'card',key:'k'},take:{amount:21n},fee:{amount:1n},give:{amount:22n}}) as never};
 const {wallet}=fakeWallet({arkade:0}),router=new PaymentRouter({wallet,prefs:{priority:SHIELDED_PRIORITY}} as never);
 for(const rail of lightningRails(wallet,swaps,sealed))router.use(rail);
 for(const raw of ['alice@example.com',' bob@pay.example '])await assert.rejects(router.route(req(raw,2000)),error=>(error as Error).message===FOREIGN_LNURL,raw);
 assert.equal(asked.length,0,'nothing was resolved for them');
 assert.equal((await router.route(req(INVOICE))).railId,'lightning','a bolt11 still quotes');
 assert.deepEqual((await router.options(req(own,2000))).map(o=>o.railId),['lnurl-arkade','lnurl-lightning']);
 assert.ok(asked.length&&asked.every(url=>url.startsWith(LNURL_BASE+'/')),asked.join());
});
