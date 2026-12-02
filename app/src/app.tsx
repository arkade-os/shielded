import React,{lazy,Suspense} from 'react';
import {createRoot} from 'react-dom/client';
import {AppUpdatesProvider} from './AppUpdates.tsx';
import {RouteBoundary,knownPath,routeTitle} from './RouteBoundary.tsx';
import ShieldedHome from './ShieldedHome';
import WalletOnboarding from './WalletOnboarding';
import {routePath,routeScreen} from '../../src/routes.ts';
const RollupWallet=lazy(()=>import('./RollupWallet'));
const Disclose=lazy(()=>import('./Disclose'));
const NativeWallet=lazy(()=>import('./NativeWallet'));
declare const __NATIVE_BUILD__:boolean;

const path=routePath(location.pathname),route=routeScreen(path);
const loading=<div className="stock-page"><main className="stock-shell"><section className="stock-card stock-loading" aria-busy="true"><span className="stock-spinner" aria-hidden="true"/><h2>Loading wallet</h2></section></main></div>;
const walletLoading=<WalletOnboarding transport="browser" setup={false} busy phase="Opening your wallet" error="" phrase="" onPhraseChange={()=>{}} onCreate={()=>{}} onRestore={()=>{}} onReconnect={()=>{}}/>;
const nativeLoading=<WalletOnboarding transport="tor" setup={false} busy phase="Opening your wallet" error="" phrase="" onPhraseChange={()=>{}} onCreate={()=>{}} onRestore={()=>{}} onReconnect={()=>{}}/>;
if(!__NATIVE_BUILD__)document.title=routeTitle(path,document.title);
createRoot(document.getElementById('root')!).render(<AppUpdatesProvider>{__NATIVE_BUILD__?<RouteBoundary><Suspense fallback={nativeLoading}><NativeWallet/></Suspense></RouteBoundary>:<React.StrictMode><RouteBoundary>{route==='wallet'?<Suspense fallback={walletLoading}><RollupWallet/></Suspense>:route==='disclose'?<Suspense fallback={loading}><Disclose/></Suspense>:<ShieldedHome downloadOnly={path==='/download'} missing={!knownPath(path)}/>}</RouteBoundary></React.StrictMode>}</AppUpdatesProvider>);
