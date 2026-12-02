import React from 'react';
import {AppUpdateNotice} from './AppUpdates.tsx';

const TITLES:Record<string,string>={'/wallet':'Wallet','/rollup':'Wallet','/claim':'Wallet','/download':'Download','/verify':'Verify a payment','/watch':'Viewing access'};
export const knownPath=(path:string)=>path==='/'||path==='/index.html'||Object.hasOwn(TITLES,path);
export const routeTitle=(path:string,fallback:string)=>Object.hasOwn(TITLES,path)?`Shielded · ${TITLES[path]}`:knownPath(path)?fallback:'Not found · Shielded';

export class RouteBoundary extends React.Component<{children:React.ReactNode},{failed:boolean}>{
 state={failed:false};
 static getDerivedStateFromError(){return {failed:true};}
 render(){return this.state.failed?<div className="stock-page"><main className="stock-shell"><section className="stock-card" role="alert"><h1>Something went wrong</h1><p className="stock-muted">This screen stopped working; reloading opens it again.</p><button type="button" className="stock-primary" onClick={()=>location.reload()}>Reload</button><AppUpdateNotice/></section></main></div>:this.props.children;}
}
