import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import express from 'express';
import {NATIVE_RELEASE_ORIGIN} from '../src/native-release.ts';
import {securityHeaders,securityHeadersMiddleware} from '../src/security-headers.ts';
import {serveWeb} from '../src/web.ts';

test('the web app is served with the cache rules the app cache relies on',async t=>{
 const web=mkdtempSync(join(tmpdir(),'shielded-web-')),shell='<title>shell</title>';
 mkdirSync(join(web,'assets'));
 for(const [file,body] of [['index.html',shell],['sw.js','// worker'],['assets/a.js','// asset']])writeFileSync(join(web,file),body);
 const data=mkdtempSync(join(tmpdir(),'shielded-data-')),app=express();serveWeb(app,web,data);
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 t.after(()=>{server.close();rmSync(web,{recursive:true,force:true});rmSync(data,{recursive:true,force:true});});
 const get=async(path:string,method='GET')=>{
  const response=await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`,{method});
  return {status:response.status,cache:response.headers.get('cache-control'),body:await response.text()};
 };
 for(const method of ['GET','HEAD']){const {status,cache}=await get('/sw.js',method);assert.deepEqual([status,cache],[200,'private, no-cache'],`${method} /sw.js`);}
 for(const route of ['/','/download','/download/','/index.html','/wallet','/claim','/verify','/watch']){
  const response=await get(route);assert.deepEqual(response,{status:200,cache:'no-cache',body:shell},route);
 }
 assert.match((await get('/assets/a.js')).cache!,/immutable/);
});

test('native downloads serve the verified host copy or redirect to the pinned release asset',async t=>{
 const web=mkdtempSync(join(tmpdir(),'shielded-web-')),data=mkdtempSync(join(tmpdir(),'shielded-data-'));
 const tag='native-mutinynet-aaaaaaaaaaaa-run145-attempt1',file='shielded-mutinynet-android-arm64-release.apk',local=join(data,file);
 writeFileSync(local,'apk-bytes');
 const app=express();serveWeb(app,web,data,{sync:async()=>{},path:(at:string,name:string)=>at===tag&&name===file?local:undefined});
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 t.after(()=>{server.close();rmSync(web,{recursive:true,force:true});rmSync(data,{recursive:true,force:true});});
 const url=(path:string)=>`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
 const served=await fetch(url(`/downloads/native/${tag}/${file}`));
 assert.equal(served.status,200);assert.equal(await served.text(),'apk-bytes');
 assert.equal(served.headers.get('content-type'),'application/vnd.android.package-archive');
 assert.equal(served.headers.get('content-disposition'),`attachment; filename="${file}"`);assert.match(served.headers.get('cache-control')!,/immutable/);
 const range=await fetch(url(`/downloads/native/${tag}/${file}`),{headers:{Range:'bytes=0-2'}});assert.equal(range.status,206);assert.equal(await range.text(),'apk');
 const other='shielded-mutinynet-windows-x86_64-release.exe',redirect=await fetch(url(`/downloads/native/${tag}/${other}`),{redirect:'manual'});
 assert.equal(redirect.status,302);assert.equal(redirect.headers.get('location'),`https://github.com/arkade-os/shielded/releases/download/${tag}/${other}`);
 assert.equal(redirect.headers.get('cache-control'),'no-store');
 rmSync(local);
 const pruned=await fetch(url(`/downloads/native/${tag}/${file}`),{redirect:'manual'});
 assert.equal(pruned.status,302);assert.equal(pruned.headers.get('location'),`https://github.com/arkade-os/shielded/releases/download/${tag}/${file}`);assert.equal(pruned.headers.get('cache-control'),'no-store');
 for(const path of [`/downloads/native/not-a-release/${file}`,`/downloads/native/${tag}/..%2F..%2Fsecret`,`/downloads/native/${tag}/.hidden`]){
  const response=await fetch(url(path),{redirect:'manual'});assert.equal(response.status,404,path);
 }
});

test('the asset links delegate passkeys to the release-signed app, whose certificate this test spells out',async t=>{
 const web=mkdtempSync(join(tmpdir(),'shielded-web-')),data=mkdtempSync(join(tmpdir(),'shielded-data-')),app=express();serveWeb(app,web,data);
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 t.after(()=>{server.close();rmSync(web,{recursive:true,force:true});rmSync(data,{recursive:true,force:true});});
 const fingerprint='374219922ff53597fc064bd511f8af6475118ddc681d47f6b86bbc884a252855'.toUpperCase().match(/../g)!.join(':');
 assert.match(fingerprint,/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
 for(const method of ['GET','HEAD']){
  const response=await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/.well-known/assetlinks.json`,{method,redirect:'manual'});
  assert.deepEqual([response.status,response.headers.get('content-type'),response.headers.get('cache-control')],[200,'application/json','public, max-age=3600'],method);
  if(method==='GET')assert.equal(await response.text(),`[{"relation":["delegate_permission/common.handle_all_urls","delegate_permission/common.get_login_creds"],"target":{"namespace":"android_app","package_name":"io.arkade.shielded","sha256_cert_fingerprints":["${fingerprint}"]}}]`);
 }
});

test('documents, built files, the worker and API answers all carry the security headers',async t=>{
 const expected={
  'content-security-policy':"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' https: wss:; manifest-src 'self'; media-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
  'x-content-type-options':'nosniff','referrer-policy':'no-referrer','cross-origin-opener-policy':'same-origin','x-frame-options':'DENY',
  'permissions-policy':'camera=(self), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=(), serial=(), hid=(), midi=(), display-capture=()',
  'strict-transport-security':'max-age=86400',
 };
 assert.deepEqual(Object.fromEntries(Object.entries(securityHeaders()).map(([name,value])=>[name.toLowerCase(),value])),expected);
 const web=mkdtempSync(join(tmpdir(),'shielded-web-')),data=mkdtempSync(join(tmpdir(),'shielded-data-')),app=express();
 mkdirSync(join(web,'assets'));
 for(const [file,body] of [['index.html','<title>shell</title>'],['sw.js','// worker'],['assets/a.js','// asset']])writeFileSync(join(web,file),body);
 app.use(securityHeadersMiddleware);app.get('/api/rollup/status',(_req,res)=>res.json({ok:true}));serveWeb(app,web,data);
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 t.after(()=>{server.close();rmSync(web,{recursive:true,force:true});rmSync(data,{recursive:true,force:true});});
 for(const path of ['/wallet','/assets/a.js','/sw.js','/api/rollup/status']){
  const response=await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);
  assert.equal(response.status,200,path);
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map(name=>[name,response.headers.get(name)])),expected,path);
 }
});

test('an unknown page answers 404 with the shell, which says so; the API, built files and non-page requests keep a plain 404',async t=>{
 const web=mkdtempSync(join(tmpdir(),'shielded-web-')),data=mkdtempSync(join(tmpdir(),'shielded-data-')),shell='<title>shell</title>',app=express();
 mkdirSync(join(web,'assets'));for(const [file,body] of [['index.html',shell],['assets/a.js','// asset']])writeFileSync(join(web,file),body);
 app.use(securityHeadersMiddleware);app.get('/api/rollup/status',(_req,res)=>res.json({ok:true}));serveWeb(app,web,data);
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 t.after(()=>{server.close();rmSync(web,{recursive:true,force:true});rmSync(data,{recursive:true,force:true});});
 const get=async(path:string,{method='GET',accept='text/html,application/xhtml+xml,*/*;q=0.8'}={})=>{
  const response=await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`,{method,headers:{accept}});
  return {status:response.status,cache:response.headers.get('cache-control'),csp:!!response.headers.get('content-security-policy'),shell:(await response.text())===shell};
 };
 for(const path of ['/foo','/wallet/extra','/download/old','/.well-known/nothing'])assert.deepEqual(await get(path),{status:404,cache:'no-cache',csp:true,shell:true},path);
 for(const path of ['/','/download','/wallet','/verify'])assert.deepEqual((await get(path)).status,200,path);
 for(const [path,init] of [['/api/rollup/nope',{}],['/assets/missing.js',{}],['/downloads/native/x/y',{}],['/foo',{accept:'*/*'}],['/foo',{method:'POST'}]] as const)
  assert.deepEqual([(await get(path,init)).status,(await get(path,init)).shell],[404,false],`${path} ${JSON.stringify(init)}`);
});

const pixels=(file:string)=>{const png=readFileSync(file);return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;};
test('the page names its share card, icons and manifest, each a file under app/public, so Vite copies it beside the bundle and the app cache never lists it',()=>{
 const html=readFileSync('app/index.html','utf8'),tag=(pattern:RegExp)=>pattern.exec(html)?.[1];
 const description=tag(/<meta name="description" content="([^"]+)"/),theme=tag(/<meta name="theme-color" content="([^"]+)"/);
 assert.deepEqual([tag(/<meta property="og:title" content="([^"]+)"/),tag(/<meta property="og:description" content="([^"]+)"/),tag(/<meta property="og:type" content="([^"]+)"/),tag(/<meta property="og:image" content="([^"]+)"/),tag(/<meta name="twitter:card" content="([^"]+)"/),tag(/<meta name="twitter:image" content="([^"]+)"/)],['Shielded',description,'website',`${NATIVE_RELEASE_ORIGIN}/social-card.png`,'summary_large_image',`${NATIVE_RELEASE_ORIGIN}/social-card.png`],'scrapers skip a relative image, so the share card names the canonical origin');
 assert.deepEqual([tag(/<link rel="apple-touch-icon" href="([^"]+)"/),tag(/<link rel="manifest" href="([^"]+)"/),tag(/<link rel="icon" type="image\/png" sizes="192x192" href="([^"]+)"/)],['/apple-touch-icon.png','/manifest.webmanifest','/icon-192.png']);
 assert.ok(html.indexOf('type="image/png"')<html.indexOf('type="image/svg+xml"'),'the SVG stays the later, preferred icon');
 for(const [,file] of html.matchAll(/(?:href|content)="(\/[^"]+\.(?:png|webmanifest))"/g))assert.ok(existsSync(`app/public${file}`),file!);
 const manifest=JSON.parse(readFileSync('app/public/manifest.webmanifest','utf8'));
 assert.deepEqual([manifest.name,manifest.short_name,manifest.start_url,manifest.display,manifest.theme_color,manifest.background_color],['Shielded','Shielded','/wallet','browser',theme,theme],'not an installable standalone app: iOS would give it storage apart from Safari\'s');
 assert.deepEqual(manifest.icons.map((icon:{src:string;sizes:string;purpose?:string})=>[icon.sizes,icon.purpose??'any',pixels(`app/public${icon.src}`)]),[['192x192','any','192x192'],['512x512','any','512x512'],['512x512','maskable','512x512']]);
 assert.equal(pixels('app/public/social-card.png'),'1200x630');assert.equal(pixels('app/public/apple-touch-icon.png'),'180x180');
 for(const file of readdirSync('app/public').filter(name=>name.endsWith('.png')))assert.ok(statSync(`app/public/${file}`).size<150_000,file);
 assert.doesNotMatch(readFileSync('app/vite.config.ts','utf8'),/publicDir/,'app/public is Vite\'s default public dir, copied outside the bundle appCacheManifest reads');
});

test('the manifest and icons are served with the security headers, their types and revalidation',async t=>{
 const web=mkdtempSync(join(tmpdir(),'shielded-web-')),data=mkdtempSync(join(tmpdir(),'shielded-data-')),app=express();
 for(const file of ['manifest.webmanifest','icon-192.png','social-card.png'])writeFileSync(join(web,file),readFileSync(`app/public/${file}`));
 app.use(securityHeadersMiddleware);serveWeb(app,web,data);
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 t.after(()=>{server.close();rmSync(web,{recursive:true,force:true});rmSync(data,{recursive:true,force:true});});
 for(const [file,type] of [['manifest.webmanifest','application/manifest+json'],['icon-192.png','image/png'],['social-card.png','image/png']]){
  const response=await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/${file}`);
  assert.deepEqual([response.status,response.headers.get('content-type')?.split(';')[0],response.headers.get('cache-control'),!!response.headers.get('etag')],[200,type,'public, max-age=0',true],file);
  assert.deepEqual(Object.fromEntries(Object.entries(securityHeaders()).map(([name,value])=>[name,response.headers.get(name)])),securityHeaders(),file);
 }
});

test('the server mounts the security headers globally, before any route or router',()=>{
 const server=readFileSync('src/server.ts','utf8'),mount=server.indexOf('app.use(compression());app.use(securityHeadersMiddleware);');
 assert.ok(mount>=0,'src/server.ts mounts the headers right after compression()');
 for(const route of ['app.get(',"app.use('/api"])assert.ok(server.indexOf(route)>mount,`before the first ${route}`);
});

// One server per route-preloads.json variant: serveWeb reads the file once, when it is set up.
async function preloadServer(t:{after:(fn:()=>void)=>void},preloads?:string){
 const web=mkdtempSync(join(tmpdir(),'shielded-web-')),data=mkdtempSync(join(tmpdir(),'shielded-data-'));
 writeFileSync(join(web,'index.html'),'<title>shell</title>');if(preloads!==undefined)writeFileSync(join(web,'route-preloads.json'),preloads);
 const app=express();serveWeb(app,web,data);
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 t.after(()=>{server.close();rmSync(web,{recursive:true,force:true});rmSync(data,{recursive:true,force:true});});
 return async(path:string)=>{const response=await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`,{headers:{accept:'text/html'}});await response.text();return {status:response.status,link:response.headers.get('link'),cache:response.headers.get('cache-control')};};
}
const WALLET_LINK='</assets/RollupWallet-a1.js>; rel=modulepreload; crossorigin, </assets/RollupWallet-b2.css>; rel=preload; as=style; crossorigin';

test('the routes that open a screen announce its files in a Link header, and no other page does',async t=>{
 const get=await preloadServer(t,JSON.stringify({wallet:['assets/RollupWallet-a1.js','assets/RollupWallet-b2.css'],disclose:['assets/Disclose-c3.js']}));
 for(const route of ['/wallet','/wallet/','/claim'])assert.deepEqual(await get(route),{status:200,link:WALLET_LINK,cache:'no-cache'},route);
 for(const route of ['/verify','/watch'])assert.deepEqual(await get(route),{status:200,link:'</assets/Disclose-c3.js>; rel=modulepreload; crossorigin',cache:'no-cache'},route);
 for(const route of ['/','/download','/index.html'])assert.deepEqual(await get(route),{status:200,link:null,cache:'no-cache'},route);
 assert.deepEqual(await get('/nope'),{status:404,link:null,cache:'no-cache'},'the not-found shell');
 assert.equal((await get('/route-preloads.json')).status,200,'the worker precaches every built file, this one included');
});

test('a missing, unreadable or misshapen preload file leaves the header out and serves the page as before',async t=>{
 for(const preloads of [undefined,'{not json','[]','null','"assets/a.js"',JSON.stringify({wallet:'assets/a.js'}),JSON.stringify({wallet:[1,null,{}]}),JSON.stringify({disclose:['assets/Disclose-c3.js']})]){
  const get=await preloadServer(t,preloads);
  assert.deepEqual(await get('/wallet'),{status:200,link:null,cache:'no-cache'},String(preloads));
 }
});

test('only a plain file under assets/ ending .js or .css reaches the header, so nothing in the file can shape it',async t=>{
 const hostile=['../x.js','assets/../x.js','https://evil.example/x.js','/assets/x.js','//evil.example/x.js','assets/a,b.js','assets/a"b.js','assets/a\nb.js','assets/a\r\nSet-Cookie: x=1.js','assets/a>b.js','assets/a b.js','assets/a;rel=x.js','assets/sub/x.js','assets/x.mjs','assets/x.js?','assets/.js','x.js'];
 const get=await preloadServer(t,JSON.stringify({wallet:[...hostile,'assets/RollupWallet-a1.js','assets/RollupWallet-b2.css']}));
 const {status,link}=await get('/wallet');
 assert.equal(status,200);assert.equal(link,WALLET_LINK);assert.doesNotMatch(link!,/[\r\n]/);
});

test('a screen with more than 32 files gets no header at all, never a truncated one',async t=>{
 const files=(count:number)=>Array.from({length:count},(_,index)=>`assets/chunk-${index}.js`);
 const over=await preloadServer(t,JSON.stringify({wallet:files(33),disclose:['assets/Disclose-c3.js']}));
 assert.equal((await over('/wallet')).link,null);
 assert.equal((await over('/verify')).link,'</assets/Disclose-c3.js>; rel=modulepreload; crossorigin','the other screen keeps its own');
 const full=await preloadServer(t,JSON.stringify({wallet:files(32)}));
 assert.equal((await full('/wallet')).link?.split(', ').length,32);
});
