import {mergeConfig,type PluginOption} from 'vite';
import {fileURLToPath} from 'node:url';
import app from './vite.config.ts';

// app-cache needs index.html in the bundle and would fail this build; everything else is the app's own config.
const plugins=(app.plugins??[] as PluginOption[]).flat(Infinity as 1).filter(plugin=>!(plugin&&typeof plugin==='object'&&'name' in plugin&&plugin.name==='app-cache'));
export default mergeConfig({...app,plugins},{build:{outDir:fileURLToPath(new URL('../.deps/gallery',import.meta.url)),emptyOutDir:true,rollupOptions:{input:fileURLToPath(new URL('./gallery.html',import.meta.url))}}});
