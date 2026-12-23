import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {NATIVE_FOREGROUND_HOLD,NATIVE_POOL_RETRY_LINE,NATIVE_RETRY_FRESH_AT,NATIVE_RETRY_LINE,NATIVE_RETRY_MAX_MS,NATIVE_RETRY_MIN_MS,createNativeRetry,isNativeConnection,nativeForegroundHold,nativePhase,nativeRetryDelay,openNativeVault,reopenNativeForeground,resumeNativeForeground} from '../app/src/native-open.ts';
import {createNativeViewHandoff} from '../app/src/native-view-handoff.ts';

test('native-only interruption retires a first opening candidate before reconstructing it',async()=>{
 const handoff=createNativeViewHandoff<{id:number}>(),calls:string[]=[];
 const old=handoff.stage({id:1},{awaitReady:true});old.onShutdown(async()=>{calls.push('shutdown');});
 assert.equal(handoff.promote(old,()=>false),false);
 await resumeNativeForeground(Promise.resolve(),()=>true,()=>reopenNativeForeground(handoff.snapshot,()=>true,async()=>{
  for(const view of handoff.retire(true))await view.shutdown?.();
 },async()=>{calls.push('open');handoff.stage({id:2},{awaitReady:true});}),async()=>false);
 assert.equal(old.retired,true);assert.equal(handoff.snapshot.candidate?.session.id,2);assert.deepEqual(calls,['shutdown','open']);
 assert.equal(handoff.promote(old,()=>true),false);
});

test('a lock while an interrupted candidate drains prevents a replacement open',async()=>{
 let finish!:()=>void,current=true,opens=0;
 const retiring=new Promise<void>(resolve=>{finish=resolve;});
 const resumed=reopenNativeForeground({candidate:{}},()=>current,()=>retiring,async()=>{opens++;});
 current=false;finish();await resumed;assert.equal(opens,0);
});
import {NativeBridge} from '../src/native/transport.ts';
import {NativePolicy} from '../src/native/policy.ts';
import type {NativeStatus} from '../src/native/transport.ts';

const deferred=<T>()=>{let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return {promise,resolve};};
const flush=async()=>{for(let i=0;i<8;i++)await Promise.resolve();};

test('the vault is read while the connection is still starting and its secret reaches the screen at once',async()=>{
 const started=deferred<NativeStatus>(),seen:(string|null)[]=[];
 const opening=openNativeVault(()=>started.promise,async()=>'secret',()=>true,{mode:'tor',current:()=>true},secret=>{seen.push(secret);});
 await flush();assert.deepEqual(seen,['secret']);
 started.resolve({phase:'ready',generation:1});
 assert.deepEqual(await opening,{status:{phase:'ready',generation:1},secret:'secret'});
});

test('a vault error ends the opening even when the connection failed too',async()=>{
 await assert.rejects(openNativeVault(async()=>{throw new Error('Tor bootstrap failed; retry to reconnect');},async()=>{throw new Error('The device lock request ended before it finished.');},()=>true,{mode:'tor',current:()=>true}),/device lock request/);
});

test('a failed connection is reported only once the vault read has settled',async()=>{
 const secret=deferred<string|null>(),seen:(string|null)[]=[];
 const opened=openNativeVault(async()=>{throw new Error('Tor bootstrap failed; retry to reconnect');},()=>secret.promise,()=>true,{mode:'tor',current:()=>true},value=>{seen.push(value);});
 await flush();assert.deepEqual(seen,[]);
 secret.resolve('secret');
 await assert.rejects(opened,/Tor bootstrap failed/);
 assert.deepEqual(seen,['secret']);
});

test('a retired opening publishes nothing from the vault callback',async()=>{
 const started=deferred<NativeStatus>(),secret=deferred<string|null>(),seen:unknown[]=[];let current=true;
 const opened=openNativeVault(()=>started.promise,()=>secret.promise,()=>current,{mode:'tor',current:()=>current},value=>{seen.push(value);});
 current=false;secret.resolve('secret');started.resolve({phase:'ready',generation:1});
 assert.equal(await opened,undefined);assert.deepEqual(seen,[]);
});

test('an empty vault still starts Tor while it shows native setup',async()=>{
 const calls:string[]=[];
 const opened=await openNativeVault(async()=>{calls.push('Tor');return {phase:'ready',generation:1};},async()=>{calls.push('vault');return null;},()=>true);
 assert.deepEqual(calls,['Tor','vault']);assert.deepEqual(opened,{status:{phase:'ready',generation:1},secret:null});
});
test('pausing during bootstrap prevents wallet publication',async()=>{
 const started=deferred<NativeStatus>();let current=true;const published:unknown[]=[];
 const opened=openNativeVault(()=>started.promise,async()=>'secret',()=>current,undefined,value=>{published.push(value);});
 current=false;started.resolve({phase:'ready',generation:1});assert.equal(await opened,undefined);assert.deepEqual(published,[]);
});
test('a retired vault read cannot publish a native wallet',async()=>{
 const secret=deferred<string|null>();let current=true;
 const opened=openNativeVault(async()=>({phase:'ready',generation:1}),()=>secret.promise,()=>current);
 await Promise.resolve();current=false;secret.resolve('secret');assert.equal(await opened,undefined);
});
test('a failed Tor bootstrap publishes no wallet',async()=>{
 const published:unknown[]=[];
 await assert.rejects(openNativeVault(async()=>({phase:'error',generation:1,error:'Tor unavailable'}),async()=>null,()=>true,undefined,value=>{published.push(value);}),/Tor unavailable/);
 assert.deepEqual(published,[null],'the vault answer still reaches the screen; only the wallet waits');
});

test('native start without an error uses the selected connection wording',async()=>{
 for(const [mode,message] of [['tor','Tor is not ready.'],['direct','The direct connection is not ready.']] as const){
  await assert.rejects(openNativeVault(async()=>({phase:'paused',generation:1,mode}),async()=>'secret',()=>true),{message});
 }
});

test('a wallet is published only for the requested mode and a new generation',async()=>{
 for(const [status,opens] of [
  [{phase:'ready',generation:2},'blocked'],
  [{phase:'ready',generation:3,mode:'direct'},'blocked'],
  [{phase:'ready',generation:3},'opens'],
 ] as [NativeStatus,'opens'|'blocked'][]){
  const expected={generation:3,mode:'tor' as const,current:()=>true};
  const opened=await openNativeVault(async()=>status,async()=>'secret',()=>true,expected);
  assert.equal(opened?.secret,opens==='opens'?'secret':undefined);
 }
});

test('a vault connection retired while reading cannot publish setup or a wallet',async()=>{
 const secret=deferred<string|null>();let healthy=true;
 const expected={generation:3,mode:'tor' as const,current:()=>healthy};
 const opened=openNativeVault(async()=>({phase:'ready',generation:3}),()=>secret.promise,()=>true,expected);
 await Promise.resolve();healthy=false;secret.resolve(null);
 assert.equal(await opened,undefined);
 healthy=true;
 assert.deepEqual(await openNativeVault(async()=>({phase:'ready',generation:3}),async()=>null,()=>true,expected),{status:{phase:'ready',generation:3},secret:null});
});

test('opening accepts the generation created by native start rather than the paused generation',async()=>{
 let generation=2;
 const bridge=new NativeBridge({invoke:async()=>({phase:'ready',generation:++generation}),channel:()=>{}},new NativePolicy('https://pool.example'));
 bridge.current={phase:'paused',generation};
 const opened=await openNativeVault(()=>bridge.start(),async()=>null,()=>true,{mode:'tor',current:()=>true});
 assert.equal(opened?.status.generation,3);assert.equal(opened.secret,null);
});

test('a replaced renderer opens the live direct session instead of restarting Tor',async()=>{
 const modes:unknown[]=[];
 const bridge=new NativeBridge({invoke:async(command,args)=>{
  if(command!=='native_start')return {phase:'ready',generation:7,mode:'direct'};
  modes.push(args?.mode);return {phase:'ready',generation:7,mode:args?.mode};
 },channel:()=>{}},new NativePolicy('https://pool.example'));
 const mode=await bridge.hostMode(),current=()=>true;
 const opened=await openNativeVault(()=>bridge.start(mode),async()=>'secret',current,{mode,current});
 assert.deepEqual(modes,['direct']);
 assert.equal(opened?.status.generation,7);assert.equal(opened.secret,'secret');
});

test('a visible renderer whose host still reports the background explains the wait',()=>{
 const waiting={visible:true,live:false,paused:false};
 for(const phase of ['paused','error','locked','bootstrapping','ready']){
  assert.equal(nativeForegroundHold({phase,generation:2,foreground:false},waiting),NATIVE_FOREGROUND_HOLD,phase);
 }
 assert.match(NATIVE_FOREGROUND_HOLD,/Switch to another app and back/);
 assert.doesNotMatch(NATIVE_FOREGROUND_HOLD,/native_|WindowEvent|Tauri|generation|webview|suspend/i);
 const held:[string,Parameters<typeof nativeForegroundHold>[1],NativeStatus][]=[
  ['a working wallet is not alarmed',{...waiting,live:true},{phase:'ready',generation:2,foreground:false}],
  ['a hidden renderer keeps the paused copy',{...waiting,visible:false},{phase:'paused',generation:2,foreground:false}],
  ['a deliberate lock or reset stays quiet',{...waiting,paused:true},{phase:'paused',generation:2,foreground:false}],
  ['a foreground host needs no excuse',waiting,{phase:'paused',generation:2,foreground:true}],
  ['a host that reports no foreground field is not Android',waiting,{phase:'paused',generation:2}],
 ];
 for(const [why,state,status] of held)assert.equal(nativeForegroundHold(status,state),undefined,why);
 assert.equal(nativeForegroundHold(undefined,waiting),undefined);
 // Reconnect routes through open(), so its guard must explain itself and still refuse to start.
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 assert.match(native,/if\(!pageForeground\(\)\|\|!nativeForeground\.current\)\{setBusy\(false\);setPhase\(!pageForeground\(\)\?nativePhase\(selectedMode\.current,'paused'\):NATIVE_FOREGROUND_HOLD\);return Promise\.resolve\(\);\}/);
 assert.match(native,/const held=nativeForegroundHold\(health\.status,\{visible:pageForeground\(\),live:!!liveShown\(\),paused:manualLock\.current\|\|clearing\.current\}\);\s*if\(held\)\{setBusy\(false\);setPhase\(held\);\}/);
  assert.match(native,/const reconnect=useCallback\(\(\)=>\{\s*if\(transition\.current\|\|creating\.current\|\|setupOperation\.current\)return;\s*const fresh=!manualLock\.current,running=openingOperation\.current;manualLock\.current=false;\s*if\(resetPending\)\{void finishReset\(\);return;\}/,'reconnect gains no path around the latch, and asks for a new Tor client unless the press is the unlock after a lock');
 assert.equal(native.match(/onReconnect=\{(?:reconnect|walletConnection\?\.reconnect\?\?reconnect)\}/g)?.length,3,'the opening screen, the saved card and the connection panel without a wallet all press the same one');
});

test('a renderer reloaded after a wallet reset keeps the paused host session out of Tor',async()=>{
 const modes:unknown[]=[];
 const bridge=new NativeBridge({invoke:async(command,args)=>{
  if(command!=='native_start')return {phase:'paused',generation:4,mode:'direct'};
  modes.push(args?.mode);return {phase:'ready',generation:5,mode:args?.mode};
 },channel:()=>{}},new NativePolicy('https://pool.example'));
 const mode=await bridge.hostMode(),current=()=>true;
 const opened=await openNativeVault(()=>bridge.start(mode),async()=>null,current,{mode,current});
 assert.deepEqual(modes,['direct']);assert.equal(opened?.status.mode,'direct');
});

test('the native wallet adopts the host session mode before its first start and stores no mode itself',()=>{
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 assert.match(native,/const selectedMode=useRef<NativeMode\|undefined>\(undefined\)/);
 assert.match(native,/const mode=selectedMode\.current\?\?=await nativeNetwork\.hostMode\(\)/);
 assert.match(native,/const status=await nativeNetwork\.start\(mode,fresh\);/);
 assert.match(native,/onConfirm=\{\(\)=>void switchMode\('direct'\)\}/,'Tor off still needs the confirmation');
 assert.match(native,/const closing=pause\(\);selectedMode\.current=mode;await closing;/,'every opening after the choice uses it, also one that was waiting for the same close');
 assert.doesNotMatch(native,/useRef<NativeMode>\('tor'\)/);
 assert.match(readFileSync(new URL('../src-tauri/src/lib.rs',import.meta.url),'utf8'),/PrivacyTransport::remembering\(data\.join\("tor"\), data\.join\("native-mode"\)\)/,'the app host prewarms the mode it remembers');
});

test('foreground waits for a delayed retired start and then opens one fresh generation',async()=>{
 const first=deferred<NativeStatus>();let generation=0,starts=0,reads=0,revision=0,visible=true;
 const bridge=new NativeBridge({invoke:async command=>{
  if(command==='native_pause')return {phase:'paused',generation:++generation};
  const status={phase:'ready',generation:++generation};return ++starts===1?first.promise:status;
 },channel:()=>{}},new NativePolicy('https://pool.example'));
 const published:number[]=[];
 const open=async()=>{
  const mine=++revision,current=()=>visible&&mine===revision;
  const opened=await openNativeVault(()=>bridge.start(),async()=>{reads++;return 'secret';},current,{mode:'tor',current});
  if(opened)published.push(opened.status.generation);
 };
 const opening=open();visible=false;revision++;
 const closing=Promise.all([bridge.pause(),opening]);
 visible=true;const resumeRevision=revision;
 const resumed=resumeNativeForeground(closing,()=>visible&&revision===resumeRevision,open);
 await Promise.resolve();assert.equal(starts,1);
 first.resolve({phase:'ready',generation:1});await resumed;
 assert.equal(starts,2);assert.equal(reads,2);assert.deepEqual(published,[3],'the retired opening read the vault but published nothing');
});

test('a second hide and show retires the first queued foreground resume',async()=>{
 const pending=deferred<void>();let revision=1,visible=true,starts=0;
 const resume=()=>{const mine=revision;return resumeNativeForeground(pending.promise,()=>visible&&revision===mine,async()=>{starts++;});};
 const first=resume();visible=false;revision++;visible=true;const latest=resume();
 pending.resolve();await Promise.all([first,latest]);assert.equal(starts,1);
});

test('locking or hiding before pending cleanup settles cannot restart the network',async()=>{
 for(const action of ['hide','lock']){
  const pending=deferred<void>();let visible=true,locked=false,starts=0;
  const resumed=resumeNativeForeground(pending.promise,()=>visible&&!locked,async()=>{starts++;});
  if(action==='hide')visible=false;else locked=true;
  pending.resolve();await resumed;assert.equal(starts,0);
 }
});

test('a delayed empty vault cannot publish setup after hide and show retires its opening',async()=>{
 const secret=deferred<string|null>();let revision=0,visible=true,reads=0,generation=0;
 const published:{generation:number;secret:string|null}[]=[];
 const open=async()=>{
  const mine=++revision,current=()=>visible&&mine===revision;
  const opened=await openNativeVault(async()=>({phase:'ready',generation:++generation}),()=>++reads===1?secret.promise:Promise.resolve(null),current,{mode:'tor',current});
  if(opened)published.push({generation:opened.status.generation,secret:opened.secret});
 };
 const opening=open();await Promise.resolve();visible=false;revision++;visible=true;
 const mine=revision,resumed=resumeNativeForeground(opening,()=>visible&&mine===revision,open);
 secret.resolve(null);await resumed;
 assert.equal(reads,2);assert.deepEqual(published,[{generation:2,secret:null}]);
});

test('returning to the same live wallet reconciles it without reopening the vault or network',async()=>{
 let starts=0,checks=0;
 await resumeNativeForeground(Promise.resolve(),()=>true,async()=>{starts++;},async()=>{checks++;return true;});
 assert.equal(checks,1);assert.equal(starts,0);
});

test('locking during foreground reconciliation cannot open a replacement wallet',async()=>{
 const status=deferred<boolean>();let current=true,starts=0;
 const resumed=resumeNativeForeground(Promise.resolve(),()=>current,async()=>{starts++;},()=>status.promise);
 await Promise.resolve();current=false;status.resolve(false);await resumed;
 assert.equal(starts,0);
});

test('phase copy follows the selected mode, and only Tor is called private',async()=>{
 const phases=['starting','paused','reconnecting'] as const;
 assert.deepEqual(phases.map(phase=>[nativePhase('tor',phase),nativePhase('direct',phase),nativePhase(undefined,phase)]),[
  ['Starting your private connection','Starting your connection','Starting your connection'],
  ['Private connection paused','Connection paused','Connection paused'],
  ['Reconnecting your private session','Reconnecting','Reconnecting'],
 ]);
 const bridge=new NativeBridge({invoke:async()=>({phase:'paused',generation:4,mode:'direct'}),channel:()=>{}},new NativePolicy('https://pool.example'));
 assert.equal((await bridge.status()).mode,'tor','before its first start the bridge reports its default mode, so the view waits for the selected one');
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 assert.match(native,/\[phase,setPhase\]=useState\('Opening Shielded'\)/);
 assert.doesNotMatch(native,/useState\('Connecting to Tor'\)|'(?:Private connection paused|Reconnecting your private session|Starting your private connection)'/);
 assert.equal(native.match(/nativePhase\(selectedMode\.current,'(?:starting|paused|reconnecting)'\)/g)?.length,6);
 assert.match(native,/torHealth=\{selectedMode\.current!==undefined&&\(torHealth\.status\.mode\?\?'tor'\)===selectedMode\.current\?torHealth:undefined\}/);
});

function retryHarness(){
 const waiting=new Set<()=>void>(),state={opens:[] as boolean[],online:true,allow:true};
 const retry=createNativeRetry(fresh=>state.opens.push(fresh),()=>state.allow,{
  addEventListener:(_type:'online',listener:()=>void)=>{waiting.add(listener);},
  removeEventListener:(_type:'online',listener:()=>void)=>{waiting.delete(listener);},
 },()=>state.online);
 return {retry,state,online(){for(const listener of [...waiting])listener();},get waiting(){return waiting.size;}};
}

test('the pause before another try doubles to a minute and carries up to a quarter of itself at random',()=>{
 assert.deepEqual([1,2,3,4,5,6,9].map(tries=>nativeRetryDelay(tries,0)),[2_000,4_000,8_000,16_000,32_000,60_000,60_000]);
 assert.equal(nativeRetryDelay(1,0),NATIVE_RETRY_MIN_MS);
 for(const tries of [1,4,9]){
  const spread=nativeRetryDelay(tries,0.999);
  assert.ok(spread>nativeRetryDelay(tries,0)&&spread<=nativeRetryDelay(tries,0)*1.25,`${tries}: ${spread}`);
 }
});

test('an opening that failed on its own tries again, and a wallet on screen puts the ladder back',t=>{
 t.mock.timers.enable({apis:['setTimeout']});t.mock.method(Math,'random',()=>0);
 const {retry,state}=retryHarness();
 assert.equal(retry.schedule(),true);
 t.mock.timers.tick(1_999);assert.deepEqual(state.opens,[]);
 t.mock.timers.tick(1);assert.deepEqual(state.opens,[false]);
 retry.schedule();t.mock.timers.tick(3_999);assert.deepEqual(state.opens,[false]);
 t.mock.timers.tick(1);assert.deepEqual(state.opens,[false,false]);
 retry.shown();assert.equal(retry.tries,0);
 retry.schedule();t.mock.timers.tick(NATIVE_RETRY_MIN_MS);assert.deepEqual(state.opens,[false,false,false]);
});

test('the third try in a row asks for a new client',t=>{
 t.mock.timers.enable({apis:['setTimeout']});t.mock.method(Math,'random',()=>0);
 const {retry,state}=retryHarness();
 assert.equal(NATIVE_RETRY_FRESH_AT,3);
 for(let n=0;n<4;n++){retry.schedule();t.mock.timers.tick(NATIVE_RETRY_MAX_MS);}
 assert.deepEqual(state.opens,[false,false,true,true]);
 retry.shown();retry.schedule();t.mock.timers.tick(NATIVE_RETRY_MAX_MS);
 assert.deepEqual(state.opens,[false,false,true,true,false],'a wallet that was shown starts the count again');
});

test('a try waits for the page, the lock and the vault, and there is never a second timer',t=>{
 t.mock.timers.enable({apis:['setTimeout']});t.mock.method(Math,'random',()=>0);
 const {retry,state}=retryHarness();
 state.allow=false;
 assert.equal(retry.schedule(),false);t.mock.timers.tick(NATIVE_RETRY_MAX_MS);assert.deepEqual(state.opens,[]);
 state.allow=true;assert.equal(retry.schedule(),true);
 assert.equal(retry.schedule(),false,'one opening is scheduled at a time');
 state.allow=false;t.mock.timers.tick(NATIVE_RETRY_MAX_MS);
 assert.deepEqual(state.opens,[],'a page that left the foreground while the timer ran opens nothing');
});

test('a try refused while a mode switch runs is armed as soon as it is allowed',t=>{
 t.mock.timers.enable({apis:['setTimeout']});t.mock.method(Math,'random',()=>0);
 const {retry,state}=retryHarness();
 state.allow=false;
 assert.equal(retry.schedule(),false);assert.equal(retry.wish,true);
 state.allow=true;assert.equal(retry.schedule(),true);assert.equal(retry.wish,false);
 t.mock.timers.tick(NATIVE_RETRY_MIN_MS);assert.deepEqual(state.opens,[false]);
 state.allow=false;retry.schedule();retry.cancel();
 assert.equal(retry.wish,false,'a press or a pause drops the wish with the timer');
});

test('only a try whose connection failed counts towards a new client',t=>{
 t.mock.timers.enable({apis:['setTimeout']});t.mock.method(Math,'random',()=>0);
 const {retry,state}=retryHarness();
 for(let n=0;n<4;n++){retry.schedule({connection:false});t.mock.timers.tick(NATIVE_RETRY_MAX_MS);}
 assert.deepEqual(state.opens,[false,false,false,false],'a pool that is down leaves the working client alone');
 for(let n=0;n<3;n++){retry.schedule();t.mock.timers.tick(NATIVE_RETRY_MAX_MS);}
 assert.deepEqual(state.opens,[false,false,false,false,false,false,true]);
});

test('a press cancels the waiting try and leaves no listener behind',t=>{
 t.mock.timers.enable({apis:['setTimeout']});t.mock.method(Math,'random',()=>0);
 const harness=retryHarness();
 harness.retry.schedule();assert.equal(harness.waiting,1);
 harness.retry.cancel();assert.equal(harness.waiting,0);
 t.mock.timers.tick(NATIVE_RETRY_MAX_MS);harness.online();
 assert.deepEqual(harness.state.opens,[]);
});

test('a network that comes back runs the waiting try at once, and an offline browser waits a minute at most',t=>{
 t.mock.timers.enable({apis:['setTimeout']});t.mock.method(Math,'random',()=>0);
 const live=retryHarness();
 live.retry.schedule();t.mock.timers.tick(500);live.online();
 assert.deepEqual(live.state.opens,[false]);
 t.mock.timers.tick(NATIVE_RETRY_MAX_MS);
 assert.deepEqual(live.state.opens,[false],'the pause it replaced never opens a second one');
 const dark=retryHarness();dark.state.online=false;
 dark.retry.schedule();t.mock.timers.tick(NATIVE_RETRY_MAX_MS-1);
 assert.deepEqual(dark.state.opens,[],'an offline browser does not climb the ladder');
 t.mock.timers.tick(1);assert.deepEqual(dark.state.opens,[false]);
 const back=retryHarness();back.state.online=false;
 back.retry.schedule();t.mock.timers.tick(1_000);back.state.online=true;back.online();
 assert.deepEqual(back.state.opens,[false]);
});

test('only the connection side of an opening is tried again on its own',async()=>{
 const caught=(opening:Promise<unknown>)=>opening.then(()=>undefined,(error:unknown)=>error);
 const ready:NativeStatus={phase:'ready',generation:1,mode:'tor'};
 const refused=await caught(openNativeVault(async()=>({phase:'error',generation:1,mode:'tor',error:'Tor bootstrap failed'}),async()=>'secret',()=>true));
 assert.equal((refused as Error).message,'Tor bootstrap failed');assert.equal(isNativeConnection(refused),true);
 const threw=await caught(openNativeVault(async()=>{throw new Error('the private session is paused');},async()=>'secret',()=>true));
 assert.equal((threw as Error).message,'the private session is paused');assert.equal(isNativeConnection(threw),true);
 const unlock=await caught(openNativeVault(async()=>ready,async()=>{throw Object.assign(new Error('The device lock was refused.'),{name:'NativeUnlock'});},()=>true));
 assert.equal((unlock as Error).name,'NativeUnlock');assert.equal(isNativeConnection(unlock),false);
 assert.equal(isNativeConnection(new Error('The native vault changed. Lock and reopen the wallet before continuing.')),false);
});

test('every opening that ends without a person asks for another, and no text asks for the press instead',()=>{
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 assert.doesNotMatch(native,/Reconnect to try again/);
 assert.equal(NATIVE_RETRY_LINE,'No connection yet. Trying again.');
 assert.match(native,/const retryLater=\(options\?:\{connection\?:boolean\}\)=>\{if\(retry\.current\.schedule\(options\)\)setPhase\(options\?\.connection===false\?NATIVE_POOL_RETRY_LINE:NATIVE_RETRY_LINE\);\};/);
 assert.match(native,/reopen\.current=fresh=>\{void open\(\{fresh:fresh&&selectedMode\.current==='tor',auto:true\}\)\.catch\(fail\);\};/,'a new client is asked for only where Tor is the selected connection');
 assert.equal(native.match(/retryLater\(/g)?.length,6,'the catch of an opening, a startup failure, the monitor, a connection that died under the create screen, a failed reload and a released switch');
 assert.match(native,/if\(!observed&&!connectionPending\.current&&health\.status\.phase==='error'\)retryLater\(\);/,'a connection that fails while no wallet is open ends no opening of its own');
 assert.equal(native.match(/retry\.current\.shown\(\);connectionPending\.current=false/g)?.length,2,'an opening that reached the vault answer proves the connection, whatever the answer was');
 assert.match(native,/catch\(cause\)\{if\(mine===attempt\.current\)\{[^\n]*?if\(isNativeConnection\(cause\)\)again=true;/,'a refused unlock, a lost vault and a changed one keep their screens');
 assert.match(native,/if\(!opened\|\|healthExpired\.current\)throw nativeConnectionError\('The connection changed while opening the wallet\.'\)/);
 assert.match(native,/retry\.current\.shown\(\)/);
 assert.match(native,/retry\.current\.cancel\(\)/);
});

test('each rule of the automatic try is held to its own line',()=>{
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 assert.match(native,/\(\)=>pageForeground\(\)&&nativeForeground\.current&&!openingOperation\.current&&!manualLock\.current&&!clearing\.current&&!transition\.current&&!creating\.current&&!setupOperation\.current&&localStorage\.getItem\(RESET_PENDING\)!=='1'\)\);/,'the page, the lock, a clear, a switch, a vault write and a pending reset each hold a try back');
 assert.match(native,/cancelSetup\(\);retry\.current\.cancel\(\);\s*clearResume\(\);clearTransientDocument\(\);/,'a pause or a lock drops the timer and the balance together');
 assert.match(native,/if\(!pageForeground\(\)\)\{\s*retry\.current\.cancel\(\);[^;]*?\n\s*if\(!manualLock\.current&&!liveShown\(\)\)void suspend\(\);/,'leaving the foreground drops it, and leaves a locked wallet at its lock screen');
 assert.match(native,/retry\.current\.cancel\(\);\s*\/\/ A wallet still waiting/,'and so does a press, before the opening it starts');
 assert.equal(native.match(/retry\.current\.cancel\(\)/g)?.length,4,'a pause, the foreground, an opening and a staged wallet');
 assert.match(native,/if\(handoff\.current\.promote\(view,current\)\)\{retry\.current\.shown\(\);/,'a wallet that reached the screen puts the ladder back');
 assert.match(native,/<NativeResumePresentation snapshot=\{frozen\.snapshot\} at=\{frozen\.at\}/,'the card names the time its own numbers are from');
 assert.doesNotMatch(native,/if\(!rejected\)return;clearResume\(\)/,'a start-up failure keeps the card, which is where its reason and press now stand');
 assert.match(native,/if\(selectedMode\.current!==undefined&&health\.status\.mode!==undefined&&health\.status\.mode!==selectedMode\.current\)clearResume\(\);/,'another connection takes it away; one that merely failed does not');
});

test('a press ends a start that hangs, once, and an opening behind a close says so',()=>{
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 assert.match(native,/else if\(!pressedOpening\.current\)void suspend\(\)\.catch\(\(\)=>\{\}\)\.then\(start\);/,'a second press would only throw the new client away');
 assert.match(native,/healthExpired\.current=false;pressedOpening\.current=fresh&&!options\?\.auto;/,'each opening says for itself whether a person began it');
 assert.match(native,/else if\(!fresh\)\{setBusy\(true\);setPhase\('Closing previous wallet operations'\);void running\.catch\(\(\)=>\{\}\)\.then\(start\);\}/,'an unlock opens after the opening its lock has ended');
 assert.match(native,/setPhase\(resume\|\|cleanup\.current\.busy\?'Closing previous wallet operations':nativePhase\(selectedMode\.current,'starting'\)\);\s*await cleanup\.current\.drain\(\);/);
});

test('a startup failure says what failed, and only a connection or the pool is opened again',()=>{
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.equal(NATIVE_POOL_RETRY_LINE,'The pool is not ready. Trying again.');
 assert.match(wallet,/if\(failure\)onStartupFailure\?\.\(failure,startupFailure\?'connection':poolError&&!wallet\?\.unchecked&&poolError===`Your saved notes: \$\{wallet\?\.repositoryError\}`\?'store':'pool'\);/,'notes the pool did not get to check are not a broken record');
 assert.match(native,/next\.onStartupFailure=\(message,kind\)=>\{/);
 assert.match(native,/if\(kind!=='store'\)retryLater\(\{connection:kind!=='pool'\}\);else setPhase\(nativePhase\(selectedMode\.current,'paused'\)\);/,'a record this device cannot read is not opened again on its own, and nothing claims it is');
 assert.equal(native.match(/next\.onStartupFailure\?\.\([^\n]*?,'connection'\)/g)?.length,2,'a changed connection and a status read that failed are both the connection');
 assert.match(native,/selectedMode\.current\?\?=await nativeNetwork\.hostMode\(\)\.catch\(\(cause:unknown\)=>\{throw nativeConnectionError\(/,'one failed host call at the start is a connection failure like any other');
 assert.match(native,/const closed=paused!==undefined&&attempt\.current===paused;if\(!closed&&\(active\.current!==current\|\|attempt\.current!==mine\)\)return;fail\(cause\);void pause\(\);if\(closed\)retryLater\(\);/,'a reload whose close failed asks for an opening; a failed flush does not');
});

test('an opening retires the wallet still waiting under it, and no try opens over one that is running',()=>{
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 assert.match(native,/if\(handoff\.current\.snapshot\.candidate\)void suspend\(\)\.catch\(fail\);/,'stage() throws on a candidate that nobody retired, and that error is never retried');
 assert.match(native,/!openingOperation\.current&&!manualLock\.current/,'a try never opens over an opening that is already running');
 assert.match(native,/if\(openingOperation\.current===ours\)openingOperation\.current=undefined;/,'and the latch an opening lets go of is its own, so a superseded one does not unlatch its successor');
 assert.match(native,/if\(candidate\)retry\.current\.cancel\(\);else retry\.current\.shown\(\);/,'a staged wallet drops the waiting try without putting the ladder back');
 assert.match(native,/if\(again\)retryLater\(\);/,'the catch of an opening arms once that opening has let go');
 assert.match(native,/if\(retry\.current\.wish\)retryLater\(\);/,'a switch that refused a try arms it when it releases');
 const handoff=createNativeViewHandoff<{id:number}>();
 handoff.stage({id:1},{awaitReady:true});
 assert.throws(()=>handoff.stage({id:2},{awaitReady:true}),/previous wallet candidate has not retired/);
 for(const view of handoff.retire(true))assert.equal(view.session.id,1);
 handoff.stage({id:2},{awaitReady:true});
});
