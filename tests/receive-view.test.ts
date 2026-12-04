import assert from 'node:assert/strict';
import test from 'node:test';
import type {Outcome} from '@arkade-os/swap';
import {showReceiveDescription} from '../app/src/receive-view.ts';
import * as receiveView from '../app/src/receive-view.ts';
import type {ReceivePayload} from '../app/src/wallet-receive.tsx';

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

test('Receive maps address, invoice and background reports to the right view',()=>{
 assert.equal(typeof receiveView.showReceiveStatus,'function','Receive exposes its status decisions');
 const idle={
  receiverError:false,lightningStartError:false,lightningNotice:false,
  unifiedStalled:false,unifiedAddress:false,swaps:false,startupError:false,
 };
 const failed={
  receiverError:true,lightningStartError:true,lightningNotice:true,
  unifiedStalled:true,unifiedAddress:true,swaps:true,startupError:true,
 };
 const quiet={addressUnavailable:false,invoiceStartupStatus:undefined,showStartupFailure:false,showReceiverError:false,showRestart:false};
 const waiting={...quiet,invoiceStartupStatus:'Lightning is still starting…'};
 const startupFailed={...quiet,showStartupFailure:true};
 const noInvoice={...startupFailed,invoiceStartupStatus:'No invoice to show.'};
 const addressError={...quiet,addressUnavailable:true,showReceiverError:true,showRestart:true};
 const cases:Array<[ReceivePayload,Partial<typeof idle>,typeof quiet|typeof waiting]>=[
  ['unified',failed,quiet],
  ['shielded',failed,quiet],
  ['arkade',failed,quiet],
  ['lightning',{},quiet],
  ['lightning',{receiverError:true},addressError],
  ['lightning',{lightningStartError:true},{...startupFailed,addressUnavailable:true}],
  ['lightning',{lightningNotice:true},quiet],
  ['lightning',{receiverError:true,lightningStartError:true},{...startupFailed,addressUnavailable:true}],
  ['lightning',{receiverError:true,lightningNotice:true},addressError],
  ['lightning',{lightningStartError:true,lightningNotice:true},{...startupFailed,addressUnavailable:true}],
  ['lightning',{unifiedStalled:true},{...quiet,showRestart:true}],
  ['lightning',{unifiedStalled:true,unifiedAddress:true},quiet],
  ['lightning',{startupError:true},{...quiet,showRestart:true}],
  ['lightning',{startupError:true,unifiedAddress:true},quiet],
  ['lightning',{receiverError:true,unifiedAddress:true,swaps:true},{...quiet,showReceiverError:true}],
  ['lightning',failed,startupFailed],
  ['invoice',{},waiting],
  ['invoice',{receiverError:true},waiting],
  ['invoice',{lightningStartError:true},noInvoice],
  ['invoice',{lightningNotice:true},waiting],
  ['invoice',{receiverError:true,lightningStartError:true},noInvoice],
  ['invoice',{receiverError:true,lightningNotice:true},waiting],
  ['invoice',{lightningStartError:true,lightningNotice:true},noInvoice],
  ['invoice',{unifiedStalled:true},{...waiting,showRestart:true}],
  ['invoice',{unifiedStalled:true,receiverError:true,unifiedAddress:true},{...waiting,showReceiverError:true,showRestart:true}],
  ['invoice',{unifiedStalled:true,receiverError:true,lightningStartError:true},noInvoice],
  ['invoice',{unifiedStalled:true,receiverError:true,swaps:true},quiet],
  ['invoice',{startupError:true},waiting],
  ['invoice',{swaps:true},quiet],
  ['invoice',failed,startupFailed],
 ];
 for(const [payload,flags,expected] of cases){
  assert.deepEqual(receiveView.showReceiveStatus(payload,{...idle,...flags}),expected,`${payload} ${JSON.stringify(flags)}`);
 }
});
