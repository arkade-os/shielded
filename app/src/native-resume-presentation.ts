import {sha256} from '@noble/hashes/sha2.js';
import {bytesToHex,hexToBytes} from '@noble/hashes/utils.js';

export interface NativeResumeActivity {
 title:string;
 detail?:string;
 amount?:string;
}

export interface NativeResumeSnapshot {
 balance:string;
 unshielded?:string;
 activity:readonly NativeResumeActivity[];
}
/** `at` is when the pool last confirmed the numbers. */
export interface NativeResume {snapshot:NativeResumeSnapshot;at?:number}

export const NATIVE_RESUME='shielded-native-resume-v1';
// The wallet page's own key. Masking on the way out as well covers an entry an older app, or a save that failed, left unmasked.
const HIDE_BALANCE='shielded-hide-balance-v1';
export const NATIVE_RESUME_GRACE_MS=30_000;
const SAVE_AGAIN_MS=60_000;
const text=(value:unknown,limit=160)=>typeof value==='string'?value.slice(0,limit):'';
const copy=(value:Partial<NativeResumeSnapshot>|undefined):NativeResumeSnapshot=>{
 const rows=(Array.isArray(value?.activity)?value.activity:[]).filter((row):row is NativeResumeActivity=>!!row&&typeof row==='object').slice(0,3);
 return Object.freeze({balance:text(value?.balance,80),...(value?.unshielded===undefined?{}:{unshielded:text(value.unshielded,80)}),activity:Object.freeze(rows.map(row=>Object.freeze({title:text(row.title),...(row.detail===undefined?{}:{detail:text(row.detail)}),...(row.amount===undefined?{}:{amount:text(row.amount,80)})})))});
};
// A tag of the wallet, never its secret, so an entry left by another wallet is unreadable rather than wrong.
const walletTag=(secret:string)=>bytesToHex(sha256(hexToBytes(secret)));

/** Writes numbers that changed at once and dates unchanged ones again after a minute. Without `at` the numbers keep
 *  the time they have, so only a card that is there is replaced. A save that cannot be stored drops the entry
 *  rather than leaving numbers the wallet has since masked or spent, and never throws at its caller. */
export function saveNativeResume(storage:Pick<Storage,'getItem'|'setItem'|'removeItem'>,secret:string,snapshot:NativeResumeSnapshot,at?:number):boolean{
 const tag=walletTag(secret),next=copy(snapshot);
 let held:{tag?:unknown;at?:unknown;snapshot?:unknown}|undefined;
 try{held=JSON.parse(storage.getItem(NATIVE_RESUME)??'null')??undefined;}catch{}
 const mine=held?.tag===tag?copy(held.snapshot as NativeResumeSnapshot):undefined;
 // A wallet whose history has not been read yet hands over no rows; that is less than this card already knows, not news.
 const kept=mine&&mine.activity.length&&!next.activity.length?mine:undefined,shown=kept??next,read=kept||mine&&at===undefined?held!.at as number:at,body=storage.getItem(HIDE_BALANCE)==='1'?masked(shown):shown;
 if(read===undefined||mine&&JSON.stringify(mine)===JSON.stringify(body)&&Math.abs(read-(held!.at as number))<SAVE_AGAIN_MS)return false;
 try{storage.setItem(NATIVE_RESUME,JSON.stringify({version:1,tag,at:read,snapshot:body}));}
 catch{try{storage.removeItem(NATIVE_RESUME);}catch{}return false;}
 return true;
}
export function readNativeResume(storage:Pick<Storage,'getItem'|'removeItem'>,secret:string):NativeResume|undefined{
 const raw=storage.getItem(NATIVE_RESUME);if(raw===null)return;
 const drop=()=>{storage.removeItem(NATIVE_RESUME);};
 let entry:{version?:unknown;tag?:unknown;at?:unknown;snapshot?:unknown}|undefined;
 try{entry=JSON.parse(raw)??undefined;}catch{}
 if(entry?.version!==1||typeof entry.tag!=='string'||!Number.isSafeInteger(entry.at)||(entry.at as number)<0||entry.tag!==walletTag(secret)){drop();return;}
 const snapshot=copy(entry.snapshot as NativeResumeSnapshot);
 if(!snapshot.balance){drop();return;}
 return {snapshot:storage.getItem(HIDE_BALANCE)==='1'?masked(snapshot):snapshot,at:entry.at as number};
}
const masked=(value:NativeResumeSnapshot):NativeResumeSnapshot=>Object.freeze({balance:'••••• sats',...(value.unshielded===undefined?{}:{unshielded:'•••'}),activity:Object.freeze(value.activity.map(row=>Object.freeze({...row,...(row.amount===undefined?{}:{amount:'•••'})})))});

const CLOCK={hour:'2-digit',minute:'2-digit'} as const,DAY={day:'numeric',month:'short'} as const;
const AHEAD_MS=60_000;
/** Empty for numbers dated ahead of now: a clock that was set back must not have the card name a time still to come. */
export function nativeResumeWhen(at:number,now:number,locale?:string,timeZone?:string):string{
 const date=new Date(at);if(Number.isNaN(date.getTime())||at-now>AHEAD_MS)return '';
 const zone=timeZone===undefined?{}:{timeZone};
 const clock=date.toLocaleTimeString(locale,{...CLOCK,...zone}),on=(value:Date)=>value.toLocaleDateString(locale,zone);
 const year=(value:Date)=>value.toLocaleDateString(locale,{...zone,year:'numeric'});
 if(on(date)===on(new Date(now)))return clock;
 const day=date.toLocaleDateString(locale,{...DAY,...zone,...(year(date)===year(new Date(now))?{}:{year:'numeric'})});
 return `${day}, ${clock}`;
}

export function createNativeResumePresentation(now:()=>number=()=>performance.now()){
 let latest:NativeResume|undefined,shown:NativeResume|undefined,deadline=0,ticket=0,requested=false,delivery:number|undefined;
 const clear=()=>{latest=undefined;shown=undefined;deadline=0;requested=false;delivery=undefined;};
 // Only the scanner's intent is short-lived; the picture itself waits for the wallet, however long that takes.
 const expire=(expected=ticket)=>{if(expected===ticket&&deadline&&now()>=deadline){deadline=0;requested=false;delivery=undefined;}};
 return {
  get ticket(){return ticket;},
  get remaining(){expire();return deadline?Math.max(0,deadline-now()):0;},
  get snapshot(){return shown;},
  remember(value:NativeResumeSnapshot,at=latest?.at){latest={snapshot:copy(value),at};},
  restore(value:NativeResume){shown=value;},
  scanner(value:boolean){requested=value;if(!value)delivery=undefined;},
  freeze(){expire();if(latest)shown=latest;if(deadline)return;deadline=now()+NATIVE_RESUME_GRACE_MS;ticket++;if(requested)delivery=ticket;},
  delivery(){expire();return delivery;},
  acknowledge(value:number){expire();if(delivery===value)delivery=undefined;},
  promote(){shown=undefined;latest=undefined;if(delivery===undefined)deadline=0;},
  expire,clear,
 };
}
