// The Shielded service: the rollup pool, its wallet API and the web app on one port, with one /data volume.
import {randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {ESPLORA_URL} from '@arkade-os/sdk';
import compression from 'compression';
import express from 'express';
import {dropLegacyData} from './legacy.ts';
import {createRollupRouter,gatewayCaller} from './rollup/http.ts';
import {DEFAULT_VM_BINARY} from './rollup/leaves.ts';
import {nostrRelaysFromEnv,startNostrCarrier} from './rollup/nostr-carrier.ts';
import {createOhttpGateway} from './rollup/ohttp-gateway.ts';
import {loadOhttpKey} from './rollup/ohttp-keys.ts';
import {createRendezvousRouter,RFQ_RELAYS} from './rollup/rendezvous.ts';
import {openRollupService,rollupDepositFeeFromEnv,type RollupService} from './rollup/service.ts';
import {createSolverRegistryMirror} from './rollup/solver-registry.ts';
import {securityHeadersMiddleware} from './security-headers.ts';
import {MUTINY_ARK_URL,parseStockEndpoint} from './stock/network.ts';
import {EXECUTOR_BASE,LNURL_BASE,permitsExecutor} from './shielded/network-privacy.ts';
import {serveWeb} from './web.ts';

const root=fileURLToPath(new URL('..',import.meta.url)),web=join(root,'app/dist');
const data=resolve(process.env.SHIELDED_DATA_DIR??'/data'),port=Number(process.env.PORT??8792),host=process.env.HOST??'0.0.0.0';
const rapidsnark=join(root,'bin','rapidsnark');
let service:RollupService|undefined,stopping=false,timer:ReturnType<typeof setTimeout>|undefined;

// Dokploy's proxy sits on a private network; only such a hop may name the client, so a direct caller cannot.
const app=express();app.disable('x-powered-by');app.set('trust proxy','loopback, linklocal, uniquelocal');app.use(compression());app.use(securityHeadersMiddleware);
// Health stays green while waiting for a previous instance's volume lock, or the rollout would never finish.
app.get('/health',(_req,res)=>{const phase=service?.status().phase??'starting';res.status(phase==='blocked'?503:200).json({ok:phase!=='blocked',ready:phase==='ready',phase});});
app.get('/readyz',(_req,res)=>res.status(service?.ready()?200:503).json({ready:!!service?.ready()}));
// Off without a key; a malformed key, rate, upstream or relay list, or a PORT or HOST the gateway cannot reach the pool through, stops startup instead. The token is minted per process and never logged: it is the loopback header the pool's per-address limit exempts.
const ohttpKey=await loadOhttpKey(process.env.SHIELDED_OHTTP_KEY,process.env.SHIELDED_OHTTP_PREVIOUS_KEY),gatewayToken=ohttpKey?randomBytes(32).toString('hex'):undefined,ohttpHttp=process.env.SHIELDED_OHTTP_HTTP==='1';
const ohttpRate=process.env.SHIELDED_OHTTP_RATE?Number(process.env.SHIELDED_OHTTP_RATE):undefined;
let gateway:ReturnType<typeof createOhttpGateway>|undefined,carrier:{close():void}|undefined,nostrRelays:readonly string[]=[];
if(ohttpKey&&gatewayToken){
 if(!port)throw new Error('PORT must be a fixed port number while SHIELDED_OHTTP_KEY is set: the gateway reaches the pool at http://127.0.0.1:$PORT.');
 if(!['0.0.0.0','127.0.0.1'].includes(host))throw new Error('HOST must be 0.0.0.0 or 127.0.0.1 while SHIELDED_OHTTP_KEY is set: the gateway reaches the pool at http://127.0.0.1:$PORT.');
 // arkd and the indexer are bare origins, as the pool requires, so their prefixes are fixed; Esplora keeps the path of its base URL.
 const ark=parseStockEndpoint(process.env.SHIELDED_ARK_URL||MUTINY_ARK_URL,'Arkade URL'),indexer=parseStockEndpoint(process.env.SHIELDED_INDEXER_URL||ark,'indexer URL'),esplora=new URL(process.env.SHIELDED_ESPLORA_URL||ESPLORA_URL.mutinynet),lnurl=parseStockEndpoint(process.env.SHIELDED_LNURL_URL||LNURL_BASE,'Lightning address service URL');
 nostrRelays=nostrRelaysFromEnv(process.env.SHIELDED_NOSTR_RELAYS);
 const rfqRelays=nostrRelaysFromEnv(process.env.SHIELDED_RFQ_RELAYS,RFQ_RELAYS,'SHIELDED_RFQ_RELAYS');
 // The Lightning address service alone gets PATCH and the wallet's bearer, and its pay requests only on this one origin, so no payee can name the host.
 gateway=createOhttpGateway({key:ohttpKey,gatewayToken,http:ohttpHttp,poolOrigin:process.env.SHIELDED_PUBLIC_ORIGIN||'https://shielded.mutinynet.arkade.sh',poolLoopback:`http://127.0.0.1:${port}`,
  upstreams:[{origin:EXECUTOR_BASE,prefix:'/v1/',permits:permitsExecutor},{origin:ark,prefix:'/v1/'},{origin:indexer,prefix:'/v1/indexer/'},{origin:esplora.origin,prefix:esplora.pathname.replace(/\/?$/,'/')},{origin:lnurl,prefix:'/lnurl/',methods:['PATCH'],headers:['authorization']},{origin:lnurl,prefix:'/.well-known/lnurlp/'}],
  ...(ohttpRate!==undefined?{rate:ohttpRate}:{})});
 app.use('/api/rollup',gateway);
 app.use('/api/rollup',createRendezvousRouter({relays:rfqRelays,fromGateway:gatewayCaller(gatewayToken)}),createSolverRegistryMirror());
}
console.log(ohttpKey?`Oblivious HTTP gateway on (key id ${ohttpKey.keyId}, Nostr ${ohttpKey.nostrPublic.slice(0,8)}…, ${ohttpKey.previous?`previous key id ${ohttpKey.previous.keyId}, Nostr ${ohttpKey.previous.nostrPublic.slice(0,8)}…, `:''}${nostrRelays.length} relays, HTTP route ${ohttpHttp?'on':'off'}).`:'Oblivious HTTP gateway off.');
app.use('/api/rollup',createRollupRouter(()=>service,{allowedOrigins:process.env.SHIELDED_ALLOWED_ORIGINS?.split(',').map(origin=>origin.trim()).filter(Boolean),gatewayToken,privateLightning:!!gateway}));
for(const old of ['/stock-wallet','/rollup','/lab'])app.get(old,(_req,res)=>res.redirect(301,'/wallet'));
serveWeb(app,web,data);
const listener=app.listen(port,host,()=>console.log(`Shielded listening on port ${port}.`));

const stop=async()=>{if(stopping)return;stopping=true;if(timer)clearTimeout(timer);carrier?.close();service?.close();listener.close();await (globalThis as {curve_bn128?:{terminate():Promise<void>}}).curve_bn128?.terminate();process.exit(0);};
process.once('SIGTERM',()=>void stop());process.once('SIGINT',()=>void stop());

service=await openRollupService({directory:join(data,'rollup4'),epochLen:process.env.SHIELDED_ROLLUP_EPOCH_LEN??128,circuits:resolve(process.env.SHIELDED_ROLLUP_CIRCUITS??join(root,'rollup-circuits')),setupTool:join(root,'tools','rollup-setup.mjs'),
 ...(process.env.SHIELDED_ROLLUP_KEYS?{bundled:resolve(process.env.SHIELDED_ROLLUP_KEYS)}:{}),...(process.env.SHIELDED_ROLLUP_RENEW_HOURS?{renewBeforeMs:Number(process.env.SHIELDED_ROLLUP_RENEW_HOURS)*3600_000}:{}),vmBinary:DEFAULT_VM_BINARY,...(existsSync(rapidsnark)?{rapidsnark}:{}),
 depositFee:rollupDepositFeeFromEnv(process.env),
 endpoints:{...(process.env.SHIELDED_ARK_URL?{arkUrl:process.env.SHIELDED_ARK_URL}:{}),...(process.env.SHIELDED_EMULATOR_URL?{emulatorUrl:process.env.SHIELDED_EMULATOR_URL}:{}),...(process.env.SHIELDED_INDEXER_URL?{indexerUrl:process.env.SHIELDED_INDEXER_URL}:{})}});
const step=async()=>{
 await service!.step();
 if(service!.ready()){
  // Listening starts only now, so a request is never opened while another instance still owns the pool.
  if(gateway&&ohttpKey&&!carrier&&!stopping){gateway.listen();carrier=startNostrCarrier({open:gateway.open,secret:ohttpKey.nostrSecret,...(ohttpKey.previous?{previous:ohttpKey.previous}:{}),...(ohttpRate!==undefined?{rate:ohttpRate}:{}),relays:nostrRelays});console.log(`Nostr carrier listening on ${nostrRelays.length} relays.`);}
  // v1 data goes only once this instance owns the pool, so the previous instance has stopped using it.
  try{const removed=dropLegacyData(data);if(removed.length)console.log('Removed retired v1 data: '+removed.join(', '));}catch(error){console.error('Could not remove retired v1 data: '+(error as Error).message);}
  return;
 }
 if(!stopping)timer=setTimeout(step,15000);
};
void step();
