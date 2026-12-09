// Separate private staging gateway. No production routes or unauthenticated assets.
import guardian from './guardian-api.mjs';

const ASSETS=new Set(['index.html','app.js','style.css','agent.js','agent.css','scout.js','scout.css','wallet.js','practice.js','position.js','vault.js','pnlcard.js','text.js']);
const SNAPSHOTS=new Set(['meta','radar','activity','portfolio','watch','exitcheck','agent','pages','scoreboard','config','prices','flags','backtest','decisions','discovery','real-volume','agent-pages'].map(x=>'/snapshot/'+x+'.json'));
const SECURITY={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex, nofollow','Content-Security-Policy':"connect-src 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; script-src 'self'"};
const reply=(status,error,extra={})=>new Response(JSON.stringify({error}),{status,headers:{...SECURITY,'Content-Type':'application/json; charset=utf-8',...extra}});
function secure(response){
  const headers=new Headers(response.headers);
  for(const [k,v] of Object.entries(SECURITY))headers.set(k,v);
  for(const name of ['Access-Control-Allow-Origin','Access-Control-Allow-Credentials','Access-Control-Allow-Headers','Access-Control-Allow-Methods','Set-Cookie'])headers.delete(name);
  return new Response(response.body,{status:response.status,headers});
}
async function authenticated(req,env){
  // Store a SHA-256 digest of a randomly generated high-entropy password in Worker secrets.
  // Never place a password, its digest, or credentials in source files or URLs.
  const expected=String(env.STAGING_PASSWORD_SHA256||'');
  if(!/^[0-9a-f]{64}$/.test(expected))return false;
  const auth=req.headers.get('authorization')||'';
  if(auth.length>512||!auth.startsWith('Basic '))return false;
  let value;
  try{value=atob(auth.slice(6));}catch{return false;}
  if(!value.startsWith('guardian:'))return false;
  const password=value.slice(9);
  if(!/^[A-Za-z0-9_-]{32,128}$/.test(password))return false;
  const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(password)));
  let diff=0;
  for(let i=0;i<32;i++)diff|=hash[i]^parseInt(expected.slice(i*2,i*2+2),16);
  return diff===0;
}
async function limitedBody(req){
  if(!req.body)return null;
  const reader=req.body.getReader();let total=0;const parts=[];
  try{
    while(true){
      const {done,value}=await reader.read();if(done)break;
      total+=value.byteLength;
      if(total>14000){await reader.cancel();return null;}
      parts.push(value);
    }
  }finally{reader.releaseLock();}
  const body=new Uint8Array(total);let at=0;
  for(const part of parts){body.set(part,at);at+=part.byteLength;}
  return body;
}
export function createStagingGateway(worker=guardian){
  return {async fetch(req,env,ctx){
    try{
      const url=new URL(req.url);
      if(url.protocol!=='https:')return reply(403,'HTTPS_REQUIRED');
      if(env.STAGING_ENABLED!=='1'||!/^[0-9a-f]{64}$/.test(String(env.STAGING_PASSWORD_SHA256||'')))return reply(503,'STAGING_DISABLED');
      if(!await authenticated(req,env))return reply(401,'AUTH_REQUIRED',{'WWW-Authenticate':'Basic realm="Guardian Private Staging", charset="UTF-8"'});
      const origin=req.headers.get('origin');
      if(origin&&origin!==url.origin)return reply(403,'ORIGIN_NOT_ALLOWED');
      if(url.pathname==='/api/health'&&req.method==='GET'){
        const ready=!!(env.CHAT_API_KEY&&env.COINGECKO_API_KEY&&env.GUARDIAN_KV);
        return secure(Response.json({ok:true,staging:true,chat:ready,coingecko:ready}));
      }
      if(url.pathname==='/api/ask-v3'&&req.method==='POST'){
        if(origin!==url.origin||!/^application\/json(?:;|$)/i.test(req.headers.get('content-type')||''))return reply(403,'SAME_ORIGIN_JSON_REQUIRED');
        if(!env.CHAT_API_KEY||!env.COINGECKO_API_KEY||!env.GUARDIAN_KV)return reply(503,'STAGING_NOT_READY');
        const body=await limitedBody(req);if(!body)return reply(413,'INVALID_BODY_SIZE');
        const headers={'Content-Type':'application/json','Origin':url.origin,'cf-connecting-ip':req.headers.get('cf-connecting-ip')||'staging'};
        const result=await worker.fetch(new Request(url.origin+'/api/ask-v3',{method:'POST',headers,body}),{...env,ASK_V2_PREVIEW:'1',ALLOWED_ORIGINS:url.origin,COINGECKO_TIER:'pro',CHAT_MODEL:'gemini-3.1-flash-lite',CHAT_API_BASE_URL:'https://generativelanguage.googleapis.com/v1beta/openai',CHAT_DAILY_LIMIT:'30'},ctx);
        return secure(result);
      }
      if(req.method!=='GET')return reply(404,'NOT_ALLOWED');
      if(url.pathname==='/'||url.pathname==='/index.html'){
        if(url.searchParams.get('ask')!=='v3')return secure(new Response(null,{status:302,headers:{Location:'/?ask=v3'}}));
        return secure(await env.ASSETS.fetch(new Request(url.origin+'/index.html')));
      }
      if(ASSETS.has(url.pathname.slice(1))&&url.pathname!=='/index.html'||SNAPSHOTS.has(url.pathname)){
        return secure(await env.ASSETS.fetch(new Request(url.origin+url.pathname)));
      }
      return reply(404,'NOT_ALLOWED');
    }catch{return reply(500,'STAGING_ERROR');}
  }};
}
export default createStagingGateway();
