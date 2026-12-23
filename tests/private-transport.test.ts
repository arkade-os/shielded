import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test,type TestContext} from 'node:test';
import {buildOffchainTx,CSVMultisigTapscript,DefaultVtxo,ESPLORA_URL,SingleKey} from '@arkade-os/sdk';
import {base64,hex} from '@scure/base';
import {AbstractSimplePool} from 'nostr-tools/abstract-pool';
import {finalizeEvent,generateSecretKey,getPublicKey,verifyEvent} from 'nostr-tools/pure';
import {normalizeURL} from 'nostr-tools/utils';
import {NOSTR_CHUNK_BYTES,NOSTR_RELAYS,NOSTR_REQUEST_KIND,readRequest} from '../packages/protocol/src/nostr-carrier.ts';
import {IsolatedOnchainProvider} from '../src/native/providers.ts';
import {createOhttpGateway} from '../src/rollup/ohttp-gateway.ts';
import {generateOhttpKey,loadOhttpKey} from '../src/rollup/ohttp-keys.ts';
import {startNostrCarrier} from '../src/rollup/nostr-carrier.ts';
import {PRIVATE_ONCHAIN_POLL_MS,isPrivateFetch,isSealedFetch,markPrivateFetch,privatePoolPage} from '../src/shielded/network-privacy.ts';
import {poolApiOf} from '../src/shielded/pool.ts';
import {laneSockets} from '../src/shielded/lane-socket.ts';
import {installPrivateTransport,privateTransport,PRIVATE_CONNECT_MS,PRIVATE_GRACE_MS,PRIVATE_PAGE,PRIVATE_SHIELD_COINS} from '../src/shielded/private-transport.ts';
import {createSealedFetch,SealedFetchError} from '../src/shielded/sealed-fetch.ts';
import {createNostrBus} from './fixtures/nostr-bus.ts';
import info from './fixtures/ark-info.json' with {type:'json'};

const POOL='https://pool.example',PAGE='http://127.0.0.1:5173',LOOPBACK='http://127.0.0.1:9',ARK='https://ark.example',ESPLORA=ESPLORA_URL.mutinynet,ID='ab'.repeat(16),LNURL='https://lnurl.example';
const settle=()=>new Promise<void>(resolve=>setImmediate(resolve));
const memory=()=>{const items=new Map<string,string>();return {getItem:(key:string)=>items.get(key)??null,setItem:(key:string,value:string)=>{items.set(key,value);},removeItem:(key:string)=>{items.delete(key);}};};

async function rig(t:TestContext,{pageOrigin=POOL,globals={},reply=()=>Response.json({ok:true}),inject=true}:{pageOrigin?:string;globals?:Record<string,unknown>;reply?:(url:string)=>Response;inject?:boolean}={}){
 // Node's own WebSocket reaches the six public relays, so a pool that lost its websocketImplementation fails here instead.
 const real=globalThis.WebSocket;globalThis.WebSocket=class {constructor(){throw new Error('a test reached for a public relay');}} as unknown as typeof WebSocket;t.after(()=>{globalThis.WebSocket=real;});
 const key=(await loadOhttpKey((await generateOhttpKey()).env))!,bus=createNostrBus(),calls:string[]=[],direct:string[]=[],made:unknown[]=[],sent:{url:string;init:RequestInit}[]=[];
 const router=createOhttpGateway({key,upstreams:[{origin:ARK,prefix:'/v1/'},{origin:new URL(ESPLORA).origin,prefix:'/api/'},{origin:LNURL,prefix:'/lnurl/',methods:['PATCH'],headers:['authorization']},{origin:LNURL,prefix:'/.well-known/lnurlp/'}],poolOrigin:POOL,poolLoopback:LOOPBACK,gatewayToken:'token',fetch:(async(url:string,init:RequestInit)=>{calls.push(url);sent.push({url,init});return reply(url);}) as unknown as typeof fetch});
 // The relay pool hands each socket a normalized URL, so the gateway listens on the same strings.
 const carrier=startNostrCarrier({open:router.open,secret:key.nostrSecret,relays:NOSTR_RELAYS.map(normalizeURL),pool:bus.pool});t.after(()=>carrier.close());await settle();
 // The sentinel is a WebSocket over the bus, speaking NIP-01 to the sealed fetch's own relay pool.
 class Sentinel {
  static OPEN=1;static CLOSING=2;static CLOSED=3;
  readyState=0;onopen:(()=>void)|null=null;onmessage:((event:{data:string})=>void)|null=null;private subs=new Map<string,{close():void}>();
  constructor(readonly url:string){made.push(new.target);setTimeout(()=>{if(this.readyState)return;this.readyState=1;this.onopen?.();});}
  private answer(message:unknown[]){if(this.readyState===1)this.onmessage?.({data:JSON.stringify(message)});}
  send(raw:string){
   const [type,first,second]=JSON.parse(raw);
   if(type==='EVENT')void Promise.all(bus.pool.publish([this.url],first)).then(([note])=>this.answer(['OK',first.id,true,note]),(error:Error)=>this.answer(['OK',first.id,false,error.message]));
   if(type==='REQ'){this.subs.set(first,bus.pool.subscribeMany([this.url],second,{onevent:event=>this.answer(['EVENT',first,event])}));this.answer(['EOSE',first]);}
   if(type==='CLOSE'){this.subs.get(first)?.close();this.subs.delete(first);}
  }
  close(){this.readyState=3;for(const sub of this.subs.values())sub.close();this.subs.clear();}
 }
 const target:Record<string,unknown>={fetch:async(input:string)=>{direct.push(String(input));return new Response('direct');},...(inject?{}:{WebSocket:Sentinel}),...globals};
 const transport=installPrivateTransport({config:key.config,gateway:key.nostrPublic,poolOrigin:POOL,pageOrigin,lnurl:LNURL,storage:memory(),...(inject?{socket:Sentinel as unknown as typeof WebSocket}:{}),globals:target});t.after(()=>transport.close());
 const requests=()=>bus.published.filter(event=>event.kind===NOSTR_REQUEST_KIND);
 const inner=()=>Promise.all(requests().map(async event=>(await key.server.decapsulateRequest(new Request('http://gateway.test/',{method:'POST',headers:{'content-type':'message/ohttp-req'},body:Buffer.from(readRequest(event,key.nostrPublic)!)}))).request));
 return {transport,globals:target,bus,calls,sent,direct,made,Sentinel,requests,inner};
}

test('a relative pool path is rewritten to the pinned pool origin and sealed',async t=>{
 const g=await rig(t,{pageOrigin:PAGE});
 assert.equal((await g.transport.fetch('/api/rollup/status')).status,200);
 assert.deepEqual([g.calls,g.direct],[[LOOPBACK+'/api/rollup/status'],[]]);
 assert.ok(g.requests().length&&!JSON.stringify(g.requests()).includes('127.0.0.1'));
});

test('a pool path is sealed even when the page origin is the pool origin',async t=>{
 const g=await rig(t);
 assert.equal((await g.transport.fetch('/api/rollup/status')).status,200);
 assert.deepEqual([g.calls,g.direct],[[LOOPBACK+'/api/rollup/status'],[]]);
});

test('the page assets, the proving files and a GET of the release list go direct, and nothing else under /api does',async t=>{
 const g=await rig(t),paths=['/','/assets/app.js','/api/rollup/proving/epoch-spend.wasm?v='+'c'.repeat(64),'/api/native/releases'];
 for(const path of paths)assert.equal(await (await g.transport.fetch(path)).text(),'direct',path);
 assert.deepEqual(g.direct,paths.map(path=>POOL+path));
 await assert.rejects(g.transport.fetch('/api/other'),/does not permit/);
 for(const method of ['POST','HEAD'])await assert.rejects(g.transport.fetch('/api/native/releases',{method}),/does not permit/,method);
 assert.deepEqual([g.requests().length,g.calls.length,g.direct.length],[0,0,paths.length]);
});

test('on a page origin other than the pool, the page assets and the proving files still go direct',async t=>{
 const g=await rig(t,{pageOrigin:PAGE}),paths=['/assets/app.js','/api/rollup/proving/epoch-spend.wasm'];
 for(const path of paths)assert.equal(await (await g.transport.fetch(path)).text(),'direct',path);
 assert.deepEqual([g.direct,g.requests().length],[paths.map(path=>PAGE+path),0]);
});

test('a pool API path in any case is classified for sealing, never sent direct, and a proving path in any case goes direct',async t=>{
 const g=await rig(t,{pageOrigin:PAGE});
 await assert.rejects(g.transport.fetch('/API/rollup/status'),/not approved: GET https:\/\/pool\.example\/API\/rollup\/status$/,'rewritten to the pool origin in its own case, which the native policy refuses');
 await assert.rejects(g.transport.fetch('/API/other'),/does not permit/);
 assert.equal(await (await g.transport.fetch('/Api/Rollup/proving/epoch-spend.wasm')).text(),'direct');
 assert.deepEqual([g.direct,g.requests().length],[[PAGE+'/Api/Rollup/proving/epoch-spend.wasm'],0]);
});

test('an absolute proving URL at the pool origin is refused rather than sealed',async t=>{
 const g=await rig(t,{pageOrigin:PAGE});
 await assert.rejects(g.transport.fetch(POOL+'/api/rollup/proving/epoch-spend.wasm'),/does not permit/);
 assert.deepEqual([g.requests().length,g.direct.length],[0,0]);
});

test('arkd, indexer and Esplora requests are classified before they are sealed',async t=>{
 const g=await rig(t),utxos=ESPLORA+'/address/tb1qexample/utxo',p=g.transport.providers(ARK,ARK);
 await assert.rejects(g.transport.fetch(utxos),/not approved/,'Esplora is not approved until the SDK asks for its provider');
 p.onchainProvider('mutinynet');
 await assert.rejects(g.transport.fetch(ARK+'/v1/indexer/vtxos?scripts=aa&scripts=bb'),/exactly one item/);
 await assert.rejects(g.transport.fetch('https://evil.example/x'),/not approved/);
 assert.equal(g.requests().length,0,'nothing refused was published');
 const id='ab'.repeat(32),tx=ARK+'/v1/indexer/virtualTxs?txids='+id,coin=ARK+'/v1/indexer/utxos?outpoints='+id+'%3A1';
 await assert.rejects(g.transport.fetch(tx+'&txids='+id));await assert.rejects(g.transport.fetch(coin+'&outpoints='+id+':2'));
 assert.equal(g.requests().length,0);
 const allowed=[ARK+'/v1/indexer/vtxos?scripts=aa',utxos,tx,coin];
 for(const url of allowed)assert.equal((await g.transport.fetch(url)).status,200,url);
 assert.deepEqual(g.calls,allowed);
});

test('the wallet\'s Lightning address bearer reaches its service alone, PATCH included, and nothing else carries it',async t=>{
 const g=await rig(t),headers={authorization:'Bearer token','content-type':'application/json'};g.transport.providers(ARK,ARK);
 for(const [url,method] of [[LNURL+'/lnurl/address','GET'],[LNURL+'/lnurl/address/alice?domain=lnurl.example','PATCH'],[LNURL+'/lnurl/address/alice/arkade','POST'],[LNURL+'/.well-known/lnurlp/bob','GET'],[ARK+'/v1/info','GET'],['/api/rollup/status','GET']] as const)
  assert.equal((await g.transport.fetch(url,{method,headers,...(method==='GET'?{}:{body:'{}'})})).status,200,`${method} ${url}`);
 assert.deepEqual(g.sent.map(({url,init})=>[url,init.method,new Headers(init.headers).get('authorization')]),[[LNURL+'/lnurl/address','GET','Bearer token'],[LNURL+'/lnurl/address/alice?domain=lnurl.example','PATCH','Bearer token'],[LNURL+'/lnurl/address/alice/arkade','POST','Bearer token'],[LNURL+'/.well-known/lnurlp/bob','GET',null],[ARK+'/v1/info','GET',null],[LOOPBACK+'/api/rollup/status','GET',null]]);
 for(const request of await g.inner())assert.equal(request.headers.get('authorization'),request.url.startsWith(LNURL+'/lnurl/address')?'Bearer token':null,'the client seals the bearer only toward the routes that read it: '+request.url);
 await assert.rejects(g.transport.fetch(LNURL+'/lnurl/address/alice',{method:'DELETE',headers}),/not approved/);
});

test('the rendezvous pool and the registry mirror ride the sealed transport to the pool, and the reply reaches the RFQ subscription',async t=>{
 const solver=generateSecretKey(),wallet=generateSecretKey(),reply=finalizeEvent({kind:24859,created_at:0,tags:[['p',getPublicKey(wallet)]],content:'sealed quote'},solver),heard:string[]=[];
 const g=await rig(t,{reply:url=>url.endsWith('/rendezvous')?Response.json({events:[reply]}):Response.json({version:0,markets:[]})}),pool=g.transport.rfqPool();
 const filter={kinds:[24859],'#p':[getPublicKey(wallet)],authors:[getPublicKey(solver)]},event=finalizeEvent({kind:24859,created_at:0,tags:[['p',getPublicKey(solver)]],content:'sealed rfq'},wallet);
 pool.subscribeMany(['wss://nostr.arkade.sh'],filter,{onevent:found=>heard.push(found.id)});
 assert.deepEqual(await Promise.all(pool.publish(['wss://nostr.arkade.sh'],event)),['']);
 assert.deepEqual(heard,[reply.id]);
 assert.equal((await g.transport.fetch(POOL+'/api/rollup/solver-registry')).status,200);
 assert.deepEqual(g.sent.map(({url,init})=>[url,init.method]),[[LOOPBACK+'/api/rollup/rendezvous','POST'],[LOOPBACK+'/api/rollup/solver-registry','GET']]);
 assert.deepEqual(JSON.parse(new TextDecoder().decode(g.sent[0]!.init.body as ArrayBuffer)),{kind:24859,event:JSON.parse(JSON.stringify(event)),filter,waitMs:25_000});
 assert.deepEqual(g.direct,[]);
});

test('the transport fetch is marked private and sealed',async t=>{
 const g=await rig(t);
 assert.ok(isPrivateFetch(g.transport.fetch));assert.ok(isSealedFetch(g.transport.fetch));assert.equal(g.globals.fetch,g.transport.fetch);
});

test('a pool api on the transport fetch pages at the transport size, unless told otherwise, and a native private fetcher keeps 50',async t=>{
 const g=await rig(t),native=markPrivateFetch((async()=>Response.json({})) as typeof fetch);
 assert.deepEqual([poolApiOf('',g.transport.fetch),poolApiOf('',g.transport.fetch,30),poolApiOf('',native)].map(api=>privatePoolPage(api)),[PRIVATE_PAGE,30,50]);
});

test('a second install returns the first transport',async t=>{
 const g=await rig(t);
 assert.equal(installPrivateTransport({config:new Uint8Array(),gateway:'',poolOrigin:'https://other.example',pageOrigin:PAGE,globals:g.globals}),g.transport);
 assert.equal(privateTransport(),g.transport);
});

test('EventSource, XMLHttpRequest and WebRTC are refused, and WebSocket only reaches the pinned relays',async t=>{
 const g=await rig(t),G=g.globals as Record<string,new(url?:string)=>{url?:string;close?():void}>;
 for(const name of ['EventSource','XMLHttpRequest','RTCPeerConnection'])assert.throws(()=>new G[name]!(ARK),/does not permit/,name);
 for(const name of ['fetch','EventSource','WebSocket','XMLHttpRequest','RTCPeerConnection']){const {writable,configurable}=Object.getOwnPropertyDescriptor(g.globals,name)!;assert.deepEqual({writable,configurable},{writable:false,configurable:false},name);}
 for(const url of ['wss://relay.snort.social','wss://relay.snort.social/','relay.snort.social']){const socket=new G.WebSocket!(url);assert.ok(socket instanceof g.Sentinel,url);assert.equal(socket.url,'wss://relay.snort.social/',url);socket.close!();}
 for(const url of ['wss://nostr.arkade.sh','ws://relay.snort.social'])assert.throws(()=>new G.WebSocket!(url),/does not permit/,url);
});

test('an injected socket builds every relay socket, not the page WebSocket nor the guarded one',async t=>{
 const g=await rig(t,{globals:{WebSocket:class {constructor(){throw new Error('the page WebSocket was used');}}}});
 assert.equal((await g.transport.fetch('/api/rollup/status')).status,200);
 assert.ok(g.made.length&&g.made.every(made=>made===g.Sentinel),'every relay socket was built by the original constructor itself');
});

test('with no socket injected, the sealed fetch gets the page WebSocket captured before the guard replaced it',async t=>{
 const g=await rig(t,{inject:false});
 assert.notEqual(g.globals.WebSocket,g.Sentinel);
 assert.equal((await g.transport.fetch('/api/rollup/status')).status,200);
 assert.ok(g.made.length&&g.made.every(made=>made===g.Sentinel),'a socket the guard built would carry its own new.target');
});

test('the sealed wallet and its companion share an in-flight operator lookup without reusing the result later',async t=>{
 const g=await rig(t,{reply:()=>Response.json(info)}),provider=g.transport.providers(ARK,ARK).arkProvider;
 const original=globalThis.fetch;globalThis.fetch=g.transport.fetch;
 try{
  const [main,paired]=await Promise.all([provider.getInfo(),provider.getInfo()]);
  assert.deepEqual(main,paired);assert.equal(main.digest,info.digest);
  assert.deepEqual(g.calls,[ARK+'/v1/info']);
  await provider.getInfo();
  assert.deepEqual(g.calls,[ARK+'/v1/info',ARK+'/v1/info']);
  assert.deepEqual(g.direct,[]);
 }finally{globalThis.fetch=original;}
});

test('providers carry no event source and an onchain provider that polls',async t=>{
 const g=await rig(t),p=g.transport.providers(ARK,ARK),onchain=p.onchainProvider('mutinynet');
 assert.deepEqual([Reflect.get(p.arkProvider,'eventSource'),Reflect.get(p.indexerProvider,'eventSource')],[undefined,undefined]);
 assert.throws(()=>p.indexerProvider.getFilteredSubscription({} as never,new AbortController().signal),/individual script/);
 assert.ok(onchain instanceof IsolatedOnchainProvider&&onchain.forcePolling);
 const original=globalThis.fetch,sent:string[]=[];globalThis.fetch=(async(input:string)=>{sent.push(input);return Response.json({subscriptionId:'remote'});}) as unknown as typeof fetch;
 try{await p.indexerProvider.unsubscribeForScripts(await p.indexerProvider.subscribeForScripts(['aa']));}finally{globalThis.fetch=original;}
 assert.deepEqual(sent,[],'a watched script is polled, never subscribed');
});

test('the private transport builds its onchain provider on the slow poll interval',async t=>{
 const g=await rig(t),interval=(g.transport.providers(ARK,ARK).onchainProvider('mutinynet') as IsolatedOnchainProvider).pollingInterval;
 assert.ok(interval>=PRIVATE_ONCHAIN_POLL_MS&&interval<=1.25*PRIVATE_ONCHAIN_POLL_MS,String(interval));
});

test('a pool spend POST is journalled before it goes out and resolved by its own GET',async t=>{
 let reserved:bigint[]=[];
 const g=await rig(t,{reply:url=>{if(url.endsWith('/spends')){reserved=g.transport.journal.pendingPoolNullifiers(POOL);return Response.json({id:ID},{status:202});}return Response.json({status:'included',txid:'d'.repeat(64)});}});
 assert.equal((await g.transport.fetch('/api/rollup/spends',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:ID,slot:{nullifiers:['17']}})})).status,202);
 assert.deepEqual([reserved,g.transport.journal.pendingPoolNullifiers(POOL)],[[17n],[17n]],'the entry was written before the POST reached the pool');
 assert.equal((await g.transport.fetch('/api/rollup/spends/'+ID)).status,200);
 assert.deepEqual([g.calls,g.transport.journal.pendingPoolNullifiers(POOL)],[[LOOPBACK+'/api/rollup/spends',LOOPBACK+'/api/rollup/spends/'+ID],[]]);
});

const spendPost=(id:string,nf:string,pad='')=>({method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id,slot:{nullifiers:[nf]},pad})});
test('a sealed 404 frees a journalled spend only once the 15-minute grace has passed',async t=>{
 const g=await rig(t,{reply:url=>url.endsWith('/spends')?Response.json({id:ID},{status:202}):Response.json({error:'Unknown spend; it may have expired or the server restarted.'},{status:404})});
 const start=Date.now();let at=start;t.mock.method(Date,'now',()=>at);
 assert.equal((await g.transport.fetch('/api/rollup/spends',spendPost(ID,'17'))).status,202);
 for(const [later,left] of [[899_999,[17n]],[900_001,[]]] as const){
  at=start+later;assert.equal((await g.transport.fetch('/api/rollup/spends/'+ID)).status,404);
  assert.deepEqual(g.transport.journal.pendingPoolNullifiers(POOL),left,String(later));
 }
});

test('a pending entry whose GET answers 404 clears at 900 001 ms of age through reconcile, which never runs twice at once',async t=>{
 const g=await rig(t,{reply:url=>url.endsWith('/spends')?Response.json({id:ID},{status:202}):Response.json({error:'Unknown spend; it may have expired or the server restarted.'},{status:404})});
 const start=Date.now();let at=start;t.mock.method(Date,'now',()=>at);
 assert.equal((await g.transport.fetch('/api/rollup/spends',spendPost(ID,'17'))).status,202);
 at=start+899_999;assert.equal(await g.transport.reconcile(),true);
 at=start+900_001;const first=g.transport.reconcile();assert.equal(g.transport.reconcile(),first);
 assert.deepEqual([await first,g.transport.journal.pendingPoolNullifiers(POOL)],[false,[]]);
 assert.equal(await g.transport.reconcile(),false);
 assert.equal(g.calls.filter(url=>url.endsWith('/spends/'+ID)).length,2,'one read per reconcile that found the entry');
});

test('reconcile passes the caller\'s verdict to the journal and still reports what is pending',async t=>{
 const landed='cd'.repeat(16),g=await rig(t,{reply:url=>url.endsWith('/spends')?Response.json({id:ID},{status:202}):Response.json(url.endsWith(landed)?{status:'included',txid:'d'.repeat(64)}:{status:'pending'})});
 for(const [id,nf] of [[ID,'17'],[landed,'23']])assert.equal((await g.transport.fetch('/api/rollup/spends',spendPost(id,nf))).status,202);
 const asked:bigint[][]=[];
 assert.equal(await g.transport.reconcile({settledNullifiers:nullifiers=>{asked.push([...nullifiers]);return undefined;},settledDeposit:async()=>undefined,batchCount:()=>0}),true);
 assert.deepEqual([asked,g.transport.journal.pendingPoolNullifiers(POOL)],[[[17n]],[17n]],'asked after the id round, of what it left');
 assert.equal(await g.transport.reconcile({settledNullifiers:()=>true,settledDeposit:async()=>undefined,batchCount:()=>0}),false);
});

test('reconcile hands the journal the wallet\'s count as it stands once the id round is done',async t=>{
 let count=5,held=false;const g=await rig(t,{reply:url=>{if(url.endsWith('/spends'))return Response.json({id:ID},{status:202});count=Math.max(count,6);return held?Response.json({status:'pending'}):Response.json({error:'Unknown spend.'},{status:404});}});
 const start=Date.now();let at=start;t.mock.method(Date,'now',()=>at);
 assert.equal((await g.transport.fetch('/api/rollup/spends',spendPost(ID,'17'))).status,202);
 at=start+3_600_001+PRIVATE_GRACE_MS;const wallet={settledNullifiers:()=>false,settledDeposit:async()=>undefined,batchCount:()=>count};
 assert.deepEqual([await g.transport.reconcile(wallet),await g.transport.reconcile(wallet)],[true,true]);
 count=7;held=true;assert.equal(await g.transport.reconcile(wallet),true,'the pool still holds it');
 held=false;assert.equal(await g.transport.reconcile(wallet),false);
});

test('the sealed path asks a shield\'s coin, not its nullifiers, and releases on the coin alone',async t=>{
 const coin={txid:'c'.repeat(64),vout:1},g=await rig(t,{reply:url=>url.endsWith('/spends')?Response.json({id:ID},{status:202}):Response.json({error:'Unknown spend.'},{status:404})});
 const start=Date.now();let at=start;t.mock.method(Date,'now',()=>at);
 const post={method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:ID,slot:{nullifiers:['17']},coin})};
 assert.equal((await g.transport.fetch('/api/rollup/spends',post)).status,202);
 at=start+3_600_000+PRIVATE_GRACE_MS;const asked:string[]=[];
 const wallet=(verdict:boolean|undefined)=>({settledNullifiers:()=>{throw new Error('a deposit has no history row');},settledDeposit:async(outpoint:string)=>{asked.push(outpoint);return verdict;},batchCount:()=>9});
 assert.equal(await g.transport.reconcile(wallet(undefined)),true,'the pool could still admit it, and the coin cannot say');
 assert.deepEqual([asked,g.transport.journal.pendingPoolOutpoints(POOL)],[[`${coin.txid}:1`],[`${coin.txid}:1`]]);
 at=start+3_600_001+PRIVATE_GRACE_MS;
 assert.equal(await g.transport.reconcile(wallet(undefined)),false,'past that its coin need not say: one coin bounds any retry');
 assert.deepEqual(g.transport.journal.pendingPoolOutpoints(POOL),[]);
});

test('a spend POST that never went out frees its reservation at once, and one that may have run keeps it',async t=>{
 const g=await rig(t),fails=(code:string)=>(error:unknown)=>error instanceof SealedFetchError&&error.code===code;
 await assert.rejects(g.transport.fetch('/api/rollup/spends',spendPost(ID,'17','0'.repeat(NOSTR_CHUNK_BYTES))),fails('too-large'));
 assert.deepEqual(g.transport.journal.pendingPoolNullifiers(POOL),[]);
 for(const relay of NOSTR_RELAYS)g.bus.relay(normalizeURL(relay)).accept=false;
 await assert.rejects(g.transport.fetch('/api/rollup/spends',spendPost(ID,'17')),fails('outcome-unknown'),'the freed id goes out again, and every relay refuses it');
 assert.deepEqual(g.transport.journal.pendingPoolNullifiers(POOL),[17n]);
 g.transport.close();
 await assert.rejects(g.transport.fetch('/api/rollup/spends',spendPost('cd'.repeat(16),'23')),fails('unavailable'));
 assert.deepEqual([g.transport.journal.pendingPoolNullifiers(POOL),g.calls],[[17n],[]]);
});

// As the SDK's one-shot send posts them: submit carries every checkpoint signed by the wallet, finalize the same checkpoints signed by both.
const offchainSend=async(n:number)=>{
 const user=SingleKey.fromHex('11'.repeat(32)),server=SingleKey.fromHex('22'.repeat(32));
 const vtxo=new DefaultVtxo.Script({pubKey:await user.xOnlyPublicKey(),serverPubKey:await server.xOnlyPublicKey(),csvTimelock:{type:'seconds',value:BigInt(info.unilateralExitDelay)}});
 const coins=Array.from({length:n},(_,i)=>({txid:(i+1).toString(16).padStart(64,'a'),vout:i%3,value:12_345_678+i,tapTree:vtxo.encode(),tapLeafScript:vtxo.forfeit()}));
 const {arkTx,checkpoints}=buildOffchainTx(coins,[{script:vtxo.pkScript,amount:BigInt(coins.reduce((sum,coin)=>sum+coin.value,0))}],CSVMultisigTapscript.decode(hex.decode(info.checkpointTapscript)));
 const ark=await user.sign(arkTx),mine=await Promise.all(checkpoints.map(checkpoint=>user.sign(checkpoint))),both=await Promise.all(mine.map(checkpoint=>server.sign(checkpoint)));
 return {'/v1/tx/submit':JSON.stringify({signedArkTx:base64.encode(ark.toPSBT()),checkpointTxs:mine.map(c=>base64.encode(c.toPSBT()))}),'/v1/tx/finalize':JSON.stringify({arkTxid:ark.id,finalCheckpointTxs:both.map(c=>base64.encode(c.toPSBT()))})};
};
test(`a ${PRIVATE_SHIELD_COINS}-coin shield's submit and finalize bodies each seal into one event`,async t=>{
 const g=await rig(t);g.transport.providers(ARK,ARK);
 for(const [path,body] of Object.entries(await offchainSend(PRIVATE_SHIELD_COINS)))assert.equal((await g.transport.fetch(ARK+path,{method:'POST',headers:{'content-type':'application/json','x-digest':info.digest},body})).status,200,path);
 const sealed=g.requests().map(event=>base64.decode(event.content).length);
 assert.ok(sealed.length===2&&sealed.every(size=>size<=NOSTR_CHUNK_BYTES),String(sealed));
});

/** A socket that never opens, and counts what is still open. */
const deadSockets=()=>{
 const made:{url:string;open:boolean}[]=[];
 class Dead {
  static readonly OPEN=1;static readonly CLOSING=2;static readonly CLOSED=3;
  readyState=0;onopen:unknown=null;onmessage:unknown=null;onerror:unknown=null;onclose:unknown=null;
  private me;
  constructor(readonly url:string){this.me={url,open:true};made.push(this.me);}
  send(){}
  close(){this.me.open=false;this.readyState=3;}
 }
 return {made,Dead:Dead as unknown as typeof WebSocket,open:()=>made.filter(socket=>socket.open).length};
};

test('a socket that cannot even be made reports an error and a close, and the next one works',async t=>{
 const {Dead}=deadSockets();let throws=true;
 // WebKit throws a SecurityError for an address the page's policy blocks, where Chromium sends an error event.
 const Throwing=function(url:string){if(throws){throws=false;throw new DOMException('blocked','SecurityError');}return new Dead(url);} as unknown as typeof WebSocket;
 const lane=laneSockets(Throwing,50);t.after(()=>lane.closeAll());
 const seen:string[]=[],first=new lane.Socket('wss://a.example');
 first.onerror=()=>seen.push('error');first.onclose=()=>seen.push('close');
 await new Promise(resolve=>setTimeout(resolve,10));
 assert.deepEqual([seen,first.readyState],[['error','close'],3],'the constructor never threw');
 assert.equal(new lane.Socket('wss://a.example').readyState,0,'the second one was made');
});

test('a socket that does not open within the connect limit closes itself, and send on it does nothing',async t=>{
 const {Dead,open}=deadSockets(),lane=laneSockets(Dead,40);t.after(()=>lane.closeAll());
 const socket=new lane.Socket('wss://a.example');let closed=0;socket.onclose=()=>{closed++;};
 assert.equal(open(),1);
 await new Promise(resolve=>setTimeout(resolve,80));
 assert.deepEqual([closed,socket.readyState,open()],[1,3,0],'it closed the socket under it and left the set');
 socket.send('["REQ"]');assert.equal(closed,1,'send on a closed socket does nothing');
});

test('relays that never open leave no more sockets open than relays, and none after close()',async t=>{
 t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:Date.now()});
 const key=(await loadOhttpKey((await generateOhttpKey()).env))!,sockets=deadSockets(),{Dead,open}=sockets,relays=NOSTR_RELAYS.map(normalizeURL);
 const lane=laneSockets(Dead,PRIVATE_CONNECT_MS);
 const pool=new AbstractSimplePool({verifyEvent,maxWaitForConnection:PRIVATE_CONNECT_MS,websocketImplementation:lane.Socket});
 const sealedFetch=createSealedFetch({config:key.config,gateway:key.nostrPublic,origin:POOL,relays,pool});
 const reads:Promise<unknown>[]=[];
 for(let at=0;at<60_000;at+=2000){
  reads.push(sealedFetch('/api/rollup/status').catch(()=>{}));
  for(let step=0;step<40;step++){t.mock.timers.tick(50);await settle();}
 }
 assert.ok(open()<=relays.length,`${open()} sockets were open after a minute of asking, of ${sockets.made.length} made`);
 sealedFetch.close();lane.closeAll();await settle();
 assert.equal(open(),0,'close() closed every socket, those the pool had forgotten included');
 await Promise.all(reads);
});

test('closing the transport closes the sockets the lane made',async t=>{
 const key=(await loadOhttpKey((await generateOhttpKey()).env))!,{Dead,open,made}=deadSockets();
 const target:Record<string,unknown>={fetch:(async()=>new Response(null,{status:500})) as typeof fetch};
 const transport=installPrivateTransport({config:key.config,gateway:key.nostrPublic,poolOrigin:POOL,pageOrigin:PAGE,storage:memory(),socket:Dead,globals:target});
 t.after(()=>{if(privateTransport()===transport)transport.close();});
 const read=transport.fetch(POOL+'/api/rollup/status').catch(()=>{});
 for(let i=0;i<200&&!made.length;i++)await settle();
 transport.close();await settle();
 assert.equal(open(),0,`${open()} of ${made.length} sockets the lane made were left open`);
 await read;
});

test('the module never imports the native entry point',()=>{
 const entry=/(?:from|import\(?)\s*'(?:\.\.\/native|\.)(?:\/index(?:\.[jt]s)?)?\/?'|@tauri-apps/;
 for(const bad of ["import {x} from '../native';","import {x} from '../native/index.ts';","import {x} from '.';","import {x} from './index.js';","import '../native/';","await import('../native/index');","import {invoke} from '@tauri-apps/api/core';"])assert.match(bad,entry,bad);
 for(const file of ['src/shielded/private-transport.ts','src/shielded/sealed-fetch.ts','src/shielded/lane-socket.ts','src/shielded/network-privacy.ts','src/native/policy.ts','src/native/providers.ts','src/native/mutations.ts'])assert.doesNotMatch(readFileSync(file,'utf8'),entry,file);
});
