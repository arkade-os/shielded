import assert from 'node:assert/strict';
import test from 'node:test';
import {receiveView} from '../app/src/receive-view.ts';

const invoice={payload:'invoice',invoiceStatus:'open',lnError:'',canRestart:false,lightningStarted:true} as const;

test('paid invoices show only the outcome in the code area',()=>{
 const paid=['funding','funded','claimed'] as const;
 assert.deepEqual(paid.map(invoiceStatus=>receiveView({...invoice,invoiceStatus}).showDescription),[false,false,false]);
});

test('invoices hide the Lightning address error once Lightning has started',()=>{
 assert.equal(receiveView({...invoice,lnError:'Receiver unavailable'}).showLnError,false);
});

test('invoices hide the Lightning address restart action once Lightning has started',()=>{
 assert.equal(receiveView({...invoice,canRestart:true}).showRestart,false);
});

test('invoices show the startup error and restart action while Lightning is unavailable',()=>{
 const unavailable={...invoice,invoiceStatus:undefined,lightningStarted:false,lnError:'Lightning could not start',canRestart:true};
 assert.deepEqual(receiveView(unavailable),{showDescription:true,showLnError:true,showRestart:true});
});

test('invoice descriptions appear while awaiting an invoice, a payment or a replacement',()=>{
 const statuses=['open','accepted','lapsed',undefined,'failed','needs_recovery','refunded'] as const;
 assert.deepEqual(statuses.filter(invoiceStatus=>receiveView({...invoice,invoiceStatus}).showDescription),['open','accepted','lapsed',undefined]);
});

test('the Lightning address shows its receiver error and offers restart when available',()=>{
 const address={payload:'lightning',invoiceStatus:undefined,lnError:'Receiver unavailable',canRestart:true,lightningStarted:true} as const;
 assert.deepEqual(receiveView(address),{showDescription:true,showLnError:true,showRestart:true});
 assert.deepEqual(receiveView({...address,lnError:'',canRestart:false}),{showDescription:true,showLnError:false,showRestart:false});
});
