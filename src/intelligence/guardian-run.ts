/**
 * A recorded Guardian run: Guardian checks today's top Solana trending
 * token step by step, and every number it shows is a field of a
 * CoinGecko API response it made (endpoint, status, time, JSON path,
 * raw value), or one of Guardian's own scores, labelled as such.
 *
 * The collector records one run an hour (scripts/record-run.ts) and
 * the Chat screen plays it back. This module is pure: it turns call
 * results into the run, so a test can check that the brief holds no
 * number that is not a cited field.
 *
 * The verdict word is display only. It maps Guardian's locked outputs
 * (radar p3-v1 scores, the Balanced preset verdict, measured dangers,
 * the confidence guard) and the p4-v3 farm checks (in test) to one
 * word; it adds no rule of its own.
 */
import { createHash } from 'crypto';
import { farmHolderFacts, FarmConfig } from './funnel';
import { parseTopHolders } from './token-page';
import { displayName } from '../server/display-name';

export type RunCallId = 'trending' | 'pool' | 'info' | 'holders' | 'trades' | 'guardian';

export interface RunField {
  key: string;
  label: string;
  /** JSON path in the response, or how the value was counted from it. */
  path: string;
  /** The value exactly as the response gave it (or the count). */
  raw: string | number | boolean | null;
  /** How the Chat shows it. */
  display: string;
}

export interface RunCall {
  id: RunCallId;
  /** 'coingecko' for an API call; 'guardian' for Guardian's own scores. */
  source: 'coingecko' | 'guardian';
  method: 'GET' | null;
  path: string;
  query: Record<string, string>;
  status: number | null;
  ms: number | null;
  at: string;
  error: string | null;
  summary: string;
  fields: RunField[];
}

/** A brief is text and references to fields ("pool.reserve"); plain text holds no digits. */
export type RunPart = string | { ref: string };

export interface RunStep {
  think: string;
  call: RunCallId;
  brief: RunPart[];
}

export type VerdictWord = 'Avoid' | 'Risky' | 'Skip for now' | 'Worth watching' | 'Not enough data';

export interface GuardianRun {
  v: 1;
  recordedAt: string;
  token: { mint: string; symbol: string | null; name: string | null; pool: string; imageUrl: string | null };
  radarAt: string | null;
  preset: 'balanced';
  rules: { radar: string; farm: string | null };
  calls: RunCall[];
  steps: RunStep[];
  verdict: { word: VerdictWord; reason: RunPart[] };
  /** sha256 of the run without sha256 and memo, sent to devnet as guardian-run|v1:<sha256>. */
  sha256: string;
  memo: { tx: string; at: string } | null;
}

/** What the recorder got back from one HTTP call. */
export interface CallResult {
  path: string;
  query: Record<string, string>;
  status: number | null;
  ms: number | null;
  at: string;
  body: unknown;
  error: string | null;
}

/** The radar row of the token (snapshot/radar.json), Guardian's own outputs. */
export interface RadarRow {
  mint: string;
  symbol?: string | null;
  name?: string | null;
  pool?: string | null;
  imageUrl?: string | null;
  safety?: number | null;
  safetyConfidence?: number | null;
  opportunity?: number | null;
  opportunityConfidence?: number | null;
  lowConfidence?: boolean;
  dangers?: unknown[];
  presets?: Record<string, { verdict?: string; reason?: string; failedOn?: string | null }>;
  ts?: string;
}

export interface PresetMins {
  safetyMin: number;
  opportunityMin: number;
}

const rec = (x: unknown): Record<string, unknown> | null => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : null);
const numOf = (x: unknown): number | null => {
  const n = typeof x === 'number' ? x : typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN;
  return Number.isFinite(n) ? n : null;
};
const rawOf = (x: unknown): string | number | boolean | null => (typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean' ? x : null);

export function fmtUsd(n: number): string {
  const a = Math.abs(n);
  const s = a >= 1e9 ? `$${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `$${(a / 1e6).toFixed(2)}M` : a >= 1e3 ? `$${(a / 1e3).toFixed(1)}K` : a >= 1 ? `$${a.toFixed(2)}` : `$${a.toPrecision(3)}`;
  return n < 0 ? `−${s}` : s;
}
export function fmtPct(n: number, signed = false): string {
  const r = Math.abs(n) >= 10 ? Math.round(n * 10) / 10 : Math.round(n * 100) / 100;
  const s = `${Math.abs(r)}%`;
  return n < 0 ? `−${s}` : signed && n > 0 ? `+${s}` : s;
}
const fmtInt = (n: number): string => Math.round(n).toLocaleString('en-US');

function field(key: string, label: string, path: string, raw: unknown, show: (n: number) => string): RunField | null {
  const n = numOf(raw);
  if (n === null) return null;
  return { key, label, path, raw: rawOf(raw), display: show(n) };
}

/** Pick the token: the first trending pool (by rank) that Guardian's radar scored this cycle. */
export function pickTrending(body: unknown, radar: RadarRow[]): { rank: number; mint: string; pool: string; symbol: string | null } | null {
  const data = Array.isArray(rec(body)?.data) ? (rec(body)!.data as unknown[]) : [];
  const byMint = new Map(radar.map((r) => [r.mint, r]));
  for (let i = 0; i < data.length; i++) {
    const d = rec(data[i]);
    const a = rec(d?.attributes);
    const base = rec(rec(rec(d?.relationships)?.base_token)?.data);
    const id = typeof base?.id === 'string' ? base.id : '';
    const mint = id.startsWith('solana_') ? id.slice('solana_'.length) : '';
    const pool = typeof a?.address === 'string' ? a.address : '';
    if (!mint || !pool || !byMint.has(mint)) continue;
    const name = typeof a?.name === 'string' ? a.name : null;
    return { rank: i + 1, mint, pool, symbol: name ? name.split(' / ')[0] : null };
  }
  return null;
}

function callOf(id: RunCallId, r: CallResult, summary: string, fields: (RunField | null)[]): RunCall {
  return { id, source: 'coingecko', method: 'GET', path: r.path, query: r.query, status: r.status, ms: r.ms, at: r.at, error: r.error, summary, fields: fields.filter((f): f is RunField => f !== null) };
}

export interface BuildRunArgs {
  recordedAt: string;
  row: RadarRow;
  radarAt: string | null;
  radarRules: string;
  mins: PresetMins;
  farm: { version: string; cfg: FarmConfig } | null;
  trending: CallResult;
  rank: number;
  pool: CallResult;
  info: CallResult;
  holders: CallResult;
  trades: CallResult;
}

export function buildRun(a: BuildRunArgs): GuardianRun {
  const row = a.row;
  const poolAddr = row.pool ?? '';
  const calls: RunCall[] = [];
  const steps: RunStep[] = [];
  const has = (id: RunCallId, key: string): boolean => !!calls.find((c) => c.id === id)?.fields.some((f) => f.key === key);
  const ref = (id: RunCallId, key: string): { ref: string } => ({ ref: `${id}.${key}` });

  // 0. trending
  const tData = Array.isArray(rec(a.trending.body)?.data) ? (rec(a.trending.body)!.data as unknown[]) : [];
  const tName = rec(rec(tData[a.rank - 1])?.attributes)?.name;
  // Anyone can name a token: the shown name goes through the same cleaning as every other screen.
  const tSym = displayName(typeof tName === 'string' ? tName.split(' / ')[0] : row.symbol ?? null, row.mint).name;
  const tFields: RunField[] = [
    { key: 'rank', label: 'Position in trending_pools', path: `data[${a.rank - 1}] (1-based position)`, raw: a.rank, display: `#${a.rank}` },
    { key: 'symbol', label: 'Pool name', path: `data[${a.rank - 1}].attributes.name`, raw: typeof tName === 'string' ? tName : null, display: tSym },
  ];
  const tLen = tData.length;
  calls.push(callOf('trending', a.trending, `${tLen} trending pools`, tFields));
  steps.push({
    think: 'Start where traders start: what is trending on Solana right now.',
    call: 'trending',
    brief: [ref('trending', 'symbol'), ' is ', ref('trending', 'rank'), ' in today\'s trending Solana pools (GeckoTerminal, via the CoinGecko API). I check it before anyone buys.'],
  });

  // 1. pool
  const pa = rec(rec(rec(a.pool.body)?.data)?.attributes) ?? {};
  const created = typeof pa.pool_created_at === 'string' ? Date.parse(pa.pool_created_at) : NaN;
  const ageH = Number.isFinite(created) ? (Date.parse(a.recordedAt) - created) / 3_600_000 : null;
  calls.push(
    callOf('pool', a.pool, 'pool price, depth and trades', [
      field('price', 'Price', 'data.attributes.base_token_price_usd', pa.base_token_price_usd, fmtUsd),
      field('chg24h', 'Price change 24h', 'data.attributes.price_change_percentage.h24', rec(pa.price_change_percentage)?.h24, (n) => fmtPct(n, true)),
      field('chg1h', 'Price change 1h', 'data.attributes.price_change_percentage.h1', rec(pa.price_change_percentage)?.h1, (n) => fmtPct(n, true)),
      field('reserve', 'Pool reserve', 'data.attributes.reserve_in_usd', pa.reserve_in_usd, fmtUsd),
      field('fdv', 'FDV', 'data.attributes.fdv_usd', pa.fdv_usd, fmtUsd),
      field('vol24', 'Volume 24h', 'data.attributes.volume_usd.h24', rec(pa.volume_usd)?.h24, fmtUsd),
      field('buyers24', 'Buyers 24h', 'data.attributes.transactions.h24.buyers', rec(rec(pa.transactions)?.h24)?.buyers, fmtInt),
      ageH === null ? null : { key: 'age', label: 'Pool age', path: 'now − data.attributes.pool_created_at', raw: pa.pool_created_at as string, display: ageH >= 48 ? `${Math.round(ageH / 24)} days` : `${Math.max(0, Math.round(ageH))}h` },
    ]),
  );
  const poolBrief: RunPart[] = [];
  if (has('pool', 'chg24h')) poolBrief.push('The price moved ', ref('pool', 'chg24h'), ' in a day. ');
  if (has('pool', 'reserve')) poolBrief.push('There is ', ref('pool', 'reserve'), ' in the pool to trade against');
  if (has('pool', 'reserve') && has('pool', 'fdv')) poolBrief.push(', while the whole token is valued at ', ref('pool', 'fdv'));
  if (has('pool', 'reserve')) poolBrief.push('. ');
  const fdvN = numOf(pa.fdv_usd);
  const resN = numOf(pa.reserve_in_usd);
  if (fdvN !== null && resN !== null && resN > 0 && fdvN / resN >= 20) poolBrief.push('That is a small pool for a token valued this high, so a few sellers can push the price down fast. ');
  if (has('pool', 'age')) poolBrief.push('It started trading ', ref('pool', 'age'), ' ago.');
  if (!poolBrief.length) poolBrief.push('The pool lookup returned no price or depth.');
  steps.push({ think: 'First the pool: how deep is it, and how has the price moved?', call: 'pool', brief: poolBrief });

  // 2. token info
  const ia = rec(rec(rec(a.info.body)?.data)?.attributes) ?? {};
  const hold = rec(ia.holders);
  const authority = (key: 'mint' | 'freeze', v: unknown): RunField | null =>
    typeof v === 'string' ? { key: `${key}Auth`, label: `${key === 'mint' ? 'Mint' : 'Freeze'} authority`, path: `data.attributes.${key}_authority`, raw: v, display: v === 'no' ? 'revoked' : v === 'yes' ? 'still active' : v } : null;
  calls.push(
    callOf('info', a.info, 'token controls and holders', [
      authority('mint', ia.mint_authority),
      authority('freeze', ia.freeze_authority),
      field('holders', 'Holders', 'data.attributes.holders.count', hold?.count, fmtInt),
      field('top10', 'Top 10 holders own', 'data.attributes.holders.distribution_percentage.top_10', rec(hold?.distribution_percentage)?.top_10, (n) => fmtPct(n)),
      field('dev', 'Developer holds', 'data.attributes.developer_holding_percentage', ia.developer_holding_percentage, (n) => fmtPct(n)),
    ]),
  );
  const infoBrief: RunPart[] = [];
  if (has('info', 'mintAuth')) infoBrief.push(ia.mint_authority === 'no' ? 'Nobody can print more coins (mint authority ' : 'The creator can still print more coins (mint authority ', ref('info', 'mintAuth'), '). ');
  if (has('info', 'freezeAuth')) infoBrief.push(ia.freeze_authority === 'no' ? 'Nobody can freeze your coins (freeze authority ' : 'Someone can still freeze your coins (freeze authority ', ref('info', 'freezeAuth'), '). ');
  if (has('info', 'holders')) infoBrief.push(ref('info', 'holders'), ' wallets hold it');
  if (has('info', 'top10')) infoBrief.push(has('info', 'holders') ? ', and the ten biggest own ' : 'The ten biggest wallets own ', ref('info', 'top10'), ' of all coins');
  if (has('info', 'holders') || has('info', 'top10')) infoBrief.push('. ');
  if (has('info', 'dev')) infoBrief.push('The creator holds ', ref('info', 'dev'), '.');
  if (!infoBrief.length) infoBrief.push('The token lookup returned no holder data.');
  steps.push({ think: 'Who controls the token, and who holds it?', call: 'info', brief: infoBrief });

  // 3. top holders (farm check)
  const list = parseTopHolders(a.holders.body, a.holders.at, 40);
  const hf: RunField[] = [];
  let farmFails: string[] = [];
  if (list.holders.length > 0) {
    const ff = farmHolderFacts(list, poolAddr, a.farm?.cfg.equalTolerancePct ?? 2);
    const nonPool = list.holders.filter((h) => h.address !== poolAddr && !(h.label && /\b(lp|pool|liquidity|bonding|curve|vault|burn)\b/i.test(h.label)));
    if (nonPool.length > 0) hf.push({ key: 'largest', label: 'Largest wallet outside the pool', path: 'max(data.attributes.holders[].percentage), pool and LP left out', raw: nonPool[0].pct, display: fmtPct(nonPool[0].pct) });
    hf.push({ key: 'read', label: 'Wallets read', path: 'count(data.attributes.holders[]), pool and LP left out', raw: ff.holdersRead, display: fmtInt(ff.holdersRead) });
    hf.push({ key: 'equal', label: 'Wallets with the same balance', path: 'largest group of holders[].percentage within ±2% of each other', raw: ff.equalHolders, display: fmtInt(ff.equalHolders) });
    hf.push({ key: 'poolShare', label: 'Supply held by the pool', path: 'sum(holders[].percentage) for the pool and LP accounts', raw: ff.poolSharePct, display: fmtPct(ff.poolSharePct) });
    if (a.farm) {
      const f = a.farm.cfg;
      const fdv = numOf(pa.fdv_usd);
      const res = numOf(pa.reserve_in_usd);
      if (ff.equalHolders >= f.maxEqualHolders) farmFails.push('equal');
      // The funnel screens pools under a day old only; older tokens spread liquidity over many pools.
      if (ageH !== null && ageH <= 24 && fdv !== null && res !== null && res > 0 && fdv / res >= f.maxFdvToReserve && ff.poolSharePct < f.thinPoolSharePct) farmFails.push('thin');
    }
  }
  calls.push(callOf('holders', a.holders, `${list.holders.length} largest holders`, hf));
  const hBrief: RunPart[] = [];
  if (has('holders', 'largest')) hBrief.push('The biggest wallet outside the pool owns ', ref('holders', 'largest'), '. ');
  if (has('holders', 'equal')) {
    hBrief.push(ref('holders', 'equal'), ' of the ', ref('holders', 'read'), ' biggest wallets hold the same amount');
    hBrief.push(farmFails.includes('equal') ? '. Real people rarely do, so this looks like a bot farm.' : ', so the holders look like different, real people.');
  }
  if (farmFails.includes('thin')) hBrief.push(' The pool holds only ', ref('holders', 'poolShare'), ' of all coins, too little to sell into.');
  if (!hBrief.length) hBrief.push('The holder list did not come back, so this check could not run.');
  steps.push({ think: 'Are the holders real people, or a farm?', call: 'holders', brief: hBrief });

  // 4. trades
  const tr = Array.isArray(rec(a.trades.body)?.data) ? (rec(a.trades.body)!.data as unknown[]) : [];
  let buys = 0;
  let sells = 0;
  const wallets = new Set<string>();
  for (const t of tr) {
    const ta = rec(rec(t)?.attributes);
    if (!ta) continue;
    if (ta.kind === 'buy') buys++;
    else if (ta.kind === 'sell') sells++;
    if (typeof ta.tx_from_address === 'string') wallets.add(ta.tx_from_address);
  }
  const trF: RunField[] =
    tr.length > 0
      ? [
          { key: 'n', label: 'Trades read', path: 'count(data[])', raw: tr.length, display: fmtInt(tr.length) },
          { key: 'buys', label: 'Buys', path: "count(data[].attributes.kind = 'buy')", raw: buys, display: fmtInt(buys) },
          { key: 'sells', label: 'Sells', path: "count(data[].attributes.kind = 'sell')", raw: sells, display: fmtInt(sells) },
          { key: 'wallets', label: 'Different wallets', path: 'distinct(data[].attributes.tx_from_address)', raw: wallets.size, display: fmtInt(wallets.size) },
        ]
      : [];
  calls.push(callOf('trades', a.trades, `${tr.length} latest trades`, trF));
  steps.push({
    think: 'Is anyone really trading it?',
    call: 'trades',
    brief: tr.length > 0 ? ['Of the last ', ref('trades', 'n'), ' trades, ', ref('trades', 'buys'), ' were buys and ', ref('trades', 'sells'), ' were sells, from ', ref('trades', 'wallets'), ' different wallets.'] : ['The trades lookup returned nothing, so this check could not run.'],
  });

  // 5. Guardian's own scores (not CoinGecko fields)
  const bal = row.presets?.balanced;
  const g: (RunField | null)[] = [
    field('safety', 'Safety (Guardian score)', 'Guardian radar row: safety', row.safety, (n) => String(Math.round(n * 10) / 10)),
    field('safetyConf', 'Safety checks that could run', 'Guardian radar row: safetyConfidence', row.safetyConfidence, (n) => `${Math.round(n)}%`),
    field('opp', 'Upside (Guardian score)', 'Guardian radar row: opportunity', row.opportunity, (n) => String(Math.round(n * 10) / 10)),
    field('oppConf', 'Upside checks that could run', 'Guardian radar row: opportunityConfidence', row.opportunityConfidence, (n) => `${Math.round(n)}%`),
    field('safetyMin', 'Balanced needs Safety of at least', `${a.radarRules} presets.balanced.safetyMin`, a.mins.safetyMin, (n) => String(n)),
    field('oppMin', 'Balanced needs Upside of at least', `${a.radarRules} presets.balanced.opportunityMin`, a.mins.opportunityMin, (n) => String(n)),
    bal?.reason ? { key: 'reason', label: "Guardian's reason", path: 'Guardian radar row: presets.balanced.reason', raw: bal.reason, display: bal.reason } : null,
  ];
  const dangers = (row.dangers ?? []).filter((d) => d !== null && d !== undefined);
  if (dangers.length > 0) {
    const d0 = rec(dangers[0]);
    const txt = typeof dangers[0] === 'string' ? dangers[0] : typeof d0?.text === 'string' ? d0.text : typeof d0?.kind === 'string' ? d0.kind : 'measured danger';
    g.push({ key: 'danger', label: 'Measured danger', path: 'Guardian radar row: dangers[0]', raw: String(txt), display: String(txt) });
  }
  calls.push({
    id: 'guardian',
    source: 'guardian',
    method: null,
    path: `Guardian radar cycle${a.radarAt ? ' ' + a.radarAt : ''}, rules ${a.radarRules}`,
    query: {},
    status: null,
    ms: null,
    at: a.radarAt ?? row.ts ?? a.recordedAt,
    error: null,
    summary: "Guardian's own scores, not CoinGecko fields",
    fields: g.filter((f): f is RunField => f !== null),
  });
  const gBrief: RunPart[] = [];
  if (has('guardian', 'safety') && has('guardian', 'opp')) {
    gBrief.push('Guardian scores it ', ref('guardian', 'safety'), ' for safety');
    if (has('guardian', 'safetyConf')) gBrief.push(' (', ref('guardian', 'safetyConf'), ' of the checks could run)');
    gBrief.push(' and ', ref('guardian', 'opp'), ' for upside');
    if (has('guardian', 'oppConf')) gBrief.push(' (', ref('guardian', 'oppConf'), ' checked)');
    gBrief.push('. The Balanced setting wants at least ', ref('guardian', 'safetyMin'), ' and ', ref('guardian', 'oppMin'), '.');
  } else {
    gBrief.push('Guardian has no score for this token right now.');
  }
  steps.push({ think: "Now Guardian's own rules, for the Balanced setting.", call: 'guardian', brief: gBrief });

  // Verdict (display mapping of locked outputs; farm checks are p4-v3, in test)
  let word: VerdictWord;
  let reason: RunPart[];
  if (has('guardian', 'danger')) {
    word = 'Avoid';
    reason = ['Guardian found a danger sign: ', ref('guardian', 'danger'), '.'];
  } else if (farmFails.length > 0) {
    word = 'Avoid';
    reason = farmFails.includes('equal')
      ? [ref('holders', 'equal'), ' of the ', ref('holders', 'read'), ' biggest wallets hold the same amount, so the holders look like a bot farm.']
      : ['The pool holds only ', ref('holders', 'poolShare'), ' of all coins while the token is valued at ', ref('pool', 'fdv'), ', too little to sell into.'];
  } else if (row.lowConfidence || !has('guardian', 'safety')) {
    word = 'Not enough data';
    const sc = numOf(row.safetyConfidence);
    const oc = numOf(row.opportunityConfidence);
    const low = sc !== null && oc !== null ? (sc <= oc ? 'safetyConf' : 'oppConf') : sc !== null ? 'safetyConf' : oc !== null ? 'oppConf' : null;
    reason = low && has('guardian', low)
      ? ['Only ', ref('guardian', low), ' of the ', low === 'safetyConf' ? 'safety' : 'upside', ' checks could run, so Guardian won\'t guess.']
      : ['Too few checks could run, so Guardian won\'t guess.'];
  } else if (bal?.verdict === 'pass') {
    word = 'Worth watching';
    reason = ['It clears the Balanced setting, and Guardian found no danger sign. Safety is a screening signal, not a guarantee.'];
  } else if (bal?.failedOn === 'safety') {
    word = 'Risky';
    reason = has('guardian', 'safetyMin') ? ['Its safety score ', ref('guardian', 'safety'), ' is under the ', ref('guardian', 'safetyMin'), ' the Balanced setting wants.'] : ['Its safety score is too low for the Balanced setting.'];
  } else {
    word = 'Skip for now';
    reason = has('guardian', 'oppMin') ? ['No danger sign, but its upside score ', ref('guardian', 'opp'), ' is under the ', ref('guardian', 'oppMin'), ' the Balanced setting wants.'] : ['No danger sign, but no strong setup either.'];
  }

  const run: GuardianRun = {
    v: 1,
    recordedAt: a.recordedAt,
    token: { mint: row.mint, symbol: row.symbol ?? null, name: row.name ?? null, pool: poolAddr, imageUrl: row.imageUrl ?? null },
    radarAt: a.radarAt,
    preset: 'balanced',
    rules: { radar: a.radarRules, farm: a.farm ? `${a.farm.version} (in test)` : null },
    calls,
    steps,
    verdict: { word, reason },
    sha256: '',
    memo: null,
  };
  run.sha256 = runHash(run);
  return run;
}

/** sha256 of the run with sha256 and memo left out (stable key order as built). */
export function runHash(run: GuardianRun): string {
  const { sha256: _s, memo: _m, ...rest } = run;
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

export function runMemo(run: GuardianRun): string {
  return `guardian-run|v1:${run.sha256}`;
}

/** Every reference in the run, with whether it resolves to a field. */
export function runRefs(run: GuardianRun): { ref: string; ok: boolean }[] {
  const parts = [...run.steps.flatMap((s) => s.brief), ...run.verdict.reason];
  return parts
    .filter((p): p is { ref: string } => typeof p !== 'string')
    .map((p) => {
      const [id, key] = p.ref.split('.');
      return { ref: p.ref, ok: !!run.calls.find((c) => c.id === id)?.fields.some((f) => f.key === key) };
    });
}

/** Text parts that hold a digit (none allowed: every number must be a cited field). */
export function uncitedNumbers(run: GuardianRun): string[] {
  const parts = [...run.steps.flatMap((s) => [s.think, ...s.brief]), ...run.verdict.reason];
  return parts.filter((p): p is string => typeof p === 'string' && /\d/.test(p));
}
