import {mergeConfig,type PluginOption} from 'vite';
import {fileURLToPath} from 'node:url';
import app from './vite.config.ts';

// These three read the app's own entry (index.html, app.tsx) from the bundle and would fail this build; everything else is the app's own config.
export const DROPPED=['app-cache','app-preload','route-preloads'];
export const pluginNames=(plugins:PluginOption[]|undefined)=>(plugins??[]).flat(Infinity as 1).flatMap(plugin=>plugin&&typeof plugin==='object'&&'name' in plugin?[plugin.name]:[]);
const plugins=(app.plugins??[] as PluginOption[]).flat(Infinity as 1).filter(plugin=>!(plugin&&typeof plugin==='object'&&'name' in plugin&&DROPPED.includes(plugin.name)));
export default mergeConfig({...app,plugins},{build:{outDir:fileURLToPath(new URL('../.deps/gallery',import.meta.url)),emptyOutDir:true,rollupOptions:{input:fileURLToPath(new URL('./gallery.html',import.meta.url))}}});
