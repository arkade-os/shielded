import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {createElement,isValidElement,Children,type ReactElement,type ReactNode} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {AppUpdatesProvider} from '../app/src/AppUpdates.tsx';
import {RouteBoundary,routeTitle} from '../app/src/RouteBoundary.tsx';
import {routePath,routeScreen} from '../app/src/routes.ts';

test('a path opens the wallet, the viewing page or neither, whatever its trailing slashes',()=>{
 for(const [pathname,screen] of [['/wallet','wallet'],['/wallet/','wallet'],['/rollup','wallet'],['/claim//','wallet'],['/verify','disclose'],['/watch/','disclose'],['/','none'],['','none'],['/download','none'],['/elsewhere','none'],['/wallet/extra','none'],['/Wallet','none']] as const)assert.equal(routeScreen(routePath(pathname))??'none',screen,pathname);
 assert.equal(routePath('///'),'/');assert.equal(routePath('/watch/'),'/watch');
});

const crashed=()=>{const boundary=new RouteBoundary({children:null});boundary.state=RouteBoundary.getDerivedStateFromError();return boundary.render() as ReactElement;};
const find=(node:ReactNode,type:string):ReactElement<{onClick?:()=>void;children?:ReactNode}>|undefined=>{
 for(const child of Children.toArray(node)){if(!isValidElement<{children?:ReactNode}>(child))continue;if(child.type===type)return child as never;const nested=find(child.props.children,type);if(nested)return nested;}
};

test('a render crash shows a styled panel with Reload and no update offer when none is known',t=>{
 const html=renderToStaticMarkup(createElement(AppUpdatesProvider,null,crashed()));
 assert.match(html,/class="stock-page"/);assert.match(html,/Something went wrong/);assert.match(html,/<button[^>]*>Reload<\/button>/);
 assert.doesNotMatch(html,/Update available/);
 let reloads=0;const previous=Object.getOwnPropertyDescriptor(globalThis,'location');
 Object.defineProperty(globalThis,'location',{configurable:true,value:{reload:()=>{reloads++;}}});
 t.after(()=>{if(previous)Object.defineProperty(globalThis,'location',previous);else Reflect.deleteProperty(globalThis,'location');});
 find(crashed(),'button')!.props.onClick!();assert.equal(reloads,1);
});

test('a healthy route renders its children unchanged',()=>{
 assert.equal(renderToStaticMarkup(createElement(RouteBoundary,null,createElement('p',null,'wallet'))),'<p>wallet</p>');
});

test('each route names itself in the document title, the landing keeps its own, and an unknown address says it was not found',()=>{
 const landing='Shielded · Bitcoin notes on Arkade';
 for(const [path,title] of [['/wallet','Shielded · Wallet'],['/rollup','Shielded · Wallet'],['/claim','Shielded · Wallet'],['/download','Shielded · Download'],['/verify','Shielded · Verify a payment'],['/watch','Shielded · Viewing access'],['/',landing],['/index.html',landing],['/elsewhere','Not found · Shielded'],['/wallet/extra','Not found · Shielded']] as const)assert.equal(routeTitle(path,landing),title,path);
 const main=readFileSync(new URL('../app/src/app.tsx',import.meta.url),'utf8');
 assert.match(main,/import \{RouteBoundary,knownPath,routeTitle\} from '\.\/RouteBoundary\.tsx';/);assert.match(main,/if\(!__NATIVE_BUILD__\)document\.title=routeTitle\(path,document\.title\);/);
 assert.ok(main.includes(':<ShieldedHome downloadOnly={path===\'/download\'} missing={!knownPath(path)}/>}'),'every path no route claims renders the not-found view');
 assert.doesNotMatch(main,/class RouteBoundary|NativeUpdateLink/);
});

test('an app that fails to load shows the crash screen\'s shape, built without React, with a Reload button',()=>{
 const entry=readFileSync(new URL('../app/src/main.tsx',import.meta.url),'utf8'),boundary=readFileSync(new URL('../app/src/RouteBoundary.tsx',import.meta.url),'utf8');
 assert.match(boundary,/<div className="stock-page"><main className="stock-shell"><section className="stock-card" role="alert"><h1>[^<]*<\/h1><p className="stock-muted">[^<]*<\/p><button type="button" className="stock-primary" onClick=\{\(\)=>location\.reload\(\)\}>Reload<\/button>/,'the shape this screen copies');
 const failed=/try\{await import\('\.\/app(?:\.tsx)?'\);\}\s*catch\(error\)\{([^\n]*)\}/.exec(entry)?.[1]??'';
 for(const part of ["el('div','stock-page',el('main','stock-shell',card))","el('section','stock-card',el('h1','','Shielded could not load'),el('p','stock-muted','Check your connection, then reload this page.'),button)","button=el('button','stock-primary','Reload')","button.type='button'","button.onclick=()=>location.reload()","card.setAttribute('role','alert')",'throw error;'])assert.ok(failed.includes(part),part);
});
