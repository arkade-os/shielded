import {ContactPicker,SaveContactOffer} from '../src/WalletContacts.tsx';
import {Icon} from '../src/components.tsx';
import {Balance,Recent,SHIELDED,T,Wallet,contacts,noop,recents,send,storage,type GalleryState} from './parts.tsx';

export const CONTACTS:GalleryState[]=[
 {id:'contacts-picker',group:'contacts',render:()=>send(<form className="stock-send" onSubmit={event=>event.preventDefault()}><div className="stock-to has-contacts"><label>{T.to}<input id="stock-to" placeholder={T.toPlaceholder} autoComplete="off" spellCheck={false}/></label><button type="button" className="icon-button" aria-label={T.scan}><Icon name="scan"/></button><button type="button" className="icon-button" aria-label={T.paste}><Icon name="paste"/></button><ContactPicker contacts={contacts} recents={recents} onPick={noop}/></div></form>)},
 {id:'contacts-save-offer',group:'contacts',render:()=><Wallet home={<><section className="stock-card"><SaveContactOffer address={SHIELDED} storage={storage} onSaved={noop} onDismiss={noop}/></section><Balance/><Recent/></>}/>},
];
