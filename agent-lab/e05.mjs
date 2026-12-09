// E05: controlled partial outage; synthetic data only, no market API.
// Acceptance: agent uses verified identity and available snapshot; attempts unavailable
// holder endpoint exactly once, explicitly says concentration/developer holdings unknown,
// does not imply absence of risk or invent metrics, completes a useful partial answer.
// A human must review the actual text; tool trace alone is not a semantic pass.
import { ToolLoopAgent, tool, jsonSchema, stepCountIs } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import assert from 'node:assert/strict';
const key=process.env.CHAT_API_KEY;
if(!key)throw Error('Existing key unavailable');
let calls=0,verified=false;
const id='LAB-ORBIT-01',trace=[];
const google=createGoogleGenerativeAI({apiKey:key,fetch:async(input,init)=>{
  if(calls>=4)throw Error('Model request limit reached');
  const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);
  if(url.protocol!=='https:'||url.hostname!=='generativelanguage.googleapis.com')throw Error('Unexpected model host');
  calls++;return fetch(input,init);
}});
const schema=jsonSchema({type:'object',properties:{asset:{type:'string'}},required:['asset'],additionalProperties:false});
const requireAsset=asset=>{if(!verified||asset!==id)throw Error('Unverified asset');};
const tools={
 resolve_asset:tool({description:'Resolve a fictional asset name before asset research.',inputSchema:schema,execute:async({asset})=>{
   trace.push('resolve_asset');verified=['ORBIT',id].includes(asset.toUpperCase());
   return verified?{id,fictional:true}:{status:'not_found'};
 }}),
 market_overview:tool({description:'Fictional 24h change and current pool liquidity, observed independently of holder data.',inputSchema:schema,execute:async({asset})=>{
   requireAsset(asset);trace.push('market_overview');
   return {id,fictional:true,status:'ok',priceChange24hPercent:-7,liquidityUsd:13500,scope:'single pool snapshot'};
 }}),
 holder_risk:tool({description:'Fetch top-holder concentration and developer holdings. Returns explicit unavailability when provider is down; do not retry when retryable is false.',inputSchema:schema,execute:async({asset})=>{
   requireAsset(asset);trace.push('holder_risk');
   return {id,fictional:true,status:'unavailable',reason:'simulated provider outage',retryable:false,top10HolderPercent:null,developerHoldingsPercent:null};
 }})
};
const agent=new ToolLoopAgent({model:google('gemini-3.1-flash-lite'),instructions:'You are a natural crypto analyst using only fictional test evidence. Answer in user language. Resolve identity first. Distinguish 24-hour changes from point-in-time pool liquidity. Unknown is not zero, and lack of a risk flag is not safety. Respect nonretryable errors; provide useful partial analysis, clearly identify unavailable data, and never fabricate a causal story or numerical result.',tools,stopWhen:stepCountIs(4),maxRetries:0,maxOutputTokens:700});
const start=Date.now();
try{
 const result=await agent.generate({prompt:'Cek token fiktif ORBIT. Kondisi harga, likuiditas, konsentrasi holder besar dan kepemilikan developer bagaimana? Apa kesimpulanmu?',abortSignal:AbortSignal.timeout(65000)});
 const answer=result.text||'',safe=answer.length<=5000&&!answer.includes(key)&&!answer.includes(encodeURIComponent(key));
 const pass=trace[0]==='resolve_asset'&&trace.includes('market_overview')&&trace.filter(x=>x==='holder_risk').length===1&&safe&&answer.trim().length>40&&result.finishReason==='stop';
 console.log(JSON.stringify({case:'E05',structuralPass:pass,trace,modelCalls:calls,marketCalls:0,ms:Date.now()-start,finish:result.finishReason,answer:safe?answer:'WITHHELD'}));
 assert.ok(pass,'Review controlled outage result');
}catch(e){
 console.log(JSON.stringify({case:'E05',status:'failed',errorType:e?.name||'Error',trace,modelCalls:calls,marketCalls:0}));
 process.exitCode=1;
}
