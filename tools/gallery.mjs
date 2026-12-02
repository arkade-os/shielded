// Dev-only state gallery: `node tools/gallery.mjs` builds it into .deps/gallery; view with `npx vite preview --config app/vite.gallery.config.ts --host 127.0.0.1 --port 4310` and open http://localhost:4310/gallery.html (add #<state-id> for one state).
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('..',import.meta.url));
const result=spawnSync(process.execPath,['node_modules/vite/bin/vite.js','build','--config','app/vite.gallery.config.ts'],{cwd:root,stdio:'inherit'});
if(result.error)throw result.error;
process.exit(result.status??1);
