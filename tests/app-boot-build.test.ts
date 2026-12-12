import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';

type Chunk={type:'chunk';fileName:string;code:string;imports:string[];dynamicImports:string[];facadeModuleId:string|null;isEntry:boolean;viteMetadata?:{importedCss:Set<string>}};
type Asset={type:'asset';fileName:string;source:string|Uint8Array};
const PINS={SHIELDED_OHTTP_CONFIG:'ACn6ACBuAO_sxcsnMOAB_iUpBTfkz0y0srm349A8f5cROrrkGwAEAAEAAQ',SHIELDED_NOSTR_GATEWAY:'9cff0a5becc5fc38485a59e4877e5e31fc703b6babf5e58832416b02ffe2dc70'};
const KEYS=['SHIELDED_OHTTP_CONFIG','SHIELDED_NOSTR_GATEWAY','SHIELDED_NOSTR_RELAYS','SHIELDED_NATIVE','SHIELDED_APP_CACHE_OFF','SHIELDED_APP_CACHE_FORCE'];
const TRANSPORT=/Private networking does not permit|message\/ohttp-req/;
const text=(source:string|Uint8Array)=>typeof source==='string'?source:new TextDecoder().decode(source);

// vite.config.ts reads its pins and SHIELDED_NATIVE from the environment, as the real builds do.
async function built(env:Record<string,string>){
 const saved=KEYS.map(key=>[key,process.env[key]] as const);
 for(const key of KEYS)if(key in env)process.env[key]=env[key];else delete process.env[key];
 try{
  const result=await build({configFile:fileURLToPath(new URL('../app/vite.config.ts',import.meta.url)),logLevel:'silent',build:{write:false,emptyOutDir:false}});
  const output=(Array.isArray(result)?result[0]:result) as {output:(Chunk|Asset)[]};
  const chunks=output.output.filter((item):item is Chunk=>item.type==='chunk'),assets=output.output.filter((item):item is Asset=>item.type==='asset');
  const facade=(suffix:string)=>chunks.find(chunk=>chunk.facadeModuleId?.replaceAll('\\','/').endsWith(suffix));
  const graph=(start:Chunk|undefined)=>{const seen=new Set<string>(),queue=start?[start.fileName]:[];for(const name of queue){if(seen.has(name))continue;seen.add(name);queue.push(...chunks.find(chunk=>chunk.fileName===name)!.imports);}return [...seen];};
  const entry=chunks.find(chunk=>chunk.isEntry)!,app=facade('/app/src/app.tsx'),install=facade('/app/src/private-install.ts');
  const html=text(assets.find(asset=>asset.fileName==='index.html')!.source),worker=assets.find(asset=>asset.fileName==='sw.js');
  const preloads=[...html.matchAll(/<link rel="modulepreload"[^>]*href="\/([^"]+)"/g)].map(match=>match[1]!);
  const carries=(name:string)=>TRANSPORT.test(chunks.find(chunk=>chunk.fileName===name)?.code??'');
  const screens=[facade('/app/src/RollupWallet.tsx')!.fileName,facade('/app/src/Disclose.tsx')!.fileName];
  const routePreloads=assets.find(asset=>asset.fileName==='route-preloads.json');
  return {chunks,entry,app,install,screens,html,worker,preloads,graph,carries,facade,routePreloads};
 }finally{for(const [key,value] of saved)if(value===undefined)delete process.env[key];else process.env[key]=value;}
}

function common(b:Awaited<ReturnType<typeof built>>){
 assert.ok(b.app,'the app chunk exists');
 assert.deepEqual(b.entry.imports,[],'the entry imports no script statically, so nothing of the app evaluates with it');
 // The app imports Vite's preload helper from the entry, which has already evaluated by then.
 const appGraph=b.graph(b.app).filter(name=>name!==b.entry.fileName);
 assert.deepEqual([...b.preloads].sort(),appGraph.sort(),'index.html preloads the app graph, without the entry\'s own file');
 assert.ok(b.entry.viteMetadata?.importedCss.size,'the head stylesheet comes from the entry');
 for(const name of appGraph)assert.equal(b.chunks.find(chunk=>chunk.fileName===name)!.viteMetadata?.importedCss.size,0,`${name}: a stylesheet imported only by the app would leave the head`);
 for(const screen of ['RollupWallet','Disclose','NativeWallet'])assert.ok(!appGraph.some(name=>name.includes(`/${screen}-`)),`${screen} stays behind import()`);
 return appGraph;
}

function cached(b:Awaited<ReturnType<typeof built>>){
 const manifest=JSON.parse(/const APP_CACHE=(\{.*?\});/.exec(text(b.worker!.source))![1]!) as {files:string[];integrity:string};
 assert.equal(manifest.integrity,'sha256-'+createHash('sha256').update(b.html).digest('base64'),'the worker checks the final index.html');
 for(const chunk of b.chunks)assert.ok(manifest.files.includes('/'+chunk.fileName),chunk.fileName);
 assert.ok(manifest.files.includes('/route-preloads.json'),'precached, so the server must serve it');
}

function listed(b:Awaited<ReturnType<typeof built>>,appGraph:string[]){
 const file=JSON.parse(text(b.routePreloads!.source)) as Record<string,string[]>,headCss=b.entry.viteMetadata!.importedCss;
 assert.deepEqual(Object.keys(file).sort(),['disclose','wallet']);
 for(const [screen,source] of [['wallet','/app/src/RollupWallet.tsx'],['disclose','/app/src/Disclose.tsx']] as const){
  const graph=b.graph(b.facade(source)!);
  const expected=new Set(graph);
  if(screen==='wallet'){
   const crypto=b.facade('/app/src/circom-browser.ts');
   assert.ok(crypto,'the browser primitives have a separate chunk');
   assert.ok(!graph.includes(crypto.fileName)&&!appGraph.includes(crypto.fileName),'preloading keeps Poseidon evaluation lazy');
   for(const file of b.graph(crypto))expected.add(file);
  }
  const scripts=[...expected].filter(name=>name!==b.entry.fileName&&!appGraph.includes(name));
  const styles=[...new Set(scripts.flatMap(name=>[...b.chunks.find(found=>found.fileName===name)!.viteMetadata!.importedCss]))].filter(css=>!headCss.has(css));
  assert.deepEqual([...file[screen]!].sort(),[...scripts,...styles].sort(),`${screen} preloads only the expected modules and styles missing from the head`);
  for(const name of file[screen]!)assert.ok(name!==b.entry.fileName&&!b.preloads.includes(name)&&name!==b.install?.fileName,`${screen}: ${name}`);
  for(const name of file[screen]!.filter(b.carries))assert.ok(graph.includes(name),`${screen} lists the transport chunk only because it imports it (privateTransport())`);
 }
 assert.ok(file.wallet!.some(name=>/^assets\/RollupWallet-[\w-]+\.css$/.test(name)),'the wallet\'s own stylesheet');
}

test('a pinned build loads the transport only through private-install, never with the entry, the app or its preloads',async()=>{
 const b=await built(PINS),appGraph=common(b);
 assert.ok(b.install,'the install chunk exists');
 assert.deepEqual([...b.entry.dynamicImports].sort(),[b.app!.fileName,b.install!.fileName,...b.screens].sort(),'the route\'s screen starts beside the app');
 assert.ok(b.graph(b.install).some(b.carries),'the transport is in the install graph');
 for(const name of [b.entry.fileName,...appGraph,...b.preloads])assert.ok(!b.carries(name),`${name} carries the transport`);
 cached(b);listed(b,appGraph);
});

test('an unpinned build has no transport or cipher suite in any file',async()=>{
 const b=await built({}),appGraph=common(b);
 assert.equal(b.install,undefined);
 assert.deepEqual([...b.entry.dynamicImports].sort(),[b.app!.fileName,...b.screens].sort());
 assert.deepEqual(b.chunks.filter(chunk=>TRANSPORT.test(chunk.code)).map(chunk=>chunk.fileName),[]);
 cached(b);listed(b,appGraph);
});

test('a native build starts in the same two stages, with its wallet behind the app and no browser transport',async()=>{
 const b=await built({SHIELDED_NATIVE:'1'});common(b);
 assert.equal(b.install,undefined);
 assert.deepEqual(b.entry.dynamicImports,[b.app!.fileName],'NativeWallet installs the native transport as it evaluates, so nothing starts it early');
 assert.ok(b.chunks.some(chunk=>chunk.facadeModuleId?.replaceAll('\\','/').endsWith('/app/src/NativeWallet.tsx')&&b.app!.dynamicImports.includes(chunk.fileName)),'NativeWallet is imported from the app chunk');
 assert.deepEqual(b.chunks.filter(chunk=>TRANSPORT.test(chunk.code)).map(chunk=>chunk.fileName),[]);
 assert.equal(b.worker,undefined,'a native build has no service worker');
 assert.equal(b.routePreloads,undefined,'a native build has no server to send the header');
});
