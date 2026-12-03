import {isPageBusy} from './shielded-page.ts';

export default function WalletSyncStatus({privateReady,error,retrying=false}:{privateReady:boolean;arkReady?:boolean;error:string;retrying?:boolean}){
 if(privateReady&&!error&&!retrying)return null;
 const working=retrying||!error;
 return <div className="stock-sync-status" role="status" aria-live="polite">
  <span className={'stock-balance-state '+(working?'is-working':'is-stale')}>{working?'Syncing your private balance…':isPageBusy(error)?error:'Your balance may be out of date.'}</span>
 </div>;
}

export const READ_FAILED='Can’t reach the wallet’s servers',READ_BROWSER='Your balance and activity may be out of date. The wallet tries again when your connection comes back.',READ_NATIVE='Your balance and activity may be out of date. Shielded is retrying automatically.';
/** Home's one notice for a failed read; without `onRetry` it has no action, as while a payment holds the wallet open. */
export function ReadFailure({native,detail,retrying,onRetry}:{native:boolean;detail:string;retrying:boolean;onRetry?:()=>void}){
 return <section className="stock-warning" role="alert"><strong>{READ_FAILED}</strong><span>{native?READ_NATIVE:READ_BROWSER}</span>
  {onRetry&&<p><button type="button" className="stock-ghost stock-mini" aria-disabled={retrying||undefined} onClick={()=>{if(!retrying)onRetry();}}>{retrying?'Trying…':'Try again'}</button></p>}
  <details><summary>Details</summary>{detail}</details></section>;
}

/** Activity before its first row: a read in progress, a failed or paused read, or a history that was read and is empty. */
export function ActivityEmpty({read,error}:{read:boolean;error:string}){
 const busy=!!error&&isPageBusy(error);
 return <p className="stock-muted" role="status">{busy?'Activity loads when the wallet’s servers are free.':error?'Activity couldn’t be loaded.':read?'No activity yet.':'Reading your activity…'}</p>;
}
