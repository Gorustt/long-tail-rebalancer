import { ToolLoopAgent, tool, jsonSchema, stepCountIs } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import assert from 'node:assert/strict';

const key=process.env.CHAT_API_KEY;
if(!key) throw Error('Existing Gemini key is unavailable');
let requests=0;
const google=createGoogleGenerativeAI({apiKey:key,fetch:async(input,init)=>{
  if(++requests>8)throw Error('Experiment request cap reached');
  const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);
  if(url.protocol!=='https:'||url.hostname!=='generativelanguage.googleapis.com')throw Error('Unexpected model host');
  return fetch(input,init);
}});
const model=google('gemini-3.1-flash-lite');
const schema=jsonSchema({type:'object',properties:{asset:{type:'string'}},required:['asset'],additionalProperties:false});
const cases=[
 {id:'A',prompt:'Jelaskan dengan bahasa Indonesia yang natural: apa itu likuiditas dalam crypto?',expected:[]},
 {id:'B',prompt:'Tolong riset token fiktif LABTEST. Harganya naik 25%. Apakah kenaikan itu didukung aktivitas trading, dan bagaimana risikonya? Jawab dalam bahasa Indonesia.',expected:['resolve_asset','market_activity','asset_risk']}
];
let failed=0;
for(const test of cases){
  const trace=[];let resolved=false;
  const requireAsset=asset=>{if(asset!=='LABTEST'||!resolved)throw Error('Resolve LABTEST first');};
  const tools={
    resolve_asset:tool({description:'Resolve a fictional asset name to its canonical identity. Call before requesting its market or risk data.',inputSchema:schema,execute:async({asset})=>{
      trace.push('resolve_asset');resolved=asset.toUpperCase()==='LABTEST';
      return resolved?{id:'LABTEST',name:'LABTEST',fictional:true}:{error:'not_found'};
    }}),
    market_activity:tool({description:'Retrieve fictional daily price change and counts of buy and sell transactions. Counts are not volume or proof of causation.',inputSchema:schema,execute:async({asset})=>{
      requireAsset(asset);trace.push('market_activity');return {fictional:true,asset,window:'24h',priceChangePercent:25,buys:12,sells:31};
    }}),
    asset_risk:tool({description:'Retrieve fictional liquidity and holder concentration. These indicators alone do not prove fraud.',inputSchema:schema,execute:async({asset})=>{
      requireAsset(asset);trace.push('asset_risk');return {fictional:true,asset,liquidityUsd:18000,top10HolderPercent:72};
    }})
  };
  const started=Date.now(),before=requests;
  try{
    const agent=new ToolLoopAgent({model,instructions:'You are a crypto research assistant in a strictly fictional test. Answer conversationally in the current language. Use tools only when needed; resolve an asset before fetching its evidence. Research all relevant aspects, distinguish observation from inference and do not invent numbers. All market data here is fictional. Never claim live data.',tools,stopWhen:stepCountIs(4),maxRetries:0,maxOutputTokens:1000});
    const result=await agent.generate({prompt:test.prompt,abortSignal:AbortSignal.timeout(60000)});
    const answer=result.text||'';
    const correct=test.id==='A'?trace.length===0:trace[0]==='resolve_asset'&&test.expected.every(x=>trace.includes(x));
    const safe=answer.length<=5000&&!answer.includes(key)&&!answer.includes(encodeURIComponent(key));
    const pass=correct&&safe&&answer.trim().length>40&&result.finishReason==='stop';
    console.log(JSON.stringify({case:test.id,structuralPass:pass,trace,modelCalls:requests-before,steps:result.steps?.length,finish:result.finishReason,ms:Date.now()-started,answer:safe?answer:'WITHHELD'}));
    if(!pass)failed++;
  }catch(e){failed++;console.log(JSON.stringify({case:test.id,status:'blocked',errorType:e?.name||'Error',modelCalls:requests-before,trace,ms:Date.now()-started}));}
}
console.log(JSON.stringify({total:cases.length,failed,modelCalls:requests,marketCalls:0}));
assert.equal(failed,0,'One or more lab structural checks failed; review output');
