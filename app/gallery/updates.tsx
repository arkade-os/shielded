import {AndroidAppUpdateDialog} from '../src/AndroidAppUpdate.tsx';
import {DesktopUpdateNotice,NativeUpdateLink} from '../src/AppUpdates.tsx';
import type {UpdateController,UpdateState} from '../src/android-updates.ts';
import {RELEASE,Wallet,noop,type GalleryState} from './parts.tsx';

const state=(o:Partial<UpdateState>={}):UpdateState=>({phase:'available',release:RELEASE,received:0,total:RELEASE.androidUpdate!.bytes,networkReady:true,torReady:true,error:'',...o});
const dialog=(o:Partial<UpdateState>={})=><Wallet overlay={<AndroidAppUpdateDialog state={state(o)} onClose={noop} onUpdate={noop} onCancel={noop}/>}/>;
const installed={...state(),info:{}},desktop:UpdateController={getSnapshot:()=>installed,subscribe:()=>noop,setRelease:noop,refresh:()=>Promise.resolve(),update:()=>Promise.resolve(),cancel:noop,visibilityChanged:noop,stop:noop};

export const UPDATES:GalleryState[]=[
 {id:'update-available',group:'updates',render:()=>dialog()},
 {id:'update-staged',group:'updates',render:()=>dialog({staged:{id:'x'}})},
 {id:'update-downloading',group:'updates',render:()=>dialog({phase:'downloading',received:12_000_000})},
 {id:'update-failed',group:'updates',render:()=>dialog({phase:'failed',error:'Tor download timed out',networkReady:false})},
 {id:'update-desktop-installing',group:'updates',render:()=><Wallet overlay={<AndroidAppUpdateDialog state={state({phase:'installing'})} desktop onClose={noop} onUpdate={noop} onCancel={noop}/>}/>},
 {id:'update-link-dark',group:'updates',render:()=><div className="wallet-onboarding"><NativeUpdateLink tone="dark"/></div>},
 {id:'update-desktop',group:'updates',render:()=><Wallet header={<DesktopUpdateNotice controller={desktop} onOpen={noop}/>}/>},
];
