import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker/guardian-api.mjs';
const mihao='7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8UHYmW2hr'.replace('C8U','C8u'), troll='5UUH9RTDiSpq6HKS6bp4NdU9PNJpXRXuiw6ShBTBhgH2';
const other='So11111111111111111111111111111111111111112', pool='3WY9N19nTtPSqrbWTeaFn2HfJ9MfdyLRSrRvy97GnDgY';
const original=globalThis.fetch, requests=[];
const env={ASK_V2_PREVIEW:'1',CHAT_API_KEY:'mock',COINGECKO_API_KEY:'test',COINGECKO_TIER:'pro'};
let disableModel=false;
globalThis.fetch=async (input,options)=>{
 const u=new URL(input), p=u.pathname.replace(/^\/api\/v3/,'');
 requests.push([p,u.searchParams]);
 const json=(x,s=200)=>new Response(JSON.stringify(x),{status:s,headers:{'content-type':'application/json'}});
 if(p.endsWith('/chat/completions')){
   if(disableModel)return json({},429);
   const b=JSON.parse(options.body),q=b.messages.at(-1).content;
   assert.equal(b.response_format.type,'json_schema');
   return json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({intent:'entry',subjects:[q.includes('MIHAO')?'MIHAO':'TROLL']})}}]});
 }
 if(p==='/key')return json({});
 if(p==='/coins/list')return json([{id:'troll-fixture',name:'Troll',symbol:'troll',platforms:{solana:troll}},{id:'nihao-fixture',name:'Nihao',symbol:'mihao',platforms:{solana:mihao}}]);
 if(p.endsWith('/'+troll+'/info'))return json({data:{id:'solana_'+troll,type:'token',attributes:{address:troll,mint_authority:false,freeze_authority:true,holders:{distribution_percentage:{top_10:36}}}}});
 if(p.endsWith('/pools'))return json({data:[{type:'pool',id:'solana_'+pool,attributes:{address:pool,pool_created_at:'2026-01-01T00:00:00Z',reserve_in_usd:'100000',volume_usd:{h24:'80000'},price_change_percentage:{h24:'13.5'}},relationships:{base_token:{data:{id:'solana_'+(p.includes(troll)?troll:mihao)}},quote_token:{data:{id:'solana_'+other}}}}]});
 if(p.endsWith('/trades'))return json({},429);
 if(p.endsWith('/'+troll))return json({data:{attributes:{address:troll,price_usd:'0.01',name:'Troll',market_cap_usd:'1000000',volume_usd:{h24:'80000'},total_reserve_in_usd:'100000'}}});
 throw Error('Unexpected fixture '+p);
};
const req=q=>worker.fetch(new Request('https://preview.invalid/api/ask-v2',{method:'POST',body:JSON.stringify({question:q})}),env);
test('copied Worker dispatches new endpoint to verified token spot price, not buy verdict',async()=>{
 const r=await req('Tolong cek koin TROLL');const b=await r.json();
 assert.equal(r.status,200);assert.equal(b.status,'ok');assert.equal(b.intent,'overview');assert.equal(b.verdict,undefined);assert.match(b.answer,/0\.01/);
 assert.ok(requests.some(([p])=>p.endsWith('/tokens/'+troll)));
});
test('copied Worker uses pool then trade path for MIHAO; no missing trade data is fabricated',async()=>{
 const r=await req('MIHAO naik karena banyak yang beli?');const b=await r.json();
 assert.equal(b.status,'partial');assert.equal(b.intent,'movement'); assert.match(b.answer,/24h/);
 assert.ok(requests.some(([p])=>p.endsWith('/'+mihao+'/pools')));
 assert.ok(requests.some(([p])=>p.endsWith('/'+pool+'/trades')));
 assert.match(b.answer,/belum membuktikan/);
});
test('copied Worker still serves simple overview when Gemini is 429',async()=>{
 disableModel=true;
 const r=await req('Tolong cek koin TROLL'),b=await r.json();assert.equal(b.status,'ok');assert.equal(b.intent,'overview');
});
test.after(()=>{globalThis.fetch=original;});

test('new Ask route is closed unless explicitly enabled',async()=>{
  const r=await worker.fetch(new Request('https://preview.invalid/api/ask-v2',{method:'POST',body:'{}'}),{});
  assert.equal(r.status,404);
});

test('explicit verified mint plus entry language returns risk evidence instead of requesting another token',async()=>{
 const r=await req(troll+' pantas dibeli engga?');const b=await r.json();
 assert.equal(r.status,200);assert.equal(b.intent,'entry');assert.equal(b.receipt.entities[0].mint,troll);
 assert.match(b.answer,/ada risiko/);assert.match(b.answer,/akun token masih bisa dibekukan/);
 assert.doesNotMatch(b.answer,/Entry OK/);assert.equal(b.verdict,undefined);
});
