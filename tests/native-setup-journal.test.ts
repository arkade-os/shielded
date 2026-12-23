import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {nativeVaultState,prepareNativeSetup,pendingNativeSetup,reconcileNativeSetup,NATIVE_LOCK,NATIVE_SETUP} from '../app/src/native-setup-journal.ts';
import {PASSKEY,type PasskeyRecord} from '../app/src/passkey-record.ts';

const SECRET='shielded-rollup-wallet-secret-v1',BORN='shielded-rollup-wallet-born-v1',CREATED='shielded-rollup-wallet-created-v1';
const secret='11'.repeat(32),other='22'.repeat(32),record:PasskeyRecord={version:1,credentialId:'AQID',label:'Default',words:12};
const memory=()=>{
 const rows=new Map<string,string>();
 return {get length(){return rows.size;},key:(i:number)=>[...rows.keys()][i]??null,getItem:(key:string)=>rows.get(key)??null,setItem:(key:string,value:string)=>{rows.set(key,value);},removeItem:(key:string)=>{rows.delete(key);},clear:()=>rows.clear()} as Storage;
};

test('a setup intent contains only the seed tag and public recovery metadata',()=>{
 const base=memory();prepareNativeSetup(base,secret,{passkey:record,created:123});
 const raw=base.getItem(NATIVE_SETUP)!;
 assert.ok(!raw.includes(secret));assert.equal(base.getItem(SECRET),null);
 assert.deepEqual(Object.keys(JSON.parse(raw)).sort(),['version','tag','passkey','created'].sort());
 assert.deepEqual(pendingNativeSetup(base)?.passkey,record);
 assert.equal(base.getItem(PASSKEY),null);assert.equal(base.getItem('shielded-native-wallet'),null);
});

test('an empty vault preserves the intent and only the same seed can retry it',()=>{
 const base=memory();prepareNativeSetup(base,secret,{passkey:record,created:123});
 const raw=base.getItem(NATIVE_SETUP);
 assert.equal(reconcileNativeSetup(base,null,false)?.tag,pendingNativeSetup(base)?.tag);
 assert.equal(base.getItem(NATIVE_SETUP),raw);
 assert.throws(()=>prepareNativeSetup(base,other,{created:456}),/pending|match/);
 prepareNativeSetup(base,secret,{passkey:{...record,credentialId:'BAUG'},created:999});
 assert.equal(base.getItem(NATIVE_SETUP),raw,'an idempotent retry retains the original credential and birthday');
});

test('a committed or lost-ack setup applies metadata only to its matching vault',()=>{
 const base=memory();prepareNativeSetup(base,secret,{passkey:record,created:123});
 assert.throws(()=>reconcileNativeSetup(base,other,false),/match/);assert.ok(base.getItem(NATIVE_SETUP));
 assert.equal(base.getItem('shielded-native-wallet'),null);
 reconcileNativeSetup(base,secret,false);
 assert.equal(pendingNativeSetup(base),undefined);assert.equal(base.getItem('shielded-native-wallet'),'1');
 assert.equal(base.getItem(BORN),'new');assert.equal(base.getItem(CREATED),'123');
 assert.deepEqual(JSON.parse(base.getItem(PASSKEY)!),record);assert.equal(base.getItem(SECRET),null);
});

test('an interrupted metadata commit is replayed without changing its birthday',()=>{
 const source=memory();let interrupted=true;
 const base:Storage={get length(){return source.length;},key:i=>source.key(i),getItem:key=>source.getItem(key),removeItem:key=>source.removeItem(key),clear:()=>source.clear(),setItem(key,value){if(key===CREATED&&interrupted){interrupted=false;throw new Error('storage unavailable');}source.setItem(key,value);}};
 prepareNativeSetup(base,secret,{passkey:record,created:123});
 assert.throws(()=>reconcileNativeSetup(base,secret,false),/storage unavailable/);assert.ok(base.getItem(NATIVE_SETUP));
 reconcileNativeSetup(base,secret,false);assert.equal(base.getItem(CREATED),'123');assert.equal(base.getItem(NATIVE_SETUP),null);
});

test('phrase setup clears stale passkey metadata and restored setup scans its full history',()=>{
 const base=memory();base.setItem(PASSKEY,JSON.stringify(record));base.setItem(`${BORN}:old`,'9');base.setItem(CREATED,'12');
 prepareNativeSetup(base,secret,{});reconcileNativeSetup(base,secret,false);
 assert.equal(base.getItem(PASSKEY),null);assert.equal(base.getItem(`${BORN}:old`),null);assert.equal(base.getItem(CREATED),null);
});

test('invalid setup records fail closed without exposing their contents',()=>{
 const base=memory();
 for(const value of ['{"secret":"sensitive"',JSON.stringify({version:1,tag:secret,passkey:{...record,words:15}}),JSON.stringify({version:1,tag:secret,created:-1})]){
  base.setItem(NATIVE_SETUP,value);
  assert.throws(()=>pendingNativeSetup(base),error=>error instanceof Error&&/invalid/.test(error.message)&&!error.message.includes('sensitive'));
  assert.equal(base.getItem(NATIVE_SETUP),value);
 }
 assert.throws(()=>prepareNativeSetup(memory(),'bad',{}),/secret/);
});

test('a lock setup journals its word count, and its marker follows the wallet the vault holds',()=>{
 const base=memory();base.setItem(PASSKEY,JSON.stringify(record));
 prepareNativeSetup(base,secret,{created:123,lock:{words:12}});
 assert.deepEqual(JSON.parse(base.getItem(NATIVE_SETUP)!).lock,{words:12});
 reconcileNativeSetup(base,secret,true);
 assert.deepEqual(JSON.parse(base.getItem(NATIVE_LOCK)!),{version:1,words:12});assert.equal(base.getItem(PASSKEY),null);
 prepareNativeSetup(base,other,{});reconcileNativeSetup(base,other,false);
 assert.equal(base.getItem(NATIVE_LOCK),null,'a phrase restore over a locked wallet drops its marker');
 for(const options of [{lock:{words:15 as 12}},{passkey:record,lock:{words:12 as const}}])assert.throws(()=>prepareNativeSetup(memory(),secret,options),/metadata/);
 for(const value of [{version:1,tag:secret,lock:{words:15}},{version:1,tag:secret,passkey:record,lock:{words:12}}]){
  base.setItem(NATIVE_SETUP,JSON.stringify(value));assert.throws(()=>pendingNativeSetup(base),/invalid/,'a locked wallet is never a passkey wallet');
 }
});

test('a lock setup with nothing in the vault is dropped, since its phrase lived only in memory',()=>{
 const base=memory();prepareNativeSetup(base,secret,{created:123,lock:{words:24}});
 assert.equal(reconcileNativeSetup(base,null,false),undefined);assert.equal(base.getItem(NATIVE_SETUP),null);
 prepareNativeSetup(base,secret,{passkey:record,created:123});
 assert.ok(reconcileNativeSetup(base,null,false),'a passkey setup can still finish with its passkey');
});

test('a reused setup keeps its birthday but takes its lock from the setup reusing it',()=>{
 const base=memory();prepareNativeSetup(base,secret,{created:123,lock:{words:12}});
 assert.equal(prepareNativeSetup(base,secret,{}).lock,undefined);
 assert.equal(pendingNativeSetup(base)?.lock,undefined,'a restore with its phrase is no lock setup');assert.equal(pendingNativeSetup(base)?.created,123);
 assert.throws(()=>prepareNativeSetup(base,other,{}),/pending/);
});

test('reconcile sets the lock marker only for a locked vault, and drops it for a plain one',()=>{
 const base=memory();prepareNativeSetup(base,secret,{created:123,lock:{words:24}});
 reconcileNativeSetup(base,secret,false);assert.equal(base.getItem(NATIVE_LOCK),null,'a lock journal over a plain vault');assert.equal(base.getItem(CREATED),'123');
 base.setItem(NATIVE_LOCK,JSON.stringify({version:1,words:12}));reconcileNativeSetup(base,secret,false);
 assert.equal(base.getItem(NATIVE_LOCK),null,'a stale marker with no journal');
 prepareNativeSetup(base,secret,{created:123,lock:{words:24}});reconcileNativeSetup(base,secret,true);
 assert.deepEqual(JSON.parse(base.getItem(NATIVE_LOCK)!),{version:1,words:24});
});

test('only an empty vault under a wallet marker gets the lost-vault verdict; a vault that still holds a secret throws as before and keeps every record',()=>{
 assert.deepEqual(nativeVaultState(memory(),null,false),{pending:undefined},'a first run is setup, not loss');
 assert.deepEqual(nativeVaultState(memory(),secret,false),{pending:undefined});
 const marked=memory();marked.setItem('shielded-native-wallet','1');marked.setItem(BORN,'kept');
 assert.equal(nativeVaultState(marked,null,false).lost,'The native wallet secret is unavailable. Keep the app data and restore access to its vault.');
 assert.equal(marked.getItem('shielded-native-wallet'),'1');assert.equal(marked.getItem(BORN),'kept');
 const mismatch=memory();prepareNativeSetup(mismatch,secret,{created:1});mismatch.setItem('shielded-native-wallet','1');const raw=mismatch.getItem(NATIVE_SETUP);
 assert.throws(()=>nativeVaultState(mismatch,other,false),{message:'The vault secret does not match the pending setup. Keep the app data.'});assert.equal(mismatch.getItem(NATIVE_SETUP),raw);
 const invalid=memory();invalid.setItem(NATIVE_SETUP,'{');invalid.setItem('shielded-native-wallet','1');
 assert.throws(()=>nativeVaultState(invalid,secret,false),{message:'The native setup record is invalid. Keep the app data.'});assert.equal(invalid.getItem(NATIVE_SETUP),'{');
 const malformed=memory();prepareNativeSetup(malformed,secret,{created:1});
 assert.throws(()=>nativeVaultState(malformed,'not-a-secret',false),{message:'Invalid native wallet secret.'});assert.ok(malformed.getItem(NATIVE_SETUP));
 const native=readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8');
 assert.match(native,/const vaultState=\(value:string\|null\)=>reconciled\?\?=nativeVaultState\(localStorage,value,!!read\.locked\);/,'one reconcile per opening, whether the vault read or the end of the opening asks for it');
 assert.equal(native.match(/nativeVaultState\(/g)?.length,1);
 assert.match(native,/const \{pending,lost\}=vaultState\(secret\);setSetupIntent\(pending\);/);
 assert.match(native,/if\(lost!==undefined&&!resume\)\{retry\.current\.shown\(\);connectionPending\.current=false;setupAllowed\.current=true;setSetup\(true\);setLost\(lost\);return;\}/);
 assert.match(native,/lost=\{lost===undefined\?undefined:\{detail:lost,onErase:\(\)=>\{void clearWallet\(\)\.catch\(fail\);\}\}\}/,'every refused or failed erase reaches the error line');
});
