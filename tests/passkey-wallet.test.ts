import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {sha256} from '@noble/hashes/sha2.js';
import {bytesToHex as hex} from '@noble/hashes/utils.js';
import {base64urlnopad} from '@scure/base';
import type {WebAuthnClient} from '@arkade-os/sdk';
import {PASSKEY_SEED_SALT,type PasskeyFallback,type PasskeyWordCount} from '../packages/protocol/src/passkey.ts';
import {parseMasterSecret} from '../packages/protocol/src/wallet-keys.ts';
import {InMemoryShieldedNoteRepository} from '../src/shielded/repository.ts';
import {LOCKED,createLockedPageWallet,lockedRecordOf,unlockPageWallet} from '../app/src/locked-wallet.ts';
import {BACKED_UP,BORN,CREATED,DEVICE_ONLY,EMPTY_RESTORE_DISMISSED,PASSKEY,SECRET,confirmPasskeyPageWallet,createPageWallet,createPasskeyPageWallet,backupEligible,flaggingClient,passkeyConfirmable,pageCache,passkeyFailureView,passkeyRestored,passkeyNextStep,passkeyRecordOf,passkeyUserName,passkeyWords,restorePageWallet,restorePasskeyPageWallet} from '../app/src/shielded-page.ts';
import {WalletBackupCard,WalletPhrase} from '../app/src/WalletSecurityMenu.tsx';

const RP='shielded.mutinynet.arkade.sh';
const storageOf=()=>{
 const rows=new Map<string,string>();
 return {rows,get length(){return rows.size;},key:(i:number)=>[...rows.keys()][i]??null,getItem:(k:string)=>rows.get(k)??null,setItem:(k:string,v:string)=>{rows.set(k,v);},removeItem:(k:string)=>{rows.delete(k);}};
};
const view=(value:BufferSource)=>ArrayBuffer.isView(value)?new Uint8Array(value.buffer,value.byteOffset,value.byteLength):new Uint8Array(value);
const prfOf=(id:Uint8Array,salt:Uint8Array)=>sha256(Uint8Array.from([...id,...salt]));
type Made={id:Uint8Array;handle:Uint8Array;name:string};
/** Passkeys synced to one account: each client over the same store is another browser signed in to it. */
function syncedPasskeys(prf=prfOf){
 const made:Made[]=[],asked:(string[]|undefined)[]=[];
 const credential=(key:Made,extensions:unknown)=>{
  const salt=view((extensions as {prf:{eval:{first:BufferSource}}}).prf.eval.first);
  return {rawId:key.id,response:{userHandle:key.handle},getClientExtensionResults:()=>({prf:{enabled:true,results:{first:prf(key.id,salt)}}})} as unknown as Credential;
 };
 const client=(fail:{create?:()=>void;get?:()=>void}={}):WebAuthnClient=>({
  async create(options){
   const key=options.publicKey!;fail.create?.();
   const next={id:crypto.getRandomValues(new Uint8Array(16)),handle:view(key.user.id).slice(),name:key.user.name};
   made.push(next);return credential(next,key.extensions);
  },
  async get(options){
   const key=options.publicKey!,allow=key.allowCredentials?.map(entry=>hex(view(entry.id)));asked.push(allow);fail.get?.();
   const pick=made.find(entry=>!allow||allow.includes(hex(entry.id)));
   if(!pick)throw Object.assign(new Error('no passkey'),{name:'NotAllowedError'});
   return credential(pick,key.extensions);
  },
 });
 return {client,made,asked};
}
const dismissed=()=>{throw Object.assign(new Error('dismissed'),{name:'NotAllowedError'});};
const restoreInto=(storage:ReturnType<typeof storageOf>,events:string[])=>({cache:pageCache(new InMemoryShieldedNoteRepository()),storage,stop:async()=>{events.push('stop');},reload:()=>{events.push('reload');}});

test('a passkey wallet stores today’s secret beside its passkey record, and shows its words at their own count',async()=>{
 for(const wordCount of [12,24] as PasskeyWordCount[]){
  const synced=syncedPasskeys(),storage=storageOf();
  const made=await createPasskeyPageWallet(storage,{rpId:RP,wordCount,client:synced.client()});
  const key=synced.made[0]!,prf=prfOf(key.id,PASSKEY_SEED_SALT);
  assert.equal(made.words.split(' ').length,wordCount);
  assert.match(made.secret,/^[0-9a-f]{64}$/);
  assert.equal(storage.getItem(SECRET),made.secret);
  assert.equal(hex(parseMasterSecret(made.words)),made.secret,'the words restore the stored secret');
  assert.deepEqual(JSON.parse(storage.getItem(PASSKEY)!),{version:1,credentialId:base64urlnopad.encode(key.id),label:'Default',words:wordCount});
  assert.deepEqual([...storage.rows.keys()].sort(),[BORN,CREATED,PASSKEY,SECRET].sort());
  assert.match(key.name,/^Shielded wallet · \S/);
  for(const value of storage.rows.values()){
   assert.ok(!value.includes(made.words),'no words at rest');
   if(wordCount===12)assert.ok(!value.includes(hex(prf.subarray(0,16))),'no PRF output or entropy at rest');
  }
  if(wordCount===24)assert.equal(made.secret,hex(prf),'a 24-word secret is its PRF output, as every 24-word secret is its words');
  const card=renderToStaticMarkup(createElement(WalletBackupCard,{words:passkeyRecordOf(storage)!.words,onBackup:()=>{}}));
  assert.match(card,new RegExp(`These ${wordCount} words restore your wallet\\.`));
  assert.equal([...renderToStaticMarkup(createElement(WalletPhrase,{phrase:made.words})).matchAll(/<li>/g)].length,wordCount);
 }
});

test('the passkey restores the same wallet in another browser, at the word count it was made with',async()=>{
 for(const wordCount of [12,24] as PasskeyWordCount[]){
  const synced=syncedPasskeys(),first=storageOf(),second=storageOf(),events:string[]=[];
  const made=await createPasskeyPageWallet(first,{rpId:RP,wordCount,client:synced.client()});
  await restorePasskeyPageWallet({...restoreInto(second,events),rpId:RP,client:synced.client()});
  assert.deepEqual(events,['stop','reload']);
  assert.equal(second.getItem(SECRET),made.secret);
  assert.deepEqual(passkeyRecordOf(second),passkeyRecordOf(first));
  assert.deepEqual(synced.asked,[[hex(synced.made[0]!.id)],undefined],'creation confirms its own passkey; restore offers every passkey for the relying party');
 }
});

test('a 12-word passkey wallet shows its words again only through its own passkey',async()=>{
 const synced=syncedPasskeys(),storage=storageOf();
 const made=await createPasskeyPageWallet(storage,{rpId:RP,wordCount:12,client:synced.client()});
 await createPasskeyPageWallet(storageOf(),{rpId:RP,wordCount:12,client:synced.client()});
 assert.equal(await passkeyWords(storage,{rpId:RP,client:synced.client()}),made.words);
 assert.deepEqual(synced.asked.at(-1),[hex(synced.made[0]!.id)],'the prompt names this wallet’s passkey');
 storage.setItem(PASSKEY,JSON.stringify({...passkeyRecordOf(storage),credentialId:base64urlnopad.encode(synced.made[1]!.id)}));
 await assert.rejects(passkeyWords(storage,{rpId:RP,client:synced.client()}),/does not open this wallet/);
 await assert.rejects(passkeyWords(storageOf(),{rpId:RP,client:synced.client()}),/not made with a passkey/);
});

test('a bound 24-word recovery reveal keeps its saved count when the provider omits the handle',async()=>{
 const synced=syncedPasskeys(),storage=storageOf();
 const made=await createPasskeyPageWallet(storage,{rpId:RP,wordCount:24,client:synced.client()});
 const source=synced.client(),client:WebAuthnClient={...source,get:async options=>{
  const credential=await source.get(options) as Credential&{response:{userHandle:Uint8Array|null}};
  credential.response.userHandle=null;return credential;
 }};
 assert.equal(await passkeyWords(storage,{rpId:RP,client}),made.words);
});

test('each passkey failure lands on its next step, and leaves nothing stored',async()=>{
 const events:string[]=[],short=syncedPasskeys(()=>new Uint8Array(31));
 const failed=async(run:(storage:ReturnType<typeof storageOf>)=>Promise<unknown>)=>{
  const storage=storageOf(),error=await run(storage).then(()=>{throw new Error('expected a passkey failure');},(cause:unknown)=>cause);
  assert.equal(storage.length,0,'no secret and no passkey record');
  return passkeyNextStep(error)!;
 };
 const cancelled=await failed(storage=>createPasskeyPageWallet(storage,{rpId:RP,wordCount:12,client:syncedPasskeys().client({create:dismissed})}));
 assert.equal(cancelled.retry,true);assert.match(cancelled.message,/nothing was saved/);assert.doesNotMatch(cancelled.message,/delete/);
 const unavailable=await failed(storage=>createPasskeyPageWallet(storage,{rpId:RP,wordCount:12,client:short.client()}));
 assert.equal(unavailable.retry,false);assert.match(unavailable.message,/cannot create a wallet key\. Create or restore a wallet with a recovery phrase/);
 assert.match(unavailable.message,/delete the passkey it made/,'the passkey exists, so say where it can go');
 const unconfirmed=await failed(storage=>createPasskeyPageWallet(storage,{rpId:RP,wordCount:12,client:syncedPasskeys().client({get:dismissed})}));
 assert.equal(unconfirmed.retry,false,'an unconfirmed passkey is never prompted for again');
 assert.match(unconfirmed.message,/made but could not be used.*recovery phrase/);
 const restoreCancelled=await failed(storage=>restorePasskeyPageWallet({...restoreInto(storage,events),rpId:RP,client:syncedPasskeys().client({get:dismissed})}));
 assert.equal(restoreCancelled.retry,true);
 const restoreUnavailable=await failed(storage=>restorePasskeyPageWallet({...restoreInto(storage,events),rpId:RP,client:short.client()}));
 assert.equal(restoreUnavailable.retry,false);assert.doesNotMatch(restoreUnavailable.message,/delete/);
 const synced=syncedPasskeys();await createPasskeyPageWallet(storageOf(),{rpId:RP,wordCount:24,client:synced.client()});
 const bare=synced.client(),handleless:WebAuthnClient={...bare,get:async options=>{
  const credential=await bare.get(options) as Credential&{response:{userHandle:Uint8Array|null}};
  credential.response.userHandle=null;return credential;
 }};
 const uncounted=await failed(storage=>restorePasskeyPageWallet({...restoreInto(storage,events),rpId:RP,client:handleless}));
 assert.equal(uncounted.retry,false,'another prompt would read the same missing handle');
 assert.match(uncounted.message,/how many recovery words[\s\S]*recovery phrase/);assert.doesNotMatch(uncounted.message,/delete/);
 assert.deepEqual(events,[],'a failed restore never stops the page');
 assert.equal(passkeyNextStep(new Error('offline')),undefined);
});

test('a passkey never replaces this browser’s wallet, and a phrase wallet never inherits a passkey record',async()=>{
 const synced=syncedPasskeys(),storage=storageOf(),events:string[]=[];
 await createPasskeyPageWallet(storageOf(),{rpId:RP,wordCount:12,client:synced.client()});
 storage.setItem(SECRET,'ab'.repeat(32));
 await assert.rejects(restorePasskeyPageWallet({...restoreInto(storage,events),rpId:RP,client:synced.client()}),/already exists/);
 await assert.rejects(createPasskeyPageWallet(storage,{rpId:RP,wordCount:12,client:synced.client()}),/already exists/);
 assert.equal(synced.made.length,1,'no passkey is made for a browser that has a wallet');
 assert.deepEqual([...storage.rows],[[SECRET,'ab'.repeat(32)]]);assert.deepEqual(events,[]);
 const stale=JSON.stringify({version:1,credentialId:'AA',label:'Default',words:12}),fresh=storageOf();
 fresh.setItem(PASSKEY,stale);createPageWallet(fresh);assert.equal(fresh.getItem(PASSKEY),null);
 const restored=storageOf();restored.setItem(PASSKEY,stale);
 await restorePageWallet('cd'.repeat(32),restoreInto(restored,events));
 assert.equal(restored.getItem(PASSKEY),null);assert.equal(restored.getItem(SECRET),'cd'.repeat(32));
});

test('a wallet another tab saves during the passkey dialog is kept, and the error names the leftover passkey',async()=>{
 const synced=syncedPasskeys(),storage=storageOf();
 await assert.rejects(createPasskeyPageWallet(storage,{rpId:RP,wordCount:12,client:synced.client({create:()=>storage.setItem(SECRET,'ef'.repeat(32))})}),/already exists[\s\S]*delete the passkey it made/);
 assert.equal(synced.made.length,1);
 assert.deepEqual([...storage.rows],[[SECRET,'ef'.repeat(32)]]);
});

test('after a reload a 12-word wallet reveals its words through its passkey, since none are kept',async()=>{
 const {readFileSync}=await import('node:fs');
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.match(wallet,/const phrase=wordBackup&&secret\?recoveryPhraseOf\(secret\):phraseWords===12\?passkeyPhrase:/);
 assert.match(wallet,/useLayoutEffect\(\(\)=>\{phraseCurrent\.current=!suspended&&viewActive&&!hidden;\},\[suspended,viewActive,hidden\]\);/,'the reveal gate follows the committed view, not a render that may be discarded');
 assert.match(wallet,/const showPhrase=\(\)=>\{\s*if\(!mounted\.current\|\|!phraseCurrent\.current\|\|document\.hidden[\s\S]*?sessionGuard\?\.\(\)[\s\S]*?if\(phrase\)\{setReveal\(true\);return;\}[\s\S]*?passkeyWords\(storage,/);
});

const handleClient=(id:Uint8Array,handle:Uint8Array):WebAuthnClient=>({
 async create(){throw new Error('no create');},
 async get(){return {rawId:id,response:{userHandle:handle.slice()}} as unknown as Credential;},
});
const lockedWallet=async(wordCount:12|24=24)=>{
 const storage=storageOf(),id=crypto.getRandomValues(new Uint8Array(16)),handle=crypto.getRandomValues(new Uint8Array(64));
 const made=await createLockedPageWallet(storage,{rpId:RP,client:handleClient(id,handle),credentialId:id,userHandle:handle.slice(),wordCount});
 return {storage,id,handle,made};
};

test('a locked browser wallet stores no secret and unlocks to the same words and secret',async()=>{
 for(const wordCount of [12,24] as const){
  const {storage,id,handle,made}=await lockedWallet(wordCount);
  assert.equal(storage.getItem(SECRET),null);
  assert.equal(lockedRecordOf(storage)?.words,wordCount);
  assert.equal(made.words.split(' ').length,wordCount);
  assert.equal(made.secret,hex(parseMasterSecret(made.words)));
  assert.equal(storage.getItem(BORN),'new');assert.ok(storage.getItem(CREATED));
  for(const value of storage.rows.values())assert.ok(!value.includes(made.words)&&!value.includes(made.secret),'nothing in the clear');
  assert.deepEqual(await unlockPageWallet(storage,{rpId:RP,client:handleClient(id,handle)}),made);
 }
});

test('the handle is wiped only after the lock has resolved',async()=>{
 const id=crypto.getRandomValues(new Uint8Array(16)),handle=crypto.getRandomValues(new Uint8Array(64)),storage=storageOf();
 const made=await createLockedPageWallet(storage,{rpId:RP,client:handleClient(id,handle.slice()),credentialId:id,userHandle:handle,wordCount:12});
 assert.ok(handle.every(byte=>byte===0));
 assert.equal((await unlockPageWallet(storage,{rpId:RP,client:handleClient(id,crypto.getRandomValues(new Uint8Array(64)))}).catch(()=>'wrong')),'wrong');
 assert.ok(made.words);
});

test('no create path runs over a locked wallet',async()=>{
 const {storage}=await lockedWallet(),synced=syncedPasskeys();await createPasskeyPageWallet(storageOf(),{rpId:RP,wordCount:12,client:synced.client()});const before=[...storage.rows];
 assert.throws(()=>createPageWallet(storage),/A wallet already exists/);
 await assert.rejects(createPasskeyPageWallet(storage,{rpId:RP,wordCount:12,client:synced.client()}),/A wallet already exists/);
 await assert.rejects(restorePasskeyPageWallet({...restoreInto(storage,[]),rpId:RP,client:synced.client()}),/A wallet already exists/);
 assert.equal(synced.made.length,1);assert.deepEqual([...storage.rows],before);
});

test('restoring a phrase replaces a locked wallet',async()=>{
 const {storage}=await lockedWallet(),phrase='cd'.repeat(32);
 await restorePageWallet(phrase,restoreInto(storage,[]));
 assert.equal(storage.getItem(LOCKED),null);assert.equal(storage.getItem(SECRET),phrase);
});

test('a malformed locked record is an error, not an empty browser',()=>{
 const storage=storageOf();
 assert.equal(lockedRecordOf(storage),undefined);
 for(const bad of ['not json','null','{"version":2}',JSON.stringify({version:1,lock:'handle',credentialId:'AA',words:13,blob:'AA'}),JSON.stringify({version:1,lock:'prf',credentialId:'AA',words:12,blob:'AA'}),JSON.stringify({version:1,lock:'handle',credentialId:'A A',words:12,blob:'AA'})]){
  storage.setItem(LOCKED,bad);
  assert.throws(()=>lockedRecordOf(storage),/locked wallet record is invalid\. Keep this browser's data\./);
  assert.throws(()=>createPageWallet(storage),/locked wallet record is invalid/);
 }
});

test('unlocking with a passkey that returns another handle changes nothing in storage',async()=>{
 const {storage,id}=await lockedWallet(),before=[...storage.rows];
 await assert.rejects(unlockPageWallet(storage,{rpId:RP,client:handleClient(id,crypto.getRandomValues(new Uint8Array(64)))}),/does not open this wallet/);
 assert.deepEqual([...storage.rows],before);
 await assert.rejects(unlockPageWallet(storageOf(),{rpId:RP}),/locked/i);
});

test('an unlock refuses when another tab changed the wallet during the passkey prompt',async()=>{
 for(const change of [(s:ReturnType<typeof storageOf>)=>s.setItem(SECRET,'ab'.repeat(32)),(s:ReturnType<typeof storageOf>)=>s.setItem(LOCKED,'{}'),(s:ReturnType<typeof storageOf>)=>s.removeItem(LOCKED)]){
  const {storage,id,handle}=await lockedWallet(),client=handleClient(id,handle),get=client.get.bind(client);
  let after:[string,string][]=[];
  client.get=async options=>{const credential=await get(options);change(storage);after=[...storage.rows];return credential;};
  await assert.rejects(unlockPageWallet(storage,{rpId:RP,client}),/changed in another tab/);
  assert.deepEqual([...storage.rows],after,'unlock wrote nothing');
 }
});

test('a passkey restore never deletes a lock another tab saved while it worked, but a phrase restore still replaces it',async()=>{
 const synced=syncedPasskeys();await createPasskeyPageWallet(storageOf(),{rpId:RP,wordCount:12,client:synced.client()});
 for(const stage of ['stop','clear'] as const){
  const storage=storageOf(),other=JSON.stringify({version:1,lock:'handle',credentialId:'AA',words:12,blob:'AA'}),plant=()=>storage.setItem(LOCKED,other);
  const options=restoreInto(storage,[]);
  if(stage==='stop')options.stop=async()=>plant();
  else{const clear=options.cache.repository.clear.bind(options.cache.repository);options.cache.repository.clear=async()=>{await clear();plant();};}
  await assert.rejects(restorePasskeyPageWallet({...options,rpId:RP,client:synced.client()}),/already exists/);
  assert.equal(storage.getItem(LOCKED),other);assert.equal(storage.getItem(SECRET),null);
 }
 const storage=storageOf(),options=restoreInto(storage,[]);options.stop=async()=>storage.setItem(LOCKED,'{}');
 await restorePageWallet('ef'.repeat(32),options);
 assert.equal(storage.getItem(LOCKED),null);assert.equal(storage.getItem(SECRET),'ef'.repeat(32));
});

/** A passkey with PRF off that keeps the user id it was made with and, as WebAuthn allows, returns it only to an assertion with no allow list. */
function noPrfPasskey(){
 const asked:PublicKeyCredentialRequestOptions[]=[],given:Uint8Array[]=[];let made:{id:Uint8Array;handle:Uint8Array}|undefined;
 const client:WebAuthnClient={
  async create(options){made={id:crypto.getRandomValues(new Uint8Array(16)),handle:view(options.publicKey!.user.id).slice()};return {rawId:made.id,response:{},getClientExtensionResults:()=>({prf:{enabled:false}})} as unknown as Credential;},
  async get(options){
   const key=options.publicKey!,handle=key.allowCredentials?.length?null:made!.handle.slice();asked.push(key);if(handle)given.push(handle);
   return {rawId:made!.id,response:{userHandle:handle?.buffer??null}} as unknown as Credential;
  },
 };
 return {client,asked,given,made:()=>made!};
}
const fallbackOf=(storage:ReturnType<typeof storageOf>,client:WebAuthnClient)=>createPasskeyPageWallet(storage,{rpId:RP,wordCount:12,client}).then(()=>{throw new Error('expected the fallback');},(error:unknown)=>error as PasskeyFallback);

test('a locked wallet is dated by its passkey, however long Continue waits',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,10,20,17,45,50)});
 const passkey=noPrfPasskey(),storage=storageOf(),fallback=await fallbackOf(storage,passkey.client);
 assert.equal(fallback.name,'PasskeyFallback');assert.equal(fallback.userName,passkeyUserName(fallback.createdAt));
 t.mock.timers.tick(120_000);
 await createLockedPageWallet(storage,{rpId:RP,client:passkey.client,credentialId:fallback.credentialId,userHandle:fallback.userHandle,wordCount:fallback.wordCount,created:fallback.createdAt});
 assert.equal(passkeyUserName(Number(storage.getItem(CREATED))),fallback.userName,'the unlock screen names the passkey as it was saved');
 const {readFileSync}=await import('node:fs');
 assert.match(readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8'),/createLockedPageWallet\(storage,\{rpId:PASSKEY_RP_ID,[^}]*created:offer\.createdAt\}\)/,'Continue confirms with this relying party and passes the date on');
});

test('a no-PRF passkey locks its wallet with the handle it was made with, and gives it back to unlock’s request',async()=>{
 const passkey=noPrfPasskey(),storage=storageOf(),fallback=await fallbackOf(storage,passkey.client);
 assert.deepEqual(fallback.userHandle,passkey.made().handle);assert.equal(passkey.asked.length,0);
 const made=await createLockedPageWallet(storage,{rpId:RP,client:passkey.client,credentialId:fallback.credentialId,userHandle:fallback.userHandle,wordCount:fallback.wordCount,created:fallback.createdAt});
 assert.equal(passkey.asked.length,1,'Continue asks once');
 assert.deepEqual(await unlockPageWallet(storage,{rpId:RP,client:passkey.client}),made);
 for(const request of passkey.asked){assert.equal(request.userVerification,'required');assert.deepEqual(request.allowCredentials,[]);assert.equal((request.extensions as {prf?:unknown}|undefined)?.prf,undefined);}
 assert.equal(passkey.given.length,2);assert.ok(passkey.given.every(handle=>handle.every(byte=>byte===0)),'each returned handle is wiped');
});

test('Continue writes nothing unless the passkey gives this same handle back to unlock’s request',async()=>{
 type Answer=(credential:{rawId:Uint8Array;response:{userHandle:BufferSource|null}})=>void;
 const answers:[string,Answer][]=[
  ['no handle',credential=>{credential.response.userHandle=null;}],
  ['another passkey',credential=>{credential.rawId=crypto.getRandomValues(new Uint8Array(16));}],
  ['another handle',credential=>{credential.response.userHandle=crypto.getRandomValues(new Uint8Array(32));}],
  ['a dismissed prompt',dismissed],
 ];
 for(const [why,answer] of answers){
  const passkey=noPrfPasskey(),storage=storageOf(),fallback=await fallbackOf(storage,passkey.client);
  const client:WebAuthnClient={...passkey.client,get:async options=>{const credential=await passkey.client.get(options);answer(credential as unknown as Parameters<Answer>[0]);return credential;}};
  const refused=await createLockedPageWallet(storage,{rpId:RP,client,credentialId:fallback.credentialId,userHandle:fallback.userHandle,wordCount:12}).then(()=>{throw new Error(`${why}: expected a refusal`);},(error:unknown)=>error as Error);
  assert.equal(refused.name,'PasskeyUnconfirmed',why);assert.match(refused.message,/could not be used, so no wallet was created/,why);
  assert.equal(storage.length,0,`${why}: no LOCKED, BORN, CREATED or SECRET`);
  assert.ok(fallback.userHandle.every(byte=>byte===0),`${why}: the handle is wiped`);
 }
 assert.match(readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8'),/const continueFallback=[\s\S]*?catch\(error\)\{if\(mounted\.current\)\{setRestoreError\(`\$\{errorText\(error\)\} You can delete the passkey “\$\{offer\.userName\}” in your passkey settings\.`\);setPasskeyOff\(true\);/,'the sheet shows that refusal, names the passkey to delete and offers no passkey again');
});

test('a locked create writes its dates before the lock, so a torn write leaves no undated lock',async()=>{
 const storage=storageOf(),write=storage.setItem,handle=crypto.getRandomValues(new Uint8Array(32));
 storage.setItem=(k:string,v:string)=>{if(k===LOCKED)throw new Error('quota exceeded');write(k,v);};
 await assert.rejects(createLockedPageWallet(storage,{rpId:RP,client:handleClient(new Uint8Array(16).fill(1),handle.slice()),credentialId:new Uint8Array(16).fill(1),userHandle:handle,wordCount:12,created:1234}),/quota/);
 assert.deepEqual([storage.getItem(BORN),storage.getItem(CREATED),storage.getItem(LOCKED),storage.getItem(SECRET)],['new','1234',null,null]);
 assert.ok(handle.every(byte=>byte===0));
});

test('a no-PRF passkey on restore names the recovery phrase as the only way back, and never turns passkeys off',()=>{
 const named=(name:string)=>Object.assign(new Error('x'),{name});
 const unavailable=named('PrfUnavailable');
 assert.match(passkeyNextStep(unavailable,'restore')!.message,/^This passkey can’t make wallet keys on this device\. Restore the wallet with its recovery phrase instead\.$/);
 assert.match(passkeyNextStep(unavailable)!.message,/Create or restore a wallet with a recovery phrase/,'create text is unchanged');
 assert.deepEqual(passkeyFailureView(unavailable,'restore'),{message:passkeyNextStep(unavailable,'restore')!.message,disablePasskeys:false});
 assert.equal(passkeyFailureView(unavailable,'create').disablePasskeys,true);
 assert.equal(passkeyFailureView(named('PasskeyUnconfirmed'),'create').disablePasskeys,true);
 assert.equal(passkeyFailureView(named('PasskeyCancelled'),'create').disablePasskeys,false);
 assert.equal(passkeyFailureView(new Error('offline'),'restore').message,undefined);
});

test('the restore call sites pass the restore mode',()=>{
 const src=(f:string)=>readFileSync(new URL(`../app/src/${f}`,import.meta.url),'utf8');
 assert.match(src('RollupWallet.tsx'),/catch\(error\)\{if\(mounted\.current\)setupFailed\(error,'restore'\);\}/);
 assert.match(src('NativeWallet.tsx'),/passkeyFailureView\(cause,restore\?'restore':'create'\)/);
});

test('a cancelled confirming prompt leaves the passkey it made to finish with, and finishing makes no second one (G-03)',async()=>{
 for(const wordCount of [12,24] as PasskeyWordCount[]){
  const synced=syncedPasskeys(),storage=storageOf();
  const error=await createPasskeyPageWallet(storage,{rpId:RP,wordCount,client:synced.client({get:dismissed})}).then(()=>assert.fail('created'),e=>e);
  const credentialId=passkeyConfirmable(error);
  assert.ok(credentialId,'a cancel of the second prompt is confirmable');
  assert.equal(hex(credentialId),hex(synced.made[0]!.id));
  assert.equal(storage.length,0,'nothing stored before the confirmation');
  const made=await confirmPasskeyPageWallet(storage,{rpId:RP,credentialId,wordCount,client:synced.client()});
  assert.equal(synced.made.length,1,'one passkey in all');
  assert.deepEqual(synced.asked.at(-1),[hex(credentialId)],'asked of that credential only');
  assert.equal(made.words.split(' ').length,wordCount);
  assert.equal(hex(parseMasterSecret(made.words)),made.secret);
  assert.equal(storage.getItem(SECRET),made.secret);assert.equal(storage.getItem(BORN),'new');assert.ok(Number(storage.getItem(CREATED))>0);
  assert.equal(passkeyRecordOf(storage)?.credentialId,base64urlnopad.encode(credentialId));
  assert.equal(passkeyRecordOf(storage)?.words,wordCount);
 }
});

test('only a cancel of the confirming prompt is confirmable; other failures keep today\'s path',async()=>{
 const synced=syncedPasskeys(),first=await createPasskeyPageWallet(storageOf(),{rpId:RP,wordCount:12,client:synced.client({create:dismissed})}).catch(e=>e);
 assert.equal(passkeyConfirmable(first),undefined,'a cancel of the first prompt made nothing');
 const broken=syncedPasskeys(()=>{throw Object.assign(new Error('boom'),{name:'UnknownError'});});
 const other=await createPasskeyPageWallet(storageOf(),{rpId:RP,wordCount:12,client:broken.client()}).catch(e=>e);
 assert.equal(other.name,'PasskeyUnconfirmed');assert.equal(passkeyConfirmable(other),undefined);
 assert.equal(passkeyFailureView(other,'create').disablePasskeys,true);
 const storage=storageOf();createPageWallet(storage);
 await assert.rejects(confirmPasskeyPageWallet(storage,{rpId:RP,credentialId:new Uint8Array(16),wordCount:12,client:syncedPasskeys().client()}),/A wallet already exists/);
});

test('the browser keeps passkeys on and offers Confirm passkey after that cancel; native keeps its old path',()=>{
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes("if(offer){fallback.current=offer;setFallbackName(offer.userName);}else if(unconfirmed)setPasskeyConfirm({credentialId:unconfirmed,wordCount});else setupFailed(error,'create');"),'no setupFailed, so no setPasskeyOff');
 assert.ok(wallet.includes('confirm={passkeyConfirm&&!secret?{onConfirm:()=>void confirmPasskey(),onStartOver:()=>setPasskeyConfirm(undefined)}:undefined}'));
 assert.ok(wallet.includes("try{const made=await confirmPasskeyPageWallet(storage,{rpId:PASSKEY_RP_ID,...pending,eligible:()=>passkeyEligible.current});"));
 assert.doesNotMatch(readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8'),/passkeyConfirmable/);
});

test('only a wallet restored with a passkey can carry the empty-restore notice (G-08)',async()=>{
 const synced=syncedPasskeys(),made=storageOf(),restored=storageOf(),phrase=storageOf();
 await createPasskeyPageWallet(made,{rpId:RP,wordCount:12,client:synced.client()});
 await restorePasskeyPageWallet({...restoreInto(restored,[]),rpId:RP,client:synced.client()});
 await restorePageWallet('abandon '.repeat(11)+'about',restoreInto(phrase,[]));
 assert.deepEqual([made,restored,phrase].map(passkeyRestored),[false,true,false]);
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes("{restoredByPasskey&&!emptyDismissed&&historyRead&&!rows.length&&!historyError&&balance===0n&&<section className=\"stock-warning\" role=\"status\"><span>This passkey&apos;s wallet is empty. If you expected funds, restore with that wallet&apos;s recovery phrase instead.</span><p><button type=\"button\" className=\"stock-ghost stock-mini\" onClick={event=>dismissSection(event.currentTarget,()=>{try{storage.setItem(EMPTY_RESTORE_DISMISSED,'1');}catch{}setEmptyDismissed(true);})}>Dismiss</button></p></section>}"));
 assert.ok(wallet.includes('[restoredByPasskey]=useState(()=>!nativeHost&&passkeyRestored(storage)),[emptyDismissed,setEmptyDismissed]=useState(()=>storage.getItem(EMPTY_RESTORE_DISMISSED)===\'1\')'),'browser only: a native Finish passkey setup of a fresh create also writes no creation date');
 assert.match(readFileSync(new URL('../app/src/NativeWallet.tsx',import.meta.url),'utf8'),/metadata=\{passkey:passkeyRecord\(seed\),\.\.\.restore\?\{\}:\{created:Date\.now\(\)\}\}/,'why: the native finish runs as a restore');
});

const authData=(flags:number,length=37)=>{const data=new Uint8Array(length);if(length>32)data[32]=flags;return data;};
test('the backup-eligible flag is bit 3 of the authenticator data flags; short data is unknown (G-02)',()=>{
 assert.equal(backupEligible(authData(0x05)),false,'UP|UV only: this device');
 assert.equal(backupEligible(authData(0x1d)),true,'UP|UV|BE|BS: syncs');
 assert.equal(backupEligible(authData(0x0d)),true,'eligible though not yet backed up');
 assert.equal(backupEligible(authData(0x1d,32)),undefined);
});

test('the browser create goes through a client that reads the flag and changes nothing it passes on (G-02)',async t=>{
 const calls:string[]=[],made={response:{getAuthenticatorData:()=>authData(0x45).buffer}},got={rawId:new Uint8Array(1)};
 const credentials={create:async function(this:unknown,o:unknown):Promise<unknown>{assert.equal(this,credentials,'called as a method');calls.push('create');assert.equal(o,options);return made;},get:async function(this:unknown,o:unknown){assert.equal(this,credentials);calls.push('get');assert.equal(o,options);return got;}};
 const options={publicKey:{}} as CredentialCreationOptions;
 Object.defineProperty(globalThis.navigator,'credentials',{value:credentials,configurable:true});
 t.after(()=>{Reflect.deleteProperty(globalThis.navigator,'credentials');});
 const seen:(boolean|undefined)[]=[],client=flaggingClient(flag=>seen.push(flag));
 assert.equal(await client.create(options),made);assert.equal(await client.get(options),got);
 assert.deepEqual(calls,['create','get']);assert.deepEqual(seen,[false]);
 credentials.create=async()=>({response:{}});await client.create(options);
 assert.deepEqual(seen,[false,undefined],'no getAuthenticatorData: unknown, so no notice');
});

test('a passkey kept on one device asks for the backup on Home (G-02)',()=>{
 const html=renderToStaticMarkup(createElement(WalletBackupCard,{words:12,deviceOnly:true,onBackup:()=>{}}));
 assert.ok(html.includes('This passkey is saved only on this device. It cannot restore your wallet anywhere else, so back up the recovery phrase now.'));
 assert.match(html,/<button>Back up now<\/button>/);
 assert.doesNotMatch(renderToStaticMarkup(createElement(WalletBackupCard,{words:12,onBackup:()=>{}})),/saved only on this device/);
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes('createPasskeyPageWallet(storage,{rpId:PASSKEY_RP_ID,wordCount,client:flaggingClient(eligible=>{passkeyEligible.current=eligible;}),eligible:()=>passkeyEligible.current})'));
 assert.ok(wallet.includes('<WalletBackupCard words={phraseWords} deviceOnly={deviceOnly} onBackup={()=>openSettings(\'phrase\')}/>'));
});

test('a wallet restored from a typed phrase counts as backed up; a passkey restore or a create does not',async()=>{
 const phrase=storageOf(),passkey=storageOf(),made=storageOf(),synced=syncedPasskeys();
 await createPasskeyPageWallet(made,{rpId:RP,wordCount:12,client:synced.client()});
 await restorePageWallet('abandon '.repeat(11)+'about',{...restoreInto(phrase,[]),typed:true});
 passkey.setItem(BACKED_UP,'1');
 await restorePasskeyPageWallet({...restoreInto(passkey,[]),rpId:RP,client:synced.client()});
 assert.deepEqual([phrase,passkey,made].map(s=>s.getItem(BACKED_UP)),['1',null,null],'an earlier wallet\'s flag does not carry over to a passkey restore');
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes('restorePageWallet(restore,{...options,typed:true})'));
 assert.ok(wallet.includes("[backedUp,setBackedUp]=useState(()=>storage.getItem(BACKED_UP)==='1')"),'read after the restore reloads, so no backup card');
 assert.equal(BACKED_UP,'shielded-rollup-wallet-backed-up-v1');
});

test('dismissing the empty-restore notice lasts across launches, and a new restore asks again (G-08)',async()=>{
 assert.equal(EMPTY_RESTORE_DISMISSED,'shielded-empty-restore-dismissed-v1');
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes("[emptyDismissed,setEmptyDismissed]=useState(()=>storage.getItem(EMPTY_RESTORE_DISMISSED)==='1')"));
 assert.ok(wallet.includes("onClick={event=>dismissSection(event.currentTarget,()=>{try{storage.setItem(EMPTY_RESTORE_DISMISSED,'1');}catch{}setEmptyDismissed(true);})}>Dismiss</button>"));
 assert.ok(wallet.includes('{restoredByPasskey&&!emptyDismissed&&historyRead&&!rows.length&&!historyError&&balance===0n&&'),'any history still ends it on its own');
 const again=storageOf(),synced=syncedPasskeys();await createPasskeyPageWallet(storageOf(),{rpId:RP,wordCount:12,client:synced.client()});
 again.setItem(EMPTY_RESTORE_DISMISSED,'1');await restorePasskeyPageWallet({...restoreInto(again,[]),rpId:RP,client:synced.client()});
 assert.equal(again.getItem(EMPTY_RESTORE_DISMISSED),null,'a dismissal belongs to the wallet it was made for');
 assert.match(readFileSync(new URL('../app/src/native-reset.ts',import.meta.url),'utf8'),/storage\.clear\(\);/,'clearing a wallet removes it with the rest, as it does the hide-balance key');
});

test('whether the passkey lives on one device is kept with the wallet: device-only, synced, or unknown (G-02)',async()=>{
 const make=async(eligible?:boolean,stale?:string)=>{const storage=storageOf(),synced=syncedPasskeys();if(stale)storage.setItem(DEVICE_ONLY,stale);await createPasskeyPageWallet(storage,{rpId:RP,wordCount:12,client:synced.client(),...eligible===undefined?{}:{eligible:()=>eligible}});return storage.getItem(DEVICE_ONLY);};
 assert.equal(await make(false),'1','not backup eligible: device-only');
 assert.equal(await make(true),'0','backup eligible: synced');
 assert.equal(await make(undefined,'1'),null,'unknown leaves no marker, and an earlier one goes');
 const confirm=storageOf(),synced=syncedPasskeys();
 const error=await createPasskeyPageWallet(storageOf(),{rpId:RP,wordCount:12,client:synced.client({get:dismissed})}).catch(e=>e);
 await confirmPasskeyPageWallet(confirm,{rpId:RP,credentialId:passkeyConfirmable(error)!,wordCount:12,client:synced.client(),eligible:()=>false});
 assert.equal(confirm.getItem(DEVICE_ONLY),'1','a confirmed create keeps it too');
 const phrase=storageOf();phrase.setItem(DEVICE_ONLY,'1');createPageWallet(phrase);assert.equal(phrase.getItem(DEVICE_ONLY),null,'a phrase wallet has no passkey to describe');
 const restored=storageOf();restored.setItem(DEVICE_ONLY,'1');await restorePageWallet('abandon '.repeat(11)+'about',{...restoreInto(restored,[]),typed:true});
 assert.equal(restored.getItem(DEVICE_ONLY),null,'a restore does not inherit it');
 const locked=storageOf();locked.setItem(DEVICE_ONLY,'1');
 await createLockedPageWallet(locked,{rpId:'localhost',client:{create:async()=>null,get:async()=>({rawId:new Uint8Array(16).fill(1),response:{userHandle:new Uint8Array(32).fill(2)}}) as unknown as Credential},credentialId:new Uint8Array(16).fill(1),userHandle:new Uint8Array(32).fill(2),wordCount:12});
 assert.equal(locked.getItem(DEVICE_ONLY),null,'nor does a handle-locked wallet');
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes("[deviceOnly,setDeviceOnly]=useState(()=>storage.getItem(DEVICE_ONLY)==='1')"),'read when the page starts, so a reload keeps the warning; synced and unknown read as not device-only');
 assert.ok(wallet.includes('eligible:()=>passkeyEligible.current'));
 assert.equal(wallet.match(/setDeviceOnly\(storage\.getItem\(DEVICE_ONLY\)==='1'\)/g)?.length,2,'after a create and after a confirm');
 assert.ok(renderToStaticMarkup(createElement(WalletBackupCard,{words:12,deviceOnly:true,onBackup:()=>{}})).includes('saved only on this device'));
});
