import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker/guardian-api.mjs';
import { canonicalRef } from './worker/ask-conversation.mjs';

const A='5UUH9RTDiSpq6HKS6bp4NdU9PNJpXRXuiw6ShBTBhgH2';
const B='7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr';
const SOL='So11111111111111111111111111111111111111112';
const POOL='3WY9N19nTtPSqrbWTeaFn2HfJ9MfdyLRSrRvy97GnDgY';
for(const id of [A,B,SOL,POOL]) assert.ok(canonicalRef(id),'Invalid fixture identifier: '+id);
const nameFor=m=>m===A?'Fixture Alpha':'Fixture Beta';
const allow={limit:async()=>({success:true})};
const env={ASK_V2_PREVIEW:'1',COINGECKO_API_KEY:'fixture-key',COINGECKO_TIER:'pro',CHAT_API_KEY:'fixture-key',CHAT_DAILY_LIMIT:'300',CHAT_LIMITER:allow,CG_LIMITER:allow};
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const plan=(reference,intent,subjects=[],contextRefs=[],window='none')=>({reference,intent,subjects,contextRefs,window});
let nextPlan,mode='ok',lastPlanInput,answerCalls=0,marketReads=[];
const original=globalThis.fetch;
globalThis.fetch=async(input,options)=>{
  const u=new URL(input),path=u.pathname.replace(/^\/api\/v3/,'');
  if(path.endsWith('/chat/completions')){
    const b=JSON.parse(options.body),type=b.response_format?.json_schema?.name;
    const payload=JSON.parse(b.messages.at(-1).content);
    if(type==='ask_conversation_plan'){
      lastPlanInput=payload;
      if(mode==='planner-down')return json({},429);
      return json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(nextPlan)}}]});
    }
    assert.equal(type,'ask_answer');
    answerCalls++;
    if(mode==='answer-down')return json({},429);
    const paragraphs=mode==='invent-number'?[{text:'99,999,999 sells.',refs:[1]}]:
      payload.evidence.length?[{text:payload.evidence[0].text,refs:[1]}]:
      [{text:'Slippage is the difference between the expected and actual execution price.',refs:[]}];
    return json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({paragraphs})}}]});
  }
  assert.ok(u.hostname.endsWith('coingecko.com'),'unexpected provider '+u.hostname);
  marketReads.push(path);
  if(path==='/key')return json({});
  if(path==='/coins/list')return json([
    {id:'fixture-alpha',name:'Fixture Alpha',symbol:'ALPHA',platforms:{solana:A}},
    {id:'fixture-beta',name:'Fixture Beta',symbol:'BETA',platforms:{solana:B}},
    {id:'duplicate-alpha',name:'Duplicate',symbol:'DUP',platforms:{solana:A}},
    {id:'duplicate-beta',name:'Duplicate',symbol:'DUP',platforms:{solana:B}}
  ]);
  const token=path.match(/\/tokens\/([^/]+)(?:\/(info|pools))?$/);
  if(token){
    const [,mint,kind]=token;
    if(![A,B].includes(mint))return json({},404);
    if(mode==='market-down')return json({},503);
    if(kind==='info')return json({data:{id:'solana_'+mint,type:'token',attributes:{address:mint,mint_authority:false,freeze_authority:true,is_honeypot:false,holders:{distribution_percentage:{top_10:36}}}}});
    if(kind==='pools')return json({data:[{type:'pool',id:'solana_'+POOL,attributes:{address:POOL,pool_created_at:'2020-01-01T00:00:00Z',reserve_in_usd:'100000',volume_usd:{h24:'80000',h1:'4000'},price_change_percentage:{h24:'-13.5',h1:'-2.5'}},relationships:{base_token:{data:{id:'solana_'+mint}},quote_token:{data:{id:'solana_'+SOL}}}}]});
    return json({data:{id:'solana_'+mint,type:'token',attributes:{address:mint,name:nameFor(mint),price_usd:mint===A?'0.01':'0.02',market_cap_usd:'1000000',volume_usd:{h24:'80000'},total_reserve_in_usd:'100000'}}});
  }
  if(path.endsWith('/trades'))return json({data:[{type:'trade',id:'fixture-sell',attributes:{tx_hash:'A'.repeat(64),block_timestamp:new Date(Date.now()-60000).toISOString(),volume_in_usd:'1200',from_token_address:A,to_token_address:SOL}},{type:'trade',id:'fixture-buy',attributes:{tx_hash:'B'.repeat(64),block_timestamp:new Date(Date.now()-120000).toISOString(),volume_in_usd:'400',from_token_address:SOL,to_token_address:A}}]});
  throw Error('Unexpected fixture: '+path);
};
test.after(()=>{globalThis.fetch=original;});
let state={assets:[],history:[]};
async function turn(question,draft,{keep=true}={}){
  nextPlan=draft;
  const res=await worker.fetch(new Request('https://preview.invalid/api/ask-v3',{method:'POST',body:JSON.stringify({question,context:state})}),env);
  assert.equal(res.status,200);
  const b=await res.json();
  assert.equal(typeof b.answer,'string',JSON.stringify(b));
  if(keep){
    const assets=b.contextAction==='set'?b.receipt.entities.map(e=>e.mint||'cg:'+e.id):b.contextAction==='retain'?state.assets:[];
    state={assets,history:state.history.concat([{role:'user',content:question},{role:'assistant',content:b.answer}]).slice(-6)};
  }
  return b;
}
test('multi-turn: selected token, unseen follow-up, switch, general question, failure and grounding',async()=>{
  let b=await turn('Check '+A,plan('explicit','overview',[A]));
  assert.equal(b.answerMode,'grounded-ai');
  assert.deepEqual(state.assets,[A]);
  assert.match(b.answer,/\[F1\]/);
  b=await turn('Bagaimana tekanan jualnya?',plan('active','movement',[],[A],'24h'));
  assert.equal(b.intent,'movement');
  assert.equal(b.receipt.entities[0].mint,A);
  assert.equal(b.answerMode,'grounded-ai');
  assert.ok(b.evidence.some(f=>f.source.endpoint.endsWith('/trades')&&f.text.includes('1,200')));
  assert.equal(lastPlanInput.currentQuestion,'Bagaimana tekanan jualnya?');
  assert.deepEqual(lastPlanInput.verifiedAssetReferences,[A]);
  assert.ok(lastPlanInput.conversation.some(m=>m.role==='assistant'));
  b=await turn('pantas ga kalau gue masuk?',plan('active','entry',[],[A]));
  assert.equal(b.intent,'entry');
  assert.equal(b.receipt.entities[0].mint,A);
  assert.ok(b.evidence.some(f=>f.text.includes('dibekukan')));
  b=await turn('Now check '+B,plan('explicit','overview',[B]));
  assert.equal(b.receipt.entities[0].mint,B);
  assert.deepEqual(state.assets,[B]);
  b=await turn('Apa itu slippage?',plan('general','overview'));
  assert.equal(b.answerMode,'general-ai');
  assert.deepEqual(state.assets,[B]);
  mode='planner-down';
  b=await turn('Dan risikonya?',null);
  assert.equal(b.status,'context_unavailable');
  assert.deepEqual(state.assets,[B]);
  mode='invent-number';
  b=await turn('what is its price?',plan('active','price',[],[B]));
  assert.equal(b.answerMode,'evidence-fallback');
  assert.doesNotMatch(b.answer,/99,999,999/);
  mode='answer-down';
  b=await turn('any further risks?',plan('active','risk',[],[B]));
  assert.equal(b.answerMode,'evidence-fallback');
  assert.equal(b.receipt.entities[0].mint,B);
  mode='ok';
  const count=answerCalls;
  b=await turn('check the price',plan('active','price',[],['cg:unverified']),{keep:false});
  assert.equal(b.status,'clarify');
  assert.equal(answerCalls,count);
  b=await turn('Check Duplicate',plan('explicit','overview',['Duplicate']));
  assert.equal(b.status,'ambiguous');
  assert.equal(b.candidates.length,2);
  b=await turn('Check '+A,plan('explicit','overview',[A]));
  assert.deepEqual(state.assets,[A]);
  assert.equal(b.answerMode,'grounded-ai');
});
test('preview remains gated when disabled',async()=>{
  const r=await worker.fetch(new Request('https://preview.invalid/api/ask-v3',{method:'POST',body:'{}'}),{});
  assert.equal(r.status,404);
});
