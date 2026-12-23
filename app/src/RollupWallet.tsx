import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState,type CSSProperties,type ReactNode} from 'react';
import {createPortal,flushSync} from 'react-dom';
import {watchPageVisibility} from './page-visibility.ts';
import {NO_PAYMENT_TEXT,TOO_LONG_TEXT,readWalletClipboard} from './wallet-clipboard.ts';
import {ESPLORA_URL,InMemoryContractRepository,InMemoryWalletRepository,RestArkProvider,RestIndexerProvider,SingleKey,arkTarget,isValidArkAddress,prfSupport,type Activity,type NetworkName,type PaymentHandle,type PaymentRequest,type Wallet} from '@arkade-os/sdk';
import type {Outcome} from '@arkade-os/swap';
import type {DepositFeeSchedule} from '../../packages/protocol/src/rollup/deposit-fee.ts';
import {assetFieldOfId,type Hash} from '../../packages/protocol/src/rollup/notes.ts';
import {deriveWalletKeyMaterial,recoveryPhraseOf} from '../../packages/protocol/src/wallet-keys.ts';
import {passkeyFailure,passkeyRpId,type PasskeyFallback,type PasskeyWordCount} from '../../packages/protocol/src/passkey.ts';
import {nativePasskeys} from './native-passkeys.ts';
import {waitNativePasskeyForeground} from './native-passkey-operation.ts';
import {lockedPhrase} from './native-locked.ts';
import {nativeLockOf} from './native-setup-journal.ts';
import {createPasskeyRevealOwner} from './passkey-reveal.ts';
import {IndexedDBShieldedNoteRepository} from '../../src/shielded/repository.ts';
import {LNURL_BASE} from '../../src/shielded/lightning.ts';
import {IndexedDbLightningRepository} from '../../src/shielded/lightning-repository.ts';
import {LightningSessionBusy,createLightningWallet,createPrivateLightning,lightningOwner} from '../../src/shielded/lightning-wallet.ts';
import {METHODS_NOT_WITHDRAWN,METHODS_REFUSED,createLnurlReceive,type LnurlReceiver} from '../../src/shielded/lnurl-receive.ts';
import {RECOVERY_LINE} from '../../src/shielded/epoch-recovery.ts';
import {epochIdle} from '../../src/shielded/epoch-sync.ts';
import {SHIELD_FLOOR_MS,ShieldedWallet,shieldedKeysOf,type MergeSkipReason,type RenewSkipReason,type ShieldSkipReason} from '../../src/shielded/wallet.ts';
import {DUST,bornAtFor,depositFeeFor,poolApiOf,rollupApi,type ArkCoin,type RollupPoolStatus} from '../../src/shielded/pool.ts';
import {INVOICES_OFF,NO_SWAP_LINE,PAUSED_LINE,arkAssetHoldings,claimTokenError,claimUrl,depositFeeAmountLine,depositFeeLine,depositFeeOutsideLine,historyFeeLookup,holdingsText,invoiceBounds,invoiceCarriesAmount,invoiceFeeClause,invoiceInRange,invoiceLimitsLine,invoiceQr,isInvoice,lightningAddressQr,lightningMinimumLine,listedAssetLine,listingBlocked,noSwapErrorText,openPaymentRequest,payTarget,releaseLine,routeCopy,satsText,sendKind,sendLimitFor,shieldCoinKey,shortValue,swapTimeLine,type InvoiceBounds} from './rollup-client.ts';
import {WalletFeePause,acceptPageFee,currentFeeAnswer,feePauseKey,type FeeAnswer} from './wallet-fee.tsx';
import {ASSET_DETAILS_PENDING,KIND_TEXT,UNVERIFIED,assetAmountError,assetLinkFill,assetMetadata,assetRecipientError,assetText,assetTitle,formatAssetAmount,heldAssets,holdingKind,markedUnit,parseAssetAmount,requestAssets,sendTarget,unshieldedLimitLine} from './wallet-assets.ts';
import type {IncomingPayment} from './native-deeplink.ts';
import type {NativeResumeSnapshot} from './native-resume-presentation.ts';
import type {NativeStartupFailure} from './native-open.ts';
import {browserProver,prefetchProvingKeys} from './shielded-prover.ts';
import {BACKED_UP,BORN,CREATED,DEVICE_ONLY,EMPTY_RESTORE_DISMISSED,SECRET,activityReceived,activityRowsForView,createPageWallet,confirmPasskeyPageWallet,createPasskeyPageWallet,disposeAfterPageReads,historyDirection,errorText,importLegacySent,openPageWallet,pageActions,pageActivityHistory,pageActivityNotice,pageCache,pageClose,pageReadErrors,pageRefresh,pageQuoteFunds,readsArkCoins,pagePaymentRoute,pageQuoteRoute,pageQuotes,pageSheet,pageSwapLine,offersPasskeys,flaggingClient,earlyPhraseOffered,passkeyConfirmable,poolWaitLine,OPEN_RETRY_LINE,WALLET_EXISTS,readUntilReady,passkeyFailureView,passkeyRecordOf,passkeyRestored,passkeyUserName,passkeyWords,renewPageCoins,restorePageWallet,restorePasskeyPageWallet,retryPageRead,retryReads,runPageAction,startPageLightning,failedSend,readErrorText,settledAfter,type WalletTab,type SheetState,type ActivityNotice,type ActivitySeen,type PageLightning} from './shielded-page.ts';
import {createLockedPageWallet,isWindowsBrowser,lockedRecordOf,revealSource,unlockPageWallet} from './locked-wallet.ts';
import WalletOnboarding from './WalletOnboarding.tsx';
import PasskeyFallbackSheet from './PasskeyFallbackSheet.tsx';
import WalletEntrance from './WalletEntrance.tsx';
import WalletSyncStatus,{ActivityEmpty,ReadFailure} from './WalletSyncStatus.tsx';
import {LINK_LINE,LinkReview,SendResult,SendReview,keptLinkReview,resultTakesPanel,sameDraft,swapEnded,paymentReview,sendMax,type PaymentReview,type SendDraft} from './SendReview.tsx';
import {SendLimit,invoiceSats} from './SendLimit.tsx';
import {createWalletOpeningProgress,walletSyncProgressLabel} from './wallet-opening-progress.ts';
import {AppUpdateNotice} from './AppUpdates.tsx';
import {CopyButton,Icon,WalletBalanceNotice,maskAmount} from './components.tsx';
import {ActivityLink,REVEAL_LINE,TxSheet,createTimeFormatter,explorerUrl,txOf,type TxKind,type TxView} from './tx-details.tsx';
import {QrCode,Scanner} from './wallet-qr.tsx';
import {ReceivePortal,SATS_AMOUNT_ERROR,amountQrValue,keptInvoice,needsInvoice,receiveAmount,sendAmount,invoiceRequestAmount,typedAmount,type ReceiveMode} from './wallet-receive.tsx';
import {WalletExpiryNotice,WalletExpiryReceive} from './wallet-expiry.tsx';
import {WalletActionAnswer} from './wallet-action-answer.tsx';
import {showBitcoinDescription,showReceiveDescription,showReceiveStatus} from './receive-view.ts';
import {readPrivateReceiveNotice,updateReceiveError,visibleReceiveError,type ReceiveError} from './receive-diagnostics.ts';
import {LightningRecoveryQuote} from './lightning-recovery.tsx';
import {Soundbar,soundbarItem,useMedia} from './wallet-soundbar.tsx';
import {CONTACTS_KEY,RECENTS_KEY,RECENTS_ON_KEY,contactAddressError,contactNameOf,contactNames,readContacts,readRecents,recentsOn,recordRecent} from './wallet-contacts.ts';
import {ContactPicker,ContactsCard,SaveContactOffer} from './WalletContacts.tsx';
import {claimPrivateReceiveRestart,clearPrivateReceiveRestart,createProgressWatchdog,dismissTransientWalletViews,privateReceiveStageLabel,restartWhenVisible,shouldAutoDismissPaymentResult,PRIVATE_RECEIVE_STALL_MS,type TransientWalletDismissal} from './wallet-recovery.ts';
import {GlassRefraction} from './wallet-glass-surface.tsx';
import {bindPullToRefresh,bindSheetBack,bindSheetGestures,bindSwipeGesture,type PullToRefreshState} from './wallet-gestures.ts';
import NativeAbout from './NativeAbout.tsx';
import {WalletBrand} from './WalletHeaderActions.tsx';
import WalletSettings from './WalletSettings.tsx';
import {WalletBackupCard,WalletPhrasePanel,WalletSecurityMenu,wordBackupOffered,clearNeedsBackup,type WalletSecurityView} from './WalletSecurityMenu.tsx';
import {bundledProvingFetch,isNativeHost,nativeClaimFetch,nativeNetwork,nativeOperationFetch,nativeSessionFetch,nativeSessionGuard,nativeSessionUrl,nativeSwapConfig,nativeWalletProviders} from '../../src/native/index.ts';
import {bitcoinReceiveTerms,useBitcoinReceive} from './bitcoin-receive.ts';
import {EXECUTOR_BASE} from '../../src/shielded/network-privacy.ts';
import {loadWalletPoseidon} from './wallet-crypto.ts';
import {forceReleaseNativeJournal,pendingPoolNullifiers,pendingPoolOutpoints,reconcileNativeJournal,releasableNativeJournal} from '../../src/native/mutations.ts';
import {privateTransport,PRIVATE_SHIELD_COINS} from '../../src/shielded/private-transport.ts';
import {privateSwapConfig} from '../../src/shielded/private-swap.ts';

const INJECTED_NATIVE=isNativeHost();
const PRIVATE=privateTransport();
const POOL_ORIGIN=INJECTED_NATIVE?(globalThis as typeof globalThis&{__SHIELDED_NATIVE__:{poolOrigin:string}}).__SHIELDED_NATIVE__.poolOrigin:'';
const PASSKEY_RP_ID=passkeyRpId(POOL_ORIGIN,location.hostname);

const HIDE_BALANCE='shielded-hide-balance-v1';
// Written for a send refused before it leaves; beside unconfirmed payments it would be false comfort.
const SEND_PATH_ONLY=/no payment was sent/;
const NETWORK_NOTE='The proving keys come from a small testnet ceremony: one contribution per circuit, sealed by a Bitcoin beacon. Payments inside the pool hide their amount, sender and recipient; deposits and withdrawals show their amounts.';
const reopenLine=(maxFee:number)=>`After paying, open this wallet within a few days to move the money into your private balance. Until then the deposit is renewed for you, for up to ${satsText(maxFee)} each time.`;
const DETECTED_LINE='Keep this wallet open. The money moves into your private balance once the payment is confirmed.';
const SWAPS_STALLED='Private receive did not finish starting. Use Restart private receive.';
const sats=(value:bigint|number)=>Number(value).toLocaleString('en-US'),short=(id:string)=>`${id.slice(0,8)}…${id.slice(-4)}`;
const canShare=typeof navigator!=='undefined'&&typeof navigator.share==='function';
const receiveRecoveryStorage=()=>{try{return globalThis.sessionStorage;}catch{return undefined;}};
/** A value to copy; with `qr` it can also show that payload as a QR code and hand the value to the system share sheet. */
function Copyable({value,qr,label}:{value:string;qr?:string;label?:string}){
 const [shown,setShown]=useState(false),[whole,setWhole]=useState(false),compact=shortValue(value);
 return <><div className="stock-copy">{compact===value?<code>{value}</code>:<button type="button" className="stock-code" aria-expanded={whole} title={whole?'Show less':'Show all of it'} onClick={()=>setWhole(w=>!w)}><code>{whole?value:compact}</code></button>}<CopyButton value={value}/>
  {qr!==undefined&&<button type="button" className="icon-button" aria-label={shown?'Hide the QR code':'Show a QR code'} aria-expanded={shown} onClick={()=>setShown(s=>!s)}><Icon name="qr" size={16}/></button>}
  {qr!==undefined&&canShare&&<button type="button" className="icon-button" aria-label="Share" onClick={()=>void navigator.share(/^https?:/.test(value)?{url:value}:{text:value}).catch(()=>{})}><Icon name="share" size={16}/></button>}</div>
  {shown&&qr!==undefined&&<QrCode value={qr} label={label??'QR code'}/>}</>;
}
// The resolver's kinds, mapped onto the swatches the history list already has.
const SWATCH:Record<string,string>={shield:'shield',unshield:'withdraw','onchain-exit':'withdraw','onchain-swap':'withdraw','lightning-send':'withdraw','lnurl-arkade':'withdraw','shielded-send':'send','self-send':'send','shielded-receive':'receive','lightning-receive':'receive',merge:'merge',list:'arkade','claim-link':'send'};
const LIGHTNING_STATUS:Record<string,string>={received:'Received; waiting to shield',shielding:'Received; shielding',shielded:'Shielded in the pool',retrying:'Received; shielding will retry','below-minimum':'Received outside the pool; below the shielding minimum','onchain-recovery':'On-chain recovery; shielding paused','onchain-recovered':'Recovered on-chain',expiring:'Received outside the pool; it expires too soon to move it in',expired:'Expired outside the pool before it could move in',swept:'Expired outside the pool and was swept; it cannot be recovered in this app yet'};
// A deposit still on its way in from Bitcoin stands at a different place than a payout that is already in Arkade.
const BOARDING_STATUS:Record<string,string>={...LIGHTNING_STATUS,received:'Waiting for a Bitcoin confirmation',shielding:'Received; being moved in',expiring:'It is renewed first, then moved in',stuck:'Received; it has not moved in yet'};
const WHERE:Record<string,string>={
 shield:'From your Arkade coins into the pool; the amount is public.',
 unshield:'Out of the pool to an Arkade address; the amount is public.',
 'onchain-exit':'Out of the pool through a fresh single-use key, then a batch swap to the Bitcoin chain; the amount and the destination are public.',
 'onchain-swap':'A private note funds the swap. The Bitcoin amount and destination are public.',
 'lightning-send':'Out of the pool into a Lightning swap, which paid the invoice; the amount is public.',
 'lnurl-arkade':'Out of the pool to the Arkade address the Lightning address gave; the amount and the destination are public.',
 'shielded-send':'Inside the pool; amount and parties stay private.',
 'shielded-receive':'Inside the pool; amount and sender stay private.',
 'self-send':'Inside the pool: a private payment to your own address. Nothing left the wallet.',
 'lightning-receive':'The payout is public until it enters the pool.',
 'claim-link':'Inside the pool: into a claim link. Whoever claims it gets the amount, privately.',
 merge:'Inside the pool: your own notes, merged into one. Nothing left the wallet.',
 list:'To the pool, listing this asset so anyone can shield it.',
};
const whereOf=(kind:string|undefined,received:boolean)=>(kind?WHERE[kind]:undefined)??(received?'Into your Arkade address, outside the pool.':'From your Arkade address, outside the pool.');
type Invoice={id:string;bolt11:string;outcome:Outcome;amount:bigint;pays:bigint;fee:bigint;failure?:string};
type LnurlService=ReturnType<typeof createLnurlReceive>;
const INVOICE:Partial<Record<Outcome,string>>={funding:'Paid. Receiving the sats…',funded:'Paid. Receiving the sats…',claimed:'Received.',lapsed:'It expired unpaid.'};
const invoiceLine=(i:Invoice,fee:DepositFeeSchedule|undefined)=>i.outcome==='accepted'||i.outcome==='open'?`Waiting for a payment of ${sats(i.pays)} sats. The Lightning service keeps ${satsText(i.fee)}${invoiceFeeClause(fee,i.pays,i.fee)}.`
 :INVOICE[i.outcome]??`The swap ${i.outcome==='needs_recovery'?'needs recovery':'failed'}${i.failure?`: ${i.failure}`:'.'}`;
const LINK_STATE={unclaimed:'Unclaimed',claimed:'Claimed','taken-back':'Taken back'} as const;
type ClaimView={notes:{asset:bigint;amount:bigint}[];mine:boolean}|{error:string};
const methodsFailure=(error:unknown)=>[METHODS_REFUSED,METHODS_NOT_WITHDRAWN].includes(errorText(error));
// Stable, so React focuses it once on mount; an inline ref would take focus back on every render.
const focusOnMount=(el:HTMLElement|null)=>{el?.focus();};
const DOCK=['activity','receive','send'] as const;
const NAV_ICON={home:'wallet',activity:'clock',receive:'receive',send:'send'} as const;
const titled=(name:string)=>name[0]!.toUpperCase()+name.slice(1);
// What a neighbouring sheet shows while a swipe brings it in; its real content renders only once the swipe lands.
const PEEK={activity:Array<string>(9).fill('row'),receive:['pill','qr','line','line','button'],send:['label','field','label','field','text','text','text','bar','chip']} as const;
export type WalletConnection={problem:string;busy:boolean;reconnect:()=>void};
export default function RollupWallet({storage=globalThis.localStorage,reload=()=>location.reload(),onConnection,onShutdown,onReady,previewOnOpen=false,onStartupFailure,onStartupStage,onClearWallet,nativeHost=INJECTED_NATIVE,paymentRequest,onPaymentRequestHandled,onResumeSnapshot,onScannerIntentChange,resumeScanner,onResumeScannerHandled,animateEntrance=true,suspended=false,viewActive=true,hidden=false,headerControls,setupPhrase}:{storage?:Storage;reload?:(options?:{fresh?:boolean})=>void;onConnection?:(connection:WalletConnection|undefined)=>void;onShutdown?:(shutdown:(()=>Promise<void>)|undefined)=>void;onReady?:()=>void;previewOnOpen?:boolean;onStartupFailure?:(message:string,kind?:NativeStartupFailure)=>void;onStartupStage?:(message:string)=>void;onClearWallet?:()=>Promise<void>;nativeHost?:boolean;paymentRequest?:IncomingPayment;onPaymentRequestHandled?:(id:number)=>void;onResumeSnapshot?:(snapshot:NativeResumeSnapshot,at?:number)=>void;onScannerIntentChange?:(requested:boolean)=>void;resumeScanner?:number;onResumeScannerHandled?:(token:number)=>void;animateEntrance?:boolean;suspended?:boolean;viewActive?:boolean;hidden?:boolean;headerControls?:ReactNode;setupPhrase?:string}={}){
 const [sessionFetch]=useState(()=>nativeHost?nativeSessionFetch():undefined);
 const [provingFetch]=useState(()=>sessionFetch&&bundledProvingFetch(sessionFetch));
 const [sessionGuard]=useState(()=>nativeHost?nativeSessionGuard():undefined);
 const [pool,setPool]=useState<RollupPoolStatus>(),[poolError,setPoolError]=useState(''),[journalError,setJournalError]=useState('');
 const [nativePending,setNativePending]=useState(false),[confirmRelease,setConfirmRelease]=useState(false),[releaseNote,setReleaseNote]=useState(''),[releaseError,setReleaseError]=useState(''),[releasable,setReleasable]=useState(0);
 const [startupError,setStartupError]=useState(''),[startupFailure,setStartupFailure]=useState(''),[refreshError,setRefreshError]=useState(''),[refreshBusy,setRefreshBusy]=useState('');
 const [feeAnswer,setFeeAnswer]=useState<FeeAnswer>();
 const [startupStage,setStartupStage]=useState('Preparing your private wallet');
 const [initialPool,setInitialPool]=useState<RollupPoolStatus>();
 const [secret,setSecret]=useState(()=>storage.getItem(SECRET)??''),[lockName]=useState(()=>!nativeHost&&revealSource(storage)==='locked'?passkeyUserName(Number(storage.getItem(CREATED))):''),[early,setEarly]=useState<{secret:string;address:string;ark?:string}>(),[backedUp,setBackedUp]=useState(()=>storage.getItem(BACKED_UP)==='1'),[reveal,setReveal]=useState(false),[phraseSeen,setPhraseSeen]=useState(false),[restore,setRestore]=useState('');
 const [prf,setPrf]=useState<'yes'|'no'|'unknown'>(),[passkeyOff,setPasskeyOff]=useState(false),[fallbackName,setFallbackName]=useState(''),fallback=useRef<PasskeyFallback|undefined>(undefined),[passkeyPhrase,setPasskeyPhrase]=useState(setupPhrase??''),[revealError,setRevealError]=useState(''),revealing=useRef(false),[wordBackup,setWordBackup]=useState(false),phraseEarly=useRef(false),[passkeyConfirm,setPasskeyConfirm]=useState<{credentialId:Uint8Array;wordCount:PasskeyWordCount}>(),passkeyEligible=useRef<boolean>(undefined),[deviceOnly,setDeviceOnly]=useState(()=>storage.getItem(DEVICE_ONLY)==='1');
 const phrasePrompt=useRef(createPasskeyRevealOwner()),phraseForeground=useRef(!document.hidden),phraseActive=useRef(true),phraseCurrent=useRef(true);
 // Committed state, never a discarded render, and a layout effect because the reveal reads it in the same tick a click or a publish arrives.
 useLayoutEffect(()=>{phraseCurrent.current=!suspended&&viewActive&&!hidden;},[suspended,viewActive,hidden]);
 const [wallet,setWallet]=useState<ShieldedWallet>(),[tick,setTick]=useState(0);
 const [coins,setCoins]=useState<ArkCoin[]>([]),[coinsRead,setCoinsRead]=useState(false),[arkAvailable,setArkAvailable]=useState<number>(),[arkAddress,setArkAddress]=useState(''),[rows,setRows]=useState<Activity[]>([]),[historyRead,setHistoryRead]=useState(false),[historyError,setHistoryError]=useState('');
 const [sheet,setSheet]=useState<SheetState>(),[busy,setBusy]=useState(false),[revealed,setRevealed]=useState<Record<string,string>>({});
 // Sealed, Lightning needs a server that carries it, which its status says; renewal and the on-chain exit need arkd's batch stream, which no sealed request carries.
 const lightningOn=nativeHost||!PRIVATE||initialPool?.privateLightning===true,batchStreams=nativeHost||!PRIVATE;
 const [tab,setTab]=useState<WalletTab>('home'),[chosenReceiveMode,setReceiveMode]=useState<ReceiveMode>(),[chosenRequestAsset,setRequestAsset]=useState(''),[assetId,setAssetId]=useState(''),[to,setTo]=useState(''),[amount,setAmount]=useState(''),[withSats,setWithSats]=useState('');
 const [localReceive,setLocalReceive]=useState(false);
 const receiveMode=chosenReceiveMode??(lightningOn&&!localReceive?'unified':'shielded');
 const [sheetOpen,setSheetOpen]=useState(false),narrow=useMedia('(max-width:760px)'),[scanning,setScanning]=useState(false),[codeError,setCodeError]=useState(''),[pendingLink,setPendingLink]=useState<{code:string;replace:boolean}>();
 const [pullRefresh,setPullRefresh]=useState<PullToRefreshState>({distance:0,ready:false,refreshing:false});
 const [notice,setNotice]=useState<ActivityNotice>();
 const [txView,setTxView]=useState<TxView>(),closeTx=useCallback(()=>setTxView(undefined),[]);
 const syncRef=useRef<(()=>Promise<void>)|undefined>(undefined),wasVisible=useRef(true),pendingForeground=useRef(false);
 const dismissNotice=useCallback(()=>setNotice(undefined),[]);
 const pageNode=useRef<HTMLDivElement>(null);
 const releaseFocus=useRef<HTMLButtonElement>(null);
 const focusReceiveCode=()=>pageNode.current?.querySelector<HTMLElement>('.receive-stage')?.focus();
 const dismissSection=(button:HTMLButtonElement,dismiss:()=>void)=>{
  const section=button.closest('section')!,page=pageNode.current;
  const next=Array.from(page?.querySelectorAll<HTMLElement>('a[href],button,input,select,textarea,summary,[tabindex]')??[]).find(target=>
   (section.compareDocumentPosition(target)&Node.DOCUMENT_POSITION_FOLLOWING)!==0&&!section.contains(target)
   &&!target.matches(':disabled,[tabindex^="-"],[aria-disabled="true"]')&&!target.closest('[inert],[hidden]')
   &&(target.checkVisibility?.({visibilityProperty:true})??(target.getClientRects().length>0&&getComputedStyle(target).visibility==='visible')));
  flushSync(dismiss);
  if(next?.isConnected){next.focus();return;}
  const main=page?.querySelector('main');
  if(main){main.tabIndex=-1;main.focus();}
 };
 const panelNode=useRef<HTMLElement>(null),panelBody=useRef<HTMLDivElement>(null),dockNode=useRef<HTMLElement>(null),mainTabsNode=useRef<HTMLElement>(null),recipientNode=useRef<HTMLInputElement>(null),amountNode=useRef<HTMLInputElement>(null),handledPaymentRequest=useRef<number|undefined>(undefined);
 const dockLens=useRef<HTMLSpanElement>(null),mainLens=useRef<HTMLSpanElement>(null);
 const [listed,setListed]=useState(''),[restoreError,setRestoreError]=useState(''),[clearError,setClearError]=useState(''),[clearing,setClearing]=useState(false),[pullSyncError,setPullSyncError]=useState(''),[retrying,setRetrying]=useState(false),[showView,setShowView]=useState(false),[showFull,setShowFull]=useState(false),[securityView,setSecurityView]=useState<WalletSecurityView|null>(null),[restoreStarted,setRestoreStarted]=useState(false),[aboutOpen,setAboutOpen]=useState(false),[settingsOpen,setSettingsOpen]=useState(false),[phraseChecked,setPhraseChecked]=useState(false);
 const [renewNote,setRenewNote]=useState<{place:'home'|'receive';reason:RenewSkipReason}>();
 useEffect(()=>{setRenewNote(undefined);},[wallet]);
 const [listingError,setListingError]=useState<{id:string;message:string}>();
 const [invoice,setInvoice]=useState<Invoice>(),[lnAmount,setLnAmount]=useState(''),[lnAmountFor,setLnAmountFor]=useState(''),[unifiedAddress,setUnifiedAddress]=useState(''),[lnBusy,setLnBusy]=useState(false),[payoutWatchError,setPayoutWatchError]=useState(''),[unifiedStage,setUnifiedStage]=useState('Reading your saved receiver'),[unifiedStalled,setUnifiedStalled]=useState(false),[lnBounds,setLnBounds]=useState<InvoiceBounds>();
 const [receiveErrors,setReceiveErrors]=useState<ReceiveError[]>([]),[lightningStartError,setLightningStartError]=useState(''),[lightningNotice,setLightningNotice]=useState<{message:string;busy:boolean}>();
 const receiverError=visibleReceiveError(receiveErrors);
 const setReceiveError=(source:ReceiveError['source'],message:string)=>setReceiveErrors(errors=>updateReceiveError(errors,source,message));
 const setReceiverError=(message:string)=>setReceiveError('receiver',message);
 const [documentVisible,setPageVisible]=useState(()=>!document.hidden),[nativeActive,setNativeActive]=useState(true);
 const pageVisible=documentVisible&&nativeActive;
 const handledResumeScanner=useRef<number|undefined>(undefined);
 const [lnBoundsError,setLnBoundsError]=useState('');
 const [claim,setClaim]=useState(()=>location.pathname.replace(/\/+$/,'')==='/claim'?location.hash.slice(1):''),[claimView,setClaimView]=useState<ClaimView>(),[claimRead,setClaimRead]=useState(0),[minted,setMinted]=useState('');
 const lnurlRef=useRef<ReturnType<typeof createLnurlReceive>|undefined>(undefined),unifiedAddressRef=useRef(''),payoutWatchRevision=useRef(0),lnLimits=useRef<unknown>(undefined),lnLimitsRead=useRef(0),startingRef=useRef<Promise<unknown>|undefined>(undefined);
 const invoiceTried=useRef<bigint|undefined>(undefined),[invoiceBusy,setInvoiceBusy]=useState(false),[invoiceError,setInvoiceError]=useState(''),[invoiceRetry,setInvoiceRetry]=useState(0),[privateNotice,setPrivateNotice]=useState('');
 const [,setQuoteRevision]=useState(0),[sent,setSent]=useState<{review:PaymentReview;started?:boolean;result?:{error?:string;funded?:boolean;unknown?:boolean;own?:boolean}}>(),[linkReview,setLinkReview]=useState<{at:number;amount:string;key:string}>(),sendShown=useRef(false),draft=useRef<SendDraft>({to:'',amount:'',assetId:'',withSats:''}),payment=useRef<PaymentReview|undefined>(undefined);
 const [assetRevision,setAssetRevision]=useState(0);
 const [contactsRevision,setContactsRevision]=useState(0),[offer,setOffer]=useState(''),[balanceHidden,setBalanceHidden]=useState(()=>storage.getItem(HIDE_BALANCE)==='1');
 const [restoredByPasskey]=useState(()=>!nativeHost&&passkeyRestored(storage)),[emptyDismissed,setEmptyDismissed]=useState(()=>storage.getItem(EMPTY_RESTORE_DISMISSED)==='1');
 useEffect(()=>{const onStorage=(e:StorageEvent)=>{if(e.key===null||e.key===CONTACTS_KEY||e.key===RECENTS_KEY||e.key===RECENTS_ON_KEY)setContactsRevision(n=>n+1);if(e.key===null||e.key===HIDE_BALANCE)setBalanceHidden(storage.getItem(HIDE_BALANCE)==='1');};window.addEventListener('storage',onStorage);return()=>window.removeEventListener('storage',onStorage);},[storage]);
 const toggleBalance=()=>{const next=!balanceHidden;try{if(next)storage.setItem(HIDE_BALANCE,'1');else storage.removeItem(HIDE_BALANCE);}catch{}setBalanceHidden(next);};
 const contacts=useMemo(()=>readContacts(storage),[storage,contactsRevision]),recents=useMemo(()=>readRecents(storage),[storage,contactsRevision]),recentsEnabled=useMemo(()=>recentsOn(storage),[storage,contactsRevision]),names=useMemo(()=>contactNames(contacts),[contacts]);
 const quoteRef=useRef<ReturnType<typeof pageQuotes>|undefined>(undefined);
 const fundsRef=useRef<{wallet:ShieldedWallet;watch:ReturnType<typeof pageQuoteFunds>}|undefined>(undefined);
 if(!quoteRef.current)quoteRef.current=pageQuotes(()=>setQuoteRevision(v=>v+1));
 const quotes=quoteRef.current;
 const poolRef=useRef<RollupPoolStatus|undefined>(undefined);
 const busyRef=useRef(false),restoreRequested=useRef(false),restoring=useRef(false),mounted=useRef(false),createdHere=useRef(false);
 const invoiceBusyRef=useRef(false),lnBusyRef=useRef(false);
 const cacheRef=useRef<ReturnType<typeof pageCache>|undefined>(undefined),sheetRef=useRef<ReturnType<typeof pageSheet>|undefined>(undefined);
 const sessions=useRef(new Set<()=>Promise<void>>());
 const refreshRef=useRef<{request:(network?:boolean)=>Promise<void>;waitingMs:number}|undefined>(undefined);
 const refreshFailed=useRef(false),handleBusy=useRef(false),unifiedRetry=useRef<Promise<void>|undefined>(undefined),unifiedStalledRef=useRef(false),swapsStalledRef=useRef(false);
 const actions=useRef<ReturnType<typeof pageActions>|undefined>(undefined);
 actions.current??=pageActions(()=>{if(mounted.current)setTick(t=>t+1);});
 const refreshes=useRef(new WeakMap<object,{close:()=>Promise<void>}>());
 if(!cacheRef.current)cacheRef.current=pageCache(new IndexedDBShieldedNoteRepository());
 if(!sheetRef.current)sheetRef.current=pageSheet(setSheet);
 const sheetOwner=sheetRef.current;
 useEffect(()=>{if(!busy&&!busyRef.current)sheetOwner.release();},[busy]);
 const reportStartupStage=useCallback((stage:string)=>{if(mounted.current)setStartupStage(stage);onStartupStage?.(stage);},[onStartupStage]);

  const closeTransient=useCallback((mode?:TransientWalletDismissal)=>dismissTransientWalletViews({
   closeSheet:()=>{setSheetOpen(false);setTxView(undefined);setSettingsOpen(false);},
   closeScanner:()=>setScanning(false),
   closeAbout:()=>setAboutOpen(false),
   closeSecurity:()=>{if(mode!=='background')phrasePrompt.current.cancel();if(mode!=='background'||!phrasePrompt.current.active)setSecurityView(view=>mode==='background'&&(view==='contacts'||view==='network'||view==='details')?view:null);setPasskeyPhrase('');setReveal(false);setShowView(false);setShowFull(false);},
 },mode),[]);
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;phrasePrompt.current.cancel();sheetOwner.stop();quotes.clear();fallback.current?.userHandle.fill(0);};},[]);
   useEffect(()=>{if(!suspended&&viewActive)return;closeTransient();},[closeTransient,suspended,viewActive]);
   useEffect(()=>watchPageVisibility(visible=>{phraseForeground.current=visible;setPageVisible(visible);if(!visible)closeTransient('background');}),[closeTransient]);
   useEffect(()=>{
    if(!nativeHost)return;
    return nativeNetwork.subscribe(status=>{phraseActive.current=status.foreground!==false;setNativeActive(status.foreground!==false);if(status.foreground===false)closeTransient('background');});
   },[nativeHost,closeTransient]);
 useEffect(()=>{
  mounted.current=true;
  onShutdown?.(async()=>{restoring.current=true;mounted.current=false;await Promise.all([...sessions.current].map(close=>close()));await cacheRef.current?.drain();if(cacheRef.current)await cacheRef.current.repository[Symbol.asyncDispose]();});
  return()=>onShutdown?.(undefined);
 },[onShutdown]);
 const localReady=!!secret&&early?.secret===secret&&!restoreStarted&&!restoring.current&&!createdHere.current&&!startupFailure&&!poolError&&(!pool||pool.phase==='ready');
 useEffect(()=>{
  if(!secret||restoring.current)return;
  let live=true;
  void loadWalletPoseidon().then(poseidon=>{
   if(!live||restoring.current)return;
   const hash:Hash=(values:bigint[])=>BigInt(poseidon.F.toObject(poseidon(values)));
   const address=shieldedKeysOf(hash,secret).address;
   setEarly(before=>({secret,address,ark:before?.secret===secret?before.ark:undefined}));
  }).catch(()=>{});
  return()=>{live=false;};
 },[secret]);
 useEffect(()=>{
  if(restoring.current||(!onReady&&!onStartupFailure))return;
  const failure=startupFailure||poolError||(pool&&pool.phase!=='ready'?(pool.message||'The pool is not ready. Reconnect to try again.'):'');
  if(failure)onStartupFailure?.(failure,startupFailure?'connection':poolError&&!wallet?.unchecked&&poolError===`Your saved notes: ${wallet?.repositoryError}`?'store':'pool');
  else if(pool?.phase==='ready'&&wallet||previewOnOpen&&localReady)onReady?.();
 },[pool,wallet,startupFailure,poolError,onReady,onStartupFailure,previewOnOpen,localReady]);

 const createWallet=()=>{
  if(busyRef.current||secret)return;
  busyRef.current=true;setBusy(true);setRestoreError('');
  reportStartupStage('Creating private wallet keys');
  try{const fresh=createPageWallet(storage);createdHere.current=true;setSecret(fresh);}
  catch(error){setRestoreError(errorText(error));busyRef.current=false;setBusy(false);}
 };
 useEffect(()=>{if(!nativeHost)void prfSupport().then(setPrf);},[nativeHost]);
 const setupFailed=(error:unknown,mode:'create'|'restore')=>{const view=passkeyFailureView(error,mode);setRestoreError(view.message??errorText(error));if(view.disablePasskeys)setPasskeyOff(true);};
 const createWithPasskey=async(wordCount:PasskeyWordCount)=>{
  if(busyRef.current||secret)return;
  busyRef.current=true;setBusy(true);setRestoreError('');
  reportStartupStage('Creating private wallet keys');
  try{const made=await createPasskeyPageWallet(storage,{rpId:PASSKEY_RP_ID,wordCount,client:flaggingClient(eligible=>{passkeyEligible.current=eligible;}),eligible:()=>passkeyEligible.current});if(!mounted.current)return;setDeviceOnly(storage.getItem(DEVICE_ONLY)==='1');createdHere.current=true;setPasskeyPhrase(made.words);setSecret(made.secret);}
  catch(error){
   const offer=passkeyFailure(error)?.outcome==='fallback'?error as PasskeyFallback:undefined;
   if(!mounted.current){offer?.userHandle.fill(0);return;}
   const unconfirmed=offer?undefined:passkeyConfirmable(error);
   if(offer){fallback.current=offer;setFallbackName(offer.userName);}else if(unconfirmed)setPasskeyConfirm({credentialId:unconfirmed,wordCount});else setupFailed(error,'create');
   busyRef.current=false;setBusy(false);
  }
 };
 const confirmPasskey=async()=>{
  const pending=passkeyConfirm;
  if(!pending||busyRef.current||secret)return;
  busyRef.current=true;setBusy(true);setRestoreError('');
  reportStartupStage('Creating private wallet keys');
  try{const made=await confirmPasskeyPageWallet(storage,{rpId:PASSKEY_RP_ID,...pending,eligible:()=>passkeyEligible.current});if(!mounted.current)return;setPasskeyConfirm(undefined);setDeviceOnly(storage.getItem(DEVICE_ONLY)==='1');createdHere.current=true;setPasskeyPhrase(made.words);setSecret(made.secret);}
  catch(error){if(!mounted.current)return;if(passkeyFailure(error)?.outcome!=='cancelled'){setPasskeyConfirm(undefined);setupFailed(error,'create');}busyRef.current=false;setBusy(false);}
 };
 // The user handle is the lock's key: it stays in this ref, never in state, and is wiped once either choice is made.
 const continueFallback=async()=>{
  const offer=fallback.current;
  if(!offer||busyRef.current)return;
  busyRef.current=true;setBusy(true);setRestoreError('');
  try{const made=await createLockedPageWallet(storage,{rpId:PASSKEY_RP_ID,credentialId:offer.credentialId,userHandle:offer.userHandle,wordCount:offer.wordCount,created:offer.createdAt});if(!mounted.current)return;createdHere.current=true;setPasskeyPhrase(made.words);setSecret(made.secret);}
  catch(error){if(mounted.current){setRestoreError(`${errorText(error)} You can delete the passkey “${offer.userName}” in your passkey settings.`);setPasskeyOff(true);busyRef.current=false;setBusy(false);}}
  finally{fallback.current=undefined;if(mounted.current)setFallbackName('');}
 };
 const cancelFallback=()=>{
  const offer=fallback.current;
  if(!offer||busyRef.current)return;
  fallback.current=undefined;offer.userHandle.fill(0);setFallbackName('');setupFailed(offer,'create');
 };
 const unlockWallet=async()=>{
  if(busyRef.current||secret)return;
  busyRef.current=true;setBusy(true);setRestoreError('');
  try{const opened=await unlockPageWallet(storage,{rpId:PASSKEY_RP_ID});if(mounted.current)setSecret(opened.secret);}
  catch(error){if(mounted.current)setRestoreError(`${passkeyFailure(error)?.outcome==='cancelled'?'The passkey request ended before it finished.':errorText(error)} This wallet unlocks with the passkey “${lockName}”, or with its recovery phrase.`);}
  finally{if(mounted.current){busyRef.current=false;setBusy(false);}}
 };
 // The wallet needs the pool phase, network and token before creation.
 useEffect(()=>{
  const controller=new AbortController();
  void readUntilReady(()=>retryPageRead(()=>rollupApi<RollupPoolStatus>('/status',undefined,sessionFetch??fetch,1000,POOL_ORIGIN,undefined,value=>{if(!restoring.current)reportStartupStage(walletSyncProgressLabel(value));}),controller.signal,{onError:error=>{if(!restoring.current)setStartupError(readErrorText(error));},onTerminal:error=>{if(!restoring.current)setStartupFailure(readErrorText(error));}}),controller.signal,
   {stopped:()=>restoring.current,onAnswer:status=>{poolRef.current=status;setPool(status);if(status.phase==='ready')setInitialPool(status);setStartupError('');}}).catch(()=>{});
  return()=>controller.abort();
 },[]);

 /** Any handle, shielded or plain, rendered through one sheet. */
 const run=async(start:()=>Promise<PaymentHandle|undefined>,title:string,failed?:(error:unknown)=>void,settled?:()=>boolean|void,funded?:()=>void)=>{
  if(busyRef.current||restoring.current||!wallet)return false;
  busyRef.current=true;handleBusy.current=true;setBusy(true);
  return runPageAction(sheetOwner,title,start,{
   live:()=>mounted.current&&!restoring.current,
   settled:()=>{handleBusy.current=false;const kept=settled?.()===false;if(!kept&&mounted.current&&!restoring.current)setAmount('');},
   funded:()=>{handleBusy.current=false;if(mounted.current&&!restoring.current)funded?.();},
   failed:error=>{handleBusy.current=false;failed?.(error);},
   finished:()=>{handleBusy.current=false;if(mounted.current&&!restoring.current){busyRef.current=false;setBusy(false);setTick(t=>t+1);}},
  });
 };

 const [shieldNote,setShieldNote]=useState<{key:string;place:string;reason:ShieldSkipReason}>(),[combineNote,setCombineNote]=useState<{asset:bigint;reason:Exclude<MergeSkipReason,'cooling'>}>();
 useEffect(()=>{setShieldNote(undefined);setCombineNote(undefined);},[wallet]);
 const shieldAgain=(coins:readonly ArkCoin[],place:string)=>{
  setShieldNote(undefined);const current=sheetOwner.session(),key=shieldCoinKey(coins);
  void run(()=>wallet!.shield(coins,reason=>{if(current())setShieldNote({key,place,reason});}),'Shielding again');
 };
 const combineNotes=()=>{
  setCombineNote(undefined);const current=sheetOwner.session();
  void run(()=>wallet!.mergeLargest(sendField,reason=>{if(current())setCombineNote({asset:sendField,reason});}),'Merging two notes',undefined,()=>false);
 };

 const listAsset=async(id:string)=>{
  if(busyRef.current||restoring.current||!wallet)return;
  busyRef.current=true;setBusy(true);setListingError(undefined);
  try{await wallet.listAsset(id);if(mounted.current&&!restoring.current)setListed(id);}
  catch(error){if(mounted.current&&!restoring.current)setListingError({id,message:errorText(error)});}
  finally{if(mounted.current&&!restoring.current){busyRef.current=false;setBusy(false);setTick(t=>t+1);}}
 };

 const renew=async(place:'home'|'receive')=>{
  if(busyRef.current||restoring.current||!wallet)return;
  const current=sheetOwner.session();
  busyRef.current=true;setBusy(true);quotes.clear();setRenewNote(undefined);
  try{await renewPageCoins(started=>wallet.renew(started,reason=>{if(current())setRenewNote({place,reason});}),sheetOwner);}
  catch{}
  finally{if(mounted.current&&!restoring.current){busyRef.current=false;setBusy(false);if(current())sheetOwner.release();fundsRef.current?.watch.update();setTick(t=>t+1);}}
 };

 const acceptFee=(target:ShieldedWallet,shown:DepositFeeSchedule)=>{
  setFeeAnswer(undefined);
  void acceptPageFee(target,shown).then(answer=>{if(mounted.current&&!restoring.current)setFeeAnswer(answer);});
 };

 const lnFail=(error:unknown,source:ReceiveError['source']='receiver')=>{
  // A refused method shows from the service's saved state, so no later action can clear it; the tick makes the effect read it.
  if(methodsFailure(error))setTick(t=>t+1);else setReceiveError(source,noSwapErrorText(error)??readErrorText(error));
 };
 const receiveCurrent=(service:LnurlService|undefined)=>mounted.current&&!restoreRequested.current&&!restoring.current&&lnurlRef.current===service;
 const lightning=async(action:(service:LnurlService|undefined)=>Promise<void>)=>{
  if(!wallet?.swaps||restoreRequested.current||restoring.current)return;
  const service=lnurlRef.current;
  lnBusyRef.current=true;setLnBusy(true);setReceiverError('');
  try{await action(service);}catch(error){if(receiveCurrent(service))lnFail(error);}
  finally{if(mounted.current&&lnurlRef.current===service){lnBusyRef.current=false;setLnBusy(false);}}
 };
 const createInvoice=async(amount:bigint)=>{
  const swaps=wallet?.swaps;if(!swaps||restoreRequested.current||restoring.current)return;
  const current=()=>mounted.current&&!restoring.current&&lnLimits.current===swaps;
  invoiceBusyRef.current=true;setInvoiceBusy(true);setInvoiceError('');
  try{
   const r=await swaps.receive({via:'lightning',amount});
   if(current()){invoiceTried.current=undefined;setInvoice({id:r.id,bolt11:r.artifact.bolt11,outcome:r.outcome,amount,pays:r.give.amount,fee:r.fee.amount});}
  }catch(error){if(current())setInvoiceError(noSwapErrorText(error)??errorText(error));}
  finally{if(mounted.current){invoiceBusyRef.current=false;setInvoiceBusy(false);}}
 };
 // The saved address shows at every launch, so only a landed bind may spend the one automatic restart.
 const clearReceiveRestart=()=>{const storage=receiveRecoveryStorage();if(storage)clearPrivateReceiveRestart(storage);};
 // A nameless receiver is never shown: the activation that registered it names it before it resolves.
 const showReceiver=(service:LnurlService,receiver:LnurlReceiver)=>{const address=receiver.lightningAddress;if(address&&receiveCurrent(service)){unifiedAddressRef.current=address;setUnifiedAddress(address);unifiedStalledRef.current=false;setUnifiedStalled(swapsStalledRef.current);setUnifiedStage('Unified address ready');setReceiverError(swapsStalledRef.current?SWAPS_STALLED:'');}};
 // An activation rejects with a method error only after its bind has landed, so the address exists and is shown.
 const bound=async(service:LnurlService|undefined,action:(service:LnurlService)=>Promise<void>)=>{
  if(!service)throw new Error('The wallet is still loading.');
  try{await action(service);}
  catch(error){
   if(methodsFailure(error)&&receiveCurrent(service)){clearReceiveRestart();const owned=await service.current();if(owned)showReceiver(service,owned);}
   throw error;
  }
 };
 const receiveStalled=()=>unifiedStalledRef.current||swapsStalledRef.current;
 const retryUnified=()=>{
  if(receiveStalled()){clearReceiveRestart();unifiedStalledRef.current=swapsStalledRef.current=false;setUnifiedStalled(false);setReceiverError('');setUnifiedStage('Restarting private receive');reload();return Promise.resolve();}
  return lightning(service=>bound(service,async service=>{
   const owned=await service.claimName({privately:true});clearReceiveRestart();showReceiver(service,owned);
  }));
 };
 const lightningReloadDisabled=(target=wallet)=>busyRef.current||handleBusy.current||actions.current!.busy||invoiceBusyRef.current||lnBusyRef.current||target?.swaps?.recoveryRunning()===true;
 const reloadLightning=()=>{if(!lightningReloadDisabled())reload();};
 const retryPrivateReceive=():boolean=>{
  if(busyRef.current||handleBusy.current||actions.current!.busy)return false;
  if(receiveStalled()){if(!lightningReloadDisabled())void retryUnified();return false;}
  if(wallet?.swaps&&lnurlRef.current){unifiedRetry.current??=retryUnified().finally(()=>{unifiedRetry.current=undefined;});void unifiedRetry.current;return true;}
  if(startupError||receiverError)reloadLightning();
  return false;
 };

 const restoreWallet=async(withPasskey=false)=>{
  if(secret||wallet){setRestoreError('A wallet is already loaded. Clear it before restoring another wallet.');return;}
  if(busyRef.current||restoreRequested.current||restoring.current)return;
  restoreRequested.current=true;setRestoreStarted(true);setRestoreError('');
  try{
   const options={cache:cacheRef.current!,storage:storage,reload,stop:async()=>{
    restoring.current=true;busyRef.current=true;quotes.clear();setBusy(true);setRestoreError('');sheetOwner.stop();
    await Promise.all([...sessions.current].map(close=>close()));setWallet(undefined);setEarly(undefined);
   }};
   await (withPasskey?restorePasskeyPageWallet({...options,rpId:PASSKEY_RP_ID}):restorePageWallet(restore,{...options,typed:true}));
  }catch(error){if(mounted.current)setupFailed(error,'restore');}
  finally{
   if(!restoring.current){
    restoreRequested.current=false;
    const service=lnurlRef.current;
    if(service)void service.current().then(owned=>{if(owned)showReceiver(service,owned);}).catch(error=>{if(receiveCurrent(service))lnFail(error);});
   }
   if(mounted.current){busyRef.current=false;setBusy(false);setRestoreStarted(false);}
  }
 };

 useEffect(()=>{
  if(!initialPool||!secret||restoring.current)return;
  reportStartupStage('Preparing private wallet keys');
  unifiedAddressRef.current='';payoutWatchRevision.current=0;setUnifiedAddress('');setReceiveErrors([]);setLightningStartError('');setLightningNotice(undefined);setPrivateNotice('');setPayoutWatchError('');setInvoice(undefined);setInvoiceError('');setListingError(undefined);
  const status=initialPool,network=status.network;
  const operator=typeof network?.serverKey==='string'&&/^[0-9a-f]{64}$/i.test(network.serverKey)&&(network.exitDelay?.type==='blocks'||network.exitDelay?.type==='seconds')&&Number.isSafeInteger(network.exitDelay.value)&&network.exitDelay.value>0?{serverPubKey:network.serverKey,exitDelay:{type:network.exitDelay.type,value:network.exitDelay.value}}:undefined;
  let journal:IndexedDbLightningRepository;
  let nativeOpened=false;
 let autoRestartTimer:ReturnType<typeof setTimeout>|undefined;
 let stopReceiveWatchdogs=()=>{};
  const stopReceiveRestarts=()=>{
   stopReceiveWatchdogs();if(autoRestartTimer!==undefined)clearTimeout(autoRestartTimer);autoRestartTimer=undefined;
  };
 let stopOpeningProgress=()=>{};
  const startController=new AbortController();
  unifiedStalledRef.current=swapsStalledRef.current=false;setUnifiedStalled(false);setUnifiedStage('Starting the private Lightning service');
  let companion:Wallet|undefined,lnurl:ReturnType<typeof createLnurlReceive>|undefined;
  let starting:Promise<PageLightning<Wallet,Awaited<ReturnType<typeof createPrivateLightning>>,ReturnType<typeof createLnurlReceive>>|undefined>|undefined;
  const lnurlPaymentScope=new AbortController();
  const dispose=(created:ShieldedWallet)=>disposeAfterPageReads(created,refreshes.current,async()=>{
   try{await lnurl?.dispose();}finally{
    if(lnurlRef.current===lnurl)lnurlRef.current=undefined;
    try{await created.dispose();}finally{try{await companion?.dispose();}finally{await journal[Symbol.asyncDispose]();}}
   }
  });
   const session=openPageWallet(async()=>{
   reportStartupStage('Preparing private wallet keys');
   const poseidon=await loadWalletPoseidon(),hash:Hash=(v:bigint[])=>BigInt(poseidon.F.toObject(poseidon(v)));
   return hash;
  },async(hash,signal)=>{
   journal=new IndexedDbLightningRepository();companion=undefined;lnurl=undefined;
   let created:ShieldedWallet|undefined;
    const privateFetch=nativeHost?nativeSessionFetch():undefined,lnurlFetch=nativeHost?nativeSessionFetch(nativeOperationFetch('lnurl',crypto.randomUUID(),lnurlPaymentScope.signal)):undefined,lnurlFetchFor=nativeHost?(signal:AbortSignal)=>nativeSessionFetch(nativeOperationFetch('lnurl',crypto.randomUUID(),signal)):undefined,claimFetch=nativeHost?nativeSessionFetch(nativeClaimFetch):undefined;
    const providers=nativeHost?nativeWalletProviders(network.arkUrl,network.indexerUrl??network.arkUrl):PRIVATE?PRIVATE.providers(network.arkUrl,network.indexerUrl??network.arkUrl):{arkProvider:new RestArkProvider(network.arkUrl),indexerProvider:new RestIndexerProvider(network.indexerUrl??network.arkUrl)};
    const pairing=PRIVATE&&!nativeHost&&!status.privateLightning?undefined:createLightningWallet(secret,{...providers,...(nativeHost?{lazyInitialization:true}:{})});pairing?.catch(()=>{});
   const openingProgress=createWalletOpeningProgress(stage=>{if(session.active()&&mounted.current&&!restoring.current)reportStartupStage(stage);});
   stopOpeningProgress=()=>openingProgress.stop();
   try{
    reportStartupStage('Connecting to the private wallet');
    if(privateFetch)await reconcileNativeJournal(privateFetch,POOL_ORIGIN);
    else if(PRIVATE)await PRIVATE.reconcile();
    reportStartupStage('Catching up with the private pool');
    const bornAt=bornAtFor(storage,BORN,{token:status.pool!.token,batches:status.pool!.batches});
    created=await ShieldedWallet.create({
     identity:SingleKey.fromHex(deriveWalletKeyMaterial(secret,'mutinynet').nativeSecret),
     ...providers,
     storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository()},
     settlementConfig:false,walletMode:'static',
     pool:{origin:POOL_ORIGIN,status},secret,hash,prover:browserProver(()=>poolRef.current??status,privateFetch?bundledProvingFetch(privateFetch):PRIVATE?.fetch),
     onSyncProgress:progress=>openingProgress.update(progress),
     ...(nativeHost?{networkPrivacy:true,fetcher:privateFetch,lnurlFetch,claimFetch,poolPage:100,pendingNullifiers:()=>new Set(pendingPoolNullifiers(POOL_ORIGIN)),pendingOutpoints:()=>new Set(pendingPoolOutpoints(POOL_ORIGIN))}
      :PRIVATE?{networkPrivacy:true,fetcher:PRIVATE.fetch,claimFetch:PRIVATE.fetch,poolPage:PRIVATE.pageSize,batchSwaps:false,maxShieldCoins:PRIVATE_SHIELD_COINS,pendingNullifiers:()=>new Set(PRIVATE.journal.pendingPoolNullifiers(PRIVATE.poolOrigin)),pendingOutpoints:()=>new Set(PRIVATE.journal.pendingPoolOutpoints(PRIVATE.poolOrigin))}:{}),
     shieldedRepository:cacheRef.current!.repository,bornAt,lightningSpendStore:journal,signal,
     onArkAddress:ark=>{if(mounted.current&&!restoring.current)setEarly(e=>e?.secret===secret?{...e,ark}:e);},
    });
    nativeOpened=true;
    void created.started.catch(error=>{if(session.active()&&!restoring.current&&mounted.current)setPoolError(errorText(error));});
    let lightningStartupFailed=false;
    const reportLightningStartError=(error:unknown)=>{
     if(session.active()&&!restoring.current&&mounted.current){
      lightningStartupFailed=true;stopReceiveRestarts();setLightningStartError(errorText(error));
      setLightningNotice(current=>current?.busy?undefined:current);
     }
    };
    const reportLightningNotice=(error:unknown)=>{
     if(session.active()&&!restoring.current&&mounted.current){
      const notice={message:errorText(error),busy:error instanceof LightningSessionBusy};
      if(notice.busy&&lightningStartupFailed)return;
      setLightningNotice(current=>notice.busy&&current&&!current.busy?current:notice);
     }
    };
    const restartStalled=(message:string,stillCurrent:()=>boolean)=>{
     if(!stillCurrent()||autoRestartTimer)return;
     unifiedStalledRef.current=true;setUnifiedStalled(true);
     if(document.hidden){setReceiverError(`${message} Return to Shielded and restart private receive.`);return;}
     const storage=receiveRecoveryStorage();
     if(!storage||!claimPrivateReceiveRestart(storage)){setReceiverError(`${message} Use Restart private receive.`);return;}
     setUnifiedStage('Restarting private receive');
     setReceiverError(`${message} Restarting private receive automatically once.`);
     const deferRestart=()=>{
      setUnifiedStage('Private receive stalled');
      setReceiverError(`${message} Use Restart private receive.`);
     };
     autoRestartTimer=setTimeout(()=>{
      autoRestartTimer=undefined;
      if(!stillCurrent()||!unifiedStalledRef.current)return;
      if(lightningReloadDisabled(created)){deferRestart();return;}
      restartWhenVisible(()=>document.hidden,reload,deferRestart);
     },800);
    };
   stopReceiveRestarts();
   const startupWatchdog=createProgressWatchdog(PRIVATE_RECEIVE_STALL_MS,()=>restartStalled('Private receive did not finish starting.',()=>mounted.current&&!restoring.current&&!lnurlRef.current));
   const activationWatchdog=createProgressWatchdog(PRIVATE_RECEIVE_STALL_MS,()=>restartStalled('Private receive stopped making progress.',()=>receiveCurrent(lnurl)));
   // The address service can be up while the swap service still hangs, and the Bitcoin and invoice views wait on that one, so its mark outlives a landed address.
   // It offers the restart and never takes it: a landed bind clears the restart stamp, so every load would reload the page again.
   const swapsWatchdog=createProgressWatchdog(PRIVATE_RECEIVE_STALL_MS,()=>{
    if(!mounted.current||restoring.current||created?.swaps)return;
    swapsStalledRef.current=true;if(unifiedStalledRef.current)return;
    setUnifiedStalled(true);setReceiverError(SWAPS_STALLED);
   });
   stopReceiveWatchdogs=()=>{startupWatchdog.stop();activationWatchdog.stop();swapsWatchdog.stop();};
    const startLnurl=(service:ReturnType<typeof createLnurlReceive>)=>{
     if(!current())return;
     startupWatchdog.stop();activationWatchdog.arm();
     lnurl=service;lnurlRef.current=service;
     void service.current().then(owned=>{if(owned&&current())showReceiver(service,owned);}).catch(error=>{if(receiveCurrent(service))lnFail(error);});
     const activate=async(attempt=0):Promise<void>=>{
      if(!receiveCurrent(service))return;
      try{
       const owned=await service.claimName({privately:true});
       activationWatchdog.stop();clearReceiveRestart();
       if(current())showReceiver(service,owned);
      }catch(error){
       if(methodsFailure(error)&&receiveCurrent(service)){
        clearReceiveRestart();
        const owned=await service.current().catch(()=>undefined);
        if(owned&&current())showReceiver(service,owned);
       }
       if(!receiveCurrent(service))return;
       if(unifiedAddressRef.current){activationWatchdog.stop();if(methodsFailure(error))lnFail(error);return;}
       if(attempt<2){
        activationWatchdog.arm();
        setReceiverError(`${readErrorText(error)} Retrying privately…`);
        setTimeout(()=>{void activate(attempt+1);},800*2**attempt);
       }else{activationWatchdog.stop();lnFail(error);}
      }
     };
     void activate();
     service.start((error,source)=>{
      if(current()&&receiveCurrent(service)){
       if(methodsFailure(error))setReceiveError(source,'');
       lnFail(error,source);
      }
     },source=>{if(current()&&receiveCurrent(service))setReceiveError(source,'');});
    };
   if(pairing){
   startupWatchdog.arm();swapsWatchdog.arm();
    starting=startPageLightning({
     pairing,
     swaps:(paired,signal)=>createPrivateLightning({wallet:created!,companion:paired,journal,onError:reportLightningNotice,signal,...(nativeHost?{...nativeSwapConfig(),executorUrl:nativeSessionUrl(EXECUTOR_BASE)}:PRIVATE?privateSwapConfig(PRIVATE):{})}),
      lnurl:async(paired,swaps,signal)=>createLnurlReceive({identity:created!.identity,companion:paired,journal,owner:await lightningOwner(paired),pool:status.pool!.token,baseUrl:LNURL_BASE,signal,onStage:stage=>{if(mounted.current&&!restoring.current){startupWatchdog.stop();activationWatchdog.arm();setUnifiedStage(stage);}},...(lnurlFetchFor?{fetchFor:lnurlFetchFor}:{}),...(operator?{operator}:{}),onPayouts:async(payouts,payoutSignal)=>(await swaps).registerPayouts(payouts,payoutSignal),onPayoutError:(error,revision)=>{if(revision>=payoutWatchRevision.current&&session.active()&&mounted.current&&!restoring.current){payoutWatchRevision.current=revision;setPayoutWatchError(errorText(error));}},onPayoutReady:revision=>{if(revision>=payoutWatchRevision.current&&session.active()&&mounted.current&&!restoring.current){payoutWatchRevision.current=revision;setPayoutWatchError('');}},shieldedAddress:()=>created!.shieldedAddress()}),
     signal:startController.signal,
     onLnurl:startLnurl,active:()=>session.active(),handOver:parts=>{swapsWatchdog.stop();if(swapsStalledRef.current&&!unifiedStalledRef.current){setUnifiedStalled(false);setReceiverError('');}swapsStalledRef.current=false;companion=parts.companion;lnurl=parts.lnurl;created!.swaps=parts.swaps;},report:reportLightningStartError,
    });
    startingRef.current=starting;void starting.then(parts=>{
     if(startingRef.current===starting)startingRef.current=undefined;
     if(!parts&&lnurlRef.current===lnurl)lnurlRef.current=undefined;
    });
   }
    return created;
   }catch(error){
    void pairing?.then(c=>c.dispose()).catch(()=>{});
    try{if(created)await dispose(created);else await journal[Symbol.asyncDispose]();}
    catch(cleanup){throw new Error('The previous wallet could not be closed. Reload before trying again.',{cause:cleanup});}
    throw error;
   }finally{openingProgress.stop();}
  },dispose,{shouldRetry:()=>!nativeOpened,onError:error=>{if(session.active()&&!restoring.current&&mounted.current)setStartupError(errorText(error));},onTerminal:error=>{if(session.active()&&!restoring.current&&mounted.current)setStartupFailure(errorText(error));}});
  let legacy=Promise.resolve();
  const unwatch:(()=>void)[]=[],current=()=>session.active()&&!restoring.current&&mounted.current;
  const finishClose=pageClose(async(closed:ReturnType<typeof session.close>)=>{const owned=await closed;await legacy;if(owned)await epochIdle(owned.account,()=>undefined);sessions.current.delete(close);});
  const close=()=>{
   stopOpeningProgress();
   startController.abort();
   stopReceiveRestarts();
   const closed=session.close();for(const off of unwatch.splice(0))off();sheetOwner.stop();
   return finishClose(closed);
  };
  sessions.current.add(close);
  void session.ready.then(async created=>{
   if(!created||!current())return;
   setStartupError('');setStartupFailure('');
   // A wallet made here was only ever shown with this status's fee, so it accepts that one, never a newer one. A failed save shows as the saved-notes error.
   const shown=createdHere.current&&created.depositFeePaused?depositFeeFor(status):undefined;if(shown)void created.acceptDepositFee(shown).catch(()=>{});
   const funds=pageQuoteFunds(()=>({token:created.pool.status.pool?.token,notes:created.mergeableAssets().flatMap(asset=>created.shieldedNotes(asset)),inFlight:created.inFlight,unchecked:created.unchecked}),()=>{quotes.clear();setQuoteRevision(v=>v+1);});
   fundsRef.current={wallet:created,watch:funds};
   unwatch.push(created.onShieldedChange(()=>{if(current()){funds.update();setTick(t=>t+1);}}));
   unwatch.push(created.onAction(handle=>{if(current()){actions.current!.track(handle);funds.update();quotes.clear();sheetOwner.announce(handle,handle.title,busyRef.current);}}));
   legacy=importLegacySent(created,storage,current).catch(error=>{if(current())setPoolError(errorText(error));});
   if(created.repositoryError)setPoolError(`Your saved notes: ${created.repositoryError}`);
   if(phraseEarly.current){phraseEarly.current=false;closeSettings();}setWallet(created);
   reportStartupStage('Private balance ready');
   if(createdHere.current){busyRef.current=false;setBusy(false);}
   const parts=await starting;
   if(!parts||!current())return;
   unwatch.push(parts.swaps.onUpdate(({swap,outcome})=>{if(current()&&lnurlRef.current===parts.lnurl)setInvoice(i=>i?.id===swap.id?{...i,outcome,failure:swap.failure}:i);}));
   setTick(t=>t+1);
  }).catch(error=>{if(current()){setStartupError(errorText(error));setStartupFailure(errorText(error));if(createdHere.current){busyRef.current=false;setBusy(false);}}});
   return()=>{lnurlPaymentScope.abort();void close().catch(()=>{});};
  },[initialPool,secret,nativeHost,reportStartupStage]);

 // No page timer: the wallet's watcher stream and its 60 s watchdog are what move `tick`.
 useEffect(()=>{
  if(!wallet)return;
  // Per session, so a late read from a replaced wallet cannot reseed this one into announcing its whole history.
  let seen:ActivitySeen|undefined;
  setNotice(undefined);setHistoryRead(false);setHistoryError('');
  // Only balance.available is shown, and it comes off the contract snapshot the coins read has just synced; a live balance adds an explorer /utxo read for boarding totals nothing here reads.
  const refresh=pageRefresh({coins:()=>wallet.coins(),balance:(network:boolean)=>network?wallet.getBalance():wallet.getStoredBalance(),address:()=>wallet.getAddress(),history:()=>wallet.getActivityHistory(),lightningHistory:async()=>wallet.swaps?.getActivityHistory()},(data,errors)=>{
   if(restoring.current||!mounted.current)return;
   if(fundsRef.current?.wallet===wallet)fundsRef.current.watch.update(data.coins);
   if(data.coins){setCoins(data.coins);setCoinsRead(true);}if(data.balance)setArkAvailable(data.balance.available);if(data.address!==undefined)setArkAddress(data.address);
   setHistoryError(errors.history??'');if(data.history)setHistoryRead(true);
   if(data.history||data.lightningHistory){
    const history=pageActivityHistory(data.history??[],data.lightningHistory??[]);setRows(history);
    const moved=pageActivityNotice(history,seen,(data.history?1:0)|(data.lightningHistory?2:0),assetLabel);seen=moved.seen;
    if(moved.notice)setNotice(moved.notice);
   }
   if(nativeHost)refreshFailed.current=!!errors.coins&&!!errors.balance&&!!errors.history;
   else refreshFailed.current=false;
    const read=pageReadErrors(errors);setRefreshError(read.error);setRefreshBusy(read.busy);setPool(wallet.pool.status);poolRef.current=wallet.pool.status;
   setPoolError(e=>wallet.repositoryError?`Your saved notes: ${wallet.repositoryError}`:e.startsWith('Your saved notes: ')?'':e);
  },{retry:nativeHost,stored:['balance']});
  const close=async()=>{await refresh.close();sessions.current.delete(close);};
  refreshes.current.set(wallet,refresh);refreshRef.current=refresh;sessions.current.add(close);
  return()=>{if(refreshRef.current===refresh)refreshRef.current=undefined;void close();};
 },[wallet]);
 useEffect(()=>{refreshRef.current?.request();},[wallet,tick]);
 // Every tick, so a reservation the wallet can prove dead goes without waiting for the next wallet open.
 useEffect(()=>{
  if(!wallet||!nativeHost&&!PRIVATE)return;
  let live=true;
  void (nativeHost?reconcileNativeJournal(sessionFetch??fetch,POOL_ORIGIN,wallet):PRIVATE!.reconcile(wallet))
   .then(pending=>({pending,releasable:nativeHost?releasableNativeJournal(POOL_ORIGIN):PRIVATE!.journal.releasable(PRIVATE!.poolOrigin)}))
   .then(({pending,releasable})=>{if(live){setNativePending(pending);setJournalError('');setReleasable(releasable);}},error=>{if(live)setJournalError(errorText(error));});
  return()=>{live=false;};
  },[wallet,tick,nativeHost,sessionFetch]);
 const releaseReserved=()=>{
  setConfirmRelease(false);
  try{
   setReleaseNote(releaseLine(nativeHost?forceReleaseNativeJournal(POOL_ORIGIN):PRIVATE!.journal.forceRelease(PRIVATE!.poolOrigin)));setReleasable(0);
   setTick(t=>t+1);
  }catch(error){setReleaseError(errorText(error));}
 };
 useEffect(()=>{
  const service=lnurlRef.current;if(!wallet||!unifiedAddress||!service||!receiveCurrent(service))return;
  let stop=false;
  void readPrivateReceiveNotice(service,()=>!stop&&receiveCurrent(service),setPrivateNotice,message=>setReceiveError('state',message));
  return()=>{stop=true;};
 },[wallet,tick,unifiedAddress,lnBusy,restoreStarted]);
 useEffect(()=>{lnLimits.current=wallet?.swaps;lnLimitsRead.current++;setLnBounds(undefined);setLnBoundsError('');},[wallet,wallet?.swaps]);
 // markets() must load the snapshot before resolve() reads it.
 const readLnBounds=()=>{
  const swaps=wallet?.swaps;if(!swaps)return;
  const revision=++lnLimitsRead.current,current=()=>mounted.current&&lnLimits.current===swaps&&lnLimitsRead.current===revision;
  setLnBounds(undefined);setLnBoundsError('');
  void (async()=>{
   const markets=await swaps.markets(),route=await swaps.resolve({via:'lightning'}),bounds=invoiceBounds(markets,route);
   if(!bounds)throw new Error('No Lightning invoice limits are available.');
   if(current())setLnBounds(bounds);
  })().catch(error=>{if(current())setLnBoundsError(errorText(error));});
 };
 const wantsInvoice=receiveMode==='unified'&&receiveAmount(typedAmount(lnAmount,lnAmountFor,''))!==undefined;
 useEffect(()=>{if(wantsInvoice&&!suspended)readLnBounds();},[wantsInvoice,wallet,wallet?.swaps,suspended]);

 useEffect(()=>{
  if(!pool)return;
  if(PRIVATE){prefetchProvingKeys(pool,'spend','',sessionFetch);if(pool.proving?.join)prefetchProvingKeys(pool,'join','',sessionFetch);return;}
  if(tab==='send')prefetchProvingKeys(pool,'spend','',provingFetch);
 },[tab,pool,sessionFetch,provingFetch]);
 const docked=narrow&&(pool?.phase==='ready'||localReady);
 useEffect(()=>{
  if(!nativeHost)return;
  const root=document.documentElement;
  root.classList.toggle('native-sheet-open',docked&&sheetOpen);
  return()=>{root.classList.remove('native-sheet-open');};
 },[docked,sheetOpen,nativeHost]);
 useEffect(()=>{if(!docked)setSheetOpen(false);},[docked]);
 // The sheets share a scroller. A deep Activity offset can hide the next tab's QR or recipient.
 useLayoutEffect(()=>{if(docked&&panelBody.current)panelBody.current.scrollTop=0;},[tab,docked]);
 useEffect(()=>{const panel=panelNode.current;if(!viewActive||suspended||!sheetOpen||!docked||!panel)return;
  // Everything behind the open sheet goes inert, for Tab and for a screen reader's cursor; the backdrop still closes it and the bar keeps reporting.
  const behind:Element[]=[];let el:Element=panel;
   const skip=tab==='activity'?'.stock-backdrop,.stock-soundbar,.stock-scan,.stock-dock,.wallet-balance-notice,.tx-sheet-layer,[inert]':'.stock-backdrop,.stock-soundbar,.stock-scan,.wallet-balance-notice,.tx-sheet-layer,[inert]';
   while(el.parentElement&&!el.classList.contains('stock-page')){const up=el.parentElement;for(const other of Array.from(up.children))if(other!==el&&!other.matches(skip))behind.push(other);el=up;}
  for(const other of behind)other.setAttribute('inert','');
  const key=(e:KeyboardEvent)=>{if(e.key==='Escape')setSheetOpen(false);};
  addEventListener('keydown',key);const root=document.documentElement,was=root.style.overflow,back=document.activeElement as HTMLElement|null;root.style.overflow='hidden';panel.querySelector<HTMLElement>('.stock-panel-head button')?.focus();
   return()=>{removeEventListener('keydown',key);root.style.overflow=was;for(const other of behind)other.removeAttribute('inert');if(!document.activeElement?.closest('.stock-dock'))back?.focus();};},[sheetOpen,docked,tab,viewActive,suspended]);
 // A finished action leaves the bar after a moment; a failure stays until it is dismissed.
 useEffect(()=>{if(!shouldAutoDismissPaymentResult(sheet,pageVisible&&viewActive&&!suspended&&!hidden))return;const timer=setTimeout(()=>sheetOwner.clear(),5000);return()=>clearTimeout(timer);},[sheet,pageVisible,viewActive,suspended,hidden]);
 // Each read builds the bearer key's account, so it runs when the link or wallet changes, not on every tick.
 useEffect(()=>{
  setClaimView(undefined);
  if(!wallet||!claim||claimTokenError(claim))return;
  let stop=false;
  void wallet.inspectLink(claim).then(view=>{if(!stop)setClaimView(view);},error=>{if(!stop)setClaimView({error:errorText(error)});});
  return()=>{stop=true;};
 },[wallet,claim,claimRead]);
 // Opening another link in this tab changes only the hash, so the page does not reload.
 useEffect(()=>{
  const changed=()=>{if(location.pathname.replace(/\/+$/,'')==='/claim')setClaim(location.hash.slice(1));};
  addEventListener('hashchange',changed);return()=>removeEventListener('hashchange',changed);
 },[]);
 const leaveClaim=()=>{setClaim('');history.replaceState(null,'','/wallet');};
 const claimNow=async()=>{if(await run(()=>wallet!.claimLink(claim),claimView&&'mine' in claimView&&claimView.mine?'Taking back a link':'Claiming a link'))leaveClaim();else setClaimRead(n=>n+1);};
 const mintLink=async()=>{
  const before=new Set(wallet?.links().map(l=>l.key));
  if(await run(()=>wallet!.mintLink(assetId?units!:sendSats!,assetId||undefined),'Creating a claim link'))setMinted(wallet!.links().find(l=>!before.has(l.key))?.token??'');
 };
 const links=wallet?.links()??[],mintedLink=links.find(l=>l.token===minted),claimProblem=claim?claimTokenError(claim):'';

 const receiveBlocked=restoreRequested.current||restoring.current||restoreStarted;
 const reserves=Object.keys(pool?.pool?.reserves??{}),address=receiveBlocked?'':wallet?.shieldedAddress()??(early?.secret===secret?early.address:''),funding=receiveBlocked?'':arkAddress||(early?.secret===secret?early.ark??'':''),listingFull=listingBlocked(pool?.pool);
 const synced=!!wallet,balance=wallet?.shieldedBalance()??0n;
 const assetUnits=(id:string)=>wallet?.shieldedBalance(assetFieldOfId(id))??0n;
 const held=heldAssets({reserves,shielded:assetUnits,coins});
 const metadata=useMemo(()=>wallet?assetMetadata({storage,details:id=>wallet.assetManager.getAssetDetails(id),onChange:()=>{if(mounted.current)setAssetRevision(v=>v+1);}}):undefined,[wallet,storage]);
 const referenced=new Set([...held.map(h=>h.assetId),...rows.flatMap(row=>row.txs.flatMap(tx=>tx.assets??[]).map(a=>a.assetId)),...reserves]),referencedKey=[...referenced].join();
 useEffect(()=>{metadata?.want(referenced);},[metadata,referencedKey,tick]);
 const assetLabel=(id:string,amount:bigint)=>assetText(amount,id,metadata?.get(id));
 const requestIds=requestAssets(receiveMode,held,reserves,id=>!!metadata?.get(id)),requestAsset=requestIds.includes(chosenRequestAsset)?chosenRequestAsset:'',requestMeta=requestAsset?metadata?.get(requestAsset):undefined,amountNow=typedAmount(lnAmount,lnAmountFor,requestAsset);
 const requestOptions=requestIds.map(id=>{const meta=metadata?.get(id);return {id,label:`${assetTitle(id,meta)} · ${UNVERIFIED}`,unit:markedUnit(meta),decimals:meta?.decimals??0};});
 // A tab switch or a lost holding changes the unit without a pick: amountNow hides the old digits in that render, and this then drops them.
 useEffect(()=>{setLnAmount('');},[requestAsset,requestMeta?.decimals]);
 const sendAsset=held.find(h=>h.assetId===assetId),sendMeta=assetId?metadata?.get(assetId):undefined,decimals=sendMeta?.decimals??0,units=assetId?parseAssetAmount(amount,decimals):undefined,sendSats=assetId?undefined:sendAmount(amount),recipientError=assetRecipientError(sendAsset,to),holdingsKnown=!!wallet&&coinsRead,sendBlocked=!!pendingLink||(!!assetId&&(!sendAsset||units===undefined))||(!assetId&&!!amount&&sendSats===undefined&&!invoiceCarriesAmount(to));
 // The picker lists only held assets, so one sent away falls back to Bitcoin; details arriving rescale typed digits by 10^decimals, so they go.
 useEffect(()=>{if(assetId&&!sendAsset){setAssetId('');setAmount('');}},[assetId,!!sendAsset]);
 const amountScale=useRef<[string,number]>(['',0]);
 useEffect(()=>{const [id,was]=amountScale.current;amountScale.current=[assetId,decimals];if(id===assetId&&was!==decimals)setAmount('');},[assetId,decimals]);
 const arkAssetRecipient=!!assetId&&isValidArkAddress(arkTarget(to.trim())??''),carrier=arkAssetRecipient?withSats.trim():'',carrierSats=carrier?sendAmount(carrier):undefined,carrierError=carrier&&carrierSats===undefined?SATS_AMOUNT_ERROR:'';
 const sendVisible=tab==='send'&&(!docked||sheetOpen);
 const requestKey=JSON.stringify([tab,to,amount,assetId,carrier,String(units)]);
 const quoteContext={wallet:wallet??quotes,revision:wallet&&fundsRef.current?.wallet===wallet?fundsRef.current.watch.revision:0,key:requestKey};
 const {quote,error:quoteError,needs:quoteNeeds,pending:quoting,expired:expiredQuote}=quotes.read(quoteContext);
 useLayoutEffect(()=>{
  quotes.invalidate(quoteContext,sendVisible);
 },[wallet,requestKey,quoteContext.revision,sendVisible]);
 const quoteBlocked=(working:boolean)=>!wallet||tab!=='send'||!to.trim()||(!amount&&!isInvoice(to))||sendBlocked||!!recipientError||!!carrierError||working||restoring.current||quoting;
 const reviewDisabled=quoteBlocked(busy||busyRef.current)||fundsRef.current?.wallet!==wallet;
 const getQuote=()=>{
  const funds=fundsRef.current;if(!wallet||quoteBlocked(busyRef.current)||funds?.wallet!==wallet)return;
  quotes.load({...quoteContext,revision:funds.watch.update()},assertCurrent=>{
   const request:PaymentRequest={raw:sendTarget(sendAsset,to,assetId?units:sendSats,maxSend),...(assetId?{amount:Number(carrierSats??DUST),assets:[{assetId,amount:units!}]}:sendSats!==undefined&&!invoiceCarriesAmount(to)?{amount:Number(sendSats)}:{})};
   return pageQuoteRoute(()=>pagePaymentRoute(wallet.router(assertCurrent),request,assertCurrent,to.trim()),()=>startingRef.current,assertCurrent);
  });
 };
 const paidOut=coins.filter(c=>wallet?.isPoolPayout(c)&&!c.assets?.length),paidOutSats=paidOut.reduce((sum,c)=>sum+c.value,0);
 const expiryNow=Date.now(),expiry=wallet?.coinExpiry(coins,expiryNow);
 const expiryAction={batchStreams,renewDisabled:busy||restoring.current||!wallet,onRenew:()=>void renew('home')};
 // The funding address shows before the wallet opens, so until then the fee comes from the pool's own status.
 const fee=wallet?wallet.depositFee:depositFeeFor(pool),feeLine=depositFeeLine(fee),nextPlan=fee?wallet?.planFor(coins):undefined;
 // The banner renders and accepts this one value, so a fee raised after this render stays paused.
 const feePaused=wallet?.depositFeePaused,payoutFee=fee?` A single payout moves back into the pool without the deposit fee, and two or more together would pay it, so Shield again moves one payout at a time.${feePaused?' Accept the new fee above to move payouts back.':''}`:'';
 const fundingFee=fee?[feeLine,feePaused&&PAUSED_LINE,wallet&&nextPlan?.kind==='btc'?depositFeeAmountLine(wallet.depositFeeOnPlan(nextPlan),nextPlan.amount):'',depositFeeOutsideLine(coins.filter(c=>!wallet?.isPoolPayout(c)),fee,Date.now(),SHIELD_FLOOR_MS)].filter(Boolean).join(' '):'';
 const feeKey=feePauseKey(feePaused),shownFeeAnswer=currentFeeAnswer(feeAnswer,feeKey);
 useEffect(()=>setFeeAnswer(answer=>currentFeeAnswer(answer,feeKey)),[feeKey]);
 const feeConfirmed=!feePaused&&shownFeeAnswer?.kind==='accepted',feeNotice=feeConfirmed?shownFeeAnswer.notice:undefined;
 const requestedAmount=receiveAmount(amountNow),invoiceAmount=invoiceRequestAmount(amountNow,lnBounds);
 const ready=!!secret&&(pool?.phase==='ready'||localReady),connectionProblem=ready?startupError||refreshError:'',unit=assetId?markedUnit(sendMeta):'sats',amountError=!amount||(!assetId&&invoiceCarriesAmount(to))?'':assetId?units===undefined?assetAmountError(decimals,unit):'':sendSats===undefined?SATS_AMOUNT_ERROR:'',lnOutside=requestedAmount!==undefined&&!!lnBounds&&!invoiceInRange(lnBounds,requestedAmount);
 const receiveOpen=tab==='receive'&&(!docked||sheetOpen)&&viewActive&&!suspended;
 const bitcoinTerms=bitcoinReceiveTerms(fee,requestedAmount);
 // Closing Receive ends this address request and its poll. A share sheet or an amount edit keeps the same request.
 const bitcoinAvailable=receiveOpen&&!!bitcoinTerms&&!receiveBlocked&&!feePaused,bitcoinAllowed=bitcoinAvailable&&!bitcoinTerms.tooSmall;
 // An unusable amount shows no code, so a new address would register out of sight.
 const bitcoinActionable=bitcoinAllowed&&(!amountNow||requestedAmount!==undefined);
 const bitcoin=useBitcoinReceive(bitcoinAvailable?wallet?.swaps:undefined,bitcoinAllowed&&receiveMode==='bitcoin'&&pageVisible&&!hidden);
 const walletBusy=busy||handleBusy.current||!!actions.current?.busy;
 // Reconnect shuts the wallet down, so like the old balance-card retry it waits out a payment or exit in flight.
 useEffect(()=>{if(!viewActive)return;onConnection?.({problem:connectionProblem,busy:walletBusy,reconnect:()=>{if(!busyRef.current&&!handleBusy.current&&!actions.current?.busy)reload({fresh:true});}});return()=>onConnection?.(undefined);},[connectionProblem,walletBusy,viewActive,onConnection,reload]);
 const readProblem=ready?[...new Set([startupError,refreshError,pullSyncError].filter(Boolean))].join(' '):'';
 const readRetry=startupError||refreshFailed.current?(nativeHost||walletBusy?undefined:()=>{if(busyRef.current||handleBusy.current||actions.current?.busy)return;reload();}):()=>{const refresh=refreshRef.current;if(!refresh)return;setRetrying(true);void retryReads({sync:wallet&&pullSyncError?()=>wallet.syncIfMoved():undefined,refresh:()=>refresh.request(true)}).then(error=>{if(mounted.current){setRetrying(false);setPullSyncError(error);}});};
 useEffect(()=>{invoiceTried.current=undefined;setInvoiceError('');setInvoice(keptInvoice);},[lnAmount]);
 // Typing settles before an invoice is made; a failed amount is retried only when it changes or on Try again.
 useEffect(()=>{
  if(invoiceAmount===undefined||!wantsInvoice||!wallet?.swaps||invoiceBusy||!receiveOpen||receiveBlocked||!needsInvoice(invoiceAmount,invoice,invoiceTried.current))return;
  const timer=setTimeout(()=>{invoiceTried.current=invoiceAmount;void createInvoice(invoiceAmount);},600);
  return()=>clearTimeout(timer);
 },[wantsInvoice,invoiceAmount,wallet?.swaps,invoiceBusy,receiveOpen,receiveBlocked,invoice,invoiceRetry]);
 const settled=!!pool||!!startupError||!!poolError;
  const opening=!!secret&&!wallet&&!startupFailure;
 const sendField=assetId?assetFieldOfId(assetId):0n,sendNotes=wallet?.noteSummary(sendField),maxSend=sendNotes?.free.topThree??0n;
 const needsRecovery=new Set(wallet?.recovering.map(note=>note.nullifier)),recovering=new Set(wallet?.recoveryInFlight.map(note=>note.nullifier));
 const sendTo=sendTarget(sendAsset,to,assetId?units:sendSats,maxSend),sendClass=sendKind(sendTo,!!assetId);
 const sendLimit=sendNotes&&sendAsset?.shielded!==0n?sendLimitFor({kind:sendClass,amount:assetId?units:sendClass==='invoice'?invoiceSats(sendTo,sendSats):sendSats,needs:quoteNeeds===undefined?undefined:BigInt(quoteNeeds),...sendNotes,unchecked:!!wallet?.unchecked,privateBrowser:!batchStreams,lightning:lightningOn,unit,decimals}):undefined;
 const inFlight=!!wallet&&[...wallet.shieldedNotes(),...reserves.flatMap(id=>wallet.shieldedNotes(assetFieldOfId(id)))].some(note=>wallet.inFlight.has(note.nullifier)&&!recovering.has(note.nullifier));
 useEffect(()=>{
  const page=pageNode.current;
  if(!page||!wallet||!ready||!viewActive||suspended)return;
  let active=true,running:Promise<void>|undefined;
  // One sync at a time: a pull and a return to the foreground can arrive together.
  const sync=()=>running??=(async()=>{
   if(!active||!mounted.current)return;
   setPullSyncError('');
   // Nothing to gain from a pull the edge is still refusing, and its own sync would spend the next allowance; the balance card already shows the countdown.
   if((refreshRef.current?.waitingMs??0)>0)return;
   let syncError='';
   try{await wallet.syncIfMoved();}
   catch(error){syncError=readErrorText(error);}
   if(!active||!mounted.current)return;
   setPullSyncError(syncError);
   void Promise.resolve().then(async()=>{if(active&&mounted.current)await refreshRef.current?.request(true);}).catch(error=>{if(active&&mounted.current)setPullSyncError(readErrorText(error));});
  })().finally(()=>{running=undefined;});
  syncRef.current=sync;
  if(pendingForeground.current){pendingForeground.current=false;void sync().catch(()=>{});}
  const dispose=bindPullToRefresh(page,sync,{onState:setPullRefresh,onError:error=>{if(active&&mounted.current)setPullSyncError(readErrorText(error));}});
  return()=>{active=false;if(syncRef.current===sync)syncRef.current=undefined;dispose();};
 },[wallet,ready,viewActive,suspended]);
 useEffect(()=>{setPullSyncError('');},[wallet,ready,viewActive,suspended]);
 useEffect(()=>{const online=()=>{void refreshRef.current?.request(true);};addEventListener('online',online);return()=>removeEventListener('online',online);},[]);
 // Android can freeze the WebView, leaving the watcher stream stale, so returning to the foreground runs the pull's own read-only sync.
 useEffect(()=>{
  const was=wasVisible.current;wasVisible.current=pageVisible;
  // A return while the view is inactive or suspended has no sync yet; it runs once the effect above installs one.
  if(pageVisible&&!was){if(syncRef.current)void syncRef.current().catch(()=>{});else pendingForeground.current=true;}
 },[pageVisible]);
 const source=useMemo(()=>secret?revealSource(storage):undefined,[secret,storage]),nativeLock=useMemo(()=>nativeHost&&secret?nativeLockOf(storage):undefined,[nativeHost,secret,storage]),phraseWords=useMemo(()=>(nativeLock??(source==='locked'?lockedRecordOf(storage):source&&passkeyRecordOf(storage)))?.words??24,[secret,source,storage,nativeLock]);
 const phrase=wordBackup&&secret?recoveryPhraseOf(secret):phraseWords===12?passkeyPhrase:source==='locked'||nativeLock?passkeyPhrase:secret?recoveryPhraseOf(secret):'',created=Number(storage.getItem(CREATED))||0;
 useEffect(()=>{if(!reveal&&backedUp)setPasskeyPhrase('');},[reveal,backedUp]);
 useEffect(()=>{if(reveal)setPhraseSeen(true);},[reveal]);
 const showPhrase=()=>{
  if(!mounted.current||!phraseCurrent.current||document.hidden||!phraseForeground.current||nativeHost&&!phraseActive.current)return;
  try{sessionGuard?.();}catch(error){setRevealError(errorText(error));return;}
  if(phrase){setReveal(true);return;}
  if(revealing.current)return;
  revealing.current=true;setRevealError('');
  const request=phrasePrompt.current.begin(),original=storage.getItem(SECRET);
  const current=()=>{request.current();if(!mounted.current||!phraseCurrent.current||storage.getItem(SECRET)!==original)throw new Error('Your recovery phrase wasn’t shown because the request was interrupted. Try again.');};
  void (async()=>{
   const guard=sessionGuard??(()=>{});
   const check=()=>{current();guard();};check();
   const expected=nativeHost?await nativeNetwork.status():undefined;check();
   const foreground=()=>phraseForeground.current&&phraseActive.current&&!document.hidden;
   const before=expected?()=>waitNativePasskeyForeground(expected,nativeNetwork.status,check,foreground):undefined;
   const words=revealSource(storage)==='locked'?await unlockPageWallet(storage,{rpId:PASSKEY_RP_ID}).then(opened=>{if(opened.secret!==secret)throw new Error('That passkey does not open this wallet.');return opened.words;}):nativeLock?await lockedPhrase(secret,before):await passkeyWords(storage,{rpId:PASSKEY_RP_ID,...nativeHost?{client:nativePasskeys(undefined,{signal:request.signal,current:check,before,foreground})}:{}});check();
   if(expected)do{await waitNativePasskeyForeground(expected,nativeNetwork.status,check,foreground);}while(!foreground());
   request.publish(foreground,()=>{check();setPasskeyPhrase(words);setReveal(true);});
  })().catch(error=>{if(!request.signal.aborted&&mounted.current)setRevealError(source==='locked'?`${errorText(error)} Use the passkey “${passkeyUserName(created)}”.`:errorText(error));}).finally(()=>{request.finish();revealing.current=false;});
 };
 const hidePhrase=()=>{setReveal(false);setPasskeyPhrase('');setWordBackup(false);};
 const phrasePanel=(onSaved?:()=>void)=><WalletPhrasePanel words={wordBackup?24:phraseWords} secret={!!secret} reveal={reveal} phrase={phrase} error={revealError} created={created} onReveal={showPhrase} onHide={hidePhrase} onSaved={onSaved} backup={wordBackup} onBackup={wordBackupOffered(revealError,source,!!nativeLock)?()=>{setRevealError('');setWordBackup(true);}:undefined}/>;
 const revealFor=(item:Activity,open:(link:string)=>void)=>{
  const link=wallet?.revealLinkOfActivity(item),shown=revealed[item.id];
  if(!link)return null;
  return <><dt>Reveal</dt><dd>{shown
   ?<><ActivityLink value={shown} onOpen={()=>open(shown)}/><p className="stock-muted">{REVEAL_LINE}</p></>
   :<button type="button" className="stock-ghost stock-mini" onClick={event=>{const cell=event.currentTarget.closest('dd');flushSync(()=>setRevealed(r=>({...r,[item.id]:link})));cell?.querySelector<HTMLElement>('button.stock-txlink')?.focus();}}>Create a reveal link</button>}</dd></>;
 };

 const submit=()=>{if(quote){if(!quotes.confirmable(quoteContext))return;const from=draft.current;let started=false,owns=false,made:PaymentHandle|undefined;const dest=to.trim();
  const remember=()=>{recordRecent(storage,dest);setContactsRevision(n=>n+1);if(contactAddressError(dest)===undefined&&contactNameOf(names,dest)===undefined)setOffer(dest);};
  void run(async()=>{setSent(review&&{review});payment.current=review;
  // The sheet and its spinning button stay until the payment exists; until then nothing else shows it started.
  const funds=fundsRef.current;if(!funds||funds.wallet!==wallet)throw new Error('Something changed after you reviewed this payment. Review it again.');
  const currentCoins=readsArkCoins(quote.railId)?await wallet!.coins():undefined;
  if(!mounted.current||restoring.current||fundsRef.current!==funds)throw new Error('Something changed after you reviewed this payment. Review it again.');
  const handle=await quotes.send({...quoteContext,revision:funds.watch.update(currentCoins)},quote);started=true;made=handle;if(mounted.current&&quote.railId!=='onchain-swap')setSheetOpen(false);setSent(s=>s&&{...s,started:true});return handle;
 },routeCopy(quote.railId).title,error=>{if(review&&resultTakesPanel(sendShown.current,payment.current,review,from,draft.current)){setSent({review,result:failedSend(error,started)});sheetOwner.clear();}},()=>{owns=!!review&&resultTakesPanel(sendShown.current,payment.current,review,from,draft.current);return sameDraft(from,draft.current);},()=>{
  if(review&&resultTakesPanel(sendShown.current,payment.current,review,from,draft.current))setSent({review,result:{funded:true}});
  if(sameDraft(from,draft.current))setAmount('');
  remember();
  // Funded is the swap's middle, not its end: this wallet makes the last step, so the same panel takes how it ended.
  const show=(result:{error?:string;unknown?:boolean;own?:boolean})=>setSent(s=>review?swapEnded(s,review,result):s);
  if(made)void made.settled().then(()=>show({}),error=>show(failedSend(error,true)));
 }).then(ok=>{if(!ok)return;if(review&&owns){setSent({review,result:{}});sheetOwner.clear();}remember();});}};
 const shownQuote=quote??expiredQuote,review=shownQuote&&paymentReview(shownQuote,{to,raw:sendTarget(sendAsset,to,assetId?units:sendSats,maxSend),name:dest=>contactNameOf(names,dest)??contactNameOf(names,to.trim()),asset:assetId?assetText(units!,assetId,sendMeta):undefined}),maxText=sendMax({synced,maxSend,asset:sendAsset,decimals,to});
 const editPayment=()=>{flushSync(()=>{quotes.clear();setQuoteRevision(v=>v+1);});amountNode.current?.focus();};
 // sendShown is written during render, not in an effect: a payment's callbacks run later, outside React, and must see whether Send was on screen in the latest render even before its effects flush.
 const shownReview=review??(busy?sent?.review:undefined),linkAmount=!to.trim()&&sendAsset?.shielded!==0n?assetId?units!==undefined?assetText(units,assetId,sendMeta):undefined:sendSats!==undefined?`${sats(sendSats)} sats`:undefined:undefined,linkNow=linkAmount===undefined?undefined:{amount:linkAmount,key:assetId?`${assetId}:${units}`:`btc:${sendSats}`},shownLink=keptLinkReview(linkReview,linkNow);sendShown.current=sendVisible;draft.current={to,amount,assetId,withSats};useEffect(()=>{if(!sendVisible){setSent(undefined);setLinkReview(undefined);}},[sendVisible]);useEffect(()=>{setLinkReview(undefined);},[wallet]);useEffect(()=>{if(!busy)setSent(s=>s?.result?s:undefined);},[busy]);useEffect(()=>{if(linkReview&&!keptLinkReview(linkReview,linkNow))setLinkReview(undefined);},[linkReview,linkNow?.key,linkNow?.amount]);
 const combineVisible=sendVisible&&sendLimit?.combine===true&&!shownReview&&!shownLink&&!sent?.result;
 useEffect(()=>{if(!combineVisible&&combineNote)setCombineNote(undefined);},[combineVisible,combineNote]);

 const fill=(code:string,replace=false)=>{
  payment.current=undefined;setSent(undefined);setLinkReview(undefined);
  let target:ReturnType<typeof payTarget>,linked:ReturnType<typeof assetLinkFill>;
  const stop=(message:string)=>{setCodeError(message);if(replace){setTo('');setAmount('');setAssetId('');setWithSats('');}};
  try{target=payTarget(code);linked=target.asset&&assetLinkFill(target.asset,holdingsKnown?held:undefined,metadata?.get(target.asset.assetId));}catch(error){setPendingLink(undefined);stop(errorText(error));return;}
  // An asset held only on Arkade looks unheld until the first coin read, and a linked amount is unreadable until its decimals are: the link waits for both.
  if(target.asset&&!linked){if(pendingLink?.code!==code||pendingLink?.replace!==replace){setPendingLink({code,replace});stop(ASSET_DETAILS_PENDING);}return;}
  setPendingLink(undefined);setCodeError(linked?.error??'');setTo(target.to);
  if(linked){setAssetId(linked.assetId);setAmount(linked.amount);if(replace)setWithSats('');return;}
  if(replace){setAssetId('');setWithSats('');setAmount(invoiceCarriesAmount(target.to)?'':target.amount!==undefined?String(target.amount):'');return;}
  // A link's amount is in sats, so it switches an asset send back to Bitcoin; a fixed-amount invoice's own amount wins.
  if(invoiceCarriesAmount(target.to))setAmount('');
  else if(target.amount!==undefined){setAssetId('');setAmount(String(target.amount));}
 };
 useEffect(()=>{if(pendingLink&&holdingsKnown)fill(pendingLink.code,pendingLink.replace);},[pendingLink,holdingsKnown,assetRevision]);
 const paste=async()=>{let text='';try{text=await readWalletClipboard();}catch(error){const message=error instanceof Error?error.message:'';if(message===NO_PAYMENT_TEXT||message===TOO_LONG_TEXT)setCodeError(message===TOO_LONG_TEXT?'That text is too long to be an address or an invoice.':'Nothing to paste.');recipientNode.current?.focus();return;}if(text.trim())fill(text);else{setCodeError('Nothing to paste.');recipientNode.current?.focus();}};
 const selectTab=(name:WalletTab)=>{if(name==='receive'&&(name!==tab||docked&&!sheetOpen))setLocalReceive(!unifiedAddress&&!lightningStartError&&!unifiedStalled&&!receiverError);if(name!==tab){if((name==='receive'||name==='send')&&(tab==='receive'||tab==='send'))setTo('');setTab(name);}if(name!=='home'){phrasePrompt.current.cancel();setPasskeyPhrase('');setSecurityView(null);setReveal(false);setShowView(false);setShowFull(false);setSettingsOpen(false);}};
 const openPanel=(name:'activity'|'receive'|'send')=>{selectTab(name);setSheetOpen(true);};
 useEffect(()=>{
  if(resumeScanner===undefined||handledResumeScanner.current===resumeScanner||paymentRequest||!wallet||!ready||!pageVisible||!viewActive||suspended||hidden)return;
  handledResumeScanner.current=resumeScanner;
  if(docked)openPanel('send');else selectTab('send');
  onScannerIntentChange?.(true);setScanning(true);onResumeScannerHandled?.(resumeScanner);
 },[resumeScanner,paymentRequest,ready,wallet,pageVisible,viewActive,suspended,hidden,docked,onScannerIntentChange,onResumeScannerHandled]);
 useEffect(()=>{
  if(!paymentRequest||handledPaymentRequest.current===paymentRequest.id||!ready||!viewActive||suspended)return;
  handledPaymentRequest.current=paymentRequest.id;
  openPaymentRequest({docked,closeScanner:()=>{onScannerIntentChange?.(false);setScanning(false);},openPanel:()=>openPanel('send'),selectTab:()=>selectTab('send'),fill:()=>fill(paymentRequest.uri,true)});
  onPaymentRequestHandled?.(paymentRequest.id);
 },[paymentRequest?.id,ready,viewActive,suspended,docked]);
 const navigation=useRef({tab,sheetOpen,selectTab,openPanel});navigation.current={tab,sheetOpen,selectTab,openPanel};
 useEffect(()=>{
  if(!ready)return;
  const node=docked?dockNode.current:mainTabsNode.current;if(!node)return;
  return bindSwipeGesture(node,direction=>{
   const view=navigation.current,names=['home','activity','receive','send'] as const,index=names.indexOf(docked&&!view.sheetOpen?'home':view.tab),next=names[index+(direction==='next'?1:-1)];
   if(!next)return;
   if(docked){if(next==='home')setSheetOpen(false);else view.openPanel(next);}else view.selectTab(next);
  },{allowButtons:true});
 },[ready,docked]);
 useEffect(()=>{
  if(!ready||!docked||!sheetOpen||!panelNode.current||!panelBody.current)return;
  return bindSheetGestures(panelNode.current,panelBody.current,action=>{
   if(action==='close'){setSheetOpen(false);return;}
   const view=navigation.current,names=['home','activity','receive','send'] as const,next=names[names.indexOf(view.tab)+(action==='next'?1:-1)];
   // The pages slide back as soon as this returns, so the new sheet must already be rendered or the old one flashes.
   if(next&&next!=='home')flushSync(()=>view.openPanel(next));
  },dockNode.current);
 },[ready,docked,sheetOpen]);
 useEffect(()=>{if(docked&&sheetOpen&&viewActive&&!suspended)return bindSheetBack(window,()=>setSheetOpen(false));},[docked,sheetOpen,viewActive,suspended]);
 useEffect(()=>{if(txView&&viewActive&&!suspended)return bindSheetBack(window,closeTx,'shieldedTx');},[!!txView,viewActive,suspended,closeTx]);
 // Wrapped: window.fetch called as a method of another object throws "Illegal invocation".
 const txSource=useMemo(()=>{const net=initialPool?.network,esplora=net&&ESPLORA_URL[net.network as NetworkName];return net&&esplora&&{fetch:(input:RequestInfo|URL,init?:RequestInit)=>(sessionFetch??fetch)(input,init),indexer:String(net.indexerUrl??net.arkUrl),esplora};},[initialPool,sessionFetch]);
 const openSecurity=(view:WalletSecurityView)=>{phrasePrompt.current.cancel();setPasskeyPhrase('');setReveal(false);setShowView(false);setShowFull(false);setClearError('');setRevealError('');setSecurityView(view);};
 const leaveSecurity=useCallback(()=>{phrasePrompt.current.cancel();setPasskeyPhrase('');setSecurityView(null);setReveal(false);setShowView(false);setShowFull(false);},[]),closeSettings=useCallback(()=>{leaveSecurity();setSettingsOpen(false);},[leaveSecurity]);
 const openSettings=(view?:WalletSecurityView)=>{if(view)openSecurity(view);else leaveSecurity();setSettingsOpen(true);};
 const phraseSaved=()=>{storage.setItem(BACKED_UP,'1');setBackedUp(true);leaveSecurity();setPhraseChecked(true);};
 useEffect(()=>{if(!settingsOpen||securityView)setPhraseChecked(false);},[settingsOpen,securityView]);
 useEffect(()=>{if(securityView!=='phrase')setWordBackup(false);},[securityView]);
 useEffect(()=>{if(phraseEarly.current&&!securityView){phraseEarly.current=false;closeSettings();}},[securityView,closeSettings]);
 useEffect(()=>{if(settingsOpen&&viewActive&&!suspended)return bindSheetBack(window,closeSettings,'shieldedSettings');},[settingsOpen,viewActive,suspended,closeSettings]);
 const clearWallet=async()=>{
  if(!onClearWallet)throw new Error('This host cannot clear its wallet data.');
  if(busyRef.current||handleBusy.current||actions.current?.busy)throw new Error('Wait for the current wallet operation to finish before clearing it.');
  busyRef.current=true;setBusy(true);setClearing(true);setClearError('');
  try{await onClearWallet();}
  catch(error){if(mounted.current){setClearError(errorText(error));busyRef.current=false;setBusy(false);setClearing(false);}throw error;}
 };
 const closeAbout=useCallback(()=>setAboutOpen(false),[]);
 const activity=soundbarItem({sheet,recovering:recovering.size>0,inFlight,recoveryLine:RECOVERY_LINE});
 const shownInvoice=wantsInvoice&&invoice?.amount===requestedAmount?invoice:undefined;
 const liveInvoice=shownInvoice&&(shownInvoice.outcome==='open'||shownInvoice.outcome==='accepted')?shownInvoice:undefined;
 const receivePayload=receiveMode!=='unified'?receiveMode:wantsInvoice?'invoice':'lightning';
 const receiveValue=receiveBlocked?'':receivePayload==='bitcoin'?bitcoinAllowed?bitcoin.value?.address??'':'':receivePayload==='arkade'?funding:receivePayload==='shielded'?address:receivePayload==='invoice'?liveInvoice?.bolt11??'':unifiedAddress;
 const receivePaymentValue=receiveMode!=='unified'&&amountNow?amountQrValue(receiveMode,receiveValue,amountNow,requestMeta&&{assetId:requestAsset,decimals:requestMeta.decimals}):undefined;
 const receiveQr=receivePayload==='invoice'?liveInvoice&&invoiceQr(liveInvoice.bolt11):receivePayload==='lightning'?receiveValue?lightningAddressQr(receiveValue):undefined:receivePaymentValue;
 const receiveStatus=showReceiveStatus(receivePayload,{receiverError:!!receiverError,lightningStartError:!!lightningStartError,unifiedStalled,unifiedAddress:!!unifiedAddress,swaps:!!wallet?.swaps,startupError:!!startupError});
 const bitcoinLine=showBitcoinDescription({paused:!!feePaused,received:!!bitcoin.received,terms:!!bitcoinTerms,tooSmall:!!bitcoinTerms?.tooSmall,error:!!bitcoin.error,unavailable:receiveStatus.bitcoinUnavailable});
 const receiveDescription=receiveBlocked?'Receive is unavailable while the wallet is being restored.':!receiveStatus.showDescription||!showReceiveDescription(receivePayload,shownInvoice?.outcome)?undefined:receivePayload==='arkade'?feePaused?'New deposits are paused until you accept the updated fee.':'Eligible deposits move into your private balance while this wallet is open.'
  :receivePayload==='bitcoin'?!bitcoinLine?undefined:bitcoin.received?DETECTED_LINE:bitcoin.value&&bitcoinAllowed?`Use once on Mutinynet. Minimum ${satsText(bitcoinTerms.minSats)}. Up to ${satsText(bitcoin.value.maxFee)} is taken to move the deposit in. ${reopenLine(bitcoin.value.maxFee)}`:'A fresh address for one Bitcoin payment.'
  :receivePayload==='invoice'?liveInvoice?invoiceLine(liveInvoice,fee):'A Lightning invoice for this exact amount.'
  :receivePayload==='lightning'?'Any Lightning wallet can pay this address.'
  :'Share this for direct private payments inside the pool.';
 const receiveAction=receiveBlocked?undefined:receivePayload==='bitcoin'&&bitcoinActionable&&bitcoin.error?<><button type="button" className="stock-primary stock-mini" onClick={()=>{flushSync(bitcoin.start);focusReceiveCode();}}>Try again</button>
  <button type="button" className="stock-ghost stock-mini" onClick={()=>{flushSync(()=>bitcoin.start(true));focusReceiveCode();}}>New Bitcoin address</button></>
  :receivePayload==='bitcoin'&&bitcoinActionable&&(bitcoin.received||bitcoin.value)?<button type="button" className="stock-ghost stock-mini" onClick={()=>{flushSync(()=>bitcoin.start(true));focusReceiveCode();}}>New Bitcoin address</button>
  :receiveStatus.showRestart?<button type="button" className="stock-primary stock-mini" disabled={lnBusy||walletBusy||unifiedStage==='Restarting private receive'||(unifiedStalled&&lightningReloadDisabled())} onClick={()=>{if(flushSync(retryPrivateReceive))focusReceiveCode();}}>Restart private receive</button>:undefined;
 const receiveLoading=receiveBlocked?'Restoring wallet…':receivePayload==='arkade'?'Preparing your Arkade address…':receivePayload==='shielded'?'Preparing your shielded address…'
  :receivePayload==='bitcoin'?feePaused?'Accept the new deposit fee to receive Bitcoin.':bitcoin.received?'Payment detected':!bitcoinTerms?'The pool fee leaves too little to shield this Bitcoin deposit.':bitcoinTerms.tooSmall?`Request at least ${satsText(bitcoinTerms.minSats)}.`:bitcoin.error??receiveStatus.startupStatus??'Registering a fresh address…'
  :receivePayload==='invoice'?receiveStatus.startupStatus??(lnBoundsError?'No invoice to show.':!lnBounds?'Checking invoice limits…':lnOutside?invoiceLimitsLine(lnBounds):shownInvoice&&shownInvoice.outcome!=='lapsed'?invoiceLine(shownInvoice,fee):invoiceError?'No invoice to show.':'Creating a Lightning invoice…')
  :unifiedStage==='Restarting private receive'&&!receiveStatus.showStartupFailure?'Restarting private receive…':receiveStatus.addressUnavailable?'Unified address unavailable':`${privateReceiveStageLabel(unifiedStage)}…`;
 const when=createTimeFormatter();
 const fees=wallet&&historyFeeLookup(()=>wallet.shieldedHistory(),tab==='activity');
 const historyItems=activityRowsForView(rows,tab,docked).map(item=>{
  const kind=item.intent?.kind,received=activityReceived(item),direction=historyDirection(item),newest=item.txs[item.txs.length-1]!;
  const label=item.intent?.label??(received?'Arkade funding':'Arkade payment');
  const status=kind==='onchain-swap'?item.intent?.outcome==='claimed'?'Confirmed':item.intent?.outcome==='refunded'?'Refunded':'Awaiting confirmation':kind==='lightning-receive'?(item.intent?.metadata?.stage==='boarding'?BOARDING_STATUS:LIGHTNING_STATUS)[item.intent?.outcome??'received']:kind==='lightning-send'&&item.intent?.outcome==='paid'?'Paid':item.settled?'Settled':'Preconfirmed';
  const tx=txOf(newest.key),asset=newest.assets?.[0];
  const swapLine=kind==='onchain-swap'&&item.intent?.outcome==='pending'?swapTimeLine(item.intent.metadata??{}):undefined;
  const sentTo=item.intent?.metadata?.to,name=typeof sentTo==='string'?contactNameOf(names,sentTo):undefined;
  const feePaid=kind==='shield'?fees?.shield(item.intent?.metadata?.txid):kind==='lightning-receive'?fees?.lightning(item.intent?.metadata?.shieldTxid,item.amount):undefined;
  const amount=`${direction==='in'?'+':direction==='out'?'−':''}${asset?assetText(asset.amount<0n?-asset.amount:asset.amount,asset.assetId,metadata?.get(asset.assetId)):`${sats(Math.abs(item.amount))} sats`}`;
  const open=(view:Pick<TxView,'kind'|'value'|'explorer'>)=>setTxView({...view,title:label,facts:[['Amount',amount],...(asset?[['Asset',asset.assetId] as const]:[]),['Status',status],['Time',when(item.createdAt)]]});
  const txLink=(kind:TxKind,txid:string)=>{const explorer=PRIVATE?undefined:explorerUrl(kind,txid);return <ActivityLink value={txid} copy={explorer??txid} onOpen={()=>open({kind,value:txid,explorer})}/>;};
  return <li key={item.id}><details><summary><span className={'stock-kind '+(kind?SWATCH[kind]??'arkade':'arkade')}>{label}{name&&<> · {name}</>}{(kind==='lightning-receive'||kind==='onchain-swap')&&<> · {status}</>}</span>
    <b className={direction==='own'?undefined:direction}>{maskAmount(amount,balanceHidden)}</b><time>{when(item.createdAt)}</time></summary>
   <dl>
    {balanceHidden&&<><dt>Amount</dt><dd>{amount}</dd></>}
    <dt>Where</dt><dd>{item.intent?.metadata?.rail==='bitcoin'?'From Bitcoin through an executor. The deposit is public.':whereOf(kind,received)}</dd>
    {typeof item.intent?.metadata?.batch==='number'&&<><dt>Batch</dt><dd>#{String(item.intent.metadata.batch)}</dd></>}
    {tx&&<><dt>{tx.kind==='bitcoin'?'Bitcoin transaction':'Transaction'}</dt><dd>{txLink(tx.kind,tx.txid)}</dd></>}
    {feePaid!==undefined&&feePaid>0n&&<><dt>Deposit fee</dt><dd>{satsText(feePaid)}</dd></>}
    {typeof item.intent?.metadata?.to==='string'&&<><dt>To</dt><dd>{name&&<strong>{name}</strong>}<Copyable value={item.intent.metadata.to}/></dd></>}
    {(kind==='onchain-exit'||kind==='onchain-swap')&&typeof item.intent?.metadata?.onchainTxid==='string'&&<>
     {typeof item.intent.metadata.onchainSats==='number'&&<><dt>On-chain</dt><dd>{sats(item.intent.metadata.onchainSats)} sats, after a {sats(Math.abs(item.amount)-item.intent.metadata.onchainSats)}-sat fee</dd></>}
     <dt>Bitcoin transaction</dt><dd>{txLink('bitcoin',item.intent.metadata.onchainTxid)}</dd></>}
    {kind==='lightning-send'&&typeof item.intent?.metadata?.description==='string'&&<><dt>Description</dt><dd>{item.intent.metadata.description}</dd></>}
    {(kind==='lightning-send'||kind==='onchain-swap'&&item.intent?.outcome==='claimed')&&typeof item.intent?.metadata?.delivered==='number'&&<><dt>Delivered</dt><dd>{sats(item.intent.metadata.delivered)} sats, after a {sats(Math.abs(item.amount)-item.intent.metadata.delivered)}-sat swap fee</dd></>}
    {swapLine&&<><dt>Last step</dt><dd>{swapLine}</dd></>}
    <dt>Status</dt><dd>{status}</dd>
    {kind==='lightning-receive'&&item.intent?.outcome!=='shielded'&&item.intent?.outcome!=='swept'&&wallet?.swaps&&typeof item.intent?.metadata?.outpoint==='string'&&<LightningRecoveryQuote service={wallet.swaps} outpoint={item.intent.metadata.outpoint} disabled={busy||restoring.current}/>}
    {revealFor(item,link=>open({kind:'reveal',value:link}))}
   </dl></details></li>;
 });
 const historyContent=(items:typeof historyItems)=>!rows.length?<ActivityEmpty read={historyRead} error={historyError}/>:<ul>{items}</ul>;
  const unshielded=arkAvailable??0;
 // Not this moment: a page that comes back shows its old numbers before the pool has answered again.
 const checkedAt=wallet?.checkedAt;
 useEffect(()=>{
  if(!onResumeSnapshot||!balanceHidden&&(checkedAt===undefined||!ready)||!pageVisible||!viewActive||suspended||hidden)return;
  onResumeSnapshot({balance:maskAmount(`${sats(balance)} sats`,balanceHidden,'••••• sats'),unshielded:unshielded>0?maskAmount(`${sats(unshielded)} sats`,balanceHidden):undefined,activity:rows.slice(0,3).map(item=>{
   const asset=item.txs[item.txs.length-1]?.assets?.[0],direction=historyDirection(item);
   return {title:item.intent?.label??(activityReceived(item)?'Arkade funding':'Arkade payment'),detail:when(item.createdAt),
    amount:maskAmount(`${direction==='in'?'+':direction==='out'?'−':''}${asset?assetText(asset.amount<0n?-asset.amount:asset.amount,asset.assetId,metadata?.get(asset.assetId)):`${sats(Math.abs(item.amount))} sats`}`,balanceHidden)};
  })},checkedAt);
 },[onResumeSnapshot,checkedAt,ready,pageVisible,viewActive,suspended,hidden,balance,unshielded,rows,metadata,assetRevision,balanceHidden]);
  const balanceCard=()=> <section className="stock-card stock-balance">
   <div className="stock-balance-main" style={{'--balance-characters':maskAmount(sats(balance),balanceHidden,'•••••').length} as CSSProperties}><div className="stock-balance-head"><small>Your private balance</small><button type="button" className="stock-balance-eye" aria-pressed={balanceHidden} aria-label="Hide balance" onClick={toggleBalance}><Icon name={balanceHidden?'eye-off':'eye'}/></button></div>{!synced?<strong aria-hidden="true"><span>···</span></strong>:<strong className={balanceHidden?'is-hidden':undefined} aria-hidden={balanceHidden||undefined}><span>{maskAmount(sats(balance),balanceHidden,'•••••')}</span> <em>sats</em></strong>}{balanceHidden&&<span className="visually-hidden">Balance hidden</span>}<WalletSyncStatus privateReady={synced} error={startupError||refreshError||pullSyncError||refreshBusy} retrying={retrying}/></div>
   {(unshielded>0||held.length>0)&&<div className="stock-balance-side">{unshielded>0&&<div><small>Unshielded</small><b>{maskAmount(`${sats(unshielded)} sats`,balanceHidden)}</b></div>}
   {held.map(h=>{const meta=metadata?.get(h.assetId);return <div key={h.assetId}><small>{assetTitle(h.assetId,meta)} · {KIND_TEXT[holdingKind(h)]} · {UNVERIFIED}</small><b>{maskAmount(`${formatAssetAmount(h.shielded+h.unshielded,meta?.decimals??0)} ${markedUnit(meta)}`,balanceHidden)}</b></div>;})}</div>}
  </section>;
  const recentPreview=<section className="stock-card stock-history stock-history-preview"><div className="stock-recent-head"><h2>Recent activity</h2><button type="button" onClick={()=>docked?openPanel('activity'):selectTab('activity')}>See all</button></div>{historyRead&&!rows.length&&!historyError?<><p className="stock-muted">No payments yet.</p><button type="button" className="stock-ghost" onClick={()=>docked?openPanel('receive'):selectTab('receive')}>Receive</button></>:historyContent(historyItems.slice(0,3))}</section>;
  const saveOffer=offer&&offer===to.trim()&&contactNameOf(names,offer)===undefined&&<SaveContactOffer address={offer} storage={storage} onSaved={()=>{setContactsRevision(n=>n+1);setOffer('');}} onDismiss={()=>setOffer('')}/>;

  const inactive=hidden||suspended||!viewActive;
  if(!secret||!wallet&&!localReady)return <div hidden={inactive} style={inactive?{display:'none'}:undefined} inert={suspended||!viewActive}><WalletOnboarding transport={nativeHost?'tor':'browser'} setup={!secret&&!restoring.current} opening={opening} stalled={!!startupError||pool?.phase==='blocked'} busy={busy||restoreStarted||opening} phase={opening?startupError?OPEN_RETRY_LINE:poolWaitLine(pool?.phase)??startupStage:startupFailure?'Wallet could not open':restoring.current?'Reload to continue restoring your wallet.':'Create or restore your wallet'} error={restoreError||startupError||startupFailure} phrase={restore} onPhraseChange={setRestore} onCreate={createWallet} onRestore={()=>void restoreWallet()} onReconnect={()=>reload({fresh:true})} onReload={restoreError.startsWith(WALLET_EXISTS)?reload:undefined} passkey={offersPasskeys(prf)&&!passkeyOff?{onCreate:wordCount=>void createWithPasskey(wordCount),onRestore:()=>void restoreWallet(true)}:undefined} unlock={lockName&&!secret?{label:lockName,onUnlock:()=>void unlockWallet(),onUsePhrase:()=>setRestoreError('')}:undefined} confirm={passkeyConfirm&&!secret?{onConfirm:()=>void confirmPasskey(),onStartOver:()=>setPasskeyConfirm(undefined)}:undefined} onShowPhrase={earlyPhraseOffered({secret,restoring:restoring.current,error:startupError||startupFailure,phase:pool?.phase})?()=>{phraseEarly.current=true;openSettings('phrase');}:undefined}>{settingsOpen&&securityView==='phrase'&&viewActive&&!suspended&&!hidden&&<div className="stock-page stock-phrase-host"><WalletSettings view="phrase" title="Recovery phrase" returnTo="[data-show-phrase]" onClose={closeSettings}>{phrasePanel()}</WalletSettings></div>}{fallbackName&&<PasskeyFallbackSheet platform="browser" windowsWarning={isWindowsBrowser()} passkeyName={fallbackName} busy={busy} onContinue={()=>void continueFallback()} onCancel={cancelFallback}/>}</WalletOnboarding></div>;
  return <WalletEntrance enabled={animateEntrance}><div ref={pageNode} hidden={inactive} style={inactive?{display:'none'}:undefined} inert={suspended||!viewActive} className={'stock-page'+(docked?' has-dock':'')+(docked&&sheetOpen?' has-sheet':'')+(docked&&sheetOpen&&tab==='activity'?' has-activity':'')}><div className="wallet-pull-refresh" role="status" aria-live="polite" aria-hidden={pullRefresh.distance===0&&!pullRefresh.refreshing}><span><Icon name="reset" size={16}/>{pullRefresh.refreshing?'Syncing wallet…':pullRefresh.ready?'Release to sync':'Pull to sync'}</span></div>{notice&&<WalletBalanceNotice notice={notice} masked={balanceHidden} onDismiss={dismissNotice}/>}<div className="wallet-glass-field" aria-hidden="true"><svg viewBox="0 0 640 900" preserveAspectRatio="xMidYMid slice"><defs><pattern id="wallet-contours" width="96" height="96" patternUnits="userSpaceOnUse"><path d="M-24 48Q24 0 72 48T168 48M-24 64Q24 16 72 64T168 64M-24 80Q24 32 72 80T168 80M-24 96Q24 48 72 96T168 96" fill="none" stroke="currentColor" strokeWidth=".6"/></pattern></defs><path d="M320 76Q442 130 542 130V394Q542 610 320 752Q98 610 98 394V130Q198 130 320 76Z" fill="url(#wallet-contours)" stroke="currentColor"/></svg></div><main className="stock-shell"><header className="stock-header"><h1 className="visually-hidden">Shielded wallet</h1><WalletBrand native={nativeHost} onAbout={()=>setAboutOpen(true)}/><div className="app-header-status">{headerControls}<AppUpdateNotice/><button type="button" className="stock-settings-open" aria-label="Settings" aria-haspopup="dialog" onClick={()=>openSettings()}><Icon name="gear"/></button></div></header>
   {journalError&&<section className="stock-warning" role="status"><span>The wallet can’t check its unconfirmed payments.</span>{!SEND_PATH_ONLY.test(journalError)&&<details><summary>Details</summary>{journalError}</details>}</section>}
   {nativePending&&<section className="stock-warning" role="status"><strong>Some payments aren’t confirmed yet</strong><span>The money they used stays set aside until the wallet can tell whether they went through.{!journalError&&' It checks about every minute.'}</span>
    {releasable>0&&(confirmRelease
     ?<><p>This stops waiting for shieldings sent more than 15 minutes ago. A coin can be shielded only once, so nothing is paid twice. Payments stay set aside.</p><p><button type="button" className="stock-ghost stock-mini" onClick={releaseReserved}>Stop waiting</button><button ref={releaseFocus} type="button" className="stock-ghost stock-mini" onClick={()=>{flushSync(()=>setConfirmRelease(false));releaseFocus.current?.focus();}}>Keep waiting</button></p></>
     :<p><button ref={releaseFocus} type="button" className="stock-ghost stock-mini" onClick={()=>{flushSync(()=>{setReleaseNote('');setReleaseError('');setConfirmRelease(true);});releaseFocus.current?.focus();}}>Stop waiting</button></p>)}</section>}
   {releaseNote&&<section className="stock-warning" role="status"><span>{releaseNote}</span><p><button type="button" className="stock-ghost stock-mini" onClick={event=>dismissSection(event.currentTarget,()=>setReleaseNote(''))}>Dismiss</button></p></section>}
   {releaseError&&<section className="stock-warning" role="status"><span>Couldn’t stop waiting. Nothing changed.</span><p><button type="button" className="stock-ghost stock-mini" onClick={event=>dismissSection(event.currentTarget,()=>setReleaseError(''))}>Dismiss</button></p>{!SEND_PATH_ONLY.test(releaseError)&&<details><summary>Details</summary>{releaseError}</details>}</section>}
   {restoredByPasskey&&!emptyDismissed&&historyRead&&!rows.length&&!historyError&&balance===0n&&<section className="stock-warning" role="status"><span>This passkey&apos;s wallet is empty. If you expected funds, restore with that wallet&apos;s recovery phrase instead.</span><p><button type="button" className="stock-ghost stock-mini" onClick={event=>dismissSection(event.currentTarget,()=>{try{storage.setItem(EMPTY_RESTORE_DISMISSED,'1');}catch{}setEmptyDismissed(true);})}>Dismiss</button></p></section>}
   <details className="stock-warning stock-network"><summary><strong>Mutinynet</strong><span>Test funds only.</span></summary><p>{NETWORK_NOTE}</p></details>
  {pool?.pool?.notice&&<section className="stock-warning"><strong>The pool is waiting</strong><span>{pool.pool.notice}</span></section>}
  {wallet?.operatorDown&&<section className="stock-warning" role="alert"><strong>Pool status is delayed</strong><span>We haven't refreshed the pool status recently. Checks retry automatically. If the operator stops renewing the pool, its head and payouts expire {wallet.operatorDown.headExpiresAt?`on the last observed deadline, ${when(wallet.operatorDown.headExpiresAt)}`:'within a week of its last renewal'}. To withdraw without the operator, see <a href="https://github.com/arkade-os/shielded#if-the-operator-stops">If the operator stops</a>.</span></section>}
  {wallet&&feePaused&&<WalletFeePause paused={feePaused} accepted={wallet.acceptedDepositFee} answer={shownFeeAnswer} onAccept={()=>acceptFee(wallet,feePaused)}/>}
  {feeConfirmed&&<section className="stock-message" role="status" tabIndex={-1} ref={viewActive&&!suspended?focusOnMount:undefined}>New fee accepted. Shielding is no longer paused.</section>}
   {ready&&poolError&&<p className="stock-blocked">{poolError}</p>}
   {ready&&(docked?!sheetOpen:tab==='home')&&<WalletExpiryNotice expiry={expiry} now={expiryNow} {...expiryAction} masked={balanceHidden}/>}
   {ready&&(docked?!sheetOpen:tab==='home')&&renewNote?.place==='home'&&<WalletActionAnswer action="renew" reason={renewNote.reason} onDismiss={event=>dismissSection(event.currentTarget,()=>setRenewNote(undefined))}/>}
   {(docked?!sheetOpen:tab==='home')&&lightningNotice&&<section className="stock-warning" role="status"><span>{lightningNotice.busy?lightningNotice.message:'A Lightning or Bitcoin payment hit a problem.'}</span>
    <p>{!lightningNotice.busy&&<button type="button" className="stock-ghost stock-mini" disabled={lightningReloadDisabled()} onClick={reloadLightning}>Reload</button>}<button type="button" className="stock-ghost stock-mini" onClick={event=>dismissSection(event.currentTarget,()=>setLightningNotice(undefined))}>Dismiss</button></p>
    {!lightningNotice.busy&&<details><summary>Details</summary>{lightningNotice.message}</details>}
   </section>}
   {ready&&feeNotice&&<p className="stock-blocked" role="alert">{feeNotice}</p>}
   {readProblem&&<ReadFailure native={nativeHost} detail={readProblem} retrying={retrying} onRetry={readRetry}/>}
  {!ready&&<section className="stock-card stock-loading" aria-busy={pool?.phase!=='blocked'||undefined}>{pool?.phase!=='blocked'&&<span className="stock-spinner" aria-hidden="true"/>}<div><h2>{pool?pool.phase==='blocked'?'The pool is stopped':'The pool is being set up':'Connecting to the pool'}</h2><p className="stock-muted">{startupError||poolError||pool?.message}</p></div></section>}
  {ready&&<>
   {claim&&<section className="stock-card" tabIndex={-1}><h2>{claimView&&'mine' in claimView&&claimView.mine?'Your claim link':'A claim link for you'}</h2>
    {claimProblem?<p className="stock-blocked">{claimProblem}</p>
     :!claimView?<p className="stock-muted">Reading the link…</p>
     :'error' in claimView?<section className="stock-warning" role="alert"><span>This link couldn’t be read.</span><p><button type="button" className="stock-ghost stock-mini" onClick={event=>{const target=event.currentTarget.closest<HTMLElement>('section.stock-card');flushSync(()=>{setClaimView(undefined);setClaimRead(n=>n+1);});target?.focus();}}>Try again</button></p><details><summary>Details</summary>{claimView.error}</details></section>
     :!claimView.notes.length?<p className="stock-muted">This link is empty or already claimed.</p>
     :<><p><b>{holdingsText(claimView.notes,field=>wallet?.assetIdOf(field),assetLabel)}</b></p>
      <p className="stock-muted">{claimView.mine?'You created this link and nobody has claimed it yet. Taking it back returns it to your shielded balance.':'Claiming moves it privately into this wallet. Onlookers see neither the amount nor who claimed it; whoever made the link sees only that it was claimed.'}</p>
      <button className="stock-primary" disabled={busy||restoring.current||!wallet} onClick={()=>void claimNow()}>{claimView.mine?'Take back':'Claim'}</button></>}
    <button className="stock-ghost stock-mini" onClick={event=>dismissSection(event.currentTarget,leaveClaim)}>Dismiss</button></section>}
    {!docked&&<nav ref={mainTabsNode} className="stock-tabs stock-main-tabs wallet-glass-track" style={{'--glass-index':['home','activity','receive','send'].indexOf(tab),'--glass-count':4} as CSSProperties} aria-label="Wallet sections"><span ref={mainLens} className="wallet-glass-lens" aria-hidden="true"/>{(['home','activity','receive','send'] as const).map(name=><button key={name} type="button" aria-current={tab===name?'page':undefined} className={tab===name?'selected':''} onClick={()=>selectTab(name)}><Icon name={NAV_ICON[name]} size={18}/>{name[0]!.toUpperCase()+name.slice(1)}</button>)}</nav>}
    <div className="stock-grid"><div className="stock-col">
     {docked&&<>{!sheetOpen&&saveOffer&&<section className="stock-card">{saveOffer}</section>}{balanceCard()}{recentPreview}</>}
    <section ref={panelNode} id="stock-panel" className={'stock-card stock-panel'+(docked&&sheetOpen?' is-open':'')+(docked&&tab==='activity'?' is-activity':'')+(docked&&tab==='receive'?' is-receive':'')+(docked&&tab==='send'?' is-send':'')} {...(docked?{role:'dialog','aria-modal':sheetOpen&&tab!=='activity','aria-labelledby':'stock-panel-title',inert:!sheetOpen}:{})}>
    {docked&&<div className="stock-panel-head"><h2 id="stock-panel-title" data-sheet-page="">{titled(tab)}</h2><span className="stock-grabber" aria-hidden="true"/><button type="button" aria-label="Close" onClick={()=>setSheetOpen(false)}><Icon name="close" size={18}/></button></div>}
    {docked&&sheetOpen&&activity&&<div className="stock-sheet-status" role="status" aria-live="polite"><span className={'stock-sheet-status-dot is-'+activity.state} aria-hidden="true"/><span><b>{activity.title}</b>{activity.line&&<> · {activity.line}</>}</span>{activity.state!=='active'&&<button type="button" onClick={()=>sheetOwner.clear()} aria-label="Dismiss wallet status">×</button>}</div>}
     <div ref={panelBody} className="stock-panel-body" data-sheet-page="">{tab==='home'?(!docked?<div className="stock-home-view">{balanceCard()}{recentPreview}</div>:null):tab==='activity'?<section className="stock-card stock-history stock-history-full">{!docked&&<h2>Activity</h2>}{historyContent(historyItems)}{historyRead&&!historyError&&!rows.length&&<button type="button" className="stock-primary" onClick={()=>docked?openPanel('receive'):selectTab('receive')}>Receive your first payment</button>}</section>:<>
     {tab==='receive'?<div className="stock-receive">
       <ReceivePortal active={viewActive&&!suspended&&(!docked||sheetOpen)} unified={lightningOn} mode={receiveMode} payload={receivePayload} onModeChange={setReceiveMode} value={receivePaymentValue??receiveValue} qrValue={receiveQr} amount={amountNow} onAmount={typed=>{setLnAmount(typed);setLnAmountFor(requestAsset);}} request={{options:requestOptions,assetId:requestAsset,onAsset:id=>{setRequestAsset(id);setLnAmount('');}}} loading={receiveLoading} description={receiveDescription} action={receiveAction}>

        {receivePaymentValue&&<p className="stock-muted" role="status">Requested {requestMeta?assetText(parseAssetAmount(amountNow,requestMeta.decimals)!,requestAsset,requestMeta):satsText(requestedAmount!)}.</p>}
        {!receiveBlocked&&receiveMode==='bitcoin'&&<details className="stock-more"><summary>Privacy and fees</summary>
         <p className="stock-muted">The Bitcoin address, amount and timing are public. The executor can link this deposit to its Arkade payout. After confirmation, open this wallet to move the payout into the private pool. Keep this device’s wallet data until shielding finishes. {feeLine}</p>
         {bitcoin.value?.expiresAt&&<p className="stock-muted">Valid until {new Date(bitcoin.value.expiresAt*1000).toLocaleString()}.</p>}
        </details>}
        {!receiveBlocked&&receiveMode==='unified'&&<>
        {wantsInvoice&&lnBoundsError&&<section className="stock-warning" role="alert"><span>{INVOICES_OFF}</span><p><button type="button" className="stock-ghost stock-mini" onClick={()=>{flushSync(readLnBounds);focusReceiveCode();}}>Try again</button></p><details><summary>Details</summary>{lnBoundsError}</details></section>}
        {wantsInvoice&&invoiceAmount!==undefined&&invoiceError&&(invoiceError===NO_SWAP_LINE?<p className="stock-blocked" role="alert">{invoiceError}</p>:<section className="stock-warning" role="alert"><span>The invoice couldn’t be made.</span><p><button type="button" className="stock-ghost stock-mini" onClick={()=>{flushSync(()=>{invoiceTried.current=undefined;setInvoiceError('');setInvoiceRetry(n=>n+1);});focusReceiveCode();}}>Try again</button></p><details><summary>Details</summary>{invoiceError}</details></section>)}
        {privateNotice&&<p className="stock-blocked" role="alert">{privateNotice}</p>}
       </>}
        {!receiveBlocked&&receiveStatus.showStartupFailure&&<section className="stock-warning" role="alert"><span>Lightning couldn’t start.</span><p><button type="button" className="stock-ghost stock-mini" disabled={lightningReloadDisabled()} onClick={reloadLightning}>Try again</button></p><details><summary>Details</summary>{lightningStartError}</details></section>}
        {!receiveBlocked&&receiveStatus.showReceiverError&&<p className="stock-blocked" role="alert">{receiverError}</p>}
        {!receiveBlocked&&receiveMode==='bitcoin'&&bitcoinActionable&&bitcoin.cause&&<details className="stock-more"><summary>Details</summary>{bitcoin.cause}</details>}
        {!receiveBlocked&&receiveMode==='unified'&&<>
        {payoutWatchError&&<p className="stock-blocked" role="alert">Payout watches are still catching up: {payoutWatchError} Shielded will retry them without blocking your address.</p>}
        <details className="stock-more"><summary>Receive details</summary>{feeLine&&<p className="stock-muted">{feeLine}{feePaused&&` ${PAUSED_LINE}`}</p>}<p className="stock-muted">This Lightning address pays one Arkade payout address at a time, which this wallet derives and replaces after a payment or once a day. {lightningMinimumLine(fee)} The Lightning address stays the same and accepts payments while closed. Its service sees each payout address it serves and can link them to this receiver; payers before the next replacement share one address.{PRIVATE&&' With private networking on, this site\'s server makes the requests to that service for you: the service sees the server\'s IP address instead of yours, and the server sees this Lightning address, its access token and your shielded address. Payouts this address received before this browser opened the wallet are not looked for; to recover those, turn private networking off and open the wallet again.'}</p></details>
       </>}
        {!receiveBlocked&&receiveMode==='arkade'&&<WalletExpiryReceive expiry={expiry} {...expiryAction} onRenew={()=>void renew('receive')} fundingFee={fundingFee}/>}
        {!receiveBlocked&&receiveMode==='arkade'&&renewNote?.place==='receive'&&<WalletActionAnswer action="renew" reason={renewNote.reason} onDismiss={event=>dismissSection(event.currentTarget,()=>setRenewNote(undefined))}/>}
      </ReceivePortal>
     {!receiveBlocked&&paidOutSats>=DUST&&<div className="stock-address"><small>BACK ON ARKADE FROM THE POOL</small><b>{sats(paidOutSats)} sats</b><p className="stock-muted">These sats are outside your private balance until you move them back.{payoutFee}</p><button className="stock-ghost stock-mini" disabled={busy||!!feePaused} onClick={()=>shieldAgain(paidOut,'btc')}>Shield again</button>{shieldNote?.place==='btc'&&shieldNote.key===shieldCoinKey(paidOut)&&<WalletActionAnswer action="shield" reason={shieldNote.reason}/>}</div>}
     {!receiveBlocked&&arkAssetHoldings(coins,c=>!!wallet?.isPoolPayout(c)).map(a=>{const meta=metadata?.get(a.assetId);return <div key={a.assetId+':'+a.payout} className="stock-address"><small>{a.payout?'BACK ON ARKADE FROM THE POOL':'ARKADE ASSET'} · {assetTitle(a.assetId,meta)} · {UNVERIFIED}</small><b>{formatAssetAmount(a.units,meta?.decimals??0)} {markedUnit(meta)}</b>
      {a.payout?<><p className="stock-muted">These units are outside your private balance until you move them back.{payoutFee}</p><button className="stock-ghost stock-mini" disabled={busy||!!feePaused} onClick={()=>shieldAgain(a.coins,a.assetId)}>Shield again</button>{shieldNote?.place===a.assetId&&shieldNote.key===shieldCoinKey(a.coins)&&<WalletActionAnswer action="shield" reason={shieldNote.reason}/>}</>
       :reserves.includes(a.assetId)?<p className="stock-muted">{(fee&&listedAssetLine(a.coins,fee,new Set(reserves),Date.now(),SHIELD_FLOOR_MS,!!feePaused))||'Listed in the pool, so it moves in on its own.'}</p>
       :listingFull?<p className="stock-blocked">{listingFull}</p>
       :listed===a.assetId?<p className="stock-muted">Listing sent; the pool registers it within a minute.</p>
       :<><p className="stock-muted">Not in the pool yet. Listing it sends 1 unit and {DUST} sats to the pool, after which anyone can shield it.</p><button className="stock-ghost stock-mini" disabled={busy||restoring.current||!wallet} onClick={()=>void listAsset(a.assetId)}>List in the pool</button></>}{!a.payout&&listingError?.id===a.assetId&&<p className="stock-blocked" role="alert">{listingError.message}</p>}</div>;})}
    </div>:<>{sent?.result?<SendResult review={sent.review} {...sent.result} swap={pageSwapLine(rows,sent.review.quoteId)} onDone={()=>{setSent(undefined);if(docked)setSheetOpen(false);else selectTab('home');}} onAnother={()=>{flushSync(()=>{setSent(undefined);setTo('');setAmount('');setAssetId('');setWithSats('');});recipientNode.current?.focus();}} onBack={()=>{flushSync(()=>setSent(undefined));amountNode.current?.focus();}} onActivity={()=>{setSent(undefined);if(docked)openPanel('activity');else selectTab('activity');}}/>:shownLink?<LinkReview amount={shownLink.amount} busy={busy} disabled={busy||restoring.current||!synced||!amount||sendBlocked} onCreate={()=>{if(!settledAfter(shownLink.at,performance.now()))return;setLinkReview(undefined);void mintLink();}} onEdit={()=>{flushSync(()=>setLinkReview(undefined));amountNode.current?.focus();}}/>:shownReview?<SendReview review={shownReview} started={!!sent?.started} expired={expiredQuote&&quoteError} busy={busy} sendDisabled={busy||restoring.current||!synced||quoting||!to.trim()||(!amount&&!isInvoice(to))||sendBlocked||!!recipientError||!!carrierError} reviewDisabled={reviewDisabled} onSend={submit} onEdit={editPayment} onReviewAgain={getQuote}/>:<form className="stock-send" onSubmit={e=>{e.preventDefault();getQuote();}}>
     {held.length>0&&<label>Asset<select value={assetId} onChange={e=>{setAssetId(e.target.value);setAmount('');setPendingLink(undefined);setCodeError(c=>c===ASSET_DETAILS_PENDING?'':c);}}><option value="">Bitcoin</option>{held.map(h=>{const meta=metadata?.get(h.assetId);return <option key={h.assetId} value={h.assetId}>{assetTitle(h.assetId,meta)} · {UNVERIFIED}</option>;})}</select></label>}
     <div className={'stock-to'+(contacts.length||recents.length?' has-contacts':'')}><label>To<input ref={recipientNode} id="stock-to" value={to} onChange={e=>{setTo(e.target.value);setCodeError('');setPendingLink(undefined);}} placeholder={lightningOn?'Address or invoice':'Address'} autoComplete="off" spellCheck={false} aria-invalid={!!(codeError||recipientError)||undefined} aria-describedby={[codeError&&'stock-to-error',recipientError&&'stock-recipient-error'].filter(Boolean).join(' ')||undefined}/></label>
      <button type="button" className="icon-button" aria-label="Scan a payment code" disabled={suspended||!viewActive||!pageVisible||hidden} onClick={()=>{if(!suspended&&viewActive&&pageVisible&&!hidden){onScannerIntentChange?.(true);setScanning(true);}}}><Icon name="scan"/></button><button type="button" className="icon-button" aria-label="Paste" onClick={()=>void paste()}><Icon name="paste"/></button><ContactPicker contacts={contacts} recents={recents} onPick={address=>{setTo(address);setCodeError('');setPendingLink(undefined);}}/></div>
     {codeError&&<p id="stock-to-error" className="stock-blocked" role="alert">{codeError}</p>}
     {recipientError&&<p id="stock-recipient-error" className="stock-blocked" role="alert">{recipientError}</p>}
     <div className="stock-amount">{maxText&&<button type="button" className="stock-textlink stock-max" onClick={()=>setAmount(maxText!)}>Max</button>}<label>Amount ({unit})<input ref={amountNode} name="amount" inputMode={decimals>0?'decimal':'numeric'} value={amount} placeholder={invoiceCarriesAmount(to)?'From the invoice':undefined} aria-invalid={!!amountError||undefined} aria-describedby={amountError?'stock-amount-error':undefined} onChange={e=>setAmount(e.target.value)}/></label></div>
     {amountError&&<p id="stock-amount-error" className="stock-blocked" role="alert">{amountError}</p>}
     {arkAssetRecipient&&<label>Sats with it<input name="with-sats" inputMode="numeric" value={withSats} placeholder={String(DUST)} aria-invalid={!!carrierError||undefined} aria-describedby={carrierError?'stock-with-sats-error':undefined} onChange={e=>setWithSats(e.target.value)}/></label>}
     {carrierError&&<p id="stock-with-sats-error" className="stock-blocked" role="alert">{carrierError}</p>}
      {sendLimit?<SendLimit limit={sendLimit} busy={walletBusy} onCombine={()=>combineNotes()} combineReason={combineNote?.asset===sendField?combineNote.reason:undefined}/>:<p className="stock-muted">{synced&&sendAsset?unshieldedLimitLine(formatAssetAmount(sendAsset.unshielded,decimals),unit):'Syncing your wallet…'}</p>}
     <details className="stock-more"><summary>Where each kind of payment goes</summary><p className="stock-muted">A shielded address pays privately inside the pool. An Arkade address leaves the pool, and the amount and destination become public.{lightningOn?' A Taproot Bitcoin address uses a swap. The Bitcoin amount and destination are public.':''}{batchStreams?' Other Bitcoin addresses use a batch swap.':lightningOn?' Private networking does not carry payments to other Bitcoin addresses yet.':' Private networking does not carry Bitcoin payments yet.'}{!lightningOn?' This server does not carry Lightning payments over private networking yet.':PRIVATE?` Lightning funds its swap directly from one pool note. With private networking on, it pays invoices and Lightning addresses at ${new URL(LNURL_BASE).host}, not addresses at other services yet.`:' Lightning funds its swap directly from one pool note.'} A claim link pays whoever opens it first.</p>{lightningOn&&to.trim()&&<p className="stock-muted">Review contacts the payment service for Lightning invoices and addresses. It shares the invoice or address and amount; payment happens after you confirm the quote.</p>}</details>
     {sendClass==='swap'&&sendLimit?.reviewable!==false&&<p className="stock-muted">Review requests a Bitcoin swap quote. The solver can see the amount. The payment goes on-chain only after you confirm.</p>}
     {quoteError&&<p className="stock-blocked">{quoteError}</p>}
     <button className="stock-primary" disabled={reviewDisabled||sendLimit?.reviewable===false} aria-busy={busy||quoting}>{busy||quoting?<><span className="stock-spinner" aria-hidden="true"/>{busy?'Preparing…':'Checking…'}</>:'Review'}</button>
     {!to.trim()&&sendAsset?.shielded!==0n&&<button type="button" className="stock-ghost" disabled={busy||restoring.current||!synced||sendLimit?.reviewable===false||!amount||sendBlocked} onClick={()=>setLinkReview(linkNow&&{...linkNow,at:performance.now()})}>Send as a link</button>}
     {mintedLink?.state==='unclaimed'&&<div className="stock-address"><small>CLAIM LINK</small><Copyable value={claimUrl(POOL_ORIGIN||location.origin,minted)} qr={claimUrl(POOL_ORIGIN||location.origin,minted)} label="QR code of the claim link"/>
      <p className="stock-muted">{LINK_LINE}</p></div>}
     </form>}{saveOffer}</>}</>}</div>
     {docked&&sheetOpen&&(['previous','next'] as const).map(side=>{const name=DOCK[(DOCK as readonly string[]).indexOf(tab)+(side==='next'?1:-1)];return name&&<div key={side} className={'stock-panel-peek is-'+side} data-sheet-page={side} aria-hidden="true"><h2>{titled(name)}</h2><div className={'is-'+name}>{PEEK[name].map((shape,i)=><i key={i} className={'is-'+shape}/>)}</div></div>;})}
    </section></div>
    {(docked||tab==='home')&&links.length>0&&<div className="stock-col"><section className="stock-card"><h2>Your claim links</h2><div className="stock-notes">
    {links.map(link=><div key={link.key}><span>{maskAmount(holdingsText([{asset:BigInt(link.asset),amount:BigInt(link.amount)}],field=>wallet?.assetIdOf(field),assetLabel),balanceHidden)}</span><span className={link.state==='unclaimed'?'wait':'ok'}>{LINK_STATE[link.state]}</span>
     {link.state==='unclaimed'&&<div className="stock-actions"><CopyButton value={claimUrl(POOL_ORIGIN||location.origin,link.token)} label="Copy link"/><button className="stock-ghost stock-mini" disabled={busy||restoring.current} onClick={()=>void run(()=>wallet!.claimLink(link.token),'Taking back a link').then(()=>setClaimRead(n=>n+1))}>Take back</button></div>}</div>)}
    </div></section></div>}</div>
  </>}
    {(!ready||docked||tab==='home')&&settled&&!backedUp&&secret&&<WalletBackupCard words={phraseWords} deviceOnly={deviceOnly} onBackup={()=>openSettings('phrase')}/>}
 </main>
 {docked&&<>{sheetOpen&&<div className="stock-backdrop" aria-hidden="true" onClick={()=>setSheetOpen(false)}/>}
   <nav ref={dockNode} className={'stock-dock wallet-glass-track'+(sheetOpen?'':' is-home')} style={{'--glass-index':Math.max(0,(DOCK as readonly string[]).indexOf(tab)),'--glass-count':DOCK.length} as CSSProperties} aria-label="Wallet navigation"><span ref={dockLens} className="wallet-glass-lens" aria-hidden="true"/>{DOCK.map(name=><button key={name} type="button" aria-controls="stock-panel" aria-expanded={sheetOpen&&tab===name} className={sheetOpen&&tab===name?'selected':''} onClick={()=>openPanel(name)}><Icon name={NAV_ICON[name]} size={18}/>{name[0]!.toUpperCase()+name.slice(1)}</button>)}</nav></>}
 {txView&&txSource&&viewActive&&!suspended&&!hidden&&<TxSheet view={txView} source={txSource} native={nativeHost} onClose={closeTx}/>}
 {settingsOpen&&viewActive&&!suspended&&!hidden&&<WalletSettings view={securityView} onBack={leaveSecurity} onClose={closeSettings} menu={<WalletSecurityMenu canReveal={true} unsaved={!backedUp&&!!secret} saved={phraseChecked} settled={settled} ready={ready} contacts={contacts.length} balanceHidden={balanceHidden} onBalanceHidden={toggleBalance} native={nativeHost} canClear={!!onClearWallet} onOpen={openSecurity} onAbout={()=>{closeSettings();setAboutOpen(true);}} onAboutLink={e=>{if(e.button!==0||e.defaultPrevented||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||!history.state?.shieldedSettings)return;e.preventDefault();location.replace('/');}}/>}>
    {securityView==='contacts'&&<ContactsCard storage={storage} contacts={contacts} recents={recents} recentsOn={recentsEnabled} onChange={()=>setContactsRevision(n=>n+1)}/>}
    {securityView==='network'&&<p className="stock-muted">{NETWORK_NOTE}</p>}
     {securityView==='phrase'&&phrasePanel(backedUp?undefined:phraseSaved)}
     {securityView==='viewing'&&<>{wallet?<><section className="stock-security-key"><h4>View key · read only</h4>{showView?<><Copyable value={wallet.viewKey()}/><p className="stock-muted">Shows every payment this wallet receives, for an auditor or a second device. It cannot spend and cannot see which notes were spent. <a className="stock-txlink" href={`/watch#${wallet.viewKey()}`} target="_blank" rel="noreferrer">Open the read-only view ↗</a></p></>:<button type="button" className="stock-ghost stock-mini" onClick={event=>{const section=event.currentTarget.closest('section');flushSync(()=>setShowView(true));section?.querySelector<HTMLElement>('.stock-copy button[aria-label="Copy to clipboard"]')?.focus();}}>Show view key</button>}</section>
       <section className="stock-security-key"><h4>Full viewing key · sees spends</h4>{showFull?<><Copyable value={wallet.fullViewingKey()}/><p className="stock-muted">Shows every note this wallet received and which ones it spent, so also how much each payment out sent, forever. It cannot spend and cannot freeze your notes. <a className="stock-txlink" href={`/watch#${wallet.fullViewingKey()}`} target="_blank" rel="noreferrer">Open the read-only view ↗</a></p></>:<button type="button" className="stock-ghost stock-mini" onClick={event=>{const section=event.currentTarget.closest('section');flushSync(()=>setShowFull(true));section?.querySelector<HTMLElement>('.stock-copy button[aria-label="Copy to clipboard"]')?.focus();}}>Show full viewing key</button>}</section></>:<p className="stock-muted">Viewing access is available when the wallet is ready.</p>}</>}
      {securityView==='clear'&&<><p className="stock-blocked"><strong>This removes the wallet and its recovery secret from this device, and deletes saved contacts and recent payees.</strong> If you have not saved the recovery phrase, you will not be able to recover these funds here.</p>
       <p className="stock-muted">Pending Bitcoin deposits, swaps and payouts may still need their saved recovery records. Finish or recover them before clearing the wallet.</p>
       {clearNeedsBackup(!!secret,backedUp,phraseSeen)?<button type="button" className="stock-ghost" onClick={()=>openSecurity('phrase')}>Show recovery phrase first</button>:<><button type="button" className="stock-danger" disabled={walletBusy||receiveBlocked} onClick={()=>void clearWallet()}>{clearing?'Clearing wallet…':'Clear wallet permanently'}</button>{walletBusy&&!clearing&&<p className="stock-muted">Wait until the wallet finishes what it’s doing, then clear it.</p>}</>}
       {clearError&&<p className="stock-blocked" role="alert">{clearError}</p>}</>}
    {securityView==='details'&&ready&&<><p className="stock-muted">Pool activity: {wallet?.batchCount()??0} batches</p>
    {((wallet?.shieldedNotes().length??0)>0||reserves.some(id=>assetUnits(id)>0n))&&<div className="stock-notes">
     {(wallet?.shieldedNotes()??[]).map(n=><div key={String(n.nullifier)}><span>{sats(n.amount)} sats</span>{recovering.has(n.nullifier)?<span className="wait">Recovering</span>:needsRecovery.has(n.nullifier)?<span className="wait">Needs recovery</span>:wallet!.inFlight.has(n.nullifier)?<span className="wait">In flight</span>:<span className="ok">Spendable</span>}</div>)}
     {reserves.flatMap(id=>(wallet?.shieldedNotes(assetFieldOfId(id))??[]).map(n=><div key={String(n.nullifier)}><span>{assetText(n.amount,id,metadata?.get(id))}</span><span className={wallet!.inFlight.has(n.nullifier)||needsRecovery.has(n.nullifier)?'wait':'ok'}>{recovering.has(n.nullifier)?'Recovering':needsRecovery.has(n.nullifier)?'Needs recovery':wallet!.inFlight.has(n.nullifier)?'In flight':'Spendable'}</span><code>{short(id)}</code></div>))}
    </div>}
   </>}
 </WalletSettings>}
 {ready&&viewActive&&!suspended&&<><GlassRefraction target={panelNode} active={docked&&sheetOpen} radius={30} bezel={24} strength={36}/><GlassRefraction target={dockLens} active={docked&&sheetOpen&&tab==='activity'} radius={999} bezel={10} strength={18}/><GlassRefraction target={mainLens} active={!docked} radius={999} bezel={10} strength={18}/></>}
 {ready&&<Soundbar item={activity} onDismiss={()=>sheetOwner.clear()}/>}
 {scanning&&!suspended&&viewActive&&pageVisible&&!hidden&&<Scanner onResult={code=>{if(suspended||!viewActive||!pageVisible||hidden||paymentRequest)return;onScannerIntentChange?.(false);setScanning(false);fill(code);}} onClose={()=>{onScannerIntentChange?.(false);setScanning(false);}}/>}
  {aboutOpen&&nativeHost&&viewActive&&!suspended&&!hidden&&createPortal(<NativeAbout onClose={closeAbout}/>,document.body)}
 </div></WalletEntrance>;
}
