import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {Children,createElement,isValidElement,type ReactNode} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import WalletSettings from '../app/src/WalletSettings.tsx';
import {earlyPhraseOffered} from '../app/src/shielded-page.ts';
import {WalletBackupCard,WalletPhrase,WalletPhraseCheck,WalletPhrasePanel,WalletSecurityMenu,checkPositions,wordBackupOffered,wrongAnswers} from '../app/src/WalletSecurityMenu.tsx';

const PHRASE='abandon ability able about above absent absorb abstract absurd abuse access accident';
const panel=(props:Partial<Parameters<typeof WalletPhrasePanel>[0]>={})=>renderToStaticMarkup(createElement(WalletPhrasePanel,{words:12,secret:true,reveal:false,phrase:PHRASE,error:'',created:0,onReveal:()=>{},onHide:()=>{},...props}));
const page=()=>readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
const collect=(node:ReactNode,found:Record<string,()=>void>={})=>{
 Children.forEach(node,child=>{
  if(!isValidElement<{children?:ReactNode;onClick?:()=>void}>(child))return;
  if(child.type==='button'&&typeof child.props.children==='string'&&child.props.onClick)found[child.props.children]=child.props.onClick;
  collect(child.props.children,found);
 });
 return found;
};
// Clicks run during render, so each one drives the component's own state into the next render.
const flow=<P,>(component:(props:P)=>ReactNode,props:P,clicks:string[])=>{
 let step=0;
 function Capture(){const view=component(props),label=clicks[step];if(label!==undefined){const click=collect(view)[label];assert.ok(click,label);step++;click();}return view;}
 return renderToStaticMarkup(createElement(Capture));
};

test('the recovery phrase is covered until revealed: a warning and one button, no words in the page',()=>{
 const html=panel();
 assert.match(html,/<p>Make sure no one can see your screen\.<\/p><button type="button" class="stock-ghost">Reveal recovery phrase<\/button>/);
 assert.doesNotMatch(html,/<ol|<li|abandon/);
 assert.equal(html.match(/<button/g)?.length,1);
});

test('revealed, the numbered words show with a Hide button',()=>{
 const html=panel({reveal:true});
 assert.equal(html.match(/<li>/g)?.length,12);
 assert.match(html,/<button type="button" class="stock-ghost">Hide<\/button>/);
 assert.doesNotMatch(html,/Reveal recovery phrase|Make sure no one/);
});

test('copying is a second, explicit choice that states the clipboard risk',()=>{
 const shown=flow(WalletPhrase,{phrase:PHRASE,onHide:()=>{}},[]);
 assert.doesNotMatch(shown,/Copy to clipboard|Copy recovery phrase/,'no copy button beside the words');
 assert.match(shown,/<button type="button" class="stock-textlink">Copy instead<\/button>/);
 const asking=flow(WalletPhrase,{phrase:PHRASE,onHide:()=>{}},['Copy instead']);
 assert.match(asking,/<p class="stock-muted">Other apps on this device can read the clipboard\. Paste it somewhere safe, then copy something else\.<\/p><button type="button" class="stock-ghost stock-mini">Copy recovery phrase<\/button>/);
 assert.match(asking,/<button type="button" class="stock-ghost stock-mini">Cancel<\/button>/);
 assert.doesNotMatch(asking,/>Copy instead</);
 const back=flow(WalletPhrase,{phrase:PHRASE,onHide:()=>{}},['Copy instead','Cancel']);
 assert.doesNotMatch(back,/Copy recovery phrase|Other apps/);assert.match(back,/>Copy instead</);
});

test('the check picks three distinct positions from the random source, shown in ascending order',()=>{
 assert.deepEqual(checkPositions(12,()=>0),[1,2,3]);
 const draws=[.99,.5,0];assert.deepEqual(checkPositions(24,()=>draws.shift()!),[3,13,24]);
 for(let run=0;run<200;run++){
  const picked=checkPositions(24);
  assert.equal(new Set(picked).size,3);assert.deepEqual(picked,[...picked].sort((a,b)=>a-b));
  assert.ok(picked.every(p=>Number.isInteger(p)&&p>=1&&p<=24),String(picked));
 }
});

test('answers are trimmed and lowercased, and the wrong ones are named by field',()=>{
 assert.deepEqual(wrongAnswers(PHRASE,[1,5,12],[' Abandon ','above','ACCIDENT']),[]);
 assert.deepEqual(wrongAnswers(PHRASE,[1,5,12],['abandon','absent','']),[1,2]);
});

test('the check never shows the words beside its answer fields, and its inputs keep words out of keyboards',()=>{
 const html=flow(WalletPhrase,{phrase:PHRASE,onHide:()=>{},onSaved:()=>{}},['I\'ve written it down']);
 assert.doesNotMatch(html,/<ol|<li|abandon|accident/);
 const inputs=html.match(/<input[^>]*>/g)??[];
 assert.equal(inputs.length,3);
 for(const input of inputs)for(const attr of ['autoComplete="off"','autoCapitalize="none"','spellCheck="false"'])assert.ok(input.toLowerCase().includes(attr.toLowerCase()),`${attr} in ${input}`);
 const labels=[...html.matchAll(/Word (?:<!-- -->)?(\d+)/g)].map(m=>Number(m[1]));
 assert.equal(labels.length,3);assert.deepEqual(labels,[...labels].sort((a,b)=>a-b));
 assert.doesNotMatch(html,/Show the phrase again|role="alert"/,'nothing is wrong yet');
 assert.doesNotMatch(flow(WalletPhrase,{phrase:PHRASE,onHide:()=>{}},[]),/written it down/,'a saved wallet is not asked again');
});

test('a wrong word names its field, marks only that input, and offers the phrase again',()=>{
 const html=renderToStaticMarkup(createElement(WalletPhraseCheck,{positions:[4,11,19],wrong:[1],onCheck:()=>{},onShowAgain:()=>{}}));
 assert.match(html,/role="alert">Word 11 does not match\.<\/p>/);
 assert.equal(html.match(/aria-invalid="true"/g)?.length,1);
 assert.match(html,/Word (?:<!-- -->)?11<input[^>]*aria-invalid="true"/);
 assert.match(html,/>Show the phrase again<\/button>/);
 assert.match(renderToStaticMarkup(createElement(WalletPhraseCheck,{positions:[4,11,19],wrong:[0,2],onCheck:()=>{},onShowAgain:()=>{}})),/role="alert">Word 4 and word 19 do not match\.<\/p>/);
});

test('Home\'s backup card has one button, Back up now, and no way to claim a backup',()=>{
 let opened=0;
 const html=renderToStaticMarkup(createElement(WalletBackupCard,{words:12,onBackup:()=>{opened++;}}));
 assert.match(html,/<div class="stock-actions"><button>Back up now<\/button><\/div>/);
 assert.doesNotMatch(html,/I saved it|Show phrase|<ol|<li/);
 const wallet=page();
 assert.ok(wallet.includes('<WalletBackupCard words={phraseWords} deviceOnly={deviceOnly} onBackup={()=>openSettings(\'phrase\')}/>'));
 assert.ok(wallet.includes("{securityView==='phrase'&&phrasePanel(backedUp?undefined:phraseSaved)}"),'a check only while not backed up, so the words it grades are still held');
 assert.ok(wallet.includes("const phraseSaved=()=>{storage.setItem(BACKED_UP,'1');setBackedUp(true);leaveSecurity();setPhraseChecked(true);};"));
 assert.equal(wallet.match(/setItem\(BACKED_UP/g)?.length,1,'the check is the only way to set the flag');
 assert.equal(opened,0);
});

test('a passed check returns to the Settings list with a confirmation line',()=>{
 const base={canReveal:true,settled:true,ready:true,contacts:0,native:false,canClear:false,onOpen:()=>{},onAbout:()=>{}};
 assert.match(renderToStaticMarkup(createElement(WalletSecurityMenu,{...base,saved:true})),/^<p class="stock-message" role="status">Your recovery phrase is backed up\.<\/p><div class="stock-security-menu">/);
 assert.doesNotMatch(renderToStaticMarkup(createElement(WalletSecurityMenu,base)),/backed up\./);
 const wallet=page();
 assert.ok(wallet.includes('saved={phraseChecked}'));
 assert.ok(wallet.includes('useEffect(()=>{if(!settingsOpen||securityView)setPhraseChecked(false);},[settingsOpen,securityView]);'));
});

test('a browser with no secret says so and offers nothing to reveal',()=>{
 const html=panel({secret:false});
 assert.match(html,/No recovery phrase is available in this browser\./);
 assert.doesNotMatch(html,/<button/);
});

test('one phrasePanel builds the phrase view from reveal, the held phrase, showPhrase and hidePhrase (a wiring pin; Hide is tested below)',()=>{
 assert.ok(page().includes("const phrasePanel=(onSaved?:()=>void)=><WalletPhrasePanel words={wordBackup?24:phraseWords} secret={!!secret} reveal={reveal} phrase={phrase} error={revealError} created={created} onReveal={showPhrase} onHide={hidePhrase}"));
});

const BACKUP_LINE='These 24 words are another way of writing this same wallet. They restore it without the passkey.';
test('a failed passkey reveal of a 12-word passkey wallet offers a 24-word backup, and nothing else does (G-01)',()=>{
 assert.equal(wordBackupOffered('passkey failed','passkey',false),true);
 assert.equal(wordBackupOffered('','passkey',false),false,'no failure');
 for(const source of ['secret','locked',undefined] as const)assert.equal(wordBackupOffered('failed',source,false),false,String(source));
 assert.equal(wordBackupOffered('failed','passkey',true),false,'a device lock holds the words; the secret must not sidestep it');
 const offered=panel({error:'That passkey does not open this wallet.',onBackup:()=>{}});
 assert.ok(offered.includes(`role="alert">That passkey does not open this wallet.</p><p class="stock-muted">${BACKUP_LINE}</p><button type="button" class="stock-ghost">Show a 24-word backup instead</button>`));
 assert.doesNotMatch(panel({onBackup:()=>{}}),/24-word backup/,'only after a failure');
 assert.doesNotMatch(panel({error:'failed'}),/24-word backup/,'only where the caller offers it');
});

test('the 24-word backup sits under the same cover, Hide, copy and check rules',()=>{
 const covered=panel({words:24,backup:true});
 assert.ok(covered.includes(BACKUP_LINE));assert.match(covered,/These 24 words restore/);assert.match(covered,/>Reveal recovery phrase</);assert.doesNotMatch(covered,/<ol/);
 const shown=panel({words:24,backup:true,reveal:true,phrase:PHRASE+' '+PHRASE,onSaved:()=>{}});
 assert.equal(shown.match(/<li>/g)?.length,24);assert.match(shown,/>Hide</);assert.match(shown,/>Copy instead</);assert.match(shown,/written it down/);
 const wallet=page();
 assert.ok(wallet.includes('const phrase=wordBackup&&secret?recoveryPhraseOf(secret):phraseWords===12?passkeyPhrase:'));
 assert.ok(wallet.includes('words={wordBackup?24:phraseWords}'));
 assert.ok(wallet.includes("backup={wordBackup} onBackup={wordBackupOffered(revealError,source,!!nativeLock)?()=>{setRevealError('');setWordBackup(true);}:undefined}"));
 assert.ok(wallet.includes("useEffect(()=>{if(securityView!=='phrase')setWordBackup(false);},[securityView]);"));
});

test('before the wallet opens, the phrase sits in a dialog of its own, offered only when the wallet cannot open',()=>{
 const html=renderToStaticMarkup(createElement(WalletSettings,{view:'phrase',title:'Recovery phrase',onClose:()=>{}},createElement(WalletPhrasePanel,{words:12,secret:true,reveal:false,phrase:PHRASE,error:'',created:0,onReveal:()=>{},onHide:()=>{}})));
 assert.match(html,/<h2 id="stock-settings-title">Recovery phrase<\/h2><button type="button" class="icon-button" aria-label="Close">/);
 assert.doesNotMatch(html,/← Back|<h3/,'nothing to go back to');
 assert.match(html,/>Reveal recovery phrase</);assert.doesNotMatch(html,/<ol/);
 const wallet=page();
 assert.ok(wallet.includes('onShowPhrase={earlyPhraseOffered({secret,restoring:restoring.current,error:startupError||startupFailure,phase:pool?.phase})?()=>{phraseEarly.current=true;openSettings(\'phrase\');}:undefined}'));
 assert.ok(wallet.includes("{settingsOpen&&securityView==='phrase'&&viewActive&&!suspended&&!hidden&&<div className=\"stock-page stock-phrase-host\"><WalletSettings view=\"phrase\" title=\"Recovery phrase\" returnTo=\"[data-show-phrase]\" onClose={closeSettings}>{phrasePanel()}</WalletSettings></div>}"),'the same panel, no check, closed by the same path');
 assert.ok(wallet.includes("{securityView==='phrase'&&phrasePanel(backedUp?undefined:phraseSaved)}"));
});

test('the early dialog goes, words and all, when the app backgrounds or the wallet opens',()=>{
 const wallet=page();
 assert.ok(wallet.includes('useEffect(()=>{if(phraseEarly.current&&!securityView){phraseEarly.current=false;closeSettings();}},[securityView,closeSettings]);'),'a background clears the view, so the dialog closes');
 assert.ok(wallet.includes('if(phraseEarly.current){phraseEarly.current=false;closeSettings();}setWallet(created);'),'closed in the same batch the wallet arrives, so the wallet Settings never renders the words');
 assert.match(readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8'),/\.stock-page\.stock-phrase-host\{display:contents\}/);
});

test('Hide forgets the words it showed, so the next Reveal asks the passkey again',()=>{
 const wallet=page();
 assert.ok(wallet.includes("const hidePhrase=()=>{setReveal(false);setPasskeyPhrase('');setWordBackup(false);};"),'the 12-word words and the 24-word choice go with the screen');
 assert.ok(wallet.includes('onHide={hidePhrase}'));
 assert.ok(wallet.includes('const phrase=wordBackup&&secret?recoveryPhraseOf(secret):phraseWords===12?passkeyPhrase:'),'with both cleared a 12-word passkey wallet has no phrase in memory');
 assert.match(wallet,/const showPhrase=\(\)=>\{[\s\S]*?if\(phrase\)\{setReveal\(true\);return;\}[\s\S]*?passkeyWords\(storage,/,'so Reveal takes the prompt path');
 assert.ok(wallet.includes('createdHere.current=true;setPasskeyPhrase(made.words);setSecret(made.secret);'),'a wallet made this session still opens its words once without a prompt');
});

test('closing the early dialog returns focus to Show recovery phrase even when the click never focused it',()=>{
 const sheet=readFileSync(new URL('../app/src/WalletSettings.tsx',import.meta.url),'utf8');
 assert.ok(sheet.includes("gear=returnTo?document.querySelector<HTMLElement>(returnTo):node?.closest('.stock-page')?.querySelector<HTMLElement>('.stock-settings-open')"));
 assert.ok(sheet.includes('(previous&&previous!==document.body&&previous.isConnected?previous:gear)?.focus();'));
 assert.ok(page().includes('<WalletSettings view="phrase" title="Recovery phrase" returnTo="[data-show-phrase]" onClose={closeSettings}>'));
 assert.ok(readFileSync(new URL('../app/src/WalletOnboarding.tsx',import.meta.url),'utf8').includes('<button className="wallet-onboarding-text" type="button" data-show-phrase="" onClick={onShowPhrase}>Show recovery phrase</button>'));
});

test('the phrase is reachable whenever a stored wallet cannot open: an error, or a pool that answers but is not ready',()=>{
 const base={secret:'ab',restoring:false,error:'',phase:undefined as string|undefined};
 for(const phase of ['starting','blocked','keys','funding','genesis'])assert.equal(earlyPhraseOffered({...base,phase}),true,phase);
 assert.equal(earlyPhraseOffered({...base,error:'The pool did not answer (502).'}),true,'startup error');
 assert.equal(earlyPhraseOffered({...base,error:'terminal',phase:'ready'}),true,'terminal failure');
 assert.equal(earlyPhraseOffered({...base,phase:'ready'}),false,'ready: the wallet is opening normally');
 assert.equal(earlyPhraseOffered(base),false,'no answer yet: a healthy start');
 assert.equal(earlyPhraseOffered({...base,secret:'',phase:'blocked'}),false,'no secret');
 assert.equal(earlyPhraseOffered({...base,restoring:true,phase:'blocked'}),false,'restoring');
 assert.ok(page().includes('onShowPhrase={earlyPhraseOffered({secret,restoring:restoring.current,error:startupError||startupFailure,phase:pool?.phase})?()=>{phraseEarly.current=true;openSettings(\'phrase\');}:undefined}'));
});
