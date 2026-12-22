import assert from 'node:assert/strict';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import WalletSyncStatus from '../app/src/WalletSyncStatus.tsx';
import {pageBusyText} from '../app/src/shielded-page.ts';
import {WalletActionAnswer} from '../app/src/wallet-action-answer.tsx';
const PAGE_BUSY_NOTICE=pageBusyText(30_000);

test('the wallet does not stay in a sync state after its private account is ready',()=>{
 assert.equal(renderToStaticMarkup(createElement(WalletSyncStatus,{privateReady:true,arkReady:false,error:''})),'');
});

test('the card says syncing beside a working dot, and a failed read beside a stale one, with no button',()=>{
 const view=(o:{privateReady:boolean;error:string;retrying?:boolean})=>renderToStaticMarkup(createElement(WalletSyncStatus,o));
 assert.match(view({privateReady:false,error:''}),/<span class="stock-balance-state is-working">Syncing your private balance…<\/span>/);
 const failed=view({privateReady:true,error:'Indexer unavailable'});
 assert.match(failed,/<span class="stock-balance-state is-stale">Your balance may be out of date\.<\/span>/);
 assert.doesNotMatch(failed,/<button|Indexer unavailable|Recovering/);
 assert.match(view({privateReady:true,error:'Indexer unavailable',retrying:true}),/<span class="stock-balance-state is-working">Syncing your private balance…<\/span>/,'a retry in flight is work, not a stale balance');
});

test('a rate limit reads as the saved balance and a busy service, beside the stale dot',()=>{
 assert.equal(PAGE_BUSY_NOTICE,'Showing your saved balance. The wallet’s servers are busy; trying again within a minute.','a bound written once, not a countdown');
 const markup=renderToStaticMarkup(createElement(WalletSyncStatus,{privateReady:true,error:PAGE_BUSY_NOTICE}));
 assert.match(markup,/<span class="stock-balance-state is-stale">Showing your saved balance\. The wallet’s servers are busy; trying again within a minute\.<\/span>/);
 assert.doesNotMatch(markup,/<button/);
});

test('the dot is green in neither state: neutral ink that pulses while working, still amber when stale',()=>{
 const css=readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8');
 assert.ok(css.includes('.stock-page .stock-balance-state.is-working::before{background:var(--navy);box-shadow:0 0 0 4px rgba(16,53,84,.1);animation:native-tor-pulse 1.4s ease-in-out infinite}'));
 assert.ok(css.includes('.stock-page .stock-balance-state.is-stale::before{background:var(--or);box-shadow:0 0 0 4px rgba(184,134,43,.16)}'));
 assert.ok(css.includes('@media(prefers-reduced-motion:reduce){.stock-page .stock-balance-state.is-working::before{animation:none}}'));
 assert.ok(readFileSync(new URL('../app/src/main.tsx',import.meta.url),'utf8').includes("import './native-tor-health.css';"),'the pulse it reuses is loaded on every page');
});

test('a failed read is one notice: the wallet\'s sentence, one action in its own row, the raw text under Details',async()=>{
 const {ReadFailure}=await import('../app/src/WalletSyncStatus.tsx');
 const view=(o:{native:boolean;retrying:boolean;onRetry?:()=>void})=>renderToStaticMarkup(createElement(ReadFailure,{detail:'Failed to fetch UTXOs',...o}));
 assert.equal(view({native:false,retrying:false,onRetry(){}}),'<section class="stock-warning" role="alert"><strong>Can’t reach the wallet’s servers</strong><span>Your balance and activity may be out of date. The wallet tries again when your connection comes back.</span><p><button type="button" class="stock-ghost stock-mini">Try again</button></p><details><summary>Details</summary>Failed to fetch UTXOs</details></section>');
 assert.match(view({native:true,retrying:false,onRetry(){}}),/<span>Your balance and activity may be out of date\. Shielded is retrying automatically\.<\/span>/);
 assert.match(view({native:false,retrying:true,onRetry(){}}),/<button type="button" class="stock-ghost stock-mini" aria-disabled="true">Trying…<\/button>/,'not disabled, which would drop focus to the page');
 let pressed=0;const button=(node:any):any=>!node||typeof node!=='object'?undefined:node.type==='button'?node:[node.props?.children].flat(Infinity).map(button).find(Boolean);
 const press=(retrying:boolean)=>button(ReadFailure({native:false,detail:'x',retrying,onRetry:()=>{pressed++;}})).props.onClick();
 press(true);assert.equal(pressed,0,'a press while trying does nothing');press(false);assert.equal(pressed,1);
 assert.ok(readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8').includes(".then(error=>{if(mounted.current){setRetrying(false);setPullSyncError(error);}});}"),'the notice stays mounted under the focused button until the retry answers');
 assert.doesNotMatch(view({native:false,retrying:false}),/<button/,'no action while a payment holds the wallet open');
});

test('Home prints one notice for a failed read, wired to the one retry, and no separate red lines for it',()=>{
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.doesNotMatch(wallet,/\{ready&&(?:refreshError|startupError|pullSyncError)&&<p className="stock-blocked"/);
 assert.ok(wallet.includes('{readProblem&&<ReadFailure native={nativeHost} detail={readProblem} retrying={retrying} onRetry={readRetry}/>}'));
 assert.ok(wallet.includes("const readProblem=ready?[...new Set([startupError,refreshError,pullSyncError].filter(Boolean))].join(' '):'';"));
 assert.ok(wallet.includes('<WalletSyncStatus privateReady={synced} error={startupError||refreshError||pullSyncError||refreshBusy} retrying={retrying}/>'));
 assert.ok(wallet.includes("const readRetry=startupError||refreshFailed.current?(nativeHost||walletBusy?undefined:()=>{if(busyRef.current||handleBusy.current||actions.current?.busy)return;reload();}):()=>{const refresh=refreshRef.current;if(!refresh)return;setRetrying(true);void retryReads({sync:wallet&&pullSyncError?()=>wallet.syncIfMoved():undefined,refresh:()=>refresh.request(true)}).then(error=>{if(mounted.current){setRetrying(false);setPullSyncError(error);}});};"),'both hosts re-read where the browser did; where it reloads, native has no button and the header panel keeps the one Reconnect');
});

test('"Trying…" cannot stick: a reload never sets it, and a re-read sets it only when there is a read to await',()=>{
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8'),retry=/const readRetry=([^\n]*)/.exec(wallet)?.[1]??'';
 const [reloadBranch,reread]=retry.split('):()=>');
 assert.doesNotMatch(reloadBranch??'',/setRetrying/,'a native host can reconnect without remounting this view, so nothing would clear it');
 assert.match(reread??'',/^\{const refresh=refreshRef\.current;if\(!refresh\)return;setRetrying\(true\);/,'with nothing to redo, nothing is cleared either');
 assert.match(reread??'',/\.then\(error=>\{if\(mounted\.current\)\{setRetrying\(false\);setPullSyncError\(error\);\}\}\)/,'retryReads never rejects, so this always runs');
});

test('Activity says it is reading until history arrives, says quietly when a read failed or is paused, and only then is empty',async()=>{
 const {ActivityEmpty}=await import('../app/src/WalletSyncStatus.tsx');
 const view=(read:boolean,error:string)=>renderToStaticMarkup(createElement(ActivityEmpty,{read,error}));
 assert.match(view(false,''),/Reading your activity…/);assert.doesNotMatch(view(false,''),/No activity yet/);
 assert.equal(view(false,'Wallet indexer could not be reached. Wallet data may be out of date.'),'<p class="stock-muted" role="status">Activity couldn’t be loaded.</p>','the raw text and the retry belong to the notice above');
 assert.equal(view(false,PAGE_BUSY_NOTICE),'<p class="stock-muted" role="status">Activity loads when the wallet’s servers are free.</p>','a rate-limit wait is not a read in progress');
 assert.match(view(true,''),/No activity yet\./);
});

test('the wallet wires Activity to its first history read and gates the first-payment prompt on it',async()=>{
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes('setHistoryError(errors.history??\'\');if(data.history)setHistoryRead(true);'),'the unconditional call first, so it cannot read as a missing brace');
 assert.ok(wallet.includes('setNotice(undefined);setHistoryRead(false);setHistoryError(\'\');'),'a replaced wallet reads again');
 assert.ok(wallet.includes('const historyContent=(items:typeof historyItems)=>!rows.length?<ActivityEmpty read={historyRead} error={historyError}/>:<ul>{items}</ul>;'));
 assert.ok(wallet.includes('{historyRead&&!historyError&&!rows.length&&<button type="button" className="stock-primary"'),'no first-payment prompt over a failed or waiting read');
 assert.doesNotMatch(wallet,/'No activity yet\.'|synced&&!rows\.length/);
});

test('with no rows, a later failed history read wins over the empty state, and so does a busy wait',async()=>{
 const {ActivityEmpty}=await import('../app/src/WalletSyncStatus.tsx');
 const view=(read:boolean,error:string)=>renderToStaticMarkup(createElement(ActivityEmpty,{read,error}));
 const failed=view(true,'Wallet indexer could not be reached. Wallet data may be out of date.');
 assert.match(failed,/Activity couldn’t be loaded\./);assert.doesNotMatch(failed,/No activity yet|<button/);
 assert.match(view(true,PAGE_BUSY_NOTICE),/Activity loads when the wallet’s servers are free\./);assert.doesNotMatch(view(true,PAGE_BUSY_NOTICE),/No activity yet|<button/);
 assert.match(view(true,''),/No activity yet\./);
});

test('reading, empty and failed share one persistent status element',async()=>{
 const {ActivityEmpty}=await import('../app/src/WalletSyncStatus.tsx');
 const view=(read:boolean,error:string)=>renderToStaticMarkup(createElement(ActivityEmpty,{read,error}));
 assert.equal(view(false,''),'<p class="stock-muted" role="status">Reading your activity…</p>');
 assert.equal(view(true,''),'<p class="stock-muted" role="status">No activity yet.</p>','the same element, so the result is announced');
 assert.equal(view(false,'refused'),'<p class="stock-muted" role="status">Activity couldn’t be loaded.</p>');
});

test('nothing to renew is a dismissible note in the wallet\'s words, not a red line that stays until reload',()=>{
 let dismissed=0;
 const answer=WalletActionAnswer({action:'renew',reason:'nothing-due',onDismiss:()=>{dismissed++;}});
 assert.equal(renderToStaticMarkup(answer),'<section class="stock-warning" role="status"><span>Nothing changed: none of your sats needed renewing.</span><p><button type="button" class="stock-ghost stock-mini">Dismiss</button></p></section>');
 answer.props.children[1].props.children.props.onClick();
 assert.equal(dismissed,1);
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 const notice='<WalletActionAnswer action="renew" reason={renewNote.reason} onDismiss={event=>dismissSection(event.currentTarget,()=>setRenewNote(undefined))}/>';
 assert.ok(wallet.includes(`{ready&&(docked?!sheetOpen:tab==='home')&&renewNote?.place==='home'&&${notice}}`),'Home shows and dismisses its own renewal answer');
 assert.ok(wallet.includes(`{!receiveBlocked&&receiveMode==='arkade'&&renewNote?.place==='receive'&&${notice}}`),'Arkade Receive shows and dismisses its own renewal answer');
 assert.ok(wallet.includes('wallet.renew(started,reason=>{if(current())setRenewNote({place,reason});})'));
 assert.doesNotMatch(wallet,/Nothing needed renewing/);
});

test('a user reads "on-chain" with one spelling, hyphenated, everywhere in the app',async()=>{
 const {readdirSync}=await import('node:fs');
 const prose=/\b[Oo]nchain [a-z]|[a-z] onchain\b/;
 const found=readdirSync(new URL('../app/src/',import.meta.url)).filter(name=>/\.tsx?$/.test(name)).filter(name=>prose.test(readFileSync(new URL(`../app/src/${name}`,import.meta.url),'utf8')));
 assert.deepEqual(found,[]);
});

test('in a notice, two buttons in a row keep apart and Details is one control; the network note keeps its More',()=>{
 const glass=readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8');
 const rules=['.stock-page .stock-warning p>button+button{margin-left:8px}','.stock-page .stock-warning details summary{color:var(--or-ink)}',".stock-page .stock-warning details summary::after{content:'+';margin-left:8px;font-size:inherit}",".stock-page .stock-warning details[open] summary::after{content:'−'}"];
 for(const rule of rules)assert.ok(glass.includes(rule),rule);
 const opening=readFileSync(new URL('../app/src/wallet-onboarding.css',import.meta.url),'utf8');
 assert.ok(opening.includes(".wallet-onboarding-options>summary::after {content:'+';margin-left:8px;")&&opening.includes(".wallet-onboarding-options[open]>summary::after {content:'−'}"),'the same marker the opening screen\'s Details uses');
 assert.ok(glass.indexOf(rules[1]!)>glass.indexOf('.stock-page .stock-warning summary::after{color:var(--or-ink);text-decoration:none}'),'after the hint rule it overrides');
 assert.ok(readFileSync(new URL('../app/src/stock-wallet.css',import.meta.url),'utf8').includes(".stock-warning summary::after{content:'More';"),'the network note, whose summary is the notice\'s own, keeps its hint');
});
