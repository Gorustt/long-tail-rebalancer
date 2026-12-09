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
const plan=(reference,intent,subjects=[],contextRefs=[],window='none',requests)=>({reference,intent,subjects,contextRefs,window,...(requests===undefined?{}:{requests})});
let transientFailures=0,plannerFailures=0,lastAnswerTokenLimit;
let nextPlan,mode='ok',lastPlanInput,lastAnswerInput,answerCalls=0,marketReads=[],deepDraft={requests:[]},deepCalls=0,lastDeepInput;
const original=globalThis.fetch;
globalThis.fetch=async(input,options)=>{
  const u=new URL(input),path=u.pathname.replace(/^\/api\/v3/,'');
  if(path.endsWith('/chat/completions')){
    const b=JSON.parse(options.body),type=b.response_format?.json_schema?.name;
    const payload=JSON.parse(b.messages.at(-1).content);
    if(type==='ask_conversation_plan'){
      lastPlanInput=payload;
      if(mode==='planner-down')return json({},429);
      if(['planner-transient','both-transient'].includes(mode)&&plannerFailures-->0)throw Error('fixture transient planner failure');
      return json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(nextPlan)}}]});
    }
    if(type==='ask_deep_plan'){
      deepCalls++;lastDeepInput=payload;
      if(mode==='deep-down')return json({},429);
      return json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(deepDraft)}}]});
    }
    assert.equal(type,'ask_answer');
    answerCalls++;
    lastAnswerInput=payload;
    if(mode==='answer-down')return json({},429);
    if(['answer-network-error','both-transient'].includes(mode))throw Error('fixture request failed');
    lastAnswerTokenLimit=b.max_tokens;
    if(mode==='general-transient'&&transientFailures-->0)throw Error('fixture transient network failure');
    if(mode==='answer-invalid-json')return json({choices:[{finish_reason:'stop',message:{content:'{invalid'}}]});
    if(mode==='answer-truncated')return json({choices:[{finish_reason:'length',message:{content:'{}'}}]});
    // Mock successful synthesis covers every asset/capability/window group.
    // Separate negative mode deliberately omits groups to test the guard.
    const groups=new Map();
    for(const f of payload.evidence){
      const key=JSON.stringify([f.asset?.mint||f.asset?.id,f.capability,f.window]);
      if(!groups.has(key))groups.set(key,f);
    }
    const selected=[...groups.values()];
    const complete=[];
    for(let i=0;i<selected.length;i+=2){
      const pair=selected.slice(i,i+2);
      complete.push({text:pair.map(f=>f.text).join(' '),refs:pair.map(f=>f.id)});
    }
    const paragraphs=mode==='invent-number'?[{text:'99,999,999 sells.',refs:[1]}]:
      mode==='omit-groups'?[{text:payload.evidence[0].text,refs:[1]}]:
      payload.evidence.length?complete:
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
  if(path.endsWith('/trades')&&mode==='flow-down')return json({},503);
  if(path.endsWith('/trades'))return json({data:[{type:'trade',id:'fixture-sell',attributes:{tx_hash:'A'.repeat(64),block_timestamp:new Date(Date.now()-60000).toISOString(),volume_in_usd:'1200',from_token_address:A,to_token_address:SOL}},{type:'trade',id:'fixture-buy',attributes:{tx_hash:'B'.repeat(64),block_timestamp:new Date(Date.now()-120000).toISOString(),volume_in_usd:'400',from_token_address:SOL,to_token_address:A}}]});
  throw Error('Unexpected fixture: '+path);
};
test.after(()=>{globalThis.fetch=original;});
let state={assets:[],history:[]};
async function turn(question,draft,{keep=true,researchMode}={}){
  nextPlan=draft;
  const res=await worker.fetch(new Request('https://preview.invalid/api/ask-v3',{method:'POST',body:JSON.stringify({question,context:state,researchMode})}),env);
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

test('explicit multi-tool plan combines snapshot, risk and flow; deduplicates provider reads',async()=>{
  mode='ok';state={assets:[A],history:[]};marketReads=[];
  const requested=[{kind:'snapshot',window:'none'},{kind:'risk',window:'none'},{kind:'flow',window:'24h'}];
  const b=await turn('Harga, holder dan tekanan jualnya gimana?',plan('active','overview',[],[A],'none',requested));
  assert.equal(b.answerMode,'grounded-ai',JSON.stringify(b));
  assert.deepEqual(new Set(b.evidence.map(f=>f.capability)),new Set(['snapshot','risk','flow']));
  assert.ok(b.evidence.every(f=>f.asset.mint===A&&f.asset.scope==='Solana DEX'));
  assert.deepEqual(lastAnswerInput.plan.requests,requested);
  assert.ok(lastAnswerInput.evidence.some(f=>f.capability==='flow'&&f.asset.mint===A));
  for(const endpoint of ['/tokens/'+A,'/tokens/'+A+'/pools','/tokens/'+A+'/info','/pools/'+POOL+'/trades']){
    assert.equal(marketReads.filter(p=>p.endsWith(endpoint)).length,1,endpoint);
  }
});
test('failed capability keeps successful evidence, missing data, and active token',async()=>{
  mode='flow-down';state={assets:[A],history:[]};
  const b=await turn('Cek harga dan tekanan jualnya',plan('active','overview',[],[A],'24h',[{kind:'snapshot',window:'none'},{kind:'flow',window:'24h'}]));
  assert.equal(b.status,'partial',JSON.stringify(b));
  assert.ok(b.evidence.some(f=>f.capability==='snapshot'));
  assert.ok(b.gaps.some(g=>g.includes('flow')&&g.includes('aktivitas perdagangan')));
  assert.deepEqual(state.assets,[A]);
  assert.equal(b.evidence.filter(f=>f.source.endpoint.endsWith('/trades')).length,0);
  mode='ok';
});
test('multi-asset comparison attaches each fact to the correct asset',async()=>{
  state={assets:[A],history:[]};
  const b=await turn('Bandingkan dengan '+B,plan('mixed','compare',[B],[A],'none',[{kind:'snapshot',window:'none'},{kind:'risk',window:'none'}]));
  assert.equal(b.answerMode,'grounded-ai',JSON.stringify(b));
  assert.deepEqual(state.assets,[A,B]);
  for(const mint of [A,B]){
    const facts=b.evidence.filter(f=>f.asset.mint===mint);
    assert.deepEqual(new Set(facts.map(f=>f.capability)),new Set(['snapshot','risk']));
    assert.ok(facts.every(f=>f.text.startsWith(nameFor(mint)+' (Solana DEX): ')));
    assert.ok(facts.some(f=>f.capability==='snapshot'&&f.text.includes(mint===A?'0.01':'0.02')));
  }
  assert.equal(b.followups,undefined);
});
test('malformed tool plan never reaches CoinGecko',async()=>{
  state={assets:[A],history:[]};marketReads=[];
  const count=answerCalls;
  for(const requests of [[{kind:'flow',window:'30d'}],[{kind:'raw_http',window:'none'}],[{kind:'spot',window:'none',url:'https://untrusted.invalid'}],[]]){
    const b=await turn('Cek datanya',plan('active','overview',[],[A],'none',requests),{keep:false});
    assert.equal(b.status,'clarify',JSON.stringify(b));
  }
  assert.equal(marketReads.length,0);
  assert.equal(answerCalls,count);
});

test('incomplete synthesis falls back without dropping risk and flow evidence',async()=>{
  state={assets:[A],history:[]};mode='omit-groups';
  const b=await turn('Layak masuk? Cek harga, holder dan arus jual beli.',plan('active','entry',[],[A],'none',[{kind:'snapshot',window:'none'},{kind:'risk',window:'none'},{kind:'flow',window:'24h'}]));
  assert.equal(b.answerMode,'evidence-fallback');
  assert.ok(b.answer.includes('dibekukan'));
  assert.ok(b.answer.includes('1,200'));
  assert.deepEqual(state.assets,[A]);
  mode='ok';
});
test('incomplete comparison cannot hide the second asset',async()=>{
  state={assets:[A],history:[]};mode='omit-groups';
  const b=await turn('Compare with '+B,plan('mixed','compare',[B],[A],'none',[{kind:'snapshot',window:'none'}]));
  assert.equal(b.answerMode,'evidence-fallback');
  assert.ok(b.answer.includes('Fixture Alpha')&&b.answer.includes('Fixture Beta'));
  assert.deepEqual(state.assets,[A,B]);
  mode='ok';
});

test('V3 diagnostics distinguish model failures while keeping verified evidence and context',async()=>{
  state={assets:[A],history:[]};
  const checks=[['answer-down','http_error'],['answer-network-error','request_error'],['answer-invalid-json','invalid_json'],['answer-truncated','incomplete'],['invent-number','validation_rejected']];
  for(const [fixture,expected] of checks){
    mode=fixture;
    const b=await turn('What is its price?',plan('active','price',[],[A]));
    assert.equal(b.answerMode,'evidence-fallback',JSON.stringify(b));
    assert.deepEqual(state.assets,[A]);
    assert.ok(b.evidence.length>0);
    assert.equal(b.modelDiagnostics.length,2);
    assert.deepEqual(b.modelDiagnostics.map(x=>x.phase),['planner','synthesis']);
    assert.equal(b.modelDiagnostics[0].status,'received');
    assert.equal(b.modelDiagnostics[1].status,expected,JSON.stringify(b.modelDiagnostics));
    assert.ok(b.modelDiagnostics.every(x=>Number.isFinite(x.ms)&&x.ms>=0));
    if(fixture==='answer-down')assert.equal(b.modelDiagnostics[1].httpStatus,429);
    if(fixture==='invent-number'){
      assert.equal(b.modelDiagnostics[1].reason,'unsupported_numeric_literal');
      assert.equal(b.modelDiagnostics[1].paragraph,1);
      assert.equal(b.modelDiagnostics[1].count,1);
      assert.doesNotMatch(JSON.stringify(b.modelDiagnostics),/99,999,999/);
    }
    assert.doesNotMatch(JSON.stringify(b.modelDiagnostics),/fixture-key|fixture request failed/);
  }
  mode='planner-down';
  const b=await turn('What about its holders?',null);
  assert.equal(b.status,'context_unavailable');
  assert.deepEqual(state.assets,[A]);
  assert.equal(b.modelDiagnostics[0].status,'http_error');
  assert.equal(b.modelDiagnostics.length,1);
  mode='ok';
});

const snap={kind:'snapshot',window:'none'};
const risk={kind:'risk',window:'none'};
const flow={kind:'flow',window:'24h'};
const baseDeepPlan=()=>plan('active','overview',[],[A],'none',[snap]);
test('deep research reads initial evidence before expanding verified capabilities',async()=>{
  state={assets:[A],history:[]};mode='ok';marketReads=[];deepDraft={requests:[risk,flow]};
  const before=deepCalls;
  const b=await turn('Research its liquidity, risk and recent selling.',baseDeepPlan(),{researchMode:'deep'});
  assert.equal(b.answerMode,'grounded-ai',JSON.stringify(b));
  assert.equal(deepCalls,before+1);
  assert.ok(lastDeepInput.evidence.length>0);
  assert.ok(lastDeepInput.evidence.every(f=>f.capability==='snapshot'&&f.asset.mint===A));
  assert.deepEqual(lastAnswerInput.plan.requests,[snap,risk,flow]);
  assert.deepEqual(new Set(b.evidence.map(f=>f.capability)),new Set(['snapshot','risk','flow']));
  assert.equal(b.researchTrace.status,'additional_evidence_collected');
  assert.equal(b.researchTrace.rounds.length,2);
  assert.deepEqual(b.modelDiagnostics.map(d=>d.phase),['planner','deep_planner','synthesis']);
  assert.deepEqual(state.assets,[A]);
  assert.equal(marketReads.filter(p=>p.endsWith('/tokens/'+A+'/pools')).length,1);
});
test('deep research can stop when initial evidence is sufficient',async()=>{
  state={assets:[A],history:[]};mode='ok';deepDraft={requests:[]};
  const b=await turn('Research this token.',baseDeepPlan(),{researchMode:'deep'});
  assert.equal(b.answerMode,'grounded-ai');
  assert.equal(b.researchTrace.status,'initial_evidence_sufficient');
  assert.equal(b.researchTrace.rounds.length,1);
});
test('deep research rejects invented routes, repeat requests and excess capabilities',async()=>{
  state={assets:[A],history:[]};mode='ok';
  for(const draft of [{requests:[snap]},{requests:[{kind:'raw_http',window:'none'}]},{requests:[{...risk,mint:B}]},{requests:[risk,flow,{kind:'history',window:'7d'}]}]){
    deepDraft=draft;marketReads=[];
    const b=await turn('Research this token.',baseDeepPlan(),{researchMode:'deep'});
    assert.equal(b.researchTrace.status,'additional_plan_unavailable');
    assert.equal(b.modelDiagnostics[1].status,'validation_rejected');
    assert.equal(b.answerMode,'grounded-ai');
    assert.equal(b.researchTrace.rounds.length,1);
    assert.deepEqual(state.assets,[A]);
    assert.ok(b.evidence.every(f=>f.capability==='snapshot'));
    assert.ok(!marketReads.some(p=>p.endsWith('/info')||p.endsWith('/trades')));
  }
});
test('deep planner outage preserves initial verified analysis',async()=>{
  state={assets:[A],history:[]};mode='deep-down';
  const b=await turn('Research this token.',baseDeepPlan(),{researchMode:'deep'});
  assert.equal(b.researchTrace.status,'additional_plan_unavailable');
  assert.equal(b.modelDiagnostics[1].status,'http_error');
  assert.equal(b.answerMode,'grounded-ai');
  assert.ok(b.evidence.length>0);
  assert.deepEqual(state.assets,[A]);
  mode='ok';
});
test('quick chat does not invoke the additional research planner',async()=>{
  state={assets:[A],history:[]};mode='ok';deepDraft={requests:[risk,flow]};
  const before=deepCalls;
  const b=await turn('Research this token.',baseDeepPlan());
  assert.equal(b.answerMode,'grounded-ai');
  assert.equal(deepCalls,before);
  assert.equal(b.researchTrace,undefined);
  assert.equal(b.modelDiagnostics.length,2);
});

test('general conceptual turn retries transient transport failure once without market reads',async()=>{
  state={assets:[A],history:[]};mode='general-transient';transientFailures=1;marketReads=[];
  const before=answerCalls;
  const b=await turn('Apa maksud liquidity pool?',plan('general','overview'));
  assert.equal(b.answerMode,'general-ai');
  assert.equal(answerCalls,before+2);
  assert.equal(lastAnswerTokenLimit,350);
  assert.deepEqual(b.modelDiagnostics.map(d=>[d.phase,d.status]),[['planner','received'],['synthesis','request_error'],['synthesis','received']]);
  assert.deepEqual(state.assets,[A]);
  assert.equal(marketReads.length,0);
  mode='ok';
});
test('general transport retry is bounded and rate limits or invalid output are not retried',async()=>{
  state={assets:[A],history:[]};marketReads=[];
  for(const [fixture,count] of [['general-transient',2],['answer-down',1],['answer-invalid-json',1],['answer-truncated',1]]){
    mode=fixture;transientFailures=5;
    const before=answerCalls;
    const b=await turn('Explain a liquidity pool.',plan('general','overview'));
    assert.equal(b.answerMode,'unavailable');
    assert.equal(answerCalls,before+count);
    assert.deepEqual(state.assets,[A]);
    assert.equal(marketReads.length,0);
  }
  mode='ok';
});

test('quick contextual planning recovers transient transport failure without guessing identity',async()=>{
  state={assets:[A],history:[]};mode='planner-transient';plannerFailures=1;marketReads=[];
  const b=await turn('Bagaimana risiko aset yang tadi?',plan('active','risk',[],[A]));
  assert.equal(b.answerMode,'grounded-ai');
  assert.deepEqual(state.assets,[A]);
  assert.deepEqual(b.modelDiagnostics.map(d=>[d.phase,d.status]),[['planner','request_error'],['planner','received'],['synthesis','received']]);
  assert.ok(b.evidence.every(f=>f.asset.mint===A));
  mode='ok';
});
test('planner recovery is bounded; explicit fallback and deep mode do not retry',async()=>{
  state={assets:[A],history:[]};mode='planner-transient';plannerFailures=5;marketReads=[];
  let b=await turn('How risky is it?',plan('active','risk',[],[A]));
  assert.equal(b.status,'context_unavailable');
  assert.deepEqual(b.modelDiagnostics.map(d=>d.status),['request_error','request_error']);
  assert.deepEqual(state.assets,[A]);assert.equal(marketReads.length,0);
  b=await turn('Check '+B,plan('explicit','overview',[B]));
  assert.equal(b.answerMode,'grounded-ai');
  assert.deepEqual(b.modelDiagnostics.map(d=>d.phase),['planner','synthesis']);
  assert.deepEqual(state.assets,[B]);
  marketReads=[];
  b=await turn('Research it',plan('active','overview',[],[B]),{researchMode:'deep'});
  assert.equal(b.status,'context_unavailable');
  assert.equal(b.modelDiagnostics.length,1);assert.equal(marketReads.length,0);
  mode='ok';
});
test('planner and general synthesis share a single transport recovery per turn',async()=>{
  state={assets:[A],history:[]};mode='both-transient';plannerFailures=1;marketReads=[];
  const b=await turn('Explain impermanent loss',plan('general','overview'));
  assert.equal(b.answerMode,'unavailable');
  assert.deepEqual(b.modelDiagnostics.map(d=>[d.phase,d.status]),[['planner','request_error'],['planner','received'],['synthesis','request_error']]);
  assert.equal(marketReads.length,0);assert.deepEqual(state.assets,[A]);
  mode='ok';
});

test('planner language hint reaches synthesis across language switches without extra market reads',async()=>{
  state={assets:[A],history:[{role:'assistant',content:'Harga aset saat ini.'}]};mode='ok';marketReads=[];
  let b=await turn('Explain liquidity in English',{...plan('general','overview'),answerLanguage:'en'});
  assert.equal(b.answerMode,'general-ai');
  assert.equal(lastAnswerInput.responseLanguage,'en');
  assert.equal(b.modelDiagnostics.at(-1).answerLanguage,'en');
  assert.equal(b.modelDiagnostics.at(-1).languageAudit,'match');
  b=await turn('Sekarang jelaskan dalam bahasa Indonesia',{...plan('general','overview'),answerLanguage:'id'});
  assert.equal(lastAnswerInput.responseLanguage,'id');
  // The fixture deliberately emits English; advisory audit must not invent a translation.
  assert.equal(b.modelDiagnostics.at(-1).languageAudit,'mismatch');
  assert.deepEqual(state.assets,[A]);assert.equal(marketReads.length,0);
  assert.equal(b.modelDiagnostics.length,2);
});
