import WalletSettings from '../src/WalletSettings.tsx';
import WalletEntrance from '../src/WalletEntrance.tsx';
import type WalletOnboarding from '../src/WalletOnboarding.tsx';
import {deviceLockName} from '../src/PasskeyFallbackSheet.tsx';
import {walletSyncProgressLabel} from '../src/wallet-opening-progress.ts';
import {OFFLINE_TEXT,OPEN_RETRY_LINE,WALLET_EXISTS,earlyPhraseOffered,passkeyNextStep,passkeyUserName,poolWaitLine} from '../src/shielded-page.ts';
import {nativePhase} from '../src/native-open.ts';
import {AT,T,Wallet,direct,native,noop,onboarding,panel,passkey,press,type GalleryState} from './parts.tsx';

const showPhrase=(o:{error?:string;phase?:string})=>earlyPhraseOffered({secret:'held',restoring:false,error:'',phase:'ready',...o})?noop:undefined;
const opening=(phase:string,pool='ready',o:Partial<Parameters<typeof WalletOnboarding>[0]>={})=>onboarding({setup:false,opening:true,busy:true,phase,onShowPhrase:showPhrase({phase:pool,error:o.error}),...o});

export const FIRST_RUN:GalleryState[]=[
 {id:'onboarding-first',group:'first-run',render:()=>onboarding()},
 {id:'onboarding-first-passkeys',group:'first-run',render:()=>onboarding({passkey})},
 {id:'onboarding-passkey-step',group:'first-run',render:()=>onboarding({passkey}),play:[press('[data-opens="passkey"]')]},
 {id:'onboarding-restore-step',group:'first-run',render:()=>onboarding({passkey}),play:[press('[data-opens="restore"]')]},
 {id:'onboarding-opening-connection',group:'first-run',render:()=>opening(walletSyncProgressLabel({stage:'request',request:'status',attempt:1}))},
 {id:'onboarding-opening-history',group:'first-run',render:()=>opening(walletSyncProgressLabel({stage:'history',from:0,through:120,total:480}))},
 {id:'onboarding-opening-retrying',group:'first-run',render:()=>opening(walletSyncProgressLabel({stage:'waiting',request:'history',attempt:2,retryInMs:8000}))},
 {id:'onboarding-opening-verifying',group:'first-run',render:()=>opening(walletSyncProgressLabel({stage:'verifying',through:480}))},
 {id:'onboarding-opening-pool-starting',group:'first-run',render:()=>opening(poolWaitLine('starting')!,'starting')},
 {id:'onboarding-opening-pool-stopped',group:'first-run',render:()=>opening(poolWaitLine('blocked')!,'blocked',{stalled:true})},
 {id:'onboarding-opening-retry-failed',group:'first-run',render:()=>opening(OPEN_RETRY_LINE,'ready',{stalled:true,error:T.noAnswer})},
 {id:'onboarding-startup-error',group:'first-run',render:()=>onboarding({setup:false,phase:T.couldNotOpen,error:OFFLINE_TEXT,onShowPhrase:showPhrase({error:OFFLINE_TEXT})})},
 {id:'onboarding-startup-error-phrase',group:'first-run',render:()=>onboarding({setup:false,phase:T.couldNotOpen,error:OFFLINE_TEXT,onShowPhrase:showPhrase({error:OFFLINE_TEXT}),children:<div className="stock-page stock-phrase-host"><WalletSettings view="phrase" title={T.phrase} returnTo="[data-show-phrase]" onClose={noop}>{panel()}</WalletSettings></div>})},
 {id:'onboarding-wallet-exists',group:'first-run',render:()=>onboarding({error:WALLET_EXISTS,onReload:noop})},
 {id:'onboarding-wallet-loaded',group:'first-run',render:()=>onboarding({error:T.walletLoaded})},
 {id:'onboarding-passkey-restore-unavailable',group:'first-run',render:()=>onboarding({error:passkeyNextStep(Object.assign(new Error('PRF unavailable'),{name:'PrfUnavailable'}),'restore')!.message})},
 {id:'onboarding-confirm-passkey',group:'first-run',render:()=>onboarding({passkey,confirm:{onConfirm:noop,onStartOver:noop}})},
 {id:'onboarding-unlock-browser',group:'first-run',render:()=>onboarding({unlock:{label:passkeyUserName(AT),onUnlock:noop,onUsePhrase:noop}})},
 {id:'onboarding-unlock-replace',group:'first-run',render:()=>onboarding({unlock:{label:passkeyUserName(AT),onUnlock:noop,onUsePhrase:noop}}),play:[press('button','Use recovery phrase instead')]},
 {id:'onboarding-native-tor-starting',group:'first-run',render:()=>native({setup:false,busy:true,torHealth:undefined,phase:nativePhase('tor','starting')})},
 {id:'onboarding-native-waiting',group:'first-run',render:()=>native({torHealth:{status:{phase:'error',generation:0},check:'idle'}})},
 {id:'onboarding-native-tor',group:'first-run',render:()=>native({setup:false,phase:nativePhase('tor','paused')})},
 {id:'onboarding-native-direct',group:'first-run',render:()=>native({setup:false,torHealth:direct,phase:nativePhase('direct','paused')})},
 {id:'onboarding-native-setup',group:'first-run',render:()=>native({passkey})},
 {id:'onboarding-native-setup-starting',group:'first-run',render:()=>native({passkey,torHealth:undefined,phase:nativePhase('tor','starting')})},
 {id:'onboarding-native-pending-setup',group:'first-run',render:()=>native({passkey,pendingSetup:true})},
 {id:'onboarding-native-unlock',group:'first-run',render:()=>native({unlock:{label:deviceLockName('android'),onUnlock:noop,onUsePhrase:noop}})},
 {id:'onboarding-native-lost',group:'first-run',render:()=>native({lost:{detail:T.lost,onErase:noop}})},
 {id:'onboarding-native-lost-replace',group:'first-run',render:()=>native({lost:{detail:T.lost,onErase:noop}}),play:[press('button','Restore with recovery phrase')]},
 {id:'onboarding-native-lost-erase',group:'first-run',render:()=>native({lost:{detail:T.lost,onErase:noop}}),play:[press('button','Erase this device’s wallet data')]},
 {id:'onboarding-privacy',group:'first-run',render:()=>onboarding(),play:[press('.wallet-onboarding-footer summary')]},
 {id:'onboarding-entrance',group:'first-run',render:()=><WalletEntrance><Wallet/></WalletEntrance>},
];
