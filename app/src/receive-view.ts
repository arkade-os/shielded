import type {Outcome} from '@arkade-os/swap';
import type {ReceivePayload} from './wallet-receive.tsx';

export const showReceiveDescription=(payload:ReceivePayload,invoiceStatus:Outcome|undefined)=>
 payload!=='invoice'||invoiceStatus===undefined||invoiceStatus==='open'||invoiceStatus==='accepted'||invoiceStatus==='lapsed';

type ReceiveStatusFlags={
 receiverError:boolean;
 lightningStartError:boolean;
 unifiedStalled:boolean;
 unifiedAddress:boolean;
 swaps:boolean;
 startupError:boolean;
};

export function showReceiveStatus(payload:ReceivePayload,{
 receiverError,lightningStartError,unifiedStalled,unifiedAddress,swaps,startupError,
}:ReceiveStatusFlags){
 const address=payload==='lightning',invoice=payload==='invoice',waiting=invoice&&!swaps;
 const stalledInvoice=waiting&&unifiedStalled;
 const addressUnavailable=address&&!unifiedAddress&&(lightningStartError||receiverError);
 return {
  addressUnavailable,
  invoiceStartupStatus:waiting?(lightningStartError?'No invoice to show.':'Lightning is still starting…'):undefined,
  showDescription:!addressUnavailable&&!(invoice&&lightningStartError),
  showStartupFailure:(address||invoice)&&lightningStartError,
  showReceiverError:!lightningStartError&&receiverError&&(address||stalledInvoice),
  showRestart:!lightningStartError&&(stalledInvoice||(address&&(unifiedStalled||(!unifiedAddress&&(receiverError||startupError))))),
 };
}
