import {useEffect,useRef,useState} from 'react';
import {bitcoinMinimum,type BitcoinReceive} from '../../src/shielded/bitcoin-receive.ts';
import type {DepositFeeSchedule} from '../../packages/protocol/src/rollup/deposit-fee.ts';
import type {PrivateLightningService} from '../../src/shielded/lightning-wallet.ts';

type Receiver=Pick<PrivateLightningService,'receiveBitcoin'>;
type State={owner:Receiver;request:AbortController;value?:BitcoinReceive;error?:string;cause?:string;received?:boolean};

// The advertised fee can move within an accepted ceiling while a saved watch stays open.
export function bitcoinReceiveTerms(fee:DepositFeeSchedule|undefined,amount:bigint|undefined){
 try{
  const minSats=bitcoinMinimum(fee);
  return {minSats,tooSmall:amount!==undefined&&amount<BigInt(minSats)};
 }catch{return undefined;}
}

export function bitcoinRequest(value:BitcoinReceive|undefined,now=Date.now()){
 if(!value||value.received.aborted||value.expiresAt!==undefined&&value.expiresAt*1000<=now)return;
 return value;
}

export function useBitcoinReceive(owner:Receiver|undefined,open:boolean){
 const active=useRef<State|undefined>(undefined),[state,setState]=useState<State>();
 const current=state?.owner===owner&&state?.request===active.current?.request?state:undefined;
 const start=(fresh=false)=>{
  if(!open||!owner?.receiveBitcoin)return;
  const before=active.current;
  if(before?.owner===owner&&!before.error&&!before.received&&!before.value)return;
  before?.request.abort();
  const next:State={owner,request:new AbortController()};
  const publish=(update:Partial<State>)=>{
   if(active.current?.request!==next.request||next.request.signal.aborted)return;
   active.current={...next,...update};setState(active.current);
  };
  active.current=next;setState(next);
  const {signal}=next.request;
  void owner.receiveBitcoin(signal,fresh).then(value=>{
   if(signal.aborted)return;
   const received=()=>publish({received:true});
   const expire=()=>{
    if(signal.aborted||value.received.aborted||!value.expiresAt)return;
    const remaining=value.expiresAt*1000-Date.now();
    if(remaining<=0){publish({error:'This Bitcoin address expired.'});next.request.abort();return;}
    const timer=setTimeout(expire,Math.min(remaining,2_147_483_647));
    signal.addEventListener('abort',()=>clearTimeout(timer),{once:true});
   };
   if(value.received.aborted){received();return;}
   value.received.addEventListener('abort',received,{signal,once:true});
   publish({value});expire();
  }).catch(error=>publish({error:'Couldn’t set up a new Bitcoin address.',cause:error instanceof Error?error.message:String(error)}));
 };
 useEffect(()=>()=>{
  active.current?.request.abort();active.current=undefined;
 },[owner]);
 useEffect(()=>{if(open&&owner&&!active.current)start();},[open,owner]);
 return {value:bitcoinRequest(current?.value),error:current?.error,cause:current?.cause,received:current?.received,start};
}
