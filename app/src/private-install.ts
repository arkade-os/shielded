import {base64urlnopad} from '@scure/base';
import {installPrivateTransport,type PrivateTransport} from '../../src/shielded/private-transport.ts';
import {privateFlag,type FlagStorage} from './private-boot.ts';

export function bootPrivateTransport(env:{config:string;gateway:string;relays:string;poolOrigin:string},search:string,storage:FlagStorage,pageOrigin:string,globals?:Record<string,unknown>):PrivateTransport|undefined{
 if(!env.config||!env.gateway||!privateFlag(search,storage))return undefined;
 const relays=env.relays.split(',').map(relay=>relay.trim()).filter(Boolean);
 return installPrivateTransport({config:base64urlnopad.decode(env.config),gateway:env.gateway,poolOrigin:env.poolOrigin,pageOrigin,storage,globals,...(relays.length?{relays}:{})});
}
