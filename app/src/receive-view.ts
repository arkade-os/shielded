import type {Outcome} from '@arkade-os/swap';
import type {ReceivePayload} from './wallet-receive.tsx';

type ReceiveViewState={payload:ReceivePayload;invoiceStatus:Outcome|undefined;lnError:string;canRestart:boolean};

export function receiveView({payload,invoiceStatus,lnError,canRestart}:ReceiveViewState){
 const paid=invoiceStatus==='funding'||invoiceStatus==='funded'||invoiceStatus==='claimed';
 return {
  showDescription:payload!=='invoice'||!paid,
  showLnError:payload==='lightning'&&!!lnError,
  showRestart:payload==='lightning'&&canRestart,
 };
}
