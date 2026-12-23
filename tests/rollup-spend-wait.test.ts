import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {CSVMultisigTapscript,MultisigTapscript,SingleKey,VtxoScript} from '@arkade-os/sdk';
import {hex} from '@scure/base';
import {rotatesAt} from '../packages/protocol/src/rollup/epoch-scan.ts';
import type {EpochState} from '../packages/protocol/src/rollup/epoch.ts';
import type {RollupService} from '../src/rollup/service.ts';
import {openSpendStore} from '../src/rollup/spend-store.ts';
import {signDeposit} from '../src/shielded/pool.ts';
import {epochHarness} from './fixtures/epoch.ts';
import {hash,keySet,offline,proof,ready,scratch,serverKey,until} from './fixtures/epoch-service.ts';

const {deposit}=epochHarness(hash);
const settled=(ms=50)=>new Promise(resolve=>setTimeout(resolve,ms));
// Each read below is held for ten minutes, so only the wake it names can end it inside these seconds.
const HELD_MS=600_000;
const ends=(read:Promise<unknown>,ms=5_000)=>new Promise<boolean>(resolve=>{const timer=setTimeout(()=>resolve(false),ms);void read.then(()=>{clearTimeout(timer);resolve(true);});});
const anchors=(service:RollupService)=>{const p=service.status().pool!;
 return {epoch:p.epoch,latestRoot:()=>BigInt(p.root),nextAnchorRoot:()=>BigInt(rotatesAt(p.batches,p.epochLen!)?p.root:p.prevNoteRoot!)} as unknown as EpochState;};
const spendOf=(service:RollupService,amount=0n,coin?:object)=>{const w=deposit(anchors(service),amount);
 return {id:hex.encode(randomBytes(16)),slot:w.slot,publics:w.publicSignals,proof,...(coin?{coin}:{})} as never as {id:string};};
const depositor=SingleKey.fromHex('03'.repeat(32)),user=await depositor.xOnlyPublicKey();
const collab=MultisigTapscript.encode({pubkeys:[user,hex.decode(serverKey)]}).script;
const userTree=new VtxoScript([collab,CSVMultisigTapscript.encode({timelock:{type:'seconds',value:2048n},pubkeys:[user]}).script]);

test('a held read ends when the spend is included, and two reads on one id both hear it',async()=>{
 const net=offline(),service=await ready(net,scratch('rollup-wait-landed-'),keySet('epoch'),'64');
 const spend=spendOf(service);
 await service.submit(spend as never);
 const heard:string[]=[];
 const first=service.settled(spend.id,HELD_MS).then(()=>heard.push('first'));
 const second=service.settled(spend.id,HELD_MS).then(()=>heard.push('second'));
 await service.settled(spend.id,HELD_MS);
 assert.deepEqual(heard,[],'the third read of one id is answered at once, while the first two are held');
 await until('the spend is included',()=>service.spend(spend.id)?.status==='included',net);
 assert.equal(await ends(Promise.all([first,second])),true,'the inclusion ends both held reads');
 assert.deepEqual(heard.sort(),['first','second']);
});

test('a held read ends on its own time, when the caller leaves, and when admission refuses the spend',async()=>{
 const net=offline(),service=await ready(net,scratch('rollup-wait-admit-'),keySet('epoch'),'64');
 const check=net.holdCheck(),spend=spendOf(service);
 const submitted=service.submit(spend as never).then(()=>'in',()=>'refused');
 await until('the proof check is reached',()=>check.reached,net);
 assert.equal(service.spend(spend.id)?.status,'pending');
 const at=Date.now();await service.settled(spend.id,150);
 assert.ok(Date.now()-at>=140,`its own time answered it after ${Date.now()-at} ms`);
 assert.equal(service.spend(spend.id)?.status,'pending','nothing changed while it waited');
 const gone=new AbortController();gone.abort();await service.settled(spend.id,HELD_MS,gone.signal);
 const leaving=new AbortController(),left=service.settled(spend.id,HELD_MS,leaving.signal);
 await settled(20);leaving.abort();
 assert.equal(await ends(left),true,'a caller that leaves ends its own read');
 const refused=service.settled(spend.id,HELD_MS);
 check.release(false);
 assert.equal(await ends(refused),true,'a refused admission ends the read');
 assert.equal(await submitted,'refused');
 assert.equal(service.spend(spend.id),undefined,'a refused admission leaves the id unknown');
});

test('a held read ends when the signing round opens',async()=>{
 const net=offline(),service=await ready(net,scratch('rollup-wait-signing-'),keySet('epoch'),'64');
 const sats=1000,ref={...net.fund(userTree.pkScript,sats),tapTree:hex.encode(userTree.encode()),leaf:hex.encode(collab)};
 const coin=await service.depositCoin(ref),spend=spendOf(service,BigInt(sats),coin);
 await service.submit(spend as never,ref);
 const read=service.settled(spend.id,HELD_MS);
 await until('the batch asks the depositor to sign',()=>service.spend(spend.id)?.status==='signing',net);
 assert.equal(await ends(read),true,'the round that opens ends the read');
});

test('a held read ends when the batch carrying the spend is given up',async()=>{
 const net=offline(),service=await ready(net,scratch('rollup-wait-dropped-'),keySet('epoch'),'64');
 const sats=1000,ref={...net.fund(userTree.pkScript,sats),tapTree:hex.encode(userTree.encode()),leaf:hex.encode(collab)};
 const coin=await service.depositCoin(ref),spend=spendOf(service,BigInt(sats),coin);
 net.transport.submit=async()=>{throw Object.assign(new Error('the Arkade Service refused the batch'),{refused:true});};
 await service.submit(spend as never,ref);
 await until('the batch asks the depositor to sign',()=>service.spend(spend.id)?.status==='signing',net);
 service.sign(spend.id,await signDeposit(depositor,service.spend(spend.id)!));
 const read=service.settled(spend.id,HELD_MS);
 await until('the refused batch is given up',()=>service.spend(spend.id)?.status==='dropped',net);
 assert.equal(await ends(read),true,'the drop ends the read');
 assert.equal(service.spend(spend.id)?.reason,'The network kept refusing the batch with this deposit.');
 service.close();
});

test('a held read ends when the hourly clean-up forgets the spend',async t=>{
 const net=offline(),service=await ready(net,scratch('rollup-wait-forgot-'),keySet('epoch'),'64');
 const spend=spendOf(service);
 await service.submit(spend as never);
 await until('the spend is included',()=>service.spend(spend.id)?.status==='included',net);
 const read=service.settled(spend.id,HELD_MS);
 // Every later read of the monotonic clock is an hour ahead, which is elapsed time without touching the wall clock.
 const mono=performance.now.bind(performance);t.mock.method(performance,'now',()=>mono()+3600_001);
 assert.equal(await ends(read,20_000),true,'the clean-up answers the read of the id it forgets');
 assert.equal(service.spend(spend.id),undefined,'and the pool no longer knows that id');
});

test('at most two reads are held per spend and five hundred in all, and close answers every one',async()=>{
 const directory=scratch('rollup-wait-cap-'),store=openSpendStore(join(directory,'spends'));
 const ids=Array.from({length:251},(_,n)=>'ab'.repeat(8)+String(n).padStart(8,'0'));
 for(const [n,id] of ids.entries())store.save({id,status:'included',nullifier:String(n+1),at:Date.now(),batch:0,txid:'cd'.repeat(32)});
 const service=await ready(offline(),directory,keySet('epoch'),'64');
 let answered=0;const open:Promise<void>[]=[];
 for(const id of ids)for(let n=0;n<3;n++)open.push(service.settled(id,HELD_MS).then(()=>{answered++;}));
 await settled();
 // Two reads of each of the first 250 ids fill the 500; every third read, and all three of the id past the cap, are answered at once.
 assert.equal(answered,253);
 service.close();
 assert.equal(await ends(Promise.all(open)),true,'close answers every held read');
 assert.equal(answered,ids.length*3);
});
