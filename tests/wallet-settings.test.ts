import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {Icon,WalletBalanceNotice,maskAmount} from '../app/src/components.tsx';
import {WalletBackupCard,WalletSecurityMenu,clearNeedsBackup} from '../app/src/WalletSecurityMenu.tsx';
import WalletSettings from '../app/src/WalletSettings.tsx';
import {sheets,walletSource} from './fixtures/styles.ts';

const page=()=>walletSource();
const css=()=>sheets();
const menu=(props:Partial<Parameters<typeof WalletSecurityMenu>[0]>={})=>renderToStaticMarkup(createElement(WalletSecurityMenu,{canReveal:true,settled:true,ready:true,contacts:0,native:false,canClear:true,onOpen:()=>{},onAbout:()=>{},...props}));
const titles=(html:string)=>[...html.matchAll(/<strong>([^<]+)/g)].map(m=>m[1]);

test('Settings lists its rows in order, each with an icon, a title, one line and a chevron',()=>{
 const html=menu();
 assert.deepEqual(titles(html),['Recovery phrase','Contacts','Viewing access','Hide balance','Network','Wallet details','About Shielded','Clear wallet']);
 for(const line of ['Back up or view your recovery phrase','Save people you pay','Share read-only wallet history','Mutinynet · test funds only','Notes and pool activity','How it works, source and build','Remove this wallet from this device'])assert.ok(html.includes(`<small>${line}</small>`),line);
 assert.equal(html.match(/<svg /g)?.length,8);
 assert.equal(html.match(/<span aria-hidden="true">›<\/span>/g)?.length,7);
 assert.match(html,/class="stock-security-choice stock-security-danger" data-settings-row="clear"/);
});

test('Contacts counts what is saved; Recovery phrase and Clear wallet never wait for the pool, Contacts and Viewing access wait for its first answer, Wallet details for ready',()=>{
 assert.ok(menu({contacts:2}).includes('<small>2 saved</small>'));
 assert.deepEqual(titles(menu({settled:false,ready:false})),['Recovery phrase','Hide balance','Network','About Shielded','Clear wallet']);
 assert.deepEqual(titles(menu({ready:false,canReveal:false,canClear:false})),['Contacts','Viewing access','Hide balance','Network','About Shielded']);
});

test('Recovery phrase carries a Not backed up badge until the phrase is saved',()=>{
 assert.match(menu({unsaved:true}),/<strong>Recovery phrase<em class="stock-settings-badge">Not backed up<\/em><\/strong>/);
 assert.doesNotMatch(menu(),/Not backed up/);
});

test('About links home on the web and opens the About dialog in place on native',()=>{
 assert.match(menu(),/<a class="stock-security-choice" data-settings-row="about" href="\/">/);
 const native=menu({native:true});
 assert.match(native,/<button type="button" class="stock-security-choice" data-settings-row="about" aria-haspopup="dialog">/);
 assert.doesNotMatch(native,/href=/,'native About never navigates back through the app entry point');
});

test('the Settings dialog is named by its heading and shows either the list or one sub-view',()=>{
 const list=renderToStaticMarkup(createElement(WalletSettings,{view:null,menu:createElement('p',null,'MENU'),onBack:()=>{},onClose:()=>{}},'BODY'));
 assert.match(list,/^<dialog class="stock-settings-layer" aria-labelledby="stock-settings-title" data-pull-refresh-ignore="">/);
 assert.match(list,/<h2 id="stock-settings-title">Settings<\/h2><button type="button" class="icon-button" aria-label="Close">/);
 assert.ok(list.includes('MENU')&&!list.includes('BODY'));
 const sub=renderToStaticMarkup(createElement(WalletSettings,{view:'contacts',menu:createElement('p',null,'MENU'),onBack:()=>{},onClose:()=>{}},'BODY'));
 assert.match(sub,/<div class="stock-security-subview"><button type="button" class="stock-security-back">← Back<\/button><h3 tabindex="-1">Contacts<\/h3>BODY/);
 assert.ok(!sub.includes('MENU'));
});

test('every new icon draws its own shape, not the fallback',()=>{
 const fallback=renderToStaticMarkup(createElement(Icon,{name:'nope'}));
 for(const name of ['gear','contacts','trash'])assert.notEqual(renderToStaticMarkup(createElement(Icon,{name})),fallback,name);
});

test('the header gear opens Settings, and About leaves the header',()=>{
 const wallet=page();
 assert.ok(wallet.includes('<div className="app-header-status">{headerControls}<AppUpdateNotice/><button type="button" className="stock-settings-open" aria-label="Settings" aria-haspopup="dialog" onClick={()=>openSettings()}><Icon name="gear"/></button></div>'));
 assert.doesNotMatch(wallet,/\bWalletHeaderActions\b(?!\.tsx)/);
 assert.match(css(),/\.stock-page \.stock-settings-open[,{][^}]*width:44px;height:44px/);
});

test('Contacts, Security and Wallet details render only inside Settings',()=>{
 const wallet=page(),settings=wallet.indexOf('<WalletSettings ');
 assert.ok(settings>0);
 assert.doesNotMatch(wallet,/stock-security"|stock-technical|securityRef|Security &amp; recovery/);
 assert.equal(wallet.match(/<ContactsCard /g)?.length,1);
 for(const block of ['<ContactsCard ','{securityView===\'phrase\'&&','{securityView===\'viewing\'&&','{securityView===\'clear\'&&','{securityView===\'details\'&&'])assert.ok(wallet.indexOf(block)>settings,block);
});

test('every way out of Settings, and every tab switch or teardown, goes through the path that hides secrets',()=>{
 const wallet=page();
 assert.match(wallet,/const leaveSecurity=useCallback\(\(\)=>\{phrasePrompt\.current\.cancel\(\);setPasskeyPhrase\(''\);setSecurityView\(null\);setReveal\(false\);setShowView\(false\);setShowFull\(false\);\},\[\]\),closeSettings=useCallback\(\(\)=>\{leaveSecurity\(\);setSettingsOpen\(false\);\},\[leaveSecurity\]\);/);
 assert.ok(wallet.includes('{settingsOpen&&viewActive&&!suspended&&!hidden&&<WalletSettings view={securityView} onBack={leaveSecurity} onClose={closeSettings} '));
 assert.ok(wallet.includes("useEffect(()=>{if(settingsOpen&&viewActive&&!suspended)return bindSheetBack(window,closeSettings,'shieldedSettings');},[settingsOpen,viewActive,suspended,closeSettings]);"));
 assert.ok(wallet.includes('closeSheet:()=>{setSheetOpen(false);setTxView(undefined);setSettingsOpen(false);},'));
 assert.match(wallet,/const selectTab=[^\n]*if\(name!=='home'\)\{phrasePrompt\.current\.cancel\(\);setPasskeyPhrase\(''\);setSecurityView\(null\);setReveal\(false\);setShowView\(false\);setShowFull\(false\);setSettingsOpen\(false\);\}\};/);
 assert.ok(wallet.includes("setSecurityView(view=>mode==='background'&&(view==='contacts'||view==='network'||view==='details')?view:null);setPasskeyPhrase('');setReveal(false);setShowView(false);setShowFull(false);"),'a background switch still hides the phrase and keys, and keeps a half-typed contact');
 assert.match(wallet,/onAbout=\{\(\)=>\{closeSettings\(\);setAboutOpen\(true\);\}\}/,'About is not a top-layer dialog, so Settings closes before it opens');
});

test('the sheet reuses the transaction sheet layer and the readable sheet material',()=>{
 const style=css();
 // One body, asserted for both selectors: the two sheets now own their own stylesheet, so the rule they shared is written twice.
 const layer='{position:fixed;inset:0;box-sizing:border-box;width:100%;height:100%;max-width:none;max-height:none;margin:0;padding:0;border:0;color:inherit;background:rgba(13,42,67,.28);animation:stock-fade .2s ease}';
 for(const name of ['tx-sheet-layer','stock-settings-layer'])assert.ok(style.includes(`.stock-page .${name}${layer}`),name);
 assert.match(style,/\.stock-page \.stock-card\.stock-settings\{--sheet-veil:1;--sheet-blur:24px;[^}]*backdrop-filter:blur\(var\(--sheet-blur\)\)/);
 for(const [layer,card] of [['tx-sheet-layer','tx-sheet'],['stock-settings-layer','stock-settings']])assert.ok(style.includes(`@media(min-width:761px){.stock-page .${layer}[open]{align-items:center;padding:24px}.stock-page .stock-card.${card}{border-radius:26px}}`),layer);
 assert.match(style,/prefers-reduced-transparency:reduce\)\{\r?\n [^\n]*\.stock-page \.stock-card\.stock-settings[,{]/);
});

test('the backup card on Home never shows the words; Back up now opens Settings at the phrase',()=>{
 const html=renderToStaticMarkup(createElement(WalletBackupCard,{words:12,onBackup:()=>{}}));
 assert.ok(html.includes('These 12 words restore your wallet. Anyone with them can spend your money.')&&html.includes('Keep the wallet’s data on this device until Lightning or Bitcoin payments in progress have finished. The phrase alone can’t finish them.'));
 assert.match(html,/<button>Back up now<\/button>/);
 assert.doesNotMatch(html,/<ol|<li/);
 const wallet=page();
 assert.match(wallet,/<WalletBackupCard words=\{phraseWords\} deviceOnly=\{deviceOnly\} onBackup=\{\(\)=>openSettings\('phrase'\)\}\/>/);
 assert.ok(wallet.includes('menu={<WalletSecurityMenu canReveal={true} unsaved={!backedUp&&!!secret} '),'the phrase row stays reachable before the backup, carrying its badge');
});

test('the dock and the desktop sections lead each label with its icon',()=>{
 const fallback=renderToStaticMarkup(createElement(Icon,{name:'nope'}));
 for(const name of ['receive','send'])assert.notEqual(renderToStaticMarkup(createElement(Icon,{name})),fallback,name);
 const wallet=page();
 assert.ok(wallet.includes("const NAV_ICON={home:'wallet',activity:'clock',receive:'receive',send:'send'} as const;"));
 assert.ok(wallet.includes("onClick={()=>selectTab(name)}><Icon name={NAV_ICON[name]} size={18}/>{name[0]!.toUpperCase()+name.slice(1)}</button>)}</nav>}"),'desktop');
 assert.ok(wallet.includes("onClick={()=>openPanel(name)}><Icon name={NAV_ICON[name]} size={18}/>{name[0]!.toUpperCase()+name.slice(1)}</button>)}</nav></>}"),'dock');
 assert.match(css(),/\.stock-page \.stock-dock button,\.stock-page \.stock-main-tabs button\{display:flex;align-items:center;justify-content:center;gap:6px;color:var\(--navy\)\}/);
 assert.match(css(),/ \.stock-page \.stock-dock button\{position:relative;[^}]*color:var\(--navy\)/,'slate read as disabled; the docked rule comes later, so it carries the colour too');
});

test('one helper decides the masked text',()=>{
 assert.equal(maskAmount('+1,000 sats',true),'•••');
 assert.equal(maskAmount('+1,000 sats',false),'+1,000 sats');
 assert.equal(maskAmount('1,000',true,'•••••'),'•••••');
});

test('Hide balance is a switch row between Viewing access and Network',()=>{
 assert.deepEqual(titles(menu()),['Recovery phrase','Contacts','Viewing access','Hide balance','Network','Wallet details','About Shielded','Clear wallet']);
 assert.match(menu(),/<button type="button" role="switch" aria-checked="false" class="stock-security-choice" data-settings-row="hide">/);
 assert.match(menu({balanceHidden:true}),/role="switch" aria-checked="true"/);
 assert.notEqual(renderToStaticMarkup(createElement(Icon,{name:'eye-off'})),renderToStaticMarkup(createElement(Icon,{name:'nope'})));
});

test('a hidden balance masks the money-moved toast',()=>{
 const notice={id:'a',text:'Received 1,000 sats',detail:'',received:true,more:0};
 assert.match(renderToStaticMarkup(createElement(WalletBalanceNotice,{notice,onDismiss:()=>{}})),/<b class="in">Received 1,000 sats<\/b>/);
 const hidden=renderToStaticMarkup(createElement(WalletBalanceNotice,{notice,masked:true,onDismiss:()=>{}}));
 assert.match(hidden,/<b class="in">Received •••<\/b>/);assert.doesNotMatch(hidden,/1,000/);
});

test('the balance card, Home holdings and activity rows mask; transaction details do not',()=>{
 const wallet=page(),card=/const balanceCard=\(\)=>([\s\S]*?)<\/section>;/.exec(wallet)?.[1]??'',rows=wallet.slice(wallet.indexOf('const historyItems='),wallet.indexOf('const historyContent='));
 assert.ok(card.includes('<button type="button" className="stock-balance-eye" aria-pressed={balanceHidden} aria-label=\"Hide balance\" onClick={toggleBalance}><Icon name={balanceHidden?\'eye-off\':\'eye\'}/></button>'));
 assert.ok(card.includes('<strong className={balanceHidden?\'is-hidden\':undefined} aria-hidden={balanceHidden||undefined}><span>{maskAmount(sats(balance),balanceHidden,\'•••••\')}</span> <em>sats</em></strong>}{balanceHidden&&<span className="visually-hidden">Balance hidden</span>}'));
 assert.match(css(),/\.stock-page \.stock-balance strong\.is-hidden>span\{font-size:\.5em;letter-spacing:\.14em\}/,'half the figure, so the em is the strong\'s own size');
 assert.ok(card.includes('<b>{maskAmount(`${sats(unshielded)} sats`,balanceHidden)}</b>'));
 assert.ok(card.includes('<b>{maskAmount(`${formatAssetAmount(h.shielded+h.unshielded,meta?.decimals??0)} ${markedUnit(meta)}`,balanceHidden)}</b>'));
 assert.ok(rows.includes('<b className={direction===\'own\'?undefined:direction}>{maskAmount(amount,balanceHidden)}</b>'));
 assert.ok(rows.includes("facts:[['Amount',amount],"),'details keep the real amount');
 assert.ok(wallet.includes('<WalletBalanceNotice notice={notice} masked={balanceHidden} onDismiss={dismissNotice}/>'));
 assert.ok(wallet.includes("const HIDE_BALANCE='shielded-hide-balance-v1';"));
 assert.ok(wallet.includes("[balanceHidden,setBalanceHidden]=useState(()=>storage.getItem(HIDE_BALANCE)==='1')"));
 assert.ok(wallet.includes("if(e.key===null||e.key===HIDE_BALANCE)setBalanceHidden(storage.getItem(HIDE_BALANCE)==='1');"),'another tab updates it');
 assert.ok(wallet.includes("const toggleBalance=()=>{const next=!balanceHidden;try{if(next)storage.setItem(HIDE_BALANCE,'1');else storage.removeItem(HIDE_BALANCE);}catch{}setBalanceHidden(next);};"));
 assert.ok(wallet.includes('balanceHidden={balanceHidden} onBalanceHidden={toggleBalance}'));
});

test('Clear wallet asks for the recovery phrase first until it is saved or seen this session',()=>{
 assert.equal(clearNeedsBackup(true,false,false),true);
 assert.equal(clearNeedsBackup(true,false,true),false,'revealed this session');
 assert.equal(clearNeedsBackup(true,true,false),false,'backed up');
 assert.equal(clearNeedsBackup(false,false,false),false,'nothing in this browser to back up');
 const wallet=page();
 assert.ok(wallet.includes("{clearNeedsBackup(!!secret,backedUp,phraseSeen)?<button type=\"button\" className=\"stock-ghost\" onClick={()=>openSecurity('phrase')}>Show recovery phrase first</button>:<><button type=\"button\" className=\"stock-danger\" disabled={walletBusy||receiveBlocked} onClick={()=>void clearWallet()}>{clearing?'Clearing wallet…':'Clear wallet permanently'}</button>{walletBusy&&!clearing&&<p className=\"stock-muted\">Wait until the wallet finishes what it’s doing, then clear it.</p>}</>}"),'any run sets busy, so only the clear\'s own flag may say it is clearing, and a busy wallet says why the button is off');
 assert.ok(wallet.includes('busyRef.current=true;setBusy(true);setClearing(true);setClearError(\'\');')&&wallet.includes('setClearError(errorText(error));busyRef.current=false;setBusy(false);setClearing(false);}'));
 assert.ok(wallet.slice(wallet.indexOf('const run=async('),wallet.indexOf('const acceptFee=')).includes('busyRef.current=true;setBusy(true);'),'a payment run sets the same busy');
 assert.ok(wallet.includes('useEffect(()=>{if(reveal)setPhraseSeen(true);},[reveal]);'));
 assert.ok(wallet.includes('const walletBusy=busy||handleBusy.current||!!actions.current?.busy;')&&wallet.includes("if(busyRef.current||handleBusy.current||actions.current?.busy)throw new Error('Wait for the current wallet operation to finish before clearing it.');"),"the button is off on the guard's own condition, an auto-shield included, so a press never meets the silent throw");
 assert.doesNotMatch(wallet.slice(wallet.indexOf('const leaveSecurity='),wallet.indexOf('const openSettings=')),/setPhraseSeen/,'leaving the phrase keeps what was seen');
});

test('an empty Home says so and offers Receive; the Activity sheet keeps its own empty state',()=>{
 const wallet=page(),preview=wallet.slice(wallet.indexOf('const recentPreview='),wallet.indexOf('const saveOffer='));
 assert.ok(preview.includes("{historyRead&&!rows.length&&!historyError?<><p className=\"stock-muted\">No payments yet.</p><button type=\"button\" className=\"stock-ghost\" onClick={()=>docked?openPanel('receive'):selectTab('receive')}>Receive</button></>:historyContent(historyItems.slice(0,3))}"));
 assert.ok(wallet.includes('Receive your first payment</button>'));
});

test('closing Settings returns focus to the gear when the opener never took focus',()=>{
 const sheet=readFileSync(new URL('../app/src/WalletSettings.tsx',import.meta.url),'utf8');
 assert.ok(sheet.includes(":node?.closest('.stock-page')?.querySelector<HTMLElement>('.stock-settings-open')"));
 assert.ok(sheet.includes('(previous&&previous!==document.body&&previous.isConnected?previous:gear)?.focus();'));
});

test('the Settings close button wears the docked sheets\' close ring',()=>{
 assert.match(css(),/\.stock-page \.stock-panel-head button:focus-visible\{outline:2px solid var\(--or-ink\);outline-offset:-4px\}/);
 assert.match(css(),/\.stock-page \.stock-settings>header \.icon-button:focus-visible\{outline:2px solid var\(--or-ink\);outline-offset:-4px\}/);
});

test('a heading Settings focuses for the reader shows no ring; controls keep theirs',()=>{
 assert.match(css(),/\.stock-page \.stock-settings h3\[tabindex="-1"\]:focus\{outline:none\}/);
 assert.doesNotMatch(css(),/stock-security-subview h3:focus-visible\{outline:2px/);
});

test('the last Settings row clears the bottom of the sheet',()=>{
 assert.match(css(),/\.stock-page \.stock-card\.stock-settings\{--sheet-veil:1;[^}]*padding-bottom:max\(24px,env\(safe-area-inset-bottom\)\)/);
});

test('a hidden balance masks the amounts on Home\'s claim-links card',()=>{
 const wallet=page(),card=wallet.slice(wallet.indexOf('<h2>Your claim links</h2>'),wallet.indexOf('{LINK_STATE[link.state]}'));
 assert.ok(card.includes('<span>{maskAmount(holdingsText([{asset:BigInt(link.asset),amount:BigInt(link.amount)}],field=>wallet?.assetIdOf(field),assetLabel),balanceHidden)}</span>'));
});

test('the native resume screen gets masked figures while the balance is hidden',()=>{
 const wallet=page(),snapshot=wallet.slice(wallet.indexOf('onResumeSnapshot({balance:'),wallet.indexOf('},[onResumeSnapshot,'));
 assert.ok(snapshot.includes("onResumeSnapshot({balance:maskAmount(`${sats(balance)} sats`,balanceHidden,'••••• sats'),unshielded:unshielded>0?maskAmount(`${sats(unshielded)} sats`,balanceHidden):undefined,"));
 assert.match(snapshot,/amount:maskAmount\(`[^\n]*`,balanceHidden\)\};/);
 assert.ok(wallet.includes('},[onResumeSnapshot,checkedAt,ready,pageVisible,viewActive,suspended,hidden,balance,unshielded,rows,metadata,assetRevision,balanceHidden]);'));
});

test('hiding the balance replaces the remembered resume snapshot even before the wallet is ready',()=>{
 const wallet=page();
 assert.ok(wallet.includes('if(!onResumeSnapshot||!balanceHidden&&(checkedAt===undefined||!ready)||!pageVisible||!viewActive||suspended||hidden)return;'),'hidden: sent whether checked and ready or not; shown: only numbers the pool has confirmed');
 assert.match(wallet,/\n  \}\)\},checkedAt\);\n/,'and with the time of that answer');
});

test('the web About link hands its click to the wallet, which replaces the Settings entry instead of stacking on it',()=>{
 const seen:unknown[]=[],event={button:0};
 const find=(node:unknown):{props:Record<string,unknown>}|undefined=>{if(!node||typeof node!=='object')return;const el=node as {props?:Record<string,unknown>};if(el.props?.['data-settings-row']==='about')return el as {props:Record<string,unknown>};const kids=el.props?.children??(Array.isArray(node)?node:undefined);for(const kid of [kids].flat(Infinity)){const hit=find(kid);if(hit)return hit;}};
 const about=find(WalletSecurityMenu({canReveal:true,settled:true,ready:true,contacts:0,native:false,canClear:false,onOpen:()=>{},onAbout:()=>{},onAboutLink:e=>seen.push(e)}))!;
 assert.equal(about.props.href,'/');(about.props.onClick as (e:unknown)=>void)(event);assert.deepEqual(seen,[event]);
 assert.ok(page().includes("onAboutLink={e=>{if(e.button!==0||e.defaultPrevented||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||!history.state?.shieldedSettings)return;e.preventDefault();location.replace('/');}}"));
});

test('a row with no description centres its title on the row',()=>{
 assert.match(css(),/\.stock-page \.stock-security-choice>strong:not\(:has\(\+small\)\)\{grid-row:1\/3\}/);
});

test('no stylesheet keeps rules for stock-advanced, which no markup uses since its blocks moved into Settings',()=>{
 assert.doesNotMatch(css(),/stock-advanced/);
 assert.doesNotMatch(page(),/stock-advanced/);
});

test('the phrase panel says what the words restore without naming a browser, since the apps render it too',async()=>{
 const {WalletPhrasePanel}=await import('../app/src/WalletSecurityMenu.tsx');
 const html=renderToStaticMarkup(createElement(WalletPhrasePanel,{words:12,secret:true,reveal:false,phrase:'',error:'',created:0,onReveal:()=>{},onHide:()=>{}}));
 assert.ok(html.startsWith('<p class="stock-muted">These 12 words restore your wallet. Anyone with them can spend your money. If a Lightning or Bitcoin payment is in progress, keep the wallet’s data on this device too: the phrase alone can’t finish it.</p>'));
});

test('a claim link that could not be read says so, offers Try again in its own row, and keeps the raw text under Details',()=>{
 assert.ok(page().includes(":'error' in claimView?<section className=\"stock-warning\" role=\"alert\"><span>This link couldn’t be read.</span><p><button type=\"button\" className=\"stock-ghost stock-mini\" onClick={event=>{const target=event.currentTarget.closest<HTMLElement>('section.stock-card');flushSync(()=>{setClaimView(undefined);setClaimRead(n=>n+1);});target?.focus();}}>Try again</button></p><details><summary>Details</summary>{claimView.error}</details></section>"));
});
