import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {mock,test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {appCacheManifest} from '../app/app-cache-manifest.ts';
import {securityHeaders} from '../src/security-headers.ts';
import {registerAppCache} from '../app/src/app-cache.ts';

const origin='https://shielded.example',version='0123456789ab',shell=`shielded-shell-${version}`;
const files=['/assets/geist-b2.woff2','/assets/index-a1.js','/index.html'];
const sri=(body:string)=>`sha256-${createHash('sha256').update(body).digest('base64')}`;
type Entry={headers:Headers;response:Response};

// app/sw.js over Map-backed caches; `fetch` is the network, which also answers every request the worker leaves alone.
function worker({force=false,off=false,integrity=sri('cached /index.html'),tabs:paths=['/wallet'],served=securityHeaders()}={}){
 const listeners=new Map<string,(event:object)=>void>(),stores=new Map<string,Map<string,Entry>>(),added:(Request|string)[]=[];
 const key=(request:Request|string)=>new URL(typeof request==='string'?request:request.url,origin).href;
 const headers=(request:Request|string)=>typeof request==='string'?new Headers():request.headers;
 const caches={keys:async()=>[...stores.keys()],delete:async(name:string)=>stores.delete(name),open:async(name:string)=>{
  const entries=stores.get(name)??new Map<string,Entry>();stores.set(name,entries);
  return {
   match:async(request:Request|string,options?:CacheQueryOptions)=>{
    const entry=entries.get(key(request)),vary=options?.ignoreVary?[]:entry?.response.headers.get('vary')?.split(',').map(name=>name.trim())??[];
    return vary.every(name=>headers(request).get(name)===entry!.headers.get(name))?entry?.response.clone():undefined;
   },
   put:async(request:Request|string,response:Response)=>{entries.set(key(request),{headers:headers(request),response});},
   addAll:async(requests:(Request|string)[])=>{
    added.push(...requests);
    const answers=requests.map(request=>{const body=`cached ${new URL(key(request)).pathname}`;
     if(typeof request!=='string'&&request.integrity&&request.integrity!==sri(body))throw new TypeError(`${request.url} fails its integrity check`);
     return [key(request),{headers:new Headers(),response:new Response(body,{headers:{vary:'Origin',...(body==='cached /index.html'?served:{})}})}] as const;});
    for(const [url,entry] of answers)entries.set(url,entry);
   },
  };
 }};
 const fetch=mock.fn(async(_request:Request)=>new Response('net')),skipWaiting=mock.fn(async()=>{}),unregister=mock.fn(async()=>true);
 const tabs=paths.map(path=>({url:origin+path,navigate:mock.fn(async(_url:string)=>null)})),matchAll=mock.fn(async(_options:{type?:string})=>tabs);
 const self={addEventListener:(type:string,listener:(event:object)=>void)=>listeners.set(type,listener),skipWaiting,location:{origin},registration:{unregister},clients:{matchAll}};
 class WorkerRequest extends Request{constructor(input:RequestInfo|URL,init?:RequestInit){super(typeof input==='string'?new URL(input,origin):input,init);}}
 runInNewContext(readFileSync(off?'app/sw-off.js':'app/sw.js','utf8').replace(/^const APP_CACHE=__APP_CACHE__;/,`const APP_CACHE=${JSON.stringify({version,files,force,integrity,headers:securityHeaders()})};`),{self,caches,fetch,Request:WorkerRequest,Response,URL});
 const dispatch=async(type:string,event:object={})=>{
  const pending:Promise<unknown>[]=[];let answer=undefined as Promise<Response>|undefined;
  listeners.get(type)?.({...event,respondWith:(response:Promise<Response>)=>{answer=response;},waitUntil:(promise:Promise<unknown>)=>pending.push(promise)});
  const response=await answer;await Promise.all(pending);return response;
 };
 const get=async(path:string,{navigate,...init}:RequestInit&{navigate?:boolean}={})=>{
  const request=new Request(new URL(path,origin),init);if(navigate)Object.defineProperty(request,'mode',{value:'navigate'});
  const answer=await dispatch('fetch',{request});
  return {body:await (answer??await fetch(request)).text(),intercepted:!!answer};
 };
 return {stores,caches,added,fetch,skipWaiting,unregister,matchAll,tabs,dispatch,get};
}

test('install puts index.html and every built file into one cache named for the build',async()=>{
 const sw=worker();await sw.dispatch('install');
 assert.deepEqual([...sw.stores.keys()],[shell]);
 assert.deepEqual([...sw.stores.get(shell)!.keys()].sort(),files.map(file=>origin+file));
 assert.deepEqual(await sw.get('/assets/index-a1.js',{headers:{origin}}),{body:'cached /assets/index-a1.js',intercepted:true},'a crossorigin script sends Origin');
 assert.equal(sw.fetch.mock.callCount(),0);
 assert.deepEqual(sw.added.map(request=>typeof request==='string'?request:`${request.url} ${request.cache} ${request.integrity}`),
  [files[0],files[1],`${origin}/index.html no-cache ${sri('cached /index.html')}`],'hashed files keep the default mode');
});

test('an install whose index.html is not the one this build hashed fails and caches nothing',async()=>{
 const sw=worker({integrity:sri('cached /index.html of another build')});
 await assert.rejects(sw.dispatch('install'));
 assert.deepEqual([...sw.stores.get(shell)!.keys()],[]);
});

test('an install keeps index.html only when it carries the headers of this build, Strict-Transport-Security aside',async()=>{
 const expected=securityHeaders(),{'Content-Security-Policy':_csp,...noCsp}=expected,{'Strict-Transport-Security':_hsts,...noHsts}=expected;
 const install=async(served:Record<string,string>,force=false)=>{const sw=worker({served,force});return {installed:await sw.dispatch('install').then(()=>true,()=>false),stores:[...sw.stores.keys()],sw};};
 const exact=await install(Object.fromEntries(Object.entries(expected).map(([name,value])=>[name.toLowerCase(),value])));
 assert.deepEqual([exact.installed,exact.stores],[true,[shell]],'exactly the expected headers, names in any case');
 assert.equal((await exact.sw.get('/wallet',{navigate:true})).body,'cached /index.html');
 for(const [name,served] of [['no CSP',noCsp],['another CSP',{...expected,'Content-Security-Policy':"default-src 'self'"}],['the headers of the previous build',{}]] as const)
  assert.deepEqual(await install(served).then(({installed,stores})=>[installed,stores]),[false,[]],`${name} fails the install and stores nothing`);
 for(const [name,served] of [['no HSTS',noHsts],['another HSTS',{...expected,'Strict-Transport-Security':'max-age=31536000; includeSubDomains'}]] as const)
  assert.equal((await install(served)).installed,true,name);
 assert.equal((await install({},true)).installed,true,'a forced build, the way out of a bad release, gains no check');
});

test('a navigation to any app route is answered with the cached index.html',async()=>{
 const sw=worker();await sw.dispatch('install');
 for(const path of ['/wallet','/wallet/','/claim#token','/claim/#token','/verify','/watch'])assert.deepEqual(await sw.get(path,{navigate:true}),{body:'cached /index.html',intercepted:true},path);
 assert.equal(sw.fetch.mock.callCount(),0);
 for(const path of ['/stock-wallet','/stock-wallet/'])assert.deepEqual(await sw.get(path,{navigate:true}),{body:'net',intercepted:false},`${path}: the server still redirects legacy paths`);
 await sw.caches.delete(shell);
 assert.deepEqual(await sw.get('/claim',{navigate:true}),{body:'net',intercepted:true},'a cache miss goes to the network');
});

test('public pages fetch fresh HTML without replacing the wallet shell or activating its update',async()=>{
 const sw=worker();await sw.dispatch('install');
 for(const path of ['/','/#download','/download','/download/','/index.html'])assert.deepEqual(await sw.get(path,{navigate:true}),{body:'net',intercepted:true},path);
 assert.deepEqual(await sw.get('/wallet',{navigate:true}),{body:'cached /index.html',intercepted:true});
 assert.equal(await sw.stores.get(shell)!.get(origin+'/index.html')!.response.clone().text(),'cached /index.html');
 assert.equal(sw.skipWaiting.mock.callCount(),0);
});

test('offline public pages can still use the cached shell without changing wallet caches',async()=>{
 const sw=worker();await sw.dispatch('install');
 sw.fetch.mock.mockImplementationOnce(async()=>{throw new TypeError('offline');});
 assert.deepEqual(await sw.get('/download',{navigate:true}),{body:'cached /index.html',intercepted:true});
 assert.equal(sw.fetch.mock.callCount(),1);
 assert.deepEqual(await sw.get('/wallet',{navigate:true}),{body:'cached /index.html',intercepted:true});
});

test('public pages fall back on server errors and preserve other network responses',async()=>{
 const sw=worker();await sw.dispatch('install');
 for(const status of [200,302,404,429,500,503,504])for(const path of ['/','/download','/index.html']){
  sw.fetch.mock.mockImplementationOnce(async()=>new Response(`network ${status}`,{status}));
  const request=new Request(origin+path);Object.defineProperty(request,'mode',{value:'navigate'});
  const response=await sw.dispatch('fetch',{request});assert.ok(response);
  assert.equal(response.status,status>=500?200:status,`${path}: ${status}`);
  assert.equal(await response.text(),status>=500?'cached /index.html':`network ${status}`,`${path}: ${status}`);
 }
 assert.equal(sw.fetch.mock.callCount(),21);
 assert.deepEqual(await sw.get('/wallet',{navigate:true}),{body:'cached /index.html',intercepted:true});
 assert.equal(sw.skipWaiting.mock.callCount(),0);
});

test('anything but a same-origin GET reaches the network untouched',async()=>{
 const sw=worker();await sw.dispatch('install');
 assert.deepEqual(await sw.get('/wallet',{navigate:true,method:'POST'}),{body:'net',intercepted:false},'a POST navigation');
 for(const url of ['https://cdn.example/index.html','https://cdn.example/api/rollup/proving/x'])assert.deepEqual(await sw.get(url),{body:'net',intercepted:false},url);
});

test('when cache storage fails, the app and the proving keys still load from the network',async()=>{
 const sw=worker();await sw.dispatch('install');
 const cache=await sw.caches.open(shell),failing=async()=>{throw new DOMException('The operation is insecure.','SecurityError');};
 for(const fail of [()=>{sw.caches.open=failing;},()=>{cache.match=failing;sw.caches.open=async()=>cache;}]){
  fail();
  for(const [path,navigate] of [['/wallet',true],['/assets/index-a1.js',false],['/api/rollup/proving/epoch-spend.zkey?v=aa',false]] as const)
   assert.deepEqual(await sw.get(path,{navigate}),{body:'net',intercepted:true},path);
 }
});

test('pool API calls are never answered from the cache',async()=>{
 const sw=worker(),paths=['/api/rollup/status','/api/rollup/batches?from=1'];await sw.dispatch('install');
 for(const name of [shell,'shielded-proving'])for(const path of paths)await (await sw.caches.open(name)).put(path,new Response('cached'));
 for(const path of paths)assert.deepEqual(await sw.get(path),{body:'net',intercepted:false},path);
 assert.deepEqual(sw.fetch.mock.calls.map(call=>call.arguments[0].url),paths.map(path=>origin+path));
});

test('proving keys come from the cache after the first fetch',async()=>{
 const sw=worker(),file='/api/rollup/proving/epoch-spend.zkey?v=aa',calls=()=>sw.fetch.mock.callCount();
 assert.deepEqual(await sw.get(file),{body:'net',intercepted:true});
 assert.deepEqual(await sw.get(file),{body:'net',intercepted:true});
 assert.equal(calls(),1);
 await sw.get('/api/rollup/proving/epoch-spend.zkey?v=bb');
 assert.equal(calls(),2,'the ?v= digest is part of the key');
 sw.fetch.mock.mockImplementationOnce(async()=>new Response('gone',{status:404}));
 await sw.get('/api/rollup/proving/epoch-join.zkey?v=cc');await sw.get('/api/rollup/proving/epoch-join.zkey?v=cc');
 assert.equal(calls(),4,'a failed download is not kept');
 sw.fetch.mock.mockImplementationOnce(async()=>new Response('fresh'));
 assert.deepEqual(await sw.get(file,{cache:'reload'}),{body:'fresh',intercepted:true});
 assert.equal(calls(),5,'the digest-mismatch retry in loadProvingFile gets past the cached copy');
 assert.deepEqual(await sw.get(file),{body:'fresh',intercepted:true},'and replaces it');
 assert.equal(calls(),5);
 assert.deepEqual([...sw.stores.keys()],['shielded-proving']);
});

test('activate removes caches of older builds and keeps the proving cache',async()=>{
 const sw=worker();for(const name of ['shielded-shell-old','shielded-proving','other'])await sw.caches.open(name);
 await sw.dispatch('install');await sw.dispatch('activate');
 assert.deepEqual((await sw.caches.keys()).sort(),['other','shielded-proving',shell]);
});

test('a waiting version activates on the skip-waiting message, not on install',async()=>{
 const sw=worker();await sw.dispatch('install');await sw.dispatch('message',{data:{type:'other'}});
 assert.equal(sw.skipWaiting.mock.callCount(),0);
 await sw.dispatch('message',{data:{type:'skip-waiting'}});
 assert.equal(sw.skipWaiting.mock.callCount(),1);
});

test('a forced build activates without waiting',async()=>{
 const sw=worker({force:true});await sw.dispatch('install');
 assert.equal(sw.skipWaiting.mock.callCount(),1);
});

test('a forced build reloads the tabs it controls once the older caches are gone, a normal build leaves them alone',async()=>{
 const sw=worker({force:true,tabs:['/wallet','/verify#abc']}),seen:string[][]=[];
 await sw.caches.open('shielded-shell-old');
 for(const tab of sw.tabs)tab.navigate.mock.mockImplementation(async()=>{seen.push([...sw.stores.keys()]);return null;});
 await sw.dispatch('install');await sw.dispatch('activate');
 assert.deepEqual(sw.matchAll.mock.calls.map(call=>call.arguments[0].type),['window']);
 assert.deepEqual(seen,[[shell],[shell]],'each tab navigates once, after the old shell is removed');
 const normal=worker();await normal.dispatch('install');await normal.dispatch('activate');
 assert.deepEqual([normal.matchAll.mock.callCount(),normal.tabs[0].navigate.mock.callCount()],[0,0]);
});

test('a forced build whose cache cleanup fails still reloads the tabs it controls, and a normal one still does not',async()=>{
 const broken=new DOMException('The operation is insecure.','SecurityError');
 for(const [force,fails] of [[true,'keys'],[true,'delete'],[false,'keys']] as const){
  const sw=worker({force,tabs:['/wallet','/claim#token']});await sw.dispatch('install');await sw.caches.open('shielded-shell-old');
  if(fails==='keys')sw.caches.keys=async()=>{throw broken;};
  else{const remove=sw.caches.delete;sw.caches.delete=async name=>{if(name==='shielded-shell-old')throw broken;return remove(name);};}
  await sw.dispatch('activate');
  assert.deepEqual(sw.tabs.map(tab=>tab.navigate.mock.callCount()),force?[1,1]:[0,0],`${force?'forced':'normal'} build, ${fails} fails`);
 }
});

test('a reload sets one query parameter on the tab URL, so a fragment cannot turn it into a same-document navigation',async()=>{
 const tabs=['/claim#token','/watch?x=1#a%20b'];
 for(const [build,sw,param] of [['forced',worker({force:true,tabs}),version],['kill switch',worker({off:true,tabs}),'off']] as const){
  await sw.dispatch('install');await sw.dispatch('activate');
  for(const tab of sw.tabs){
   assert.equal(tab.navigate.mock.callCount(),1,build);
   const from=new URL(tab.url),to=new URL(tab.navigate.mock.calls[0].arguments[0]);
   assert.deepEqual([to.origin,to.pathname,to.hash,to.searchParams.get('sw')],[from.origin,from.pathname,from.hash,param],build);
   assert.equal(to.searchParams.get('x'),from.searchParams.get('x'),`${build} keeps the query the tab had`);
   assert.notEqual(to.href.split('#')[0],from.href.split('#')[0],`${build} reaches a different document URL`);
  }
 }
});

test('the manifest lists every emitted file once and its version follows the file names',()=>{
 const names=['assets/index-a1.js','index.html','sw.js','assets/geist-b2.woff2','assets/plex-c3.woff'],html='<!doctype html><title>a</title>';
 const manifest=appCacheManifest(names,false,html);
 assert.deepEqual(manifest.files,['/assets/geist-b2.woff2','/assets/index-a1.js','/index.html'],'sorted, without sw.js or a woff fallback');
 assert.equal(manifest.version,createHash('sha256').update(manifest.files.join('\n')).update('\0').update(html).update('\0').update(JSON.stringify(securityHeaders())).digest('hex').slice(0,12));
 assert.equal(manifest.integrity,sri(html));assert.deepEqual(manifest.headers,securityHeaders());
 assert.equal(manifest.force,false);
 assert.deepEqual(appCacheManifest(names.filter(name=>name!=='index.html').reverse(),true,html),{...manifest,force:true},'index.html is added when missing, and order does not matter');
 assert.notEqual(appCacheManifest(names.map(name=>name.replace('a1','a2')),false,html).version,manifest.version);
});

test('a deploy that changes only index.html gets a new version',()=>{
 const names=['assets/index-a1.js','index.html'],version=(html:string)=>appCacheManifest(names,false,html).version;
 assert.notEqual(version('<title>a</title>'),version('<title>b</title>'));
 assert.equal(version('<title>a</title>'),version('<title>a</title>'));
});

test('a change to the security headers alone gets a new version, so installed wallets fetch index.html with them',()=>{
 const names=['assets/index-a1.js','index.html'],html='<title>a</title>',version=(headers:Record<string,string>)=>appCacheManifest(names,false,html,headers).version;
 assert.notEqual(version({'X-Frame-Options':'DENY'}),version({'X-Frame-Options':'SAMEORIGIN'}));
 assert.equal(version({'X-Frame-Options':'DENY'}),version({'X-Frame-Options':'DENY'}));
 assert.equal(appCacheManifest(names,false,html).version,version(securityHeaders()),'the build hashes the headers the server sends');
});

test('the build fails when the bundle has no index.html asset, instead of hashing an empty page',async()=>{
 const {default:config}=await import('../app/vite.config.ts');
 const plugin=(config.plugins as unknown[]).flat(Infinity).find(found=>(found as {name?:string})?.name==='app-cache') as {generateBundle:(this:object,options:object,bundle:object)=>void};
 const emitFile=mock.fn(),context={warn(){},emitFile,error:(message:string):never=>{throw new Error(message);}};
 for(const bundle of [{'assets/a-1.js':{type:'chunk'}},{'index.html':{type:'chunk'}}])assert.throws(()=>plugin.generateBundle.call(context,{},bundle),/index.html is missing/);
 assert.equal(emitFile.mock.callCount(),0);
 plugin.generateBundle.call(context,{},{'index.html':{type:'asset',source:'<title>a</title>'}});
 assert.deepEqual(emitFile.mock.calls.map(call=>(call.arguments[0] as {fileName:string}).fileName),['sw.js'],'a bundle with its page still gets its worker');
});

const tick=()=>new Promise(resolve=>setImmediate(resolve));
const fakeWorker=(state:string)=>Object.assign(new EventTarget(),{state,postMessage:mock.fn()});
type Fake=ReturnType<typeof fakeWorker>;
// The page's service worker container: `controller` controls the page and `waiting` is installed behind it.
function browser(controller:object|null,waiting:Fake|null=null,existing:boolean=controller!==null){
 const registration=Object.assign(new EventTarget(),{waiting,installing:null as Fake|null});
 const container=Object.assign(new EventTarget(),{controller,register:mock.fn(async(_url:string,_options:object)=>registration),getRegistration:mock.fn(async()=>existing?registration:undefined)});
 return {registration,container,navigator:{serviceWorker:container} as unknown as Navigator};
}

test('registerAppCache does nothing without service workers',async()=>{
 const onUpdate=mock.fn(),reload=mock.fn(),dev=browser({});
 assert.doesNotThrow(()=>registerAppCache(onUpdate,{prod:true,navigator:{} as Navigator,reload}));
 const denied=Object.defineProperty({},'serviceWorker',{get:()=>{throw new DOMException('Access is denied','SecurityError');}}) as Navigator;
 assert.doesNotThrow(()=>registerAppCache(onUpdate,{prod:true,navigator:denied,reload}),'a browser that denies access to service workers must not take the page down');
 registerAppCache(onUpdate,{prod:false,navigator:dev.navigator,reload});await tick();
 assert.equal(dev.container.register.mock.callCount(),0,'vite dev serves the unfilled template at /sw.js');
 assert.equal(onUpdate.mock.callCount(),0);
});

test('a waiting version is offered once and applying it reloads once',async()=>{
 const waiting=fakeWorker('installed'),page=browser({},waiting),offers:(()=>void)[]=[],reload=mock.fn();
 registerAppCache(apply=>offers.push(apply),{prod:true,navigator:page.navigator,reload});await tick();
 assert.deepEqual(page.container.register.mock.calls.map(call=>call.arguments),[['/sw.js',{updateViaCache:'none'}]]);
 assert.equal(offers.length,1);assert.equal(waiting.postMessage.mock.callCount(),0,'the version waits for the tap');
 offers[0]();
 assert.deepEqual(waiting.postMessage.mock.calls.map(call=>call.arguments),[[{type:'skip-waiting'}]]);
 const newer=fakeWorker('installed');page.registration.waiting=newer;offers[0]();
 assert.equal(newer.postMessage.mock.callCount(),1,'apply reaches whichever version waits when it is tapped');
 page.container.dispatchEvent(new Event('controllerchange'));page.container.dispatchEvent(new Event('controllerchange'));
 assert.equal(reload.mock.callCount(),1);
 const offered=async(tab:ReturnType<typeof browser>,...states:string[])=>{
  const seen:(()=>void)[]=[],installing=fakeWorker('installing');
  registerAppCache(apply=>seen.push(apply),{prod:true,navigator:tab.navigator,reload});await tick();
  if(states.length){tab.registration.installing=installing;tab.registration.dispatchEvent(new Event('updatefound'));}
  for(const state of states){installing.state=state;if(state==='installed')tab.registration.waiting=installing;installing.dispatchEvent(new Event('statechange'));}
  return seen.length;
 };
 assert.equal(await offered(browser({}),'installed'),1,'a version that finishes installing under a controlling worker is offered');
 assert.equal(await offered(browser({}),'redundant'),0,'a failed install is not');
 assert.equal(await offered(browser(null),'installed'),0,'the first install is not an update');
 assert.equal(await offered(browser(null,fakeWorker('installed'))),0,'a page no worker controls has nothing to replace');
});

test('a first visit to a public page registers no worker, so it downloads none of the wallet',async()=>{
 for(const path of ['/','/download','/download/','/index.html','/no-such-page','/verify','/watch','/watch/']){
  const page=browser(null),offers:(()=>void)[]=[];
  registerAppCache(apply=>offers.push(apply),{prod:true,navigator:page.navigator,path});await tick();
  assert.deepEqual([page.container.getRegistration.mock.callCount(),page.container.register.mock.callCount(),offers.length],[1,0,0],path);
 }
 const denied=browser(null);denied.container.getRegistration.mock.mockImplementation(async()=>{throw new DOMException('denied','SecurityError');});
 assert.doesNotThrow(()=>registerAppCache(()=>{},{prod:true,navigator:denied.navigator,path:'/'}));await tick();
 assert.equal(denied.container.register.mock.callCount(),0);
});

test('a browser that already has the worker keeps its update prompt on public pages, exactly as on the wallet',async()=>{
 for(const path of ['/','/download','/verify','/watch','/wallet']){
  const waiting=fakeWorker('installed'),page=browser({},waiting),offers:(()=>void)[]=[],reload=mock.fn();
  registerAppCache(apply=>offers.push(apply),{prod:true,navigator:page.navigator,reload,path});await tick();
  assert.deepEqual(page.container.register.mock.calls.map(call=>call.arguments),[['/sw.js',{updateViaCache:'none'}]],path);
  assert.equal(offers.length,1,path);offers[0]!();
  assert.deepEqual(waiting.postMessage.mock.calls.map(call=>call.arguments),[[{type:'skip-waiting'}]],path);
  page.container.dispatchEvent(new Event('controllerchange'));assert.equal(reload.mock.callCount(),1,path);
 }
 const uncontrolled=browser(null,null,true);registerAppCache(()=>{},{prod:true,navigator:uncontrolled.navigator,path:'/'});await tick();
 assert.equal(uncontrolled.container.register.mock.callCount(),1,'a registration without a controller, as after a hard reload, still counts');
});

test('wallet routes register at once, without asking for an existing worker',()=>{
 for(const path of ['/wallet','/rollup','/claim','/wallet/']){
  const page=browser(null);registerAppCache(()=>{},{prod:true,navigator:page.navigator,path});
  assert.deepEqual([page.container.register.mock.callCount(),page.container.getRegistration.mock.callCount()],[1,0],path);
 }
});

test('tapping Update when no version waits any more reloads once, sharing the once-only reload with controllerchange',async()=>{
 const waiting=fakeWorker('installed'),page=browser({},waiting),offers:(()=>void)[]=[],reload=mock.fn();
 registerAppCache(apply=>offers.push(apply),{prod:true,navigator:page.navigator,reload});await tick();
 page.registration.waiting=null;
 offers[0]();offers[0]();
 assert.equal(reload.mock.callCount(),1,'the version already activated, so the tap reloads, once');
 assert.equal(waiting.postMessage.mock.callCount(),0);
 page.container.dispatchEvent(new Event('controllerchange'));
 assert.equal(reload.mock.callCount(),1,'and a later controllerchange does not reload again');
});

test('a version already installing when the page registers is offered once it has installed',async()=>{
 const run=async(controller:object|null,replay=false)=>{
  const tab=browser(controller),installing=fakeWorker('installing'),seen:(()=>void)[]=[];
  tab.registration.installing=installing;
  registerAppCache(apply=>seen.push(apply),{prod:true,navigator:tab.navigator});await tick();
  assert.equal(seen.length,0,'nothing is offered while it is still installing');
  if(replay)tab.registration.dispatchEvent(new Event('updatefound'));
  installing.state='installed';tab.registration.installing=null;tab.registration.waiting=installing;installing.dispatchEvent(new Event('statechange'));
  return seen.length;
 };
 assert.equal(await run({}),1,'updatefound had already fired before the page could listen for it');
 assert.equal(await run({},true),1,'the same worker reported again by updatefound is not offered twice');
 assert.equal(await run(null),0,'the first install is not an update');
});

test('an OFF build takes over on install, then removes the app caches, itself and the pages it ran',async()=>{
 const sw=worker({off:true});for(const name of [shell,'shielded-proving','other'])await sw.caches.open(name);
 await sw.dispatch('install');
 assert.equal(sw.skipWaiting.mock.callCount(),1);
 await sw.dispatch('activate');
 assert.deepEqual(await sw.caches.keys(),['other']);
 assert.equal(sw.unregister.mock.callCount(),1);
 assert.deepEqual(sw.matchAll.mock.calls.map(call=>call.arguments[0].type),['window']);
 assert.deepEqual(sw.tabs[0].navigate.mock.calls.map(call=>call.arguments[0]),[origin+'/wallet?sw=off']);
 assert.deepEqual(await sw.get('/wallet',{navigate:true}),{body:'net',intercepted:false});
 const page=browser({});registerAppCache(()=>{},{prod:true,off:true,navigator:page.navigator});await tick();
 assert.equal(page.container.register.mock.callCount(),0,'the page of an OFF build registers nothing');
});

test('an OFF build removes what it can, then still unregisters and reloads its tabs when cache storage fails, and still reloads them, without rejecting its activation, when unregistering fails',async()=>{
 const broken=new DOMException('The operation is insecure.','SecurityError');
 for(const [fails,left] of [['keys',['other','shielded-proving',shell]],['delete',['other',shell]]] as const){
  const sw=worker({off:true});for(const name of [shell,'shielded-proving','other'])await sw.caches.open(name);
  if(fails==='keys')sw.caches.keys=async()=>{throw broken;};
  else{const remove=sw.caches.delete;sw.caches.delete=async name=>{if(name===shell)throw broken;return remove(name);};}
  await sw.dispatch('activate');
  assert.deepEqual([...sw.stores.keys()].sort(),left,`${fails} fails`);
  assert.deepEqual([sw.unregister.mock.callCount(),sw.tabs[0].navigate.mock.callCount()],[1,1],`${fails} fails`);
 }
 const sw=worker({off:true});sw.unregister.mock.mockImplementation(async()=>{throw broken;});
 await sw.dispatch('activate');
 assert.deepEqual([sw.unregister.mock.callCount(),sw.tabs[0].navigate.mock.callCount()],[1,1],'a failing unregister neither rejects the activation nor keeps the tabs on the old page');
});
