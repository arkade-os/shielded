import {acceptsDepositFee,type DepositFeeSchedule} from '../../packages/protocol/src/rollup/deposit-fee.ts';
import {ACCEPT_FEE,PAUSED_TITLE,depositFeeAcceptedLine,depositFeeBanner} from './rollup-client.ts';
import {errorText} from './shielded-page.ts';

export const feePauseKey=(fee:DepositFeeSchedule|undefined)=>fee?`${fee.fixedSats}:${fee.bps}`:undefined;

type FeeTarget={
 depositFeePaused?:DepositFeeSchedule;
 acceptedDepositFee?:DepositFeeSchedule;
 acceptDepositFee:(shown:DepositFeeSchedule)=>Promise<void>;
};
export type FeeAnswer=
 | {kind:'accepted';shown:DepositFeeSchedule;pause:string|undefined;notice?:string}
 | {kind:'refused';pause:string;error:string};

export const currentFeeAnswer=(answer:FeeAnswer|undefined,pause:string|undefined)=>answer?.pause===pause?answer:undefined;

export async function acceptPageFee(target:FeeTarget,shown:DepositFeeSchedule):Promise<FeeAnswer|undefined>{
 try{
  await target.acceptDepositFee(shown);
  return {kind:'accepted',shown,pause:feePauseKey(target.depositFeePaused)};
 }catch(error){
  const pause=feePauseKey(target.depositFeePaused);
  if(acceptsDepositFee(shown,target.acceptedDepositFee))return {kind:'accepted',shown,pause,notice:'Accepted for this session, but it couldn’t be saved.'};
  if(pause!==undefined&&pause===feePauseKey(shown))return {kind:'refused',pause,error:errorText(error)};
 }
}

export function WalletFeePause({paused,accepted,answer,onAccept}:{paused:DepositFeeSchedule;accepted?:DepositFeeSchedule;answer?:FeeAnswer;onAccept:()=>void}){
 return <><section className="stock-warning" role="alert"><strong>{PAUSED_TITLE}</strong><span>{depositFeeBanner(paused,accepted)}</span><p><button type="button" className="stock-ghost stock-mini" onClick={onAccept}>{ACCEPT_FEE}</button></p></section>
  {answer?.kind==='refused'&&<section className="stock-warning" role="alert"><span>The new fee couldn’t be accepted.</span><details><summary>Details</summary>{answer.error}</details></section>}
  {answer?.kind==='accepted'&&<section className="stock-message" role="status">{depositFeeAcceptedLine(answer.shown,paused)}{answer.notice&&<p>{answer.notice}</p>}</section>}
 </>;
}
