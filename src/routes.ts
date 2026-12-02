export const routePath=(pathname:string)=>pathname.replace(/\/+$/,'')||'/';
export const routeScreen=(path:string):'wallet'|'disclose'|undefined=>path==='/wallet'||path==='/rollup'||path==='/claim'?'wallet':path==='/verify'||path==='/watch'?'disclose':undefined;
