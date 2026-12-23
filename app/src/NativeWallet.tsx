import {lazy,Suspense,useCallback,useEffect,useRef,useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {getCurrent,onOpenUrl} from '@tauri-apps/plugin-deep-link';
import {bytesToHex} from '@noble/hashes/utils.js';
import {base64urlnopad} from '@scure/base';
import {parseMasterSecret} from '../../packages/protocol/src/wallet-keys.ts';
import {createPasskeySeed,passkeyRpId,restorePasskeySeed,type PasskeyFallback,type PasskeyWordCount} from '../../packages/protocol/src/passkey.ts';
import {installNativeTransport,nativeNetwork,type NativeMode,type NativeStatus} from '../../src/native/index.ts';
import {watchNativeWake} from '../../src/native/transport.ts';
import {installedBuild} from './installed-build.ts';
import {writeWalletClipboard} from './wallet-clipboard.ts';
import {createNativeStorage} from './native-storage.ts';
import {createNativeCleanup} from './native-cleanup.ts';
import {createNativeViewHandoff,currentNativeWalletView,isNativeWalletViewActive,nativeWalletPresentation,type NativeWalletView} from './native-view-handoff.ts';
import {NATIVE_FOREGROUND_HOLD,NATIVE_POOL_RETRY_LINE,NATIVE_RETRY_LINE,createNativeRetry,isNativeConnection,nativeConnectionError,nativeForegroundHold,nativePhase,openNativeVault,reopenNativeForeground,resumeNativeForeground,type NativeStartupFailure} from './native-open.ts';
import {saveNativeSetup} from './native-setup.ts';
import {commitNativeSetup,waitNativePasskeyForeground} from './native-passkey-operation.ts';
import {nativePasskeys,nativePasskeySupport,type NativePasskeySupport} from './native-passkeys.ts';
import {passkeyRecord} from './passkey-record.ts';
import {nativeVaultState,pendingNativeSetup} from './native-setup-journal.ts';
import {passkeyFailureView,passkeyUserName} from './shielded-page.ts';
import {deviceLockFallback,lockedReadBack,lockedSecretCache,lockedSecretCreate,newLockedSecret,readNativeSecret,restoreOverLock,unlockError} from './native-locked.ts';
import PasskeyFallbackSheet,{deviceLockName} from './PasskeyFallbackSheet.tsx';
import {clearNativeWalletData,RESET_PENDING} from './native-reset.ts';
import NativeConnectionWarning,{NativeExternalLink} from './NativeConnectionWarning.tsx';
import {createNativeTorMonitor,type NativeTorHealthState} from './native-tor-monitor.ts';
import WalletOnboarding from './WalletOnboarding.tsx';
import NativeTorHealth from './NativeTorHealth.tsx';
import type {WalletConnection} from './RollupWallet.tsx';
import NativeResumePresentation from './NativeResumePresentation.tsx';
import {createNativeResumePresentation,readNativeResume,saveNativeResume,type NativeResumeSnapshot} from './native-resume-presentation.ts';
import {AppUpdateNotice} from './AppUpdates.tsx';
import {Icon} from './components.tsx';
import {clearNativeTransientDocument} from './wallet-recovery.ts';
import {watchPaymentDeepLinks,type IncomingPayment} from './native-deeplink.ts';
import {registerAndroidInstallPreparation} from './android-updates.ts';
import {watchPageVisibility} from './page-visibility.ts';

installNativeTransport();
const loadWallet=()=>import('./RollupWallet');
const Wallet=lazy(loadWallet);
const getSecret=()=>invoke<string|null>('plugin:shielded-platform|secret_get');
const putSecret=(value:string)=>invoke<void>('plugin:shielded-platform|secret_set',{value});
const createSecret=(value:string)=>invoke<void>('plugin:shielded-platform|secret_create',{value});
const forgetDiagnostics=()=>invoke<void>('native_forget_diagnostics');
// Inside the reset window, so a wallet that leaves the device never leaves the host's log behind.
const clearSecret=async()=>{await invoke<void>('plugin:shielded-platform|secret_clear');await forgetDiagnostics();};
const lockedSecret=lockedSecretCache();
const LOCK_PLATFORM=typeof __NATIVE_PLATFORM__==='string'&&__NATIVE_PLATFORM__.startsWith('windows')?'windows':'android';
const PASSKEY_RP_ID=passkeyRpId(globalThis.__SHIELDED_NATIVE__!.poolOrigin,location.hostname);
type Session={onResumeSnapshot?:(snapshot:NativeResumeSnapshot,at?:number)=>void;onScannerIntentChange?:(requested:boolean)=>void;onResumeScannerHandled?:(token:number)=>void;generation:number;cache:ReturnType<typeof createNativeStorage>;resumed:boolean;onReady?:()=>void;onStartupFailure?:(message:string,kind?:NativeStartupFailure)=>void;onStartupStage?:(message:string)=>void;words?:string};
const clearTransientDocument=()=>clearNativeTransientDocument(document.documentElement,[...document.querySelectorAll('[inert]')]);

export default function NativeWallet(){
 const [views,setViews]=useState<{shown?:NativeWalletView<Session>;candidate?:NativeWalletView<Session>}>({}),[phase,setPhase]=useState('Opening Shielded'),[error,setError]=useState('');
 const [reconnecting,setReconnecting]=useState(false);
 const presentation=nativeWalletPresentation(views,reconnecting),shown=presentation.shown,candidate=presentation.views.find(item=>item.view===views.candidate)?.view,session=shown?.session;
 const [setup,setSetup]=useState(false),[phrase,setPhrase]=useState(''),[busy,setBusy]=useState(true);
 const [torHealth,setTorHealth]=useState<NativeTorHealthState>({status:{phase:'idle',generation:0},check:'idle'}),[walletConnection,setWalletConnection]=useState<WalletConnection>();
 const [externalLink,setExternalLink]=useState('');
 const [paymentRequest,setPaymentRequest]=useState<IncomingPayment>();
 const [confirmDirect,setConfirmDirect]=useState(false),[switching,setSwitching]=useState(false),[saving,setSaving]=useState(false);
 const [resetPending,setResetPending]=useState(()=>localStorage.getItem(RESET_PENDING)==='1');
 const [passkeySupport,setPasskeySupport]=useState<NativePasskeySupport>(),[setupIntent,setSetupIntent]=useState<ReturnType<typeof pendingNativeSetup>>();
 const [fallbackName,setFallbackName]=useState(''),[unlock,setUnlock]=useState<{gone:boolean}>(),[lost,setLost]=useState<string>(),fallback=useRef<PasskeyFallback|undefined>(undefined),setupWords=useRef<string|undefined>(undefined),unlockHeld=useRef<Error|undefined>(undefined);
 const selectedMode=useRef<NativeMode|undefined>(undefined),transition=useRef(false),clearing=useRef(false),creating=useRef<Promise<void>|undefined>(undefined);
 const setupOperation=useRef<{controller:AbortController;expected:NativeStatus}|undefined>(undefined);
 const cancelSetup=useCallback(()=>{const operation=setupOperation.current;if(!operation)return;setupOperation.current=undefined;operation.controller.abort();setSaving(!!creating.current);},[]);
 const setupAllowed=useRef(false);
 const active=useRef<Session|undefined>(undefined),attempt=useRef(0),cleanup=useRef(createNativeCleanup()),closed=useRef<Promise<void>>(Promise.resolve()),manualLock=useRef(false);
 const resumeRevision=useRef(0),nativeForeground=useRef(true);
 const pageVisible=useRef(!document.hidden);
 const pageForeground=useCallback(()=>pageVisible.current&&!document.hidden,[]);
 const resumeMemory=useRef(createNativeResumePresentation()),resumeTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
 const [,setResumeRender]=useState(0);
 const clearResume=useCallback(()=>{clearTimeout(resumeTimer.current);resumeMemory.current.clear();setResumeRender(value=>value+1);},[]);
 const freezeResume=useCallback(()=>{
  resumeMemory.current.freeze();clearTimeout(resumeTimer.current);const ticket=resumeMemory.current.ticket;
  resumeTimer.current=setTimeout(()=>{resumeMemory.current.expire(ticket);setResumeRender(value=>value+1);},resumeMemory.current.remaining);
  setResumeRender(value=>value+1);
 },[]);
 const paymentRequestRevision=useRef(0),paymentRequestPending=useRef(false);
 const connectionPending=useRef(false);
 const openingOperation=useRef<Promise<void>|undefined>(undefined);
 const openingGeneration=useRef<number|undefined>(undefined);
 const pressedOpening=useRef(false);
 const healthExpired=useRef(false),noWallet=useRef(false);
 const fail=(cause:unknown)=>setError(cause instanceof Error?cause.message:String(cause));
 const reopen=useRef<(fresh:boolean)=>void>(()=>{});
 const retry=useRef(createNativeRetry(fresh=>reopen.current(fresh),()=>pageForeground()&&nativeForeground.current&&!openingOperation.current&&!manualLock.current&&!clearing.current&&!transition.current&&!creating.current&&!setupOperation.current&&localStorage.getItem(RESET_PENDING)!=='1'));
 const retryLater=(options?:{connection?:boolean})=>{if(retry.current.schedule(options))setPhase(options?.connection===false?NATIVE_POOL_RETRY_LINE:NATIVE_RETRY_LINE);};
 const handoff=useRef(createNativeViewHandoff<Session>(shutdown=>{
  const closing=cleanup.current.add(shutdown);closed.current=Promise.all([closed.current.catch(()=>{}),closing]).then(()=>{});void closed.current.catch(fail);
 }));
 const liveShown=useCallback(()=>{
  const {shown,candidate}=handoff.current.snapshot,view=currentNativeWalletView(shown);
  return view&&!candidate&&active.current===view.session&&!openingOperation.current?view:undefined;
 },[]);
 const retained=useCallback(async()=>{
  const view=liveShown();if(!view)return false;
  const status=await nativeNetwork.status().catch(()=>undefined);
  return !!status&&status.phase==='ready'&&status.generation===view.session.generation&&selectedMode.current!==undefined&&(status.mode??'tor')===selectedMode.current&&liveShown()===view;
 },[liveShown]);
 const pause=useCallback(()=>{
  cancelSetup();retry.current.cancel();
  clearResume();clearTransientDocument();
  ++attempt.current;
  connectionPending.current=true;setReconnecting(false);
  setupAllowed.current=false;setSetup(false);
  const previous=active.current;active.current=undefined;setupWords.current=undefined;if(previous)previous.words=undefined;
  const retiring=handoff.current.retire(false);setViews(handoff.current.snapshot);
  const pending=openingOperation.current;setBusy(false);setPhase(nativePhase(selectedMode.current,'paused'));
  // An ambiguous vault write must settle before a new open reconciles its metadata.
  const pendingWrite=creating.current;
  const paused=nativeNetwork.pause();void paused.catch(()=>{});
  const closing=cleanup.current.add(async()=>{await pendingWrite?.catch(()=>{});await paused.catch(()=>nativeNetwork.pause());},async()=>{for(const view of retiring)await view.shutdown?.();await previous?.cache.flush();});
  closed.current=Promise.all([closed.current.catch(()=>{}),closing,pending]).then(()=>{}).finally(()=>previous?.cache.clearMemory());
  void closed.current.catch(fail);return closed.current;
 },[clearResume,cancelSetup]);
 const suspend=useCallback(()=>{
  cancelSetup();
  if(handoff.current.snapshot.shown&&!handoff.current.snapshot.shown.retired)freezeResume();
  clearTransientDocument();
  ++attempt.current;connectionPending.current=true;setReconnecting(true);
  setupAllowed.current=false;setSetup(false);setBusy(false);setPhase(nativePhase(selectedMode.current,'reconnecting'));
  const previous=active.current,pending=openingOperation.current,pendingWrite=creating.current;
  const retiring=handoff.current.retire(true);setViews(handoff.current.snapshot);
  const paused=nativeNetwork.pause(true);void paused.catch(()=>{});
  const closing=cleanup.current.add(async()=>{await pendingWrite?.catch(()=>{});await paused.catch(()=>nativeNetwork.pause());},async()=>{for(const view of retiring)await view.shutdown?.();await previous?.cache.flush();});
  closed.current=Promise.all([closed.current.catch(()=>{}),closing,pending]).then(()=>{});
  void closed.current.catch(fail);return closed.current;
 },[freezeResume,cancelSetup]);
 useEffect(()=>{let live=true;void nativePasskeySupport().then(support=>{if(live)setPasskeySupport(support);},()=>{if(live)setPasskeySupport({available:false,reason:'Passkeys are unavailable on this device. Use a recovery phrase to create or restore a wallet.'});});return()=>{live=false;};},[]);
 useEffect(()=>registerAndroidInstallPreparation(async()=>{
  if(clearing.current||localStorage.getItem(RESET_PENDING)==='1')throw new Error('The wallet is being cleared. Finish that operation before installing an update.');
  manualLock.current=true;setConfirmDirect(false);try{await pause();}finally{lockedSecret.forget();}
  if(clearing.current||localStorage.getItem(RESET_PENDING)==='1')throw new Error('The wallet is being cleared. Finish that operation before installing an update.');
 }),[pause]);
 const finishReset=useCallback(()=>{
  if(openingOperation.current)return openingOperation.current;
  lockedSecret.forget();clearing.current=true;setResetPending(true);setBusy(true);setError('');setPhase('Finishing wallet reset');
  const run=(async()=>{
   try{
    await nativeNetwork.pause();
    await clearNativeWalletData(clearSecret,{onBlocked:()=>setPhase('Waiting for wallet data to close')});
    location.reload();
   }catch(cause){
    setBusy(false);fail(cause);throw cause;
   }
  })();
  openingOperation.current=run.finally(()=>{openingOperation.current=undefined});return openingOperation.current;
 },[]);
 // Only a person's press and the later automatic tries ask for a new Tor client; an options object, so an event handler or a
 // promise result passed in by mistake can never ask for one.
 const open=useCallback((options?:{fresh?:boolean;auto?:boolean})=>{
  const fresh=options?.fresh===true;
  if(setupOperation.current)return Promise.resolve();
  if(openingOperation.current)return openingOperation.current;
   if(!pageForeground()||!nativeForeground.current){setBusy(false);setPhase(!pageForeground()?nativePhase(selectedMode.current,'paused'):NATIVE_FOREGROUND_HOLD);return Promise.resolve();}
   if(localStorage.getItem(RESET_PENDING)==='1')return finishReset();
   if(manualLock.current||clearing.current){setBusy(false);setPhase(nativePhase(selectedMode.current,'paused'));return Promise.resolve();}
  retry.current.cancel();
  // A wallet still waiting to be shown owns the handoff's candidate slot; staging a second one over it throws.
  if(handoff.current.snapshot.candidate)void suspend().catch(fail);
  const previousClose=closed.current;
  const resume=active.current;
  let again=false;
  const run=(async()=>{
   healthExpired.current=false;pressedOpening.current=fresh&&!options?.auto;
   // A vault that answered "no wallet" last time keeps its form up and usable, so the words being typed into it are not lost to a try of our own.
   const mine=++attempt.current;connectionPending.current=true;setupAllowed.current=false;setSetup(!resume&&noWallet.current);setUnlock(undefined);setLost(undefined);setBusy(!resume&&!noWallet.current);setReconnecting(!!resume);setError('');
   void loadWallet().catch(()=>{});
  try{
   setPhase(resume||cleanup.current.busy?'Closing previous wallet operations':nativePhase(selectedMode.current,'starting'));
   await cleanup.current.drain();
   if(mine!==attempt.current)return;
   await previousClose.catch(()=>{});
   const mode=selectedMode.current??=await nativeNetwork.hostMode().catch((cause:unknown)=>{throw nativeConnectionError(cause instanceof Error?cause.message:String(cause),cause);});
    if(mine!==attempt.current||!pageForeground()||!nativeForeground.current||manualLock.current||clearing.current)return;
   setPhase(mode==='tor'?(resume?'Checking Tor readiness':'Connecting to Tor'):'Opening direct connection');
    const generationGuard=()=>mine===attempt.current&&pageForeground()&&nativeForeground.current&&!manualLock.current&&!clearing.current&&!healthExpired.current;
   const read:{locked?:boolean}={};
   let reconciled:ReturnType<typeof nativeVaultState>|undefined;
   const vaultState=(value:string|null)=>reconciled??=nativeVaultState(localStorage,value,!!read.locked);
   const opened=await openNativeVault(async()=>{
    const status=await nativeNetwork.start(mode,fresh);
    if(status.phase==='ready')openingGeneration.current=status.generation;
    return status;
   },()=>readNativeSecret(getSecret,lockedSecret,unlockHeld,localStorage,read),generationGuard,{mode,current:generationGuard},value=>{
    const {pending,lost}=vaultState(value);setSetupIntent(pending);noWallet.current=value===null&&lost===undefined;
    // The form stands while the connection starts; what needs the connection stays disabled, and setup is allowed only once it is ready.
    if(!resume&&(value===null||lost!==undefined)){clearResume();setBusy(false);setSetup(true);if(lost!==undefined)setLost(lost);}
    else if(!resume&&value!==null){setSetup(false);setBusy(true);const saved=readNativeResume(localStorage,value);if(saved){resumeMemory.current.restore(saved);setResumeRender(count=>count+1);}else clearResume();}
    // The numbers on screen belong to a wallet this vault no longer holds.
    else if(resume&&value!==resume.cache.storage.getItem('shielded-rollup-wallet-secret-v1'))clearResume();
   });
   if(opened&&opened.secret!==null)await loadWallet();
   openingGeneration.current=undefined;
    if(mine!==attempt.current||!pageForeground()||!nativeForeground.current||manualLock.current||clearing.current)return;
   if(!opened||healthExpired.current)throw nativeConnectionError('The connection changed while opening the wallet.');
   const {secret,status}=opened;
   const {pending,lost}=vaultState(secret);setSetupIntent(pending);
   // A connection that carried an opening to its end is working, whatever the vault said, so the ladder starts again from there.
   if(lost!==undefined&&!resume){retry.current.shown();connectionPending.current=false;setupAllowed.current=true;setSetup(true);setLost(lost);return;}
   if(secret===null){
    if(resume)throw new Error('The native wallet secret is unavailable. Keep the app data and restore access to its vault.');
    retry.current.shown();connectionPending.current=false;setupAllowed.current=true;setSetup(true);setPhase('Create or restore your wallet');return;
   }
   if(resume&&resume.cache.storage.getItem('shielded-rollup-wallet-secret-v1')!==secret)throw new Error('The native vault changed. Lock and reopen the wallet before continuing.');
   setSetup(false);const cache=resume?.cache??createNativeStorage(secret,localStorage,putSecret);
   manualLock.current=false;const next:Session={generation:status.generation,cache,resumed:!!resume,words:setupWords.current};setupWords.current=undefined;active.current=next;
   const view=handoff.current.stage(next,{awaitReady:true}),candidate=handoff.current.snapshot.candidate===view;
   next.onResumeSnapshot=(snapshot,at)=>{
    if(active.current!==next||view.retired)return;
    resumeMemory.current.remember(snapshot,at);
    // The session's own secret, since a restore can replace it under a live wallet.
    const held=next.cache.storage.getItem('shielded-rollup-wallet-secret-v1');if(held)saveNativeResume(localStorage,held,snapshot,at);
   };
   next.onScannerIntentChange=requested=>{if(active.current===next&&!view.retired&&(!requested||!paymentRequestPending.current))resumeMemory.current.scanner(requested);};
   next.onResumeScannerHandled=token=>{if(active.current===next&&!view.retired){resumeMemory.current.acknowledge(token);setResumeRender(value=>value+1);}};
    const current=()=>active.current===next&&mine===attempt.current&&pageForeground()&&nativeForeground.current&&!manualLock.current&&!clearing.current&&!healthExpired.current&&handoff.current.snapshot.candidate===view;
   if(candidate){
    next.onStartupFailure=(message,kind)=>{
     if(!current())return;
     const rejected=handoff.current.discard(view);if(!rejected)return;
     if(rejected.shutdown)void cleanup.current.add(rejected.shutdown).catch(fail);
     setError(message);void suspend().catch(fail);
     if(kind!=='store')retryLater({connection:kind!=='pool'});else setPhase(nativePhase(selectedMode.current,'paused'));
    };
    next.onStartupStage=message=>{if(current())setPhase(message);};
    let checking=false;
    next.onReady=()=>{
     if(checking||!current())return;checking=true;
     void nativeNetwork.status().then(latest=>{
      if(!current())return;
      if(latest.phase!=='ready'||latest.generation!==next.generation||(latest.mode??'tor')!==selectedMode.current){next.onStartupFailure?.('The connection changed while opening the wallet.','connection');return;}
      if(handoff.current.promote(view,current)){retry.current.shown();resumeMemory.current.promote();setResumeRender(value=>value+1);setViews(handoff.current.snapshot);setReconnecting(false);setError('');setPhase(latest.mode==='direct'?'Tor off · Direct connection':'Tor connected');}
     }).catch(cause=>next.onStartupFailure?.(cause instanceof Error?cause.message:String(cause),'connection')).finally(()=>{checking=false;});
    };
   }
   if(candidate)retry.current.cancel();else retry.current.shown();
   setViews(handoff.current.snapshot);connectionPending.current=false;setReconnecting(candidate);setError('');setPhase(candidate?'Opening your private wallet':status.mode==='direct'?'Tor off · Direct connection':'Tor connected');
  }catch(cause){if(mine===attempt.current){if(cause instanceof Error&&cause.name==='NativeUnlock'){connectionPending.current=false;setupAllowed.current=true;setSetup(true);setUnlock({gone:unlockError(cause).gone});}fail(cause);if(isNativeConnection(cause))again=true;}}
  finally{if(mine===attempt.current){setBusy(false);openingGeneration.current=undefined;}}
  })();
  // A press can start a second opening over this one; the first to finish must not unlatch the one still running.
  const ours=run.finally(()=>{if(openingOperation.current===ours)openingOperation.current=undefined;if(again)retryLater();});
  openingOperation.current=ours;return ours;
 },[finishReset,suspend,clearResume,pageForeground]);
 const clearWallet=useCallback(async()=>{
  if(transition.current||creating.current)throw new Error('Wait for the current wallet operation to finish before clearing it.');
  lockedSecret.forget();transition.current=true;clearing.current=true;setResetPending(true);localStorage.setItem(RESET_PENDING,'1');setBusy(true);setSaving(true);setError('');setPhase('Clearing wallet');
  try{
   await pause();
   await clearNativeWalletData(clearSecret,{onBlocked:()=>setPhase('Waiting for wallet data to close')});
   location.reload();
  }catch(cause){
   transition.current=false;clearing.current=false;setSaving(false);setBusy(false);fail(cause);throw cause;
  }
 },[pause]);
 const create=async(restore:boolean,withPasskey=false,wordCount:PasskeyWordCount=12,offer?:PasskeyFallback)=>{
  if(setupOperation.current||creating.current||transition.current||manualLock.current||!setupAllowed.current)return;
  const operation={controller:new AbortController(),expected:torHealth.status};setupOperation.current=operation;
  const mine=attempt.current;setBusy(true);setSaving(true);setError('');
  healthExpired.current=false;
  const current=()=>setupOperation.current===operation&&!operation.controller.signal.aborted&&mine===attempt.current&&!manualLock.current&&!transition.current&&!clearing.current&&!healthExpired.current&&(operation.expected.mode??'tor')===selectedMode.current;
  const check=()=>{if(!current())throw new Error('The wallet setup was cancelled. Reopen the wallet before continuing.');};
  const foreground=()=>pageForeground()&&nativeForeground.current;
  let metadata:Parameters<typeof commitNativeSetup>[0]['metadata']={},locked:ReturnType<typeof newLockedSecret>|undefined;
  try{
   const pending=pendingNativeSetup(localStorage);
   if(pending&&!restore)throw new Error('Finish the pending setup with the same passkey or recovery phrase before creating another wallet.');
   if(withPasskey&&(!passkeySupport?.available||pending&&!pending.passkey))throw new Error(passkeySupport?.reason??'Finish the pending setup with its recovery phrase.');
   await waitNativePasskeyForeground(operation.expected,nativeNetwork.status,check,foreground);
   const existing=await getSecret();check();
   if(existing!==null){noWallet.current=false;setupOperation.current=undefined;setSaving(false);setPhrase('');await open();return;}
   await saveNativeSetup(operation.expected,nativeNetwork.status,current,async()=>{
    await waitNativePasskeyForeground(operation.expected,nativeNetwork.status,check,foreground);
    if(offer){const made=newLockedSecret(offer.wordCount);locked=made;metadata={created:offer.createdAt,lock:{words:offer.wordCount}};return made.master;}
    if(withPasskey){
     setPhase('Waiting for your passkey');
     const client=nativePasskeys(undefined,{signal:operation.controller.signal,current:check,foreground,before:()=>waitNativePasskeyForeground(operation.expected,nativeNetwork.status,check,foreground)});
     const at=Date.now(),seed=await (restore?restorePasskeySeed({rpId:PASSKEY_RP_ID,credentialId:pending?.passkey&&base64urlnopad.decode(pending.passkey.credentialId),wordCount:pending?.passkey?.words,client}):createPasskeySeed({rpId:PASSKEY_RP_ID,userName:passkeyUserName(at),createdAt:at,wordCount,client}));
     try{check();metadata={passkey:passkeyRecord(seed),...restore?{}:{created:Date.now()}};return bytesToHex(seed.master);}finally{seed.master.fill(0);}
    }
    const master=restore?parseMasterSecret(phrase):crypto.getRandomValues(new Uint8Array(32));
    try{metadata=restore?{}:{created:Date.now()};return bytesToHex(master);}finally{master.fill(0);}
   },secret=>commitNativeSetup({expected:operation.expected,status:nativeNetwork.status,current:check,foreground,storage:localStorage,secret,metadata,typed:restore&&!withPasskey&&!offer,recordBeforeWrite:restore||withPasskey||!!offer,read:locked?()=>lockedReadBack(secret):getSecret,write:value=>{
    check();if(!foreground())throw new Error('Wait until the wallet is active before confirming secure storage.');setupAllowed.current=false;setSetup(false);setPhase('Confirming secure wallet storage');
    // A restore puts another wallet over the lock this one leaves, and must not fail on the log.
    if(!locked)return restore?restoreOverLock(()=>createSecret(value)).then(()=>{void forgetDiagnostics().catch(()=>{});}):createSecret(value);
    // Cached as soon as it is stored: if the prompt sent the app to the background, the next open still asks no second time.
    const made=locked;return lockedSecretCreate(made.entropy).then(()=>{void lockedSecret.read(async()=>made.entropy);setupWords.current=made.words;});
   },onWrite:writing=>{
    creating.current=writing;
    const settled=()=>{if(creating.current===writing){creating.current=undefined;if(setupOperation.current!==operation)setSaving(false);}};
    void writing.then(settled,settled);
   }}));
   check();noWallet.current=false;setupOperation.current=undefined;setSaving(false);setPhrase('');await open();
  // An unconfirmed credential is not retried implicitly; the SDK may already have created it.
  }catch(cause){
   const lockOffer=restore||offer?undefined:await deviceLockFallback(cause);
   if(current()){
    if(lockOffer){fallback.current=lockOffer;setFallbackName(lockOffer.userName);}
    else{
     const view=offer?{message:`${unlockError(cause).message} You can delete the passkey “${offer.userName}” in your passkey settings.`,disablePasskeys:true}:passkeyFailureView(cause,restore?'restore':'create');
     setError(view.message??(cause instanceof Error?cause.message:String(cause)));if(view.disablePasskeys)setPasskeySupport({available:false,reason:view.message!});
     if(offer){setupAllowed.current=false;setSetup(false);}
     try{setSetupIntent(pendingNativeSetup(localStorage));}catch(error){fail(error);setupAllowed.current=false;setSetup(false);}
    }
    setBusy(false);
   }
  }
  finally{if(setupOperation.current===operation){setupOperation.current=undefined;setSaving(false);}if(offer&&fallback.current===offer){fallback.current=undefined;setFallbackName('');}}
 };
 const cancelFallback=()=>{
  const offer=fallback.current;if(!offer||setupOperation.current)return;
  fallback.current=undefined;setFallbackName('');const view=passkeyFailureView(offer,'create');setError(view.message!);setPasskeySupport({available:false,reason:view.message!});
 };
 const switchMode=async(mode:NativeMode)=>{
  if(transition.current||creating.current||manualLock.current)return;
  transition.current=true;setSwitching(true);setConfirmDirect(false);setError('');
  const mine=attempt.current+1;
  // Chosen before the wait, so an opening that gets ahead of this one uses it too.
  try{const closing=pause();selectedMode.current=mode;await closing;if(mine!==attempt.current||!pageForeground()||manualLock.current||!transition.current)return;await open();}
  catch(cause){fail(cause);}
  finally{transition.current=false;setSwitching(false);if(retry.current.wish)retryLater();}
 };
 const toggleTor=()=>{if(transition.current||creating.current||manualLock.current)return;if(selectedMode.current==='direct')void switchMode('tor');else setConfirmDirect(true);};
 useEffect(()=>{
  return watchPaymentDeepLinks({onOpenUrl,getCurrent},uri=>{paymentRequestPending.current=true;resumeMemory.current.scanner(false);setResumeRender(value=>value+1);setPaymentRequest({id:++paymentRequestRevision.current,uri});});
 },[]);
 useEffect(()=>{
  let live=true;
  reopen.current=fresh=>{void open({fresh:fresh&&selectedMode.current==='tor',auto:true}).catch(fail);};
  const resume=(mine:number)=>{
   if(setupOperation.current)return Promise.resolve();
   const current=()=>live&&mine===resumeRevision.current&&!manualLock.current&&!clearing.current&&pageForeground()&&nativeForeground.current;
   // A retained return keeps its open sheets, so only a rebuild may clear their document locks.
   return resumeNativeForeground(Promise.all([closed.current,openingOperation.current]),current,async()=>{
    clearTransientDocument();
    await reopenNativeForeground(handoff.current.snapshot,current,suspend,open);
   },retained);
  };
  const visibility=()=>{
   const mine=++resumeRevision.current;
   if(setupOperation.current)return;
   if(!pageForeground()){
    retry.current.cancel();
    // A locked wallet has nothing to suspend, and nothing would bring its lock screen back.
    if(!manualLock.current&&!liveShown())void suspend();
   }else if(!manualLock.current)void resume(mine).catch(fail);
  };
  const external=(event:MouseEvent)=>{
   const anchor=event.target instanceof Element?event.target.closest('a[href]'):null;if(!anchor)return;
   if(anchor.getAttribute('data-native-external')==='true')return;
   const url=new URL(anchor.getAttribute('href')!,location.href);
   if(['http:','https:'].includes(url.protocol)&&url.origin!==location.origin){event.preventDefault();event.stopPropagation();setExternalLink(url.href);}
  };
  document.addEventListener('click',external,true);
  const monitor=createNativeTorMonitor(nativeNetwork,health=>{
   if(!live)return;setTorHealth(health);
   const wasForeground=nativeForeground.current;nativeForeground.current=health.status.foreground!==false;
   // A connection that failed keeps the card, which is where its reason and Reconnect now stand; another connection does not.
   if(selectedMode.current!==undefined&&health.status.mode!==undefined&&health.status.mode!==selectedMode.current)clearResume();
   const observed=active.current;
   const operation=setupOperation.current;
   if(operation&&(health.status.phase!=='ready'||health.status.generation!==operation.expected.generation||(health.status.mode??'tor')!==(operation.expected.mode??'tor'))){
    healthExpired.current=true;void suspend().then(()=>{if(live&&!manualLock.current&&pageForeground()&&nativeForeground.current)return open();}).catch(fail);return;
   }
   const connecting=openingGeneration.current;
   if(connecting!==undefined&&(health.status.phase!=='ready'||health.status.generation!==connecting)){
    openingGeneration.current=undefined;healthExpired.current=true;
   }
   if(observed&&!connectionPending.current&&(health.status.phase!=='ready'||health.status.generation!==observed.generation)){
    void suspend().then(()=>{if(live&&!manualLock.current&&pageForeground()&&nativeForeground.current)return open();}).catch(fail);
   }else if(!wasForeground&&nativeForeground.current&&!manualLock.current&&pageForeground()){
    void resume(++resumeRevision.current).catch(fail);
   }
   // A connection that dies under the create screen ends no opening, so nothing else would ask for one.
   if(!observed&&!connectionPending.current&&health.status.phase==='error')retryLater();
   const held=nativeForegroundHold(health.status,{visible:pageForeground(),live:!!liveShown(),paused:manualLock.current||clearing.current});
   if(held){setBusy(false);setPhase(held);}
  },cause=>{if(live){fail(cause);if(setupOperation.current||active.current&&!connectionPending.current)void suspend();retryLater();}},pageForeground);
  const stopVisibility=watchPageVisibility(visible=>{pageVisible.current=visible;monitor.visibilityChanged();visibility();});
  const stopWake=watchNativeWake(cause=>{void invoke('native_wake',{cause}).catch(()=>{});},pageForeground);
  return()=>{live=false;reopen.current=()=>{};stopVisibility();stopWake();monitor.stop();document.removeEventListener('click',external,true);void pause();};
 },[open,pause,suspend,clearResume,liveShown,retained,pageForeground]);
 const reload=useCallback((options?:{fresh?:boolean})=>{
  const current=active.current,mine=attempt.current;if(!current)return;
  let paused:number|undefined;
  void current.cache.flush().then(async()=>{
   if(active.current!==current||attempt.current!==mine||manualLock.current||!pageForeground())return;
   const nextAttempt=paused=attempt.current+1;await pause();
   if(attempt.current===nextAttempt&&!manualLock.current&&pageForeground())await open(options);
  // A close that failed left no wallet and no opening, so it asks for one; a failed flush is a vault write and never does.
  }).catch(cause=>{const closed=paused!==undefined&&attempt.current===paused;if(!closed&&(active.current!==current||attempt.current!==mine))return;fail(cause);void pause();if(closed)retryLater();});
   },[open,pause,pageForeground]);
 // The host's log holds no wallet data, so the page only adds what it alone knows about the device.
 const copyDiagnostics=useCallback(()=>{
  void (async()=>{
   const report=await invoke<string>('native_diagnostics');
   const engine=/(?:Chrome|AppleWebKit)\/[\d.]+/.exec(navigator.userAgent)?.[0]??'webview unknown';
   const platform=typeof __NATIVE_PLATFORM__==='string'?__NATIVE_PLATFORM__:'unknown';
   await writeWalletClipboard(`${installedBuild()??'Build unknown'} · ${platform} · ${engine}\n${report}`);
  })().catch(()=>{});
 },[]);
 const reconnect=useCallback(()=>{
  if(transition.current||creating.current||setupOperation.current)return;
  const fresh=!manualLock.current,running=openingOperation.current;manualLock.current=false;
  if(resetPending){void finishReset();return;}
  const start=()=>open({fresh});
  if(!running)void start();
  // The lock has ended this opening, which may still be waiting for its wallet to close.
  else if(!fresh){setBusy(true);setPhase('Closing previous wallet operations');void running.catch(()=>{}).then(start);}
  // A start may hang for three minutes. The press ends it, unless a press began it: that one is the new client already.
  else if(!pressedOpening.current)void suspend().catch(()=>{}).then(start);
 },[resetPending,finishReset,open,suspend]);
 const candidateOpening=!!candidate;
 const reconnectOpening=reconnecting&&!error;
 const opening=candidateOpening||reconnectOpening;
 const frozen=resumeMemory.current.snapshot;
 const showOpening=presentation.showOpening&&!frozen;
 const controls=<div className="native-wallet-controls"><NativeTorHealth health={torHealth} compact onToggleTor={toggleTor} onReconnect={walletConnection?.reconnect??reconnect} reconnectBusy={walletConnection?.busy} problem={walletConnection?.problem} transportBusy={switching||saving} onCopyDiagnostics={copyDiagnostics}/><button className="native-wallet-lock" type="button" aria-label="Lock wallet" onClick={()=>{manualLock.current=true;lockedSecret.forget();setConfirmDirect(false);void pause().finally(()=>lockedSecret.forget()).catch(()=>{});}}><Icon name="lock" size={19}/></button></div>;
 return <>
  {confirmDirect&&<NativeConnectionWarning onCancel={()=>setConfirmDirect(false)} onConfirm={()=>void switchMode('direct')}/>}
  {externalLink&&<NativeExternalLink url={externalLink} onClose={()=>setExternalLink('')}/>}
    {frozen&&<NativeResumePresentation snapshot={frozen.snapshot} at={frozen.at} phase={phase} error={error} onReconnect={reconnect} controls={<div className="app-header-status">{controls}<AppUpdateNotice/></div>}/>}
    {presentation.views.map(({view,visible})=>{const viewActive=isNativeWalletViewActive(view,visible);return <Suspense key={view.session.generation} fallback={visible?<p role="status">Opening wallet</p>:null}><Wallet nativeHost previewOnOpen={!view.session.resumed&&!view.session.words&&!frozen} onResumeSnapshot={view.session.onResumeSnapshot} onScannerIntentChange={view.session.onScannerIntentChange} resumeScanner={viewActive&&!paymentRequestPending.current?resumeMemory.current.delivery():undefined} onResumeScannerHandled={view.session.onResumeScannerHandled} storage={view.session.cache.storage} reload={reload} onConnection={setWalletConnection} onShutdown={view.onShutdown} onClearWallet={clearWallet} onReady={view.session.onReady} onStartupFailure={view.session.onStartupFailure} onStartupStage={view.session.onStartupStage} paymentRequest={paymentRequest} onPaymentRequestHandled={id=>{if(id===paymentRequestRevision.current)paymentRequestPending.current=false;setPaymentRequest(current=>current?.id===id?undefined:current);}} animateEntrance={!view.session.resumed&&viewActive} suspended={view.retired} viewActive={viewActive} hidden={!viewActive} headerControls={controls} setupPhrase={view.session.words}/></Suspense>;})}
    {showOpening&&<WalletOnboarding transport="tor" setup={setup||opening} opening={opening} busy={busy||switching||saving||opening} phase={phase} error={error} phrase={phrase} torHealth={selectedMode.current!==undefined&&(torHealth.status.mode??'tor')===selectedMode.current?torHealth:undefined} onToggleTor={manualLock.current||opening?undefined:toggleTor} transportBusy={switching||saving} onCopyDiagnostics={copyDiagnostics} reconnectLabel={resetPending?'Retry wallet reset':undefined} onPhraseChange={setPhrase} onCreate={()=>void create(false)} onRestore={()=>void create(true)} pendingSetup={!!setupIntent} passkey={passkeySupport?.available&&(!setupIntent||setupIntent.passkey)?{onCreate:words=>void create(false,true,words),onRestore:()=>void create(true,true)}:undefined} passkeyUnavailable={passkeySupport&&!passkeySupport.available?passkeySupport.reason:undefined} onReconnect={reconnect} lost={lost===undefined?undefined:{detail:lost,onErase:()=>{void clearWallet().catch(fail);}}} unlock={unlock?{label:deviceLockName(LOCK_PLATFORM),gone:unlock.gone,onUnlock:()=>{unlockHeld.current=undefined;void open();},onUsePhrase:()=>setError('')}:undefined}>{setup&&fallbackName&&<PasskeyFallbackSheet platform={LOCK_PLATFORM} windowsWarning={false} passkeyName={fallbackName} busy={busy||saving} onContinue={()=>{const offer=fallback.current;if(offer)void create(false,false,offer.wordCount,offer);}} onCancel={cancelFallback}/>}</WalletOnboarding>}
 </>;
}
