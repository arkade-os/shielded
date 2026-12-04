import assert from 'node:assert/strict';
import test from 'node:test';
import {receiveView} from '../app/src/receive-view.ts';

const invoice={payload:'invoice',invoiceStatus:'open',lnError:'',canRestart:false} as const;

test('paid invoices show only the outcome in the code area',()=>{
 const paid=['funding','funded','claimed'] as const;
 assert.deepEqual(paid.map(invoiceStatus=>receiveView({...invoice,invoiceStatus}).showDescription),[false,false,false]);
});

test('invoices hide the Lightning address error',()=>{
 assert.equal(receiveView({...invoice,lnError:'Receiver unavailable'}).showLnError,false);
});

test('invoices hide the Lightning address restart action',()=>{
 assert.equal(receiveView({...invoice,canRestart:true}).showRestart,false);
});

test('live invoices show the payment description',()=>{
 for(const invoiceStatus of ['open','accepted'] as const){
  assert.equal(receiveView({...invoice,invoiceStatus}).showDescription,true);
 }
});

test('the Lightning address shows its receiver error and offers restart when available',()=>{
 const address={payload:'lightning',invoiceStatus:undefined,lnError:'Receiver unavailable',canRestart:true} as const;
 assert.deepEqual(receiveView(address),{showDescription:true,showLnError:true,showRestart:true});
 assert.deepEqual(receiveView({...address,lnError:'',canRestart:false}),{showDescription:true,showLnError:false,showRestart:false});
});
