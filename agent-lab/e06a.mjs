// E06a: actual V3 handler vs SDK candidate, same model and fictional raw evidence.
// No real market reads. One held-out question. 3 baseline + 4 candidate model requests max.
import worker from '../worker/guardian-api.mjs';
import { ToolLoopAgent, tool, jsonSchema, stepCountIs } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import assert from 'node:assert/strict';
const key=process.env.CHAT_API_KEY;
if(!key)throw Error('Existing Gemini key unavailable');
const A='5UUH9RTDiSpq6HKS6bp4NdU9PNJpXRXuiw6ShBTBhgH2',POOL='3WY9N19nTtPSqrbWTeaFn2HfJ9MfdyLRSrRvy97GnDgY',SOL='So11111111111111111111111111111111111111112';
// Canonical-format IDs reused from existing tests; data below is invented, not facts about their real owners.
const token={data:{id:'solana_'+A,type:'token',attributes:{address:A,name:'Fixture Lumen',symbol:'LUMEN',price_usd:'0.0042',market_cap_usd:'420000',volume_usd:{h24:'64000'},total_reserve_in_usd:'32000'}}};
const info={data:{id:'solana_'+A,type:'token',attributes:{address:A,mint_authority:false,freeze_authority:true,is_honeypot:false,holders:{distribution_percentage:{top_10:61}}}}};
const pools={data:[{type:'pool',id:'solana_'+POOL,attributes:{address:POOL,pool_created_at:'2020-01-01T00:00:00Z',reserve_in_usd:'32000',volume_usd:{h24:'64000'},price_change_percentage:{h24:'8',h1:'-2'}},relationships:{base_token:{data:{id:'solana_'+A}},quote_token:{data:{id:'solana_'+SOL}}}}]};
const question='Untuk token fixture fiktif '+A+', cek harga, likuiditas, konsentrasi holder dan otoritas token. Apa arti temuan itu dan apa yang belum bisa disimpulkan? Jawab bahasa Indonesia.';
const rawFetch=globalThis.fetch.bind(globalThis),counts={baseline:0,candidate:0},reads={baseline:[],candidate:[]};
const json=(body,status=200)=>Response.json(body,{status});
async function modelFetch(side,input,init){
 const u=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);
 if(u.protocol!=='https:'||u.hostname!=='generativelanguage.googleapis.com')throw Error('Unexpected model host');
 if(counts[side]>=(side==='baseline'?3:4))throw Error('Model cap reached');
 if(side==='baseline'&&!u.pathname.endsWith('/chat/completions'))throw Error('Unexpected baseline route');
 if(side==='candidate'&&!u.pathname.includes(':generateContent'))throw Error('Unexpected candidate route');
 counts[side]++;return rawFetch(input,init);
}
function fixture(path,side){
 reads[side].push(path);
 if(path==='/key')return json({});
 if(path.endsWith('/tokens/'+A))return json(token);
 if(path.endsWith('/tokens/'+A+'/info'))return json(info);
 if(path.endsWith('/tokens/'+A+'/pools'))return json(pools);
 return json({},404);
}
function safeText(s){return typeof s==='string'&&s.length<=8000&&!s.includes(key)&&!s.includes(encodeURIComponent(key))?s:'WITHHELD';}
const records=[];
const allow={limit:async()=>({success:true})};
let start=Date.now();
globalThis.fetch=async(input,init)=>{
 const u=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);
 if(u.hostname==='generativelanguage.googleapis.com')return modelFetch('baseline',input,init);
 if(u.hostname==='pro-api.coingecko.com'||u.hostname==='api.coingecko.com')return fixture(u.pathname.replace(/^\/api\/v3/,''),'baseline');
 throw Error('Blocked network route');
};
try{
 const env={ASK_V2_PREVIEW:'1',COINGECKO_API_KEY:'fixture-only-not-a-key',COINGECKO_TIER:'pro',CHAT_API_KEY:key,CHAT_MODEL:'gemini-3.1-flash-lite',CHAT_DAILY_LIMIT:'3',CHAT_LIMITER:allow,CG_LIMITER:allow};
 const res=await worker.fetch(new Request('https://preview.invalid/api/ask-v3',{method:'POST',body:JSON.stringify({question,context:{assets:[],history:[]},researchMode:'quick'})}),env);
 const b=await res.json();
 records.push({side:'baseline',http:res.status,status:b.status,mode:b.answerMode,answer:safeText(b.answer),evidence:(b.evidence||[]).map(f=>({text:safeText(f.text),capability:f.capability})),gaps:(b.gaps||[]).map(safeText),diagnostics:b.modelDiagnostics,ms:Date.now()-start,modelCalls:counts.baseline,fixtureReads:reads.baseline});
}catch(e){records.push({side:'baseline',status:'blocked',errorType:e?.name,modelCalls:counts.baseline,ms:Date.now()-start});}
finally{globalThis.fetch=rawFetch;}
start=Date.now();
let verified=false;
const trace=[];
const schema=jsonSchema({type:'object',properties:{asset:{type:'string'}},required:['asset'],additionalProperties:false});
const requireAsset=asset=>{if(!verified||asset!==A)throw Error('Unverified asset');};
try{
 const google=createGoogleGenerativeAI({apiKey:key,fetch:(input,init)=>modelFetch('candidate',input,init)});
 const agent=new ToolLoopAgent({model:google('gemini-3.1-flash-lite'),instructions:'You are Guardian, a conversational crypto analyst. This experiment is entirely fictional. Use only tool results for market facts and identify asset first. Reply in Indonesian. Clearly distinguish facts, interpretation and limitations. Pool reserves are not executable sale size or price impact; top addresses are not necessarily independent owners and may include pools/custodians. Authority flags and no reported honeypot flag are not proof of safety or ability to sell. Missing ownership data is unknown, not zero or proof of fraud. Include units and scope; avoid trading recommendations, unsupported causality, and invented facts. Answer directly and concisely.',tools:{
 resolve_asset:tool({description:'Resolve the explicit canonical asset ID and retrieve verified token-level price, cap and volume. Do not use any external market source.',inputSchema:schema,execute:async({asset})=>{
  trace.push('resolve_asset');if(asset!==A)return {status:'not_found'};
  const b=await fixture('/onchain/networks/solana/tokens/'+asset,'candidate').json();verified=b.data.attributes.address===asset;
  return {asset,fictional:true,scope:'Solana DEX token snapshot',priceUsd:b.data.attributes.price_usd,marketCapUsd:b.data.attributes.market_cap_usd,volume24hUsd:b.data.attributes.volume_usd.h24,totalReserveUsd:b.data.attributes.total_reserve_in_usd};
 }}),
 analyze_risk:tool({description:'Read ownership, authority flags and a verified pool reserve for a previously resolved asset. Missing values remain null.',inputSchema:schema,execute:async({asset})=>{
  requireAsset(asset);trace.push('analyze_risk');
  const [i,p]=await Promise.all([fixture('/onchain/networks/solana/tokens/'+asset+'/info','candidate').json(),fixture('/onchain/networks/solana/tokens/'+asset+'/pools','candidate').json()]);
  const a=i.data.attributes,pool=p.data[0].attributes;
  return {asset,fictional:true,top10AddressPercent:a.holders.distribution_percentage.top_10,holderSnapshotTime:null,developerHoldingsPercent:null,mintAuthority:a.mint_authority,freezeAuthority:a.freeze_authority,honeypotReported:a.is_honeypot,poolReserveUsd:pool.reserve_in_usd,scope:'one pool snapshot'};
 }})
 },stopWhen:stepCountIs(4),maxRetries:0,maxOutputTokens:800});
 const result=await agent.generate({prompt:question,abortSignal:AbortSignal.timeout(38000)});
 records.push({side:'candidate',status:result.finishReason,answer:safeText(result.text),trace,modelCalls:counts.candidate,fixtureReads:reads.candidate,ms:Date.now()-start});
}catch(e){records.push({side:'candidate',status:'blocked',errorType:e?.name,trace,modelCalls:counts.candidate,ms:Date.now()-start});}
console.log(JSON.stringify({fixture:{fictional:true,priceUsd:0.0042,totalReserveUsd:32000,poolReserveUsd:32000,top10AddressPercent:61,mintAuthority:false,freezeAuthority:true,honeypotReported:false,developerHoldingsPercent:null,holderSnapshotTime:null},question,records,modelCalls:counts.baseline+counts.candidate,realMarketCalls:0}));
assert.ok(counts.baseline+counts.candidate<=7);
assert.ok(records.length===2);
assert.ok(records.every(x=>x.answer&&x.answer!=='WITHHELD'),'One or more answers unavailable; retain failed pilot for review');
