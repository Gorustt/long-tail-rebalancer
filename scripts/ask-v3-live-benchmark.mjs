// Real-provider smoke benchmark; no trading, deployment, or secret output.
// Runs the isolated Worker implementation in Node with existing approved API keys.
import worker from '../worker/guardian-api.mjs';

const CHAT_MAX=12, CG_MAX=20;
if(!process.env.CHAT_API_KEY||!process.env.COINGECKO_API_KEY){
  console.log('LIVE BENCHMARK BLOCKED: required existing repository secrets are missing.');
  process.exit(2);
}
const originalFetch=globalThis.fetch;
let calls={gemini:0,coingecko:0}, capped=false;
const httpStatus={gemini:{},coingecko:{}};
globalThis.fetch=async(input,init)=>{
  const u=new URL(typeof input==='string'?input:input.url);
  if(u.protocol!=='https:')throw Error('blocked protocol');
  if(u.hostname==='generativelanguage.googleapis.com'){
    if(calls.gemini>=CHAT_MAX){capped=true;throw Error('benchmark Gemini budget exhausted');}
    calls.gemini++;
  }else if(u.hostname==='pro-api.coingecko.com'){
    if(calls.coingecko>=CG_MAX){capped=true;throw Error('benchmark CoinGecko budget exhausted');}
    calls.coingecko++;
  }else throw Error('blocked provider');
  const provider=u.hostname==='generativelanguage.googleapis.com'?'gemini':'coingecko';
  const response=await originalFetch(input,{...init,redirect:'error'});
  httpStatus[provider][response.status]=(httpStatus[provider][response.status]||0)+1;
  return response;
};
const env={
  ASK_V2_PREVIEW:'1',COINGECKO_API_KEY:process.env.COINGECKO_API_KEY,COINGECKO_TIER:'pro',
  CHAT_API_KEY:process.env.CHAT_API_KEY,CHAT_MODEL:'gemini-3.1-flash-lite',
  CHAT_API_BASE_URL:'https://generativelanguage.googleapis.com/v1beta/openai',
  CHAT_DAILY_LIMIT:String(CHAT_MAX)
};
const sol='So11111111111111111111111111111111111111112';
const cases=[
  {question:'Give me a quick snapshot of '+sol,assets:[sol],kinds:['snapshot']},
  {question:'Kalau banyak yang keluar, apakah tekanan jualnya kelihatan?',assets:[sol],kinds:['flow']},
  {question:'Kalau masuk sekarang, apa saja yang harus gue pertimbangkan dari harga dan risikonya?',assets:[sol],kinds:['snapshot','risk']},
  {question:'Switch to cg:bitcoin. What is its current price?',assets:['cg:bitcoin'],oneOf:['spot','snapshot']},
  {question:'And compare it with cg:ethereum on price and market cap.',assets:['cg:bitcoin','cg:ethereum'],kinds:['snapshot']},
  {question:'Explain slippage in plain English.',assets:['cg:bitcoin','cg:ethereum'],general:true}
];
let state={assets:[],history:[]},passed=0,failed=0,blocked=0;
const same=(a,b)=>a.length===b.length&&a.every(x=>b.includes(x));
try{
  for(let i=0;i<cases.length;i++){
    const c=cases[i],start=Date.now(),prior=state;
    // If a prior case failed to establish context, do not score a dependent follow-up as a model regression.
    const requiredPrior=i===1||i===2?[sol]:i===4?['cg:bitcoin']:i===5?['cg:bitcoin','cg:ethereum']:null;
    if(requiredPrior&&!same(state.assets,requiredPrior)){
      blocked++;
      console.log(JSON.stringify({case:i+1,outcome:'BLOCKED',reason:'previous case did not establish the required context'}));
      continue;
    }
    let b;
    try{
      const response=await worker.fetch(new Request('https://benchmark.invalid/api/ask-v3',{method:'POST',headers:{'cf-connecting-ip':'live-benchmark'},body:JSON.stringify({question:c.question,context:state})}),env);
      b=await response.json();
      if(!response.ok)throw Error('worker HTTP '+response.status);
    }catch{
      blocked++;
      console.log(JSON.stringify({case:i+1,outcome:'BLOCKED',reason:'worker response unavailable',ms:Date.now()-start}));
      continue;
    }
    const resolved=b.receipt?.entities?.map(e=>e.mint||'cg:'+e.id)||[];
    if(b.contextAction==='set')state={...state,assets:resolved};
    else if(b.contextAction!=='retain')state={...state,assets:[]};
    state.history=prior.history.concat([{role:'user',content:c.question},{role:'assistant',content:String(b.answer||'').slice(0,900)}]).slice(-6);
    const evidence=Array.isArray(b.evidence)?b.evidence:[];
    const kinds=[...new Set(evidence.map(f=>f.capability).filter(Boolean))];
    const expectedIdentity=same(state.assets,c.assets);
    const validSources=evidence.every(f=>{
      try{
        const u=new URL(f.source.url);
        return u.protocol==='https:'&&['www.coingecko.com','www.geckoterminal.com'].includes(u.hostname)
          &&Number.isFinite(Date.parse(f.source.retrievedAt))&&Boolean(f.asset);
      }catch{return false;}
    });
    const coverage=(c.kinds||[]).every(k=>kinds.includes(k))&&(!c.oneOf||c.oneOf.some(k=>kinds.includes(k)));
    let outcome,reason;
    if(['context_unavailable','unavailable','no_data'].includes(b.status)||b.answerMode==='unavailable'||capped){
      outcome='BLOCKED';reason='provider data/planner unavailable or benchmark budget reached';blocked++;
    }else{
      const good=c.general?b.answerMode==='general-ai'&&expectedIdentity&&evidence.length===0:
        b.answerMode==='grounded-ai'&&expectedIdentity&&coverage&&validSources&&evidence.length>0;
      outcome=good?'PASS':'FAIL';
      reason=good?'expected identity, answer mode and evidence checks satisfied':'identity, answer mode, or requested capability not satisfied';
      if(good)passed++;else failed++;
    }
    // These are public-asset benchmark prompts only. Do not print raw requests, headers, keys or answers.
    console.log(JSON.stringify({case:i+1,question:c.question,outcome,reason,status:b.status,answerMode:b.answerMode,
      assets:state.assets,kinds,sourceCount:evidence.length,gapCount:b.gaps?.length||0,ms:Date.now()-start}));
  }
}finally{globalThis.fetch=originalFetch;}
console.log(JSON.stringify({benchmark:'ask-v3-live',passed,failed,blocked,total:cases.length,providerCalls:calls,httpStatus,capReached:capped}));
if(failed||blocked)process.exitCode=1;
