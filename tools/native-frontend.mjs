import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync,existsSync,mkdirSync,readFileSync,readdirSync,realpathSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

export const BUNDLED_RELEASE='https://github.com/arkade-os/shielded/releases/download/rollup-genesis-4-keys';
export const BUNDLED_CACHE='.deps/proving';
const CIRCUITS=['epoch-spend','epoch-join'],KINDS=['wasm','zkey'];
const sha256=path=>createHash('sha256').update(readFileSync(path)).digest('hex');

/** The two circuits a payment proves with, without the verifying keys: the app proves and never verifies. */
export function bundledProvingFiles(manifest){
 return CIRCUITS.flatMap(circuit=>KINDS.map(kind=>{
  const name=`${circuit}.${kind}`,digest=manifest.circuits?.[circuit]?.files?.[name];
  if(!/^[0-9a-f]{64}$/.test(digest??''))throw new Error(`The pinned manifest names no ${name} digest.`);
  return {name,digest};
 }));
}

function downloadProvingFiles(root,cache,missing){
 const pinned=join(cache,'pinned.json'),circuits={};
 for(const circuit of CIRCUITS){
  const files=Object.fromEntries(missing.filter(file=>file.name.startsWith(circuit+'.')).map(file=>[file.name,file.digest]));
  if(Object.keys(files).length)circuits[circuit]={files};
 }
 writeFileSync(pinned,JSON.stringify({circuits}));
 const result=spawnSync(process.execPath,[join(root,'tools/fetch-rollup-keys.mjs'),pinned,BUNDLED_RELEASE,cache],{cwd:root,stdio:'inherit'});
 if(result.error||result.status!==0)throw result.error??new Error(`tools/fetch-rollup-keys.mjs exited ${result.status}; the lines above say why.`);
}

/** Leaves every file of the pinned manifest in the cache, each checked against its digest, and loads only the ones that are absent or wrong. */
export function prepareProvingCache(root,{download=downloadProvingFiles}={}){
 const wanted=bundledProvingFiles(JSON.parse(readFileSync(join(root,'rollup-keys/genesis-4.json'),'utf8')));
 const cache=join(root,BUNDLED_CACHE);
 mkdirSync(cache,{recursive:true});
 const held=name=>existsSync(join(cache,name))?sha256(join(cache,name)):'';
 const missing=wanted.filter(file=>held(file.name)!==file.digest);
 if(missing.length){
  try{download(root,cache,missing);}
  catch(error){throw new Error(`Could not load ${missing.map(file=>file.name).join(', ')} into ${BUNDLED_CACHE}: ${error.message} Put the published files there to build without a network.`);}
  for(const file of missing)if(held(file.name)!==file.digest)throw new Error(`${file.name} does not match the pinned manifest; not building with it.`);
 }
 return wanted;
}

export function copyProvingFiles(root,wanted){
 const out=join(root,'app/dist/proving');
 mkdirSync(out,{recursive:true});
 for(const file of wanted)copyFileSync(join(root,BUNDLED_CACHE,file.name),join(out,file.digest+'.bin'));
}

function buildPage(root){
 const result=spawnSync(process.execPath,['node_modules/vite/bin/vite.js','build','--config','app/vite.config.ts'],{cwd:root,env:{...process.env,SHIELDED_NATIVE:'1'},stdio:'inherit'});
 if(result.error)throw result.error;
 if(result.status!==0)process.exit(result.status??1);
}

/** The package is only worth its size if it really carries the four pinned files, so a build that staged anything else stops here. */
export function checkStagedFiles(root){
 const wanted=bundledProvingFiles(JSON.parse(readFileSync(join(root,'rollup-keys/genesis-4.json'),'utf8'))),out=join(root,'app/dist/proving');
 const staged=existsSync(out)?readdirSync(out).sort():[],names=wanted.map(file=>file.digest+'.bin').sort();
 if(staged.join(' ')!==names.join(' '))throw new Error(`app/dist/proving holds ${staged.join(', ')||'nothing'}, not the four pinned proving files.`);
 for(const file of wanted)if(sha256(join(out,file.digest+'.bin'))!==file.digest)throw new Error(`The staged ${file.name} does not match the pinned manifest; not building with it.`);
}

export function main(root,{build=buildPage}={}){
 const wanted=prepareProvingCache(root);
 build(root);
 copyProvingFiles(root,wanted);
 checkStagedFiles(root);
}

if(process.argv[1]&&realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
 try{main(fileURLToPath(new URL('..',import.meta.url)));}catch(error){console.error(error.message);process.exitCode=1;}
}
