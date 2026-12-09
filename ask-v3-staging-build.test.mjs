import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prepareStaging,stagingConfig} from './scripts/prepare-v3-private-staging.mjs';

test('private staging build uses separate Worker, disabled default and worker-first assets',()=>{
  const c=stagingConfig('a'.repeat(32));
  assert.equal(c.name,'guardian-v3-private-staging');
  assert.equal(c.main,'./worker/guardian-staging.mjs');
  assert.equal(c.vars.STAGING_ENABLED,'0');
  assert.equal(c.preview_urls,false);
  assert.equal(c.assets.run_worker_first,true);
  assert.equal(c.assets.html_handling,'none');
  assert.equal(c.assets.not_found_handling,'none');
  assert.deepEqual(c.kv_namespaces,[{binding:'GUARDIAN_KV',id:'a'.repeat(32)}]);
  for(const invalid of ['', 'production', null])assert.throws(()=>stagingConfig(invalid));
});
test('actual dashboard build includes staging marker and only allowlisted public files',async()=>{
  const base=await mkdtemp(join(tmpdir(),'guardian-build-'));
  try{
    const target=join(base,'src/dashboard/site');
    await mkdir(target,{recursive:true});
    const files=['index.html','app.js','style.css','agent.js','agent.css','scout.js','scout.css','wallet.js','practice.js','position.js','vault.js','pnlcard.js','text.js'];
    for(const file of files)await writeFile(join(target,file),await readFile(new URL('./src/dashboard/site/'+file,import.meta.url)));
    const snapshot=join(base,'public');await mkdir(snapshot);
    await writeFile(join(snapshot,'meta.json'),JSON.stringify({exportedAt:'2026-12-09T00:00:00Z'}));
    await writeFile(join(snapshot,'portfolio.json'),'{"private":"should not copy"}');
    await writeFile(join(snapshot,'.env'),'fixture');
    const result=await prepareStaging({snapshotDir:snapshot,kvId:'a'.repeat(32),base});
    assert.deepEqual((await readdir(result.output)).sort(),[...files,'snapshot'].sort());
    assert.deepEqual(await readdir(join(result.output,'snapshot')),['meta.json']);
    const html=await readFile(join(result.output,'index.html'),'utf8');
    assert.match(html,/guardian-local-staging/);assert.match(html,/Guardian · STAGING/);
    assert.match(html,/<meta name="guardian-api" content="">/);
    await assert.rejects(prepareStaging({snapshotDir:snapshot,kvId:'a'.repeat(32),base}));
  }finally{await rm(base,{recursive:true,force:true});}
});
