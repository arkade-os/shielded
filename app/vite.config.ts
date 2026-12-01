import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { appCacheManifest } from './app-cache-manifest.ts';
import { nativeBuildIdentity } from './native-build-identity.ts';

const force = process.env.SHIELDED_APP_CACHE_FORCE === '1', off = process.env.SHIELDED_APP_CACHE_OFF === '1';
const native = process.env.SHIELDED_NATIVE === '1';
const identity = nativeBuildIdentity(process.env, () => execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8',stdio:['ignore','pipe','ignore']}));

const appCache = (): Plugin => ({
  name: 'app-cache', apply: 'build', enforce: 'post',
  generateBundle(_options, bundle) {
    if (off || force) this.warn(off ? 'SHIELDED_APP_CACHE_OFF=1: sw.js removes the app cache and the page no longer registers one' : 'SHIELDED_APP_CACHE_FORCE=1: sw.js takes over on install, without waiting for Update');
    const html = bundle['index.html'];
    if (html?.type !== 'asset') this.error('app/sw.js: index.html is missing from the Vite bundle; the app cache cannot be built');
    const manifest = appCacheManifest(Object.keys(bundle), force, html.source);
    this.emitFile({ type: 'asset', fileName: 'sw.js', source: readFileSync(new URL(off ? './sw-off.js' : './sw.js', import.meta.url), 'utf8').replace('__APP_CACHE__', () => JSON.stringify(manifest)) });
  },
});

// main.tsx reaches the app only through import(), so without these links the browser would learn of it one round trip late; a modulepreload never evaluates.
const appPreload = (): Plugin => ({
  name: 'app-preload', apply: 'build',
  transformIndexHtml: { order: 'post', handler(_html, { bundle }) {
    const chunks = Object.values(bundle ?? {}).flatMap(item => item.type === 'chunk' ? [item] : []), app = chunks.find(chunk => chunk.facadeModuleId?.replaceAll('\\', '/').endsWith('/app/src/app.tsx'));
    if (!app) throw new Error('app-preload: the app chunk from app/src/app.tsx is missing from the bundle');
    const files = new Set<string>(), visit = (name: string) => { if (files.has(name)) return; files.add(name); for (const next of chunks.find(chunk => chunk.fileName === name)?.imports ?? []) visit(next); };
    visit(app.fileName);
    return [...files].filter(file => !chunks.find(chunk => chunk.fileName === file)?.isEntry).map(file => ({ tag: 'link', attrs: { rel: 'modulepreload', crossorigin: true, href: '/' + file }, injectTo: 'head' as const }));
  } },
});

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  define: { __APP_CACHE_OFF__: JSON.stringify(off || native), __NATIVE_BUILD__: JSON.stringify(native), __APP_COMMIT__: JSON.stringify(identity.commit), __NATIVE_BUILD_NUMBER__: JSON.stringify(identity.buildNumber), __NATIVE_PLATFORM__: JSON.stringify(identity.platform),
    __SHIELDED_OHTTP_CONFIG__: JSON.stringify(process.env.SHIELDED_OHTTP_CONFIG ?? ''), __SHIELDED_NOSTR_GATEWAY__: JSON.stringify(process.env.SHIELDED_NOSTR_GATEWAY ?? ''), __SHIELDED_NOSTR_RELAYS__: JSON.stringify(process.env.SHIELDED_NOSTR_RELAYS ?? ''), __SHIELDED_POOL_ORIGIN__: JSON.stringify(process.env.SHIELDED_PUBLIC_ORIGIN || 'https://shielded.mutinynet.arkade.sh') },
  plugins: [react(), appPreload(), ...(native ? [] : [appCache()])],
  resolve: {alias: {circomlibjs:fileURLToPath(new URL('./src/circom-browser.ts',import.meta.url))}},
  server: { host: '0.0.0.0', port: 5173, proxy: { '/api': process.env.SHIELDED_API_ORIGIN??'http://127.0.0.1:8792' } },
  build: { outDir: 'dist', emptyOutDir: true },
});
