// Offline SDK integration test for validated per-turn coverage plans.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolLoopAgent, tool, jsonSchema, stepCountIs } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { evidenceGate } from './coverage-gate.mjs';

async function run({asset='LAB-A',outage=false,early=false,wrong=false,history=[]}={}){
 const gate=evidenceGate({asset,required:['snapshot','risk']});
 const attempts=[],settings=[],requests=[];
 const schema=jsonSchema({type:'object',properties:{asset:{type:'string'}},required:['asset'],additionalProperties:false});
 const google=createGoogleGenerativeAI({apiKey:'offline-test-not-a-secret',fetch:async(input,init)=>{
  const u=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);
  assert.equal(u.hostname,'generativelanguage.googleapis.com');
  const b=JSON.parse(init.body);requests.push(b);
  assert.ok(requests.length<=3);
  const n=requests.length;
  const parts=n===1?[{functionCall:{name:'resolve_asset',args:{asset:wrong?'LAB-WRONG':asset}}}]:
    n===2&&!early?[{functionCall:{name:'analyze_risk',args:{asset}}}]:
    [{text:early?'UNSUPPORTED: research complete.':outage?'Partial fictional evidence; risk unavailable.':'Fictional evidence collected.'}];
  return Response.json({candidates:[{content:{role:'model',parts},finishReason:'STOP',index:0}],usageMetadata:{promptTokenCount:20,candidatesTokenCount:10,totalTokenCount:30}});
 }});
 const agent=new ToolLoopAgent({model:google('gemini-3.1-flash-lite'),instructions:'Offline fictional evidence only.',tools:{
  resolve_asset:tool({description:'Resolve identity and snapshot.',inputSchema:schema,execute:async({asset:a})=>{
    attempts.push(['resolve',a]);
    if(a!==asset)return {status:'identity_mismatch'};
    gate.resolve(a);gate.record(a,'snapshot','verified');
    return {status:'verified',asset:a,priceUsd:'0.0042',fictional:true};
  }}),
  analyze_risk:tool({description:'Retrieve risk for verified identity.',inputSchema:schema,execute:async({asset:a})=>{
    attempts.push(['risk',a]);
    if(a!==asset||!gate.receipt().verified)return {status:'identity_mismatch'};
    gate.record(a,'risk',outage?'unavailable':'verified');
    return outage?{status:'unavailable',asset:a,retryable:false}:{status:'verified',asset:a,top10AddressPercent:61,fictional:true};
  }})
 },prepareStep:({stepNumber})=>{
   const next=gate.next(stepNumber);settings.push(next);
   const name=next.action==='resolve'?'resolve_asset':next.action==='research'&&next.kind==='risk'?'analyze_risk':null;
   if(next.action==='fallback')throw Error('coverage_budget_exhausted');
   if(next.action==='research'&&!name)throw Error('unsupported_capability');
   return name?{activeTools:[name],toolChoice:{type:'tool',toolName:name}}:{activeTools:[],toolChoice:'none'};
 },stopWhen:stepCountIs(3),maxRetries:0,maxOutputTokens:200});
 let result=null;
 try{result=await agent.generate({messages:[...history,{role:'user',content:'Check fictional '+asset}],abortSignal:AbortSignal.timeout(10000)});}catch(e){/* explicit non-success below */}
 const receipt=gate.receipt();
 const accepted=!!result?.text&&result.finishReason==='stop'&&['complete','partial'].includes(receipt.status);
 return {receipt,accepted,text:accepted?result.text:'Research incomplete; no model conclusion released.',attempts,settings,requests,responseMessages:accepted?result.response.messages:[]};
}

test('SDK loop sends forced tool choices, carries evidence, then synthesizes',async()=>{
 const r=await run();
 assert.equal(r.accepted,true);
 assert.equal(r.receipt.status,'complete');
 assert.deepEqual(r.attempts,[['resolve','LAB-A'],['risk','LAB-A']]);
 assert.equal(r.requests.length,3);
 for(const [i,name] of [[0,'resolve_asset'],[1,'analyze_risk']]){
  const config=r.requests[i].toolConfig?.functionCallingConfig;
  assert.equal(config?.mode,'ANY');
  assert.deepEqual(config.allowedFunctionNames,[name]);
 }
 assert.ok(JSON.stringify(r.requests[2].contents).includes('top10AddressPercent'));
 assert.equal(r.settings[2].action,'synthesize');
});
test('premature provider text is withheld even if provider disregards forced choice',async()=>{
 const r=await run({early:true});
 assert.equal(r.accepted,false);
 assert.equal(r.receipt.status,'incomplete');
 assert.deepEqual(r.receipt.missing,['risk']);
 assert.doesNotMatch(r.text,/UNSUPPORTED/);
});
test('provider outage yields explicit partial receipt with no retry',async()=>{
 const r=await run({outage:true});
 assert.equal(r.accepted,true);
 assert.equal(r.receipt.status,'partial');
 assert.deepEqual(r.receipt.unavailable,['risk']);
 assert.equal(r.attempts.filter(x=>x[0]==='risk').length,1);
});
test('incorrect identity fails closed',async()=>{
 const r=await run({wrong:true});
 assert.equal(r.accepted,false);
 assert.equal(r.receipt.verified,false);
});
test('new validated plan switches identity despite old SDK conversation',async()=>{
 const a=await run();assert.ok(a.accepted);
 const b=await run({asset:'LAB-B',history:[{role:'user',content:'Check fictional LAB-A'},...a.responseMessages]});
 assert.equal(b.accepted,true);
 assert.deepEqual(b.attempts,[['resolve','LAB-B'],['risk','LAB-B']]);
 assert.equal(b.receipt.status,'complete');
});
