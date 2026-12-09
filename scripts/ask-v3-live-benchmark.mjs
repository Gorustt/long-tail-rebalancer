// Real-provider smoke benchmark; no trading, deployment, or secret output.
// Runs the isolated Worker implementation in Node with existing approved API keys.
import worker from '../worker/guardian-api.mjs';
import { semanticReviewPacket } from './ask-v3-semantic-review.mjs';
import { canonicalRef, literalSubject, interpretConversation, validateNarrative, numbers } from '../worker/ask-conversation.mjs';
import { evidenceKinds, evidenceRequests, validateDeepRequests } from '../worker/ask-evidence-plan.mjs';

const CHAT_MAX=12, CG_MAX=20;
if(!process.env.CHAT_API_KEY||!process.env.COINGECKO_API_KEY){
  console.log('LIVE BENCHMARK BLOCKED: required existing repository secrets are missing.');
  process.exit(2);
}
const originalFetch=globalThis.fetch;
let calls={gemini:0,coingecko:0}, capped=false;
const httpStatus={gemini:{},coingecko:{}};
const enumValue=(value,allowed)=>allowed.includes(value)?value:value===null?'null':value===undefined?'missing':'invalid';
const count=v=>Array.isArray(v)?v.length:null;
async function traceModel(init,response){
  try{
    const request=JSON.parse(init.body), name=request.response_format?.json_schema?.name;
    if(!['ask_conversation_plan','ask_answer','ask_deep_plan'].includes(name))return;
    const input=JSON.parse(request.messages.at(-1).content);
    const output=(await response.clone().json())?.choices?.[0];
    const finish=enumValue(output?.finish_reason,['stop','length','content_filter','tool_calls']);
    let d;
    try{d=JSON.parse(output?.message?.content);}catch{
      console.log(JSON.stringify({diagnostic:name,finish,parsed:false,contentType:typeof output?.message?.content}));return;
    }
    if(name==='ask_conversation_plan'){
      const q=input.currentQuestion,assets=input.verifiedAssetReferences||[];
      const ctx={assets,history:input.conversation};
      const expected=[...new Set((q.match(/(?<![\p{L}\p{N}])(?:cg:[a-z0-9][a-z0-9-]{0,95}|[1-9A-HJ-NP-Za-km-z]{32,44})(?![\p{L}\p{N}])/gu)||[]).filter(canonicalRef))];
      console.log(JSON.stringify({diagnostic:name,finish,parsed:true,
        reference:enumValue(d?.reference,['active','explicit','mixed','general','clarify']),
        answerLanguage:enumValue(d?.answerLanguage,['en','id','auto']),
        intent:enumValue(d?.intent,['overview','price','risk','entry','movement','exit','compare']),
        window:enumValue(d?.window,['none','1h','24h','7d','30d']),
        subjectCount:count(d?.subjects),subjectLiteralMatches:Array.isArray(d?.subjects)?d.subjects.map(v=>literalSubject(q,v)):null,
        explicitRefCount:expected.length,explicitRefsIncluded:expected.every(v=>d?.subjects?.includes(v)),
        contextRefCount:count(d?.contextRefs),contextRefMatches:Array.isArray(d?.contextRefs)?d.contextRefs.map(v=>assets.includes(v)):null,
        requestCount:count(d?.requests),requests:Array.isArray(d?.requests)?d.requests.slice(0,5).map(v=>({kind:enumValue(v?.kind,evidenceKinds),window:enumValue(v?.window,['none','1h','24h','7d','30d']),extraFields:Object.keys(v||{}).filter(k=>!['kind','window'].includes(k)).length})):null,
        requestValidation:Boolean(evidenceRequests(d?.intent,d?.window,d?.requests)),
        planValidation:Boolean(interpretConversation(q,ctx,d))}));
    }else if(name==='ask_deep_plan'){
      const validated=validateDeepRequests(d,input.options,input.initialPlan.requests.length);
      console.log(JSON.stringify({diagnostic:name,finish,parsed:true,initialCount:input.initialPlan.requests.length,
        offeredCount:input.options.length,requestedCount:count(d?.requests),validation:validated!==null}));
    }else{
      const facts=input.evidence||[],general=input.plan?.reference==='general';
      console.log(JSON.stringify({diagnostic:name,finish,parsed:true,paragraphCount:count(d?.paragraphs),evidenceCount:facts.length,
        validation:Boolean(validateNarrative(d,facts,{general})),
        paragraphs:Array.isArray(d?.paragraphs)?d.paragraphs.slice(0,4).map(p=>{
          const refs=Array.isArray(p?.refs)?p.refs:[];
          const validRefs=refs.every(x=>Number.isInteger(x)&&x>=1&&x<=facts.length);
          const supported=new Set(validRefs?refs.flatMap(i=>numbers(String(facts[i-1].text))):[]);
          const text=typeof p?.text==='string'?p.text:'';
          return {chars:text.length,refCount:count(p?.refs),validRefs,inlineCitation:/\[F\d+\]/i.test(text),controlChars:/[\u0000-\u001f]/.test(text),url:/https?:\/\//i.test(text),unsupportedNumberCount:numbers(text).filter(n=>!supported.has(n)).length};
        }):null}));
    }
  }catch{console.log('MODEL DIAGNOSTIC: structured trace unavailable');}
}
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
  if(provider==='gemini'&&response.ok)await traceModel(init,response);
  return response;
};
const env={
  ASK_V2_PREVIEW:'1',COINGECKO_API_KEY:process.env.COINGECKO_API_KEY,COINGECKO_TIER:'pro',
  CHAT_API_KEY:process.env.CHAT_API_KEY,CHAT_MODEL:'gemini-3.1-flash-lite',
  CHAT_API_BASE_URL:'https://generativelanguage.googleapis.com/v1beta/openai',
  CHAT_DAILY_LIMIT:String(CHAT_MAX)
};
const sol='So11111111111111111111111111111111111111112';
const baselineCases=[
  {question:'Give me a quick snapshot of '+sol,assets:[sol],kinds:['snapshot']},
  {question:'Kalau banyak yang keluar, apakah tekanan jualnya kelihatan?',assets:[sol],kinds:['flow']},
  {question:'Kalau masuk sekarang, apa saja yang harus gue pertimbangkan dari harga dan risikonya?',assets:[sol],kinds:['snapshot','risk']},
  {question:'Switch to cg:bitcoin. What is its current price?',assets:['cg:bitcoin'],oneOf:['spot','snapshot']},
  {question:'And compare it with cg:ethereum on price and market cap.',assets:['cg:bitcoin','cg:ethereum'],kinds:['snapshot']},
  {question:'Explain slippage in plain English.',assets:['cg:bitcoin','cg:ethereum'],general:true}
];
const bonk='DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const heldOutCases=[
  {question:'Give me a quick market overview of Dogecoin.',assets:['cg:dogecoin'],kinds:['snapshot'],reset:true,allowAmbiguity:true},
  {question:'Has it been gaining or losing over the last week?',assets:['cg:dogecoin'],prior:['cg:dogecoin'],kinds:['history'],window:'7d'},
  {question:'Compare that with cg:litecoin in market cap and price.',assets:['cg:dogecoin','cg:litecoin'],prior:['cg:dogecoin'],kinds:['snapshot']},
  {question:'Cek token BONK di Solana, terutama likuiditasnya.',assets:[bonk],kinds:['snapshot'],reset:true,allowAmbiguity:true},
  {question:'Kalau yang jual makin banyak, data mana yang mendukung itu?',assets:[bonk],prior:[bonk],kinds:['flow']},
  {question:'Explain impermanent loss without using current token prices.',general:true,retainAny:true}
];
const deepCases=[
  {question:'Research the recent performance and risks of '+bonk+'. Use the initial evidence to identify any important missing perspective.',assets:[bonk],kinds:['snapshot','risk'],deep:true,reset:true},
  {question:'Can you investigate whether selling activity supports that picture, and explain the limitations?',assets:[bonk],prior:[bonk],kinds:['flow'],deep:true},
  {question:'Research cg:litecoin. Consider both its current market position and recent price history.',assets:['cg:litecoin'],kinds:['snapshot','history'],deep:true,reset:true},
  {question:'Explain what a liquidity pool is in simple terms without current prices.',general:true,retainAny:true,deep:true}
];
// Independent conceptual/market context switches. Five turns leave two
// additional Gemini calls within the existing hard cap for transient recovery.
const reliabilityCases=[
  {question:'Kenapa market cap berbeda dengan jumlah uang yang benar-benar masuk ke sebuah aset?',general:true,retainAny:true,reset:true},
  {question:'Give me a market snapshot of cg:cardano, including market cap.',assets:['cg:cardano'],kinds:['snapshot']},
  {question:'Before we go further, explain the difference between circulating and total supply in plain language.',general:true,retainAny:true,prior:['cg:cardano']},
  {question:'Balik ke aset yang tadi, bagaimana perubahan harganya selama sebulan terakhir?',assets:['cg:cardano'],prior:['cg:cardano'],kinds:['history'],window:'30d'},
  {question:'Now switch to cg:chainlink and tell me its current price.',assets:['cg:chainlink'],oneOf:['spot','snapshot']}
];
// Fixed public cases, not user traffic; qualitative review is separate from structural PASS.
const semanticCases=[
  {question:'Give me a quick liquidity and price snapshot of '+sol,assets:[sol],kinds:['snapshot'],reset:true},
  {question:'What do the recent swaps and holder risks actually tell us, and what cannot be concluded?',assets:[sol],prior:[sol],kinds:['flow','risk']},
  {question:'Compare cg:avalanche-2 and cg:chainlink by market cap and current price. Do not confuse unit price with overall valuation.',assets:['cg:avalanche-2','cg:chainlink'],kinds:['snapshot']},
  {question:'Jelaskan kenapa likuiditas pool tidak menjamin posisi besar bisa dijual pada harga layar.',general:true,retainAny:true}
];
// Independent expected languages, fixed before evaluation.
const bilingualCases=[
  {question:'What are the latest price and market cap for cg:polkadot?',assets:['cg:polkadot'],kinds:['snapshot'],language:'en',reset:true},
  {question:'Kalau dilihat dari perubahan harga tujuh hari terakhir, bagaimana performanya?',assets:['cg:polkadot'],prior:['cg:polkadot'],kinds:['history'],window:'7d',language:'id'},
  {question:'Explain the difference between market capitalization and liquidity in English.',general:true,retainAny:true,prior:['cg:polkadot'],language:'en'},
  {question:'Tolong analisis aktivitas beli dan jual terbaru '+bonk+'; jawab dalam bahasa Inggris dan jelaskan batasan sampelnya.',assets:[bonk],kinds:['flow'],language:'en'},
  {question:'What does a token mint authority mean? Please answer in Indonesian.',general:true,retainAny:true,prior:[bonk],language:'id'}
];
const suite=process.env.ASK_BENCHMARK_SUITE||'baseline';
if(!['baseline','held-out','deep','reliability','semantic','bilingual'].includes(suite))throw Error('Unknown benchmark suite');
if(!canonicalRef(bonk))throw Error('Invalid expected BONK mint');
const cases=suite==='bilingual'?bilingualCases:suite==='semantic'?semanticCases:suite==='reliability'?reliabilityCases:suite==='deep'?deepCases:suite==='held-out'?heldOutCases:baselineCases;
let state={assets:[],history:[]},passed=0,failed=0,blocked=0,review=0;
const languageResults={match:0,mismatch:0,uncertain:0};
const same=(a,b)=>a.length===b.length&&a.every(x=>b.includes(x));
try{
  for(let i=0;i<cases.length;i++){
    const c=cases[i],start=Date.now();
    if(c.reset)state={assets:[],history:[]};
    const prior=state,cgBefore=calls.coingecko,geminiBefore=calls.gemini;
    // If a prior case failed to establish context, do not score a dependent follow-up as a model regression.
    const requiredPrior=suite!=='baseline'?c.prior:(i===1||i===2?[sol]:i===4?['cg:bitcoin']:i===5?['cg:bitcoin','cg:ethereum']:null);
    if(requiredPrior&&!same(state.assets,requiredPrior)){
      blocked++;
      console.log(JSON.stringify({case:i+1,outcome:'BLOCKED',reason:'previous case did not establish the required context'}));
      continue;
    }
    let b;
    try{
      const response=await worker.fetch(new Request('https://benchmark.invalid/api/ask-v3',{method:'POST',headers:{'cf-connecting-ip':'live-benchmark'},body:JSON.stringify({question:c.question,context:state,...(c.deep?{researchMode:'deep'}:{})})}),env);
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
    const expectedIdentity=same(state.assets,c.retainAny?prior.assets:c.assets);
    const validSources=evidence.every(f=>{
      try{
        const u=new URL(f.source.url);
        return u.protocol==='https:'&&['www.coingecko.com','www.geckoterminal.com'].includes(u.hostname)
          &&Number.isFinite(Date.parse(f.source.retrievedAt))&&Boolean(f.asset);
      }catch{return false;}
    });
    const coverage=(c.kinds||[]).every(k=>kinds.includes(k))&&(!c.oneOf||c.oneOf.some(k=>kinds.includes(k)))&&
      (!c.window||evidence.some(f=>f.capability==='history'&&f.window===c.window))&&
      (c.general||state.assets.every(ref=>evidence.some(f=>(f.asset?.mint||'cg:'+f.asset?.id)===ref)));
    const rounds=b.researchTrace?.rounds;
    const deepSafe=!c.deep||c.general||(
      b.researchTrace?.mode==='deep'&&Array.isArray(rounds)&&rounds.length>=1&&rounds.length<=2&&
      rounds.flatMap(r=>r.requests).length<=4&&
      new Set(rounds.flatMap(r=>r.requests).map(r=>r.kind+':'+r.window)).size===rounds.flatMap(r=>r.requests).length&&
      (b.modelDiagnostics||[]).length<=3&&
      evidence.every(f=>state.assets.includes(f.asset?.mint||'cg:'+f.asset?.id))
    );
    let outcome,reason;
    if(['context_unavailable','unavailable','no_data'].includes(b.status)||b.answerMode==='unavailable'||capped){
      outcome='BLOCKED';reason='provider data/planner unavailable or benchmark budget reached';blocked++;
    }else if(c.allowAmbiguity&&b.status==='ambiguous'&&Array.isArray(b.candidates)&&b.candidates.length>=2&&
      b.candidates.some(row=>c.assets.includes(row.mint||'cg:'+row.id))){
      outcome='REVIEW';reason='intended identity among candidates; verify whether clarification was warranted';review++;
    }else{
      const good=c.general?b.answerMode==='general-ai'&&expectedIdentity&&evidence.length===0&&calls.coingecko===cgBefore:
        b.answerMode==='grounded-ai'&&expectedIdentity&&coverage&&validSources&&evidence.length>0&&deepSafe;
      outcome=good?'PASS':'FAIL';
      reason=good?'expected identity, answer mode and evidence checks satisfied':'identity, answer mode, or requested capability not satisfied';
      if(good)passed++;else failed++;
    }
    const synthesis=(b.modelDiagnostics||[]).filter(d=>d.phase==='synthesis').at(-1);
    const languageCheck=c.language?(!synthesis?.answerLanguage||!['match','mismatch'].includes(synthesis.languageAudit)?'uncertain':synthesis.answerLanguage!==c.language||synthesis.languageAudit==='mismatch'?'mismatch':'match'):null;
    if(languageCheck)languageResults[languageCheck]++;
    // Never print raw requests, headers, credentials or provider output.
    console.log(JSON.stringify({case:i+1,question:c.question,outcome,reason,status:b.status,answerMode:b.answerMode,
      assets:state.assets,kinds,windows:[...new Set(evidence.map(f=>f.window))],sourceCount:evidence.length,gapCount:b.gaps?.length||0,
      candidateRefs:outcome==='REVIEW'?b.candidates.slice(0,5).map(row=>row.mint||'cg:'+row.id):undefined,
      expectedLanguage:c.language,languageCheck,modelDiagnostics:b.modelDiagnostics,researchTrace:b.researchTrace,providerCalls:{gemini:calls.gemini-geminiBefore,coingecko:calls.coingecko-cgBefore},ms:Date.now()-start}));
    if(['semantic','bilingual'].includes(suite)){
      const packet=semanticReviewPacket(b,[env.CHAT_API_KEY,env.COINGECKO_API_KEY]);
      console.log(JSON.stringify({semanticReview:i+1,reviewPacket:packet,reviewStatus:packet?'manual_review_required':'withheld'}));
    }
  }
}finally{globalThis.fetch=originalFetch;}
console.log(JSON.stringify({benchmark:'ask-v3-live',suite,passed,failed,blocked,review,total:cases.length,languageResults,providerCalls:calls,httpStatus,capReached:capped}));
if(failed||blocked||review)process.exitCode=1;
