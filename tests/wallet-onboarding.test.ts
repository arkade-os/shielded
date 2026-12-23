import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {Children,createElement,Fragment,isValidElement,useReducer,type ReactNode} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import type {WalletOnboardingProps} from '../app/src/WalletOnboarding.tsx';
import {NATIVE_FOREGROUND_HOLD,nativePhase} from '../app/src/native-open.ts';
import {sheets,walletSource} from './fixtures/styles.ts';

registerHooks({load:(url,context,next)=>url.endsWith('.css')?{format:'module',source:'export {}',shortCircuit:true}:next(url,context)});
const {default:WalletOnboarding}=await import('../app/src/WalletOnboarding.tsx');
const defaults:WalletOnboardingProps={transport:'browser',setup:true,busy:false,phase:'',error:'',phrase:'',onPhraseChange:()=>{},onCreate:()=>{},onRestore:()=>{},onReconnect:()=>{}};
const render=(props:Partial<WalletOnboardingProps>={})=>renderToStaticMarkup(createElement(WalletOnboarding,{...defaults,...props}));

test('browser onboarding offers explicit wallet setup without advertising embedded Tor',()=>{
 const html=render();
 assert.match(html,/>Create wallet<\/button>/);
 assert.match(html,/>I already have a wallet<\/button>/);
 assert.match(html,/Your keys stay in this browser/);
 assert.match(html,/Browser connection/);
 assert.match(html,/It does not start Tor/);
 assert.doesNotMatch(html,/Tor connected|Starting Tor|Wallet traffic uses Tor|native-tor-health/);
});

test('native onboarding retains checked Tor health and its network privacy limits',()=>{
 const html=render({transport:'tor',torHealth:{status:{phase:'ready',generation:1},check:'ok'}});
 assert.match(html,/Tor connected/);
 assert.match(html,/Wallet traffic uses Tor/);
 assert.match(html,/Repeated identifiers and timing can still reveal links/);
 assert.doesNotMatch(html,/Browser connection|It does not start Tor/);
});

test('transport-specific opening screens do not promise the browser a private route',()=>{
 const browser=render({setup:false,busy:true,phase:'Opening your wallet'}),native=render({transport:'tor',setup:false,busy:true,phase:'Connecting to Tor',torHealth:{status:{phase:'bootstrapping',generation:1,mode:'tor'},check:'idle'}});
 assert.match(browser,/>Opening your<\/span>/);
 assert.doesNotMatch(browser,/private route|Unlock and reconnect|Privately\./);
 assert.match(native,/private route/);
 assert.match(native,/before any wallet traffic leaves this device/);
 assert.match(render({setup:false}),/>Reload wallet<\/button>/);
});

test('direct and not-yet-known connections never claim a private route or Tor',()=>{
 const direct={status:{phase:'paused' as const,generation:2,mode:'direct' as const},check:'idle' as const};
 const copy=(html:string)=>[...html.matchAll(/<h1[\s\S]*?<\/h1>|<p class="wallet-onboarding-(?:description|phase)[^>]*>[\s\S]*?<\/p>/g)].map(match=>match[0]).join(' ').replace(/[^.>]*Tor is off[^.<]*\./g,'');
 for(const phase of ['starting','paused','reconnecting'] as const)for(const busy of [true,false]){
  const html=render({transport:'tor',setup:false,busy,phase:nativePhase('direct',phase),torHealth:direct});
  assert.ok(html.includes(`${nativePhase('direct',phase)}</p>`),phase);assert.doesNotMatch(copy(html),/private connection|private session|private route|Tor/,`${phase}, busy ${busy}`);
 }
 const cold=render({transport:'tor',setup:false,busy:true,phase:'Opening your wallet'});
 assert.match(cold,/<span>Opening<\/span><span>Shielded\.<\/span>/);
 assert.match(cold,/tabindex="0"><p>Your connection is still starting\.(?:<!-- -->)? Deposits into and withdrawals from the private pool are public\.<\/p>/);
 for(const html of [cold,render(),render({transport:'tor',torHealth:direct}),render({transport:'tor',torHealth:{status:{phase:'ready',generation:1,mode:'tor'},check:'ok'}})])assert.doesNotMatch(html,/tabindex="0"><p>(?:<!-- -->)?\s/,'no branch starts with a bare space');
 for(const html of [cold,render({transport:'tor',setup:false,busy:true,phase:'Opening Shielded'}),render({transport:'tor',setup:false,busy:false,phase:''})])assert.doesNotMatch(html,/Tor|private route|private connection/);
});

test('busy setup blocks both key creation and restore selection while errors stay readable',()=>{
 const html=render({busy:true,error:'Storage unavailable <retry>'});
 assert.equal([...html.matchAll(/<button[^>]*disabled=""/g)].length,2);
 assert.match(html,/role="alert">Storage unavailable &lt;retry&gt;/);
 assert.equal([...render().matchAll(/<button[^>]*disabled=""/g)].length,0);
});

test('multiple onboarding instances have distinct accessible titles and SVG definitions',()=>{
 const html=renderToStaticMarkup(createElement(Fragment,null,createElement(WalletOnboarding,defaults),createElement(WalletOnboarding,{...defaults,transport:'tor'})));
 const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(match=>match[1]);
 assert.equal(new Set(ids).size,ids.length);
 const titles=[...html.matchAll(/aria-labelledby="([^"]+)"/g)].map(match=>match[1]);
 assert.equal(titles.length,2);
 for(const title of titles)assert.ok(ids.includes(title));
});

test('a locked native wallet and failed setup connection keep reconnect available',()=>{
 const locked=render({transport:'tor',setup:false,busy:false,phase:'Private connection paused',torHealth:{status:{phase:'paused',generation:2},check:'idle'}});
 assert.match(locked,/<button[^>]*>(?:Unlock and reconnect)<\/button>/);
 assert.doesNotMatch(locked,/<button[^>]*disabled[^>]*>Unlock and reconnect/);
 const failed=render({transport:'tor',setup:true,busy:false,torHealth:{status:{phase:'error',generation:3},check:'idle'}});
 assert.match(failed,/<button[^>]*disabled[^>]*>Create wallet/);
 assert.match(failed,/<button[^>]*>Reconnect<\/button>/);
});

test('a host that still reports the background explains the wait and keeps reconnect live',()=>{
 const html=render({transport:'tor',setup:false,busy:false,phase:NATIVE_FOREGROUND_HOLD,torHealth:{status:{phase:'paused',generation:2,foreground:false},check:'idle'}});
 assert.match(html,/<p class="wallet-onboarding-phase" role="status">Shielded is waiting for Android to bring it back to the foreground\. Switch to another app and back to continue\.<\/p>/);
 assert.match(html,/<button[^>]*>Unlock and reconnect<\/button>/);
 assert.doesNotMatch(html,/<button[^>]*disabled[^>]*>Unlock and reconnect/);
 assert.doesNotMatch(html,/wallet-onboarding-spinner/,'a wait with a remedy is not a loading state');
});

test('the first screen offers its steps and phrase box before the connection is ready',()=>{
 const starting:Partial<WalletOnboardingProps>={transport:'tor',phase:'Connecting to Tor',torHealth:{status:{phase:'bootstrapping',generation:1},check:'idle'},passkey:{onCreate:()=>{},onRestore:()=>{}}};
 const html=render(starting);
 assert.match(html,/<button[^>]*disabled=""[^>]*>Create wallet<\/button>/,'creating a wallet still waits for the connection');
 assert.match(html,/<button class="wallet-onboarding-secondary" type="button" data-opens="restore">I already have a wallet<\/button>/);
 assert.match(html,/<button class="wallet-onboarding-text" type="button" data-opens="passkey">Use a passkey instead<\/button>/);
 assert.match(html,/wallet-onboarding-phase" role="status"><span class="wallet-onboarding-spinner"[^>]*><\/span>Connecting to Tor<\/p>/);
 assert.doesNotMatch(html,/>Reconnect<\/button>/,'nothing has failed yet');
 const restoring=flow(starting,['I already have a wallet']);
 assert.match(restoring,/<textarea[^>]+placeholder="Enter your recovery phrase"/);
 assert.doesNotMatch(restoring,/<textarea[^>]*disabled/);
 assert.match(render({...starting,error:'Tor bootstrap failed; retry to reconnect'}),/>Reconnect<\/button>/,'a failed start offers the retry');
});

test('a device lock that was refused can be answered while the connection is still starting',()=>{
 const starting:Partial<WalletOnboardingProps>={transport:'tor',phase:'Connecting to Tor',error:'The device lock was refused.',unlock:{label:'your device lock',onUnlock:()=>{},onUsePhrase:()=>{}},torHealth:{status:{phase:'bootstrapping',generation:1},check:'idle'}};
 const html=render(starting);
 assert.match(html,/<button class="wallet-onboarding-primary" type="button">Unlock<\/button>/,'the prompt now comes before the connection, so answering it cannot wait for one');
 assert.match(html,/<button class="wallet-onboarding-secondary" type="button">Use recovery phrase instead<\/button>/);
 assert.match(render({...starting,busy:true}),/<button[^>]*disabled=""[^>]*>Unlocking…<\/button>/,'a wallet operation still holds it');
 assert.doesNotMatch(html,/>Reconnect<\/button>/,'the connection has not failed, and a new one would throw this start away');
 assert.match(render({...starting,torHealth:{status:{phase:'error',generation:1},check:'idle'}}),/>Reconnect<\/button>/);
});

test('a recovery phrase being typed survives an automatic opening',()=>{
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 assert.match(native,/noWallet\.current=value===null&&lost===undefined;/,'the last vault answer is remembered, and a lost key is not "no wallet"');
 assert.match(native,/setSetup\(!resume&&noWallet\.current\);/,'so the phrase box is not taken out of the page and put back at every try');
 assert.match(native,/setBusy\(!resume&&!noWallet\.current\);/,'nor disabled while the vault is read again, which loses the keys pressed then');
 const typing=flow({transport:'tor',phase:'Starting your private connection',busy:false,torHealth:{status:{phase:'bootstrapping',generation:1},check:'idle'}},['I already have a wallet']);
 assert.doesNotMatch(typing,/<textarea[^>]*disabled/,'an opening that is not busy leaves the box usable');
});

test('a wallet that was just made is not opened as if the vault were still empty',()=>{
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 assert.equal(native.match(/noWallet\.current=false;setupOperation\.current=undefined;setSaving\(false\);setPhrase\(''\);await open\(\);/g)?.length,2,'both ways the setup flow ends forget the empty vault, so the new wallet opens busy and without the form');
 assert.match(native,/else if\(!resume&&value!==null\)\{setSetup\(false\);setBusy\(true\);/,'and a vault that answers with a wallet puts the opening back to work, whatever the memory said when it started');
});

test('native setup waits for a ready connection even when vault work is idle',()=>{
 const html=render({transport:'tor',phase:'Connecting to Tor',torHealth:{status:{phase:'bootstrapping',generation:1},check:'idle'}});
 assert.equal([...html.matchAll(/<button[^>]*disabled=""/g)].length,1,'only making the wallet waits for the connection');
 assert.match(html,/class="wallet-onboarding-phase" role="status"/);
 assert.match(html,/Connecting to Tor/);
});

test('ready direct native setup enables creation with an honest privacy warning',()=>{
 const html=render({transport:'tor',torHealth:{status:{phase:'ready',generation:2,mode:'direct'},check:'ok'},onToggleTor:()=>{}});
 assert.equal([...html.matchAll(/<button[^>]*disabled=""/g)].length,0);
 assert.match(html,/Your keys stay with you/);
 assert.match(html,/Tor off · Direct connection/);
 assert.match(html,/IP address and DNS lookups are exposed/);
 assert.match(html,/no Tor circuit isolation/);
 assert.match(html,/role="switch" aria-checked="false"/);
 assert.doesNotMatch(html,/Wallet traffic uses Tor|Your wallet connects through Tor|Separate Tor scopes/);
});

const collect=(node:ReactNode,found:Record<string,()=>void>={})=>{
 Children.forEach(node,child=>{
  if(!isValidElement<{children?:ReactNode;onClick?:()=>void}>(child))return;
  if(child.type==='button'&&typeof child.props.children==='string'&&child.props.onClick)found[child.props.children]=child.props.onClick;
  collect(child.props.children,found);
 });
 return found;
};
const buttons=(props:Partial<WalletOnboardingProps>)=>{
 let found:Record<string,()=>void>={};
 function Capture(){const view=WalletOnboarding({...defaults,...props});found=collect(view);return view;}
 renderToStaticMarkup(createElement(Capture));return found;
};
const flow=(props:Partial<WalletOnboardingProps>,clicks:string[])=>{
 let step=0;
 function Capture(){const view=WalletOnboarding({...defaults,...props}),label=clicks[step];if(label!==undefined){const click=collect(view)[label];assert.ok(click,label);step++;click();}return view;}
 return renderToStaticMarkup(createElement(Capture));
};

test('a native wallet whose vault lost its key offers Try again, restore and erase, and never Create',()=>{
 let retried=0,erased=0;
 const lost={detail:'The native wallet secret is unavailable. Keep the app data and restore access to its vault.',onErase:()=>{erased++;}};
 const props:Partial<WalletOnboardingProps>={transport:'tor',torHealth:{status:{phase:'ready',generation:1,mode:'tor'},check:'ok'},lost,onReconnect:()=>{retried++;},passkey:{onCreate:()=>{},onRestore:()=>{}}};
 const html=render(props);
 assert.ok(html.includes('This device no longer holds your wallet’s key. Try again, or restore the wallet with your recovery phrase.'));assert.ok(html.includes(lost.detail));
 assert.match(html,/>Try again<\/button><button[^>]*>Restore with recovery phrase<\/button><button[^>]*>Erase this device’s wallet data<\/button>/);
 assert.doesNotMatch(html,/Create wallet|Use a passkey instead|Create with a passkey|I already have a wallet|<textarea/);
 buttons(props)['Try again']!();assert.equal(retried,1);
 const restoring=flow(props,['Restore with recovery phrase']);
 assert.ok(restoring.includes('This replaces the missing wallet on this device. If this is the wallet’s recovery phrase, it restores your balance. Lightning or Bitcoin payments still in progress on this device may need the old data.'));assert.doesNotMatch(restoring,/<textarea/);
 assert.match(flow(props,['Restore with recovery phrase','Enter recovery phrase']),/<textarea[^>]*placeholder="Enter your recovery phrase"[\s\S]*>Restore wallet<\/button>/);
 const erasing=flow(props,['Erase this device’s wallet data']);
 assert.ok(erasing.includes('Without the recovery phrase this wallet cannot be recovered, and Lightning or Bitcoin payments still in progress on this device are lost.'));
 assert.match(erasing,/<button class="wallet-onboarding-primary" type="button" autofocus="">Keep wallet data<\/button>/,'a second Enter keeps the data');
 assert.match(flow(props,['Erase this device’s wallet data','Keep wallet data']),/>Try again<\/button>/);assert.equal(erased,0);
 flow(props,['Erase this device’s wallet data','Erase wallet data']);assert.equal(erased,1);assert.equal(retried,1);
 const refused='Wait for the current wallet operation to finish before clearing it.';
 const after=flow({...props,error:refused},['Erase this device’s wallet data','Erase wallet data']);
 assert.ok(after.includes(`role="alert">${refused}</p>`));assert.match(after,/>Try again<\/button>/,'an erase that did not run returns to the lost view with its reason');
});

test('a vault that still holds a secret beside an unsettled setup record keeps its message and offers only the retry',()=>{
 for(const error of ['The vault secret does not match the pending setup. Keep the app data.','The native setup record is invalid. Keep the app data.','Invalid native wallet secret.']){
  const html=render({transport:'tor',setup:false,busy:false,error,torHealth:{status:{phase:'ready',generation:1,mode:'tor'},check:'ok'}});
  assert.ok(html.includes(`role="alert">${error}</p>`),error);assert.match(html,/>Unlock and reconnect<\/button>/);
  assert.doesNotMatch(html,/Restore with recovery phrase|Erase|I already have a wallet|Create wallet|<textarea|no longer holds your wallet/,error);
 }
});

test('the first screen asks one thing: create, or I already have a wallet, with passkeys one text button away',()=>{
 const passkey={onCreate:()=>{},onRestore:()=>{}};
 const actions=/<div class="wallet-onboarding-actions">([\s\S]*?)<\/div><\/section>/.exec(render({passkey}))?.[1]??'';
 assert.deepEqual([...actions.matchAll(/<button class="([^"]+)"[^>]*>([^<]+)/g)].map(m=>[m[1],m[2]]),[['wallet-onboarding-primary','Create wallet'],['wallet-onboarding-secondary','I already have a wallet'],['wallet-onboarding-text','Use a passkey instead']]);
 assert.match(actions,/>Use a passkey instead<\/button><span class="wallet-onboarding-beta">Beta<\/span>/);
 assert.doesNotMatch(actions,/<input|<label|Create with a passkey|Restore with a passkey|Anyone who can use/,'nothing else on the first screen');
 assert.doesNotMatch(render(),/passkey|Beta/i,'no passkey controls where the browser cannot use them');
 assert.equal([...render({passkey,busy:true}).matchAll(/<button[^>]*disabled=""/g)].length,3);
 assert.match(flow({passkey},['Use a passkey instead']),/>Create with a passkey<\/button>/);
});

test('native onboarding offers its supported native passkeys',()=>{
 const html=render({transport:'tor',torHealth:{status:{phase:'ready',generation:1},check:'ok'},passkey:{onCreate:()=>{},onRestore:()=>{}}});
 assert.match(html,/>Use a passkey instead<\/button>/);
 assert.match(render({transport:'tor',passkeyUnavailable:'Apple signing and associated domain are required.'}),/Apple signing and associated domain are required/);
});

test('an interrupted setup offers only its existing passkey or matching recovery phrase',()=>{
 const html=render({transport:'tor',pendingSetup:true,torHealth:{status:{phase:'ready',generation:1},check:'ok'},passkey:{onCreate:()=>{},onRestore:()=>{}}});
 assert.match(html,/>Finish passkey setup<\/button>/);assert.match(html,/>Finish with recovery phrase<\/button>/);
 assert.doesNotMatch(html,/>Create wallet<\/button>|>Create with a passkey<\/button>|24-word recovery phrase/);
});

test('native transport changes disable creation, restore and the Tor switch',()=>{
 const html=render({transport:'tor',transportBusy:true,torHealth:{status:{phase:'ready',generation:2},check:'ok'},onToggleTor:()=>{}});
 assert.equal([...html.matchAll(/<button[^>]*disabled=""/g)].length,3);
 assert.match(html,/role="switch" aria-checked="true" disabled=""/);
});

test('a wallet that cannot open offers its recovery phrase, and only then',()=>{
 let shown=0;const onShowPhrase=()=>{shown++;};
 const failed=render({setup:false,error:'The pool is not ready.',onShowPhrase});
 assert.match(failed,/<button class="wallet-onboarding-text" type="button" data-show-phrase="">Show recovery phrase<\/button>/);
 assert.match(render({setup:false,opening:true,busy:true,error:'Pool unreachable',onShowPhrase}),/>Show recovery phrase</);
 assert.doesNotMatch(render({setup:true,onShowPhrase}),/Show recovery phrase/,'setup: no secret here');
 assert.doesNotMatch(render({setup:true,onShowPhrase,unlock:{label:'k',onUnlock:()=>{},onUsePhrase:()=>{}}}),/Show recovery phrase/,'unlock');
 assert.doesNotMatch(render({transport:'tor',setup:true,onShowPhrase,lost:{detail:'gone',onErase:()=>{}}}),/Show recovery phrase/,'lost vault');
 assert.doesNotMatch(render({setup:false,error:'x'}),/Show recovery phrase/,'only where the wallet offers it');
 buttons({setup:false,error:'x',onShowPhrase})['Show recovery phrase']!();assert.equal(shown,1);
});

test('the passkey step says what the passkey is, asks for Options before the button, and goes Back (G-06)',()=>{
 const created:number[]=[];const passkey={onCreate:(words:number)=>{created.push(words);},onRestore:()=>{}};
 const html=flow({passkey},['Use a passkey instead']);
 assert.match(html,/<h1 id="[^"]+" tabindex="-1"><span>Create with a passkey<\/span><\/h1>/);
 const warning=/<p id="([^"]+)" class="wallet-onboarding-description">Your passkey becomes the key to this wallet\. Anyone who can use it, including through the account it syncs with, can spend from this wallet\.<\/p>/.exec(html);
 assert.ok(warning,'the warning sentence');
 assert.ok(html.includes('<p class="wallet-onboarding-description">You will be asked for it twice: once to create it, once to check it works.</p>'));
 assert.match(html,new RegExp(`<button class="wallet-onboarding-primary" type="button" aria-describedby="${warning![1]}">Create with a passkey</button>`));
 assert.match(html,/<details class="wallet-onboarding-options"><summary>Options<\/summary><label><input type="checkbox"\/>24-word recovery phrase instead of 12<\/label><\/details>/,'collapsed');
 assert.ok(html.indexOf('<details class="wallet-onboarding-options">')<html.indexOf('>Create with a passkey</button>'),'the option comes first in reading and tab order');
 assert.match(html,/>Back<\/button>/);assert.doesNotMatch(html,/wallet-onboarding-art|Use a passkey instead/);
 flow({passkey},['Use a passkey instead','Create with a passkey']);assert.deepEqual(created,[12]);
 assert.ok(readFileSync(new URL('../app/src/WalletOnboarding.tsx',import.meta.url),'utf8').includes('{(restore||choosing)&&<button className="wallet-onboarding-back" type="button" disabled={busy||transportBusy} onClick={()=>{setRestoring(false);setPasskeyStep(false);}}>'),'Back leaves either step for the first screen');
 assert.match(sheets(),/\.wallet-onboarding-options label \{[^}]*min-height:24px/);
});

test('the restore step takes the phrase, or a passkey where passkeys work',()=>{
 let restored=0;const passkey={onCreate:()=>{},onRestore:()=>{restored++;}};
 const html=flow({passkey},['I already have a wallet']);
 assert.match(html,/<textarea[^>]*placeholder="Enter your recovery phrase"[\s\S]*>Restore wallet<\/button><button class="wallet-onboarding-secondary" type="button">Restore with a passkey<\/button><\/form>/);
 flow({passkey},['I already have a wallet','Restore with a passkey']);assert.equal(restored,1);
 assert.doesNotMatch(flow({},['I already have a wallet']),/Restore with a passkey/);
 assert.doesNotMatch(flow({passkey},['Use a passkey instead']),/Restore with a passkey/,'the passkey step only creates');
});

test('a cancelled second passkey prompt asks for the passkey once more, or a fresh start (G-03)',()=>{
 let confirmed=0,restarted=0;const confirm={onConfirm:()=>{confirmed++;},onStartOver:()=>{restarted++;}},passkey={onCreate:()=>{},onRestore:()=>{}};
 const html=flow({passkey,confirm},[]);
 assert.match(html,/role="status">Use your passkey once more to finish\.<\/p>[\s\S]*<button class="wallet-onboarding-primary" type="button">Confirm passkey<\/button><button class="wallet-onboarding-secondary" type="button">Start over<\/button>/);
 assert.doesNotMatch(html,/>Create with a passkey<\/button>|Create wallet/);
 flow({passkey,confirm},['Confirm passkey']);flow({passkey,confirm},['Start over']);
 assert.equal(confirmed,1);assert.equal(restarted,1);
 assert.match(flow({passkey,confirm,busy:true},[]),/disabled="">Waiting for your passkey…<\/button>/);
});

test('the first screen fits 360x640 and Options shows that it opens',()=>{
 const css=sheets();
 assert.match(css,/@media\(max-height:720px\) and \(max-width:799px\) \{[^@]*\.wallet-onboarding-passkey-entry \{margin-top:-6px\}/,'measured: 4px over at 360x640 without it');
 assert.match(css,/\.wallet-onboarding-options>summary::after \{content:'\+'/);
});

test('the lost, erase and replace views name themselves, and each shrinks the shield by what it measured to need',()=>{
 const lost:Partial<WalletOnboardingProps>={transport:'tor',torHealth:{status:{phase:'ready',generation:1,mode:'tor'},check:'ok'},lost:{detail:'gone',onErase:()=>{}}},unlock={unlock:{label:'k',onUnlock:()=>{},onUsePhrase:()=>{}}};
 const view=(html:string)=>/^<div class="wallet-onboarding[^"]*"(?: data-view="([^"]+)")?>/.exec(html)?.[1];
 assert.deepEqual([view(render(lost)),view(flow(lost,['Erase this device’s wallet data'])),view(flow(lost,['Restore with recovery phrase'])),view(render(unlock)),view(flow(unlock,['Use recovery phrase instead'])),view(render())],['lost','erase','replace','unlock','replace',undefined]);
 const css=sheets();
 for(const [selector,need] of [['[data-view=replace]',605],['[data-view=replace]:has(.native-tor-health)',643],['[data-view=lost]',649],['[data-view=erase]',667],[':has(.native-tor-health):has(.wallet-onboarding-passkey-entry)',575]] as const)for(const unit of ['vh','dvh'])assert.ok(css.includes(`.wallet-onboarding${selector} {--onboarding-hero:clamp(96px,calc(100${unit} - ${need}px),clamp(210px,34vh,290px))}`),`${selector} ${unit}`);
});

test('the phrase form reached from an unlock or a lost vault offers no passkey restore beside the wallet already here',()=>{
 const passkey={onCreate:()=>{},onRestore:()=>{}};
 const unlocked=flow({passkey,unlock:{label:'k',onUnlock:()=>{},onUsePhrase:()=>{}}},['Use recovery phrase instead','Enter recovery phrase']);
 assert.match(unlocked,/<textarea/);assert.doesNotMatch(unlocked,/Restore with a passkey/);
 const lost=flow({passkey,transport:'tor',torHealth:{status:{phase:'ready',generation:1,mode:'tor'},check:'ok'},lost:{detail:'gone',onErase:()=>{}}},['Restore with recovery phrase','Enter recovery phrase']);
 assert.match(lost,/<textarea/);assert.doesNotMatch(lost,/Restore with a passkey/);
});

test('a waiting passkey restore says so, and a later phrase submit reads Restoring wallet',()=>{
 const live:Partial<WalletOnboardingProps>={phrase:'abandon',passkey:{onCreate:()=>{},onRestore:()=>{live.busy=true;}},onRestore:()=>{live.busy=true;}};
 const find=(node:ReactNode,type:string):{props:Record<string,(...a:unknown[])=>void>}|undefined=>{let hit:{props:Record<string,(...a:unknown[])=>void>}|undefined;Children.forEach(node,child=>{if(hit||!isValidElement<{children?:ReactNode}>(child))return;if(child.type===type)hit=child as unknown as typeof hit;else hit=find(child.props.children,type);});return hit;};
 const labels=(node:ReactNode,found:string[]=[])=>{Children.forEach(node,child=>{if(!isValidElement<{children?:ReactNode}>(child))return;if(child.type==='button'&&typeof child.props.children==='string')found.push(child.props.children);else labels(child.props.children,found);});return found;};
 const seen:string[][]=[];
 const steps:((view:ReactNode)=>void)[]=[
  view=>collect(view)['I already have a wallet']!(),
  view=>collect(view)['Restore with a passkey']!(),
  view=>{seen.push(labels(view));live.busy=false;},
  view=>find(view,'form')!.props.onSubmit!({preventDefault(){}}),
  view=>{seen.push(labels(view));},
 ];
 let step=0;
 function Capture(){const [,bump]=useReducer((n:number)=>n+1,0);const view=WalletOnboarding({...defaults,...live});const next=steps[step++];if(next){next(view);bump();}return view;}
 renderToStaticMarkup(createElement(Capture));
 assert.equal(step,steps.length+1,'every step ran');
 assert.deepEqual(seen[0]!.slice(-2),['Restore wallet','Waiting for your passkey…'],'the phrase button does not claim the passkey restore');
 assert.deepEqual(seen[1]!.slice(-2),['Restoring wallet…','Restore with a passkey'],'a phrase submit after a passkey attempt reads as a restore');
});

test('a step change takes focus to the step heading (the restore step to its phrase field), and Back returns it to the control that opened the step',()=>{
 const source=readFileSync(new URL('../app/src/WalletOnboarding.tsx',import.meta.url),'utf8');
 assert.ok(source.includes('<h1 ref={heading} id={titleId} tabIndex={-1}>'));
 assert.ok(source.includes("useEffect(()=>{const was=from.current;from.current=step;if(step==='passkey'||step==='confirm')heading.current?.focus();else if(step==='start'&&was!=='start')(stage.current?.querySelector<HTMLElement>(`[data-opens=\"${was}\"]`)??heading.current)?.focus();},[step]);"));
 const html=render({passkey:{onCreate:()=>{},onRestore:()=>{}}});
 assert.match(html,/data-opens="restore"[^>]*>I already have a wallet</);assert.match(html,/data-opens="passkey"[^>]*>Use a passkey instead</);
 const restore=flow({},['I already have a wallet']),described=/<p id="([^"]+)" class="wallet-onboarding-description">Your recovery phrase brings your wallet back to this device\.<\/p>/.exec(restore);
 assert.match(restore,/<textarea[^>]*autofocus=""/,'the restore step exists to type the phrase');
 assert.ok(described,'the step description has an id');assert.match(restore,new RegExp(`<textarea[^>]*aria-describedby="${described![1]} [^"]+"`),'and the field is described by it');
 assert.match(sheets(),/\.wallet-onboarding-content h1:focus \{outline:none\}/);
});

const LEFT_OVER='The passkey you just made is not used by a wallet. You can delete it where your passkeys are kept.';
test('the confirm view is one screen: the passkey heading, its sentence, two buttons and no Back (G-03)',()=>{
 const html=render({passkey:{onCreate:()=>{},onRestore:()=>{}},confirm:{onConfirm:()=>{},onStartOver:()=>{}}});
 assert.match(html,/<h1 id="[^"]+" tabindex="-1"><span>Create with a passkey<\/span><\/h1><p class="wallet-onboarding-description" role="status">Use your passkey once more to finish\.<\/p>/);
 assert.match(html,/<div class="wallet-onboarding-actions"><button class="wallet-onboarding-primary" type="button">Confirm passkey<\/button><button class="wallet-onboarding-secondary" type="button">Start over<\/button><\/div>/);
 assert.doesNotMatch(html,/wallet-onboarding-back|wallet-onboarding-art|Your bitcoin|Anyone who can use it/);
});

test('Start over says the passkey just made is unused, until the next action',()=>{
 const live:Partial<WalletOnboardingProps>={passkey:{onCreate:()=>{},onRestore:()=>{}},confirm:{onConfirm:()=>{},onStartOver:()=>{live.confirm=undefined;}}};
 const drive=(clicks:string[])=>{let step=0;const seen:string[]=[];
  function Capture(){const [,bump]=useReducer((n:number)=>n+1,0);const view=WalletOnboarding({...defaults,...live});const label=clicks[step++];if(label){collect(view)[label]!();bump();}return view;}
  const html=renderToStaticMarkup(createElement(Capture));seen.push(html);assert.equal(step,clicks.length+1);return html;};
 const after=drive(['Start over']);
 assert.ok(after.includes(`<p class="wallet-onboarding-description" role="status">${LEFT_OVER}</p>`));assert.match(after,/>Create wallet<\/button>/);
 live.confirm={onConfirm:()=>{},onStartOver:()=>{live.confirm=undefined;}};
 for(const next of ['Create wallet','I already have a wallet','Use a passkey instead']){
  live.confirm={onConfirm:()=>{},onStartOver:()=>{live.confirm=undefined;}};
  assert.ok(!drive(['Start over',next]).includes(LEFT_OVER),next);
 }
});

test('an opening that waits says why beside a still indicator, keeps the raw text under Details, and offers no button it would disable',()=>{
 const html=render({setup:false,opening:true,busy:true,stalled:true,phase:'Can’t reach the wallet’s servers. The wallet keeps trying, at most about a minute apart.',error:'The pool did not answer (network error).'});
 assert.match(html,/<p class="wallet-onboarding-phase wallet-onboarding-opening-phase" role="status" aria-live="polite"><span class="wallet-onboarding-spinner is-still" aria-hidden="true"><\/span><span>Can’t reach the wallet’s servers\. The wallet keeps trying, at most about a minute apart\.<\/span><\/p>/);
 assert.match(html,/<details class="wallet-onboarding-options"><summary>Details<\/summary>The pool did not answer \(network error\)\.<\/details>/);
 assert.doesNotMatch(html,/wallet-onboarding-error|<button[^>]*disabled[^>]*>|Please wait/);
 assert.doesNotMatch(render({setup:false,opening:true,busy:true,phase:'Reading private pool history'}),/is-still/,'work in progress keeps its spinner');
 assert.ok(sheets().includes('.wallet-onboarding-spinner.is-still {animation:none}'));
});

test('a busy button names its action instead of "Please wait…"',()=>{
 assert.match(render({setup:false,opening:true,busy:true,error:'Tor stopped'}),/<button class="wallet-onboarding-primary" type="button" disabled="">Opening…<\/button>/);
 assert.match(render({transport:'tor',setup:false,busy:true}),/>Reconnecting…<\/button>/);
 assert.match(render({setup:false,busy:true}),/>Opening…<\/button>/);
 assert.match(render({transport:'tor',setup:true,busy:true,lost:{detail:'gone',onErase(){}}}),/>Opening…<\/button>/);
 assert.doesNotMatch(readFileSync(new URL('../app/src/WalletOnboarding.tsx',import.meta.url),'utf8'),/Please wait/);
});

test('replacing a locked or missing wallet promises what the phrase restores, not that every fund is safe',()=>{
 const html=render({unlock:{label:'Shielded wallet',onUnlock(){},onUsePhrase(){}}});
 assert.doesNotMatch(readFileSync(new URL('../app/src/WalletOnboarding.tsx',import.meta.url),'utf8'),/Your funds are safe/);
 assert.ok(readFileSync(new URL('../app/src/WalletOnboarding.tsx',import.meta.url),'utf8').includes('{`This replaces the ${unlock?\'locked\':\'missing\'} wallet on this device. If this is the wallet’s recovery phrase, it restores your balance. Lightning or Bitcoin payments still in progress on this device may need the old data.`}'));
 assert.match(html,/Use recovery phrase instead/);
});

test('"A wallet already exists in this browser. Reload to open it." comes with Reload, in a row of its own',async()=>{
 const {WALLET_EXISTS}=await import('../app/src/shielded-page.ts');
 const html=render({error:WALLET_EXISTS,onReload(){}});
 assert.match(html,/<p id="[^"]*" class="wallet-onboarding-error" role="alert">A wallet already exists in this browser\. Reload to open it\.<\/p><div class="wallet-onboarding-actions"><button class="wallet-onboarding-secondary" type="button">Reload<\/button><\/div>/);
 assert.doesNotMatch(render({error:WALLET_EXISTS}),/>Reload<\/button>/);
 assert.ok(walletSource().includes('onReload={restoreError.startsWith(WALLET_EXISTS)?reload:undefined}'),'the suffixed passkey variant too');
});

test('the restore warning and an unfinished setup speak of payments in progress, not swaps or vault storage',()=>{
 const source=readFileSync(new URL('../app/src/WalletOnboarding.tsx',import.meta.url),'utf8');
 assert.ok(source.includes('>If a Lightning or Bitcoin payment is still in progress, keep the data on the device that started it: the phrase alone can’t finish it.</p>'));
 assert.ok(render({pendingSetup:true}).includes('A wallet setup isn’t finished. Finish it with the same passkey or recovery phrase.'));
});

test('a tester whose wallet never opens can copy the connection log from the opening screen',()=>{
 const html=render({transport:'tor',setup:false,error:'Tor bootstrap timed out; retry to reconnect.',torHealth:{status:{phase:'error',generation:1},check:'idle'},onCopyDiagnostics:()=>{}});
 assert.match(html,/>Copy diagnostics</,'the case the log was built for is the one that cannot connect');
 assert.doesNotMatch(render({transport:'tor',setup:false,torHealth:{status:{phase:'error',generation:1},check:'idle'}}),/>Copy diagnostics</);
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 assert.match(native,/<WalletOnboarding [^\n]*onCopyDiagnostics=\{copyDiagnostics\}/,'and the native wallet hands it the same copy as its own controls');
});
