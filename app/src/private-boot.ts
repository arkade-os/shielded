import type {PrivateTransport} from '../../src/shielded/private-transport.ts';

export const PRIVATE_FLAG='shielded-private-transport-v1';
export type FlagStorage=Pick<Storage,'getItem'|'setItem'|'removeItem'>;

/** The URL is read before storage, so storage that throws loses only the stored flag. */
export function privateFlag(search:string,storage:FlagStorage,store=true):boolean{
 if(new URLSearchParams(search).get('private')==='1'){if(store)try{storage.setItem(PRIVATE_FLAG,'1');}catch{}return true;}
 try{return storage.getItem(PRIVATE_FLAG)==='1';}catch{return false;}
}

/** A native build has its own transport. Without `install`, which only a pinned build makes, the flag keeps the wallet closed: opening would send every request direct. `install` runs only with the flag on, so a visit without it never requests the transport. */
export function bootPrivate<T extends PrivateTransport|undefined|Promise<PrivateTransport|undefined>>(native:boolean,install:(()=>T)|undefined,search:string,storage:FlagStorage):T|undefined{
 if(native)return undefined;
 if(install){
  if(!privateFlag(search,storage))return undefined;
  // bootPrivateTransport reads the flag again; where that read disagrees, opening would send every request direct.
  const installed=(transport:PrivateTransport|undefined)=>{if(!transport)throw new Error('the private transport did not install');return transport;},result=install();
  return (result instanceof Promise?result.then(installed):installed(result as PrivateTransport|undefined)) as T;
 }
 if(privateFlag(search,storage,false))throw new Error('this build has no private gateway pinned');
 return undefined;
}
