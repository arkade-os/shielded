import {WalletBackupCard} from '../src/WalletSecurityMenu.tsx';
import {PHRASE_24,T,Wallet,fill,noop,panel,press,settings,type GalleryState} from './parts.tsx';

export const BACKUP:GalleryState[]=[
 {id:'backup-card',group:'backup',render:()=><Wallet after={<WalletBackupCard words={12} onBackup={noop}/>}/>},
 {id:'backup-card-device-only',group:'backup',render:()=><Wallet after={<WalletBackupCard words={12} deviceOnly onBackup={noop}/>}/>},
 {id:'backup-phrase-covered-12',group:'backup',render:()=>settings('phrase',panel())},
 {id:'backup-phrase-request-closed',group:'backup',render:()=>settings('phrase',panel({error:T.requestClosed}))},
 {id:'backup-phrase-covered-24-backup',group:'backup',render:()=>settings('phrase',panel({words:24,phrase:PHRASE_24,backup:true}))},
 {id:'backup-phrase-revealed-12',group:'backup',render:()=>settings('phrase',panel({reveal:true}))},
 {id:'backup-phrase-revealed-24',group:'backup',render:()=>settings('phrase',panel({words:24,phrase:PHRASE_24,reveal:true}))},
 {id:'backup-phrase-copy',group:'backup',render:()=>settings('phrase',panel({reveal:true})),play:[press('.stock-textlink','Copy instead')]},
 {id:'backup-check-empty',group:'backup',render:()=>settings('phrase',panel({reveal:true})),play:[press('button','I\'ve written it down',true)]},
 {id:'backup-check-wrong',group:'backup',render:()=>settings('phrase',panel({reveal:true})),play:[press('button','I\'ve written it down',true),fill('.stock-phrase-check input','wallet'),press('.stock-phrase-check button[type="submit"]')]},
];
