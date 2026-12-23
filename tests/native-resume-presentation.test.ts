import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import NativeResumePresentation from '../app/src/NativeResumePresentation.tsx';
import {NATIVE_RESUME,createNativeResumePresentation,nativeResumeWhen,readNativeResume,saveNativeResume} from '../app/src/native-resume-presentation.ts';
import {clearNativeWalletData} from '../app/src/native-reset.ts';

const SECRET='11'.repeat(32),OTHER='22'.repeat(32);
const memory=()=>{
 const rows=new Map<string,string>();
 return {get length(){return rows.size;},key:(i:number)=>[...rows.keys()][i]??null,getItem:(key:string)=>rows.get(key)??null,setItem:(key:string,value:string)=>{rows.set(key,value);},removeItem:(key:string)=>{rows.delete(key);},clear:()=>rows.clear()} as Storage;
};

test('a short suspension retains bounded copied display data and one scanner delivery',()=>{
 let now=0;const memory=createNativeResumePresentation(()=>now);
 const source={balance:'123',activity:[{title:'Received',amount:'+123 sats'}],secret:'never copy'};
 memory.remember(source,1_000);memory.scanner(true);memory.freeze();
 source.activity[0]!.title='changed';
 assert.deepEqual(memory.snapshot,{snapshot:{balance:'123',activity:[{title:'Received',amount:'+123 sats'}]},at:1_000});
 const token=memory.delivery();assert.equal(typeof token,'number');
 memory.acknowledge(token!);assert.equal(memory.delivery(),undefined);
 memory.promote();memory.remember(source,2_000);memory.freeze();
 assert.notEqual(memory.delivery(),token);
 memory.scanner(false);assert.equal(memory.delivery(),undefined);
});

test('the picture outlives the scanner intent it was frozen with',()=>{
 let now=0;const memory=createNativeResumePresentation(()=>now);
 memory.remember({balance:'1',activity:[]},1_000);memory.scanner(true);memory.freeze();
 now=29_999;memory.freeze();assert.ok(memory.snapshot);assert.ok(memory.delivery());
 now=30_000;
 assert.deepEqual(memory.snapshot,{snapshot:{balance:'1',activity:[]},at:1_000},'a connection that is still starting does not take the last balance away');
 assert.equal(memory.delivery(),undefined);
 memory.scanner(true);memory.clear();assert.equal(memory.snapshot,undefined);assert.equal(memory.delivery(),undefined);
});

test('presentation copies only bounded primitives and dates them by the last time they were handed over',()=>{
 let now=0;const memory=createNativeResumePresentation(()=>now);
 const big={balance:'1'.repeat(1000),activity:Array.from({length:10},()=>({title:'a'.repeat(1000),amount:'2'.repeat(1000)}))};
 memory.remember(big,1_000);memory.freeze();
 assert.equal(memory.snapshot!.snapshot.activity.length,3);assert.ok(memory.snapshot!.snapshot.balance.length<=80);assert.ok(memory.snapshot!.snapshot.activity[0]!.title.length<=160);
 memory.remember(big,9_000);memory.freeze();
 assert.equal(memory.snapshot!.at,9_000,'the same numbers, read again');
 memory.remember({balance:'2',activity:[]},12_000);memory.freeze();
 assert.deepEqual(memory.snapshot,{snapshot:{balance:'2',activity:[]},at:12_000});
 memory.promote();assert.equal(memory.snapshot,undefined);
});

test('expired scanner acknowledgements cannot revive intent and a payment link can supersede delivery',()=>{
 let now=0;const memory=createNativeResumePresentation(()=>now);
 memory.scanner(true);memory.freeze();const expired=memory.delivery()!;
 now=30_000;memory.scanner(true);memory.acknowledge(expired);
 memory.freeze();assert.equal(memory.delivery(),undefined);
 memory.clear();memory.scanner(true);memory.freeze();assert.ok(memory.delivery());
 memory.scanner(false);memory.promote();assert.equal(memory.delivery(),undefined);
});

test('a saved card comes back only for the wallet that wrote it',()=>{
 const storage=memory(),snapshot={balance:'123 sats',unshielded:'2 sats',activity:[{title:'Received',amount:'+123 sats'}]};
 assert.equal(readNativeResume(storage,SECRET),undefined);
 assert.equal(saveNativeResume(storage,SECRET,snapshot,1_700_000_000_000),true);
 assert.equal(saveNativeResume(storage,SECRET,{...snapshot},1_700_000_009_999),false,'unchanged numbers are not written again');
 assert.deepEqual(readNativeResume(storage,SECRET),{snapshot,at:1_700_000_000_000});
 assert.doesNotMatch(storage.getItem(NATIVE_RESUME)!,new RegExp(SECRET),'the entry carries a tag of the wallet, never its secret');
 assert.equal(readNativeResume(storage,OTHER),undefined,'another wallet sees nothing of this one');
 assert.equal(storage.getItem(NATIVE_RESUME),null,'and what it cannot read is dropped');
});

test('a broken or empty saved card is dropped instead of drawn',()=>{
 for(const raw of ['{','null','{"version":2}','{"version":1,"tag":"x","at":-1,"snapshot":{"balance":"1","activity":[]}}','{"version":1,"at":1,"snapshot":{"balance":"1","activity":[]}}']){
  const storage=memory();storage.setItem(NATIVE_RESUME,raw);
  assert.equal(readNativeResume(storage,SECRET),undefined,raw);assert.equal(storage.getItem(NATIVE_RESUME),null,raw);
 }
 const storage=memory();saveNativeResume(storage,SECRET,{balance:'',activity:[]},1_700_000_000_000);
 assert.equal(readNativeResume(storage,SECRET),undefined,'a card without an amount is no card');
});

test('a saved card is bounded on the way back in, whatever the entry holds',()=>{
 const storage=memory();saveNativeResume(storage,SECRET,{balance:'1',activity:[]},1_700_000_000_000);
 const entry=JSON.parse(storage.getItem(NATIVE_RESUME)!);
 entry.snapshot={balance:'9'.repeat(1000),activity:[null,{title:'a'.repeat(1000)},{title:'b'},{title:'c'},{title:'d'}]};
 storage.setItem(NATIVE_RESUME,JSON.stringify(entry));
 const read=readNativeResume(storage,SECRET)!;
 assert.ok(read.snapshot.balance.length<=80);assert.equal(read.snapshot.activity.length,3);assert.ok(read.snapshot.activity[0]!.title.length<=160);
});

test('clearing the wallet takes the saved card with it',async()=>{
 const storage=memory();saveNativeResume(storage,SECRET,{balance:'123 sats',activity:[]},1_700_000_000_000);
 await clearNativeWalletData(async()=>{},{storage,indexedDB:undefined});
 assert.equal(storage.getItem(NATIVE_RESUME),null);
});

test('the card names the time its numbers are from, and the date only when it is not today',()=>{
 const now=Date.UTC(2026,11,22,14,30),locale='en-GB';
 assert.equal(nativeResumeWhen(now-3_600_000,now,locale,'UTC'),'13:30');
 assert.equal(nativeResumeWhen(now-26*3_600_000,now,locale,'UTC'),'21 Dec, 12:30');
 assert.equal(nativeResumeWhen(Number.NaN,now,locale,'UTC'),'');
});

test('a year-old card names its year, and one from the future names no time at all',()=>{
 const now=Date.UTC(2026,11,23,14,0),locale='en-GB';
 assert.equal(nativeResumeWhen(Date.UTC(2025,11,23,9,0),now,locale,'UTC'),'23 Dec 2025, 09:00','the same day a year earlier is not today');
 assert.equal(nativeResumeWhen(now+3*3_600_000,now,locale,'UTC'),'','a clock set back must not name a time still to come');
 assert.equal(nativeResumeWhen(now+30_000,now,locale,'UTC'),'14:00','a clock a few seconds out still reads as now');
});

test('a card that cannot be written leaves nothing behind that could unmask an amount',()=>{
 const rows=new Map<string,string>();
 const full={getItem:(key:string)=>rows.get(key)??null,setItem:()=>{throw new DOMException('full','QuotaExceededError');},removeItem:(key:string)=>{rows.delete(key);}};
 rows.set(NATIVE_RESUME,JSON.stringify({version:1,tag:'x',at:1,snapshot:{balance:'184,250 sats',activity:[]}}));
 assert.equal(saveNativeResume(full,SECRET,{balance:'1 sat',activity:[]},2),false,'the wallet screen does not come down with the save');
 assert.equal(full.getItem(NATIVE_RESUME),null,'and the entry it could not replace is gone');
});

test('a hidden balance stays hidden on the card, whatever wrote the entry',()=>{
 const storage=memory();
 saveNativeResume(storage,SECRET,{balance:'184,250 sats',unshielded:'12,000 sats',activity:[{title:'Received',amount:'+120,000 sats'}]},1_700_000_000_000);
 storage.setItem('shielded-hide-balance-v1','1');
 const read=readNativeResume(storage,SECRET)!;
 assert.equal(read.snapshot.balance,'••••• sats');assert.equal(read.snapshot.unshielded,'•••');
 assert.equal(read.snapshot.activity[0]!.amount,'•••');assert.equal(read.snapshot.activity[0]!.title,'Received');
});

test('once the balance is hidden, the next save leaves no clear amount in the entry itself, and keeps its rows and their time',()=>{
 const storage=memory(),at=1_700_000_000_000;
 saveNativeResume(storage,SECRET,{balance:'184,250 sats',unshielded:'12,000 sats',activity:[{title:'Received',amount:'+120,000 sats'}]},at);
 storage.setItem('shielded-hide-balance-v1','1');
 assert.equal(saveNativeResume(storage,SECRET,{balance:'••••• sats',activity:[]},at+1000),true);
 assert.doesNotMatch(storage.getItem(NATIVE_RESUME)!,/184|12,000|120,000/);
 assert.deepEqual(readNativeResume(storage,SECRET),{snapshot:{balance:'••••• sats',unshielded:'•••',activity:[{title:'Received',amount:'•••'}]},at});
 assert.equal(saveNativeResume(storage,SECRET,{balance:'••••• sats',activity:[]},at+2000),false,'and it is written once');
});

test('a card keeps the activity it had until the next one has some',()=>{
 const storage=memory(),at=1_700_000_000_000;
 const full={balance:'184,250 sats',unshielded:'12,000 sats',activity:[{title:'Received',amount:'+120,000 sats'}]};
 assert.equal(saveNativeResume(storage,SECRET,full,at),true);
 assert.equal(saveNativeResume(storage,SECRET,{balance:'184,250 sats',activity:[]},at+1000),false,'a wallet whose history has not been read yet writes nothing');
 assert.deepEqual(readNativeResume(storage,SECRET),{snapshot:full,at});
 assert.equal(saveNativeResume(storage,SECRET,{balance:'1 sat',activity:[{title:'Sent',amount:'−183 sats'}]},at+2000),true);
 assert.equal(saveNativeResume(storage,OTHER,{balance:'7 sats',activity:[]},at+3000),true,'another wallet writes its own card, empty or not');
});

test('a saved card that still holds is dated again, once a minute at most',()=>{
 const storage=memory(),at=1_700_000_000_000,card={balance:'184,250 sats',activity:[{title:'Received',amount:'+120,000 sats'}]};
 assert.equal(saveNativeResume(storage,SECRET,card,at),true);
 assert.equal(saveNativeResume(storage,SECRET,card,at+59_999),false);
 assert.equal(saveNativeResume(storage,SECRET,card,at+60_000),true);assert.equal(readNativeResume(storage,SECRET)!.at,at+60_000);
 assert.equal(saveNativeResume(storage,SECRET,{...card,activity:[]},at+300_000),false,'numbers whose history was not read again keep their time');
 assert.equal(readNativeResume(storage,SECRET)!.at,at+60_000);
});

test('numbers handed over without a time keep the one they have, and a time ahead of the clock is put right',()=>{
 const storage=memory(),at=1_700_000_000_000,card={balance:'184,250 sats',activity:[{title:'Received',amount:'+120,000 sats'}]},hidden={balance:'••••• sats',activity:[{title:'Received',amount:'•••'}]};
 assert.equal(saveNativeResume(storage,SECRET,hidden),false,'there is no time to give them');assert.equal(storage.getItem(NATIVE_RESUME),null);
 saveNativeResume(storage,SECRET,card,at);
 assert.equal(saveNativeResume(storage,SECRET,hidden),true);assert.deepEqual(readNativeResume(storage,SECRET),{snapshot:hidden,at});
 saveNativeResume(storage,SECRET,card,at+3*365*86_400_000);
 assert.equal(saveNativeResume(storage,SECRET,card,at),true);assert.equal(readNativeResume(storage,SECRET)!.at,at);
 const shown=createNativeResumePresentation(()=>0);
 shown.remember(card,at);shown.remember(hidden);shown.freeze();assert.equal(shown.snapshot?.at,at);
});

test('the frozen shell renders formatted amounts, when they are from, and a way to act',()=>{
 const at=Date.UTC(2026,11,22,14,30);
 const markup=renderToStaticMarkup(createElement(NativeResumePresentation,{snapshot:{balance:'123 sats',unshielded:'2 sats',activity:[]},at,now:at,locale:'en-GB',timeZone:'UTC',phase:'Checking Tor readiness',error:''}));
 assert.match(markup,/123 sats/);assert.doesNotMatch(markup,/sats sats|<(?:a|input|textarea)\b/);
 assert.equal([...markup.matchAll(/<button\b/g)].length,4);assert.equal([...markup.matchAll(/disabled=""/g)].length,4);
 assert.match(markup,/Last known private balance, 14:30/);assert.match(markup,/Checking Tor readiness/);
 const quiet=renderToStaticMarkup(createElement(NativeResumePresentation,{snapshot:{balance:'123 sats',activity:[]},at,now:at,phase:'Connecting to Tor',error:'',onReconnect:()=>{}}));
 assert.doesNotMatch(quiet,/Reconnect/,'an opening that has not failed offers no press of its own');
 const acting=renderToStaticMarkup(createElement(NativeResumePresentation,{snapshot:{balance:'123 sats',activity:[]},at,now:at,phase:'',error:'The pool answered 403.',onReconnect:()=>{}}));
 assert.match(acting,/<p class="stock-blocked" role="alert">The pool answered 403\.<\/p><button type="button">Reconnect<\/button>/,'the reason and the way on stand together');
 assert.equal([...acting.matchAll(/<button\b/g)].length,5);
 const withControls=renderToStaticMarkup(createElement(NativeResumePresentation,{snapshot:{balance:'123 sats',activity:[]},phase:'',error:'',controls:createElement('button',{type:'button'},'Lock wallet')}));
 assert.match(withControls,/<header class="stock-header"><strong>Shielded <small>wallet<\/small><\/strong><button type="button">Lock wallet<\/button><\/header>/,'the connection controls the top bar carried stay reachable while it refreshes');
 assert.match(withControls,/<small>Last known private balance<\/small>/,'without a time it still says what the number is');
});

test('the saved card is drawn only after the vault read, and the wallet takes over when it is synced',()=>{
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 assert.match(native,/const saved=readNativeResume\(localStorage,value\);if\(saved\)\{resumeMemory\.current\.restore\(saved\);setResumeRender\(count=>count\+1\);\}/);
 assert.equal(native.match(/readNativeResume\(/g)?.length,1,'nothing reads it before a secret has come out of the vault');
 assert.match(native,/previewOnOpen=\{!view\.session\.resumed&&!view\.session\.words&&!frozen\}/,'a number on screen is never replaced by dots');
 assert.match(native,/saveNativeResume\(localStorage,held,snapshot,at\)/);
});

test('a card leaves with the wallet it belongs to',()=>{
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 assert.match(native,/if\(!resume&&\(value===null\|\|lost!==undefined\)\)\{clearResume\(\);/,'an empty or lost vault takes the card off the screen it would hide');
 assert.match(native,/if\(saved\)\{resumeMemory\.current\.restore\(saved\);setResumeRender\(count=>count\+1\);\}else clearResume\(\);/,'and so does a secret the card was not written for');
 assert.match(native,/else if\(resume&&value!==resume\.cache\.storage\.getItem\('shielded-rollup-wallet-secret-v1'\)\)clearResume\(\);/,'or a vault that changed while the wallet was away');
 const memory=createNativeResumePresentation(()=>0);
 memory.restore({snapshot:{balance:'184,250 sats',activity:[]},at:1});
 assert.equal(memory.snapshot?.snapshot.balance,'184,250 sats');
 memory.clear();assert.equal(memory.snapshot,undefined);
});
