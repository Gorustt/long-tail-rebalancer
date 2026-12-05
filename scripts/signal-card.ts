/**
 * Danger-signal report card sc1 (P1-17): one collector step.
 *
 *   node dist/scripts/signal-card.js [--radar snapshot/radar.json] [--stateDir state] [--out snapshot/signals.json]
 *
 * Records each radar token's danger signals at first measurement, then
 * joins them with the Scoreboard's 6-hour result for every token Guardian
 * checked (candles from the Scoreboard cache, no API call).
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildCard, loadSignalCardConfig, recordSignals, SIGNAL_CARD_CONFIG_PATH, type SeenLog, type SignalToken, type TokenResult } from '../src/intelligence/signal-card';
import { readRealVolumeRows } from '../src/intelligence/real-volume';
import type { FlagRow } from '../src/intelligence/flags';
import type { SnapshotRow } from '../src/intelligence/snapshots';
import type { UniverseRow } from '../src/intelligence/universe';
import { candleKey, evaluateTrade, loadScoreboardConfig, SCOREBOARD_CONFIG_PATH, type Candle } from '../src/scoreboard/scoreboard';
import { buildEntries, readAllJsonl } from './scoreboard';

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  const arg = (k: string, d: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  const radarFile = path.resolve(arg('--radar', 'snapshot/radar.json'));
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const out = path.resolve(arg('--out', 'snapshot/signals.json'));
  const { cfg, sha256 } = loadSignalCardConfig(path.join(process.cwd(), SIGNAL_CARD_CONFIG_PATH));
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const seenFile = path.join(stateDir, 'signals', 'seen.json');
  const seen = readJson<SeenLog>(seenFile) ?? {};
  const radar = readJson<{ tokens?: SignalToken[] }>(radarFile);
  const added = recordSignals(seen, radar?.tokens ?? [], nowIso);
  fs.mkdirSync(path.dirname(seenFile), { recursive: true });
  fs.writeFileSync(seenFile, JSON.stringify(seen) + '\n');

  const sb = loadScoreboardConfig(path.join(process.cwd(), SCOREBOARD_CONFIG_PATH));
  const entries = buildEntries(
    readAllJsonl<SnapshotRow>(stateDir, 'snapshots'),
    readAllJsonl<FlagRow>(stateDir, 'flags'),
    readAllJsonl<UniverseRow>(stateDir, 'universe'),
    readRealVolumeRows(stateDir),
    sb.config,
    nowMs,
  );
  const cache = readJson<Record<string, { candles: Candle[] }>>(path.join(stateDir, 'scoreboard', 'candles.json')) ?? {};
  const results: TokenResult[] = entries.universe.map((e) => {
    const r = evaluateTrade(e, cache[candleKey(e)]?.candles ?? null, sb.config, cfg.horizonHours, nowMs);
    return { mint: e.mint, ts: e.ts, rug: r.status === 'done' ? r.rug : null };
  });
  const rows = buildCard(seen, results, cfg);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(
    out,
    JSON.stringify({
      version: cfg.version,
      configHash: sha256,
      generatedAt: nowIso,
      horizonHours: cfg.horizonHours,
      minN: cfg.minN,
      resolved: results.filter((r) => r.rug !== null).length,
      rugLine: `price fell ${sb.config.rug.priceDropPct}% within ${sb.config.rug.windowHours}h of first sight`,
      rows,
    }) + '\n',
  );
  console.log(`signal card ${cfg.version}: ${added} new measurements; ${rows.filter((r) => r.status !== 'collecting').length} of ${rows.length} signals have enough data`);
  return 0;
}

if (require.main === module) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(e);
      process.exit(0);
    },
  );
}
