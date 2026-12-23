import {useState,type ReactNode} from 'react';
import ShieldedHome from '../src/ShieldedHome.tsx';
import {Results} from '../src/Disclose.tsx';
import {NativeDownloadsContent} from '../src/NativeDownloads.tsx';
import {RouteBoundary} from '../src/RouteBoundary.tsx';
import type {Disclosure,IncomingNote} from '../../packages/protocol/src/rollup/disclosure.ts';
import type {RollupEpochRecord} from '../../packages/protocol/src/rollup/epoch-record.ts';
import {AT,RELEASE,SHIELDED,TXID,press,until,type GalleryState} from './parts.tsx';

const page=(children:ReactNode)=><div className="stock-page"><main className="stock-shell">{children}</main></div>;
const disclosure:Disclosure={v:1,to:SHIELDED,notes:[{index:33,amount:25_000n,asset:0n,rho:7n}]};
const batch:RollupEpochRecord={kind:'spend',slots:[],noteBlockRoot:'0x01',txid:TXID,at:AT};
const received=(index:number,deposit:boolean):IncomingNote=>({batch:1,index,amount:25_000n,asset:0n,deposit,txid:TXID,at:AT});
const downloads=<div className="shielded-home sh-download-page"><main><NativeDownloadsContent release={RELEASE} heading="h1"/></main></div>;
const settled=(selector:string)=>async(root:HTMLElement)=>{await until(()=>root.ownerDocument.querySelector<HTMLElement>(selector)??undefined);};
const openGuides=async(root:HTMLElement)=>{
 await until(()=>root.ownerDocument.querySelector<HTMLElement>('details')??undefined);
 for(const details of root.ownerDocument.querySelectorAll('details'))details.open=true;
};
/** The boundary catches a child that throws while React renders it, so the state reaches it through a state change, not a throw on the server. */
function Boom(){
 const [broken,setBroken]=useState(false);
 if(broken)throw new Error('the gallery asked this screen to fail');
 return <button type="button" className="stock-primary" onClick={()=>setBroken(true)}>Break this screen</button>;
}

export const PUBLIC:GalleryState[]=[
 {id:'public-landing',group:'public',render:()=><ShieldedHome/>,play:[settled('.sh-status.is-open')]},
 {id:'public-download',group:'public',render:()=><ShieldedHome downloadOnly/>,play:[settled('.nd-release[aria-busy="false"]')]},
 {id:'public-missing',group:'public',render:()=><ShieldedHome missing/>},
 {id:'public-downloads-ready',group:'public',render:()=>downloads,play:[openGuides]},
 {id:'public-downloads-qr',group:'public',render:()=>downloads,play:[press('.nd-qr-button')]},
 {id:'public-verify-checked',group:'public',render:()=>page(<Results checked={{disclosure,ok:[true],batches:{1:batch},pool:'abcd'}}/>)},
 {id:'public-verify-unproven',group:'public',render:()=>page(<Results checked={{disclosure,ok:[false],batches:{},pool:undefined}}/>)},
 {id:'public-watch',group:'public',render:()=>page(<Results watched={{address:SHIELDED,notes:[received(3,true),received(4,false)]}}/>)},
 {id:'public-crash',group:'public',render:()=><RouteBoundary>{page(<Boom/>)}</RouteBoundary>,play:[press('.stock-primary')]},
];
