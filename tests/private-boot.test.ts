import assert from 'node:assert/strict';
import {test} from 'node:test';
import {NOSTR_RELAYS} from '../packages/protocol/src/nostr-carrier.ts';
import {generateOhttpKey} from '../src/rollup/ohttp-keys.ts';
import {isPrivateFetch} from '../src/shielded/network-privacy.ts';
import {privateTransport,type PrivateTransport} from '../src/shielded/private-transport.ts';
import {PRIVATE_FLAG,bootInOrder,bootPrivate,closedMessage,codeLoaded,privateFlag} from '../app/src/private-boot.ts';
import {bootPrivateTransport} from '../app/src/private-install.ts';

const PAGE='http://127.0.0.1:5173',POOL='https://shielded.mutinynet.arkade.sh';
const memory=()=>{const items=new Map<string,string>();return {items,getItem:(key:string)=>items.get(key)??null,setItem:(key:string,value:string)=>{items.set(key,value);},removeItem:(key:string)=>{items.delete(key);}};};
const pinned=async()=>{const {config,nostrPublic}=await generateOhttpKey();return {config:Buffer.from(config).toString('base64url'),gateway:nostrPublic,relays:'',poolOrigin:POOL};};
const blocked=()=>{throw new Error('blocked');},throwing={getItem:blocked,setItem:blocked,removeItem:blocked};
const flagged=()=>{const s=memory();s.setItem(PRIVATE_FLAG,'1');return s;};

test('?private=1 stores the flag, and no other value of private clears it',()=>{
 const s=memory();
 assert.equal(privateFlag('?private=0',s),false);assert.equal(s.items.has(PRIVATE_FLAG),false);
 assert.equal(privateFlag('?private=1',s),true);assert.equal(s.items.get(PRIVATE_FLAG),'1');
 for(const search of ['','?private=0','?private=yes'])assert.equal(privateFlag(search,s),true,search);
 assert.equal(s.items.get(PRIVATE_FLAG),'1');
});

test('?private=1 turns private mode on for the load where storage throws, and a flag storage cannot read is off',async()=>{
 assert.equal(privateFlag('?private=1',throwing),true);assert.equal(privateFlag('',throwing),false);
 const env=await pinned(),globals:Record<string,unknown>={fetch:async()=>new Response('direct'),WebSocket:class {}};
 const transport=bootPrivate(false,()=>bootPrivateTransport(env,'?private=1',throwing,PAGE,globals),'?private=1',throwing);
 try{assert.ok(transport);assert.equal(globals.fetch,transport.fetch);}finally{transport?.close();}
});

test('a build with no pinned gateway has no private transport, whatever the flag says',async()=>{
 const env=await pinned(),s=memory();
 assert.equal(bootPrivateTransport({...env,config:''},'?private=1',s,PAGE,{}),undefined);
 assert.equal(bootPrivateTransport({...env,gateway:''},'?private=1',s,PAGE,{}),undefined);
 assert.equal(privateTransport(),undefined);
});

test('an unpinned build that sees the flag stays closed, and stores no flag from the URL',()=>{
 const fresh=memory(),closed=/^Error: this build has no private gateway pinned$/;
 assert.throws(()=>bootPrivate(false,undefined,'?private=1',fresh),closed);assert.equal(fresh.items.has(PRIVATE_FLAG),false);
 assert.throws(()=>bootPrivate(false,undefined,'',flagged()),closed);
 assert.throws(()=>bootPrivate(false,undefined,'?private=1',throwing),closed);
 for(const storage of [memory(),throwing])assert.equal(bootPrivate(false,undefined,'?private=0',storage),undefined);
});

test('a native build neither installs the browser transport nor stays closed, whatever its pins and flag',()=>{
 let installs=0;
 for(const install of [()=>{installs++;return undefined;},undefined])assert.equal(bootPrivate(true,install,'?private=1',flagged()),undefined);
 assert.equal(installs,0);
});

test('a pinned build with the flag off never calls install, so it never requests the transport',async()=>{
 const transport={} as PrivateTransport;let installs=0;const install=()=>{installs++;return Promise.resolve(transport);};
 for(const storage of [memory(),throwing])assert.equal(bootPrivate(false,install,'?private=0',storage),undefined);
 assert.equal(installs,0);
 assert.equal(await bootPrivate(false,install,'?private=1',memory()),transport);assert.equal(installs,1,'the flag on calls it once');
 assert.equal(bootPrivate(false,()=>transport,'?private=1',memory()),transport,'a plain transport too');
});

const uninstalled=/^Error: the private transport did not install$/;
test('a gate that saw the flag on stays closed when install returns no transport',()=>{
 assert.throws(()=>bootPrivate(false,()=>undefined,'?private=1',memory()),uninstalled);
});

test('a gate that saw the flag on stays closed when install resolves to no transport',async()=>{
 await assert.rejects(async()=>bootPrivate(false,()=>Promise.resolve(undefined),'?private=1',memory()),uninstalled);
});

test('a pinned build with the flag on installs the transport, with the six default relays when none is named',async()=>{
 const env=await pinned();
 const boot=(relays:string)=>{
  const globals:Record<string,unknown>={fetch:async()=>new Response('direct'),WebSocket:class {constructor(readonly url:string){}}};
  const transport=bootPrivateTransport({...env,relays},'?private=1',memory(),PAGE,globals)!;
  const permits=(url:string)=>{try{new (globals.WebSocket as typeof WebSocket)(url);return true;}catch{return false;}};
  return {transport,globals,permits};
 };
 const defaults=boot('');
 try{
  assert.equal(defaults.transport.pageSize,12);assert.ok(isPrivateFetch(defaults.transport.fetch));
  assert.equal(defaults.globals.fetch,defaults.transport.fetch);assert.notEqual(globalThis.fetch,defaults.transport.fetch);
  assert.deepEqual(['wss://a.example',...NOSTR_RELAYS].filter(defaults.permits),[...NOSTR_RELAYS]);
 }finally{defaults.transport.close();}
 const named=boot('wss://a.example, wss://b.example');
 try{assert.deepEqual(['wss://a.example','wss://b.example',...NOSTR_RELAYS].filter(named.permits),['wss://a.example','wss://b.example']);}
 finally{named.transport.close();}
});

const tick=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};};
const steps=(screen:()=>Promise<unknown>|undefined=()=>new Promise(()=>{}),app:()=>Promise<unknown>=()=>Promise.resolve())=>{
 const log:string[]=[];
 return {log,closed:(error:unknown)=>{log.push(`closed ${String(error)}`);},crashed:(error:unknown)=>{log.push(`crashed ${String(error)}`);},screen:()=>{log.push('screen');return screen();},app:()=>{log.push('app');return app();}};
};

test('the screen and the app load only once the gate has resolved, the screen unawaited',async()=>{
 const gate=deferred(),s=steps(),booted=bootInOrder(()=>gate.promise,s);
 await tick();await tick();assert.deepEqual(s.log,[],'nothing loads while the install is pending');
 gate.resolve();await booted;
 assert.deepEqual(s.log,['screen','app'],'a screen that never settles does not hold the app');
});

test('a gate that throws or rejects shows the closed message and loads neither the screen nor the app',async()=>{
 for(const gate of [()=>{throw new Error('no gateway');},()=>Promise.reject(new Error('no gateway'))]){
  const s=steps();
  await assert.rejects(bootInOrder(gate,s),/^Error: no gateway$/);
  assert.deepEqual(s.log,['closed Error: no gateway']);
 }
});

test('a screen that fails to load is swallowed at the start, and the app still loads',async()=>{
 let unhandled=0;const count=()=>{unhandled++;};process.on('unhandledRejection',count);
 try{
  const s=steps(()=>Promise.reject(new Error('screen chunk failed')));
  await bootInOrder(()=>undefined,s);await tick();await tick();
  assert.deepEqual(s.log,['screen','app']);assert.equal(unhandled,0);
 }finally{process.off('unhandledRejection',count);}
});

test('an app that fails to load reports the crash and rethrows',async()=>{
 const s=steps(undefined,()=>Promise.reject(new Error('app chunk failed')));
 await assert.rejects(bootInOrder(()=>undefined,s),/^Error: app chunk failed$/);
 assert.deepEqual(s.log,['screen','app','crashed Error: app chunk failed']);
});

test('transport code that fails to download reads as a connection problem, with the original error as its cause',async()=>{
 const cause=new TypeError('Failed to fetch dynamically imported module: https://example/assets/private-install-1.js'),error=await codeLoaded(Promise.reject(cause)).catch((failure:unknown)=>failure as Error);
 assert.equal(error.cause,cause);
 assert.equal(closedMessage(error),"Private networking could not start, so the wallet stays closed: its code did not load. Check your connection and reload this page. To turn private networking off, remove shielded-private-transport-v1 from this site's local storage, then open this page again without ?private=1 in its address.");
 assert.equal(await codeLoaded(Promise.resolve(1)),1);
});

test('an install that fails after its code loaded keeps its own reason',async()=>{
 await assert.rejects(codeLoaded(Promise.resolve()).then(()=>{throw new Error('the pinned config does not decode');}),/^Error: the pinned config does not decode$/);
 assert.equal(closedMessage(new Error('this build has no private gateway pinned.')),"Private networking could not start, so the wallet stays closed: this build has no private gateway pinned. To turn private networking off, remove shielded-private-transport-v1 from this site's local storage, then open this page again without ?private=1 in its address.");
});

test('a screen starter that throws at once is swallowed like a rejected one, and the app still loads',async()=>{
 const s=steps(()=>{throw new Error('screen starter threw');});
 await bootInOrder(()=>undefined,s);
 assert.deepEqual(s.log,['screen','app']);
});
