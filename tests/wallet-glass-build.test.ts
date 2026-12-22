import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';

test('production CSS preserves standard and Safari glass backdrops',async()=>{
 const result=await build({
  configFile:false,
  logLevel:'silent',
  build:{
   write:false,
   emptyOutDir:false,
   rollupOptions:{input:['wallet-glass','wallet-receive','native-tor-health'].map(name=>fileURLToPath(new URL(`../app/src/${name}.css`,import.meta.url)))},
  },
 });
 const bundles=Array.isArray(result)?result:[result];
 const rules:{selector:string;value:string}[]=[];
 for(const bundle of bundles){
  assert.ok('output' in bundle,'a production build emits assets');
  for(const asset of bundle.output){
   if(asset.type!=='asset'||!asset.fileName.endsWith('.css'))continue;
   const css=typeof asset.source==='string'?asset.source:new TextDecoder().decode(asset.source);
   for(const [,selector,body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)){
    const declarations=[...body!.matchAll(/(?:^|;)(-webkit-backdrop-filter|backdrop-filter):([^;}]*)/g)];
    if(!declarations.length)continue;
    const prefixed=declarations.filter(([,property])=>property==='-webkit-backdrop-filter').map(([,,value])=>value);
    const standard=declarations.filter(([,property])=>property==='backdrop-filter').map(([,,value])=>value);
    assert.ok(prefixed.length,`${selector} retains Safari backdrop support`);
    assert.deepEqual(standard,prefixed,`${selector} retains equivalent standard backdrop support`);
    for(const value of standard)rules.push({selector:selector!.trim(),value:value!});
   }
  }
 }
 for(const [selector,filter] of [
  ['.stock-page.has-dock .stock-panel',/^blur\(var\(--sheet-blur\)\) saturate\(/],
  ['.stock-panel.has-liquid-refraction',/^var\(--wallet-glass-filter\) blur\(var\(--sheet-blur\)\) saturate\(/],
  ['.stock-panel.has-liquid-refraction',/^var\(--wallet-glass-filter\)/],
  ['.wallet-glass-lens',/^blur\(/],
  ['.wallet-glass-lens.has-liquid-refraction',/^var\(--wallet-glass-filter\)/],
  ['.stock-soundbar.has-refraction',/^url\(/],
  ['.receive-pill',/^blur\(/],
  ['.native-wallet-lock',/^blur\(/],
  ['.stock-panel.has-liquid-refraction',/^none$/],
  ['.native-wallet-lock',/^none$/],
 ] as const){
  assert.ok(rules.some(rule=>rule.selector.split(',').some(part=>part.endsWith(selector))&&filter.test(rule.value)),`${selector} emits ${filter} backdrops`);
 }
});
test('an open sheet is a readable surface whose veil and blur are one knob each',async()=>{
 const {readFileSync}=await import('node:fs');
 const css=readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8');
 const sheet=/\.stock-page\.has-dock \.stock-panel\{([^}]*)\}/.exec(css)?.[1]??'';
 assert.match(sheet,/--sheet-veil:1;--sheet-blur:24px/);
 assert.match(sheet,/background:linear-gradient\(150deg,rgba\(249,253,255,calc\(\.9\*var\(--sheet-veil\)\)\),rgba\(246,249,248,calc\(\.84\*var\(--sheet-veil\)\)\) 65%,rgba\(247,241,230,calc\(\.88\*var\(--sheet-veil\)\)\)\)/);
 assert.doesNotMatch(css,/\.stock-panel\.has-liquid-refraction\{[^}]*blur\(4px\)/,'the refraction path keeps the same blur');
});
test('mobile payment sheets conceal home amounts and history even above the sheet or without blur',async()=>{
 const {readFileSync}=await import('node:fs');
 const css=readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8');
 const rule=/\.stock-page\.has-dock\.has-sheet:not\(\.has-activity\) :is\(([^)]+)\)\{([^}]*)\}/.exec(css);
 assert.ok(rule,'only the modal Receive and Send sheets conceal the home view');
 assert.deepEqual(rule[1]!.split(',').sort(),['.stock-balance','.stock-dock','.stock-history-preview']);
 assert.match(rule[2]!,/visibility:hidden/,'keep the scroll position and layout without painting private data');
});
test('wallet checkboxes stay a 20px box on their label row instead of a full-width field',async()=>{
 const {readFileSync}=await import('node:fs');
 const stock=readFileSync(new URL('../app/src/stock-wallet.css',import.meta.url),'utf8'),glass=readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8');
 assert.match(stock,/\.stock-card input:not\(:where\(\[type=checkbox\],\[type=radio\]\)\),\.stock-card select\{width:100%;min-height:44px;/,'specificity-neutral, so no other input rule changes');
 assert.match(glass,/\.stock-page \.stock-card label:has\(>input\[type=checkbox\]\)\{display:flex;align-items:center;[^}]*min-height:44px/);
 assert.match(glass,/\.stock-page \.stock-card input\[type=checkbox\]\{[^}]*width:20px;height:20px;min-height:0;[^}]*accent-color:var\(--navy\)/);
 assert.match(glass,/\.stock-page \.stock-card input\[type=checkbox\]:focus-visible\{outline:2px solid/);
});
test('short landscape keeps the full-size QR alongside the receive tabs and actions',async()=>{
 const {readFileSync}=await import('node:fs');
 const glass=readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8');
 const layout=glass.split('@media(min-width:480px) and (max-width:760px) and (max-height:440px)')[1]?.split('@media')[0]??'';
 assert.match(layout,/@supports\(grid-template-columns:subgrid\)/);
 assert.match(layout,/\.receive-pill\{grid-column:2;grid-row:1/);
 assert.match(layout,/\.receive-display\{grid-column:1\/-1;grid-row:1\/5;grid-template-columns:subgrid;grid-template-rows:subgrid/);
 assert.match(layout,/\.receive-stage\{grid-column:1;grid-row:1\/-1;align-self:start/);
 assert.match(layout,/\.receive-controls\{grid-column:2;grid-row:3/);
 assert.match(layout,/\.receive-action\{grid-column:2;grid-row:4/);
 assert.doesNotMatch(layout,/\.receive-qr-wrap|\.stock-qr|display:contents/);
});

test('Receive Copy and Share draw their focus ring inside the clipped pill',async()=>{
 const {readFileSync}=await import('node:fs');
 const glass=readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8');
 assert.match(glass,/\.stock-page \.receive-portal \.receive-controls button:focus-visible\{outline-offset:-4px\}/);
 assert.match(glass,/\.stock-page \.receive-portal \.receive-controls button:first-child:focus-visible\{outline-color:var\(--receive-gold-fill\)\}/,'gold on navy is under 3:1');
 assert.match(glass,/\.stock-page \.receive-portal \.receive-controls button:first-child\{border-top-left-radius:999px;border-bottom-left-radius:999px\}/);
 assert.match(glass,/\.stock-page \.receive-portal \.receive-controls button:last-of-type\{border-top-right-radius:999px;border-bottom-right-radius:999px\}/,'Copy\'s live region follows it');
 const receive=readFileSync(new URL('../app/src/wallet-receive.css',import.meta.url),'utf8');
 for(const css of [glass,receive])assert.match(css,/\.receive-portal \.receive-controls button~button\{border-left:/);
});
test('a failed status line in an open sheet wraps instead of truncating',async()=>{
 const {readFileSync}=await import('node:fs');
 const glass=readFileSync(new URL('../app/src/wallet-glass.css',import.meta.url),'utf8');
 const clip=glass.indexOf('.stock-page .stock-sheet-status>span:nth-child(2){'),wrap=glass.indexOf('.stock-page .stock-sheet-status-dot.is-failed+span{white-space:normal;overflow:visible}');
 assert.ok(clip>0&&wrap>clip,'same specificity, so it must come after the one-line rule');
});
test('the built CSS registers the sheet drag, so a finger move restyles the sheet and not the page under it',async()=>{
 const {readdirSync}=await import('node:fs');
 const dir=new URL('../app/src/',import.meta.url);
 const result=await build({
  configFile:false,
  logLevel:'silent',
  build:{write:false,emptyOutDir:false,rollupOptions:{input:readdirSync(dir).filter(name=>name.endsWith('.css')).map(name=>fileURLToPath(new URL(name,dir)))}},
 });
 let css='';
 for(const bundle of Array.isArray(result)?result:[result]){
  assert.ok('output' in bundle,'a production build emits assets');
  for(const asset of bundle.output){if(asset.type!=='asset'||!asset.fileName.endsWith('.css'))continue;css+=(typeof asset.source==='string'?asset.source:new TextDecoder().decode(asset.source))+'\n';}
 }
 const rule=/@property --wallet-sheet-drag\s*\{([^}]*)\}/.exec(css);
 assert.ok(rule,'a stylesheet the app loads registers the drag its open sheet reads');
 assert.match(rule[1]!,/inherits:\s*false/,'an inherited drag restyles every element inside the sheet on each finger move');
 assert.match(rule[1]!,/syntax:\s*['"]<length>['"]/);
 assert.match(rule[1]!,/initial-value:\s*0(px)?/);
});
