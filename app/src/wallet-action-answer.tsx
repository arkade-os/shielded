import type {MouseEvent} from 'react';
import type {MergeSkipReason,RenewSkipReason,ShieldSkipReason} from '../../src/shielded/wallet.ts';

const busy='Another wallet task is running. Try again when it finishes.';
const mergeCopy:Record<Exclude<MergeSkipReason,'cooling'>,string>={
 stopped:'This wallet has stopped. Reload the page to try again.',
 'too-few-notes':"There aren't two free notes to merge right now.",
};
const shieldCopy:Record<ShieldSkipReason,string>={
 busy,
 'near-expiry':"These sats expire within 25 hours or already have, so they can't move into your private balance.",
 'below-minimum':'This amount is too small to move into your private balance.',
 'already-moving':'These sats are already moving into your private balance.',
 'unlisted-asset':"This asset can't move into your private balance yet.",
 'nothing-to-shield':"There's nothing to move into your private balance right now.",
 'mixed-assets':"This coin carries more than one asset, so it can't move into your private balance.",
};
const renewCopy:Record<RenewSkipReason,string>={busy,'nothing-due':'Nothing changed: none of your sats needed renewing.'};
type Answer=
 | {action:'combine';reason:Exclude<MergeSkipReason,'cooling'>}
 | {action:'shield';reason:ShieldSkipReason}
 | {action:'renew';reason:RenewSkipReason};

function sentence(answer:Answer){
 switch(answer.action){
  case 'combine':return mergeCopy[answer.reason];
  case 'shield':return shieldCopy[answer.reason];
  case 'renew':return renewCopy[answer.reason];
 }
}

export function WalletActionAnswer(answer:Answer&{onDismiss?:(event:MouseEvent<HTMLButtonElement>)=>void}){
 return answer.onDismiss?<section className="stock-warning" role="status"><span>{sentence(answer)}</span><p><button type="button" className="stock-ghost stock-mini" onClick={answer.onDismiss}>Dismiss</button></p></section>:<p className="stock-blocked" role="status">{sentence(answer)}</p>;
}
