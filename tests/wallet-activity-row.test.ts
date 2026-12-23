import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {test} from 'node:test';
import {renderToStaticMarkup} from 'react-dom/server';
import {maskAmount} from '../app/src/components.tsx';
import {walletSource} from './fixtures/styles.ts';

// The row is an inline closure in RollupWallet, so its JSX is lifted verbatim into a module and rendered with an ordinary private receive.
const rowOf=async(metadata?:object,swapLine?:string)=>{
 const page=walletSource(),start=page.indexOf('return <li key={item.id}>')+7,li=page.slice(start,page.indexOf('</li>;',start)+5);
 const dir=new URL('../node_modules/.cache/wallet-activity-row/',import.meta.url),file=new URL(`row-${createHash('sha256').update(li).digest('hex').slice(0,12)}.tsx`,dir);
 mkdirSync(dir,{recursive:true});writeFileSync(file,`import React from 'react';export default (s:any)=>{const {item,kind,SWATCH,label,name,status,swapLine,direction,maskAmount,amount,balanceHidden,when,whereOf,received,tx,txLink,feePaid,satsText,Copyable,sats,wallet,LightningRecoveryQuote,busy,restoring,revealFor,open}=s;return ${li};};`);
 const row=(await import(file.href)).default as (scope:object)=>Parameters<typeof renderToStaticMarkup>[0];
 return (balanceHidden:boolean)=>renderToStaticMarkup(row({item:{id:'a',amount:1000,createdAt:0,settled:true,intent:{kind:'shielded-receive',label:'Received privately',...(metadata?{metadata}:{})},txs:[]},kind:'shielded-receive',SWATCH:{'shielded-receive':'receive'},label:'Received privately',name:undefined,status:'Settled',direction:'in',maskAmount,amount:'+1,000 sats',balanceHidden,when:()=>'Today',whereOf:()=>'Inside the pool; amount and sender stay private.',received:true,tx:undefined,txLink:()=>null,feePaid:undefined,satsText:String,Copyable:()=>null,sats:String,wallet:undefined,LightningRecoveryQuote:()=>null,busy:false,restoring:{current:false},revealFor:()=>null,open:()=>{},swapLine}));
};
const SHOWN='<li><details><summary><span class="stock-kind receive">Received privately</span><b class="in">+1,000 sats</b><time>Today</time></summary><dl><dt>Where</dt><dd>Inside the pool; amount and sender stay private.</dd><dt>Status</dt><dd>Settled</dd></dl></details></li>';

test('with the balance hidden, an opened row states its real amount first while its summary stays masked',async()=>{
 const html=(await rowOf())(true);
 assert.match(html,/<summary>[^]*<b class="in">•••<\/b>[^]*<\/summary><dl><dt>Amount<\/dt><dd>\+1,000 sats<\/dd><dt>Where<\/dt>/);
 assert.equal(html.match(/1,000/g)?.length,1);
});

test('with the balance shown, a row renders exactly as before',async()=>{
 assert.equal((await rowOf())(false),SHOWN);
});

test('a Bitcoin swap whose last step is still this wallet’s names it above the status',async()=>{
 assert.match((await rowOf(undefined,'Keep it open until 3:05 PM.'))(false),/<dt>Last step<\/dt><dd>Keep it open until 3:05 PM\.<\/dd><dt>Status<\/dt>/);
});

test('a deposit that came from Bitcoin says so, and says that it is public',async()=>{
 assert.match((await rowOf({rail:'bitcoin'}))(false),/<dt>Where<\/dt><dd>From Bitcoin through an executor\. The deposit is public\.<\/dd>/);
});
