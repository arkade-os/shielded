import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import express,{type Express} from 'express';
import androidSigning from '../src-tauri/android-signing.json' with {type:'json'};
import {NATIVE_DOWNLOAD_PATH,NATIVE_RELEASE_ENDPOINT,NATIVE_RELEASE_TAG,NATIVE_RELEASES_BASE,nativePackageFile} from './native-release.ts';
import {createNativeReleaseMirror,type NativeReleaseMirror} from './native-release-mirror.ts';
import {createNativeReleasesHandler} from './native-releases.ts';
import {routePath,routeScreen} from './routes.ts';

const assetLinks=Buffer.from(JSON.stringify([{relation:['delegate_permission/common.handle_all_urls','delegate_permission/common.get_login_creds'],target:{namespace:'android_app',package_name:androidSigning.packageName,sha256_cert_fingerprints:[androidSigning.certificateSha256.toUpperCase().match(/../g)!.join(':')]}}]));

// route-preloads.json comes from the build (app/vite.config.ts). Only a plain file name under assets/ reaches the header; a file that cannot be read or has the wrong shape leaves it out, and the page is served as before.
const PRELOADABLE=/^assets\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.(js|css)$/,PRELOAD_LIMIT=32;
function routePreloadLinks(web:string):Map<string,string>{
 let file:unknown;try{file=JSON.parse(readFileSync(join(web,'route-preloads.json'),'utf8'));}catch{return new Map();}
 const links=new Map<string,string>();if(!file||typeof file!=='object'||Array.isArray(file))return links;
 for(const screen of ['wallet','disclose']){
  const list=(file as Record<string,unknown>)[screen],entries=(Array.isArray(list)?list:[]).filter((entry):entry is string=>typeof entry==='string'&&PRELOADABLE.test(entry));
  // More than a screen ever needs means a broken build: no header at all, since a truncated list is harder to reason about than none.
  if(entries.length&&entries.length<=PRELOAD_LIMIT)links.set(screen,entries.map(entry=>entry.endsWith('.js')?`</${entry}>; rel=modulepreload; crossorigin`:`</${entry}>; rel=preload; as=style; crossorigin`).join(', '));
 }
 return links;
}

export function serveWeb(app:Express,web:string,data:string,mirror:NativeReleaseMirror=createNativeReleaseMirror({root:join(data,'native-releases')})):void{
 app.get(NATIVE_RELEASE_ENDPOINT,createNativeReleasesHandler({onRelease:release=>void mirror.sync(release)}));
 app.get(`${NATIVE_DOWNLOAD_PATH}/:tag/:file`,(req,res,next)=>{
  const {tag,file}=req.params;
  if(!NATIVE_RELEASE_TAG.test(tag)||!nativePackageFile(file)){res.status(404).end();return;}
  // Uncached, so the CDN stops redirecting as soon as this host has the file.
  const toGitHub=()=>{res.set('Cache-Control','no-store').redirect(302,`${NATIVE_RELEASES_BASE}/download/${tag}/${file}`);};
  const local=mirror.path(tag,file);
  if(!local){toGitHub();return;}
  res.sendFile(local,{headers:{
   'Cache-Control':'public, max-age=31536000, immutable',
   'Content-Type':file.endsWith('.apk')?'application/vnd.android.package-archive':'application/octet-stream',
   'Content-Disposition':`attachment; filename="${file}"`,
  }},error=>{if(!error)return;if(res.headersSent)next(error);else toGitHub();});
 });
 // setHeader and a Buffer keep the type exactly application/json, as Android documents; res.json would append a charset.
 app.get('/.well-known/assetlinks.json',(_req,res)=>res.setHeader('Content-Type','application/json').setHeader('Cache-Control','public, max-age=3600').send(assetLinks));
 const links=routePreloadLinks(web);
 app.get(['/','/download','/index.html','/wallet','/claim','/verify','/watch'],(req,res)=>{const screen=routeScreen(routePath(req.path)),link=screen&&links.get(screen);res.sendFile('index.html',{root:web,headers:{'Cache-Control':'no-cache',...(link?{Link:link}:{})}});});
 app.use('/assets',express.static(join(web,'assets'),{immutable:true,maxAge:'365d'}));
 app.get('/sw.js',(_req,res)=>res.sendFile('sw.js',{root:web,headers:{'Cache-Control':'private, no-cache'}}));
 app.use(express.static(web));
 // A page no route claims gets the shell, which renders "Page not found"; API, asset, download and non-navigation requests keep a plain 404.
 app.use((req,res,next)=>{if(req.method!=='GET'&&req.method!=='HEAD'||/^\/(api|assets|downloads)\//.test(req.path)||!req.get('accept')?.includes('text/html')){next();return;}res.status(404).sendFile('index.html',{root:web,headers:{'Cache-Control':'no-cache'}});});
}
