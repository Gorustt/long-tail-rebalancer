// Bounded evidence capabilities for conversational Ask. No provider URL comes from the model.
export const evidenceKinds=['snapshot','spot','history','risk','flow','exit_sample'];
const windows={
  snapshot:['none'],spot:['none'],history:['7d','30d'],risk:['none'],
  flow:['1h','24h'],exit_sample:['none']
};
export function evidenceRequests(intent,window,requested) {
  // Missing requests are supported for deterministic/older planner callers only.
  const w=window||'none';
  const spot={kind:'spot',window:'none'},snapshot={kind:'snapshot',window:'none'};
  const risk={kind:'risk',window:'none'}, flow={kind:'flow',window:['1h','24h'].includes(w)?w:'24h'};
  let fallback;
  if(intent==='entry') fallback=[snapshot,risk,flow];
  else if(intent==='overview') fallback=[snapshot];
  else if(intent==='risk') fallback=[risk];
  else if(intent==='movement') fallback=[{kind:'flow',window:w==='none'?'24h':w}];
  else if(intent==='exit') fallback=[{kind:'exit_sample',window:w}];
  else if(intent==='price'||intent==='compare') fallback=w==='none'?[spot]:['7d','30d'].includes(w)?[{kind:'history',window:w}]:[{kind:'flow',window:w}];
  else return null;
  const raw=requested===undefined?fallback:requested;
  if(!Array.isArray(raw)||raw.length<1||raw.length>4)return null;
  const normalized=[],seen=new Set();
  for(const item of raw){
    if(!item||!evidenceKinds.includes(item.kind)||!windows[item.kind].includes(item.window))return null;
    if(Object.keys(item).some(k=>!['kind','window'].includes(k)))return null;
    const key=item.kind+':'+item.window;
    if(seen.has(key))continue;
    seen.add(key); normalized.push({kind:item.kind,window:item.window});
  }
  return normalized;
}

export function memoizeRead(read,maxReads=12){
  const memo=new Map();
  return (path,params={},internal=false)=>{
    const key=JSON.stringify([path,Object.entries(params).sort(([a],[b])=>a.localeCompare(b)),Boolean(internal)]);
    if(memo.has(key))return memo.get(key);
    if(memo.size>=maxReads)return Promise.reject(Error('research_budget_exhausted'));
    const result=Promise.resolve().then(()=>read(path,params,internal));
    memo.set(key,result);
    return result;
  };
}

const mapped={snapshot:'overview',spot:'price',history:'price',risk:'risk',flow:'movement',exit_sample:'exit'};
export async function collectEvidence(plan,entities,question,research){
  const requests=plan.requests;
  if(!Array.isArray(requests)||!requests.length||requests.length>4||entities.length<1||entities.length>2)throw Error('invalid_research_plan');
  // Independent jobs run concurrently; Promise.all preserves deterministic fact order.
  const jobs=entities.flatMap(entity=>requests.map(async request=>{
    const scope=entity.mint?'Solana DEX':'global CoinGecko listing';
    const asset=entity.name||entity.id;
    const label=asset+' ('+scope+')';
    try{
      const intent=request.kind==='risk'&&plan.intent==='entry'?'entry':mapped[request.kind];
      const record=await research({...plan,intent,window:request.window==='none'?null:request.window,subjects:[entity.mint||'cg:'+entity.id]},[entity],question);
      const facts=(record?.facts||[]).filter(f=>f?.text&&f?.source?.url&&f?.source?.retrievedAt).map(f=>({
        ...f,text:label+': '+f.text,asset:{id:entity.id,mint:entity.mint||null,name:asset,scope},capability:request.kind,window:request.window
      }));
      const gaps=(record?.gaps||[]).map(g=>label+' / '+request.kind+': '+g);
      if(!facts.length&&!gaps.length)gaps.push(label+' / '+request.kind+': no verified evidence');
      return {facts,gaps,lead:record?.lead,followups:record?.followups};
    }catch{
      return {facts:[],gaps:[label+' / '+request.kind+': data unavailable']};
    }
  }));
  const records=await Promise.all(jobs);
  const facts=records.flatMap(r=>r.facts);
  const gaps=[...new Set(records.flatMap(r=>r.gaps))];
  const names=entities.map(e=>e.name||e.id).join(' and ');
  // No single-asset lead or follow-up chips may misrepresent a multi-asset comparison.
  const single=entities.length===1;
  return {facts,gaps,lead:single&&requests.length===1?records[0].lead:single?names+' — research evidence':undefined,
    followups:single&&plan.intent==='overview'?records.find(r=>Array.isArray(r.followups))?.followups:undefined};
}
