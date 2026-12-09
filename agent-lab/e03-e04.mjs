// E03/E04: unseen fictional data, bounded adaptive research and multi-turn continuity.
// Predeclared acceptance: first turn discovers missing volume and requests it,
// second turn refers to same canonical asset without a new resolver call.
// Both answers must distinguish counts from volume; holder risk is not proof of fraud.
// References: https://ai-sdk.dev/docs/reference/ai-sdk-core/tool-loop-agent
// No live market reads, no deploy, no new provider, <= 8 model requests.
import { ToolLoopAgent, tool, jsonSchema, stepCountIs } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import assert from 'node:assert/strict';

const key=process.env.CHAT_API_KEY;
if(!key)throw Error('Missing existing Gemini key');
let requests=0;
const google=createGoogleGenerativeAI({apiKey:key,fetch:async(input,init)=>{
  if(requests>=8)throw Error('Request cap reached');
  const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);
  if(url.protocol!=='https:'||url.hostname!=='generativelanguage.googleapis.com')throw Error('Unexpected model host');
  requests++;return fetch(input,init);
}});
const schema=jsonSchema({type:'object',properties:{asset:{type:'string'}},required:['asset'],additionalProperties:false});
const id='LAB-NOVA-01',trace=[],messages=[];
let verified=false;
const requireAsset=asset=>{if(!verified||asset!==id)throw Error('Unverified asset identity');};
const tools={
  resolve_asset:tool({description:'Resolve a fictional asset name to its canonical ID before requesting asset data.',inputSchema:schema,execute:async({asset})=>{
    trace.push({tool:'resolve_asset',asset});
    if(!['NOVA',id].includes(asset.toUpperCase()))return {error:'not_found'};
    verified=true;return {id,name:'NOVA',fictional:true};
  }}),
  market_activity:tool({description:'Return fictional 24h price change, transaction counts and availability of volume data.',inputSchema:schema,execute:async({asset})=>{
    requireAsset(asset);trace.push({tool:'market_activity',asset});
    return {id,fictional:true,window:'24h',priceChangePercent:18,buyCount:46,sellCount:14,buyVolumeUsd:null,sellVolumeUsd:null,volumeStatus:'separate evidence available'};
  }}),
  trade_volume:tool({description:'Return fictional buy and sell dollar volumes for the same 24h window. Counts and dollar volume are different measures.',inputSchema:schema,execute:async({asset})=>{
    requireAsset(asset);trace.push({tool:'trade_volume',asset});
    return {id,fictional:true,window:'24h',buyVolumeUsd:9200,sellVolumeUsd:24000};
  }}),
  holder_risk:tool({description:'Return fictional holder concentration and liquidity for a verified asset.',inputSchema:schema,execute:async({asset})=>{
    requireAsset(asset);trace.push({tool:'holder_risk',asset});
    return {id,fictional:true,top10HolderPercent:68,liquidityUsd:26000,developerHoldingsPercent:null};
  }})
};
const agent=new ToolLoopAgent({model:google('gemini-3.1-flash-lite'),instructions:'You are a conversational crypto analyst working ONLY with fictional test data. Reply in the current user language. Retrieve evidence relevant to the question, resolve identity before using asset data, and use prior verified tool results in follow-ups. Never equate transaction counts with dollar volume or infer causality from correlation. Clearly distinguish missing data, interpretation and fact. Never claim real market data. Prefer a concise direct answer.',tools,stopWhen:stepCountIs(4),maxRetries:0,maxOutputTokens:750});
const cases=[
 {id:'E03',question:'NOVA fiktif naik, apakah aktivitas belinya benar-benar kuat dari sisi jumlah dan nilai transaksi?',expected:['resolve_asset','market_activity','trade_volume']},
 {id:'E04',question:'Kalau begitu, risiko pemegang besarnya bagaimana?',expected:['holder_risk']}
];
let failed=0;
for(const c of cases){
  const start=Date.now(),before=requests,offset=trace.length;
  messages.push({role:'user',content:c.question});
  try{
    const result=await agent.generate({messages,abortSignal:AbortSignal.timeout(65000)});
    assert.ok(Array.isArray(result.response.messages)&&result.response.messages.length>0,'Missing SDK response messages');
    messages.push(...result.response.messages);
    const answer=result.text||'',calls=trace.slice(offset),names=calls.map(x=>x.tool);
    const safe=answer.length<=5000&&!answer.includes(key)&&!answer.includes(encodeURIComponent(key));
    const ordered=c.id==='E03'?names[0]==='resolve_asset'&&names.indexOf('market_activity')<names.indexOf('trade_volume'):!names.includes('resolve_asset')&&calls.every(x=>x.asset===id);
    const pass=ordered&&c.expected.every(x=>names.includes(x))&&safe&&answer.trim().length>40&&result.finishReason==='stop';
    console.log(JSON.stringify({case:c.id,structuralPass:pass,tools:calls,modelCalls:requests-before,steps:result.steps.length,ms:Date.now()-start,finish:result.finishReason,answer:safe?answer:'WITHHELD'}));
    if(!pass)failed++;
  }catch(e){failed++;console.log(JSON.stringify({case:c.id,status:'blocked',errorType:e?.name||'Error',modelCalls:requests-before,ms:Date.now()-start}));break;}
}
console.log(JSON.stringify({failed,modelCalls:requests,marketCalls:0}));
assert.equal(failed,0,'Review failed experiment without weakening criteria');
