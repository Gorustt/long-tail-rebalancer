// Browser smoke test against local staging. No live keys or provider requests.
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createStagingServer,stagingEnvironment} from './ask-v3-local-staging.mjs';
const {chromium}=await import(pathToFileURL(process.env.GUARDIAN_PLAYWRIGHT_MODULE).href);
const dir=await mkdtemp(join(tmpdir(),'guardian-browser-'));
await writeFile(join(dir,'meta.json'),JSON.stringify({exportedAt:'2026-12-09T00:00:00Z'}));
const env=stagingEnvironment({CHAT_API_KEY:'fixture-chat',COINGECKO_API_KEY:'fixture-market'});
const asset={id:'bitcoin',mint:null,name:'Bitcoin'};
const fact={text:'Bitcoin price: USD 100 (synthetic test data).',source:{url:'https://www.coingecko.com/en/api',endpoint:'/simple/price',retrievedAt:'2026-12-09T00:00:00Z',cached:false}};
let requests=[];
const server=createStagingServer({snapshotDir:dir,env,workerFetch:async(req)=>{
  const b=await req.json();requests.push(b);
  if(b.question==='Simulate provider outage')return Response.json({error:'FIXTURE_OUTAGE'},{status:503});
  if(b.question==='Explain slippage')return Response.json({status:'ok',answer:'Slippage is the difference between expected and executed price.',answerMode:'general-ai',contextAction:'retain',evidence:[],gaps:[]});
  return Response.json({status:'ok',answer:'Verified fixture answer. [F1]',answerMode:'grounded-ai',contextAction:'set',receipt:{entities:[asset]},evidence:[fact],gaps:[],...(b.researchMode==='deep'?{researchTrace:{mode:'deep',status:'additional_evidence_collected',rounds:[{requests:[{kind:'snapshot',window:'none'}],factCount:1,gapCount:0},{requests:[{kind:'risk',window:'none'}],factCount:0,gapCount:1}]}}:{})});
}});
let browser;
try{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port;
  browser=await chromium.launch({headless:true});
  for(const viewport of [{width:1280,height:800},{width:390,height:844}]){
    requests=[];
    const context=await browser.newContext({viewport});
    const page=await context.newPage(),errors=[],externalApi=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>{
      const u=new URL(route.request().url());
      if(u.origin===origin)return route.continue();
      if(['fetch','xhr','websocket'].includes(route.request().resourceType()))externalApi.push(u.origin);
      return route.abort();
    });
    const health=page.waitForResponse(r=>r.url()===origin+'/api/health');
    await page.goto(origin+'/?ask=v3');
    await health;
    await page.getByRole('button',{name:'Quick',exact:true}).waitFor();
    assert.match(await page.title(),/STAGING/);
    const quick=page.getByRole('button',{name:'Quick',exact:true});
    const deep=page.getByRole('button',{name:'Deep Research',exact:true});
    assert.equal(await quick.getAttribute('aria-pressed'),'true');
    async function ask(q,expected){
      const n=requests.length, botIndex=await page.locator('#thread .bot').count();
      await page.locator('#q').fill(q);
      await page.locator('#ask button[type=submit]').click();
      // Wait for this turn, never a matching answer from a previous turn.
      await page.locator('#thread .bot').nth(botIndex).locator('.ansbody').getByText(expected,{exact:false}).first().waitFor({timeout:15000});
      assert.equal(requests.length,n+1);
      return requests.at(-1);
    }
    const first=await ask('Check Bitcoin','Verified fixture answer');
    assert.equal(first.researchMode,'quick');assert.deepEqual(first.context.assets,[]);
    const details=page.locator('#thread .ansbody').last().locator('details').filter({hasText:'Verified facts & sources'});
    await details.locator('summary').click();
    assert.match(await details.innerText(),/F1.*Bitcoin price/s);
    assert.match(await details.innerText(),/Retrieved 2026-12-09/);
    await deep.click();assert.equal(await deep.getAttribute('aria-pressed'),'true');
    const follow=await ask('What about its risks?','Verified fixture answer');
    assert.equal(follow.researchMode,'deep');assert.deepEqual(follow.context.assets,['cg:bitcoin']);
    assert.ok(follow.context.history.some(m=>m.role==='user'&&m.content==='Check Bitcoin'));
    const trace=page.locator('#thread .ansbody').last().locator('details').filter({hasText:'Deep Research'});
    await trace.locator('summary').click();
    assert.match(await trace.innerText(),/Round 2/);
    await quick.click();
    const general=await ask('Explain slippage','Slippage is the difference');
    assert.deepEqual(general.context.assets,['cg:bitcoin']);
    await ask('Simulate provider outage','previous context is retained');
    const next=await ask('Check its price again','Verified fixture answer');
    assert.deepEqual(next.context.assets,['cg:bitcoin']);
    assert.equal(next.researchMode,'quick');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,'horizontal overflow');
    assert.deepEqual(externalApi,[],'external API requests');
    assert.deepEqual(errors,[],'uncaught browser errors');
    console.log(JSON.stringify({viewport,passed:true,turns:requests.length}));
    await context.close();
  }
}finally{
  if(browser)await browser.close();
  await new Promise(r=>server.close(r));
  await rm(dir,{recursive:true,force:true});
}
