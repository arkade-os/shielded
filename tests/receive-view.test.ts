import assert from 'node:assert/strict';
import test from 'node:test';
import type {Outcome} from '@arkade-os/swap';
import {showReceiveDescription,showReceiveStatus} from '../app/src/receive-view.ts';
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

const idle={
 receiverError:false,lightningStartError:false,
 unifiedStalled:false,unifiedAddress:false,swaps:false,startupError:false,
};

test('Receive maps receiver failures and Lightning startup to the right view',()=>{
 const failed={
  receiverError:true,lightningStartError:true,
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
  ['lightning',{receiverError:true,swaps:true},addressError],
  ['lightning',{lightningStartError:true},{...startupFailed,addressUnavailable:true}],
  ['lightning',{receiverError:true,lightningStartError:true},{...startupFailed,addressUnavailable:true}],
  ['lightning',{unifiedStalled:true},{...quiet,showRestart:true}],
  ['lightning',{unifiedStalled:true,unifiedAddress:true},{...quiet,showRestart:true}],
  ['lightning',{unifiedStalled:true,unifiedAddress:true,receiverError:true,swaps:true},{...quiet,showReceiverError:true,showRestart:true}],
  ['lightning',{startupError:true},{...quiet,showRestart:true}],
  ['lightning',{startupError:true,unifiedAddress:true},quiet],
  ['lightning',{receiverError:true,unifiedAddress:true,swaps:true},{...quiet,showReceiverError:true}],
  ['lightning',failed,startupFailed],
  ['invoice',{},waiting],
  ['invoice',{receiverError:true},waiting],
  ['invoice',{lightningStartError:true},noInvoice],
  ['invoice',{receiverError:true,lightningStartError:true},noInvoice],
  ['invoice',{unifiedStalled:true},{...waiting,showRestart:true}],
  ['invoice',{unifiedStalled:true,receiverError:true,unifiedAddress:true},{...waiting,showReceiverError:true,showRestart:true}],
  ['invoice',{unifiedStalled:true,receiverError:true,lightningStartError:true},noInvoice],
  ['invoice',{unifiedStalled:true,receiverError:true,swaps:true},quiet],
  ['invoice',{startupError:true},waiting],
  ['invoice',{swaps:true},quiet],
  ['invoice',failed,startupFailed],
 ];
 for(const [payload,flags,expected] of cases){
  const {showDescription,...status}=showReceiveStatus(payload,{...idle,...flags});
  assert.deepEqual(status,expected,`${payload} ${JSON.stringify(flags)}`);
 }
});

test('Receive hides the payment description when an error leaves the code unavailable',()=>{
 const cases:Array<[ReceivePayload,Partial<typeof idle>,boolean]>=[
  ['lightning',{receiverError:true},false],
  ['lightning',{receiverError:true,swaps:true},false],
  ['lightning',{lightningStartError:true},false],
  ['lightning',{lightningStartError:true,unifiedAddress:true},true],
  ['lightning',{receiverError:true,unifiedAddress:true},true],
  ['lightning',{unifiedStalled:true},true],
  ['lightning',{startupError:true},true],
  ['invoice',{lightningStartError:true},false],
  ['invoice',{lightningStartError:true,swaps:true},false],
  ['invoice',{unifiedStalled:true,receiverError:true},true],
  ['invoice',{},true],
  ['unified',{receiverError:true,lightningStartError:true},true],
  ['shielded',{receiverError:true,lightningStartError:true},true],
  ['arkade',{receiverError:true,lightningStartError:true},true],
 ];
 for(const [payload,flags,expected] of cases){
  assert.equal(showReceiveStatus(payload,{...idle,...flags}).showDescription,expected,`${payload} ${JSON.stringify(flags)}`);
 }
});
