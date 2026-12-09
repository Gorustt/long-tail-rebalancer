import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createStagingGateway} from './worker/guardian-staging.mjs';

const password='fixture_only_not_a_real_password_0123456789';
const authorization='Basic '+btoa('guardian:'+password);
const origin='https://staging.invalid';
const env=()=>({STAGING_ENABLED:'1',STAGING_PASSWORD_SHA256:createHash('sha256').update(password).digest('hex'),CHAT_API_KEY:'fixture-chat',COINGECKO_API_KEY:'fixture-market',GUARDIAN_KV:{},ASSETS:{fetch:async r=>new Response('fixture '+new URL(r.url).pathname)}});
const request=(path='/',init={},auth=authorization)=>new Request(origin+path,{...init,headers:{...(auth?{Authorization:auth}:{}),...init.headers}});
const get=async(gateway,e,path,auth)=>gateway.fetch(request(path,{},auth),e,{});
const post=(gateway,e,path,body='{}',headers={})=>gateway.fetch(request(path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...headers},body}),e,{});

test('remote staging fails closed without an enable flag or valid digest',async()=>{
  const g=createStagingGateway();
  for(const e of [{...env(),STAGING_ENABLED:'0'},{...env(),STAGING_PASSWORD_SHA256:''}]){
    assert.equal((await get(g,e,'/?ask=v3')).status,503);
    assert.equal((await post(g,e,'/api/ask-v3')).status,503);
  }
  assert.equal((await g.fetch(new Request('http://staging.invalid'),env(),{})).status,403);
});
test('all staging paths require valid credentials including static assets and health',async()=>{
  const g=createStagingGateway(),e=env();
  for(const path of ['/?ask=v3','/index.html','/app.js','/snapshot/meta.json','/api/health','/api/ask-v3']){
    for(const auth of ['', 'Basic invalid', 'Basic '+btoa('guardian:wrong_password_012345678901234567890'), 'Basic '+btoa('other:'+password)]){
      const response=await get(g,e,path,auth);
      assert.equal(response.status,401,path);assert.match(response.headers.get('www-authenticate'),/^Basic /);assert.match(response.headers.get('cache-control'),/no-store/);
    }
  }
});
test('authorized assets and health never expose credentials or cross-origin headers',async()=>{
  const g=createStagingGateway(),e=env();
  const redirect=await get(g,e,'/');
  assert.equal(redirect.status,302);assert.equal(redirect.headers.get('location'),'/?ask=v3');
  for(const path of ['/?ask=v3','/app.js','/snapshot/meta.json','/api/health']){
    const res=await get(g,e,path);
    assert.equal(res.status,200,path);
    assert.match(res.headers.get('content-security-policy'),/connect-src 'self'/);
    assert.match(res.headers.get('x-robots-tag'),/noindex/);
    assert.equal(res.headers.get('access-control-allow-origin'),null);
    assert.doesNotMatch(await res.text(),/fixture-chat|fixture-market|fixture_only/);
  }
});
test('only same-origin V3 JSON can invoke the backend; auth is stripped and settings pinned',async()=>{
  let calls=0;
  const g=createStagingGateway({fetch:async(req,e)=>{
    calls++;assert.equal(new URL(req.url).pathname,'/api/ask-v3');
    assert.equal(req.headers.get('authorization'),null);
    assert.equal(e.CHAT_DAILY_LIMIT,'30');assert.equal(e.ASK_V2_PREVIEW,'1');
    assert.equal(e.ALLOWED_ORIGINS,origin);assert.equal(e.COINGECKO_TIER,'pro');
    assert.equal(e.CHAT_API_BASE_URL,'https://generativelanguage.googleapis.com/v1beta/openai');
    assert.deepEqual(await req.json(),{question:'fixture'});
    return Response.json({answer:'fixture'},{headers:{'Access-Control-Allow-Origin':'*','Set-Cookie':'test=1'}});
  }});
  const e={...env(),CHAT_DAILY_LIMIT:'999',CHAT_API_BASE_URL:'https://unapproved.invalid'};
  for(const path of ['/api/chat','/api/ask-v2','/api/quote','/api/cg/coins/list','/.env','/worker/guardian-api.mjs']){
    assert.equal((await get(g,e,path)).status,404);
    assert.equal((await post(g,e,path)).status,404);
  }
  assert.equal((await post(g,e,'/api/ask-v3','{}',{Origin:'https://other.invalid'})).status,403);
  assert.equal((await post(g,e,'/api/ask-v3','{}',{'Content-Type':'text/plain'})).status,403);
  assert.equal((await g.fetch(request('/api/ask-v3',{method:'POST',body:'{}',headers:{'Content-Type':'application/json'}}),e,{})).status,403);
  assert.equal((await post(g,e,'/api/ask-v3','x'.repeat(14001))).status,413);
  assert.equal((await post(g,{...e,GUARDIAN_KV:null},'/api/ask-v3')).status,503);
  assert.equal(calls,0);
  const res=await post(g,e,'/api/ask-v3',JSON.stringify({question:'fixture'}));
  assert.equal(res.status,200);assert.equal(calls,1);
  assert.equal(res.headers.get('set-cookie'),null);assert.equal(res.headers.get('access-control-allow-origin'),null);
});
