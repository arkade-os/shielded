import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {Children,createElement,isValidElement,type ReactNode} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {registerHooks} from 'node:module';
import {bitcoinRequest,bitcoinReceiveTerms} from '../app/src/bitcoin-receive.ts';
import {payTarget} from '../app/src/rollup-client.ts';
import {parseAssetAmount} from '../app/src/wallet-assets.ts';

registerHooks({load:(url,context,next)=>url.endsWith('.css')?{format:'module',source:'export {}',shortCircuit:true}:next(url,context)});
const {ReceivePortal,amountQrValue,keptInvoice,needsInvoice,receiveAmount,invoiceRequestAmount,typedAmount}=await import('../app/src/wallet-receive.tsx');
const recipients=[
 ['shielded','shrol_example','shielded','shrol_example'],
 ['arkade','tark_example','ark','tark_example'],
] as const;
const amounts=[
 ['1','0.00000001'],
 ['12','0.00000012'],
 ['330','0.00000330'],
 ['12345678','0.12345678'],
 ['100000000','1.00000000'],
 ['9999999999','99.99999999'],
] as const;

test('the shared amount form covers every receive tab',()=>{
 for(const mode of ['unified','shielded','arkade','bitcoin'] as const){
  const rendered=renderToStaticMarkup(createElement(ReceivePortal,{mode,payload:mode,value:'placeholder',description:'Test receive',amount:'330',onAmount:()=>{},onModeChange:()=>{}}));
  assert.match(rendered,/aria-label="Exact amount in sats"/);
 }
});

test('without unified, the portal offers shielded and arkade only',()=>{
 const tabs=(unified?:boolean)=>{const rendered=renderToStaticMarkup(createElement(ReceivePortal,{...(unified===undefined?{}:{unified}),mode:'shielded',payload:'shielded',value:'shrol_example',description:'Test receive',onModeChange:()=>{}}));return [[...rendered.matchAll(/id="receive-tab-(\w+)"/g)].map(m=>m[1]),/--glass-count:(\d)/.exec(rendered)?.[1]];};
 assert.deepEqual(tabs(false),[['shielded','arkade'],'2']);
 assert.deepEqual(tabs(),[['unified','shielded','arkade','bitcoin'],'4']);
});

test('the receive strip lays out one column per offered tab, as its lens does',()=>{
 const pill=/\.receive-pill\{[^}]*\}/.exec(readFileSync(new URL('../app/src/wallet-receive.css',import.meta.url),'utf8'))?.[0]??'';
 assert.match(pill,/grid-template-columns:repeat\(var\(--glass-count,3\),minmax\(0,1fr\)\)/);
});

test('Bitcoin receive uses a BIP21 path, with no Arkade or shielded identity, and no assets',()=>{
 const address='tb1pqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0slua5fd';
 for(const [amount,btc] of amounts){
  const uri=amountQrValue('bitcoin',address,amount);
  assert.equal(uri,`bitcoin:${address}?amount=${btc}`);
  assert.deepEqual(payTarget(uri!),{to:address,amount:Number(amount)});
 }
 assert.equal(amountQrValue('bitcoin',address,'330',{assetId:'11'.repeat(34),decimals:0}),undefined);
 const receipt=new AbortController(),watch={address,maxFee:100,minSats:430,expiresAt:1700,received:receipt.signal};
 assert.equal(bitcoinRequest(watch,1_699_999),watch);
 assert.equal(bitcoinRequest(watch,1_700_000),undefined);
 receipt.abort();
 assert.equal(bitcoinRequest(watch,1_699_999),undefined);
});

test('closing Receive releases the Bitcoin request while backgrounding or editing the amount only gates startup',()=>{
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 const available=/const bitcoinAvailable=([^,;]+)/.exec(wallet)?.[1]??'';
 assert.match(available,/\breceiveOpen\b/);
 assert.doesNotMatch(available,/pageVisible|hidden|tooSmall/);
 assert.match(wallet,/useBitcoinReceive\(bitcoinAvailable\?wallet\?\.swaps:undefined,bitcoinAllowed&&receiveMode==='bitcoin'&&pageVisible&&!hidden\)/);
});

test('the Bitcoin view waits on the shared start state and keeps a refused request’s cause under Details',()=>{
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes(':bitcoin.error??receiveStatus.startupStatus??\'Registering a fresh address…\''));
 assert.ok(wallet.includes('{!receiveBlocked&&receiveStatus.showStartupFailure&&<section className="stock-warning" role="alert"><span>Lightning couldn’t start.</span>'),'one start-failure section serves the unified and the Bitcoin view');
 assert.ok(wallet.includes('{!receiveBlocked&&receiveMode===\'bitcoin\'&&bitcoinActionable&&bitcoin.cause&&<details className="stock-more"><summary>Details</summary>{bitcoin.cause}</details>}'),'the cause appears only where its Try again does, and wears the summary the other Receive details wear');
 assert.doesNotMatch(wallet,/Bitcoin receive unavailable/);
 const source=readFileSync(new URL('../app/src/bitcoin-receive.ts',import.meta.url),'utf8');
 assert.ok(source.includes(".catch(error=>publish({error:'Couldn’t confirm a new address with the executor.',cause:error instanceof Error?error.message:String(error)}));"),'the refusal keeps the executor’s own words beside its neutral sentence');
});

test('the Bitcoin actions are offered only with a usable amount, and hand the focus to the code',()=>{
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes('const bitcoinActionable=bitcoinAllowed&&(!amountNow||requestedAmount!==undefined);'));
 for(const label of ['Try again','New Bitcoin address'])assert.ok(wallet.includes(`&&bitcoinActionable&&`)&&new RegExp(`onClick=\\{\\(\\)=>\\{flushSync\\(bitcoin\\.start\\);focusReceiveCode\\(\\);\\}\\}>${label}</button>`).test(wallet),label);
 assert.doesNotMatch(wallet,/onClick=\{bitcoin\.start\}/);
});

test('a Bitcoin address request ends with its owner: a closed sheet, an unmounted page, an expired address',()=>{
 const source=readFileSync(new URL('../app/src/bitcoin-receive.ts',import.meta.url),'utf8');
 assert.match(source,/const publish=\(update:Partial<State>\)=>\{\s*if\(active\.current\?\.request!==next\.request\|\|next\.request\.signal\.aborted\)return;/,'nothing is published for a request that is no longer the open one');
 assert.ok(source.includes('void owner.receiveBitcoin(signal).then(value=>{\n   if(signal.aborted)return;'),'an address that arrives after the request ended is dropped');
 assert.ok(source.includes("if(remaining<=0){publish({error:'This Bitcoin address expired.'});next.request.abort();return;}"),'an expired address ends its own request');
 assert.match(source,/useEffect\(\(\)=>\(\)=>\{\s*active\.current\?\.request\.abort\(\);active\.current=undefined;\s*\},\[owner\]\);/,'unmounting the page, or losing the service, ends the running request');
});

test('Bitcoin receive follows current fees within the accepted cap, including a return to the higher fee',()=>{
 const fixed={fixedSats:200,bps:0};
 assert.deepEqual(bitcoinReceiveTerms(undefined,500n),{minSats:430,tooSmall:false});
 assert.deepEqual(bitcoinReceiveTerms(fixed,500n),{minSats:630,tooSmall:true});
 assert.deepEqual(bitcoinReceiveTerms(fixed,630n),{minSats:630,tooSmall:false});
 assert.deepEqual(bitcoinReceiveTerms({fixedSats:0,bps:5000},759n),{minSats:760,tooSmall:true});
 assert.deepEqual(bitcoinReceiveTerms(fixed,undefined),{minSats:630,tooSmall:false});
 assert.equal(bitcoinReceiveTerms({fixedSats:0,bps:10_000},undefined),undefined);
 assert.equal(bitcoinReceiveTerms({fixedSats:Number.MAX_SAFE_INTEGER,bps:0},undefined),undefined);
});

test('payment URIs encode exact sats as eight decimal BTC amounts',()=>{
 for(const [mode,address,parameter]of recipients){
  for(const [amount,btc]of amounts){
   assert.equal(amountQrValue(mode,address,amount),`bitcoin:?${parameter}=${address}&amount=${btc}`);
  }
 }
});

test('empty, zero, invalid and noninteger amounts do not produce an amount QR',()=>{
 for(const [mode,address]of recipients){
  for(const amount of ['','0','00','01','-1','+1','1.5','1e3','1,000',' 330','330 ','abc','NaN','Infinity']){
   assert.equal(amountQrValue(mode,address,amount),undefined,`${mode}: ${JSON.stringify(amount)}`);
  }
 }
});

test('invalid receive input hides the QR and copy controls and keeps the recovery action',()=>{
 const action=createElement('button',{type:'button'},'Restart private receive');
 for(const [mode,address]of [['unified','alice@lnurl.example'],['bitcoin','tb1pqqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0slua5fd'],...recipients] as const)for(const amount of ['1.5','01','0','-1','1e3','1,000','10000000000']){
  const rendered=renderToStaticMarkup(createElement(ReceivePortal,{mode,payload:mode,value:address,description:'Test receive',amount,onAmount:()=>{},onModeChange:()=>{},action}));
  assert.ok(rendered.includes(`value="${amount}"`));
  assert.match(rendered,/aria-invalid="true"/);
  assert.match(rendered,/aria-describedby="receive-amount-error"/);
  assert.match(rendered,/id="receive-amount-error"[^>]*role="alert"/);
  assert.doesNotMatch(rendered,/class="stock-qr"|Copy address|Copy Lightning address|receive-share/);
  assert.match(rendered,/<div class="receive-action"><button type="button">Restart private receive<\/button><\/div>/);
  assert.equal(receiveAmount(amount),undefined);
 }
});

test('expanding a shortened Receive code names the invoice or address',()=>{
 for(const [payload,value,label] of [
  ['invoice','lntbs21u1'+'x'.repeat(60),'Show full invoice'],
  ['lightning','abcd'.repeat(13)+'@lnurl.example','Show full address'],
 ] as const){
  const rendered=renderToStaticMarkup(createElement(ReceivePortal,{mode:'unified',payload,value,onModeChange:()=>{}}));
  assert.ok(rendered.includes(`class="receive-address-value" aria-expanded="false" title="${label}"`),payload);
 }
});

test('the receive input passes pasted text to validation without rewriting it',()=>{
 type Change=(event:{target:{value:string}})=>void;
 const findInput=(node:ReactNode):Change|undefined=>{
  for(const child of Children.toArray(node)){
   if(!isValidElement<{children?:ReactNode;onChange?:Change}>(child))continue;
   if(child.type==='input')return child.props.onChange;
   const found=findInput(child.props.children);if(found)return found;
  }
 };
 let change:Change|undefined,received='';
 function Capture(){
  const view=ReceivePortal({mode:'shielded',payload:'shielded',value:'shrol_example',description:'Test receive',amount:'1',onAmount:amount=>{received=amount;},onModeChange:()=>{}});
  change=findInput(view);return view;
 }
 renderToStaticMarkup(createElement(Capture));
 assert.ok(change);
 for(const raw of ['1.5','01','-1','1e3','1,000','10000000000']){change({target:{value:raw}});assert.equal(received,raw);}
});

test('an exact amount stays behind a request control until it is asked for or already set',()=>{
 const base={mode:'shielded',payload:'shielded',value:'shrol_example',description:'Test receive',onModeChange:()=>{}} as const;
 const collapsed=renderToStaticMarkup(createElement(ReceivePortal,{...base,amount:'',onAmount:()=>{}}));
 assert.match(collapsed,/<button type="button" class="receive-amount-toggle">Request an exact amount<\/button>/);
 assert.doesNotMatch(collapsed,/Exact amount in sats|Remove amount/);
 const set=renderToStaticMarkup(createElement(ReceivePortal,{...base,amount:'330',onAmount:()=>{}}));
 assert.match(set,/aria-label="Exact amount in sats"/);assert.match(set,/aria-label="Remove amount"/);assert.doesNotMatch(set,/Request an exact amount/);
 assert.doesNotMatch(renderToStaticMarkup(createElement(ReceivePortal,base)),/Request an exact amount|Exact amount in sats/);
});

test('asking for an amount focuses the field that replaces the request, and removing it clears the amount and focuses the request again',()=>{
 type Props={children?:ReactNode;className?:string;onClick?:()=>void;ref?:(element:{focus:()=>void}|null)=>void};
 const find=(node:ReactNode,match:(props:Props,type:unknown)=>boolean):Props|undefined=>{
  for(const child of Children.toArray(node)){
   if(!isValidElement<Props>(child))continue;
   if(match(child.props,child.type))return child.props;
   const found=find(child.props.children,match);if(found)return found;
  }
 };
 const amounts:string[]=[];let view:ReactNode,focused=0;const element={focus:()=>{focused++;}};
 function Capture({amount}:{amount:string}){view=ReceivePortal({mode:'shielded',payload:'shielded',value:'shrol_example',description:'Test receive',amount,onAmount:value=>{amounts.push(value);},onModeChange:()=>{}});return view;}
 renderToStaticMarkup(createElement(Capture,{amount:''}));
 const request=find(view,props=>!!props.className?.includes('receive-amount-toggle'))!;
 request.ref!(element);assert.equal(focused,0,'rendering an open or closed amount never takes focus');
 request.onClick!();request.ref!(element);request.ref!(element);assert.equal(focused,1);
 renderToStaticMarkup(createElement(Capture,{amount:'330'}));
 const field=find(view,(_,type)=>type==='input')!,remove=find(view,props=>!!props.className?.includes('receive-amount-remove'))!;
 field.ref!(element);assert.equal(focused,1);
 remove.onClick!();assert.deepEqual(amounts,['']);field.ref!(element);assert.equal(focused,2);
});

test('copy and share form one group whose copy names what it copies, a payment link once an amount is set',()=>{
 const base={mode:'shielded',payload:'shielded',description:'Test receive',onModeChange:()=>{}} as const;
 assert.match(renderToStaticMarkup(createElement(ReceivePortal,{...base,value:'shrol_example'})),/<div class="receive-controls"><button[^>]*>Copy address<\/button><span class="visually-hidden" role="status"><\/span><\/div>/);
 assert.match(renderToStaticMarkup(createElement(ReceivePortal,{...base,value:'bitcoin:?shielded=shrol_example&amount=0.00000330',amount:'330',onAmount:()=>{}})),/<div class="receive-controls"><button[^>]*>Copy payment link<\/button><span class="visually-hidden" role="status"><\/span><\/div>/);
});

test('nothing on the receive sheet moves the QR: copy feedback overlays it, a mode change only fades, and the docked sheet keeps one height',()=>{
 const css=readFileSync(new URL('../app/src/wallet-receive.css',import.meta.url),'utf8'),glass=readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8');
 assert.match(css,/\.receive-qr-control\{position:relative/);assert.match(css,/\.receive-qr-feedback\{position:absolute/);
 assert.match(css,/@keyframes receive-appear\{from\{opacity:\.4\}\}/);
 assert.match(glass,/\.stock-page\.has-dock \.stock-panel\.is-receive\{height:/);
 assert.match(readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8'),/\(docked&&tab==='receive'\?' is-receive':''\)/);
});

test('the receive column keeps to the sheet, so a long message in the empty code box leaves it centred',()=>{
 assert.match(readFileSync(new URL('../app/src/wallet-receive.css',import.meta.url),'utf8'),/\.receive-display\{display:grid;grid-template-columns:minmax\(0,1fr\);justify-items:center;/);
});

test('empty receive amount retains address-only receiving without a validation error',()=>{
 const rendered=renderToStaticMarkup(createElement(ReceivePortal,{mode:'shielded',payload:'shielded',value:'shrol_example',description:'Test receive',amount:'',onAmount:()=>{},onModeChange:()=>{}}));
 assert.match(rendered,/class="stock-qr"/);
 assert.match(rendered,/Copy address/);
 assert.doesNotMatch(rendered,/aria-invalid="true"|receive-amount-error/);
});

test('invoice requests require a valid exact amount and known limits',()=>{
 const bounds={min:1000n,max:50000n};
 for(const amount of ['','01','1.5','0','999','50001','10000000000'])assert.equal(invoiceRequestAmount(amount,bounds),undefined,amount);
 for(const amount of ['1000','50000']){
  assert.equal(invoiceRequestAmount(amount,undefined),undefined,'limits have not loaded');
  assert.equal(invoiceRequestAmount(amount,bounds),BigInt(amount));
 }
});

test('a combined payment URI retains the preferred Arkade destination',()=>{
 assert.deepEqual(payTarget('bitcoin:?lightning=LNURL1EXAMPLE&amount=0.00000012&ark=tark_example'),{to:'tark_example',amount:12});
});

test('an address that is still loading or masked for restore cannot become an amount QR',()=>{
 for(const [mode]of recipients)for(const address of ['', ' '])assert.equal(amountQrValue(mode,address,'330'),undefined);
});

for(const [mode,address,,to]of recipients)test(`${mode} amount QRs roundtrip through the payment decoder`,()=>{
 for(const [amount]of amounts){
  const uri=amountQrValue(mode,address,amount);
  assert.ok(uri);
  assert.deepEqual(payTarget(uri),{to,amount:Number(amount)});
 }
});

test('an exact amount gets an invoice unless one for it is still in play or just failed to be made',()=>{
 const at=(amount:bigint,outcome:string)=>({amount,outcome});
 assert.equal(needsInvoice(undefined,undefined,undefined),false);
 assert.equal(needsInvoice(1000n,undefined,undefined),true);
 assert.equal(needsInvoice(1000n,at(2000n,'open'),undefined),true);
 assert.equal(needsInvoice(1000n,at(1000n,'lapsed'),undefined),true);
 for(const outcome of ['open','accepted','funding','funded','claimed','failed','needs_recovery'])assert.equal(needsInvoice(1000n,at(1000n,outcome),undefined),false,outcome);
 assert.equal(needsInvoice(1000n,undefined,1000n),false);
});

test('editing the amount keeps a payable invoice and forgets a finished one, so the same amount can be asked again',()=>{
 for(const outcome of ['open','accepted'])assert.equal(keptInvoice({amount:1000n,outcome})?.outcome,outcome);
 for(const outcome of ['funding','funded','claimed','lapsed','failed','needs_recovery'])assert.equal(keptInvoice({amount:1000n,outcome}),undefined,outcome);
 assert.equal(needsInvoice(1000n,keptInvoice({amount:1000n,outcome:'claimed'}),undefined),true);
});

test('asset request QRs carry the asset id and display units, as the Arkade wallet writes them',()=>{
 const assetId='ee'.repeat(34),asset={assetId,decimals:2};
 assert.equal(amountQrValue('arkade','tark_example','12.5',asset),'bitcoin:?ark=tark_example&assetid='+assetId+'&amount=12.5');
 assert.equal(amountQrValue('arkade','tark_example','12.50',asset),'bitcoin:?ark=tark_example&assetid='+assetId+'&amount=12.5');
 assert.equal(amountQrValue('shielded','shrol_example','12.5',asset),'bitcoin:?shielded=shrol_example&assetid='+assetId+'&amount=12.5');
 assert.equal(amountQrValue('arkade','tark_example','7',{assetId,decimals:0}),'bitcoin:?ark=tark_example&assetid='+assetId+'&amount=7');
 for(const amount of ['12.555','1,000','','0'])assert.equal(amountQrValue('arkade','tark_example',amount,asset),undefined,amount);
});

test('an asset request labels, validates and reads its amount in the asset\'s units',()=>{
 const id='ee'.repeat(34),usdt={id,label:'Tether USD (USDT) · Unverified',unit:'USDT',decimals:2},picked:string[]=[];
 const props=(amount:string,assetId=id,options:readonly typeof usdt[]=[usdt])=>({mode:'arkade',payload:'arkade',value:'tark_example',description:'Test receive',amount,onAmount:()=>{},onModeChange:()=>{},request:{options,assetId,onAsset:(chosen:string)=>{picked.push(chosen);}}}) as const;
 const html=(...args:Parameters<typeof props>)=>renderToStaticMarkup(createElement(ReceivePortal,props(...args)));
 const valid=html('12.5');
 assert.ok(valid.includes(`<select aria-label="Asset to request"><option value="">Bitcoin</option><option value="${id}" selected="">Tether USD (USDT) · Unverified</option></select>`));
 for(const part of ['aria-label="Exact amount in USDT"','placeholder="Amount in USDT"','inputMode="decimal"','aria-hidden="true">USDT</span>','class="stock-qr"'])assert.ok(valid.includes(part),part);
 assert.doesNotMatch(valid,/aria-invalid/);
 const invalid=html('12.555');
 assert.match(invalid,/aria-invalid="true"/);
 assert.ok(invalid.includes('role="alert">Enter an amount of USDT above zero, with at most 2 decimal places.</p>'));
 assert.doesNotMatch(invalid,/class="stock-qr"/);
 assert.match(html('330',''),/aria-label="Exact amount in sats"/);
 assert.ok(html('12.5','').includes('role="alert">Enter a whole number from 1 to 9,999,999,999 sats, without leading zeros.</p>'));
 assert.doesNotMatch(html('330','',[]),/<select/,'nothing to pick, no picker');
 let view:ReactNode;
 function Capture(){view=ReceivePortal(props('12.5'));return view;}
 renderToStaticMarkup(createElement(Capture));
 type Select={children?:ReactNode;onChange?:(event:{target:{value:string}})=>void};
 const select=(function find(node:ReactNode):Select|undefined{for(const child of Children.toArray(node)){if(!isValidElement<Select>(child))continue;if(child.type==='select')return child.props;const found=find(child.props.children);if(found)return found;}})(view);
 select?.onChange?.({target:{value:''}});
 assert.deepEqual(picked,['']);
});

test('a typed amount reads only in the unit it was typed in, so a tab switch never puts it in another unit\'s QR or link',()=>{
 const id='ee'.repeat(34),qr=(mode:'arkade'|'shielded',typedFor:string,inView:string)=>amountQrValue(mode,mode==='arkade'?'tark_example':'shrol_example',typedAmount('100',typedFor,inView),inView?{assetId:id,decimals:2}:undefined);
 assert.equal(qr('arkade',id,id),`bitcoin:?ark=tark_example&assetid=${id}&amount=100`);
 assert.equal(qr('shielded',id,''),undefined,'100 of the asset, then the Shielded tab showing Bitcoin: no 100-sat request');
 assert.equal(qr('arkade','',id),undefined,'100 sats, then a tab with the asset selected: no request for 100 of it');
 assert.equal(qr('shielded','',''),'bitcoin:?shielded=shrol_example&amount=0.00000100');
});

test('asset request QRs roundtrip through the payment decoder',()=>{
 const assetId='ab'.repeat(34);
 for(const [amount,decimals]of [['12.5',2],['0.01',2],['123456789',0],['0.000000000000000001',18]]as const){
  const uri=amountQrValue('arkade','tark_example',amount,{assetId,decimals})!,target=payTarget(uri);
  assert.equal(target.amount,undefined);
  assert.equal(parseAssetAmount(target.asset!.amount!,decimals),parseAssetAmount(amount,decimals));
 }
});

test('Send keeps what was typed and reads sats by Receive\'s rule, accepting only digit grouping as extra',async()=>{
 const {sendAmount}=await import('../app/src/wallet-receive.tsx');
 for(const [typed,sats] of [['1000',1000n],['1,000',1000n],['1 000',1000n],[' 12 ',12n],['1,234,567',1234567n]] as const)assert.equal(sendAmount(typed),sats,typed);
 for(const typed of ['0.5','1.5','0','-1','+1','12abc','1,5','10,00','0,500','1e3','12345678901234567890',''])assert.equal(sendAmount(typed),undefined,typed);
});

test('the Send amount field keeps raw text, ties its error to the field, and every sats reader goes through the parsed value',()=>{
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes(`onChange={e=>setAmount(e.target.value)}`),'nothing typed is dropped');
 assert.doesNotMatch(wallet,/setAmount\([^)]*replace\(/);
 assert.ok(wallet.includes('sendSats=assetId?undefined:sendAmount(amount)'));
 assert.ok(wallet.includes('||(!assetId&&!!amount&&sendSats===undefined&&'),'an invalid amount blocks the quote, the button and the claim link');
 assert.ok(wallet.includes('{amount:Number(sendSats)}')&&wallet.includes('wallet!.mintLink(assetId?units!:sendSats!,assetId||undefined)'));
 assert.doesNotMatch(wallet,/Number\(amount\)|BigInt\(amount\)/);
 assert.match(wallet,/aria-invalid=\{!!amountError\|\|undefined\} aria-describedby=\{amountError\?'stock-amount-error':undefined\}/);
 assert.match(wallet,/\{amountError&&<p id="stock-amount-error" className="stock-blocked" role="alert">\{amountError\}<\/p>\}/);
});

test('Sats with an asset keeps what was typed, may stay empty for the dust default, and otherwise reads by the amount rule',()=>{
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes('onChange={e=>setWithSats(e.target.value)}'));assert.doesNotMatch(wallet,/setWithSats\([^)]*replace\(/);
 assert.ok(wallet.includes(`carrierSats=carrier?sendAmount(carrier):undefined,carrierError=carrier&&carrierSats===undefined?SATS_AMOUNT_ERROR:''`));
 assert.ok(wallet.includes('{amount:Number(carrierSats??DUST),assets:[{assetId,amount:units!}]}'));assert.doesNotMatch(wallet,/Number\(carrier\|\|DUST\)/);
 assert.match(wallet,/name="with-sats"[^>]*aria-invalid=\{!!carrierError\|\|undefined\} aria-describedby=\{carrierError\?'stock-with-sats-error':undefined\}/);
 assert.ok(wallet.includes('{carrierError&&<p id="stock-with-sats-error" className="stock-blocked" role="alert">{carrierError}</p>}'));
 assert.match(wallet,/const quoteBlocked=[^\n]*\|\|!!carrierError\|\|/,'an invalid carrier amount blocks review');
 assert.match(wallet,/const getQuote=\(\)=>\{\s*const funds=fundsRef\.current;if\([^\n]*\|\|quoteBlocked\(busyRef\.current\)\|\|[^\n]*\)return;/,'a blocked quote exits before loading');
 assert.match(wallet,/const reviewDisabled=quoteBlocked\(busy\|\|busyRef\.current\)\|\|/,'Review shares the carrier guard');
 assert.match(wallet,/<button className="stock-primary" disabled=\{reviewDisabled\|\|sendLimit\?\.reviewable===false\}[^\n]*:'Review'\}<\/button>/,'Review is disabled while blocked');
});

test('an invoice that carries its own amount is neither blocked nor flagged by leftover text in the amount field',()=>{
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes('||(!assetId&&!!amount&&sendSats===undefined&&!invoiceCarriesAmount(to))'),'the request ignores the field for such an invoice');
 assert.ok(wallet.includes(`amountError=!amount||(!assetId&&invoiceCarriesAmount(to))?'':`));
});

test('Sats with an asset that holds only spaces is empty, so it means the dust default rather than an error',()=>{
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes(`carrier=arkAssetRecipient?withSats.trim():''`),'carrierSats and carrierError read the trimmed text');
 assert.ok(wallet.includes(`carrierSats=carrier?sendAmount(carrier):undefined,carrierError=carrier&&carrierSats===undefined?SATS_AMOUNT_ERROR:''`));
});

test('Send reads 1,000 with each accepted separator, and its source names them as escapes',async()=>{
 const {sendAmount}=await import('../app/src/wallet-receive.tsx');
 for(const sep of [',',' ','\u00a0','\u202f'])assert.equal(sendAmount(`1${sep}000`),1000n,JSON.stringify(sep));
 const source=readFileSync(new URL('../app/src/wallet-receive.tsx',import.meta.url),'utf8');
 assert.ok(source.includes(String.raw`([, \u00a0\u202f])`),'no invisible characters in the separator class');assert.doesNotMatch(source,/[\u00a0\u202f]/);
});
