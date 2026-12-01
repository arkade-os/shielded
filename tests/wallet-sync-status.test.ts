import assert from 'node:assert/strict';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {test} from 'node:test';
import WalletSyncStatus from '../app/src/WalletSyncStatus.tsx';
import {pageBusyText} from '../app/src/shielded-page.ts';

test('the wallet does not stay in a sync state after its private account is ready',()=>{
 assert.equal(renderToStaticMarkup(createElement(WalletSyncStatus,{privateReady:true,arkReady:false,error:''})),'');
});

test('the wallet still announces an initial balance wait or a refresh error',()=>{
 assert.match(renderToStaticMarkup(createElement(WalletSyncStatus,{privateReady:false,error:''})),/Syncing your private balance/);
 assert.match(renderToStaticMarkup(createElement(WalletSyncStatus,{privateReady:true,error:'Indexer unavailable'})),/Recovering wallet data/);
});

test('a rate limit reads as a busy service showing the saved balance, with no retry to press',()=>{
 const markup=renderToStaticMarkup(createElement(WalletSyncStatus,{privateReady:true,error:pageBusyText(40_000),onRetry(){}}));
 assert.match(markup,/Wallet services are busy\. Showing your saved balance; retrying in 40 s\./);
 assert.doesNotMatch(markup,/Recovering wallet data|Failed to fetch UTXOs|Too Many Requests|Retry connection/);
});

test('an ordinary refresh failure keeps its own text and its retry', ()=>{
 const markup=renderToStaticMarkup(createElement(WalletSyncStatus,{privateReady:true,error:'Indexer unavailable',onRetry(){}}));
 assert.match(markup,/Recovering wallet data/);assert.match(markup,/Retry connection/);
});

test('Activity says it is reading until history arrives, shows a failed read with Retry, and only then is empty',async()=>{
 const {ActivityEmpty}=await import('../app/src/WalletSyncStatus.tsx');
 const view=(read:boolean,error:string)=>renderToStaticMarkup(createElement(ActivityEmpty,{read,error,onRetry(){}}));
 assert.match(view(false,''),/Reading your activity…/);assert.doesNotMatch(view(false,''),/No activity yet/);
 const failed=view(false,'Wallet indexer could not be reached. Wallet data may be out of date.');
 assert.match(failed,/role="alert"[^>]*>.*Wallet indexer could not be reached/);assert.match(failed,/>Retry<\/button>/);assert.doesNotMatch(failed,/No activity yet|Reading your activity/);
 assert.match(view(false,pageBusyText(40_000)),/Reading your activity…/,'a rate-limit wait is not a failure');
 assert.match(view(true,''),/No activity yet\./);assert.match(view(true,'later refresh failed'),/No activity yet\./);
});

test('the wallet wires Activity to its first history read and gates the first-payment prompt on it',async()=>{
 const {readFileSync}=await import('node:fs');
 const wallet=readFileSync(new URL('../app/src/RollupWallet.tsx',import.meta.url),'utf8');
 assert.ok(wallet.includes('setHistoryError(errors.history??\'\');if(data.history)setHistoryRead(true);'),'the unconditional call first, so it cannot read as a missing brace');
 assert.ok(wallet.includes('setNotice(undefined);setHistoryRead(false);setHistoryError(\'\');'),'a replaced wallet reads again');
 assert.ok(wallet.includes('const historyContent=(items:typeof historyItems)=>!rows.length?<ActivityEmpty read={historyRead} error={historyError} onRetry={()=>refreshRef.current?.request(true)}/>:<ul>{items}</ul>;'));
 assert.ok(wallet.includes('{historyRead&&!rows.length&&<button type="button" className="stock-primary"'));
 assert.doesNotMatch(wallet,/'No activity yet\.'|synced&&!rows\.length/);
});
