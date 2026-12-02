// app/src/main.tsx's imports in its order, without private-boot (no transport, no requests) and without its render.
import React from 'react';
import {createRoot} from 'react-dom/client';
import '../src/AppUpdates.tsx';
import '../src/RouteBoundary.tsx';
import '../src/ShieldedHome';
import '../src/WalletOnboarding';
import '../src/fonts.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import '@fontsource/space-mono/latin-400.css';
import '@fontsource/space-mono/latin-700.css';
import '../src/style.css';
import '../src/stock-wallet.css';
import '../src/wallet-glass.css';
import '../src/app-updates.css';
import {STATES,type GalleryState} from './states.tsx';

const frame=(id:string)=>`gallery.html#${encodeURIComponent(id)}`;
function Index({missing}:{missing?:string}){
 const groups=[...new Set(STATES.map(state=>state.group))];
 return <div style={{padding:24,background:'#e9edf0',minHeight:'100vh',font:'14px/1.4 system-ui,sans-serif',color:'#152d42'}}>
  <h1 style={{margin:'0 0 8px',fontSize:22}}>Shielded · state gallery</h1>
  {missing&&<p role="alert">No state has the id “{missing}”.</p>}
  <nav style={{display:'flex',flexWrap:'wrap',gap:'4px 16px',marginBottom:24}}>{groups.map(group=><a key={group} href={`#group-${group}`} onClick={event=>{event.preventDefault();document.getElementById(`group-${group}`)?.scrollIntoView();}}>{group} ({STATES.filter(state=>state.group===group).length})</a>)}</nav>
  {groups.map(group=><section key={group} id={`group-${group}`}><h2 style={{fontSize:18}}>{group}</h2><div style={{display:'flex',flexWrap:'wrap',gap:24}}>
   {STATES.filter(state=>state.group===group).map(state=><figure key={state.id} style={{margin:0}}><figcaption style={{margin:'0 0 6px'}}><a href={frame(state.id)} target="_blank" rel="noreferrer"><code>{state.id}</code></a></figcaption><iframe src={frame(state.id)} title={state.id} width={390} height={844} loading="lazy" style={{border:'1px solid #9aa7b1',background:'#fff',display:'block'}}/></figure>)}
  </div></section>)}
 </div>;
}

async function play(state:GalleryState,root:HTMLElement){
 for(const step of state.play??[]){await new Promise(requestAnimationFrame);step(root);}
 await new Promise(requestAnimationFrame);
}

addEventListener('hashchange',()=>location.reload());
const id=decodeURIComponent(location.hash.slice(1)),state=STATES.find(candidate=>candidate.id===id),node=document.getElementById('root')!;
if(state){
 document.title=`${state.id} · Shielded gallery`;
 createRoot(node).render(<React.StrictMode>{state.render()}</React.StrictMode>);
 play(state,node).then(()=>{document.documentElement.dataset.galleryReady='yes';},error=>{document.documentElement.dataset.galleryReady='failed';console.error(`gallery: ${state.id} could not reach its state`,error);});
}else createRoot(node).render(<Index missing={id||undefined}/>);
