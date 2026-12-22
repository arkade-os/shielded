import type {Outcome} from '@arkade-os/swap';
import type {ReceivePayload} from './wallet-receive.tsx';

export const showReceiveDescription=(payload:ReceivePayload,invoiceStatus:Outcome|undefined)=>
 payload!=='invoice'||invoiceStatus===undefined||invoiceStatus==='open'||invoiceStatus==='accepted'||invoiceStatus==='lapsed';

/** The line under a Bitcoin code speaks of the address or of the payment it caught, so it goes wherever there is neither. */
export const showBitcoinDescription=({paused,received,terms,tooSmall,error,unavailable}:{paused:boolean;received:boolean;terms:boolean;tooSmall:boolean;error:boolean;unavailable:boolean})=>
 !paused&&(received||terms&&!tooSmall&&!error&&!unavailable);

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
 const address=payload==='lightning',invoice=payload==='invoice',bitcoin=payload==='bitcoin',waiting=(invoice||bitcoin)&&!swaps;
 const stalledWait=waiting&&unifiedStalled;
 const addressUnavailable=address&&!unifiedAddress&&(lightningStartError||receiverError);
 const bitcoinUnavailable=bitcoin&&waiting&&(lightningStartError||unifiedStalled);
 return {
  addressUnavailable,
  bitcoinUnavailable,
  startupStatus:!waiting?undefined
   :bitcoin?(bitcoinUnavailable?'No Bitcoin address to show.':'Starting Bitcoin receive…')
   :lightningStartError?'No invoice to show.':'Lightning is still starting…',
  showDescription:!addressUnavailable&&!(invoice&&lightningStartError),
  showStartupFailure:(address||invoice||bitcoin)&&lightningStartError,
  showReceiverError:!lightningStartError&&receiverError&&(address||stalledWait),
  showRestart:!lightningStartError&&(stalledWait||(waiting&&startupError)||(address&&(unifiedStalled||(!unifiedAddress&&(receiverError||startupError))))),
 };
}
