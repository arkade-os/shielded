import assert from 'node:assert/strict';
import {existsSync,readFileSync,statSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {dirname,relative,resolve} from 'node:path';
import {test} from 'node:test';
import {createElement,Fragment} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {build} from 'vite';

registerHooks({load:(url,context,next)=>url.endsWith('.css')?{format:'module',source:'export {}',shortCircuit:true}:next(url,context)});
const narrow=(query:string)=>({matches:query==='(max-width:760px)',media:query,addEventListener(){},removeEventListener(){}});
Object.assign(globalThis,{matchMedia:narrow});
const {COPIED,STATES}=await import('../app/gallery/states.tsx');

// id, then a phrase the component itself renders for that state; a state with a play step names what is on screen before it.
const EXPECTED:[string,string][]=[
 ['onboarding-first','Your business.'],
 ['send-review-lightning','Coffee and a pastry at the corner shop'],
 ['settings-menu','Back up or view your recovery phrase'],
];
const text=(html:string)=>html.replace(/<[^>]*>/g,'').replaceAll('&#x27;','\'').replaceAll('&quot;','"').replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&');

test('the gallery\'s state ids are this list, unique and in this order',()=>{
 const ids=STATES.map(state=>state.id);
 assert.equal(new Set(ids).size,ids.length,'unique');
 assert.deepEqual(ids,EXPECTED.map(([id])=>id));
});

test('every state renders from its fixture alone and shows its own words',()=>{
 for(const [id,phrase] of EXPECTED){
  const state=STATES.find(candidate=>candidate.id===id)!;
  const html=renderToStaticMarkup(createElement(Fragment,null,state.render()));
  assert.ok(text(html).includes(phrase),`${id}: ${phrase}`);
 }
});

test('every literal the gallery copies is still in the file it was copied from',()=>{
 for(const [file,literal] of COPIED)assert.ok(readFileSync(file,'utf8').includes(literal),`${file}: ${literal}`);
});

const read=(path:string)=>readFileSync(path,'utf8');
/** Every file an HTML entry reaches through static imports, import() and new URL(…, import.meta.url). */
function graph(html:string){
 const files=new Set<string>(),missing:string[]=[],queue=[...read(html).matchAll(/<script[^>]*\ssrc="\/([^"]+)"/g)].map(m=>resolve(dirname(html),m[1]!));
 for(const file of queue){
  if(files.has(file))continue;files.add(file);
  if(!/\.(ts|tsx|mjs|js)$/.test(file))continue;
  const source=read(file),specs=[...source.matchAll(/^\s*(?:import|export)(?!\s+type\b)(?:[^'";]*?\sfrom)?\s*['"]([^'"]+)['"]/gm),...source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g),...source.matchAll(/new URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g)].map(m=>m[1]!.replace(/\?.*$/,''));
  for(const spec of specs){
   if(!spec.startsWith('.'))continue;
   const base=resolve(dirname(file),spec),found=[base,base+'.ts',base+'.tsx',base+'/index.ts'].find(path=>existsSync(path)&&statSync(path).isFile());
   if(found)queue.push(found);else missing.push(`${relative('.',file)} -> ${spec}`);
  }
 }
 return {files:[...files].map(file=>relative('.',file).replaceAll('\\','/')),missing};
}
const GALLERY=/^app\/(gallery\/|gallery\.html$|vite\.gallery\.config\.ts$)/;

test('nothing app/index.html loads, statically or lazily, reaches a gallery file',()=>{
 const app=graph('app/index.html'),gallery=graph('app/gallery.html');
 assert.deepEqual(app.missing,[],'every relative import resolves, so the walk is complete');
 assert.ok(app.files.includes('app/src/RollupWallet.tsx')&&app.files.includes('app/src/SendReview.tsx'),'the walk follows import() into the wallet');
 assert.ok(gallery.files.includes('app/gallery/states.tsx')&&gallery.files.includes('app/src/SendReview.tsx'),'the same walk does find the gallery from its own page');
 assert.deepEqual(app.files.filter(file=>GALLERY.test(file)),[]);
});

test('the production build emits no gallery file and bundles no gallery module',async()=>{
 const result=await build({configFile:'app/vite.config.ts',logLevel:'silent',build:{write:false,emptyOutDir:false}});
 const outputs=(Array.isArray(result)?result:[result]).flatMap(bundle=>'output' in bundle?bundle.output:[]);
 assert.ok(outputs.some(item=>item.fileName==='index.html')&&outputs.some(item=>item.fileName==='sw.js'),'this is the app build');
 assert.deepEqual(outputs.filter(item=>/gallery/i.test(item.fileName)).map(item=>item.fileName),[]);
 const modules=outputs.flatMap(item=>item.type==='chunk'?item.moduleIds:[]).map(id=>relative('.',id).replaceAll('\\','/'));
 assert.ok(modules.includes('app/src/RollupWallet.tsx'));
 assert.deepEqual(modules.filter(id=>GALLERY.test(id)||/gallery/i.test(id)),[]);
});
