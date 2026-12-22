import assert from 'node:assert/strict';
import test from 'node:test';
import type {Outcome} from '@arkade-os/swap';
import {showBitcoinDescription,showReceiveDescription,showReceiveStatus} from '../app/src/receive-view.ts';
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
 const quiet={addressUnavailable:false,bitcoinUnavailable:false,startupStatus:undefined,showStartupFailure:false,showReceiverError:false,showRestart:false};
 const waiting={...quiet,startupStatus:'Lightning is still starting…'};
 const startupFailed={...quiet,showStartupFailure:true};
 const noInvoice={...startupFailed,startupStatus:'No invoice to show.'};
 const startingBitcoin={...quiet,startupStatus:'Starting Bitcoin receive…'},noBitcoin={...quiet,bitcoinUnavailable:true,startupStatus:'No Bitcoin address to show.'};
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
  ['invoice',{startupError:true},{...waiting,showRestart:true}],
  ['invoice',{swaps:true},quiet],
  ['invoice',failed,startupFailed],
  ['bitcoin',{},startingBitcoin],
  ['bitcoin',{swaps:true},quiet],
  ['bitcoin',{lightningStartError:true},{...noBitcoin,showStartupFailure:true}],
  ['bitcoin',{unifiedStalled:true},{...noBitcoin,showRestart:true}],
  ['bitcoin',{unifiedStalled:true,receiverError:true},{...noBitcoin,showReceiverError:true,showRestart:true}],
  ['bitcoin',{unifiedStalled:true,receiverError:true,lightningStartError:true},{...noBitcoin,showStartupFailure:true}],
  ['bitcoin',{receiverError:true},startingBitcoin],
  ['bitcoin',{startupError:true},{...startingBitcoin,showRestart:true}],
  ['bitcoin',{startupError:true,swaps:true},quiet],
  ['bitcoin',{swaps:true,unifiedStalled:true},quiet],
  ['bitcoin',failed,startupFailed],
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

test('the line under a Bitcoin code appears only where an address is shown or on its way',()=>{
 const shown={paused:false,received:false,terms:true,tooSmall:false,error:false,unavailable:false};
 const states:Array<[string,Partial<typeof shown>,boolean]>=[
  ['starting',{},true],
  ['registering',{},true],
  ['address shown',{},true],
  ['payment detected',{received:true},true],
  ['payment detected below the typed minimum',{received:true,tooSmall:true},true],
  ['payment detected while the fee is paused',{received:true,paused:true},false],
  ['stalled',{unavailable:true},false],
  ['failed',{unavailable:true},false],
  ['expired',{error:true},false],
  ['refused',{error:true},false],
  ['amount too small',{tooSmall:true},false],
  ['fee paused',{paused:true},false],
  ['fee too high for any deposit',{terms:false},false],
 ];
 for(const [state,flags,expected] of states)assert.equal(showBitcoinDescription({...shown,...flags}),expected,state);
});
