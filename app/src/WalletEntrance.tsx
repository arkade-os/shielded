import {memo,useState,type ReactNode} from 'react';
import {EngravedShield} from './WalletOnboarding.tsx';

const Handoff=memo(function Handoff(){
 const [done,setDone]=useState(()=>typeof matchMedia==='function'&&matchMedia('(prefers-reduced-motion: reduce)').matches);
 if(done)return null;
 return <div className="wallet-entrance-handoff" aria-hidden="true" onAnimationEnd={event=>{if(event.target===event.currentTarget)setDone(true);}}>
  <div className="wallet-entrance-veil"/><span className="wallet-entrance-ring"/><EngravedShield/>
 </div>;
});

export default function WalletEntrance({children,enabled=true}:{children:ReactNode;enabled?:boolean}){
 return <>{children}{enabled&&<Handoff/>}</>;
}
