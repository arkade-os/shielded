import {isPrivateFetch} from '../shielded/network-privacy.ts';

/** The digests rollup-keys/genesis-4.json pins for the two circuits a payment proves with; tools/native-frontend.mjs stages exactly these bytes into the package. */
export const BUNDLED_PROVING_DIGESTS:Record<string,string>={
 'epoch-spend.wasm':'88e18fde5f060a87643458f4a26438d34e9543fe6cedf5fdcf14fa2fd14654a7',
 'epoch-spend.zkey':'7665eb698e852f517c43c3949b9e94220a2fd117e2a247048999351cb7cc73b6',
 'epoch-join.wasm':'39dbd96b1d30623227abde8a2322137b6d3205053e946489c827eaad49e040c1',
 'epoch-join.zkey':'32a07f1f7501be90b9dd46e21f4cdda5806d745e75c7d246b82071e93279a0f3',
};
const PROVING='/api/rollup/proving/';
// installNativeTransport() replaces globalThis.fetch with one that resolves every path against the pool's server, and makes it unwritable.
const captured=globalThis.fetch,pageFetch=captured&&!isPrivateFetch(captured)?captured.bind(globalThis):undefined;

function stagedPath(input:RequestInfo|URL,init:RequestInit|undefined,digests:Record<string,string>):string|undefined{
 if(input instanceof Request||init?.cache==='reload')return undefined;
 let url:URL;
 try{url=new URL(String(input),'http://pool.invalid');}catch{return undefined;}
 if(!url.pathname.startsWith(PROVING))return undefined;
 const digest=digests[url.pathname.slice(PROVING.length)];
 return digest&&digest===url.searchParams.get('v')?`/proving/${digest}.bin`:undefined;
}

/** Answers a proving file the package carries from the page's own files, once per file; every other request, the digest-mismatch retry and any later attempt go to `network`. */
export function bundledProvingFetch(network:typeof fetch,digests=BUNDLED_PROVING_DIGESTS):typeof fetch{
 if(!pageFetch)return network;
 const asked=new Set<string>();
 return async(input,init)=>{
  const staged=stagedPath(input,init,digests);
  if(!staged||asked.has(staged))return network(input,init);
  asked.add(staged);
  try{const response=await pageFetch(staged,{signal:init?.signal});if(response.ok)return response;}catch{}
  return network(input,init);
 };
}
