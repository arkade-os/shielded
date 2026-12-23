import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {ArkAddress,DefaultVtxo,InMemoryContractRepository,InMemoryWalletRepository,SingleKey,Transaction,VtxoScript,Wallet,type ExtendedVirtualCoin} from '@arkade-os/sdk';
import {base64,hex} from '@scure/base';
import {Script} from '@scure/btc-signer';
import {buildPoseidon} from 'circomlibjs';
import info from './fixtures/ark-info.json' with {type:'json'};
import {lightningSpendConflict,sameLightningSpendRequest,validateLightningSpend,type LightningSpendRecord,type LightningSpendStore} from '../src/shielded/lightning-spend.ts';
import {InMemoryShieldedNoteRepository} from '../src/shielded/repository.ts';
import {SHIELD_FLOOR_MS,ShieldedWallet,shieldedKeysOf,type ShieldedProver,type ShieldedWalletConfig} from '../src/shielded/wallet.ts';
import {openRollupNotes} from '../packages/protocol/src/rollup/wallet.ts';
import {failedSend} from '../app/src/shielded-page.ts';
import {rollupApi,SPEND_WAIT_SECS,type PoolApi,type RollupPoolStatus} from '../src/shielded/pool.ts';
import {markSealedFetch} from '../src/shielded/network-privacy.ts';
import {batchWitnessOutput} from './fixtures/batch-witness.ts';
import {epochPool,fromBody,posted} from './fixtures/epoch-pool.ts';
import type {EpochSpendBody} from '../src/shielded/epoch-pool.ts';

const poseidon=await buildPoseidon(),hash=(v:bigint[])=>BigInt(poseidon.F.toObject(poseidon(v)));
const TOKEN='2df7aa3628161299e03ef35e71916d68952490aa7b37423e358ab32bbe26a7de0000';
const ADDRESS='tark1qqcpq7yq3e8hhsx6ml3fud93m7827qggaurtzu3zwsr4a0qs0gf84ckejct66mcfz88xtqfr9pxprckm7tkha23m0d0tnqzpw0r8gqtwfz8ete';
const SCRIPT=hex.encode(ArkAddress.decode(ADDRESS).pkScript),PAYMENT='33'.repeat(32),TXID='44'.repeat(32);
const destination=(()=>{const a=ArkAddress.decode(ADDRESS);return new ArkAddress(a.serverPubKey,new Uint8Array(32).fill(9),a.hrp).encode();})();
const EPOCH_LEN=64,{pool:genesis}=await epochPool(hash,EPOCH_LEN).api<RollupPoolStatus>('/status');
const status:RollupPoolStatus={phase:'ready',message:'',pool:{token:TOKEN,address:ADDRESS,script:SCRIPT,batches:0,root:genesis!.root,head:{txid:'ab'.repeat(32),vout:0,value:1000},pending:0,padding:0,reserves:{},epoch:0,epochLen:EPOCH_LEN,prevNoteRoot:genesis!.prevNoteRoot}};
const prover:ShieldedProver={prove:async()=>({pi_a:[],pi_b:[],pi_c:[]})};
const clone=<T,>(v:T):T=>JSON.parse(JSON.stringify(v));
const causes=(error:unknown)=>{const out:string[]=[];for(let e=error,n=0;e instanceof Error&&n<16;e=e.cause,n++)out.push(e.message);return out;};
class Store implements LightningSpendStore {
 readonly rows=new Map<string,LightningSpendRecord>();
 async get(owner:string,pool:string,id:string){const r=this.rows.get(id);return r&&r.owner===owner&&r.pool===pool?clone(r):undefined;}
 async list(owner:string,pool:string){return [...this.rows.values()].filter(r=>r.owner===owner&&r.pool===pool).map(clone);}
 async create(record:LightningSpendRecord){
  validateLightningSpend(record,record.owner,record.pool);
  const existing=this.rows.get(record.id);
  if(existing){if(!sameLightningSpendRequest(existing,record))throw new Error('Mismatched Lightning request.');return clone(existing);}
  if([...this.rows.values()].some(r=>lightningSpendConflict(r,record)))throw new Error('A Lightning spend already reserves these funds or payment.');
  this.rows.set(record.id,clone(record));return clone(record);
 }
 async finish(owner:string,pool:string,id:string,result:{state:'included'|'dropped';txid?:string;reason?:string}){const r=(await this.get(owner,pool,id))!;this.rows.set(id,{...r,...result});}
}
/** `head` is the pool the fetcher serves, so a reopened wallet can meet the batch and root its snapshot saved. */
async function open(store:LightningSpendStore,repository=new InMemoryShieldedNoteRepository(),p=prover,head={batches:0,root:genesis!.root},extra:Partial<ShieldedWalletConfig>={}){
 return ShieldedWallet.create({identity:SingleKey.fromHex('11'.repeat(32)),walletMode:'static',settlementConfig:false,
  storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository()},
  arkProvider:{serverUrl:'https://mutinynet.arkade.sh',getInfo:async()=>info} as never,
  indexerProvider:{getVtxos:async()=>({vtxos:[]}),getVirtualTxs:async()=>({txs:[]}),subscribeForScripts:async()=>'sub',getSubscription:async function*(){},unsubscribeForScripts:async()=>{}} as never,
  onchainProvider:{getCoins:async()=>[],getFeeRate:async()=>1,broadcastTransaction:async()=>'x',getChainTip:async()=>({height:1,time:1}),watchAddresses:async()=>()=>{}} as never,
  pool:{origin:'',status},secret:'11'.repeat(32),hash,prover:p,shieldedRepository:repository,lightningSpendStore:store,
  fetcher:(async(url:string)=>new Response(JSON.stringify(url.endsWith('/status')?{...status,pool:{...status.pool!,...head}}:{total:head.batches,batches:[]}))) as unknown as typeof fetch,...extra});
}
async function fund(wallet:ShieldedWallet,amounts=[900n]){const deposits=await Promise.all(amounts.map(deposit=>wallet.account.spend({deposit},wallet.self)));await wallet.account.apply(epochPool(hash,EPOCH_LEN).land('spend',deposits.map(posted)));await wallet.save();}
const missing=()=>Object.assign(new Error('Unknown spend after restart.'),{status:404});
/** One pool per wallet, so the funding batch and any later one keep distinct numbers, roots and txids. */
async function funded(store:LightningSpendStore,amounts=[900n]){
 const wallet=await open(store),pool=epochPool(hash,EPOCH_LEN);
 const deposits=await Promise.all(amounts.map(deposit=>wallet.account.spend({deposit},wallet.self)));
 await wallet.account.apply(pool.land('spend',deposits.map(posted)));await wallet.save();
 return {wallet,pool};
}
const refusal=(code:string,message:string)=>Object.assign(new Error(message),{code,status:400});
const WINDOW_TAG='The spend anchors on a root that is not a window leaf of a live epoch.';
/** The pool refused admission, so it never knew the submission; `onPost` may land the same slot anyway. */
function refusedApi(pool:ReturnType<typeof epochPool>,error:Error,onPost:(body:unknown)=>void=()=>{}):PoolApi {
 return (async(path:string,body?:unknown)=>{
  if(path.startsWith('/batches')){const from=Number(new URL(path,'http://pool').searchParams.get('from')??0);return {total:pool.records.length,batches:pool.records.slice(from,from+50)};}
  if(path==='/spends'){onPost(body);throw error;}
  throw missing();
 }) as PoolApi;
}
function includedApi(onPost:(body:unknown)=>void=()=>{}):PoolApi {
 let posted=false;
 return (async(path:string,body?:unknown)=>{
  if(path.startsWith('/batches'))return {total:1,batches:[]};
  if(path==='/spends'){posted=true;onPost(body);return {};}
  if(!posted)throw missing();
  return {status:'included',txid:TXID};
 }) as PoolApi;
}

test('Lightning funding persists one exact private withdrawal before POST and never reads ordinary coins',async()=>{
 const store=new Store(),wallet=await open(store);let posts=0,proofs=0;
 try{
  await fund(wallet,[400n,900n]);
  wallet.prover={prove:async()=>{proofs++;return prover.prove(undefined as never,'spend');}};
  wallet.getSpendableVtxos=async()=>{throw new Error('ordinary coins touched');};wallet.send=async()=>{throw new Error('native send touched');};
  wallet.api=includedApi(body=>{posts++;const saved=store.rows.get('fund-1')!;assert.deepEqual(body,saved.body);assert.equal(saved.state,'prepared');assert.equal(saved.destination,destination);assert.equal(saved.amount,'700');assert.equal(saved.body.program,hex.encode(ArkAddress.decode(destination).pkScript.subarray(2)));assert.equal(saved.nullifiers.length,1);assert.equal(saved.body.publics[4],'700');});
  assert.equal(await wallet.fundLightning('fund-1',PAYMENT,destination,700n,store),TXID);
  assert.equal(store.rows.get('fund-1')!.state,'included');assert.equal(posts,1);assert.equal(proofs,1);
  assert.equal(await wallet.fundLightning('fund-1',PAYMENT,destination,700n,store),TXID);assert.equal(posts,1);assert.equal(proofs,1);
  await assert.rejects(wallet.fundLightning('fund-1',PAYMENT,destination,600n,store),/mismatch|different/i);
  await assert.rejects(wallet.fundLightning('fund-2',PAYMENT,destination,330n,store),/already|payment/i);assert.equal(posts,1);
 }finally{await wallet.dispose();}
});

test('a lost response and reload retain reservations and replay the same proof, id, and nullifier',async()=>{
 const store=new Store(),repository=new InMemoryShieldedNoteRepository();let proofs=0;
 const p:ShieldedProver={prove:async()=>{proofs++;return prover.prove(undefined as never,'spend');}};
 let wallet=await open(store,repository,p),saved:LightningSpendRecord;
 try{
  await fund(wallet);
  wallet.api=(async(path:string)=>{if(path.startsWith('/spends/'))throw missing();throw new Error('response lost');}) as PoolApi;
  await assert.rejects(wallet.fundLightning('lost',PAYMENT,destination,700n,store),/response lost/);
  saved=clone(store.rows.get('lost')!);assert.equal(wallet.inFlight.has(BigInt(saved.nullifiers[0]!)),true);
  const head={batches:1,root:String(wallet.account.latestRoot())};
  await wallet.dispose();wallet=await open(store,repository,p,head);
  assert.equal(wallet.resumed,true);assert.equal(wallet.inFlight.has(BigInt(saved.nullifiers[0]!)),true);assert.equal(wallet.canWithdraw(700n),false);
  wallet.api=includedApi(body=>assert.deepEqual(body,saved.body));
  assert.equal(await wallet.fundLightning('lost',PAYMENT,destination,700n,store),TXID);assert.equal(proofs,1);
  assert.deepEqual(store.rows.get('lost')!.body,saved.body);
 }finally{await wallet.dispose();}
});

test('failed durable writes submit nothing, and ambiguous polls never release or select a replacement',async()=>{
 const store=new Store(),wallet=await open(store);let posts=0;
 try{
  await fund(wallet,[900n,1000n]);wallet.api=(async()=>{posts++;throw new Error('unexpected POST');}) as PoolApi;
  const create=store.create.bind(store);store.create=async()=>{throw new Error('disk full');};
  await assert.rejects(wallet.fundLightning('failure',PAYMENT,destination,700n,store),/disk full/);assert.equal(posts,0);
  store.create=create;wallet.api=(async(path:string)=>{if(path==='/spends'){posts++;return {};}throw missing();}) as PoolApi;
  await assert.rejects(wallet.fundLightning('pending',PAYMENT,destination,700n,store),/Unknown spend/);
  const saved=clone(store.rows.get('pending')!);
  await assert.rejects(wallet.fundLightning('pending',PAYMENT,destination,700n,store),/Unknown spend/);
  assert.deepEqual(store.rows.get('pending')!.body,saved.body);assert.equal(wallet.inFlight.has(BigInt(saved.nullifiers[0]!)),true);assert.equal(posts,2);
 }finally{await wallet.dispose();}
});

test('a landed Lightning funding whose sync fails is reported funded, and its note stays held',async()=>{
 const store=new Store(),wallet=await open(store);
 try{
  await fund(wallet);const api=includedApi();
  wallet.api=(async(path:string,body?:unknown)=>{if(path.startsWith('/batches'))throw new Error('The pool did not answer.');return api(path,body);}) as PoolApi;
  assert.equal(await wallet.fundLightning('sync-down',PAYMENT,destination,700n,store),TXID);
  const saved=store.rows.get('sync-down')!;assert.deepEqual([saved.state,wallet.inFlight.has(BigInt(saved.nullifiers[0]!))],['included',true]);
 }finally{await wallet.dispose();}
});

test('only an explicit dropped status releases a Lightning reservation; retry needs a new artifact',async()=>{
 const store=new Store(),wallet=await open(store);
 try{
  await fund(wallet);wallet.api=(async(path:string)=>path==='/spends'?{}:{status:'dropped',reason:'conclusively refused'}) as PoolApi;
  await assert.rejects(wallet.fundLightning('dropped',PAYMENT,destination,700n,store),/conclusively refused/);
  assert.equal(wallet.inFlight.size,0);assert.equal(store.rows.get('dropped')!.state,'dropped');
  wallet.api=includedApi();await assert.rejects(wallet.fundLightning('dropped',PAYMENT,destination,700n,store),/conclusively refused/);
  const refused=await wallet.fundLightning('dropped',PAYMENT,destination,700n,store).catch((error:unknown)=>error);
  assert.deepEqual(failedSend(refused,true),{unknown:false,error:'conclusively refused'},'the notes are free again, so the result says Not sent');
  const short=await wallet.fundLightning('too-big',PAYMENT,destination,1_000_000n,store).catch((error:unknown)=>error);
  // Nothing was written before the note was picked, so the refusal is Not sent even once a payment of this review exists.
  for(const started of [false,true])assert.deepEqual(failedSend(short,started),{unknown:false,error:'No single pool note covers the full Lightning payment.'},String(started));
  assert.equal(await wallet.fundLightning('retry',PAYMENT,destination,700n,store),TXID);
 }finally{await wallet.dispose();}
});

const tx=(txid:string,index:number,script:Uint8Array,leaf?:ExtendedVirtualCoin['proofTapLeafScript'])=>{const t=new Transaction({allowUnknownOutputs:true});t.addInput({txid,index,witnessUtxo:{script,amount:1000n},...(leaf?{tapLeafScript:[leaf]}:{})});t.addOutput({script,amount:1000n});return t;};
const signingRequest=(coin:ExtendedVirtualCoin,tree:VtxoScript,statement:bigint)=>{
 const head=tx('dd'.repeat(32),0,hex.decode(SCRIPT)),mine=tx(coin.txid,coin.vout,tree.pkScript,tree.leaves[0]),ark=new Transaction({allowUnknownOutputs:true});
 ark.addInput({txid:head.id,index:0,witnessUtxo:{script:hex.decode(SCRIPT),amount:1000n}});
 ark.addInput({txid:mine.id,index:0,witnessUtxo:{script:tree.pkScript,amount:1000n},tapLeafScript:[tree.leaves[0]!]});ark.addOutput({script:tree.pkScript,amount:2000n});ark.addOutput(batchWitnessOutput([statement]));
 return {status:'signing',arkTx:base64.encode(ark.toPSBT()),checkpoints:[base64.encode(head.toPSBT()),base64.encode(mine.toPSBT())],checkpoint:base64.encode(mine.toPSBT()),vin:1};
};
test('one external HD payout is shielded directly and only its child signer signs the deposit',async()=>{
 const store=new Store(),wallet=await open(store),child=SingleKey.fromHex('22'.repeat(32)),key=await child.xOnlyPublicKey();
 const tree=new VtxoScript([hex.decode('20'+hex.encode(key)+'ac')]);
 const coin={txid:'cc'.repeat(32),vout:1,value:1000,status:{confirmed:true},script:hex.encode(tree.pkScript),createdAt:new Date(),isUnrolled:false,tapTree:tree.encode(),proofTapLeafScript:tree.leaves[0]!,forfeitTapLeafScript:tree.leaves[0]!} satisfies ExtendedVirtualCoin;
 let posted=false,signed=false,childSigns=0,signing:ReturnType<typeof signingRequest>|undefined;
 const signer={xOnlyPublicKey:()=>child.xOnlyPublicKey(),compressedPublicKey:()=>child.compressedPublicKey(),signerSession:()=>child.signerSession(),signMessage:child.signMessage.bind(child),sign:async(...args:Parameters<typeof child.sign>)=>{childSigns++;return child.sign(...args);}};
 try{
  wallet.getSpendableVtxos=async()=>{throw new Error('ordinary coins touched');};wallet.send=async()=>{throw new Error('native send touched');};
  wallet.api=(async(path:string,body?:any)=>{
   if(path.startsWith('/batches'))return {total:0,batches:[]};
   if(path==='/spends'){posted=true;assert.equal(store.rows.get('shield')!.state,'prepared');assert.equal(body.publics[3],'1000');assert.equal(body.coin.txid,coin.txid);signing=signingRequest(coin,tree,BigInt(body.publics[0]));return {};}
   if(path.endsWith('/sign')){signed=true;const input=Transaction.fromPSBT(base64.decode(body.arkTx)).getInput(1);assert.equal(input.tapScriptSig?.length,1);assert.equal(hex.encode(input.tapScriptSig![0]![0].pubKey),hex.encode(key));return {};}
   if(!posted)throw missing();return signed?{status:'included',txid:TXID}:signing;
  }) as PoolApi;
  const handle=await wallet.shieldLightning(coin,signer,store,{id:'shield',reference:`${coin.txid}:${coin.vout}`});
  assert.equal((await handle.settled()).txid,TXID);assert.equal(childSigns,2);assert.equal(store.rows.get('shield')!.state,'included');
  assert.equal((await (await wallet.shieldLightning(coin,signer,store,{id:'shield',reference:`${coin.txid}:${coin.vout}`})).settled()).txid,TXID);assert.equal(childSigns,2);
 }finally{await wallet.dispose();}
});

test('embedded child-key bytes are rejected before proving unless they are the exact signature operand',async()=>{
 const child=SingleKey.fromHex('22'.repeat(32)),foreign=await SingleKey.fromHex('33'.repeat(32)).xOnlyPublicKey(),key=hex.encode(await child.xOnlyPublicKey());
 for(const embedded of [`00${key}`,`f${key}0`]){
  const store=new Store(),wallet=await open(store);let proofs=0,requests=0;
  const script=Script.encode([hex.decode(embedded),'DROP',foreign,'CHECKSIG']),tree=new VtxoScript([script]);
  const coin:ExtendedVirtualCoin={txid:'cc'.repeat(32),vout:1,value:1000,status:{confirmed:true},script:hex.encode(tree.pkScript),createdAt:new Date(),isUnrolled:false,tapTree:tree.encode(),proofTapLeafScript:tree.leaves[0]!,forfeitTapLeafScript:tree.leaves[0]!};
  try{
   assert.equal(hex.encode(script).includes(key),true);
   wallet.prover={prove:async()=>{proofs++;throw new Error('The prover must not run');}};wallet.api=(async()=>{requests++;throw new Error('The API must not run');}) as PoolApi;
   await assert.rejects(async()=>{const handle=await wallet.shieldLightning(coin,child,store,{id:'embedded',reference:`${coin.txid}:${coin.vout}`});await handle.settled();},/child signer/);
   assert.equal(proofs,0);assert.equal(requests,0);assert.equal(store.rows.size,0);
  }finally{await wallet.dispose();}
 }
});

test('both DefaultVtxo child signature leaves pass the payout signer check',async()=>{
 const child=SingleKey.fromHex('22'.repeat(32)),tree=new DefaultVtxo.Script({pubKey:await child.xOnlyPublicKey(),serverPubKey:ArkAddress.decode(ADDRESS).serverPubKey,csvTimelock:{type:'seconds',value:1024n}});
 for(const leaf of [tree.forfeit(),tree.exit()]){
  const store=new Store(),wallet=await open(store);let proofs=0;
  const coin:ExtendedVirtualCoin={txid:'cc'.repeat(32),vout:1,value:1000,status:{confirmed:true},script:hex.encode(tree.pkScript),createdAt:new Date(),isUnrolled:false,tapTree:tree.encode(),proofTapLeafScript:leaf,forfeitTapLeafScript:tree.forfeit()};
  try{
   wallet.prover={prove:async()=>{proofs++;throw new Error('validated child signature operand');}};
   const handle=await wallet.shieldLightning(coin,child,store,{id:'default',reference:`${coin.txid}:${coin.vout}`});
   await assert.rejects(handle.settled(),/validated child signature operand/);assert.equal(proofs,1);
  }finally{await wallet.dispose();}
 }
});

test('durable funding holds are refreshed before ordinary private note selection',async()=>{
 const store=new Store(),repository=new InMemoryShieldedNoteRepository(),first=await open(store,repository),second=await open(store,repository);
 try{
  await fund(first);second.account=first.account;
  first.api=(async()=>{throw new Error('network unknown');}) as PoolApi;
  await assert.rejects(first.fundLightning('held',PAYMENT,destination,700n,store),/network unknown/);
  const handle=await second.withdraw(destination,700n);
  const error=await handle.settled().then(()=>assert.fail('expected a refusal'),(e:unknown)=>e);
  assert.deepEqual([(error as Error).message,causes(error).includes('No single note covers this amount.')],['Some of your notes are held by an earlier payment or wallet task, so this amount is not available right now. Check Activity before you try again.',true]);
 }finally{await first.dispose();await second.dispose();}
});

test('concurrent calls for one Lightning artifact share its single submission',async()=>{
 const store=new Store(),wallet=await open(store);let gets=0,posts=0,posted=false,release!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 try{
  await fund(wallet);wallet.api=(async(path:string)=>{
   if(path.startsWith('/batches'))return {total:1,batches:[]};
   if(path==='/spends'){posts++;posted=true;return {};}
   if(!posted){gets++;entered();await gate;throw missing();}return {status:'included',txid:TXID};
  }) as PoolApi;
  const first=wallet.fundLightning('concurrent',PAYMENT,destination,700n,store);await started;
  const second=wallet.fundLightning('concurrent',PAYMENT,destination,700n,store);await new Promise(resolve=>setTimeout(resolve,20));release();
  assert.deepEqual(await Promise.all([first,second]),[TXID,TXID]);assert.equal(gets,1);assert.equal(posts,1);
 }finally{release();await wallet.dispose();}
});

test('a concurrent journal winner keeps its original body and never reserves the losing proof input',async()=>{
 const store=new Store(),first=await open(store),second=await open(store);let releaseFirst!:()=>void,releaseSecond!:()=>void,enteredFirst!:()=>void,enteredSecond!:()=>void;
 const gateFirst=new Promise<void>(r=>{releaseFirst=r;}),gateSecond=new Promise<void>(r=>{releaseSecond=r;}),readyFirst=new Promise<void>(r=>{enteredFirst=r;}),readySecond=new Promise<void>(r=>{enteredSecond=r;});
 try{
  await fund(first,[900n,1000n]);second.account=first.account;
  const [winner,loser]=first.account.notes().sort((a,b)=>a.amount<b.amount?-1:1);second.notes.inFlight.add(winner!.nullifier);
  first.prover={prove:async()=>{enteredFirst();await gateFirst;return prover.prove(undefined as never,'spend');}};
  second.prover={prove:async()=>{enteredSecond();await gateSecond;return prover.prove(undefined as never,'spend');}};
  first.api=includedApi();second.api=includedApi(body=>assert.deepEqual(body,store.rows.get('race')!.body));
  const a=first.fundLightning('race',PAYMENT,destination,700n,store);await readyFirst;
  const b=second.fundLightning('race',PAYMENT,destination,700n,store);await readySecond;
  releaseFirst();assert.equal(await a,TXID);releaseSecond();assert.equal(await b,TXID);
  assert.equal(store.rows.get('race')!.nullifiers[0],String(winner!.nullifier));assert.equal(second.inFlight.has(loser!.nullifier),false);
 }finally{releaseFirst();releaseSecond();await first.dispose();await second.dispose();}
});

test('an inclusion journal write failure keeps the saved body and reservation without another POST',async()=>{
 const store=new Store(),wallet=await open(store);let posts=0;
 try{
  await fund(wallet);const finish=store.finish.bind(store);store.finish=async()=>{throw new Error('inclusion disk failure');};
  wallet.api=includedApi(()=>{posts++;});
  await assert.rejects(wallet.fundLightning('included-write',PAYMENT,destination,700n,store),/inclusion disk failure/);
  const saved=clone(store.rows.get('included-write')!);assert.equal(saved.state,'prepared');assert.equal(wallet.inFlight.has(BigInt(saved.nullifiers[0]!)),true);
  store.finish=finish;assert.equal(await wallet.fundLightning('included-write',PAYMENT,destination,700n,store),TXID);
  assert.equal(posts,1);assert.deepEqual(store.rows.get('included-write')!.body,saved.body);
 }finally{await wallet.dispose();}
});

test('an unreadable or inconsistent journal blocks wallet startup and ordinary spending',async()=>{
 const store=new Store(),repository=new InMemoryShieldedNoteRepository(),wallet=await open(store,repository);
 try{
  await fund(wallet);wallet.api=(async()=>{throw new Error('network unknown');}) as PoolApi;
  await assert.rejects(wallet.fundLightning('corrupt',PAYMENT,destination,700n,store),/network unknown/);
  store.rows.get('corrupt')!.body.program='00'.repeat(32);
  await assert.rejects(open(store,repository),/saved Lightning spend is invalid/);
  const handle=await wallet.withdraw(destination,330n);await assert.rejects(handle.settled(),/saved Lightning spend is invalid/);
  const list=store.list.bind(store);store.list=async()=>{throw new Error('journal unavailable');};
  await assert.rejects(open(store,repository),/journal unavailable/);store.list=list;
 }finally{await wallet.dispose();}
});

test('closing a wallet cancels pending Lightning funding and shielding before disposing their service',async()=>{
 for(const kind of ['fund','shield'] as const){
  const store=new Store(),repository=new InMemoryShieldedNoteRepository(),wallet=await open(store,repository);
  const child=SingleKey.fromHex('22'.repeat(32)),tree=new VtxoScript([hex.decode('20'+hex.encode(await child.xOnlyPublicKey())+'ac')]);
  const coin:ExtendedVirtualCoin={txid:'cc'.repeat(32),vout:1,value:1000,status:{confirmed:true},script:hex.encode(tree.pkScript),createdAt:new Date(),isUnrolled:false,tapTree:tree.encode(),proofTapLeafScript:tree.leaves[0]!,forfeitTapLeafScript:tree.leaves[0]!};
  let posted=false,entered!:()=>void,timer:ReturnType<typeof setTimeout>|undefined;
  const polling=new Promise<void>(resolve=>{entered=resolve;});let action:Promise<unknown>|undefined;
  try{
   if(kind==='fund')await fund(wallet);
   wallet.api=(async(path:string)=>{if(path==='/spends'){posted=true;return {};}if(!posted)throw missing();entered();return {status:'pending'};}) as PoolApi;
   action=kind==='fund'?wallet.fundLightning('closing',PAYMENT,destination,700n,store):(await wallet.shieldLightning(coin,child,store,{id:'closing',reference:`${coin.txid}:${coin.vout}`})).settled();
   const failed=assert.rejects(action,/closed/);await polling;
   wallet.swaps={[Symbol.asyncDispose]:async()=>{await action!.catch(()=>{});}} as never;
   await Promise.race([wallet.dispose(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Lightning disposal deadlocked')),3000);})]);await failed;
   const record=store.rows.get('closing')!;assert.equal(record.state,'prepared');
   const restored=await open(store,repository);
   try{assert.equal(restored.inFlight.has(BigInt(record.nullifiers[0]!)),true);if(kind==='shield')assert.equal(restored.planFor([{txid:coin.txid,vout:coin.vout,value:coin.value}],false),undefined);}finally{await restored.dispose();}
  }finally{if(timer)clearTimeout(timer);await wallet.dispose();await action?.catch(()=>{});}
 }
});

test('a proof that outlives its HTLC deadline stays reserved and cannot be POSTed or extended',async t=>{
 const store=new Store(),wallet=await open(store);let now=1_000_000,posts=0;
 try{
  await fund(wallet);t.mock.method(Date,'now',()=>now);
  wallet.prover={prove:async()=>{now=1_002_000;return prover.prove(undefined as never,'spend');}};
  wallet.api=(async(path:string)=>{if(path==='/spends'){posts++;return {};}throw missing();}) as PoolApi;
  await assert.rejects(wallet.fundLightning('expired',PAYMENT,destination,700n,store,undefined,1001),/expired|deadline/i);
  const saved=store.rows.get('expired')!;assert.equal(saved.state,'prepared');assert.equal(saved.expiresAt,1001);assert.equal(posts,0);assert.equal(wallet.inFlight.has(BigInt(saved.nullifiers[0]!)),true);
  await assert.rejects(wallet.fundLightning('expired',PAYMENT,destination,700n,store,undefined,2000),/different|changed/i);assert.equal(posts,0);
  await assert.rejects(wallet.fundLightning('expired',PAYMENT,destination,700n,store,undefined,1001),/expired|deadline/i);assert.equal(posts,0);
 }finally{await wallet.dispose();}
});

test('expired Lightning requests still reconcile known pending or included submissions',async t=>{
 let now=1_000_000;t.mock.method(Date,'now',()=>now);
 for(const initial of ['pending','included'] as const){
  const store=new Store(),wallet=await open(store);let gets=0,posts=0;
  try{
   await fund(wallet);now=1_000_000;wallet.api=(async()=>{throw new Error('network unknown');}) as PoolApi;
   await assert.rejects(wallet.fundLightning('known',PAYMENT,destination,700n,store,undefined,1001),/network unknown/);
   now=1_002_000;wallet.api=(async(path:string)=>{
    if(path.startsWith('/batches'))return {total:1,batches:[]};
    if(path==='/spends'){posts++;throw new Error('expired POST');}
    return initial==='pending'&&gets++===0?{status:'pending'}:{status:'included',txid:TXID};
   }) as PoolApi;
   assert.equal(await wallet.fundLightning('known',PAYMENT,destination,700n,store,undefined,1001),TXID);assert.equal(posts,0);assert.equal(store.rows.get('known')!.state,'included');
  }finally{await wallet.dispose();}
 }
});

test('an internal pool API retry checks the funding deadline again before POSTing',async t=>{
 const store=new Store(),wallet=await open(store);let now=1_000_000,posts=0;
 try{
  await fund(wallet);t.mock.method(Date,'now',()=>now);
  const fetcher=(async(_url:unknown,init?:RequestInit)=>{
   if(init?.method==='POST'){posts++;now=1_002_000;return new Response(JSON.stringify({error:'busy'}),{status:503});}
   return new Response(JSON.stringify({error:'Unknown spend'}),{status:404});
  }) as typeof fetch;
  wallet.api=<T,>(path:string,body?:unknown,beforeRequest?:()=>void)=>rollupApi<T>(path,body,fetcher,0,'',beforeRequest);
  await assert.rejects(wallet.fundLightning('retry-expiry',PAYMENT,destination,700n,store,undefined,1001),/expired|deadline/);
  assert.equal(posts,1);assert.equal(store.rows.get('retry-expiry')!.state,'prepared');assert.equal(wallet.inFlight.size,1);
 }finally{await wallet.dispose();}
});

test('a rate-limit delay cannot submit expired Lightning funding or release its reservation',async t=>{
 const store=new Store(),wallet=await open(store);let posts=0,posted!:()=>void;
 const started=new Promise<void>(resolve=>{posted=resolve;});
 try{
  await fund(wallet);clearTimeout((wallet as any).timer);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1_000_000});
  const fetcher=(async(_url:unknown,init?:RequestInit)=>{
   if(init?.method==='POST'){posts++;posted();return new Response('Cloudflare rate limit',{status:429,headers:{'Retry-After':'2'}});}
   return Response.json({error:'Unknown spend'},{status:404});
  }) as typeof fetch;
  wallet.api=<T,>(path:string,body?:unknown,beforeRequest?:()=>void)=>rollupApi<T>(path,body,fetcher,0,'https://funding-expiry.test',beforeRequest);
  const pending=assert.rejects(wallet.fundLightning('rate-expiry',PAYMENT,destination,700n,store,undefined,1001),/funding deadline expired/);
  await started;await setImmediate();assert.equal(posts,1);
  t.mock.timers.tick(2000);await pending;
  assert.equal(posts,1);assert.equal(store.rows.get('rate-expiry')!.state,'prepared');assert.equal(wallet.inFlight.size,1);
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('Lightning shielding polls slowly while still signing inside a 30-second round',async t=>{
 const store=new Store(),wallet=await open(store),child=SingleKey.fromHex('22'.repeat(32)),tree=new VtxoScript([hex.decode('20'+hex.encode(await child.xOnlyPublicKey())+'ac')]);
 const coin:ExtendedVirtualCoin={txid:'cc'.repeat(32),vout:1,value:1000,status:{confirmed:true},script:hex.encode(tree.pkScript),createdAt:new Date(),isUnrolled:false,tapTree:tree.encode(),proofTapLeafScript:tree.leaves[0]!,forfeitTapLeafScript:tree.leaves[0]!};
 let posted=false,signedAt=0,polls=0,signingRequested=false,firstPollSeen!:()=>void,signPosted!:()=>void,signing:ReturnType<typeof signingRequest>|undefined;
 const firstPoll=new Promise<void>(resolve=>{firstPollSeen=resolve;}),signed=new Promise<void>(resolve=>{signPosted=resolve;});
 try{
  clearTimeout((wallet as any).timer);t.mock.timers.enable({apis:['Date','setTimeout'],now:1_000_000});
  wallet.api=(async(path:string,body?:any)=>{
   if(path.startsWith('/batches'))return {total:0,batches:[]};
   if(path==='/spends'){posted=true;signing=signingRequest(coin,tree,BigInt(body.publics[0]));return {};}
   if(path.endsWith('/sign')){signedAt=Date.now();signPosted();return {};}
   if(!posted)throw missing();
   polls++;firstPollSeen();
   if(signedAt)return {status:'included',txid:TXID};
   if(Date.now()>=1_006_001){signingRequested=true;return signing;}
   return {status:'pending'};
  }) as PoolApi;
  const handle=await wallet.shieldLightning(coin,child,store,{id:'slow-poll',reference:`${coin.txid}:${coin.vout}`}),pending=handle.settled();
  await firstPoll;await setImmediate();
  for(let elapsed=250;elapsed<=15_000&&!signingRequested;elapsed+=250){t.mock.timers.tick(250);await setImmediate();}
  assert.equal(signingRequested,true);await signed;await setImmediate();t.mock.timers.tick(1000);
  assert.equal((await pending).txid,TXID);assert.ok(polls<=6,String(polls));assert.ok(signedAt>=1_006_001&&signedAt<=1_011_001,String(signedAt));
 }finally{t.mock.timers.reset();await wallet.dispose();}
});

test('a window-tag refusal the pool never admitted drops the saved spend and frees its note again',async()=>{
 const store=new Store(),{wallet,pool}=await funded(store);
 try{
  wallet.api=refusedApi(pool,refusal('window-tag',WINDOW_TAG));
  await assert.rejects(wallet.fundLightning('window',PAYMENT,destination,700n,store),/window leaf/);
  const saved=store.rows.get('window')!;
  assert.equal(saved.state,'dropped');assert.match(saved.reason!,/window leaf/);
  assert.equal(wallet.inFlight.size,0);assert.equal(wallet.canWithdraw(700n),true);
 }finally{await wallet.dispose();}
});

test('a window-tag refusal whose own slot already landed finishes the saved spend as included',async()=>{
 const store=new Store(),{wallet,pool}=await funded(store);
 try{
  wallet.api=refusedApi(pool,refusal('window-tag',WINDOW_TAG),body=>{const {slot,publics,ciphertext}=fromBody(body as EpochSpendBody);pool.land('spend',[{slot,publics,ciphertext}]);});
  assert.equal(await wallet.fundLightning('landed',PAYMENT,destination,700n,store),pool.records[1]!.txid);
  const saved=store.rows.get('landed')!;
  assert.equal(saved.state,'included');assert.equal(saved.txid,pool.records[1]!.txid);
  assert.equal(wallet.account.notes().some(n=>n.nullifier===BigInt(saved.nullifiers[0]!)),false);
 }finally{await wallet.dispose();}
});

test('a lapsed Lightning funding deadline stays reserved while an earlier POST could still be admitting, then drops and frees its note',async t=>{
 const store=new Store(),{wallet,pool}=await funded(store);let now=1_000_000,posts=0;
 try{
  t.mock.method(Date,'now',()=>now);
  wallet.prover={prove:async()=>{now=1_002_000;return prover.prove(undefined as never,'spend');}};
  wallet.api=refusedApi(pool,refusal('never','posted'),()=>{posts++;});
  await assert.rejects(wallet.fundLightning('lapsed',PAYMENT,destination,700n,store,undefined,1001),/deadline expired/);
  const held=store.rows.get('lapsed')!;
  assert.equal(held.state,'prepared');assert.equal(wallet.inFlight.has(BigInt(held.nullifiers[0]!)),true);
  now=(1001+600)*1000;
  await assert.rejects(wallet.fundLightning('lapsed',PAYMENT,destination,700n,store,undefined,1001),/deadline expired/);
  const saved=store.rows.get('lapsed')!;
  assert.equal(posts,0);assert.equal(saved.state,'dropped');assert.match(saved.reason!,/deadline expired/);
  assert.equal(wallet.inFlight.size,0);
 }finally{await wallet.dispose();}
});

test('an unchecked account decides nothing, so a window-tag refusal stays reserved until the pool answers',async()=>{
 const store=new Store(),{wallet,pool}=await funded(store);
 try{
  let unchecked=true;
  wallet.api=refusedApi(pool,refusal('window-tag',WINDOW_TAG),()=>{(wallet as any).offline=unchecked;});
  await assert.rejects(wallet.fundLightning('unchecked',PAYMENT,destination,700n,store),/window leaf/);
  assert.equal(store.rows.get('unchecked')!.state,'prepared');assert.equal(wallet.inFlight.size,1);
  unchecked=false;(wallet as any).offline=false;
  await assert.rejects(wallet.fundLightning('unchecked',PAYMENT,destination,700n,store),/window leaf/);
  assert.equal(store.rows.get('unchecked')!.state,'dropped');assert.equal(wallet.inFlight.size,0);
 }finally{await wallet.dispose();}
});

test('a window-tag refusal stays reserved when the account never held the note, so it cannot say where it went',async()=>{
 const store=new Store(),{wallet,pool}=await funded(store),second=await open(store);
 try{
  wallet.api=refusedApi(pool,refusal('busy','pool unavailable'));
  await assert.rejects(wallet.fundLightning('elsewhere',PAYMENT,destination,700n,store),/pool unavailable/);
  second.api=refusedApi(epochPool(hash,EPOCH_LEN),refusal('window-tag',WINDOW_TAG));
  await assert.rejects(second.fundLightning('elsewhere',PAYMENT,destination,700n,store),/window leaf/);
  assert.equal(store.rows.get('elsewhere')!.state,'prepared');assert.equal(second.inFlight.size,1);
 }finally{await second.dispose();await wallet.dispose();}
});

/** A plain HD Lightning payout coin and the child key that signs it, as shieldLightning requires. */
async function payout(){
 const child=SingleKey.fromHex('22'.repeat(32)),tree=new VtxoScript([hex.decode('20'+hex.encode(await child.xOnlyPublicKey())+'ac')]);
 const coin:ExtendedVirtualCoin={txid:'cc'.repeat(32),vout:1,value:1000,status:{confirmed:true},script:hex.encode(tree.pkScript),createdAt:new Date(),isUnrolled:false,tapTree:tree.encode(),proofTapLeafScript:tree.leaves[0]!,forfeitTapLeafScript:tree.leaves[0]!};
 return {child,coin,reference:`${coin.txid}:${coin.vout}`};
}
const sees=(wallet:ShieldedWallet,coin:ExtendedVirtualCoin,state:()=>Record<string,unknown>|undefined)=>{
 (wallet.indexerProvider as any).getVtxos=async(o:{outpoints?:{txid:string;vout:number}[]})=>{
  const found=state();
  return {vtxos:o.outpoints?.some(p=>p.txid===coin.txid&&p.vout===coin.vout)&&found?[{txid:coin.txid,vout:coin.vout,...found}]:[]};
 };
};

test('a window-tag refusal on a shield whose payout coin is unspent drops it and frees the coin',async()=>{
 const store=new Store(),{wallet,pool}=await funded(store),{child,coin,reference}=await payout();
 try{
  sees(wallet,coin,()=>({isSpent:false,spentBy:'',isSwept:false,isUnrolled:false}));
  wallet.api=refusedApi(pool,refusal('window-tag',WINDOW_TAG));
  const handle=await wallet.shieldLightning(coin,child,store,{id:'shield-unspent',reference});
  await assert.rejects(handle.settled(),/window leaf/);
  const saved=store.rows.get('shield-unspent')!;
  assert.equal(saved.state,'dropped');assert.match(saved.reason!,/window leaf/);
  assert.ok(wallet.planFor([{txid:coin.txid,vout:coin.vout,value:coin.value}],false),'the payout coin is shieldable again');
 }finally{await wallet.dispose();}
});

test('a window-tag refusal on a shield whose deposit landed in a pool batch finishes it included with that batch txid',async()=>{
 const store=new Store(),{wallet,pool}=await funded(store),{child,coin,reference}=await payout();
 try{
  sees(wallet,coin,()=>pool.records.length>1?{isSpent:true,spentBy:'bb'.repeat(32),arkTxId:pool.records.at(-1)!.txid}:{isSpent:false,spentBy:''});
  wallet.api=refusedApi(pool,refusal('window-tag',WINDOW_TAG),body=>{const {slot,publics,ciphertext}=fromBody(body as EpochSpendBody);pool.land('spend',[{slot,publics,ciphertext}]);});
  const handle=await wallet.shieldLightning(coin,child,store,{id:'shield-landed',reference});
  const txid=(await handle.settled()).txid;
  assert.equal(pool.records.length,2);
  const landed=pool.records[1]!.txid;
  assert.equal(txid,landed,'the batch that carried the deposit, not the funding batch');
  const saved=store.rows.get('shield-landed')!;
  assert.equal(saved.state,'included');assert.equal(saved.txid,landed);
  assert.equal(wallet.shieldedBalance(),1900n,'the funding deposit plus the landed payout');
 }finally{await wallet.dispose();}
});

for(const [name,state] of [['spent by a transaction outside this pool',{isSpent:true,spentBy:'bb'.repeat(32),arkTxId:'ee'.repeat(32)}],
 ['spent with no Arkade transaction named',{isSpent:true,spentBy:'bb'.repeat(32)}],
 ['swept by the server',{isSpent:false,spentBy:'',isSwept:true}],
 ['unknown to the indexer',undefined]] as const)
 test(`a window-tag refusal on a shield keeps its payout coin reserved when the coin is ${name}`,async()=>{
  const store=new Store(),{wallet,pool}=await funded(store),{child,coin,reference}=await payout();
  try{
   sees(wallet,coin,()=>state as Record<string,unknown>|undefined);
   wallet.api=refusedApi(pool,refusal('window-tag',WINDOW_TAG));
   const handle=await wallet.shieldLightning(coin,child,store,{id:'shield-unclear',reference});
   await assert.rejects(handle.settled(),/window leaf/);
   assert.equal(store.rows.get('shield-unclear')!.state,'prepared');
   assert.equal(wallet.planFor([{txid:coin.txid,vout:coin.vout,value:coin.value}],false),undefined,'the payout coin stays reserved');
  }finally{await wallet.dispose();}
 });

const FEE=shieldedKeysOf(hash,'33'.repeat(32)),FEE_REFUSAL='A deposit of 1000 sats owes a 100-sat deposit fee to this pool; this one carries 0. Reload the page to shield at the current fee.';
/** The pool starts charging a flat `fixedSats`, and the wallet accepts it as the page's banner would. */
async function chargeFee(wallet:ShieldedWallet,fixedSats=100){const depositFee={fixedSats,bps:0,address:FEE.address};wallet.pool={...wallet.pool,status:{...status,pool:{...status.pool!,depositFee}}};await wallet.acceptDepositFee(depositFee);}
const feePaid=async(body:EpochSpendBody)=>(await openRollupNotes(hex.decode(body.ciphertext),FEE.keys.viewSecret))[0]?.amount;

test('a Lightning shield prepared before the fee is dropped on a fee refusal, its payout freed, and rebuilt with the fee',async()=>{
 const store=new Store(),{wallet,pool}=await funded(store),{child,coin,reference}=await payout(),posted:EpochSpendBody[]=[];
 try{
  sees(wallet,coin,()=>({isSpent:false,spentBy:'',isSwept:false,isUnrolled:false}));
  wallet.api=refusedApi(pool,refusal('busy','pool unavailable'));
  await assert.rejects((await wallet.shieldLightning(coin,child,store,{id:'before-fee',reference})).settled(),/pool unavailable/);
  const saved=clone(store.rows.get('before-fee')!);assert.equal(saved.state,'prepared');
  await chargeFee(wallet);
  wallet.api=refusedApi(pool,refusal('fee-missing',FEE_REFUSAL),body=>posted.push(body as EpochSpendBody));
  await assert.rejects((await wallet.shieldLightning(coin,child,store,{id:'before-fee',reference})).settled(),/owes a 100-sat deposit fee/);
  const dropped=store.rows.get('before-fee')!;
  assert.deepEqual([posted,dropped.state],[[saved.body],'dropped'],'the saved proof is sent unchanged, and the refusal finishes it');
  assert.equal((wallet as any).used.has(reference),false,'its payout is released');
  wallet.api=includedApi(body=>posted.push(body as EpochSpendBody));
  assert.equal((await (await wallet.shieldLightning(coin,child,store,{id:'after-fee',reference})).settled()).txid,TXID);
  assert.equal(await feePaid(posted[1]!),100n,'the rebuilt shield pays the fee in output 0');
 }finally{await wallet.dispose();}
});

test('a saved Lightning shield is resent while deposits are paused and the fee would eat it, so the pool still decides it',async()=>{
 const store=new Store(),{wallet,pool}=await funded(store),{child,coin,reference}=await payout(),small={...coin,value:400};
 try{
  sees(wallet,coin,()=>({isSpent:false,spentBy:'',isSwept:false,isUnrolled:false}));
  wallet.api=refusedApi(pool,refusal('busy','pool unavailable'));
  await assert.rejects((await wallet.shieldLightning(small,child,store,{id:'saved',reference})).settled(),/pool unavailable/);
  wallet.pool={...wallet.pool,status:{...status,pool:{...status.pool!,depositFee:{fixedSats:100,bps:0,address:FEE.address}}}};assert.ok(wallet.depositFeePaused);
  wallet.api=refusedApi(pool,refusal('fee-missing',FEE_REFUSAL));
  await assert.rejects(async()=>(await wallet.shieldLightning(small,child,store,{id:'saved',reference})).settled(),/owes a 100-sat deposit fee/);
  assert.deepEqual([store.rows.get('saved')!.state,(wallet as any).used.has(reference)],['dropped',false]);
 }finally{await wallet.dispose();}
});

test('a Lightning payout the fee would leave under the minimum is refused before it is prepared',async()=>{
 const store=new Store(),{wallet}=await funded(store),{child,coin,reference}=await payout(),posted:EpochSpendBody[]=[];let proofs=0,posts=0;
 try{
  await chargeFee(wallet);
  wallet.prover={prove:async()=>{proofs++;throw new Error('The prover must not run');}};
  wallet.api=(async(path:string)=>{if(path==='/spends')posts++;throw new Error('The pool must not be asked');}) as PoolApi;
  await assert.rejects(wallet.shieldLightning({...coin,value:429},child,store,{id:'small',reference}),/330-sat minimum after its 100-sat deposit fee/);
  assert.deepEqual([store.rows.size,proofs,posts],[0,0,0]);
  wallet.prover=prover;wallet.api=includedApi(body=>posted.push(body as EpochSpendBody));
  assert.equal((await (await wallet.shieldLightning({...coin,value:430},child,store,{id:'edge',reference})).settled()).txid,TXID,'430 sats net exactly the minimum');
  assert.equal(await feePaid(posted[0]!),100n);
 }finally{await wallet.dispose();}
});

test('a Lightning exit payout the pool paid out shields fee-free, and pays only after the pool refuses it for the fee',async()=>{
 const store=new Store(),{wallet,pool}=await funded(store),{child,coin,reference}=await payout(),posted:EpochSpendBody[]=[];
 try{
  sees(wallet,coin,()=>({isSpent:false,spentBy:'',isSwept:false,isUnrolled:false}));
  await chargeFee(wallet);wallet.account.txids.add(coin.txid);
  for(const [id,code,message] of [['exit-1','window-tag',WINDOW_TAG],['exit-2','fee-missing',FEE_REFUSAL]] as const){
   wallet.api=refusedApi(pool,refusal(code,message),body=>posted.push(body as EpochSpendBody));
   await assert.rejects((await wallet.shieldLightning(coin,child,store,{id,reference})).settled(),code==='window-tag'?/window leaf/:/deposit fee/);
  }
  wallet.api=includedApi(body=>posted.push(body as EpochSpendBody));
  await (await wallet.shieldLightning(coin,child,store,{id:'exit-3',reference})).settled();
  assert.deepEqual(await Promise.all(posted.map(feePaid)),[undefined,undefined,100n],'a window-tag drop leaves it exempt, and only the fee refusal makes the next attempt pay');
 }finally{await wallet.dispose();}
});

test('a fee refusal on a Lightning shield reads the fee again, so the next attempt meets the one the pool charges now',async()=>{
 const store=new Store(),{wallet,pool}=await funded(store),{child,coin,reference}=await payout(),raised={fixedSats:200,bps:0,address:FEE.address},refused=refusedApi(pool,refusal('fee-missing',FEE_REFUSAL));
 try{
  sees(wallet,coin,()=>({isSpent:false,spentBy:'',isSwept:false,isUnrolled:false}));
  await chargeFee(wallet);
  wallet.api=(async(path:string,body?:unknown)=>path==='/status'?{...status,pool:{...status.pool!,depositFee:raised}}:refused(path,body)) as PoolApi;
  await assert.rejects((await wallet.shieldLightning(coin,child,store,{id:'stale-fee',reference})).settled(),/owes a 100-sat deposit fee/);
  assert.deepEqual([store.rows.get('stale-fee')!.state,wallet.depositFee,wallet.depositFeePaused],['dropped',raised,raised],'200 is above the 100 accepted, so the next attempt waits for it');
 }finally{await wallet.dispose();}
});

test('a wallet with batch swaps off refuses renewal and the on-chain exit before any intent is registered, and still sends to itself offchain',async t=>{
 const settle=t.mock.method(Wallet.prototype,'settle',async()=>'renewed');t.mock.method(Wallet.prototype,'send',async()=>'sent');t.mock.method(Wallet.prototype,'sendSelectedVtxosToSelf',async()=>'migrated');
 const near=async()=>[{txid:TXID,vout:0,value:1000,expiresAt:Date.now()+SHIELD_FLOOR_MS-60_000}];
 const off=await open(new Store(),undefined,prover,undefined,{batchSwaps:false}),on=await open(new Store());
 try{
  off.coins=near;on.coins=near;
  for(const swap of [()=>off.renew(),()=>off.settle()])await assert.rejects(swap(),/batch stream/);
  assert.equal(await off.sendSelectedVtxosToSelf([]),'migrated','signer migration sends offchain, with no batch');
  assert.throws(()=>off.exitFromPool(1000,'Sending 1,000 sats on-chain',async()=>{throw new Error('the exit ran');},{to:'tb1qexit',sats:1000}),/batch stream/,'before the pool pays a fresh key');
  assert.equal(settle.mock.callCount(),0);
  assert.equal(await off.send({recipients:[{address:destination,amount:330}]}),'sent');
  assert.equal(await on.renew(),'renewed');assert.equal(settle.mock.callCount(),1);
 }finally{await off.dispose();await on.dispose();}
});

test('a wallet with batch swaps off refuses an on-chain send at quote time, whether a pool note or its Arkade coins would pay it',async()=>{
 const off=await open(new Store(),undefined,prover,undefined,{batchSwaps:false}),on=await open(new Store()),BTC='tb1qmt3ue2senlg6ddgmr76hwsk0rdvdk4rgeaen7l';
 try{
  for(const wallet of [off,on]){await fund(wallet,[30_000n]);wallet.getSpendableVtxos=(async()=>[{value:60_000}]) as never;}
  for(const amount of [20_000,50_000])await assert.rejects(off.router().route({raw:BTC,amount}),/batch stream/,`${amount} sats`);
  await assert.rejects(on.router().route({raw:BTC,amount:20_000}),/needs the recoverable companion wallet/,'a note covers it');
  assert.equal((await on.router().route({raw:BTC,amount:50_000})).railId,'onchain','the Arkade coins pay it');
 }finally{await off.dispose();await on.dispose();}
});

test('with Lightning attached, a wallet with batch swaps off still refuses renewal and the on-chain exit, and routes an invoice to Lightning',async()=>{
 const off=await open(new Store(),undefined,prover,undefined,{batchSwaps:false}),BTC='tb1qmt3ue2senlg6ddgmr76hwsk0rdvdk4rgeaen7l';
 const INVOICE='lntbs210n1p4dpvmxpp58d4nqkxz5htt4ctfhyvfqnx0947fyp4uvdyg3g9j6xhahn2dytrqdqqcqzzsxqyz5vqsp5nxkcjl99y7h0uyp34xwgw6cldflucq8r7ssk06vylsjld60lfzps9qxpqysgqrf3yfzavh34pu5t8ee9perqp35z6534k6q3m5v5xckdrm4l869yrxrm4pxslwvqtzql96m69hq7sxwptw5fry9u8h3twyrdenungqxcqafud53';
 try{
  await fund(off,[30_000n]);off.coins=async()=>[{txid:TXID,vout:0,value:1000,expiresAt:Date.now()+SHIELD_FLOOR_MS-60_000}] as never;
  off.swaps={exitPayout:async()=>{throw new Error('the exit ran');},markets:async()=>[],resolve:async()=>({eligible:1}),onUpdate:()=>()=>{},accept:async()=>{throw new Error('not accepted here');},[Symbol.asyncDispose]:async()=>{},
   quote:async()=>({id:'q',expiresAt:Math.floor(Date.now()/1000)+600,market:{kind:'card',key:'k'},take:{amount:1000n},fee:{amount:3n},give:{amount:1003n}})} as never;
  assert.ok(off.canExitPrivately(),'the companion that would pay an exit is there');
  await assert.rejects(off.router().route({raw:BTC,amount:20_000}),/batch stream/);
  await assert.rejects(off.renew(),/batch stream/);
  assert.equal((await off.router().route({raw:INVOICE})).railId,'lightning');
 }finally{await off.dispose();}
});

test('a stale-anchor refusal still drops at once, on the pool verdict alone and without reading a batch',async()=>{
 const store=new Store(),{wallet,pool}=await funded(store);const reason='The spend opens against another previous-epoch root than the next batch does; prove it again.';let batches=0;
 try{
  wallet.api=(async(path:string)=>{
   if(path.startsWith('/batches')){batches++;return {total:pool.records.length,batches:[]};}
   if(path==='/spends')throw refusal('stale-anchor',reason);
   throw missing();
  }) as PoolApi;
  await assert.rejects(wallet.fundLightning('stale',PAYMENT,destination,700n,store),/prove it again/);
  const saved=store.rows.get('stale')!;
  assert.equal(saved.state,'dropped');assert.equal(saved.reason,reason);
  assert.equal(wallet.inFlight.size,0);assert.equal(batches,0);
 }finally{await wallet.dispose();}
});

test('a Lightning spend asks the pool to hold its reads, and a sealed one asks for none',async()=>{
 for(const [lane,asked] of [['direct',[SPEND_WAIT_SECS]],['sealed',[undefined]]] as const){
  const store=new Store(),waits:(number|undefined)[]=[];let reads=0;
  const wallet=await open(store,new InMemoryShieldedNoteRepository(),prover,{batches:0,root:genesis!.root},
   lane==='sealed'?{fetcher:markSealedFetch((async(url:string)=>new Response(JSON.stringify(url.endsWith('/status')?status:{total:0,batches:[]}))) as unknown as typeof fetch)}:{});
  try{
   await fund(wallet);
   wallet.api=(async(path:string,_body?:unknown,_before?:()=>void,waitSecs?:number)=>{
    if(path.startsWith('/batches'))return {total:1,batches:[]};
    if(path==='/spends')return {};
    if(++reads===1)throw missing();
    waits.push(waitSecs);return {status:'included',txid:TXID};
   }) as PoolApi;
   assert.equal(await wallet.fundLightning('held-'+lane,PAYMENT,destination,700n,store),TXID);
   assert.deepEqual(waits,asked,lane);
  }finally{await wallet.dispose();}
 }
});
