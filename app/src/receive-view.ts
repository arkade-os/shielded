import type {Outcome} from '@arkade-os/swap';
import type {ReceivePayload} from './wallet-receive.tsx';

type ReceiveViewState={payload:ReceivePayload;invoiceStatus:Outcome|undefined;lnError:string;canRestart:boolean;lightningStarted:boolean};

export function receiveView({payload,invoiceStatus,lnError,canRestart,lightningStarted}:ReceiveViewState){
 const showInvoiceDescription=invoiceStatus===undefined||invoiceStatus==='open'||invoiceStatus==='accepted'||invoiceStatus==='lapsed';
 const showReceiverRecovery=payload==='lightning'||!lightningStarted;
 return {
  showDescription:payload!=='invoice'||showInvoiceDescription,
  showLnError:!!lnError&&showReceiverRecovery,
  showRestart:canRestart&&showReceiverRecovery,
 };
}
