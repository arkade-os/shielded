import {privateReceiveNotice,type PrivateReceiveState} from '../../src/shielded/lnurl-receive.ts';
import {errorText} from './shielded-page.ts';

export type ReceiveError={source:'receiver'|'listener'|'poll'|'state';message:string};

export const visibleReceiveError=(errors:readonly ReceiveError[])=>errors.at(-1)?.message??'';

export function updateReceiveError(errors:ReceiveError[],source:ReceiveError['source'],message:string){
 const next=errors.filter(error=>error.source!==source);
 return message?[...next,{source,message}]:next.length===errors.length?errors:next;
}

export function readPrivateReceiveNotice(service:{privateReceiveState:()=>Promise<PrivateReceiveState>},current:()=>boolean,notice:(message:string)=>void,report:(message:string)=>void){
 return service.privateReceiveState().then(next=>{
  if(current()){notice(privateReceiveNotice(next));report('');}
 },error=>{if(current())report(errorText(error));});
}
