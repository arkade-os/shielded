import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {OPEN_RETRY_LINE,POOL_WAIT_MS,poolWaitLine,readUntilReady,retryPageRead} from '../app/src/shielded-page.ts';
import {walletSource} from './fixtures/styles.ts';
import {walletSyncProgressLabel} from '../app/src/wallet-opening-progress.ts';

type Status={phase:string};
const flush=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
const reads=(answers:(Status|Error)[])=>{let n=0;const read=async()=>{const next=answers[n++];if(!next)throw new Error('no more answers');if(next instanceof Error)throw next;return next;};return {read,count:()=>n};};

test('a pool that is not ready is asked again every five seconds until it is ready',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const seen:string[]=[],src=reads([{phase:'starting'},{phase:'starting'},{phase:'ready'}]);
 const done=readUntilReady(src.read,new AbortController().signal,{onAnswer:s=>seen.push(s.phase)});
 await flush();assert.equal(src.count(),1);assert.deepEqual(seen,['starting']);
 t.mock.timers.tick(POOL_WAIT_MS-1);await flush();assert.equal(src.count(),1,'not before five seconds');
 t.mock.timers.tick(1);await flush();assert.equal(src.count(),2);
 t.mock.timers.tick(POOL_WAIT_MS);await flush();
 assert.deepEqual(await done,{phase:'ready'});assert.deepEqual(seen,['starting','starting','ready']);assert.equal(src.count(),3);
 assert.equal(POOL_WAIT_MS,5000);
});

test('a stopped pool keeps being asked',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const src=reads(Array.from({length:4},()=>({phase:'blocked'})));const controller=new AbortController();
 void readUntilReady(src.read,controller.signal,{onAnswer:()=>{}});
 for(let i=0;i<3;i++){await flush();t.mock.timers.tick(POOL_WAIT_MS);}
 await flush();assert.equal(src.count(),4);controller.abort();
});

test('an abort during the wait stops it: no further read, no state set',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const seen:string[]=[],src=reads([{phase:'starting'},{phase:'ready'}]),controller=new AbortController();
 const done=readUntilReady(src.read,controller.signal,{onAnswer:s=>seen.push(s.phase)});
 await flush();controller.abort();await flush();t.mock.timers.tick(POOL_WAIT_MS*3);await flush();
 assert.equal(await done,undefined);assert.equal(src.count(),1);assert.deepEqual(seen,['starting']);
});

test('a restore taking over stops it, before or after the wait',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 let restoring=false;const seen:string[]=[],src=reads([{phase:'starting'},{phase:'ready'}]);
 const done=readUntilReady(src.read,new AbortController().signal,{stopped:()=>restoring,onAnswer:s=>seen.push(s.phase)});
 await flush();restoring=true;t.mock.timers.tick(POOL_WAIT_MS);await flush();
 assert.equal(await done,undefined);assert.equal(src.count(),1);assert.deepEqual(seen,['starting']);
 const late=reads([{phase:'ready'}]);
 assert.equal(await readUntilReady(late.read,new AbortController().signal,{stopped:()=>true,onAnswer:()=>{throw new Error('set state');}}),undefined);
});

test('a failed read keeps the retry ladder and its error; a later answer clears it and ready opens',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const events:string[]=[],src=reads([Object.assign(new Error('The pool did not answer (502).'),{status:502}),{phase:'starting'},{phase:'ready'}]),controller=new AbortController();
 const done=readUntilReady(()=>retryPageRead(src.read,controller.signal,{onError:e=>events.push(`error:${(e as Error).message}`),onTerminal:()=>events.push('terminal')}),controller.signal,{onAnswer:s=>events.push(`answer:${s.phase}`)});
 for(let i=0;i<8&&src.count()<3;i++){await flush();t.mock.timers.tick(60_000);}
 await flush();
 assert.deepEqual(await done,{phase:'ready'});
 assert.deepEqual(events,['error:The pool did not answer (502).','answer:starting','answer:ready'],'the error is reported first, then each answer (which clears it in the page)');
});

test('the opening screen says what it waits for, with no operator text, and the line goes once ready',()=>{
 assert.equal(poolWaitLine('blocked'),'The pool is stopped, so your wallet can’t open yet. It checks every 5 seconds and opens when the pool is back.');
 assert.equal(POOL_WAIT_MS,5000,'the seconds the line names');
 for(const phase of ['starting','keys','funding','genesis'])assert.equal(poolWaitLine(phase),'The pool is starting. Your wallet opens when it is ready.',phase);
 assert.equal(poolWaitLine('ready'),undefined);assert.equal(poolWaitLine(undefined),undefined);
 const wallet=walletSource();
 assert.ok(wallet.includes('stalled={!!startupError||pool?.phase===\'blocked\'} busy={busy||restoreStarted||opening} phase={opening?startupError?OPEN_RETRY_LINE:poolWaitLine(pool?.phase)??startupStage:'),'shown in place of the stage, never reported to a native host as one, beside a still indicator');
 assert.equal(OPEN_RETRY_LINE,'Can’t reach the wallet’s servers. The wallet keeps trying, at most about a minute apart.');
 assert.ok(readFileSync(new URL('../app/src/shielded-page.ts',import.meta.url),'utf8').includes('Math.min((options.delayMs??5000)*2**Math.min(attempt,4),60_000)*(1+Math.random()/4)'),'the cap behind "about a minute": 60 s plus up to a quarter');
});

test('the first pool read says what it is doing and how long it waits',()=>{
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes("rollupApi<RollupPoolStatus>('/status',undefined,sessionFetch??fetch,1000,POOL_ORIGIN,undefined,value=>{if(!restoring.current)reportStartupStage(walletSyncProgressLabel(value));})"),'the read before the wallet exists reports its own progress, as every later one does');
 assert.equal(walletSyncProgressLabel({stage:'waiting',request:'status',attempt:1,retryInMs:57_000,status:429}),'Retrying the private pool connection in 57s');
 assert.equal(walletSyncProgressLabel({stage:'request',request:'status',attempt:1}),'Checking the private pool connection');
});

test('a pool turning ready under an open phrase dialog opens the wallet and takes the dialog and words away together',()=>{
 const wallet=walletSource();
 assert.equal(wallet.match(/setInitialPool\(/g)?.length,1,'the wallet opens only from a ready answer');
 assert.ok(wallet.includes("onAnswer:status=>{poolRef.current=status;setPool(status);if(status.phase==='ready')setInitialPool(status);setStartupError('');}"));
 assert.ok(wallet.includes("{settingsOpen&&securityView==='phrase'&&viewActive&&!suspended&&!hidden&&<div className=\"stock-page stock-phrase-host\">"),'the dialog does not depend on the link, which goes once the pool is ready');
 assert.ok(wallet.includes('if(phraseEarly.current){phraseEarly.current=false;closeSettings();}setWallet(created);'),'the same batch as the wallet, as on the error path');
});

test('an abort raised while handling a not-ready answer ends it at once, with no wait and no further read',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const controller=new AbortController(),src=reads([{phase:'starting'},{phase:'ready'}]);let settled=false;
 const done=readUntilReady(src.read,controller.signal,{onAnswer:()=>controller.abort()}).then(v=>{settled=true;return v;});
 await flush();
 assert.equal(settled,true,'returned without the clock moving');
 assert.equal(await done,undefined);assert.equal(src.count(),1);
});
