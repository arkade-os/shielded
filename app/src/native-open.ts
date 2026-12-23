import type {NativeMode,NativeStatus} from '../../src/native/transport.ts';

// The vault needs no connection, so both run at once and the secret reaches `onSecret` as soon as it is read.
// A failed connection is reported only once that read has settled, so a device prompt it raised is never answered into a screen that has already moved on.
export async function openNativeVault(start:()=>Promise<NativeStatus>,read:()=>Promise<string|null>,current:()=>boolean,expected?:{generation?:number;mode:NativeMode;current:()=>boolean},onSecret?:(secret:string|null)=>void){
 if(!current())return;
 const live=()=>current()&&(!expected||expected.current());
 const started=start();void started.catch(()=>{});
 const secret=await read().then(value=>{if(live())onSecret?.(value);return value;});
 const status=await started.catch((cause:unknown)=>{throw nativeConnectionError(cause instanceof Error?cause.message:String(cause),cause);});
 if(!current())return;
 if(status.phase!=='ready')throw nativeConnectionError(status.error??(status.mode==='direct'?'The direct connection is not ready.':'Tor is not ready.'));
 if(expected&&(expected.generation!==undefined&&status.generation!==expected.generation||(status.mode??'tor')!==expected.mode))return;
 if(expected&&!expected.current())return;
 return {status,secret};
}

/** What a wallet's own start-up failed on. A store this device cannot read is never opened again on its own. */
export type NativeStartupFailure='connection'|'pool'|'store';

// A connection that failed, never a vault that refused: only these are opened again without a person's press.
export const nativeConnectionError=(message:string,cause?:unknown)=>Object.assign(new Error(message,{cause}),{name:'NativeConnection'});
export const isNativeConnection=(error:unknown)=>error instanceof Error&&error.name==='NativeConnection';

export const NATIVE_RETRY_MIN_MS=2_000,NATIVE_RETRY_MAX_MS=60_000,NATIVE_RETRY_FRESH_AT=3;
export const NATIVE_RETRY_LINE='No connection yet. Trying again.';
export const NATIVE_POOL_RETRY_LINE='The pool is not ready. Trying again.';
export const nativeRetryDelay=(tries:number,random=Math.random())=>Math.round(Math.min(NATIVE_RETRY_MIN_MS*2**Math.max(0,tries-1),NATIVE_RETRY_MAX_MS)*(1+random/4));

type OnlineEvents={addEventListener(type:'online',listener:()=>void):void;removeEventListener(type:'online',listener:()=>void):void};

// One timer for every opening that ended without a person's doing. A browser that reports no network waits for
// `online` instead of the ladder, and a returning network runs a waiting try at once.
export function createNativeRetry(open:(fresh:boolean)=>void,allowed:()=>boolean,events:OnlineEvents=globalThis,onLine:()=>boolean=()=>globalThis.navigator?.onLine!==false){
 let pending:(()=>void)|undefined,tries=0,refused=0,wish=false;
 const cancel=()=>{wish=false;const stop=pending;pending=undefined;stop?.();};
 return {
  get tries(){return tries;},
  // A try the latches refused is remembered, so whoever releases them arms it instead of leaving the wallet shut.
  get wish(){return wish;},
  get armed(){return !!pending;},
  cancel,
  shown(){cancel();tries=0;refused=0;},
  schedule(options?:{connection?:boolean}){
   if(pending)return false;
   if(!allowed()){wish=true;return false;}
   wish=false;
   const mine=++tries,failures=options?.connection===false?refused:++refused;
   const fire=()=>{cancel();if(allowed())open(failures>=NATIVE_RETRY_FRESH_AT);};
   const timer=setTimeout(fire,onLine()?nativeRetryDelay(mine):NATIVE_RETRY_MAX_MS);
   events.addEventListener('online',fire);
   pending=()=>{clearTimeout(timer);events.removeEventListener('online',fire);};
   return true;
  },
 };
}

const PHASES={tor:{starting:'Starting your private connection',paused:'Private connection paused',reconnecting:'Reconnecting your private session'},other:{starting:'Starting your connection',paused:'Connection paused',reconnecting:'Reconnecting'}};
export const nativePhase=(mode:NativeMode|undefined,phase:keyof typeof PHASES.tor)=>PHASES[mode==='tor'?'tor':'other'][phase];

export const NATIVE_FOREGROUND_HOLD='Shielded is waiting for Android to bring it back to the foreground. Switch to another app and back to continue.';

// Android can leave the host believing the app is still in the background, and it then refuses every new connection.
export function nativeForegroundHold(status:NativeStatus|undefined,state:{visible:boolean;live:boolean;paused:boolean}){
 if(!state.visible||state.live||state.paused)return;
 return status?.foreground===false?NATIVE_FOREGROUND_HOLD:undefined;
}

export async function resumeNativeForeground(pending:Promise<unknown>,current:()=>boolean,open:()=>Promise<void>,retained?:()=>Promise<boolean>){
 await pending;
 if(!current())return;
 if(retained&&await retained())return;
 if(current())await open();
}

export async function reopenNativeForeground(views:{shown?:{retired:boolean};candidate?:unknown},current:()=>boolean,retire:()=>Promise<void>,open:()=>Promise<void>){
 if(views.candidate||views.shown&&!views.shown.retired)await retire();
 if(current())await open();
}
