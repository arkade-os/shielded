import assert from 'node:assert/strict';
import {test} from 'node:test';
import {sheetNames,sheetOrder,tokenValues,withTokens} from './fixtures/styles.ts';

const sources=(...entries:[string,string][])=>new Map(entries);

test('the stylesheet fixture refuses a sheet no module imports, so a rule cannot hide in one',()=>{
 assert.throws(()=>sheetOrder(sources(['main.tsx',"import './a.css';\n"]),['a.css','b.css']),/b\.css/);
 assert.deepEqual(sheetOrder(sources(['main.tsx',"import './a.css';\n"],['Screen.tsx',"import './b.css';\n"]),['a.css','b.css']),['a.css','b.css']);
});

test('the fixture reads main.tsx with either quote style and refuses to guess an empty head',()=>{
 assert.deepEqual(sheetOrder(sources(['main.tsx','import "./a.css";\r\nimport \'./b.css\';\r\n']),['a.css','b.css']),['a.css','b.css']);
 assert.throws(()=>sheetOrder(sources(['main.tsx','import {boot} from "./boot";\n']),[]),/head/);
});

test('a token two selectors set has no value here, so no assertion reads the wrong screen’s',()=>{
 const values=tokenValues(['.one{--gilt:#e4c46c;--layer:160}','.two{--gilt:rgba(184,134,43,.45)}','.three i{--layer:160}']);
 assert.equal(values.get('--layer'),'160','one value everywhere, so an assertion may read it');
 assert.equal(values.get('--gilt'),undefined);
 assert.equal(withTokens('.android-update-layer{z-index:var(--z-update)}'),'.android-update-layer{z-index:160}','the layer numbers have one owner each');
});

test('every stylesheet in app/src is imported, in main.tsx or beside a screen',()=>{
 const names=sheetNames();
 assert.ok(names.length>20,'the app loads the sheets this fixture lists');
 assert.equal(names[0],'tokens.css','the tokens come first, so every sheet after them can read one');
});
