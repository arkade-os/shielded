import {mergeConfig,type PluginOption} from 'vite';
import {fileURLToPath} from 'node:url';
import app from './vite.config.ts';

// These three read the app's own entry (index.html, app.tsx) from the bundle and would fail this build; everything else is the app's own config.
const plugins=(app.plugins??[] as PluginOption[]).flat(Infinity as 1).filter(plugin=>!(plugin&&typeof plugin==='object'&&'name' in plugin&&['app-cache','app-preload','route-preloads'].includes(plugin.name)));
export default mergeConfig({...app,plugins},{build:{outDir:fileURLToPath(new URL('../.deps/gallery',import.meta.url)),emptyOutDir:true,rollupOptions:{input:fileURLToPath(new URL('./gallery.html',import.meta.url))}}});
