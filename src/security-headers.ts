// No framework imports: app/app-cache-manifest.ts hashes these into the worker version, so a policy change reaches installed wallets.
const directives=[
 ['default-src',"'none'"],['script-src',"'self'","'wasm-unsafe-eval'"],['worker-src',"'self'",'blob:'],['style-src',"'self'"],['img-src',"'self'",'data:','blob:'],['font-src',"'self'"],
 // Open on purpose: in normal mode the wallet reaches payee Lightning-address hosts and registry-named relays no list can hold.
 ['connect-src',"'self'",'https:','wss:'],
 ['manifest-src',"'self'"],['media-src',"'self'",'blob:'],['base-uri',"'none'"],['form-action',"'none'"],['frame-ancestors',"'none'"],['object-src',"'none'"],
];
export const CONTENT_SECURITY_POLICY=directives.map(directive=>directive.join(' ')).join('; ');
// No Cross-Origin-Embedder-Policy: the prover uses no SharedArrayBuffer, and COEP would demand CORP from every host connect-src reaches.
const HEADERS:Readonly<Record<string,string>>={
 'Content-Security-Policy':CONTENT_SECURITY_POLICY,'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cross-Origin-Opener-Policy':'same-origin','X-Frame-Options':'DENY',
 'Permissions-Policy':'camera=(self), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=(), serial=(), hid=(), midi=(), display-capture=()',
 // One day: browsers keep HSTS after a revert, so it grows only once the policy has held.
 'Strict-Transport-Security':'max-age=86400',
};
export function securityHeaders():Record<string,string>{return {...HEADERS};}
export function securityHeadersMiddleware(_req:unknown,res:{setHeader(name:string,value:string):unknown},next:()=>void):void{for(const [name,value] of Object.entries(HEADERS))res.setHeader(name,value);next();}
