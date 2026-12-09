import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createStagingServer,stagingEnvironment} from './scripts/ask-v3-local-staging.mjs';

test('loopback staging routes only V3 with same-origin JSON, static files and public snapshots',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'guardian-stage-'));
  await writeFile(join(dir,'meta.json'),JSON.stringify({exportedAt:'2026-12-09T00:00:00Z'}));
  const env=stagingEnvironment({CHAT_API_KEY:'fixture-chat',COINGECKO_API_KEY:'fixture-market'});
  let calls=0;
  const server=createStagingServer({snapshotDir:dir,env,workerFetch:async(req,e)=>{
    calls++;assert.equal(new URL(req.url).pathname,'/api/ask-v3');assert.equal(e.CHAT_MODEL,'gemini-3.1-flash-lite');
    assert.deepEqual(await req.json(),{question:'fixture'});
    return Response.json({answer:'fixture response'});
  }});
  try{
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const base='http://127.0.0.1:'+server.address().port;
    const root=await fetch(base,{redirect:'manual'});assert.equal(root.status,302);assert.equal(root.headers.get('location'),'/?ask=v3');
    const page=await fetch(base+'/?ask=v3');assert.equal(page.status,200);assert.match(page.headers.get('content-security-policy'),/connect-src 'self'/);
    const html=await page.text();assert.match(html,/guardian-local-staging/);assert.match(html,/Guardian · STAGING/);assert.doesNotMatch(html,/fixture-chat|fixture-market/);
    assert.equal((await fetch(base+'/app.js')).status,200);
    assert.equal((await fetch(base+'/snapshot/meta.json')).status,200);
    assert.equal((await fetch(base+'/api/quote')).status,404);
    assert.equal((await fetch(base+'/api/chat',{method:'POST'})).status,404);
    assert.equal((await fetch(base+'/.env')).status,404);
    const post=(origin)=>fetch(base+'/api/ask-v3',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({question:'fixture'})});
    assert.equal((await post('https://other.invalid')).status,403);
    assert.equal((await post(base)).status,200);assert.equal(calls,1);
    const health=await (await fetch(base+'/api/health')).json();assert.equal(health.chat,true);assert.equal(health.staging,true);assert.doesNotMatch(JSON.stringify(health),/fixture-chat|fixture-market/);
  }finally{await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});
test('staging pins provider endpoints and a separate low daily budget',()=>{
  const e=stagingEnvironment({CHAT_API_BASE_URL:'https://unapproved.invalid',CHAT_DAILY_LIMIT:'9999'});
  assert.equal(e.CHAT_API_BASE_URL,'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(e.CHAT_DAILY_LIMIT,'30');assert.equal(e.CHAT_API_KEY,'');
});
