// A witness program that misbehaves on purpose: fork argument "<mode>|<log file>". The log names every program that started.
import {appendFileSync} from 'node:fs';

const [mode,log]=process.argv[2].split('|');
appendFileSync(log,`${process.pid}\n`);
process.on('disconnect',()=>process.exit(0));
if(mode==='dead')process.exit(7);
let answered=false;
process.on('message',m=>{
 if(mode==='once'&&answered)return;
 answered=true;
 process.send(mode==='error'?{id:m.id,error:'the circuit refused the input'}:{id:m.id});
});
