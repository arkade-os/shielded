import type {Outcome} from '@arkade-os/swap';
import type {ReceivePayload} from './wallet-receive.tsx';

export const showReceiveDescription=(payload:ReceivePayload,invoiceStatus:Outcome|undefined)=>
 payload!=='invoice'||invoiceStatus===undefined||invoiceStatus==='open'||invoiceStatus==='accepted'||invoiceStatus==='lapsed';
