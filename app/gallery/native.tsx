import NativeAbout from '../src/NativeAbout.tsx';
import NativeResumePresentation from '../src/NativeResumePresentation.tsx';
import NativeTorHealth from '../src/NativeTorHealth.tsx';
import {NativeExternalLink} from '../src/NativeConnectionWarning.tsx';
import {Icon} from '../src/components.tsx';
import type {NativeTorHealthState} from '../src/native-tor-monitor.ts';
import {NATIVE_RETRY_LINE,nativePhase} from '../src/native-open.ts';
import {AT,Wallet,direct,native,noop,press,torReady,type GalleryState} from './parts.tsx';

const controls=<div className="native-wallet-controls"><NativeTorHealth health={torReady} compact onToggleTor={noop} onReconnect={noop}/><button className="native-wallet-lock" type="button" aria-label="Lock wallet"><Icon name="lock" size={19}/></button></div>;
const booting:NativeTorHealthState={status:{phase:'bootstrapping',generation:1,progress:'42%'},check:'idle'};
const resume={balance:'184,250 sats',unshielded:'12,000 sats',activity:[{title:'Sent privately',amount:'−2,100 sats',detail:'1 Dec 2026'}]};
const resumeCard=(phase:string,error:string)=><NativeResumePresentation snapshot={resume} at={AT-4*60*60*1000} now={AT} locale="en-GB" timeZone="UTC" phase={phase} error={error} onReconnect={noop} controls={<div className="app-header-status">{controls}</div>}/>;

export const NATIVE:GalleryState[]=[
 {id:'native-about',group:'native',render:()=><Wallet overlay={<NativeAbout onClose={noop}/>}/>},
 {id:'native-external-link',group:'native',render:()=><Wallet overlay={<NativeExternalLink url={'https://example.invalid/'+'a'.repeat(60)} onClose={noop}/>}/>},
 {id:'native-resume',group:'native',render:()=>resumeCard(nativePhase('tor','starting'),'')},
 {id:'native-resume-error',group:'native',render:()=>resumeCard(NATIVE_RETRY_LINE,'Tor is not ready.')},
 {id:'native-header',group:'native',render:()=><Wallet header={controls}/>},
 {id:'native-header-panel',group:'native',render:()=><Wallet header={controls}/>,play:[press('.native-tor-trigger')]},
 {id:'native-header-panel-direct',group:'native',render:()=><Wallet header={<div className="native-wallet-controls"><NativeTorHealth health={direct} compact onToggleTor={noop} onReconnect={noop} problem="Explorer unreachable"/></div>}/>,play:[press('.native-tor-trigger')]},
 {id:'native-tor-boot',group:'native',render:()=>native({setup:false,busy:true,torHealth:booting,phase:nativePhase('tor','starting')}),play:[press('.native-tor-trigger')]},
];
