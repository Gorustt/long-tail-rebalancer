/**
 * One radar p4-v1 cycle (TEST MODE), run by the CLI after the locked
 * flag log. Reads the live run (its scored tokens and the extra
 * Guardian-list lane), adds the launch check, writes the p4 log under
 * state/discovery/p4 and returns this cycle's p4 flags for the
 * comparison basket. Never fails the cycle; never writes outside
 * state/discovery/p4.
 */
import { CoinGeckoClient } from './coingecko';
import { fetchPoolTradesRange, toRangeMinute } from './fetch';
import { appendFlagRows, readFlagRows } from './flags';
import { checkOpenOutcomes } from './outcomes';
import { RadarConfig } from './radar-scores';
import type { RadarRun } from './radar';
import { readTokenInfo } from './token-info';
import { readFarmMarks } from './funnel';
import { launchFeatures, readLaunchCache, writeLaunchCache } from './launch-trades';
import { snapshotRowFor } from './snapshots';
import { lockedAt, readRulesLock } from '../scoreboard/rules-lock';
import {
  P4Config,
  P4Inputs,
  p4Dir,
  p4FlagRows,
  launchTodo,
  appendP4Snapshots,
  writeP4Latest,
} from './radar-p4';

export const MAX_LAUNCH_CALLS_PER_CYCLE = 8;

export interface P4CycleResult {
  locked: string | null;
  tokens: number;
  flags: number;
  blocks: number;
  written: number;
  launchCalls: number;
  outcomesChecked: number;
  notes: string[];
  /** This cycle's p4 flags written to the log (for the comparison basket). */
  flagged: { mint: string; pool: string | null; symbol: string | null; opportunity: number | null; preset: string }[];
}

export async function runP4Cycle(args: {
  client: CoinGeckoClient;
  stateDir: string;
  run: RadarRun;
  runId: string;
  cfg: P4Config;
  sha256: string;
  radarConfig: RadarConfig;
  nowMs: number;
  allowCalls: boolean;
  candidatesNote?: string;
  /** Where each extra-lane token came from (default 'guardian'). */
  extraSources?: Map<string, 'funnel' | 'guardian'>;
}): Promise<P4CycleResult> {
  const { client, stateDir, run, cfg, sha256, radarConfig, nowMs } = args;
  const dir = p4Dir(stateDir);
  const nowIso = new Date(nowMs).toISOString();
  const notes: string[] = [];
  if (args.candidatesNote) notes.push(args.candidatesNote);
  const res: P4CycleResult = { locked: null, tokens: 0, flags: 0, blocks: 0, written: 0, launchCalls: 0, outcomesChecked: 0, notes, flagged: [] };

  // 1. Inputs: the extra lane (funnel short list, Guardian list), then the live radar's own tokens.
  const info = readTokenInfo(stateDir);
  const inputs: P4Inputs[] = [];
  for (const e of run.extra ?? []) {
    inputs.push({ ...e, info: info[e.token.mint] ?? null, launch: null, source: args.extraSources?.get(e.token.mint) ?? 'guardian' });
  }
  if (cfg.universe.includeLiveRadar) {
    const seen = new Set(inputs.map((i) => i.token.mint));
    for (const t of run.scored) {
      if (seen.has(t.mint)) continue;
      const li = run.liveInputs?.get(t.mint);
      inputs.push({ token: t, safetyInput: li?.safetyInput ?? null, early: li?.early ?? null, oldest: li?.oldest ?? null, info: info[t.mint] ?? null, launch: null, source: 'live' });
    }
  }
  // p4-v3: a token the funnel's farm checks dropped (equal balances, thin pool, buyer burst, twin, look-alike) is left out of every lane.
  const farm = cfg.funnel.safety.farm;
  if (farm) {
    const marks = readFarmMarks(stateDir, nowMs, farm.markTtlHours * 3_600_000);
    const out = inputs.filter((i) => marks.has(i.token.mint));
    if (out.length > 0) {
      notes.push(`farm checks left out ${out.map((i) => i.token.symbol ?? i.token.mint.slice(0, 6)).join(', ')}`);
      for (const i of out) inputs.splice(inputs.indexOf(i), 1);
    }
  }
  res.tokens = inputs.length;

  // 2. Launch check: one call per new token, cached forever.
  const cache = readLaunchCache(dir);
  if (args.allowCalls) {
    // A launch whose first minute has not fully passed is left for a later cycle.
    const todo = launchTodo(inputs, cache, cfg)
      .filter((i) => Date.parse(i.oldest!.createdAt!) + (cfg.launch.windowSeconds + 60) * 1000 <= nowMs)
      .slice(0, MAX_LAUNCH_CALLS_PER_CYCLE);
    for (const i of todo) {
      const created = Date.parse(i.oldest!.createdAt!);
      const end = Math.min(created + cfg.launch.windowSeconds * 1000, nowMs);
      try {
        res.launchCalls += 1;
        const page = (await fetchPoolTradesRange(client, i.oldest!.address, toRangeMinute(new Date(created).toISOString()), toRangeMinute(new Date(end).toISOString()))).data;
        cache[i.token.mint] = launchFeatures(page, i.oldest!.createdAt!, i.oldest!.address, cfg.launch, nowIso);
      } catch (err) {
        notes.push(`launch ${i.token.symbol ?? i.token.mint.slice(0, 6)}: ${(err as Error).message.slice(0, 60)}`);
      }
    }
    if (todo.length > 0) {
      try {
        writeLaunchCache(dir, cache);
      } catch (err) {
        notes.push(`launch cache not written: ${(err as Error).message.slice(0, 60)}`);
      }
    }
  } else {
    notes.push('launch checks paused (quota)');
  }
  for (const i of inputs) i.launch = cache[i.token.mint] ?? null;

  // 3. Verdicts and rows.
  const { rows, verdicts } = p4FlagRows(inputs, cfg, sha256, nowMs);
  res.flags = rows.filter((r) => r.kind === 'flag').length;
  res.blocks = rows.filter((r) => r.kind === 'block').length;

  // 4. Write only once this exact config is anchored on devnet.
  res.locked = lockedAt(readRulesLock(stateDir), cfg.version, sha256);
  if (res.locked === null) {
    notes.push(`${cfg.version} not anchored on devnet yet: no flag written`);
  } else {
    const w = appendFlagRows(dir, rows, radarConfig, nowMs);
    res.written = w.written;
    // Read back by flagId what the cooldown let through, so the
    // basket holds only real, new flags.
    const ids = new Set(rows.map((r) => r.flagId));
    const fresh = readFlagRows(dir, nowMs - 1000, nowMs + 1000).filter((r) => ids.has(r.flagId) && r.kind === 'flag');
    const byMint = new Map<string, P4CycleResult['flagged'][number]>();
    for (const r of fresh) {
      if (!byMint.has(r.mint)) byMint.set(r.mint, { mint: r.mint, pool: r.pool, symbol: r.symbol, opportunity: r.opportunity, preset: r.preset });
    }
    res.flagged = [...byMint.values()];
    if (args.allowCalls) {
      try {
        res.outcomesChecked = (await checkOpenOutcomes(client, dir, radarConfig, nowMs)).checked;
      } catch (err) {
        notes.push(`outcomes: ${(err as Error).message.slice(0, 60)}`);
      }
    }
  }

  // 5. History for the Guardian-list tokens (the live ones already have theirs).
  try {
    appendP4Snapshots(stateDir, (run.extra ?? []).map((e) => snapshotRowFor(e.token, nowIso, args.runId)), nowIso);
  } catch (err) {
    notes.push(`snapshots: ${(err as Error).message.slice(0, 60)}`);
  }

  // 6. Display state (latest cycle only).
  try {
    writeP4Latest(stateDir, {
      at: nowIso,
      config: cfg.version,
      status: cfg.status,
      sha256,
      lockedAt: res.locked,
      notes,
      tokens: verdicts.map((v) => {
        const i = inputs.find((x) => x.token.mint === v.mint)!;
        return {
          mint: v.mint,
          symbol: i.token.symbol,
          source: v.source,
          phase: i.token.phase ?? 'other',
          opportunity: i.token.opportunity?.score ?? null,
          opportunityConfidence: i.token.opportunity?.confidence ?? null,
          safety: i.token.safety?.score ?? null,
          safetyConfidence: i.token.safety?.confidence ?? null,
          launch: i.launch
            ? { measured: i.launch.measured, why: i.launch.why, sniperBuySharePct: i.launch.sniperBuySharePct, bundledBlocks: i.launch.bundledBlocks }
            : null,
          presets: Object.fromEntries(v.verdicts.map((x) => [x.preset, { kind: x.kind, reason: x.reason }])),
        };
      }),
    });
  } catch (err) {
    notes.push(`latest: ${(err as Error).message.slice(0, 60)}`);
  }
  return res;
}
