// Makes the Oblivious HTTP gateway key. The SHIELDED_OHTTP_KEY line goes only into <file>, which must not exist; stdout gets the public key id, config and Nostr key, safe to publish. A key id already in use is given as the second argument, and the new key never draws it.
import {writeFileSync} from 'node:fs';
import {generateOhttpKey} from '../src/rollup/ohttp-keys.ts';

const args=process.argv.slice(2);
if(args.length<1||args.length>2||(args[1]!==undefined&&!/^(0|[1-9][0-9]{0,2})$/.test(args[1])))throw new Error('Usage: npm run ohttp:keygen -- <file> [<key id in use>]; the SHIELDED_OHTTP_KEY line is written there (mode 0600, never overwritten) and never printed. Give the key id in use during a rotation and the new key gets another one.');
const [file,avoid]=args,{env,config,nostrPublic}=await generateOhttpKey(avoid===undefined?undefined:Number(avoid));
try{writeFileSync(file,`SHIELDED_OHTTP_KEY=${env}\n`,{flag:'wx',mode:0o600});}
catch(error){throw (error as NodeJS.ErrnoException).code==='EEXIST'?new Error(`${file} already exists; ohttp:keygen never overwrites a key file.`):error;}
console.log(`key id: ${env.slice(0,env.indexOf(':'))}\nconfig: ${Buffer.from(config).toString('base64url')}\nnostr: ${nostrPublic}`);
