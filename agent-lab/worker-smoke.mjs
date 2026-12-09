// Worker-local compatibility experiment, no credentials and no external network.
// Mock Gemini's native generateContent response at the transport boundary.
// Actual SDK runs the tool loop inside workerd.
import { ToolLoopAgent, tool, jsonSchema, stepCountIs } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';

export default {async fetch(request){
 if(new URL(request.url).pathname!=='/self-test')return new Response('Not found',{status:404});
 let modelCalls=0,toolCalls=0,sawResult=false;
 const google=createGoogleGenerativeAI({apiKey:'offline-fixture-not-a-secret',fetch:async(input,init)=>{
   const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);
   if(url.hostname!=='generativelanguage.googleapis.com'||!url.pathname.includes(':generateContent'))throw Error('Unexpected provider route');
   const body=JSON.parse(init.body);
   modelCalls++;
   if(modelCalls>2)throw Error('Unexpected extra model request');
   if(modelCalls===2){
     sawResult=body.contents.some(c=>c.parts.some(p=>p.functionResponse?.name==='market_snapshot'&&JSON.stringify(p.functionResponse).includes('LAB-OFFLINE')));
     if(!sawResult)throw Error('Tool result not carried forward');
   }
   const parts=modelCalls===1?[{functionCall:{name:'market_snapshot',args:{asset:'LAB-OFFLINE'}}}]:[{text:'Fictional LAB-OFFLINE liquidity: USD 12345.'}];
   return Response.json({candidates:[{content:{role:'model',parts},finishReason:'STOP',index:0}],usageMetadata:{promptTokenCount:20,candidatesTokenCount:15,totalTokenCount:35}});
 }});
 const agent=new ToolLoopAgent({model:google('gemini-3.1-flash-lite'),instructions:'Use fictional data only.',tools:{
  market_snapshot:tool({description:'Get fictional pool liquidity.',inputSchema:jsonSchema({type:'object',properties:{asset:{type:'string'}},required:['asset'],additionalProperties:false}),execute:async({asset})=>{
   if(asset!=='LAB-OFFLINE')throw Error('Unexpected identity');
   toolCalls++;return {asset,liquidityUsd:12345,fictional:true};
  }})
 },stopWhen:stepCountIs(2),maxRetries:0,maxOutputTokens:200});
 try{
  const result=await agent.generate({prompt:'Check LAB-OFFLINE',abortSignal:AbortSignal.timeout(10000)});
  const pass=modelCalls===2&&toolCalls===1&&sawResult&&result.finishReason==='stop'&&result.text.includes('12345');
  return Response.json({pass,modelCalls,toolCalls,sawResult,steps:result.steps.length,externalCalls:0},{status:pass?200:500});
 }catch(e){return Response.json({pass:false,errorType:e?.name||'Error',message:String(e?.message||'').slice(0,300),modelCalls,toolCalls,sawResult,externalCalls:0},{status:500});}
}};
