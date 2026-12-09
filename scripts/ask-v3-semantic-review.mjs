// Only for fixed, synthetic public-asset benchmark turns. Never log raw
// provider payloads, conversation histories, headers, or arbitrary user input.
export function semanticReviewPacket(response, secrets) {
  if(!['grounded-ai','general-ai','evidence-fallback'].includes(response?.answerMode))return null;
  if(!Array.isArray(secrets)||secrets.length!==2||secrets.some(s=>typeof s!=='string'||!s))return null;
  const evidence=response.evidence??[],gaps=response.gaps??[];
  if(!Array.isArray(evidence)||evidence.length>24||!Array.isArray(gaps)||gaps.length>16)return null;
  const safeText=(v,max)=>{
    if(typeof v!=='string'||v.length>max||/[\u0000-\u0008\u000b-\u001f\u007f]/.test(v))throw Error('unsafe text');
    if(/https?:\/\/|(?:bearer\s+\S+)|(?:api[_ -]?key|password|authorization|secret)\s*[:=]/i.test(v))throw Error('unsafe content');
    return v;
  };
  try{
    const facts=evidence.map((f,i)=>{
      const asset=f.asset?.mint||'cg:'+f.asset?.id;
      if(!/^(?:cg:[a-z0-9][a-z0-9-]{0,95}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(asset))throw Error('invalid asset');
      if(!['snapshot','spot','history','risk','flow','exit_sample'].includes(f.capability)||!['none','1h','24h','7d','30d'].includes(f.window))throw Error('invalid group');
      const url=new URL(f.source?.url);
      if(url.protocol!=='https:'||!['www.coingecko.com','www.geckoterminal.com'].includes(url.hostname)||!Number.isFinite(Date.parse(f.source?.retrievedAt)))throw Error('invalid source');
      return {id:i+1,asset,capability:f.capability,window:f.window,text:safeText(f.text,900),retrievedAt:new Date(f.source.retrievedAt).toISOString(),cached:f.source.cached===true};
    });
    const packet={answerMode:response.answerMode,answer:safeText(response.answer,4000),facts,gaps:gaps.map(g=>safeText(g,300))};
    const serialized=JSON.stringify(packet);
    // Fail closed on exact credentials and their common encoded forms.
    if(secrets.some(s=>[s,encodeURIComponent(s),Buffer.from(s).toString('base64')].some(v=>serialized.includes(v))))return null;
    return packet;
  }catch{return null;}
}
