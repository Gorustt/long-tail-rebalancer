// Prepare an isolated Cloudflare staging bundle; never deploy or read provider keys.
import {readFile,writeFile,mkdir,lstat} from 'node:fs/promises';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const siteFiles=['index.html','app.js','style.css','agent.js','agent.css','scout.js','scout.css','wallet.js','practice.js','position.js','vault.js','pnlcard.js','text.js'];
const publicFiles=['meta','radar','config','prices','flags','backtest','discovery','real-volume','pages','watch','scoreboard','agent-pages'].map(x=>x+'.json');

export function stagingConfig(kvId){
  if(!/^[0-9a-f]{32}$/.test(String(kvId||'')))throw Error('A dedicated staging KV namespace ID is required.');
  return {name:'guardian-v3-private-staging',main:'./worker/guardian-staging.mjs',compatibility_date:'2026-11-01',workers_dev:true,preview_urls:false,assets:{directory:'./_guardian-staging-assets',binding:'ASSETS',run_worker_first:true,html_handling:'none',not_found_handling:'none'},vars:{STAGING_ENABLED:'0',CHAT_DAILY_LIMIT:'30',ASK_V2_PREVIEW:'1'},kv_namespaces:[{binding:'GUARDIAN_KV',id:kvId}]};
}
async function regularFile(path){
  const stat=await lstat(path);
  if(!stat.isFile()||stat.isSymbolicLink())throw Error('Expected regular allowlisted source file.');
  return readFile(path,'utf8');
}
export async function prepareStaging({snapshotDir,kvId,base=root}){
  const config=stagingConfig(kvId);
  if(!snapshotDir)throw Error('Use only an explicitly supplied public snapshot directory.');
  const source=join(base,'src/dashboard/site');
  const output=join(base,'_guardian-staging-assets');
  const configPath=join(base,'wrangler.staging.generated.json');
  // Refuse to overwrite a prior build or publish unrelated files.
  await mkdir(output);
  await mkdir(join(output,'snapshot'));
  for(const name of siteFiles){
    let text=await regularFile(join(source,name));
    if(name==='index.html'){
      const meta=/<meta name="guardian-api" content="[^"]*">/g;
      if((text.match(meta)||[]).length!==1)throw Error('Expected one API meta tag.');
      text=text.replace(meta,'<meta name="guardian-api" content=""><meta name="guardian-local-staging" content="1">').replace('<title>','<title>STAGING · ').replace('<b class="brandname">Guardian</b>','<b class="brandname">Guardian · STAGING</b>');
      if(!text.includes('Guardian · STAGING'))throw Error('Staging marker missing.');
    }
    await writeFile(join(output,name),text,{flag:'wx'});
  }
  for(const name of publicFiles){
    let text;
    try{text=await regularFile(join(resolve(snapshotDir),name));}
    catch(e){if(e.code==='ENOENT'&&name!=='meta.json')continue;throw e;}
    const value=JSON.parse(text);
    if(name==='meta.json'&&typeof value.exportedAt!=='string')throw Error('Invalid public snapshot metadata.');
    await writeFile(join(output,'snapshot',name),text,{flag:'wx'});
  }
  await writeFile(configPath,JSON.stringify(config,null,2)+'\n',{flag:'wx'});
  return {output,configPath};
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  await prepareStaging({snapshotDir:process.env.GUARDIAN_SNAPSHOT_DIR,kvId:process.env.GUARDIAN_STAGING_KV_ID});
  console.log('Staging bundle prepared; disabled by default. No deployment performed.');
}
