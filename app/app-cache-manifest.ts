import {createHash} from 'node:crypto';
import {securityHeaders} from '../src/security-headers.ts';

// Every browser with service workers takes woff2, so the woff fallbacks would only cost a first visit.
// index.html is the one file whose name does not change with its content, so the version hashes it too.
// The worker serves wallet routes from its stored index.html response, headers included, so they are hashed as well.
export function appCacheManifest(fileNames:string[],force=false,indexHtml:string|Uint8Array='',headers:Record<string,string>=securityHeaders()):{version:string;files:string[];force:boolean;integrity:string;headers:Record<string,string>}{
 const files=[...new Set([...fileNames.filter(name=>name!=='sw.js'&&!name.endsWith('.woff')),'index.html'])].map(name=>'/'+name).sort();
 return {version:createHash('sha256').update(files.join('\n')).update('\0').update(indexHtml).update('\0').update(JSON.stringify(headers)).digest('hex').slice(0,12),files,force,integrity:`sha256-${createHash('sha256').update(indexHtml).digest('base64')}`,headers};
}
