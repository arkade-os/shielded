import {randomInt} from 'node:crypto';
import {x25519} from '@noble/curves/ed25519.js';
import {hkdf} from '@noble/hashes/hkdf.js';
import {sha256} from '@noble/hashes/sha2.js';
import {AEAD_AES_128_GCM,CipherSuite,KDF_HKDF_SHA256,KEM_DHKEM_X25519_HKDF_SHA256} from 'hpke';
import {getPublicKey} from 'nostr-tools/pure';
import {KeyConfig,OHTTPServer} from 'ohttp-ts';

/** `nostrPublic` is the x-only hex key of `nostrSecret`. */
export interface OhttpGatewayName{keyId:number;nostrSecret:Uint8Array;nostrPublic:string}
/** `config` is the `application/ohttp-keys` body (RFC 9458 section 3.2): one length-prefixed key configuration, the current key alone. `server` opens requests sealed to the current key and to `previous`, the key on its way out. */
export interface OhttpGatewayKey extends OhttpGatewayName{config:Uint8Array;server:OHTTPServer;previous?:OhttpGatewayName}

const SUITE=new CipherSuite(KEM_DHKEM_X25519_HKDF_SHA256,KDF_HKDF_SHA256,AEAD_AES_128_GCM);
const FORMAT='SHIELDED_OHTTP_KEY must be <keyId>:<base64url of the 32-byte X25519 private key>, with a key id from 0 to 255; npm run ohttp:keygen -- <file> makes one.';
const PREVIOUS_FORMAT='SHIELDED_OHTTP_PREVIOUS_KEY takes the same form as SHIELDED_OHTTP_KEY and a different key id; it holds the key on its way out, and stays unset while one key is live. npm run ohttp:keygen -- <file> <key id in use> draws a new id around the one in use.';
// The server's cap covers the 4 MiB inner response, its headers and padding; the 1 MiB request cap is the route's body limit.
const MAX_MESSAGE=5<<20;

const NOSTR_INFO=new TextEncoder().encode('shielded-nostr-carrier-v1');

// The Nostr key follows the OHTTP key, so there is still one secret to keep and a rotation rotates both.
const keyOf=async(keyId:number,secret:Uint8Array)=>{
 const keyConfig=await KeyConfig.import(SUITE,keyId,x25519.getPublicKey(secret),secret),nostrSecret=hkdf(sha256,secret,undefined,NOSTR_INFO,32);
 return {keyId,keyConfig,nostrSecret,nostrPublic:getPublicKey(nostrSecret)};
};
const parsed=(env:string|undefined,format:string)=>{
 const value=env?.trim();
 if(!value)return undefined;
 const match=/^(\d{1,3}):([A-Za-z0-9_-]{43})$/.exec(value);
 if(!match||Number(match[1])>255)throw new Error(format);
 return {keyId:Number(match[1]),secret:Buffer.from(match[2],'base64url')};
};
const nameOf=({keyId,nostrSecret,nostrPublic}:Awaited<ReturnType<typeof keyOf>>):OhttpGatewayName=>({keyId,nostrSecret,nostrPublic});

export const loadOhttpKey=async(env:string|undefined,previousEnv?:string|undefined):Promise<OhttpGatewayKey|undefined>=>{
 const current=parsed(env,FORMAT);
 // One variable turns the gateway off, whatever the other holds, so unsetting it never stops the pool itself.
 if(!current){if(previousEnv?.trim())console.log('SHIELDED_OHTTP_PREVIOUS_KEY is ignored while SHIELDED_OHTTP_KEY is unset: the gateway is off, and neither key is served.');return undefined;}
 const leaving=parsed(previousEnv,PREVIOUS_FORMAT);
 if(leaving?.keyId===current.keyId)throw new Error(PREVIOUS_FORMAT);
 const key=await keyOf(current.keyId,current.secret),previous=leaving?await keyOf(leaving.keyId,leaving.secret):undefined;
 // Only the current key is served, so a new caller seals to it alone while the previous key still opens what is already out there.
 return {...nameOf(key),config:KeyConfig.serializeMultiple([key.keyConfig]),server:new OHTTPServer([key.keyConfig,...(previous?[previous.keyConfig]:[])],{maxMessageSize:MAX_MESSAGE}),
  ...(previous?{previous:nameOf(previous)}:{})};
};

export const generateOhttpKey=async(avoid?:number):Promise<{env:string;config:Uint8Array;nostrPublic:string}>=>{
 if(avoid!==undefined&&!(Number.isInteger(avoid)&&avoid>=0&&avoid<=255))throw new Error('The key id to avoid is a whole number from 0 to 255.');
 const drawn=randomInt(avoid===undefined?256:255),keyId=avoid===undefined||drawn<avoid?drawn:drawn+1;
 const secret=x25519.utils.randomSecretKey(),{keyConfig,nostrPublic}=await keyOf(keyId,secret);
 return {env:`${keyId}:${Buffer.from(secret).toString('base64url')}`,config:KeyConfig.serializeMultiple([keyConfig]),nostrPublic};
};
