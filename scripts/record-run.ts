/**
 * Record one Guardian run for the Chat screen (hourly, from the collector).
 *
 * Guardian takes today's top Solana trending pool that its radar scored
 * this cycle and checks it with five CoinGecko calls (trending pools,
 * the pool, token info, top holders, latest trades). Each call is kept
 * with its endpoint, status, time and the fields the brief cites; the
 * run's sha256 goes to Solana DEVNET as a memo when a devnet keypair is
 * configured. Nothing else is sent anywhere.
 *
 *   COINGECKO_API_KEY=... [DEVNET_KEYPAIR_PATH=... SOLANA_RPC_URL=<devnet>] \
 *     node dist/scripts/record-run.js --stateDir state --radar snapshot/radar.json --out snapshot/run.json [--force]
 *
 * Writes state/runs/latest.json, appends state/runs/YYYY-MM-DD.jsonl and
 * copies the run to --out. Skips (exit 0) when the latest run is under
 * 55 minutes old, unless --force.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Connection } from '@solana/web3.js';
import { buildRun, CallResult, GuardianRun, pickTrending, RadarRow, runMemo } from '../src/intelligence/guardian-run';
import { loadP4Config } from '../src/intelligence/radar-p4';
import { loadDevnetKeypair, sendMemo } from '../src/decision/memo';

const DEMO_BASE = 'https://api.coingecko.com/api/v3';
const PRO_BASE = 'https://pro-api.coingecko.com/api/v3';

function arg(argv: string[], k: string, d: string): string {
  const i = argv.indexOf(k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
}

async function timedGet(p: string, query: Record<string, string>): Promise<CallResult> {
  const key = process.env.COINGECKO_API_KEY || '';
  const pro = !!key && process.env.COINGECKO_API_TIER !== 'demo';
  const url = new URL((pro ? PRO_BASE : DEMO_BASE) + p);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const headers: Record<string, string> = key ? { [pro ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key']: key } : {};
  const at = new Date().toISOString();
  const t0 = Date.now();
  try {
    let res = await fetch(url.toString(), { headers });
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 3000));
      res = await fetch(url.toString(), { headers });
    }
    const ms = Date.now() - t0;
    if (!res.ok) return { path: p, query, status: res.status, ms, at, body: null, error: `HTTP ${res.status}` };
    return { path: p, query, status: res.status, ms, at, body: await res.json(), error: null };
  } catch (err) {
    return { path: p, query, status: null, ms: Date.now() - t0, at, body: null, error: (err as Error).message.slice(0, 80) };
  }
}

async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const stateDir = path.resolve(arg(argv, '--stateDir', 'state'));
  const radarFile = path.resolve(arg(argv, '--radar', 'snapshot/radar.json'));
  const out = path.resolve(arg(argv, '--out', 'snapshot/run.json'));
  const runsDir = path.join(stateDir, 'runs');
  const latestFile = path.join(runsDir, 'latest.json');
  const now = Date.now();
  try {
    const last = JSON.parse(fs.readFileSync(latestFile, 'utf8')) as GuardianRun;
    if (!argv.includes('--force') && now - Date.parse(last.recordedAt) < 55 * 60_000) {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify(last));
      console.log(`run: latest is ${Math.round((now - Date.parse(last.recordedAt)) / 60_000)} min old, kept`);
      return 0;
    }
  } catch {
    /* no run yet */
  }
  const radar = JSON.parse(fs.readFileSync(radarFile, 'utf8')) as { generatedAt?: string; tokens?: RadarRow[] };
  const rows = (radar.tokens ?? []).filter((r) => r && typeof r.mint === 'string');
  const trending = await timedGet('/onchain/networks/solana/trending_pools', { page: '1', duration: '24h' });
  const pick = pickTrending(trending.body, rows);
  if (!pick) {
    console.log(`run: no trending pool in this radar cycle (${trending.error ?? 'none matched'}), nothing recorded`);
    return 0;
  }
  const row = { ...rows.find((r) => r.mint === pick.mint)!, pool: pick.pool };
  const [pool, info, holders, trades] = [
    await timedGet(`/onchain/networks/solana/pools/${pick.pool}`, {}),
    await timedGet(`/onchain/networks/solana/tokens/${pick.mint}/info`, {}),
    await timedGet(`/onchain/networks/solana/tokens/${pick.mint}/top_holders`, { holders: '40' }),
    await timedGet(`/onchain/networks/solana/pools/${pick.pool}/trades`, {}),
  ];
  const radarCfg = JSON.parse(fs.readFileSync(path.join('config', 'radar.json'), 'utf8')) as { version?: string; presets: { balanced: { safetyMin: number; opportunityMin: number } } };
  let farm: { version: string; cfg: NonNullable<ReturnType<typeof loadP4Config>['cfg']['funnel']['safety']['farm']> } | null = null;
  try {
    const p4 = loadP4Config();
    if (p4.cfg.funnel.safety.farm) farm = { version: p4.cfg.version, cfg: p4.cfg.funnel.safety.farm };
  } catch {
    farm = null;
  }
  const run = buildRun({
    recordedAt: new Date().toISOString(),
    row,
    radarAt: radar.generatedAt ?? null,
    radarRules: radarCfg.version ?? 'p3-v1',
    mins: radarCfg.presets.balanced,
    farm,
    trending,
    rank: pick.rank,
    pool,
    info,
    holders,
    trades,
  });

  const rpc = process.env.SOLANA_RPC_URL;
  if (process.env.DEVNET_KEYPAIR_PATH && rpc && /devnet/.test(rpc)) {
    try {
      const kp = loadDevnetKeypair(process.env.DEVNET_KEYPAIR_PATH, process.cwd());
      const tx = await sendMemo(new Connection(rpc, 'confirmed'), kp, runMemo(run));
      run.memo = { tx, at: new Date().toISOString() };
    } catch (err) {
      console.log(`run: devnet memo not sent (${(err as Error).message.slice(0, 80)})`);
    }
  }
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(latestFile, JSON.stringify(run));
  fs.appendFileSync(path.join(runsDir, `${run.recordedAt.slice(0, 10)}.jsonl`), JSON.stringify(run) + '\n');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(run));
  console.log(`run: ${run.token.symbol} #${pick.rank} -> ${run.verdict.word}, ${run.calls.filter((c) => c.source === 'coingecko').length} calls, memo ${run.memo ? run.memo.tx.slice(0, 12) : 'none'}`);
  return 0;
}

if (require.main === module) {
  main().then((c) => process.exit(c), (e) => {
    console.error(`run: ${(e as Error).message}`);
    process.exit(0);
  });
}
