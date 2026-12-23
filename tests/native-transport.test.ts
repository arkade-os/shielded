import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setImmediate} from 'node:timers/promises';
import test from 'node:test';
import {NATIVE_WAKE_GAP_MS,NativeBridge,SseDecoder,encode64,watchNativeWake,type NativeBackend,type NativeConnection,type NativeEvent,type NativeStatus,type NativeWakeCause} from '../src/native/transport.ts';
import {NativePolicy} from '../src/native/policy.ts';
import {rateLimitRemainingMs,reportRateLimit,retryAfterMs} from '../src/shielded/network-privacy.ts';

const deferred=<T>()=>{let resolve!:(value:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return {promise,resolve};};
const flush=async()=>{for(let i=0;i<8;i++)await setImmediate();};
function backend(){
 const calls:{command:string;args:any}[]=[],opened=deferred<{id:string;generation:number}>();let receive!:(event:NativeEvent)=>void;
 const api:NativeBackend={invoke:async(command,args)=>{calls.push({command,args});if(command==='native_status'||command==='native_start')return {phase:'ready',generation:1};if(command==='native_scope')return {id:'scope',generation:1};if(command==='native_stream')return opened.promise;return undefined;},channel:handler=>{receive=handler;return {};}};
 return {api,calls,opened,emit:(event:NativeEvent)=>receive(event)};
}
type NativeAnswer={generation:number;status:number;statusText?:string;headers:[string,string][];bodyBase64?:string};
function httpBackend(answer:(request:any)=>Promise<NativeAnswer>=async()=>({generation:1,status:200,headers:[],bodyBase64:'e30='})){
 const b=backend(),invoke=b.api.invoke;let scopes=0;
 b.api.invoke=async(command,args)=>{
  if(command==='native_scope'){b.calls.push({command,args});return {id:'scope-'+(++scopes),generation:1};}
  if(command==='native_http'){b.calls.push({command,args});return answer(args?.request);}
  return invoke(command,args);
 };
 return b;
}
test('SSE decoder retains split UTF8, CRLF framing and multiline data',()=>{
 const decoder=new SseDecoder(),bytes=new TextEncoder().encode('event: payment\r\ndata: café\r\ndata: next\r\n\r\n');
 assert.deepEqual(decoder.push(bytes.subarray(0,24)),[]);
 assert.deepEqual(decoder.push(bytes.subarray(24)),[{type:'payment',data:'café\nnext',lastEventId:''}]);
});
test('closing before native stream opens cancels the request and fences late delivery',async()=>{
 const b=backend(),bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();
 const events:NativeEvent[]=[],stream=bridge.open('native_stream','https://pool.example/api/rollup/status',e=>events.push(e));
 await new Promise(r=>setTimeout(r,0));stream.close();
 b.opened.resolve({id:'remote',generation:1});await stream.ready;
 b.emit({id:'remote',generation:1,type:'data',data:'late'});
 assert.equal(events.length,0);assert.ok(b.calls.some(c=>c.command==='native_cancel'&&c.args.id===stream.id));assert.ok(b.calls.some(c=>c.command==='native_cancel'&&c.args.id==='remote'));
});

test('stream data is acknowledged after delivery and retired generations never acknowledge',async()=>{
 const b=backend(),bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();
 let delivered=false;const original=b.api.invoke;
 b.api.invoke=async(command,args)=>{if(command==='native_stream_ack')assert.equal(delivered,true);return original(command,args);};
 const stream=bridge.open('native_stream','https://pool.example/api/rollup/status',()=>{delivered=true;});
 await new Promise(r=>setTimeout(r,0));b.opened.resolve({id:'remote',generation:1});await stream.ready;
 b.emit({id:'remote',generation:1,type:'data',data:'eA==',sequence:1});
 assert.deepEqual(b.calls.filter(call=>call.command==='native_stream_ack').map(call=>call.args),[{generation:1,id:'remote',sequence:1}]);
 bridge.acceptStatus({phase:'paused',generation:2});
 b.emit({id:'remote',generation:1,type:'data',data:'eA==',sequence:2});
 assert.equal(b.calls.filter(call=>call.command==='native_stream_ack').length,1);
});

test('SSE decoding permits long streams while retaining the per-event bound',()=>{
 const decoder=new SseDecoder(),bytes=new TextEncoder().encode('data: '+ 'x'.repeat(64*1024)+'\n\n');
 for(let n=0;n<144;n++){const messages=decoder.push(bytes);assert.equal(messages.length,1);assert.equal(messages[0].data.length,64*1024);}
 assert.throws(()=>decoder.push(new Uint8Array(4*1024*1024+1).fill(120)),/limit/);
});
test('generation changes fence pending HTTP responses',async()=>{
 const answer=deferred<any>(),b=backend(),original=b.api.invoke;
 b.api.invoke=async(command,args)=>command==='native_http'?answer.promise:original(command,args);
 const bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();
 const request=bridge.fetch('https://pool.example/api/rollup/status');await new Promise(r=>setTimeout(r,0));
 bridge.acceptStatus({phase:'paused',generation:2});answer.resolve({generation:1,status:200,headers:[],bodyBase64:'e30='});
 await assert.rejects(request,/generation|paused|retired/i);
});
test('session-bound fetch cannot adopt a resumed generation for a delayed call',async()=>{
 let generation=1,dispatches=0;
 const api:NativeBackend={invoke:async(command)=>{
  if(command==='native_status'||command==='native_start')return {phase:'ready',generation};
  if(command==='native_scope')return {id:'scope-'+generation,generation};
  if(command==='native_http'){dispatches++;return {generation,status:200,headers:[],bodyBase64:'e30='};}
 },channel:()=>({})};
 const bridge=new NativeBridge(api,new NativePolicy('https://pool.example'));await bridge.status();
 const old=bridge.bindFetch((input,init)=>bridge.fetch(input,init));
 await old('https://pool.example/api/rollup/status');assert.equal(dispatches,1);
 bridge.acceptStatus({phase:'paused',generation:2});generation=3;await bridge.start();
 await assert.rejects(old('https://pool.example/api/rollup/status'),/retired|generation|paused/i);assert.equal(dispatches,1);
 const fresh=bridge.bindFetch((input,init)=>bridge.fetch(input,init));await fresh('https://pool.example/api/rollup/status');assert.equal(dispatches,2);
});
test('SDK retry URLs retain their original generation and are stripped before IPC',async()=>{
 let generation=1;const dispatched:string[]=[];
 const api:NativeBackend={invoke:async(command,args)=>{
  if(command==='native_status'||command==='native_start')return {phase:'ready',generation};
  if(command==='native_scope')return {id:'scope-'+generation,generation};
  if(command==='native_http'){dispatched.push((args!.request as {url:string}).url);return {generation,status:200,headers:[],bodyBase64:'e30='};}
 },channel:()=>({})};
 const bridge=new NativeBridge(api,new NativePolicy('https://pool.example'));await bridge.status();
 const url=bridge.sessionUrl('https://pool.example')+'/api/rollup/status';
 await bridge.fetch(url);assert.deepEqual(dispatched,['https://pool.example/api/rollup/status']);
 bridge.acceptStatus({phase:'paused',generation:2});generation=3;await bridge.start();
 await assert.rejects(bridge.fetch(url),/retired|generation|paused/i);assert.equal(dispatched.length,1);
});
test('HTTP abort rejects promptly even if the native reply is delayed',async()=>{
 const b=backend(),original=b.api.invoke;b.api.invoke=(command,args)=>command==='native_http'?new Promise(()=>{}):original(command,args);
 const bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();const abort=new AbortController(),request=bridge.fetch('https://pool.example/api/rollup/status',{signal:abort.signal});
 await new Promise(r=>setTimeout(r,0));abort.abort();await assert.rejects(request,/abort/i);assert.ok(b.calls.some(c=>c.command==='native_cancel'));
});

test('successive pool status reads use separate public scopes and close each after its response',async()=>{
 const b=httpBackend(),bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();
 for(let i=0;i<2;i++)assert.equal((await bridge.fetch('https://pool.example/api/rollup/status')).status,200);
 assert.deepEqual(b.calls.filter(c=>c.command==='native_scope').map(c=>c.args.purpose),['public','public']);
 assert.deepEqual(b.calls.filter(c=>c.command==='native_http').map(c=>c.args.request.scope),['scope-1','scope-2']);
 assert.deepEqual(b.calls.filter(c=>c.command==='native_scope_close').map(c=>c.args.id),['scope-1','scope-2']);
});

test('a timed out status read releases its scope before retry without waiting for the native reply',async()=>{
 const delayed=deferred<{generation:number;status:number;headers:never[];bodyBase64:string}>();let requests=0;
 const b=httpBackend(async()=>++requests===1?delayed.promise:{generation:1,status:200,headers:[],bodyBase64:'e30='}),bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();
 const abort=new AbortController(),first=bridge.fetch('https://pool.example/api/rollup/status',{signal:abort.signal}),stopped=assert.rejects(first,/status timed out/);
 await new Promise(r=>setTimeout(r,0));abort.abort(new Error('status timed out'));await stopped;
 assert.ok(b.calls.some(c=>c.command==='native_scope_close'&&c.args.id==='scope-1'));
 assert.equal((await bridge.fetch('https://pool.example/api/rollup/status')).status,200);
 assert.deepEqual(b.calls.filter(c=>c.command==='native_http').map(c=>c.args.request.scope),['scope-1','scope-2']);
 assert.equal(b.calls.filter(c=>c.command==='native_cancel').length,1);
 delayed.resolve({generation:1,status:200,headers:[],bodyBase64:'e30='});await new Promise(r=>setTimeout(r,0));
 assert.equal(requests,2);assert.equal(b.calls.filter(c=>c.command==='native_scope_close').length,2);
});

test('aborting a concurrent status read never closes the other status scope',async()=>{
 const firstReply=deferred<{generation:number;status:number;headers:never[];bodyBase64:string}>(),secondReply=deferred<{generation:number;status:number;headers:never[];bodyBase64:string}>();
 const b=httpBackend(async request=>request.scope==='scope-1'?firstReply.promise:secondReply.promise),bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();
 const abort=new AbortController(),first=bridge.fetch('https://pool.example/api/rollup/status',{signal:abort.signal}),stopped=assert.rejects(first,/abort/i),second=bridge.fetch('https://pool.example/api/rollup/status');
 await new Promise(r=>setTimeout(r,0));abort.abort();await stopped;
 assert.deepEqual(b.calls.filter(c=>c.command==='native_scope_close').map(c=>c.args.id),['scope-1']);
 secondReply.resolve({generation:1,status:200,headers:[],bodyBase64:'e30='});assert.equal((await second).status,200);
 firstReply.resolve({generation:1,status:200,headers:[],bodyBase64:'e30='});await new Promise(r=>setTimeout(r,0));
 assert.deepEqual(b.calls.filter(c=>c.command==='native_scope_close').map(c=>c.args.id),['scope-1','scope-2']);
 assert.equal(b.calls.filter(c=>c.command==='native_http').length,2);
});

test('failed status transport closes its scope without replaying the request',async()=>{
 const b=httpBackend(async()=>{throw new Error('exit stream failed');}),bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();
 await assert.rejects(bridge.fetch('https://pool.example/api/rollup/status'),/exit stream failed/);
 assert.equal(b.calls.filter(c=>c.command==='native_http').length,1);
 assert.deepEqual(b.calls.filter(c=>c.command==='native_scope_close').map(c=>c.args.id),['scope-1']);
});

test('status isolation leaves other public reads and durable operation scopes reusable',async()=>{
 const b=httpBackend(),bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();
 for(let i=0;i<2;i++)await bridge.fetch('https://pool.example/api/rollup/assets?next=/api/rollup/status');
 for(let i=0;i<2;i++)await bridge.fetch('https://pool.example/api/rollup/spends',{method:'POST',body:JSON.stringify({id:'same-payment'})});
 assert.deepEqual(b.calls.filter(c=>c.command==='native_http').map(c=>c.args.request.scope),['scope-1','scope-1','scope-2','scope-2']);
 assert.equal(b.calls.filter(c=>c.command==='native_scope_close').length,0);
 await assert.rejects(bridge.fetch('https://other.example/api/rollup/status'),/not approved/);
 assert.equal(b.calls.filter(c=>c.command==='native_http').length,4);
});

test('explicit status scopes keep their caller-owned lifetime',async()=>{
 const b=httpBackend(),policy=new NativePolicy('https://pool.example'),bridge=new NativeBridge(b.api,policy);await bridge.status();
 const url='https://pool.example/api/rollup/status',route={...policy.classify(url),key:'explicit-health-check'};
 await bridge.fetch(url,undefined,route);await bridge.fetch(url,undefined,route);
 assert.deepEqual(b.calls.filter(c=>c.command==='native_http').map(c=>c.args.request.scope),['scope-1','scope-1']);
 assert.equal(b.calls.filter(c=>c.command==='native_scope_close').length,0);
 await bridge.release(route);assert.deepEqual(b.calls.filter(c=>c.command==='native_scope_close').map(c=>c.args.id),['scope-1']);
});

test('HTTP abort rejects during scope acquisition and closes the late unused lease',async()=>{
 const pending=deferred<{id:string;generation:number}>(),b=backend(),original=b.api.invoke;
 b.api.invoke=(command,args)=>command==='native_scope'?(b.calls.push({command,args}),pending.promise):original(command,args);
 const bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();let journaled=0;
 bridge.beforeMutation=()=>{journaled++;};
 const controller=new AbortController(),reason=new Error('cancelled before scope'),request=bridge.fetch('https://pool.example/api/rollup/spends',{method:'POST',body:JSON.stringify({id:'b'.repeat(32)}),signal:controller.signal});
 let outcome:unknown='pending';void request.then(()=>{outcome='resolved';},error=>{outcome=error;});
 await new Promise(r=>setTimeout(r,0));assert.equal(b.calls.filter(c=>c.command==='native_scope').length,1);
 controller.abort(reason);await new Promise(r=>setTimeout(r,0));assert.equal(outcome,reason);
 pending.resolve({id:'late-unused-scope',generation:1});await new Promise(r=>setTimeout(r,0));
 assert.equal(journaled,0);assert.equal(b.calls.filter(c=>c.command==='native_http').length,0);
 assert.equal(b.calls.filter(c=>c.command==='native_cancel').length,0);
 assert.ok(b.calls.some(c=>c.command==='native_scope_close'&&c.args.id==='late-unused-scope'));
});

test('closing before scope acquisition does not create an unmatched native cancellation',async()=>{
 const pending=deferred<{id:string;generation:number}>(),b=backend(),original=b.api.invoke;
 b.api.invoke=(command,args)=>command==='native_scope'?pending.promise:original(command,args);
 const bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();
 const stream=bridge.open('native_stream','https://pool.example/api/rollup/status',()=>{});stream.close();
 pending.resolve({id:'late-scope',generation:1});await stream.ready;
 assert.equal(b.calls.filter(c=>c.command==='native_cancel'||c.command==='native_stream').length,0);
});

test('aborting one scope waiter preserves another request using the same item',async()=>{
 const pending=deferred<{id:string;generation:number}>(),b=backend(),original=b.api.invoke;
 b.api.invoke=(command,args)=>command==='native_scope'?(b.calls.push({command,args}),pending.promise):command==='native_http'?(b.calls.push({command,args}),Promise.resolve({generation:1,status:200,headers:[],bodyBase64:'e30='})):original(command,args);
 const bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();
 const controller=new AbortController(),aborted=bridge.fetch('https://pool.example/api/rollup/assets',{signal:controller.signal}),survivor=bridge.fetch('https://pool.example/api/rollup/assets');
 const stopped=assert.rejects(aborted,/abort/i);await new Promise(r=>setTimeout(r,0));controller.abort();
 pending.resolve({id:'shared-scope',generation:1});await stopped;assert.equal((await survivor).status,200);
 assert.equal(b.calls.filter(c=>c.command==='native_scope').length,1);assert.equal(b.calls.filter(c=>c.command==='native_http').length,1);
 assert.ok(!b.calls.some(c=>c.command==='native_scope_close'&&c.args.id==='shared-scope'));
});
test('a failed durable mutation guard prevents native dispatch',async()=>{
 const b=backend(),bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();bridge.beforeMutation=()=>{throw new Error('journal unavailable');};
 await assert.rejects(bridge.fetch('https://pool.example/api/rollup/spends',{method:'POST',body:JSON.stringify({id:'a'.repeat(32)})}),/journal unavailable/);
 assert.equal(b.calls.filter(c=>c.command==='native_http').length,0);
});
test('idle item scopes are evicted while active streams remain pinned',async()=>{
 const b=backend(),original=b.api.invoke;let sequence=0;
 b.api.invoke=async(command,args)=>command==='native_http'?{generation:1,status:200,headers:[],bodyBase64:'e30='}:command==='native_scope'?{id:'scope-'+(++sequence),generation:1}:original(command,args);
 const policy=new NativePolicy('https://pool.example');policy.registerArk('https://ark.example','https://ark.example');const bridge=new NativeBridge(b.api,policy);await bridge.status();
 const stream=bridge.open('native_stream','https://pool.example/api/rollup/status',()=>{});await new Promise(r=>setTimeout(r,0));b.opened.resolve({id:'remote',generation:1});await stream.ready;
 for(let i=0;i<600;i++)await bridge.fetch('https://ark.example/v1/indexer/vtxos?scripts='+i);
 assert.ok(b.calls.some(c=>c.command==='native_scope_close'));assert.ok(!b.calls.some(c=>c.command==='native_scope_close'&&c.args.id==='scope-1'));stream.close();
});
test('colliding server subscription responses fail without unsubscribing a legitimate item',async()=>{
 const b=backend(),original=b.api.invoke;b.api.invoke=async(command,args)=>{if(command==='native_http'){b.calls.push({command,args});return {generation:1,status:200,headers:[],bodyBase64:btoa(JSON.stringify({subscriptionId:'shared'}))};}return original(command,args);};
 const policy=new NativePolicy('https://pool.example');policy.registerArk('https://ark.example','https://ark.example');const bridge=new NativeBridge(b.api,policy);await bridge.status();
 const subscribe=(script:string)=>bridge.fetch('https://ark.example/v1/indexer/script/subscribe',{method:'POST',body:JSON.stringify({scripts:[script]})});
 await subscribe('a');await assert.rejects(subscribe('b'),/reused|another/i);
 assert.equal(policy.classify('https://ark.example/v1/indexer/script/subscription/shared','GET').key,policy.classify('https://ark.example/v1/indexer/vtxos?scripts=a','GET').key);
 assert.ok(!b.calls.some(c=>(JSON.stringify(c.args)??'').includes('unsubscribe')));
});

test('a bootstrap poll cannot retire the session completed by a later start',async()=>{
 const polled=deferred<NativeStatus>(),b=backend(),original=b.api.invoke;
 b.api.invoke=(command,args)=>command==='native_status'?polled.promise:command==='native_http'?Promise.resolve({generation:1,status:200,headers:[],bodyBase64:'e30='}):original(command,args);
 const policy=new NativePolicy('https://pool.example'),bridge=new NativeBridge(b.api,policy),poll=bridge.status();
 await bridge.start();policy.registerArk('https://ark.example','https://ark.example');
 await bridge.fetch('https://ark.example/v1/indexer/vtxos?scripts=a');
 polled.resolve({phase:'bootstrapping',generation:1,progress:'50%'});
 assert.equal((await poll).phase,'ready');assert.equal(bridge.current.phase,'ready');
 await bridge.fetch('https://ark.example/v1/indexer/vtxos?scripts=a');
 assert.equal(b.calls.filter(call=>call.command==='native_scope').length,1);
});
test('a newer ready poll retires an outstanding bootstrap snapshot',async()=>{
 const old=deferred<NativeStatus>(),fresh=deferred<NativeStatus>();let polls=0;
 const api:NativeBackend={invoke:async()=>++polls===1?old.promise:fresh.promise,channel:()=>({})};
 const bridge=new NativeBridge(api,new NativePolicy('https://pool.example'));bridge.acceptStatus({phase:'bootstrapping',generation:1});
 const previous=bridge.status(),next=bridge.status();fresh.resolve({phase:'ready',generation:1});await next;
 old.resolve({phase:'bootstrapping',generation:1});assert.equal((await previous).phase,'ready');
});
test('a ready poll cannot unpause while native pause is pending',async()=>{
 const polled=deferred<NativeStatus>(),paused=deferred<NativeStatus>(),b=backend(),original=b.api.invoke;
 b.api.invoke=(command,args)=>command==='native_status'?polled.promise:command==='native_pause'?paused.promise:original(command,args);
 const bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));bridge.acceptStatus({phase:'ready',generation:1});
 const poll=bridge.status(),pause=bridge.pause();polled.resolve({phase:'ready',generation:1});
 assert.equal((await poll).phase,'paused');assert.equal(bridge.current.phase,'paused');
 paused.resolve({phase:'paused',generation:2});await pause;
});
test('a poll started during pause stays retired after pause completes',async()=>{
 const polled=deferred<NativeStatus>(),paused=deferred<NativeStatus>(),b=backend(),original=b.api.invoke;
 b.api.invoke=(command,args)=>command==='native_status'?polled.promise:command==='native_pause'?paused.promise:original(command,args);
 const bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));bridge.acceptStatus({phase:'ready',generation:1});
 const pause=bridge.pause(),poll=bridge.status();paused.resolve({phase:'paused',generation:1});await pause;
 polled.resolve({phase:'ready',generation:1});assert.equal((await poll).phase,'paused');assert.equal(bridge.current.phase,'paused');
});
test('an old start cannot restore a locally paused session',async()=>{
 const started=deferred<NativeStatus>(),paused=deferred<NativeStatus>(),b=backend(),original=b.api.invoke;
 b.api.invoke=(command,args)=>command==='native_start'?started.promise:command==='native_pause'?paused.promise:original(command,args);
 const bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example')),start=bridge.start(),pause=bridge.pause();
 started.resolve({phase:'ready',generation:1});assert.equal((await start).phase,'paused');assert.equal(bridge.current.phase,'paused');
 paused.resolve({phase:'paused',generation:2});await pause;
});
test('a failed pause leaves stale ready polls unable to restore a session',async()=>{
 const polled=deferred<NativeStatus>(),b=backend(),original=b.api.invoke;
 b.api.invoke=(command,args)=>command==='native_status'?polled.promise:command==='native_pause'?Promise.reject(new Error('pause unavailable')):original(command,args);
 const bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));bridge.acceptStatus({phase:'ready',generation:1});
 const poll=bridge.status();await assert.rejects(bridge.pause(),/pause unavailable/);
 polled.resolve({phase:'ready',generation:1});assert.equal((await poll).phase,'paused');assert.equal(bridge.current.phase,'paused');
});
test('a failed pause keeps its local intent until an explicit start',async()=>{
 const b=backend(),original=b.api.invoke;
 b.api.invoke=(command,args)=>command==='native_pause'?Promise.reject(new Error('pause unavailable')):original(command,args);
 const bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.start();
 await assert.rejects(bridge.pause(),/pause unavailable/);
 assert.equal((await bridge.status()).phase,'paused');assert.throws(()=>bridge.sessionGuard(),/paused|retired/);
 assert.equal((await bridge.start()).phase,'ready');
});
test('start during a pending pause cannot release its barrier',async()=>{
 const paused=deferred<NativeStatus>(),b=backend(),original=b.api.invoke;
 b.api.invoke=(command,args)=>command==='native_pause'?paused.promise:original(command,args);
 const bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.start();const before=b.calls.filter(call=>call.command==='native_start').length;
 const pause=bridge.pause();assert.equal((await bridge.start()).phase,'paused');
 assert.equal(b.calls.filter(call=>call.command==='native_start').length,before);
 paused.resolve({phase:'paused',generation:2});await pause;assert.equal(bridge.current.phase,'paused');
});

test('native starts select Tor by default and send an explicit direct selection',async()=>{
 const selections:unknown[]=[],api:NativeBackend={invoke:async(command,args)=>{
  if(command==='native_start'){selections.push(args?.mode);return {phase:'ready',generation:selections.length,mode:args?.mode};}
 },channel:()=>({})};
 const bridge=new NativeBridge(api,new NativePolicy('https://pool.example'));
 assert.equal((await bridge.start()).mode,'tor');assert.equal((await bridge.start('direct')).mode,'direct');
 assert.deepEqual(selections,['tor','direct']);
});

test('the host session mode is read from a running, paused or failed session, where the fenced status read cannot reach it',async()=>{
 for(const [status,mode] of [
  [{phase:'ready',generation:7,mode:'direct'},'direct'],
  [{phase:'bootstrapping',generation:7,mode:'direct'},'direct'],
  [{phase:'paused',generation:7,mode:'direct'},'direct'],
  [{phase:'error',generation:7,mode:'direct'},'direct'],
  [{phase:'error',generation:7,mode:'tor'},'tor'],
  [{phase:'locked',generation:0,mode:'tor'},'tor'],
  [{phase:'ready',generation:7},'tor'],
 ] as [NativeStatus,string][]){
  const label=`${status.phase} ${status.mode}`;
  const bridge=new NativeBridge({invoke:async()=>status,channel:()=>({})},new NativePolicy('https://pool.example'));
  assert.equal(await bridge.hostMode(),mode,label);
  assert.equal((await bridge.status()).mode,'tor',label);
 }
});

test('a mismatched native start cannot publish a direct connection as Tor',async()=>{
 const api:NativeBackend={invoke:async()=>({phase:'ready',generation:1,mode:'direct'}),channel:()=>({})};
 const bridge=new NativeBridge(api,new NativePolicy('https://pool.example'));
 await assert.rejects(bridge.start(),/mode/i);assert.notEqual(bridge.current.phase,'ready');
 assert.throws(()=>bridge.sessionGuard(),/paused|retired/);
});

test('a delayed Tor start cannot replace a newer direct selection',async()=>{
 const tor=deferred<NativeStatus>(),direct=deferred<NativeStatus>();
 const api:NativeBackend={invoke:async(_command,args)=>args?.mode==='direct'?direct.promise:tor.promise,channel:()=>({})};
 const bridge=new NativeBridge(api,new NativePolicy('https://pool.example')),old=bridge.start(),next=bridge.start('direct');
 direct.resolve({phase:'ready',generation:2,mode:'direct'});await next;
 tor.resolve({phase:'ready',generation:1,mode:'tor'});
 assert.equal((await old).mode,'direct');assert.equal(bridge.current.generation,2);
});

test('polling during a direct start cannot reopen the previous Tor mode',async()=>{
 const started=deferred<NativeStatus>();
 const api:NativeBackend={invoke:async command=>command==='native_start'?started.promise:{phase:'ready',generation:2,mode:'tor'},channel:()=>({})};
 const bridge=new NativeBridge(api,new NativePolicy('https://pool.example'));bridge.acceptStatus({phase:'ready',generation:1,mode:'tor'});
 const next=bridge.start('direct');assert.notEqual((await bridge.status()).phase,'ready');
 started.resolve({phase:'ready',generation:3,mode:'direct'});assert.equal((await next).mode,'direct');
 assert.equal((await bridge.status()).mode,'direct');assert.equal(bridge.current.generation,3);
});

test('changing native mode requires a new generation',async()=>{
 const api:NativeBackend={invoke:async(_command,args)=>({phase:'ready',generation:1,mode:args?.mode}),channel:()=>({})};
 const bridge=new NativeBridge(api,new NativePolicy('https://pool.example'));await bridge.start();
 await assert.rejects(bridge.start('direct'),/generation|mode/i);assert.notEqual(bridge.current.phase,'ready');
});

test('changing mode retires old handles and guards before its native start completes',async()=>{
 const pending=deferred<NativeStatus>(),b=backend(),original=b.api.invoke;
 b.api.invoke=(command,args)=>command==='native_start'?pending.promise:original(command,args);
 const bridge=new NativeBridge(b.api,new NativePolicy('https://pool.example'));await bridge.status();const guard=bridge.sessionGuard();
 const stream=bridge.open('native_stream','https://pool.example/api/rollup/status',()=>{});
 await new Promise(resolve=>setTimeout(resolve,0));b.opened.resolve({id:'remote',generation:1});await stream.ready;
 const next=bridge.start('direct');assert.throws(guard,/paused|retired/);
 await assert.rejects(bridge.fetch('https://pool.example/api/rollup/status'),/paused|retired/);
 assert.ok(b.calls.some(call=>call.command==='native_cancel'&&call.args.id==='remote'));
 pending.resolve({phase:'ready',generation:2,mode:'direct'});await next;assert.throws(guard,/paused|retired/);
});

test('Retry-After accepts delta-seconds with a fraction',()=>{
 assert.deepEqual(['30','1.5','soon',''].map(retryAfterMs),[30_000,1_500,undefined,undefined]);
});

test('a rate-limited native response paces that origin and leaves others alone',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1_000_000});t.mock.method(Math,'random',()=>0.8);
 const limited='https://mempool.limited.example/api';
 let answered=0;
 const b=httpBackend(async()=>{answered++;return answered===1?{generation:1,status:429,headers:[['Retry-After','2']]}:{generation:1,status:200,headers:[],bodyBase64:'e30='};});
 const policy=new NativePolicy('https://pool.example');policy.registerEsplora(limited);
 const bridge=new NativeBridge(b.api,policy);await bridge.status();
 assert.equal((await bridge.fetch(limited+'/address/a/utxo')).status,429);
 const paced=bridge.fetch(limited+'/address/b/utxo');
 await flush();assert.equal(answered,1);
 assert.equal((await bridge.fetch('https://pool.example/api/rollup/status')).status,200);
 assert.equal(answered,2);
 // The draw is fixed and nonzero, so an unjittered wait would sit on its base and miss this bound.
 t.mock.timers.tick(2399);await flush();assert.equal(answered,2);
 t.mock.timers.tick(1);await flush();
 assert.equal((await paced).status,200);assert.equal(answered,3);
});

test('a rate-limited origin also paces native stream opens',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:2_000_000});t.mock.method(Math,'random',()=>0);
 const b=httpBackend(async()=>({generation:1,status:429,headers:[['Retry-After','5']]}));
 const policy=new NativePolicy('https://pool.example');policy.registerArk('https://ark.limited.example','https://ark.limited.example');
 const bridge=new NativeBridge(b.api,policy);await bridge.status();
 assert.equal((await bridge.fetch('https://ark.limited.example/v1/info')).status,429);
 const stream=bridge.open('native_stream','https://ark.limited.example/v1/batch/events?topics=x',()=>{});
 await flush();assert.equal(b.calls.filter(call=>call.command==='native_stream').length,0);
 t.mock.timers.tick(5000);await flush();
 assert.equal(b.calls.filter(call=>call.command==='native_stream').length,1);
 b.opened.resolve({id:'remote',generation:1});await stream.ready;stream.close();
});

test('a native rate limit without Retry-After falls back to a minute',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:3_000_000});t.mock.method(Math,'random',()=>0);
 let answered=0;
 const b=httpBackend(async()=>{answered++;return answered===1?{generation:1,status:429,headers:[]}:{generation:1,status:200,headers:[],bodyBase64:'e30='};});
 const bridge=new NativeBridge(b.api,new NativePolicy('https://fallback.example'));await bridge.status();
 assert.equal((await bridge.fetch('https://fallback.example/api/rollup/status')).status,429);
 const paced=bridge.fetch('https://fallback.example/api/rollup/status');
 t.mock.timers.tick(59_999);await flush();assert.equal(answered,1);
 t.mock.timers.tick(1);await flush();
 assert.equal((await paced).status,200);assert.equal(answered,2);
});

test('the pool admission limit keeps its own cooldown and does not hold back status reads',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:4_000_000});
 const refusal=encode64(new TextEncoder().encode(JSON.stringify({code:'admission-rate-limit',error:'Too many requests from this address; try again in a minute.'})));
 let answered=0;
 const b=httpBackend(async()=>{answered++;return answered===1?{generation:1,status:429,headers:[['Retry-After','30']],bodyBase64:refusal}:{generation:1,status:200,headers:[],bodyBase64:'e30='};});
 const bridge=new NativeBridge(b.api,new NativePolicy('https://admission.example'));await bridge.status();
 const spend=await bridge.fetch('https://admission.example/api/rollup/spends',{method:'POST',body:JSON.stringify({id:'a'.repeat(32)})});
 assert.equal(spend.status,429);
 assert.equal((await bridge.fetch('https://admission.example/api/rollup/status')).status,200);
 assert.equal(answered,2);
});

test('a liveness probe is not held behind a rate-limit cooldown that still paces ordinary reads',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:5_000_000});t.mock.method(Math,'random',()=>0);
 let answered=0;
 const b=httpBackend(async()=>{answered++;return answered===1?{generation:1,status:429,headers:[]}:{generation:1,status:200,headers:[],bodyBase64:'e30='};});
 const policy=new NativePolicy('https://probe.example'),url='https://probe.example/api/rollup/status';
 const bridge=new NativeBridge(b.api,policy);await bridge.status();
 assert.equal((await bridge.fetch(url)).status,429);
 const paced=bridge.fetch(url);await flush();assert.equal(answered,1);
 assert.equal((await bridge.fetch(url,undefined,{...policy.classify(url,'GET'),key:'tor-health:1',probe:true})).status,200);
 assert.equal(answered,2);
 t.mock.timers.tick(60_000);await flush();
 assert.equal((await paced).status,200);assert.equal(answered,3);
});

test('a session that ends does not keep its reads waiting out a cooling-off period',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:7_000_000});t.mock.method(Math,'random',()=>0);
 let answered=0;
 const b=httpBackend(async()=>{answered++;return {generation:1,status:429,headers:[['Retry-After','60']]};});
 const policy=new NativePolicy('https://retire.example'),url='https://retire.example/api/rollup/status';
 const bridge=new NativeBridge(b.api,policy);await bridge.status();
 assert.equal((await bridge.fetch(url)).status,429);
 let done=false;const held=bridge.fetch(url).then(()=>undefined,(error:unknown)=>error).finally(()=>{done=true;});
 await flush();assert.equal(answered,1,'the read is waiting for the cooldown');
 t.mock.timers.tick(1_000);await flush();assert.equal(answered,1);assert.equal(done,false);
 void bridge.pause();await flush();
 assert.equal(done,true,'the wait ends with the session, not with the cooldown');
 assert.match(((await held) as Error).message,/retired or paused/);
 assert.equal(answered,1,'nothing is sent for the session that ended');
});

test('a refused native response carries its reason phrase to the page',async()=>{
 const b=httpBackend(async()=>({generation:1,status:429,statusText:'Too Many Requests',headers:[]}));
 const bridge=new NativeBridge(b.api,new NativePolicy('https://reason.example'));await bridge.status();
 const response=await bridge.fetch('https://reason.example/api/rollup/status');
 assert.equal(response.status,429);assert.equal(response.statusText,'Too Many Requests');
});

test('a refused native stream open backs its whole origin off',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:6_000_000});t.mock.method(Math,'random',()=>0);
 let answered=0;
 const b=httpBackend(async()=>{answered++;return {generation:1,status:200,headers:[],bodyBase64:'e30='};});
 const policy=new NativePolicy('https://streamlimit.example');policy.registerArk('https://streamlimit.example','https://streamlimit.example');
 const bridge=new NativeBridge(b.api,policy);await bridge.status();
 const stream=bridge.open('native_stream','https://streamlimit.example/v1/batch/events?topics=x',()=>{});
 b.opened.resolve({id:'remote',generation:1});await stream.ready;
 b.emit({id:'remote',generation:1,type:'open',status:429,retryAfter:'30'});
 assert.equal(rateLimitRemainingMs('https://streamlimit.example/v1/info'),30_000);
 const paced=bridge.fetch('https://streamlimit.example/v1/info');
 await flush();assert.equal(answered,0);
 t.mock.timers.tick(30_000);await flush();
 assert.equal((await paced).status,200);assert.equal(answered,1);
 stream.close();
});

test('closing a native stream during a cooldown never takes a scope',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:7_000_000});t.mock.method(Math,'random',()=>0);
 const b=httpBackend(async()=>({generation:1,status:429,headers:[['Retry-After','40']]}));
 const policy=new NativePolicy('https://closewait.example');policy.registerArk('https://closewait.example','https://closewait.example');
 const bridge=new NativeBridge(b.api,policy);await bridge.status();
 assert.equal((await bridge.fetch('https://closewait.example/v1/info')).status,429);
 const scopes=()=>b.calls.filter(call=>call.command==='native_scope').length,taken=scopes();
 const stream=bridge.open('native_stream','https://closewait.example/v1/batch/events?topics=y',()=>{});
 await flush();stream.close();await flush();
 t.mock.timers.tick(40_000);await flush();
 assert.equal(scopes(),taken);
 assert.equal(b.calls.filter(call=>call.command==='native_stream').length,0);
 await stream.ready;
});

test('a liveness probe reports its own refusal without arming or extending the origin cooldown',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:8_000_000});t.mock.method(Math,'random',()=>0);
 const b=httpBackend(async()=>({generation:1,status:429,headers:[['Retry-After','30']]}));
 const policy=new NativePolicy('https://probeloop.example'),url='https://probeloop.example/api/rollup/status';
 const bridge=new NativeBridge(b.api,policy);await bridge.status();
 const probe=(n:number)=>({...policy.classify(url,'GET'),key:'tor-health:'+n,probe:true as const});
 assert.equal((await bridge.fetch(url,undefined,probe(1))).status,429);
 assert.equal(rateLimitRemainingMs(url),0,'a probe refusal opens no cooldown of its own');
 assert.equal((await bridge.fetch(url)).status,429);
 assert.equal(rateLimitRemainingMs(url),30_000,'an ordinary refusal still opens one');
 t.mock.timers.tick(20_000);
 assert.equal((await bridge.fetch(url,undefined,probe(2))).status,429);
 assert.equal(rateLimitRemainingMs(url),10_000,'and it leaves the remaining wait to run down');
 t.mock.timers.tick(10_000);
 assert.equal(rateLimitRemainingMs(url),0,'so the origin does get a clear window');
});

function offline(t:any,online=false){
 const listeners=new Map<string,Set<(event:unknown)=>void>>();
 const previous=Object.getOwnPropertyDescriptor(globalThis,'navigator');
 Object.defineProperty(globalThis,'navigator',{value:{onLine:online},configurable:true});
 (globalThis as any).addEventListener=(name:string,fn:(event:unknown)=>void)=>{(listeners.get(name)??listeners.set(name,new Set()).get(name)!).add(fn);};
 (globalThis as any).removeEventListener=(name:string,fn:(event:unknown)=>void)=>{listeners.get(name)?.delete(fn);};
 t.after(()=>{if(previous)Object.defineProperty(globalThis,'navigator',previous);delete (globalThis as any).addEventListener;delete (globalThis as any).removeEventListener;});
 return {emit:(name:string)=>{for(const fn of [...listeners.get(name)??[]])fn(new Event(name));},count:(name:string)=>listeners.get(name)?.size??0};
}

test('a request made while the system reports no network waits for it, and at most twenty seconds',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:9_000_000});
 const network=offline(t);
 const b=httpBackend(),bridge=new NativeBridge(b.api,new NativePolicy('https://held.example'));await bridge.status();
 const held=bridge.fetch('https://held.example/api/rollup/status');
 await flush();assert.equal(b.calls.filter(call=>call.command==='native_http').length,0);
 t.mock.timers.tick(19_999);await flush();
 assert.equal(b.calls.filter(call=>call.command==='native_http').length,0);
 t.mock.timers.tick(1);await flush();
 assert.equal((await held).status,200);
 assert.equal(network.count('online'),1,'the hold leaves only the listener that waits for a change to believe again');
});

test('the network coming back releases a held request at once, and an aborted one never waits',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:10_000_000});
 const network=offline(t);
 const b=httpBackend(),bridge=new NativeBridge(b.api,new NativePolicy('https://held.example'));await bridge.status();
 const held=bridge.fetch('https://held.example/api/rollup/status');
 await flush();assert.equal(b.calls.filter(call=>call.command==='native_http').length,0);
 network.emit('online');await flush();
 assert.equal((await held).status,200);
 const controller=new AbortController(),aborted=bridge.fetch('https://held.example/api/rollup/status',{signal:controller.signal});
 await flush();controller.abort();
 await assert.rejects(aborted,/abort/i);
 assert.equal(b.calls.filter(call=>call.command==='native_http').length,1,'the aborted request never reached the host');
 assert.equal(network.count('online'),1,'the one wait for this report goes on for the next request');
});

test('requests that give up before the hold ends do not make it start again',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:14_000_000});
 const network=offline(t);
 const b=httpBackend(),bridge=new NativeBridge(b.api,new NativePolicy('https://brief.example'));await bridge.status();
 const url='https://brief.example/api/rollup/status',sent=()=>b.calls.filter(call=>call.command==='native_http').length;
 for(let i=0;i<2;i++){
  const controller=new AbortController(),brief=bridge.fetch(url,{signal:controller.signal});
  await flush();t.mock.timers.tick(10_000);controller.abort();
  await assert.rejects(brief,/abort/i);
 }
 assert.equal(sent(),0);
 const next=bridge.fetch(url);await flush();
 assert.equal(sent(),1,'the report has had its twenty seconds');assert.equal((await next).status,200);
 network.emit('offline');
 const held=bridge.fetch(url);await flush();
 assert.equal(sent(),1,'a new report is believed again');
 network.emit('online');assert.equal((await held).status,200);
});

test('a session that ends releases a request the system reported no network for',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:11_000_000});
 const network=offline(t);
 const b=httpBackend(),bridge=new NativeBridge(b.api,new NativePolicy('https://held.example'));await bridge.status();
 let done=false;const held=bridge.fetch('https://held.example/api/rollup/status').then(()=>undefined,(error:unknown)=>error).finally(()=>{done=true;});
 await flush();assert.equal(done,false);
 void bridge.pause();await flush();
 assert.equal(done,true,'the hold ends with the session, not twenty seconds later');
 assert.match(((await held) as Error).message,/retired or paused/);
 assert.equal(b.calls.filter(call=>call.command==='native_http').length,0);
 assert.equal(network.count('online'),1,'the one wait for this report goes on for the next session');
});

test('a web view without AbortSignal.any still sends every request',async t=>{
 const any=AbortSignal.any;
 t.after(()=>{Object.defineProperty(AbortSignal,'any',{value:any,writable:true,configurable:true});});
 Object.defineProperty(AbortSignal,'any',{value:undefined,writable:true,configurable:true});
 const b=httpBackend(),bridge=new NativeBridge(b.api,new NativePolicy('https://old.example'));await bridge.status();
 const controller=new AbortController();
 assert.equal((await bridge.fetch('https://old.example/api/rollup/status',{signal:controller.signal})).status,200);
 assert.equal(b.calls.filter(call=>call.command==='native_http').length,1);
});

test('a request aborted during a cooldown does not then wait for the network',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:13_000_000});t.mock.method(Math,'random',()=>0);
 const network=offline(t);
 const b=httpBackend(),bridge=new NativeBridge(b.api,new NativePolicy('https://cooled.example'));await bridge.status();
 const url='https://cooled.example/api/rollup/status';
 reportRateLimit(url,'30');
 const controller=new AbortController(),aborted=bridge.fetch(url,{signal:controller.signal});
 let outcome='pending';void aborted.catch(()=>{outcome='rejected';});
 await flush();controller.abort();await flush();
 assert.equal(outcome,'rejected','an aborted request never waits the hold out');
 assert.equal(b.calls.filter(call=>call.command==='native_http').length,0,'and it never reached the host');
 assert.equal(network.count('online'),0,'and it leaves no listener on the network');
});

test('a request made while the system reports a network is not held',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:11_000_000});
 offline(t,true);
 const b=httpBackend(),bridge=new NativeBridge(b.api,new NativePolicy('https://open.example'));await bridge.status();
 assert.equal((await bridge.fetch('https://open.example/api/rollup/status')).status,200);
});

test('a visible page that lost ten seconds of ticks reports a wake, a hidden one does not',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:12_000_000});
 const network=offline(t,true);
 let wakes=0,visible=true;const causes:string[]=[];
 const stop=watchNativeWake(cause=>{wakes++;causes.push(cause);},()=>visible);
 t.mock.timers.tick(1_000);assert.equal(wakes,0);
 t.mock.timers.tick(NATIVE_WAKE_GAP_MS);assert.equal(wakes,1,'a gap of ten seconds between ticks is a wake');
 t.mock.timers.tick(1_000);assert.equal(wakes,1);
 visible=false;t.mock.timers.tick(60_000);assert.equal(wakes,1,'a hidden page throttles its own timer');
 visible=true;t.mock.timers.tick(1_000);assert.equal(wakes,1,'and the return does not count as a wake by itself');
 network.emit('online');assert.equal(wakes,2,'the network coming back is a wake');
 t.mock.timers.tick(1_000);assert.equal(wakes,2);
 stop();t.mock.timers.tick(60_000);network.emit('online');
 assert.equal(wakes,2);assert.equal(network.count('online'),0);
 assert.deepEqual(causes,['timer','online']);
});

test('only an explicit fresh start asks the host for a new Tor client',async()=>{
 const starts:unknown[]=[],api:NativeBackend={invoke:async(command,args)=>{
  if(command==='native_start'){starts.push(args);return {phase:'ready',generation:starts.length,mode:(args as any)?.mode};}
 },channel:()=>({})};
 const bridge=new NativeBridge(api,new NativePolicy('https://pool.example'));
 await bridge.start();await bridge.start('tor',false);await bridge.start('tor',true);await bridge.start('direct',true);
 assert.deepEqual(starts,[{mode:'tor'},{mode:'tor'},{mode:'tor',fresh:true},{mode:'direct',fresh:true}]);
});

test('a hold that ran its full twenty seconds is not taken again until the system reports a change',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:14_000_000});
 const network=offline(t);
 const b=httpBackend(),bridge=new NativeBridge(b.api,new NativePolicy('https://spent.example'));await bridge.status();
 const url='https://spent.example/api/rollup/status',sent=()=>b.calls.filter(call=>call.command==='native_http').length;
 const held=bridge.fetch(url);await flush();
 t.mock.timers.tick(20_000);await flush();
 assert.equal((await held).status,200);
 const second=bridge.fetch(url);await flush();
 assert.equal(sent(),2,'a system that keeps reporting no network is not believed a second time');
 assert.equal((await second).status,200);
 network.emit('offline');
 const third=bridge.fetch(url);await flush();
 assert.equal(sent(),2,'a reported change makes it worth holding again');
 t.mock.timers.tick(20_000);await flush();
 assert.equal((await third).status,200);
});

test('no connection check and nothing in direct mode is held for the network',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:15_000_000});
 offline(t);
 const policy=new NativePolicy('https://unheld.example'),url='https://unheld.example/api/rollup/status';
 const b=httpBackend(),bridge=new NativeBridge(b.api,policy);await bridge.status();
 const probe={...policy.classify(url,'GET'),key:'tor-health:1',probe:true as const};
 const checking=bridge.fetch(url,undefined,probe);await flush();
 assert.equal(b.calls.filter(call=>call.command==='native_http').length,1,'the check that reports the connection dead must reach the host');
 assert.equal((await checking).status,200);
 const direct=httpBackend(),base=direct.api.invoke;
 direct.api.invoke=async(command,args)=>{const result:any=await base(command,args);return command==='native_status'||command==='native_start'?{...result,mode:'direct'}:result;};
 const off=new NativeBridge(direct.api,new NativePolicy('https://unheld.example'));
 assert.equal((await off.start('direct')).mode,'direct');
 const plain=off.fetch(url);await flush();
 assert.equal(direct.calls.filter(call=>call.command==='native_http').length,1,'direct mode is untouched by the hold');
 assert.equal((await plain).status,200);
});

test('a page hidden while the device slept reports the gap when it comes back, and its own throttled ticks do not',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:16_000_000});
 offline(t,true);
 const causes:string[]=[];let visible=true;
 const stop=watchNativeWake(cause=>causes.push(cause),()=>visible);
 visible=false;t.mock.timers.tick(60_000);
 visible=true;t.mock.timers.tick(60_000);
 assert.deepEqual(causes,[],'a minute between the ticks of a hidden page is its throttle, not a sleep');
 visible=false;t.mock.timers.tick(2*60*60*1_000);
 assert.deepEqual(causes,[],'and a hidden page cannot act on the gap it found');
 visible=true;t.mock.timers.tick(1_000);
 assert.deepEqual(causes,['timer'],'so the sleep is reported once the page is back');
 t.mock.timers.tick(1_000);
 assert.deepEqual(causes,['timer']);
 stop();
});

test('a phone that changes network ends its sockets, and a speed estimate does not',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:21_000_000});
 const network=offline(t,true);
 const listeners=new Set<()=>void>();
 const link={type:'wifi',addEventListener:(name:string,fn:()=>void)=>{if(name==='change')listeners.add(fn);},removeEventListener:(_name:string,fn:()=>void)=>{listeners.delete(fn);}} as unknown as NativeConnection&{type:string};
 const causes:NativeWakeCause[]=[];
 const stop=watchNativeWake(cause=>causes.push(cause),()=>true,globalThis,link);
 const emit=()=>{for(const fn of [...listeners])fn();};
 emit();assert.deepEqual(causes,[],'the same network reporting a new speed is not a change');
 link.type='cellular';emit();assert.deepEqual(causes,['network']);
 emit();assert.deepEqual(causes,['network'],'and the next event on that network is not another');
 link.type='wifi';emit();assert.deepEqual(causes,['network','network']);
 t.mock.timers.tick(1_000);assert.deepEqual(causes,['network','network'],'the change is not also a lost tick');
 link.type='none';emit();assert.deepEqual(causes,['network','network'],'a handoff with nothing yet to reach is not the wake');
 link.type='cellular';emit();assert.deepEqual(causes,['network','network','network'],'the network it found is');
 stop();link.type='wifi';emit();network.emit('online');
 assert.deepEqual(causes,['network','network','network']);assert.equal(listeners.size,0);
 const host=readFileSync(new URL('../src-tauri/src/transport/mod.rs',import.meta.url),'utf8');
 assert.match(host,/Self::Network => "network",/,'the host owns the word the page may send');
});

test('a page on a platform without navigator.connection still watches the rest',t=>{
 t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:22_000_000});
 const network=offline(t,true);
 const causes:NativeWakeCause[]=[];
 const stop=watchNativeWake(cause=>causes.push(cause),()=>true,globalThis,undefined);
 network.emit('online');assert.deepEqual(causes,['online']);
 stop();
});
