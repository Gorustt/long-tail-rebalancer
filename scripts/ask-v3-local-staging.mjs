// Loopback-only V3 staging harness. Never deploy or proxy this server publicly.
// Existing dashboard + real Worker V3, only approved provider credentials in Node.
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import worker from '../worker/guardian-api.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const site=join(root,'src/dashboard/site');
const staticFiles=new Set(['index.html','app.js','style.css','agent.js','agent.css','scout.js','scout.css','wallet.js','practice.js','position.js','vault.js','pnlcard.js','text.js']);
const snapshotFiles=new Set(['meta','radar','activity','portfolio','watch','exitcheck','agent','pages','scoreboard','config','prices','flags','backtest','decisions','discovery','real-volume','agent-pages'].map(x=>x+'.json'));
const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"connect-src 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; script-src 'self'"};
const json=(res,status,data)=>{res.writeHead(status,{...headers,'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));};
export function stagingEnvironment(input=process.env){
  return {ASK_V2_PREVIEW:'1',COINGECKO_TIER:'pro',COINGECKO_API_KEY:input.COINGECKO_API_KEY||'',CHAT_API_KEY:input.CHAT_API_KEY||'',CHAT_MODEL:'gemini-3.1-flash-lite',CHAT_API_BASE_URL:'https://generativelanguage.googleapis.com/v1beta/openai',CHAT_DAILY_LIMIT:'30'};
}
export function createStagingServer({snapshotDir,env=stagingEnvironment(),workerFetch=(req,e)=>worker.fetch(req,e)}={}){
  if(!snapshotDir)throw Error('Set GUARDIAN_SNAPSHOT_DIR to a local public snapshot directory.');
  const snapshot=resolve(snapshotDir);
  return http.createServer(async(req,res)=>{
    try{
      const port=req.socket.localPort;
      if(!['127.0.0.1:'+port,'localhost:'+port].includes(req.headers.host))return json(res,403,{error:'LOOPBACK_ONLY'});
      const origin='http://'+req.headers.host;
      if(req.headers.origin&&req.headers.origin!==origin)return json(res,403,{error:'ORIGIN_NOT_ALLOWED'});
      const url=new URL(req.url,origin);
      if(url.origin!==origin)return json(res,403,{error:'ORIGIN_NOT_ALLOWED'});
      if(req.method==='GET'&&url.pathname==='/api/health')return json(res,200,{ok:true,staging:true,chat:!!(env.CHAT_API_KEY&&env.COINGECKO_API_KEY),coingecko:!!env.COINGECKO_API_KEY});
      if(req.method==='POST'&&url.pathname==='/api/ask-v3'){
        if(req.headers.origin!==origin||!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return json(res,403,{error:'SAME_ORIGIN_JSON_REQUIRED'});
        if(!env.CHAT_API_KEY||!env.COINGECKO_API_KEY)return json(res,503,{error:'STAGING_KEYS_MISSING'});
        let bytes=0;const chunks=[];
        for await(const chunk of req){bytes+=chunk.length;if(bytes>14000)return json(res,413,{error:'TOO_LARGE'});chunks.push(chunk);}
        const result=await workerFetch(new Request(origin+'/api/ask-v3',{method:'POST',headers:{'Content-Type':'application/json','cf-connecting-ip':'staging-loopback'},body:Buffer.concat(chunks)}),env);
        res.writeHead(result.status,{...headers,'Content-Type':'application/json; charset=utf-8'});res.end(await result.text());return;
      }
      if(req.method!=='GET')return json(res,404,{error:'NOT_ALLOWED'});
      if(url.pathname==='/'||url.pathname==='/index.html'){
        if(url.searchParams.get('ask')!=='v3'){res.writeHead(302,{...headers,Location:'/?ask=v3'});res.end();return;}
        let html=await readFile(join(site,'index.html'),'utf8');
        html=html.replace(/<meta name="guardian-api" content="[^"]*">/,'<meta name="guardian-api" content=""><meta name="guardian-local-staging" content="1">').replace('<title>','<title>STAGING · ').replace('<b class="brandname">Guardian</b>','<b class="brandname">Guardian · STAGING</b>');
        res.writeHead(200,{...headers,'Content-Type':'text/html; charset=utf-8'});res.end(html);return;
      }
      const file=url.pathname.slice(1);
      if(staticFiles.has(file)&&file!=='index.html'){
        const content=await readFile(join(site,file));
        res.writeHead(200,{...headers,'Content-Type':file.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8'});res.end(content);return;
      }
      const name=url.pathname.startsWith('/snapshot/')?url.pathname.slice(10):'';
      if(snapshotFiles.has(name)){
        const content=await readFile(join(snapshot,name));
        JSON.parse(content.toString('utf8'));
        res.writeHead(200,{...headers,'Content-Type':'application/json; charset=utf-8'});res.end(content);return;
      }
      return json(res,404,{error:'NOT_ALLOWED'});
    }catch(e){if(!res.headersSent)json(res,e?.code==='ENOENT'?404:500,{error:e?.code==='ENOENT'?'NOT_FOUND':'STAGING_ERROR'});else res.end();}
  });
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const snapshotDir=process.env.GUARDIAN_SNAPSHOT_DIR;
  const env=stagingEnvironment();
  if(!env.CHAT_API_KEY||!env.COINGECKO_API_KEY)throw Error('Existing Gemini and CoinGecko credentials required in environment.');
  if(!snapshotDir)throw Error('GUARDIAN_SNAPSHOT_DIR is required.');
  JSON.parse(await readFile(join(resolve(snapshotDir),'meta.json'),'utf8'));
  const port=Number(process.env.GUARDIAN_STAGING_PORT||8788);
  if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid staging port.');
  const server=createStagingServer({snapshotDir,env});
  server.listen(port,'127.0.0.1',()=>console.log('Local V3 staging: http://127.0.0.1:'+port+'/?ask=v3'));
}
