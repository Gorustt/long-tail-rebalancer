/**
 * Evidence validator (audited v3.2) — the workflow's Evidence step
 * runs this file (node scripts/check-evidence.js). It validates one
 * line of state/decisions.jsonl against an exact-match allowlist and
 * prints exactly six technical lines, or fails with a single fixed
 * FATAL line and empty stdout. Permanent regression coverage:
 * tests/evidence.test.ts runs THIS file (never a copy of its logic).
 */
const fs=require('fs');
const DECISIONS=new Set(['hold','rebalance','dca','circuit-breaker','no-data']);
const EXECUTIONS=new Set(['dry-run','live']);
const MODES=new Set(['demo','pro']);
const PRICE_SOURCE_RE=/^(mock|live-demo \(CoinGecko (demo|pro) mode, [0-9]{1,6} calls\))$/;
function fail(f){console.error('FATAL: unexpected '+f+' value — refusing to print untrusted evidence');process.exit(1);}
try{
  const log=fs.readFileSync('state/decisions.jsonl','utf-8').trim().split('\n').pop();
  const e=JSON.parse(log);
  if(!DECISIONS.has(e.decision))fail('decision');
  if(!EXECUTIONS.has(e.execution))fail('execution');
  if(!MODES.has(e.mode))fail('mode');
  if(typeof e.details!=='object'||e.details===null)fail('priceSource');
  if(typeof e.details.priceSource!=='string')fail('priceSource');
  const m=PRICE_SOURCE_RE.exec(e.details.priceSource);
  if(!m||m[0]!==e.details.priceSource)fail('priceSource');
  if(m[1]!=='mock'&&m[2]!==e.mode)fail('priceSource');
  if(!Array.isArray(e.trades)||!Array.isArray(e.txSignatures))fail('trades');
  if(e.execution!=='dry-run'){console.error('FATAL: execution is not dry-run');process.exit(1);}
  if(e.txSignatures.length!==0){console.error('FATAL: signatures recorded in a dry-run cycle');process.exit(1);}
  console.log('decision:',e.decision);
  console.log('execution:',e.execution);
  console.log('mode:',e.mode);
  console.log('priceSource:',e.details.priceSource);
  console.log('trades:',e.trades.length);
  console.log('txSignatures:',e.txSignatures.length);
}catch{console.error('FATAL: evidence read failed');process.exit(1);}
