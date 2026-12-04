import assert from 'node:assert/strict';
import test from 'node:test';
import type {Outcome} from '@arkade-os/swap';
import {showReceiveDescription} from '../app/src/receive-view.ts';

test('Receive describes addresses and invoices waiting for creation, payment, or replacement',()=>{
 const descriptions:Record<Outcome,boolean>={
  accepted:true,
  funding:false,
  funded:false,
  open:true,
  filled:false,
  claimed:false,
  paid:false,
  cancelling:false,
  cancelled:false,
  refunding:false,
  refunded:false,
  lapsed:true,
  needs_recovery:false,
  failed:false,
 };
 for(const invoiceStatus of Object.keys(descriptions) as Outcome[]){
  assert.equal(showReceiveDescription('invoice',invoiceStatus),descriptions[invoiceStatus],invoiceStatus);
 }
 assert.equal(showReceiveDescription('invoice',undefined),true);

 for(const payload of ['unified','shielded','lightning','arkade'] as const){
  assert.equal(showReceiveDescription(payload,'claimed'),true,payload);
 }
});
