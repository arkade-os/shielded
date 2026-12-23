// One circuit's witness step, kept in memory: node witness-worker.mjs <circuit.wasm> <snarkjs cli path>.
// Started with fork and no execArgv, so it runs under plain node; circom_runtime resolves the way the CLI does.
import {readFileSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';

const [wasm,cli]=process.argv.slice(2),require=createRequire(cli);
const {WitnessCalculatorBuilder}=require('circom_runtime'),{utils}=require('ffjavascript');
const ready=WitnessCalculatorBuilder(readFileSync(wasm),{});
const answer=async m=>{
 try{
  const program=await ready,input=utils.unstringifyBigInts(JSON.parse(readFileSync(m.input,'utf8')));
  writeFileSync(m.output,await program.calculateWTNSBin(input));
  process.send({id:m.id});
 }catch(error){process.send({id:m.id,error:String(error?.message??error).replace(/\s+/g,' ').slice(0,300)});}
};
let chain=Promise.resolve();
process.on('message',m=>{chain=chain.then(()=>answer(m));});
process.on('disconnect',()=>process.exit(0));
