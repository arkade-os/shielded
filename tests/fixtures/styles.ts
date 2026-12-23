import {readdirSync,readFileSync} from 'node:fs';

const dir=new URL('../../app/src/',import.meta.url);
const read=(name:string)=>readFileSync(new URL(name,dir),'utf8');
/** Only the tokens every sheet gives the same value: a name two selectors own differs by screen, so leaving it unresolved fails an assertion about its value instead of answering with the wrong owner's. */
export function tokenValues(texts:string[]):Map<string,string> {
 const values=new Map<string,string>(),owned=new Set<string>();
 for(const text of texts)for(const [,name,value] of text.matchAll(/(--[\w-]+):([^;}]+)/g)){
  const found=value!.trim(),known=values.get(name!);
  if(known===undefined)values.set(name!,found);else if(known!==found)owned.add(name!);
 }
 for(const name of owned)values.delete(name);
 return values;
}
const imported=(source:string)=>[...source.matchAll(/^\s*import\s+['"]\.\/([\w-]+\.css)['"];?\s*$/gm)].map(m=>m[1]!);

/** The stylesheets in load order, main.tsx's first and then the ones a screen brings with it. A sheet no module imports is no page's style, so it is a failure here rather than text a test can match. */
export function sheetOrder(sources:Map<string,string>,names:string[]):string[] {
 const head=imported(sources.get('main.tsx')??'');
 if(!head.length)throw new Error('main.tsx brings no stylesheet into the head');
 const brought=[...new Set([...sources].filter(([name])=>name!=='main.tsx').flatMap(([,source])=>imported(source)))].sort();
 const order=[...head,...brought.filter(name=>!head.includes(name))];
 const orphans=names.filter(name=>!order.includes(name));
 if(orphans.length)throw new Error(`no module in app/src imports ${orphans.join(', ')}`);
 return order;
}

export function sheetNames():string[] {
 const files=readdirSync(dir);
 return sheetOrder(new Map(files.filter(name=>/\.tsx?$/.test(name)).map(name=>[name,read(name)])),files.filter(name=>name.endsWith('.css')));
}

export function sheets():string {
 return sheetNames().map(read).join('\n');
}

/** The wallet's source and every component beside it, so a block may move out of RollupWallet.tsx without a text check losing its subject. */
export function walletSource():string {
 const names=readdirSync(dir).filter(name=>name.endsWith('.tsx')&&name!=='RollupWallet.tsx').sort();
 return [read('RollupWallet.tsx'),...names.map(read)].join('\n');
}

/** Stylesheet text with every `var(--token)` replaced by the value tokens.css gives it, so an assertion can read the value a screen shows. */
export function withTokens(css:string):string {
 const values=tokenValues(sheetNames().map(read));
 return css.replace(/var\((--[\w-]+)\)/g,(whole,name:string)=>values.get(name)??whole);
}
