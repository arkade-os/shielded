import {TxSheet,type TxSource,type TxView} from '../src/tx-details.tsx';
import {AT,T,TXID,Wallet,noop,type GalleryState} from './parts.tsx';

const json=(body:unknown)=>Promise.resolve(new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}}));
const source=(answer:(url:string)=>Promise<Response>):TxSource=>({fetch:(input=>answer(String(input))) as typeof fetch,indexer:'https://indexer.invalid',esplora:'https://esplora.invalid'});
const facts=(amount:string,status:string):TxView['facts']=>[[T.amount,amount],[T.status,status],[T.time,new Date(AT).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'})]];
const tx=(view:TxView,from:TxSource,native=false)=><Wallet overlay={<TxSheet view={view} source={from} native={native} onClose={noop}/>}/>;

export const ACTIVITY_DETAIL:GalleryState[]=[
 {id:'tx-sent-loading',group:'activity-detail',render:()=>tx({kind:'ark',value:TXID,title:'Private payment',facts:facts('−25,000 sats',T.settled),explorer:`https://explorer.mutinynet.arkade.sh/tx/${TXID}`},source(()=>new Promise<Response>(noop)))},
 {id:'tx-received',group:'activity-detail',render:()=>tx({kind:'commitment',value:TXID,title:T.funding,facts:facts('+184,250 sats',T.settled)},source(()=>json({totalInputAmount:'1840000',totalOutputAmount:'1838200',totalInputVtxos:12,totalOutputVtxos:14,endedAt:String(AT/1000)})))},
 {id:'tx-pending',group:'activity-detail',render:()=>tx({kind:'bitcoin',value:TXID,title:'On-chain payment',facts:facts('−48,000 sats',T.preconfirmed)},source(()=>json({txid:TXID,status:{confirmed:false},fee:1410,weight:561})))},
 {id:'tx-reveal',group:'activity-detail',render:()=>tx({kind:'reveal',value:`https://shielded.mutinynet.arkade.sh/verify#${TXID}${TXID}`,title:'Private payment',facts:facts('−25,000 sats',T.settled)},source(()=>new Promise<Response>(noop)))},
 {id:'tx-native-explorer',group:'activity-detail',render:()=>tx({kind:'commitment',value:TXID,title:T.funding,facts:facts('+184,250 sats',T.settled),explorer:`https://explorer.mutinynet.arkade.sh/commitment-tx/${TXID}`},source(()=>new Promise<Response>(noop)),true)},
 {id:'tx-error',group:'activity-detail',render:()=>tx({kind:'ark',value:TXID,title:'Private payment',facts:facts('−25,000 sats',T.settled)},source(()=>Promise.resolve(new Response('{}',{status:503}))))},
 {id:'tx-missing',group:'activity-detail',render:()=>tx({kind:'bitcoin',value:TXID,title:'On-chain payment',facts:facts('−48,000 sats',T.preconfirmed)},source(()=>Promise.resolve(new Response('{}',{status:404}))))},
];
