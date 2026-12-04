import {COMBINE_LINE} from './rollup-client.ts';

export function SendLimit({limit,busy=false,onCombine}:{limit:{line:string;combine:boolean};busy?:boolean;onCombine:()=>void}){
 return <><p className="stock-muted">{limit.line}</p>{limit.combine&&<><p className="stock-muted">{COMBINE_LINE}</p><p><button type="button" className="stock-ghost stock-mini" disabled={busy} onClick={onCombine}>Merge two notes</button></p></>}</>;
}
