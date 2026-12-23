import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {bech32} from '@scure/base';
import {registerHooks} from 'node:module';
import {ArkAddress,FetchError,PaymentRouter,arkRail,invoiceTarget,type Activity} from '@arkade-os/sdk';
import {buildPoseidon} from 'circomlibjs';
import {rollupAddressOf,rollupRecipientOf} from '../packages/protocol/src/rollup/wallet.ts';
import {deriveRollupKeys2} from '../packages/protocol/src/wallet-keys.ts';
import {HELD_NOTES} from '../src/shielded/pool.ts';
import {NoteShortfall,SHIELDED_PRIORITY,shieldedRail,shieldedWithdrawRail} from '../src/shielded/rails.ts';
import type {ShieldedWallet} from '../src/shielded/wallet.ts';
import {LINK_LINE,LinkReview,MEMO_FOLD,SendResult,SendReview,keptLinkReview,resultTakesPanel,sameDraft,swapEnded,paidTo,paymentReview,sendMax} from '../app/src/SendReview.tsx';
import {SealedFetchError} from '../src/shielded/sealed-fetch.ts';
import {parseAssetAmount,sendTarget} from '../app/src/wallet-assets.ts';
import {NO_LIGHTNING_LINE,NO_LN_ADDRESS_LINE,NO_RAIL_LINE,REFUNDED_LINE,SWAP_LAST_STEP,noRailErrorText,sendLimitFor,swapTimeLine} from '../app/src/rollup-client.ts';
import {OFFLINE_TEXT,QUOTE_SETTLE_MS,errorText,failedSend,outcomeUnknown,pagePaymentRoute,pageQuotes,pageRefresh,pageSheet,pageSwapLine,readErrorText,settledAfter} from '../app/src/shielded-page.ts';
import {sheets,walletSource} from './fixtures/styles.ts';

registerHooks({load:(url,context,next)=>url.endsWith('.css')?{format:'module',source:'export {}',shortCircuit:true}:next(url,context)});
const {sendAmount}=await import('../app/src/wallet-receive.tsx');
const {soundbarItem}=await import('../app/src/wallet-soundbar.tsx');

const page=()=>walletSource();
const compose=()=>{const wallet=page(),start=wallet.indexOf('<form className="stock-send"');return wallet.slice(start,wallet.indexOf('</form>',start));};
const ADDRESS='tark1qqellv77udfmr20tun8dvju5vgudpf9vxe8jwhthrkn26fz96pawqfdy8nk05rsmrf8h94j26905e7n6sng8y059z8ykn2j5xcuw4xt846qj6x';
const quote=(o:Partial<{railId:string;amount:number;fee:number;total:number;meta:Record<string,unknown>}>={})=>({railId:'shielded-withdraw',amount:1000,fee:0,total:1000,...o});
const view=(props:Partial<Parameters<typeof SendReview>[0]>={})=>renderToStaticMarkup(createElement(SendReview,{review:paymentReview(quote(),{to:ADDRESS}),onSend:()=>{},onEdit:()=>{},onReviewAgain:()=>{},...props}));
const rows=(html:string)=>[...html.matchAll(/<dt[^>]*>([^<]+)<\/dt>/g)].map(m=>m[1]);
const line=(term:string,value:string)=>`<dt class="stock-review-line">${term}</dt><dd class="stock-review-line">${value}</dd>`;
const field=(type:number,bytes:Uint8Array)=>{const words=bech32.toWords(bytes);return [type,words.length>>5,words.length&31,...words];};
const invoiceWith=(memo:string)=>bech32.encode('lntbs21u',[...Array(7).fill(0),...field(1,new Uint8Array(32).fill(1)),...field(13,new TextEncoder().encode(memo)),...Array(104).fill(0)],false);
const poseidon=await buildPoseidon(),hash=(v:bigint[])=>BigInt(poseidon.F.toObject(poseidon(v)));
const keys=deriveRollupKeys2('11'.repeat(32),'mutinynet'),SHROL=rollupAddressOf(rollupRecipientOf(hash,keys.ask,keys.nk,keys.viewSecret));
const POOL='tark1qqcpq7yq3e8hhsx6ml3fud93m7827qggaurtzu3zwsr4a0qs0gf84ckejct66mcfz88xtqfr9pxprckm7tkha23m0d0tnqzpw0r8gqtwfz8ete',pool=ArkAddress.decode(POOL);
const ELSEWHERE=new ArkAddress(pool.serverPubKey,new Uint8Array(32).fill(7),pool.hrp).encode(),UNIFIED=`bitcoin:?ark=${ELSEWHERE}&shielded=${SHROL}`;
const paid:string[]=[];
const fakeWallet=(canWithdraw:boolean)=>({poolAddress:POOL,canWithdraw:()=>canWithdraw,assertChecked:()=>{},assertPrivatePayment:()=>{},pay:async(to:string)=>{paid.push(to);return {id:'h'};},withdraw:async(to:string)=>{paid.push(to);return {id:'h'};}} as unknown as ShieldedWallet);
const route=(raw:string,amount:number)=>{const wallet=fakeWallet(true);return new PaymentRouter({wallet,prefs:{priority:SHIELDED_PRIORITY}} as never).use(shieldedRail(wallet)).use(shieldedWithdrawRail(wallet)).use(arkRail()).route({raw,amount});};

test('compose can never send: its only handlers ask for a review, edit fields, scan, paste, pick, merge, Max or mint a link',()=>{
 const form=compose();
 assert.ok(form.length>0);
 assert.ok(form.startsWith('<form className="stock-send" onSubmit={e=>{e.preventDefault();getQuote();}}>'),'Enter and the primary button only ask for a quote');
 assert.doesNotMatch(form,/submit\(|quotes\.send|quote\.send/);
 const handlers=[...form.matchAll(/on(?:Click|Submit|Combine)=\{/g)].map(m=>{let depth=1,at=m.index+m[0].length;const from=at;while(depth)depth+=form[at]==='{'?1:form[at]==='}'?-1:0,at++;return form.slice(from,at-1);});
 const allowed=[/^e=>\{e\.preventDefault\(\);getQuote\(\);\}$/,/onScannerIntentChange\?\.\(true\);setScanning\(true\)/,/^\(\)=>void paste\(\)$/,/^\(\)=>combineNotes\(\)$/,/^\(\)=>setAmount\(maxText!\)$/,/^\(\)=>setLinkReview\(linkNow&&\{\.\.\.linkNow,at:performance\.now\(\)\}\)$/];
 for(const handler of handlers)assert.ok(allowed.some(rule=>rule.test(handler)),`unexpected handler in compose: ${handler}`);
 assert.equal(handlers.length,allowed.length,'every allowed handler is present once');
});

test('the review step has no editable field and only buttons that do not submit a form',()=>{
 for(const html of [view(),view({expired:'The fee and total have expired. Review again for current ones.'}),view({busy:true})]){
  assert.doesNotMatch(html,/<(input|select|textarea|form)\b/);
  assert.equal(html.match(/<button /g)?.length,html.match(/<button type="button"/g)?.length);
 }
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.deepEqual(wallet.match(/[^.\w]submit\b.{0,3}/g),[' submit=()','{submit} o'],'submit is defined once and reached from one place');
 assert.match(wallet,/<SendReview [^>]*onSend=\{submit\}/,'and that is the review\'s Send');
});

test('the review lists what is paid, to whom and how, each row only when it applies',()=>{
 const plain=view();
 assert.deepEqual(rows(plain),['You send','To','Fee','Total','Route']);
 assert.ok(plain.includes('<h3 tabindex="-1">Review payment</h3>'));
 assert.ok(plain.includes('<dt>You send</dt><dd class="stock-review-amount">1,000 sats</dd>'),'the amount first, and large');
 assert.ok(plain.includes(line('Fee','None')+line('Total','1,000 sats')),'short rows on one line each');
 assert.ok(plain.includes('<dt>Route</dt><dd><b>Withdraw from the pool</b><small>The amount and the destination become public.</small></dd>'),'the route\'s own sentence, unchanged');
 assert.ok(plain.includes(`<dt>To</dt><dd><code>${ADDRESS}</code></dd>`),'the recipient in full, never shortened');
 assert.ok(plain.includes('>Send 1,000 sats</button>'));
 const named=view({review:paymentReview(quote({fee:12,total:1012}),{to:` ${ADDRESS} `,name:()=>'Alice'})});
 assert.ok(named.includes(`<dt>To</dt><dd><b>Alice</b><code>${ADDRESS}</code></dd>`));
 assert.ok(named.includes(line('Fee','12 sats')+line('Total','1,012 sats')));
 const at=1_900_000_000,expiring=view({review:paymentReview(quote({meta:{expiresAt:at}}),{to:ADDRESS})});
 assert.deepEqual(rows(expiring),['You send','To','Fee','Total','Valid until','Route']);
 assert.ok(expiring.includes(line('Valid until',new Date(at*1000).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit',second:'2-digit'}))),'a numeric hour');
 const asset=view({review:paymentReview(quote({amount:330,total:330}),{to:ADDRESS,asset:'1.5 USDT'})});
 assert.ok(asset.includes('<dt>You send</dt><dd class="stock-review-amount">1.5 USDT with 330 sats</dd>'));
 assert.ok(asset.includes('>Send 1.5 USDT</button>'));
 assert.ok(view({review:paymentReview(quote({amount:0,total:0}),{to:'shrol21x',asset:'1.5 USDT'})}).includes('<dt>You send</dt><dd class="stock-review-amount">1.5 USDT</dd>'),'no sats claimed when none go');
});

test('an invoice shows its own amount, its memo and itself shortened',()=>{
 const bolt11=invoiceWith('Two coffees'),html=view({review:paymentReview(quote({railId:'lightning',amount:2100,fee:21,total:2121}),{to:'lightning:'+bolt11})});
 assert.deepEqual(rows(html),['You send','To','Invoice memo','Fee','Total','Route']);
 assert.ok(html.includes('<dt>You send</dt><dd class="stock-review-amount">2,100 sats</dd>'));
 assert.ok(html.includes('<dt>Invoice memo</dt><dd>Two coffees</dd>'),'labelled as words the payee wrote');
 assert.ok(html.includes(`<code>${bolt11.slice(0,8)}…${bolt11.slice(-4)}</code>`),'shortened, without its lightning: prefix');
 assert.ok(!html.includes(bolt11));
 assert.ok(!view({review:paymentReview(quote({railId:'lightning'}),{to:'someone@example.com'})}).includes('Invoice memo'),'a Lightning address has no memo row');
});

test('an expired quote offers Review again and never Send',()=>{
 let again=0;
 const html=view({expired:'The fee and total have expired. Review again for current ones.',onReviewAgain:()=>{again++;}});
 assert.ok(html.includes('<p class="stock-caution" role="alert">The fee and total have expired. Review again for current ones.</p>'),'a condition, not a failure');
 assert.ok(html.includes('>Review again</button>'));
 assert.doesNotMatch(html,/>Send /);
 const live=page();
 assert.match(live,/onReviewAgain=\{getQuote\}/);
});

test('Review again renders disabled when quote review is blocked or the wallet is busy',()=>{
 const expired='The fee and total have expired. Review again for current ones.';
 const button=(props:Partial<Parameters<typeof SendReview>[0]>)=>view({expired,...props}).match(/<button[^>]*>Review again<\/button>/)?.[0]??'';
 assert.match(button({reviewDisabled:true}),/ disabled=""/);
 assert.match(button({busy:true}),/ disabled=""/);
 assert.doesNotMatch(button({}),/ disabled=""/);
});

test('Review and Review again use the wallet busy and funds-watcher checks',()=>{
 const wallet=page();
 assert.match(wallet,/const reviewDisabled=quoteBlocked\(busy\|\|busyRef\.current\)\|\|fundsRef\.current\?\.wallet!==wallet;/);
 assert.match(wallet,/const getQuote=\(\)=>\{\s*const funds=fundsRef\.current;if\(!wallet\|\|quoteBlocked\(busyRef\.current\)\|\|funds\?\.wallet!==wallet\)return;/);
 assert.match(compose(),/<button className="stock-primary" disabled=\{reviewDisabled\|\|sendLimit\?\.reviewable===false\}/);
 assert.match(wallet,/<SendReview [^\r\n]*reviewDisabled=\{reviewDisabled\}[^\r\n]*onReviewAgain=\{getQuote\}/);
});

test('Send is disabled with the old guards and spins while the payment is prepared; Edit keeps every field',()=>{
 assert.match(view({sendDisabled:true}),/<button type="button" class="stock-primary" disabled="">Send 1,000 sats<\/button>/);
 const busy=view({busy:true});
 assert.ok(busy.includes('aria-busy="true"')&&busy.includes('Preparing…'));
 assert.match(busy,/<button type="button" class="stock-ghost" disabled="">Edit<\/button>/);
 const wallet=page();
 assert.match(wallet,/sendDisabled=\{busy\|\|restoring\.current\|\|!synced\|\|quoting\|\|!to\.trim\(\)\|\|\(!amount&&!isInvoice\(to\)\)\|\|sendBlocked\|\|!!recipientError\|\|!!carrierError\}/,'the old confirm\'s guards');
 const edit=/const editPayment=\(\)=>\{([^\n]*?)\};/.exec(wallet)?.[1]??'';
 assert.ok(edit.includes('quotes.clear()')&&edit.includes('amountNode.current?.focus()'));
 assert.doesNotMatch(edit,/set(To|Amount|AssetId|WithSats)\(/,'no field is touched');
});

test('Max fills the largest amount the form says can be sent, and only when there is one',()=>{
 const max=(o:Partial<Parameters<typeof sendMax>[0]>={})=>sendMax({synced:true,maxSend:1_234_567n,decimals:0,to:'',...o});
 assert.equal(max(),'1234567');
 assert.equal(sendAmount(max()!),1_234_567n,'it reads back as the same sats');
 assert.equal(max({asset:{assetId:'a',shielded:5n,unshielded:9n},maxSend:1_250_000n,decimals:6}),'1.25','an asset in the pool: its private limit');
 assert.equal(parseAssetAmount(max({asset:{assetId:'a',shielded:5n,unshielded:9n},maxSend:1_250_000n,decimals:6})!,6),1_250_000n);
 assert.equal(max({asset:{assetId:'a',shielded:0n,unshielded:2_500_000n},maxSend:0n,decimals:6}),'2.5','an asset only on Arkade: the unshielded figure');
 assert.equal(max({maxSend:0n}),undefined);
 assert.equal(max({asset:{assetId:'a',shielded:0n,unshielded:0n},maxSend:0n}),undefined);
 assert.equal(max({synced:false}),undefined);
 assert.equal(max({to:invoiceWith('x')}),undefined,'an invoice with its own amount');
 assert.equal(max({to:'lntbs1pfoo'}),undefined,'an invoice without an amount pays from one note, so the private limit is not its limit');
 assert.equal(max({to:SHROL}),'1234567','a shielded address: the private limit');
 assert.equal(max({to:UNIFIED}),'1234567','a link with a shielded leg pays it at that limit');
 for(const to of [ELSEWHERE,'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx','alice@example.com'])assert.equal(max({to}),undefined,`no Max for ${to}`);
 assert.equal(max({to:ELSEWHERE,asset:{assetId:'a',shielded:0n,unshielded:2_500_000n},maxSend:0n,decimals:6}),'2.5','an asset held only on Arkade keeps its Arkade figure');
 const form=compose();
 assert.ok(form.includes('<div className="stock-amount">{maxText&&<button type="button" className="stock-textlink stock-max" onClick={()=>setAmount(maxText!)}>Max</button>}'));
 assert.ok(form.indexOf('stock-max')<form.indexOf('<label>Amount'),'outside the label, so the field keeps its name');
});

test('the compose words: Review, Checking…, Send as a link, and the payment service sentence',()=>{
 const form=compose();
 assert.ok(form.includes(`{busy||quoting?<><span className="stock-spinner" aria-hidden="true"/>{busy?'Preparing…':'Checking…'}</>:'Review'}`));
 assert.doesNotMatch(form,/Get quote|Getting quote|Create a claim link/);
 assert.ok(form.includes('onClick={()=>setLinkReview(linkNow&&{...linkNow,at:performance.now()})}>Send as a link</button>'),'it opens the link review and moves nothing');
 assert.ok(form.includes('<p className="stock-muted">Review contacts the payment service for Lightning invoices and addresses.'));
 assert.ok(form.includes('<summary>Where each kind of payment goes</summary>'));
});

test('the swap note shows for a swap this form would review, and for nothing else',()=>{
 // lightningOn false implies a private browser, where sendLimitFor already refuses a swap, so the class and the limit answer it alone.
 assert.ok(compose().includes(`{sendClass==='swap'&&sendLimit?.reviewable!==false&&<p className="stock-muted">Review requests a Bitcoin swap quote.`),
  'not bitcoinTarget(to), which also matches a link paid privately, on Arkade, or carrying an asset');
});

test('an expired quote stays readable as expired, while read, confirm and send behave as before',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:0});
 let renders=0,clock=0;
 const quotes=pageQuotes(()=>{renders++;},()=>clock),context={wallet:{},revision:0,key:'k'};
 const expiring={...quote(),meta:{expiresAt:5},send:async()=>({})} as never;
 quotes.load(context,async()=>expiring);await new Promise(resolve=>setImmediate(resolve));
 assert.equal(quotes.read(context).expired,undefined);
 t.mock.timers.tick(5_000);
 const read=quotes.read(context);
 assert.deepEqual([read.quote,read.error,read.expired],[undefined,'The fee and total have expired. Review again for current ones.',expiring]);
 clock=10_000;assert.equal(quotes.confirmable(context),false);
 await assert.rejects(quotes.send(context,expiring),/Something changed after you reviewed this payment/);
});

test('a destination no rail can pay reads in the page\'s words, with no part of what was typed',()=>{
 const typed='alice@pay.example',line=(raw:string)=>noRailErrorText(new Error(`no rail for: ${raw}`));
 assert.equal(line('shrol1qqqq'),NO_RAIL_LINE);
 assert.equal(errorText(new Error('no rail for: shrol1qqqq')),NO_RAIL_LINE,'every page message goes through errorText');
 for(const shown of [NO_RAIL_LINE,NO_LN_ADDRESS_LINE,NO_LIGHTNING_LINE])assert.doesNotMatch(shown,new RegExp(`${typed}|rail`,'i'));
 // A rail that matched the destination and then declined says so: the wallet does pay these, and today it could not.
 assert.equal(line(typed),NO_LN_ADDRESS_LINE);
 assert.equal(line(invoiceWith('x')),NO_LIGHTNING_LINE,'nobody holding an invoice is told to ask for one');
 for(const other of [new Error('No rail for: x'),new Error('plain'),'no rail for: x',undefined,null])assert.equal(noRailErrorText(other),undefined);
});

test('a refusal that no free note covers carries its total to the form, and no other refusal does',async()=>{
 const quotes=pageQuotes(()=>{}),context={wallet:{},revision:0,key:'k'},settle=()=>new Promise(resolve=>setTimeout(resolve,0));
 quotes.load(context,async()=>{throw new NoteShortfall(50_625,50_000);});await settle();
 const short=quotes.read(context);
 assert.deepEqual([short.needs,short.error],[50_625,'This payment needs 50,625 sats with its fee. Your largest free note holds 50,000 sats.']);
 assert.deepEqual(quotes.read({...context,revision:1}),{},'a merge moves the revision, so the refusal no longer answers');
 const other={...context,key:'other'};
 quotes.load(other,async()=>{throw new Error('Could not get a Bitcoin swap quote. Check the amount and try again.');});await settle();
 assert.deepEqual([quotes.read(other).needs,quotes.read(other).error],[undefined,'Could not get a Bitcoin swap quote. Check the amount and try again.']);
});

test('a payment only its fee puts out of reach: the form refuses with the total, offers Merge, and Review returns once the notes move',async()=>{
 const two={count:2,largest:50_000n,topThree:100_000n,total:100_000n},one={count:1,largest:100_000n,topThree:100_000n,total:100_000n};
 const limitOf=(free:typeof two,needs?:bigint)=>sendLimitFor({kind:'swap',amount:50_000n,needs,free,all:free,unchecked:false,privateBrowser:false,lightning:true,unit:'sats'});
 let renders=0;const quotes=pageQuotes(()=>{renders++;}),context={wallet:{},revision:0,key:'tb1p:50000'};
 assert.deepEqual([limitOf(two).reviewable,limitOf(two).combine],[true,false],'50,000 sats look payable before the fee is quoted');
 quotes.load(context,async()=>{throw new NoteShortfall(50_625,50_000);});await new Promise(resolve=>setTimeout(resolve,0));
 const refused=quotes.read(context),shown=limitOf(two,BigInt(refused.needs!));
 assert.deepEqual([refused.error,shown.reviewable,shown.combine],
  ['This payment needs 50,625 sats with its fee. Your largest free note holds 50,000 sats.',false,true]);
 assert.ok(renders>=2,'the refusal reaches the form');
 const held={count:3,largest:100_000n,topThree:200_000n,total:200_000n};
 const waiting=sendLimitFor({kind:'swap',amount:50_000n,needs:50_625n,free:two,all:held,unchecked:false,privateBrowser:false,lightning:true,unit:'sats'});
 assert.deepEqual([waiting.line,waiting.reviewable,waiting.combine],[HELD_NOTES,false,false],'a held note that would cover the total is the reason, and merging is not the way out');
 quotes.invalidate(context,true);
 assert.equal(quotes.read(context).needs,50_625,'Review stays off while the amount, the destination and the notes are unchanged');
 assert.deepEqual([quotes.read({...context,revision:1}).needs,limitOf(one).reviewable],[undefined,true],'a merge moves the revision, so Review is on again');
});

test('a sent payment says what went where, then offers Done and Send another',()=>{
 const html=renderToStaticMarkup(createElement(SendResult,{review:paymentReview(quote(),{to:ADDRESS,name:()=>'Alice'}),onDone:()=>{},onAnother:()=>{},onBack:()=>{},onActivity:()=>{}}));
 assert.match(html,/^<div class="stock-send stock-review"><span class="stock-result-mark" aria-hidden="true"><svg [^]*?<\/svg><\/span><h3 tabindex="-1">Sent<\/h3><p class="stock-review-amount">1,000 sats<\/p><p>To Alice<\/p><p class="stock-muted">Withdraw from the pool<\/p>/);
 assert.deepEqual([...html.matchAll(/<button type="button"[^>]*>([^<]+)/g)].map(m=>m[1]),['Done','Send another']);
 assert.ok(renderToStaticMarkup(createElement(SendResult,{review:paymentReview(quote(),{to:ADDRESS}),onDone:()=>{},onAnother:()=>{},onBack:()=>{},onActivity:()=>{}})).includes('<p>To tark1qqe…qj6x</p>'),'the shortened recipient without a name');
});

test('a failed payment says Not sent with its message; one that may still land says Not confirmed yet and opens Activity',()=>{
 const result=(unknown:boolean)=>renderToStaticMarkup(createElement(SendResult,{review:paymentReview(quote(),{to:ADDRESS}),error:'Something changed after you reviewed this payment. Review it again.',unknown,onDone:()=>{},onAnother:()=>{},onBack:()=>{},onActivity:()=>{}}));
 const buttons=(html:string)=>[...html.matchAll(/<button type="button"[^>]*>([^<]+)/g)].map(m=>m[1]);
 const failed=result(false),pending=result(true);
 assert.ok(failed.includes('<h3 tabindex="-1">Not sent</h3><p class="stock-blocked" role="alert">Something changed after you reviewed this payment. Review it again.</p>'));
 assert.deepEqual(buttons(failed),['Back to payment']);
 assert.ok(pending.includes('<h3 tabindex="-1">Not confirmed yet</h3><p class="stock-caution" role="alert">This payment may still go through. The wallet couldn’t confirm it, so check Activity before you send it again.</p><details><summary>Details</summary>Something changed after you reviewed this payment. Review it again.</details><button'),'claims only what the wallet knows, then the error under Details, always');
 const own=renderToStaticMarkup(createElement(SendResult,{review:paymentReview(quote(),{to:ADDRESS}),error:'The request went out and no answer came back, so it may have run.',unknown:true,own:true,onDone:()=>{},onAnother:()=>{},onBack:()=>{},onActivity:()=>{}}));
 assert.ok(own.includes('<h3 tabindex="-1">Not confirmed yet</h3><p class="stock-caution" role="alert">The request went out and no answer came back, so it may have run.</p><button'),'the wallet\'s own may-still-go-through message is the caution itself, with no second line');
 assert.deepEqual(buttons(pending),['Open Activity','Back to payment'],'the safe action is the default when a retry could pay twice');
 assert.match(pending,/class="stock-primary">Open Activity<\/button><button type="button" class="stock-ghost">Back to payment/);
 assert.match(failed,/class="stock-primary">Back to payment<\/button>/);
});

test('Not sent needs proof: after the handle only a released verdict says nothing went in, and an unreleased one anywhere means it may',()=>{
 const released=(value:boolean,cause:unknown)=>Object.assign(new Error('wrapped',{cause}),{release:value});
 assert.equal(outcomeUnknown(new Error('pool',{cause:new SealedFetchError('outcome-unknown','The request went out and no answer came back, so it may have run.')}),false),true,'rule 1');
 assert.equal(outcomeUnknown(new Error('settle',{cause:Object.assign(new Error('deadline'),{code:'outcome-unknown'})}),false),true,'rule 1, a code anywhere in the chain');
 assert.equal(outcomeUnknown(new SealedFetchError('unavailable','no answer'),false),false);
 assert.equal(outcomeUnknown(new FetchError('down',{method:'POST'}),false),true,'rule 2');
 assert.equal(outcomeUnknown(new FetchError('down',{method:'GET'}),false),false);
 assert.equal(outcomeUnknown(new Error('outer',{cause:new Error('middle',{cause:released(false,new Error('lost'))})}),false),true,'rule 3, two causes deep, even before the handle');
 assert.equal(outcomeUnknown(new Error('outer',{cause:new Error('middle',{cause:released(true,new Error('stale-anchor'))})}),true),false,'rule 4: a released verdict two causes deep proves it');
 assert.equal(outcomeUnknown(released(true,released(false,new Error('x'))),true),true,'an unreleased verdict beats a released one');
 assert.equal(outcomeUnknown(new Error('settle timeout'),true),true,'rule 4: the SDK settle timeout once the payment exists');
 assert.equal(outcomeUnknown(new Error('The pool did not answer (network error).'),true),true);
 assert.equal(outcomeUnknown(new Error('Something changed after you reviewed this payment. Review it again.'),false),false,'before the handle a plain failure is not sent');
 assert.deepEqual(failedSend(new Error('lost',{cause:Object.assign(new Error('x'),{code:'outcome-unknown'})}),true),{unknown:true,error:'lost',own:true},'the wallet\'s own may-still-go-through message, marked as such');
 assert.deepEqual(failedSend(new Error('settle timeout'),true),{unknown:true,error:'settle timeout'});
 assert.deepEqual(failedSend(new Error('Something changed after you reviewed this payment. Review it again.'),false),{unknown:false,error:'Something changed after you reviewed this payment. Review it again.'});
});

test('a Bitcoin swap that ended without paying says where the sats are, in the panel and in the bar alike',async()=>{
 const {SwapPaymentFailedError}=await import('@arkade-os/swap');
 const ended=(outcome:string)=>new SwapPaymentFailedError('onchain-swap',outcome as never,{id:'swap-1'} as never);
 assert.deepEqual(failedSend(ended('refunded'),true),{unknown:false,error:REFUNDED_LINE});
 for(const outcome of ['refunding','lapsed','cancelled','failed']){
  const result=failedSend(ended(outcome),true);
  assert.equal(result.unknown,true,outcome);
  assert.match(result.error,/^onchain-swap: swap swap-1 ended /,'the money may still be out, so the SDK words stay');
 }
 const sheet=(error:unknown)=>{let state;const page=pageSheet(next=>{state=next;}),owner=page.begin('Bitcoin payment');owner.fail(error,outcomeUnknown(error,true));return soundbarItem({sheet:state,recovering:false,inFlight:false,recoveryLine:''});};
 assert.deepEqual(sheet(ended('refunded')),{title:'Bitcoin payment didn’t go through.',line:REFUNDED_LINE,state:'failed',steps:{title:'Bitcoin payment',steps:['Start','Done'],current:0,error:REFUNDED_LINE,unknown:false}});
 assert.equal(sheet(ended('lapsed'))!.title,'Not confirmed yet');
 assert.equal(sheet(ended('refunding'))!.title,'Not confirmed yet','a refund the SDK has only begun leaves the bar undecided too');
});

test('a payment that changed after its review is refused before anything is sent, so it reads Not sent',async()=>{
 const CHANGED='Something changed after you reviewed this payment. Review it again.';
 let sent=0;const quotes=pageQuotes(()=>{}),context={wallet:{},revision:1,key:'k'},shown={railId:'shielded',send:async()=>{sent++;}} as never;
 quotes.load(context,async()=>shown);await new Promise(resolve=>setTimeout(resolve,0));
 const error=await quotes.send(context,{...(shown as object)} as never).catch(e=>e);
 assert.deepEqual([error.message,sent,failedSend(error,false).unknown],[CHANGED,0,false]);
 const submit=page().slice(page().indexOf('const submit=()=>'),page().indexOf('started=true;'));
 assert.equal(submit.split(`throw new Error('${CHANGED}')`).length,3,'both wallet checks throw it before the payment exists');
});

test('the result shows only while Send stays open on this payment, and every way out leaves it',()=>{
 const wallet=page();
 assert.match(wallet,/runPageAction\(sheetOwner,title,start,\{[\s\S]*?failed:error=>\{handleBusy.current=false;failed\?\.\(error\);\}/,'the helper sends the sheet failure to the panel callback');
 assert.ok(wallet.includes('void run(async()=>{setSent(review&&{review});'),'the snapshot is taken only once run() has accepted the payment');
 assert.ok(wallet.includes(',routeCopy(quote.railId).title,error=>{if(review&&resultTakesPanel(sendShown.current,payment.current,review,from,draft.current)){setSent({review,result:failedSend(error,started)});sheetOwner.clear();}},()=>{owns=!!review&&resultTakesPanel(sendShown.current,payment.current,review,from,draft.current);return sameDraft(from,draft.current);},()=>{')&&wallet.includes('}).then(ok=>{if(!ok)return;if(review&&owns){setSent({review,result:{}});sheetOwner.clear();}'),'a panel that shows the outcome takes it off the status row');
 assert.match(wallet,/let started=false,owns=false,made:PaymentHandle\|undefined;const dest=to\.trim\(\);[\s\S]*?void run\(/);
 assert.match(wallet,/const handle=await quotes\.send\([^;]*\);started=true;/,'started from the moment quotes.send returned');
 assert.ok(wallet.includes('sendShown.current=sendVisible;draft.current={to,amount,assetId,withSats};useEffect(()=>{if(!sendVisible){setSent(undefined);setLinkReview(undefined);}},[sendVisible]);useEffect(()=>{setLinkReview(undefined);},[wallet]);useEffect(()=>{if(!busy)setSent(s=>s?.result?s:undefined);},[busy]);'));
 assert.ok(wallet.includes("sendVisible=tab==='send'&&(!docked||sheetOpen)"));
 assert.match(wallet,/useLayoutEffect\(\(\)=>\{\s*quotes\.invalidate\(quoteContext,sendVisible\);\s*\},\[[^\]]*sendVisible\]\)/,'dismissing the mobile sheet invalidates pending requests even when the tab stays on Send');
 assert.ok(wallet.includes('shownReview=review??(busy?sent?.review:undefined)'),'the sending state keeps the reviewed rows after the quote is spent');
 assert.ok(wallet.includes(":<>{sent?.result?<SendResult review={sent.review} {...sent.result} swap={pageSwapLine(rows,sent.review.quoteId)} onDone={()=>{setSent(undefined);if(docked)setSheetOpen(false);else selectTab('home');}} onAnother={()=>{flushSync(()=>{setSent(undefined);setTo('');setAmount('');setAssetId('');setWithSats('');});recipientNode.current?.focus();}} onBack={()=>{flushSync(()=>setSent(undefined));amountNode.current?.focus();}} onActivity={()=>{setSent(undefined);if(docked)openPanel('activity');else selectTab('activity');}}/>:shownLink?<LinkReview amount={shownLink.amount} "));
});

test('payments in flight say the balance updates once they are confirmed',()=>{
 assert.deepEqual(soundbarItem({recovering:false,inFlight:true,recoveryLine:''}),{title:'Payments in progress',line:'Your balance updates when they’re confirmed.',state:'active'});
});

test('a read that could not reach the wallet servers says so plainly; every other error keeps its words',()=>{
 class StatusError extends Error {constructor(message:string,readonly status?:number){super(message);}}
 for(const message of ['Failed to fetch','Load failed','NetworkError when attempting to fetch resource.']){
  assert.equal(readErrorText(new TypeError(message)),OFFLINE_TEXT,message);
  assert.equal(readErrorText(new StatusError(message)),OFFLINE_TEXT,`${message}, copied into a status-less pool error`);
  assert.equal(errorText(new TypeError(message)),message,'errorText itself is unchanged, so a failed write keeps its message');
 }
 assert.equal(OFFLINE_TEXT,'Can’t reach the wallet’s servers. Check your connection.','true for the pool, the Arkade server and the swap provider alike');
 assert.equal(readErrorText(new StatusError('Failed to fetch',503)),'Failed to fetch','an answer with a status is not offline');
 assert.equal(readErrorText(new FetchError('Failed to fetch',{method:'GET',url:'https://example.com/v1/indexer/x'})),errorText(new FetchError('Failed to fetch',{method:'GET',url:'https://example.com/v1/indexer/x'})));
 assert.equal(readErrorText(new SealedFetchError('outcome-unknown','The request went out and no answer came back, so it may have run.')),'The request went out and no answer came back, so it may have run.');
 assert.equal(readErrorText(new TypeError('wallet.coins is not a function')),'wallet.coins is not a function');
});

test('page reads, the startup status read and the pull sync word failures as reads, and coming online refreshes once',async()=>{
 const seen:string[]=[];
 const refresh=pageRefresh({balance:async()=>{throw new TypeError('Failed to fetch');}},(_values,errors)=>{if(errors.balance)seen.push(errors.balance);});
 await refresh.request();await refresh.close();
 assert.deepEqual(seen,[OFFLINE_TEXT]);
 const wallet=page();
 assert.ok(wallet.includes('{onError:error=>{if(!restoring.current)setStartupError(readErrorText(error));},onTerminal:error=>{if(!restoring.current)setStartupFailure(readErrorText(error));}}'));
 assert.match(wallet,/try\{await wallet\.syncIfMoved\(\);\}\s*catch\(error\)\{syncError=readErrorText\(error\);\}/);
 assert.equal(wallet.match(/setPullSyncError\(readErrorText\(error\)\)/g)?.length,2);
 assert.doesNotMatch(wallet,/setPullSyncError\(errorText\(/);
 assert.ok(wallet.includes("useEffect(()=>{const online=()=>{void refreshRef.current?.request(true);};addEventListener('online',online);return()=>removeEventListener('online',online);},[]);"));
});

test('To is the leg the quoted route pays, not the link that carried it',async()=>{
 const pays=async(raw:string,amount:number,typed=raw)=>{const quoted=await route(raw,amount);await quoted.send();return {railId:quoted.railId,shown:paymentReview(quoted,{to:typed,raw}).to,paid:paid.at(-1)};};
 assert.deepEqual(await pays(sendTarget(undefined,UNIFIED,1000n,5000n),1000,UNIFIED),{railId:'shielded',shown:SHROL,paid:SHROL});
 assert.deepEqual(await pays(sendTarget(undefined,UNIFIED,9000n,5000n),9000,UNIFIED),{railId:'shielded-withdraw',shown:ELSEWHERE,paid:ELSEWHERE},'above the private limit the link goes out on its Arkade leg');
 assert.equal((await pays(ELSEWHERE,1000)).shown,ELSEWHERE,'a plain address is unchanged');
 assert.equal(paidTo({railId:'ark'},UNIFIED,'typed'),ELSEWHERE,'the SDK Arkade rail pays arkTarget');
 const btc='tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
 for(const railId of ['onchain','shielded-exit'])assert.equal(paidTo({railId},`bitcoin:${btc}?ark=${ELSEWHERE}`,'typed'),btc,railId);
 assert.equal(paidTo({railId:'lnurl-lightning'},'alice@example.com',' alice@example.com '),'alice@example.com','a Lightning address is unchanged');
 assert.equal(paidTo({railId:'something-new'},UNIFIED,UNIFIED),UNIFIED,'a rail it cannot map shows what was typed');
 assert.equal(paidTo({railId:'shielded'},'not an address',' typed '),'typed','a leg that will not parse falls back too');
 const named=paymentReview({railId:'shielded',amount:1,fee:0,total:1},{to:UNIFIED,raw:UNIFIED,name:to=>to===SHROL?'Bob':undefined});
 assert.deepEqual([named.to,named.name],[SHROL,'Bob'],'the contact is looked up by the destination');
 assert.ok(page().includes('paymentReview(shownQuote,{to,raw:sendTarget(sendAsset,to,assetId?units:sendSats,maxSend),name:dest=>contactNameOf(names,dest)??contactNameOf(names,to.trim()),'),'the same raw the request carries');
});

test('a unified link above the private limit is still paid only at the amount it asks for',async()=>{
 let quoted=0;const router=new PaymentRouter({wallet:{},prefs:{priority:SHIELDED_PRIORITY}} as never).use({id:'shielded-withdraw',match:()=>true,quote:async()=>{quoted++;return quote() as never;}});
 const link=`${UNIFIED}&amount=0.0001`,leg=sendTarget(undefined,link,20_000n,15_000n);
 assert.equal(leg,ELSEWHERE,'the leg it goes out on names no amount');
 await assert.rejects(pagePaymentRoute(router,{raw:leg,amount:20_000},undefined,link),/asks for 10,000 sats, not the 20,000 sats typed/);
 assert.equal(quoted,0);
 assert.equal((await pagePaymentRoute(router,{raw:leg,amount:10_000},undefined,link)).railId,'shielded-withdraw');
});

test('on phones Bitcoin shows its funding result and other sheets close only after the handle exists',()=>{
 const wallet=page(),submit=wallet.slice(wallet.indexOf('const submit=()=>'),wallet.indexOf('const shownQuote='));
 assert.doesNotMatch(submit,/finally\{[^}]*setSheetOpen/,'a throw no longer closes the sheet');
 assert.match(submit,/const handle=await quotes\.send\(\{\.\.\.quoteContext,revision:funds\.watch\.update\(currentCoins\)\},quote\);started=true;made=handle;if\(mounted\.current&&quote\.railId!=='onchain-swap'\)setSheetOpen\(false\);setSent\(s=>s&&\{\.\.\.s,started:true\}\);return handle;/);
 assert.equal(submit.match(/setSheetOpen\(false\)/g)?.length,1);
});

test('dismissing the status row removes only what it shows: the failure, never a later action',()=>{
 const seen:unknown[]=[],sheet=pageSheet(state=>seen.push(state));
 sheet.begin('Private payment').fail(new Error('Something changed after you reviewed this payment. Review it again.'));
 assert.equal((seen.at(-1) as {error?:string}).error,'Something changed after you reviewed this payment. Review it again.');
 sheet.clear();
 assert.equal(seen.at(-1),undefined);
 sheet.begin('Shielding').update(s=>({...s,current:1}));
 assert.equal((seen.at(-1) as {title:string}).title,'Shielding','a later action shows as before');
});

test('Max is 13px/600 on the label line, its button itself grown to a touch target, and the review amount keeps its gap',()=>{
 const glass=sheets();
 assert.ok(glass.includes('.stock-page .stock-card button.stock-max{position:absolute;top:-14px;right:-8px;padding:14px 8px 5px 14px;color:var(--or-ink);font-size:13px;font-weight:600}'),'padding offset by the same amounts, so the text does not move');
 assert.doesNotMatch(glass,/stock-max::after/,'the glass styles hide these pseudo-elements, so a ::after target is dead');
 assert.ok(glass.includes('.stock-page .stock-review dd.stock-review-amount{margin:2px 0 14px}'),'out-ranks the amount rule\'s margin:0');
});

test('the review says Preparing… until the payment exists and Sending… after it, disabled in both',()=>{
 const button=(html:string)=>/<button type="button" class="stock-primary"[^>]*>(?:<span[^>]*><\/span>)?([^<]+)<\/button>/.exec(html);
 const preparing=button(view({busy:true})),sending=button(view({busy:true,started:true}));
 assert.equal(preparing?.[1],'Preparing…');assert.match(preparing![0],/disabled=""/);
 assert.equal(sending?.[1],'Sending…');assert.match(sending![0],/disabled=""/);
 const wallet=page();
 assert.ok(wallet.includes("started=true;made=handle;if(mounted.current&&quote.railId!=='onchain-swap')setSheetOpen(false);setSent(s=>s&&{...s,started:true});return handle;"));
 assert.ok(wallet.includes('<SendReview review={shownReview} started={!!sent?.started} '));
});

test('a scan, paste or payment link clears a shown result, and a payment it replaced cannot show its result later',()=>{
 const wallet=page(),fill=wallet.slice(wallet.indexOf('const fill=(code:string,replace=false)=>{'),wallet.indexOf('const paste='));
 assert.ok(fill.startsWith('const fill=(code:string,replace=false)=>{\n  payment.current=undefined;setSent(undefined);'.replace('\n',wallet.includes('\r\n')?'\r\n':'\n')),'before any field is written, on every path through fill');
 for(const caller of ['if(text.trim())fill(text);','fill(pendingLink.code,pendingLink.replace)','fill(paymentRequest.uri,true)','setScanning(false);fill(code);'])assert.ok(wallet.includes(caller),caller);
 assert.equal(wallet.match(/[^.\w]fill\(/g)?.length,4,'those four callers and no other');
 assert.ok(wallet.includes('void run(async()=>{setSent(review&&{review});payment.current=review;'));
 assert.equal(wallet.match(/resultTakesPanel\(sendShown\.current,payment\.current,review,from,draft\.current\)/g)?.length,3,'success, failure and funded each check the payment still on screen');
});

test('Send as a link opens a review; only its Create link mints, after the settle guard, and Edit keeps the fields',()=>{
 let created=0,edited=0;
 const html=renderToStaticMarkup(createElement(LinkReview,{amount:'1,000 sats',onCreate:()=>{created++;},onEdit:()=>{edited++;}}));
 assert.ok(html.includes('<h3 tabindex="-1">Review link</h3>'));
 assert.deepEqual(rows(html),['You send','To','Fee','Total','Route']);
 assert.ok(html.includes('<dt>You send</dt><dd class="stock-review-amount">1,000 sats</dd><dt>To</dt><dd>Whoever opens the link first</dd>'),'plain words, no code element');
 assert.ok(html.includes(line('Fee','None')+line('Total','1,000 sats')),'a link spend has no fee: its outputs are the link and the change');
 assert.ok(html.includes(`<dt>Route</dt><dd><b>Claim link</b><small>${LINK_LINE}</small></dd>`));
 assert.equal(LINK_LINE,'Anyone with this link can claim it until it is claimed; you can take it back before then.');
 assert.doesNotMatch(html,/<(input|select|textarea|form|code)\b/,'Enter has nothing to submit');
 assert.equal(html.match(/<button /g)?.length,html.match(/<button type="button"/g)?.length);
 assert.deepEqual([...html.matchAll(/<button type="button"[^>]*>([^<]+)/g)].map(m=>m[1]),['Create link','Edit']);
 assert.match(renderToStaticMarkup(createElement(LinkReview,{amount:'1 sats',disabled:true,onCreate:()=>{},onEdit:()=>{}})),/class="stock-primary" disabled="">Create link/);
 assert.equal(settledAfter(1000,1000+QUOTE_SETTLE_MS-1),false,'a double click of Send as a link cannot land on Create link');
 assert.equal(settledAfter(1000,1000+QUOTE_SETTLE_MS),true);
 const wallet=page();
 assert.equal(wallet.match(/void mintLink\(\)/g)?.length,1,'mintLink is reached from one place');
 assert.ok(wallet.includes('onCreate={()=>{if(!settledAfter(shownLink.at,performance.now()))return;setLinkReview(undefined);void mintLink();}}'));
 assert.ok(wallet.includes('disabled={busy||restoring.current||!synced||!amount||sendBlocked}'),'today\'s guards on Create link');
 assert.ok(wallet.includes('onEdit={()=>{flushSync(()=>setLinkReview(undefined));amountNode.current?.focus();}}'));
 assert.ok(wallet.includes('<p className="stock-muted">{LINK_LINE}</p>'),'one sentence for the review and the minted link');
 assert.ok(wallet.includes('payment.current=undefined;setSent(undefined);setLinkReview(undefined);'),'a field change from outside drops it');
 assert.ok(wallet.includes('useEffect(()=>{if(!sendVisible){setSent(undefined);setLinkReview(undefined);}},[sendVisible]);'),'leaving Send drops it');
 assert.ok(wallet.includes('useEffect(()=>{setLinkReview(undefined);},[wallet]);'),'a wallet change drops it');
});

test('a link paid over Lightning shows its invoice, shortened, and that invoice\'s memo',()=>{
 const bolt11=invoiceWith('Two coffees'),link=`bitcoin:tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx?amount=0.000021&lightning=${bolt11}`;
 assert.equal(paidTo({railId:'lightning'},link,link),invoiceTarget(link),'the extractor the swap\'s lightning rail applies to req.raw');
 assert.equal(paidTo({railId:'lightning'},link,link),bolt11);
 const review=paymentReview(quote({railId:'lightning',amount:2100,fee:21,total:2121}),{to:link,raw:link}),html=view({review});
 assert.equal(review.memo,'Two coffees','read from the destination shown, not the typed link');
 assert.ok(html.includes(`<code>${bolt11.slice(0,8)}…${bolt11.slice(-4)}</code>`)&&!html.includes('bitcoin:'));
 assert.equal(paidTo({railId:'lnurl-lightning'},'alice@example.com','alice@example.com'),'alice@example.com','a Lightning address stays as typed');
});

test('an asset send totals the asset, with the sats that leave beside it, and never a bare 0 sats',()=>{
 const withSats=view({review:paymentReview(quote({amount:330,fee:12,total:342}),{to:ADDRESS,asset:'1.5 USDT'})});
 assert.ok(withSats.includes(line('Total','1.5 USDT and 342 sats')));
 const alone=view({review:paymentReview(quote({amount:0,total:0}),{to:'shrol21x',asset:'1.5 USDT'})});
 assert.ok(alone.includes(line('Total','1.5 USDT')));
 assert.doesNotMatch(alone,/0 sats/);
 assert.ok(view().includes(line('Total','1,000 sats')),'a sats payment is unchanged');
});

test('expiry swaps the label of the same button slot, and a mounting review takes focus on its heading',()=>{
 type El={type:unknown;key:string|null;props:{children?:unknown;tabIndex?:number;ref?:unknown}};
 const tree=(props:Partial<Parameters<typeof SendReview>[0]>)=>(SendReview({review:paymentReview(quote(),{to:ADDRESS}),onSend:()=>{},onEdit:()=>{},onReviewAgain:()=>{},...props}) as unknown as El).props.children as (El|false|undefined)[];
 const live=tree({}),expired=tree({expired:'The fee and total have expired. Review again for current ones.'});
 assert.equal(live.length,expired.length,'the alert slot holds its place when empty, so no sibling shifts');
 const slot=live.findIndex(child=>child&&child.type==='button');
 assert.deepEqual([(live[slot] as El).type,(expired[slot] as El).type,(live[slot] as El).key,(expired[slot] as El).key],['button','button',null,null],'same type, same index, no key: React keeps the DOM node, so focus on Send stays on Review again');
 const heading=live[0] as El;
 assert.deepEqual([heading.type,heading.props.tabIndex,typeof (heading as {props:{ref?:unknown}}).props.ref],['h3',-1,'function'],'Back to payment that lands on a still-live review focuses its heading as it mounts');
});

test('a link review belongs to the exact amount it opened for: once that changes it is gone, and only a new press opens another',()=>{
 const opened={amount:'1 X',key:'x:1',at:1000},same={amount:'1 X',key:'x:1'};
 assert.equal(keptLinkReview(opened,same),opened);
 let state:typeof opened|undefined=opened;
 for(const now of [undefined,{amount:'1 X',key:'x:1000000'},{amount:'5 sats',key:'btc:5'}]){
  state=keptLinkReview(opened,now);assert.equal(state,undefined,JSON.stringify(now));
 }
 state=keptLinkReview(keptLinkReview(opened,undefined),same);
 assert.equal(state,undefined,'typing the same amount again does not bring it back');
 const fresh={...same,at:5000};
 assert.equal(keptLinkReview(fresh,same),fresh,'a new press opens a fresh one');
 assert.deepEqual([settledAfter(fresh.at,fresh.at+QUOTE_SETTLE_MS-1),settledAfter(fresh.at,fresh.at+QUOTE_SETTLE_MS)],[false,true],'with a fresh guard');
 const wallet=page();
 assert.ok(wallet.includes('shownLink=keptLinkReview(linkReview,linkNow)'),'shown only while the form yields the same amount');
 assert.ok(wallet.includes('useEffect(()=>{if(linkReview&&!keptLinkReview(linkReview,linkNow))setLinkReview(undefined);},[linkReview,linkNow?.key,linkNow?.amount]);'),'and dropped the moment it does not');
 assert.ok(wallet.includes("linkNow=linkAmount===undefined?undefined:{amount:linkAmount,key:assetId?`${assetId}:${units}`:`btc:${sendSats}`}"),'the atomic amount the mint reads, not only its text');
});

test('an expired review drops its Valid until row; the caution already says it expired',()=>{
 const review=paymentReview(quote({meta:{expiresAt:1_900_000_000}}),{to:ADDRESS});
 assert.ok(rows(view({review})).includes('Valid until'));
 assert.deepEqual(rows(view({review,expired:'The fee and total have expired. Review again for current ones.'})),['You send','To','Fee','Total','Route']);
});

test('a memo past MEMO_FOLD, about three lines on a phone, folds into a native disclosure clamped to two lines with a Show all cue; a shorter one renders as before',()=>{
 const memoOf=(memo:string)=>view({review:{...paymentReview(quote({railId:'lightning'}),{to:ADDRESS}),memo}});
 assert.equal(MEMO_FOLD,96);
 const fits='m'.repeat(MEMO_FOLD),long='m'.repeat(MEMO_FOLD+1);
 assert.ok(memoOf(fits).includes(`<dt>Invoice memo</dt><dd>${fits}</dd>`));
 assert.doesNotMatch(memoOf(fits),/<details/);
 const folded=memoOf(long);
 assert.ok(folded.includes(`<dt>Invoice memo</dt><dd><details class="stock-review-memo"><summary><span>${long}</span></summary></details></dd>`));
 assert.equal(folded.split(long).length-1,1,'the whole memo, once');
 assert.equal(view(),view({review:paymentReview(quote(),{to:ADDRESS})}),'no memo: unchanged');
 assert.doesNotMatch(view(),/<details/);
 const glass=sheets();
 assert.ok(glass.includes('.stock-page .stock-review .stock-review-memo>summary{list-style:none;cursor:pointer}.stock-page .stock-review .stock-review-memo>summary::-webkit-details-marker{display:none}'));
 assert.ok(glass.includes('.stock-page .stock-review .stock-review-memo>summary>span{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}.stock-page .stock-review .stock-review-memo[open]>summary>span{display:block}'),'the clamp sits on the span');
 assert.ok(glass.includes('.stock-page .stock-review .stock-review-memo>summary:focus-visible{outline:2px solid var(--or);outline-offset:2px}'),'the ring the page gives other summary text');
 assert.ok(glass.includes(".stock-page .stock-review .stock-review-memo>summary::after{content:'Show all';display:block;margin-top:3px;font-size:13px;font-weight:560;line-height:18px;color:var(--or-ink)}.stock-page .stock-review .stock-review-memo[open]>summary::after{content:'Show less'}"),'the look .stock-more summary has');
});

test('the secondary action of the review and result panels is a full-width stack under the primary, and no other ghost changes',()=>{
 const glass=sheets();
 assert.ok(glass.includes('.stock-page .stock-review>button.stock-ghost{justify-self:stretch;width:100%;border-radius:16px;min-height:47px}'));
 assert.equal(glass.match(/stock-review>button\.stock-ghost/g)?.length,1,'one selector');
 const panels=[view(),renderToStaticMarkup(createElement(LinkReview,{amount:'1 sats',onCreate:()=>{},onEdit:()=>{}})),...[{},{funded:true},{error:'x'},{error:'x',unknown:true}].map(props=>renderToStaticMarkup(createElement(SendResult,{review:paymentReview(quote(),{to:ADDRESS}),onDone:()=>{},onAnother:()=>{},onBack:()=>{},onActivity:()=>{},...props})))];
 for(const html of panels)if(html.includes('stock-ghost'))assert.match(html,/^<div class="stock-send stock-review">(?:(?!<div).)*<button type="button" class="stock-ghost"/,'a direct child of the panel');
 const review=readFileSync(new URL('../app/src/SendReview.tsx',import.meta.url),'utf8');
 assert.equal(review.match(/className="stock-send stock-review"/g)?.length,5,'review, link review, funded, sent and failed panels');
 assert.doesNotMatch(readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8'),/stock-review"/,'no other panel wears the class');
});

test('a funded swap never offers a repeat payment or a success checkmark',()=>{
 const review=paymentReview(quote({railId:'onchain-swap',amount:1000,fee:90,total:1090}),{to:'tb1ptest'});
 assert.match(view({review}),/Bitcoin swap.*public on Bitcoin/);
 const html=renderToStaticMarkup(createElement(SendResult,{review,funded:true,onDone:()=>{},onAnother:()=>{},onBack:()=>{},onActivity:()=>{}}));
 assert.match(html,/Swap funded.*Open Activity/);
 assert.doesNotMatch(html,/stock-result-mark|>Sent<|Send another|Back to payment/);
 for(const place of [view({review}),html])assert.ok(place.includes(SWAP_LAST_STEP),'the review and the funded panel both say who finishes the payment');
 assert.match(SWAP_LAST_STEP,/until Activity says Confirmed/,'the row appears while the last step is still to come, so the sentence names the status that follows it');
 assert.match(page(),/outcome==='claimed'\?'Confirmed'/,'and that is the status Activity gives a swap this wallet has paid');
 assert.doesNotMatch(html,/keep using your wallet/,'nothing invites closing the wallet while the last step is still this wallet’s');
});

test('a funded swap is remembered like a paid one, and its panel still takes how the swap ended',()=>{
 const wallet=page(),submit=wallet.slice(wallet.indexOf('const submit=()=>'),wallet.indexOf('const shownQuote='));
 assert.ok(submit.includes('const remember=()=>{recordRecent(storage,dest);setContactsRevision(n=>n+1);if(contactAddressError(dest)===undefined&&contactNameOf(names,dest)===undefined)setOffer(dest);};'));
 assert.equal(submit.match(/remember\(\);/g)?.length,2,'a funded swap records the payee and offers the contact, as a settled payment does');
 assert.ok(submit.includes('const show=(result:{error?:string;unknown?:boolean;own?:boolean})=>setSent(s=>review?swapEnded(s,review,result):s);'));
 assert.ok(submit.includes('if(made)void made.settled().then(()=>show({}),error=>show(failedSend(error,true)));'),'the shown funded panel becomes the sent or the not-sent result');
 const review={railId:'onchain-swap'} as never,shown={review,result:{funded:true}};
 assert.deepEqual(swapEnded(shown,review,{}),{review,result:{}},'the funded panel of this payment takes its end');
 assert.deepEqual(swapEnded(shown,{railId:'onchain-swap'} as never,{}),shown,'another payment’s does not');
 const already={review,result:{error:'x'}};
 assert.deepEqual(swapEnded(already,review,{}),already,'a panel that already said how it ended is left alone');
 assert.equal(swapEnded(undefined,review,{}),undefined,'and a dismissed panel does not come back');
 assert.ok(submit.indexOf('if(sameDraft(from,draft.current))setAmount(\'\');')<submit.indexOf('if(made)void'),'the amount does not stay in the form, which is also why the draft cannot guard the swap’s end');
 assert.ok(submit.includes('setSent({review,result:{funded:true}})')&&!submit.includes('result:{funded:true,'),'the funded result says funded and nothing more');
 assert.ok(wallet.includes('funded:()=>{handleBusy.current=false;if(mounted.current&&!restoring.current)funded?.();},'),'run passes the funded callback on');
});

test('the funded panel and the Activity row say the same thing about the last step, with the date only when it is not today',()=>{
 const seconds=(d:Date)=>Math.floor(d.getTime()/1000);
 const payBy=seconds(new Date(2026,0,5,14,5)),refundFrom=seconds(new Date(2026,0,5,16,30));
 const clock=(at:number)=>new Date(at*1000).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'});
 const day=(at:number)=>new Date(at*1000).toLocaleDateString(undefined,{month:'short',day:'numeric'});
 const times={payBy,refundFrom};
 const open=swapTimeLine(times,new Date(2026,0,5,9,30).getTime())!;
 assert.ok(open.includes(clock(payBy))&&open.includes(clock(refundFrom)),'both times are named');
 assert.ok(!open.includes(day(payBy)),'a time today needs no date');
 assert.match(open,/keep it open until/);
 const night=swapTimeLine(times,new Date(2026,0,4,23,50).getTime())!;
 assert.ok(night.includes(`${day(payBy)} ${clock(payBy)}`)&&night.includes(`${day(refundFrom)} ${clock(refundFrom)}`),'tomorrow carries its date');
 const late=swapTimeLine(times,(payBy+1)*1000)!;
 assert.ok(!late.includes('did not happen'),'the clock alone never names a payment failed');
 assert.match(late,/If this wallet did not make it/);
 const failed=swapTimeLine({...times,unpaid:true},(payBy+1)*1000)!;
 assert.match(failed,/did not happen/);assert.match(failed,/open this wallet after that time/);
 assert.ok(failed.includes(clock(refundFrom)),'and says from when the sats come back');
 const out=swapTimeLine({...times,claimSent:true},(payBy+1)*1000)!;
 assert.match(out,/on its way/);assert.ok(!out.includes('did not happen'),'a claim that may be public is never a failure');
 assert.equal(swapTimeLine({},Date.now()),undefined,'without a time there is no sentence');
 const review=paymentReview(quote({railId:'onchain-swap',amount:1000,fee:90,total:1090,meta:{quoteId:'q-1'}}),{to:'tb1ptest'});
 assert.equal(review.quoteId,'q-1');
 const html=renderToStaticMarkup(createElement(SendResult,{review,funded:true,swap:open,onDone:()=>{},onAnother:()=>{},onBack:()=>{},onActivity:()=>{}}));
 assert.ok(html.includes(open),'the panel says it');
 assert.ok(!html.includes(SWAP_LAST_STEP),'instead of the sentence that guesses an hour');
 const row:Activity={id:'shielded-bitcoin:send:q-1',amount:-1090,createdAt:1,settled:false,txs:[],intent:{kind:'onchain-swap',outcome:'pending',metadata:times}};
 assert.equal(pageSwapLine([row],'q-1',new Date(2026,0,5,9,30).getTime()),open,'and Activity says the same');
 assert.equal(pageSwapLine([row],'other'),undefined);
 assert.equal(pageSwapLine([{...row,intent:{...row.intent!,outcome:'claimed'}}],'q-1'),undefined,'a paid swap has no last step left');
 assert.equal(pageSwapLine([{...row,intent:{...row.intent!,metadata:{...times,claimSent:true}}}],'q-1',(payBy+1)*1000),out,'and both say the same about a claim that may be public');
 const wallet=page();
 assert.ok(wallet.includes("const swapLine=kind==='onchain-swap'&&item.intent?.outcome==='pending'?swapTimeLine(item.intent.metadata??{}):undefined;"));
 assert.ok(wallet.includes('{swapLine&&<><dt>Last step</dt><dd>{swapLine}</dd></>}'),'the row carries it');
 assert.ok(wallet.includes('swap={pageSwapLine(rows,sent.review.quoteId)}'),'and the funded panel takes it from the same row');
});

test('a long memo is measured once while folded, and shown plain when its two lines already hold it',()=>{
 const source=readFileSync(new URL('../app/src/SendReview.tsx',import.meta.url),'utf8');
 assert.match(source,/useLayoutEffect\(\(\)=>\{const el=span\.current;if\(el&&el\.scrollHeight<=el\.clientHeight\)setFits\(true\);\},\[\]\);/,'measured before paint, once, closed');
 assert.ok(source.includes('<dd><Memo key={review.memo} text={review.memo}/></dd>'),'keyed by its text, so a new memo is measured afresh');
 assert.match(source,/fits\|\|\[\.\.\.text\]\.length<=MEMO_FOLD\?<>\{text\}<\/>:<details className="stock-review-memo"><summary><span ref=\{span\}>\{text\}<\/span><\/summary><\/details>/);
});

test('a settling payment takes the Send panel only while Send shows, it still owns the panel, and the draft is the one it was sent from',()=>{
 const sent={to:'shrol21abc',amount:'1000',assetId:'',withSats:''},payment={},other={};
 assert.equal(resultTakesPanel(true,payment,payment,sent,{...sent}),true);
 for(const change of [{to:'shrol21xyz'},{amount:'1001'},{assetId:'ee'.repeat(34)},{withSats:'500'}])assert.equal(resultTakesPanel(true,payment,payment,sent,{...sent,...change}),false,JSON.stringify(change));
 assert.equal(resultTakesPanel(false,payment,payment,sent,sent),false,'Send hidden');
 assert.equal(resultTakesPanel(true,other,payment,sent,sent),false,'another payment owns the panel');
 assert.equal(resultTakesPanel(true,undefined,payment,sent,sent),false,'a fill dropped the owner');
 assert.equal(resultTakesPanel(true,payment,payment,sent,{...sent,amount:'1000'}),true,'the same text typed back');
 const wallet=page(),submit=wallet.slice(wallet.indexOf('const submit=()=>'),wallet.indexOf('const shownQuote='));
 assert.ok(submit.includes('return;const from=draft.current;let started=false,owns=false,made:PaymentHandle|undefined;'),'the draft is captured in submit before the send');
 assert.ok(submit.includes('error=>{if(review&&resultTakesPanel(sendShown.current,payment.current,review,from,draft.current)){setSent({review,result:failedSend(error,started)});sheetOwner.clear();}}'),'the failure goes through it');
 assert.ok(submit.includes(',()=>{owns=!!review&&resultTakesPanel(sendShown.current,payment.current,review,from,draft.current);return sameDraft(from,draft.current);},()=>{')&&submit.includes('}).then(ok=>{if(!ok)return;if(review&&owns){setSent({review,result:{}});sheetOwner.clear();}'),'the success is decided through it at settle, and the callback refuses the amount reset exactly when the draft changed');
 assert.ok(wallet.includes('draft.current={to,amount,assetId,withSats};'),'written during render, like sendShown');
 assert.ok(wallet.includes("settled:()=>{handleBusy.current=false;const kept=settled?.()===false;if(!kept&&mounted.current&&!restoring.current)setAmount('');},"),'run calls back before its own amount reset, and clears only when the callback did not refuse');
 assert.ok(wallet.includes('settled?:()=>boolean|void'),'callers without a settle callback clear as today');
});

test('the draft comparison stands alone: the same four fields are the same draft, any edit is another',()=>{
 const sent={to:'shrol21abc',amount:'1000',assetId:'',withSats:''};
 assert.equal(sameDraft(sent,{...sent}),true);
 assert.equal(sameDraft(sent,{...sent,amount:'1000'}),true,'the same text typed back');
 for(const change of [{to:'shrol21xyz'},{amount:''},{amount:'2000'},{assetId:'ee'.repeat(34)},{withSats:'500'}])assert.equal(sameDraft(sent,{...sent,...change}),false,JSON.stringify(change));
 const source=readFileSync(new URL('../app/src/SendReview.tsx',import.meta.url),'utf8');
 assert.ok(source.includes('resultTakesPanel=(shown:boolean,owner:unknown,payment:unknown,sent:SendDraft,now:SendDraft)=>shown&&owner===payment&&sameDraft(sent,now);'),'the panel rule uses it');
});
