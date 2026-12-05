/**
 * Guardian Watch — judge Snapshot file (snapshot/watch.json).
 *
 *   node dist/src/watch/export.js [--stateDir state] [--out snapshot]
 *
 * Public demo bag only. The private wallet state is never read here.
 * Shape (stable, consumed by the dashboard's Wallet screen):
 *   { rulesVersion, rulesHash, exportedAt, updatedAt, chainOk, logRows,
 *     tip, anchors: [{tipHash, memoTx, anchoredAt}],
 *     targets: [{ mint, symbol, addedAt, flag, level, signals, checked,
 *                 notChecked, priceUsd, liquidityUsd, changeSinceFlagPct,
 *                 exitQuote, lastCheckAt, lastAlertAt }],
 *     alerts: [ last 50 alert rows, newest first ],
 *     replay: <state/watch/replay.json or null>, botUsername }
 */
import * as fs from 'fs';
import * as path from 'path';
import { loadWatchConfig } from './rules';
import { readWatchLog, readWatchState, tipHash, verifyWatchLog } from './store';
import { readWatchAnchors } from './anchor';

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

export function buildWatchSnapshot(stateDir: string, configPath: string, nowMs: number = Date.now()): Record<string, unknown> {
  const cfg = loadWatchConfig(configPath);
  const dir = path.join(stateDir, 'watch');
  const state = readWatchState(dir, cfg.config.version);
  const log = readWatchLog(dir);
  let replay: unknown = null;
  try {
    replay = JSON.parse(fs.readFileSync(path.join(dir, 'replay.json'), 'utf8'));
  } catch {
    replay = null;
  }
  const rank = { EXIT: 0, WARN: 1, HOLD: 2, NO_DATA: 3 } as const;
  const targets = Object.values(state.targets)
    .filter((t) => t.source === 'demo')
    .map((t) => {
      const flagPrice = t.flag?.priceUsd ?? null;
      const now = t.last?.priceUsd ?? null;
      return {
        mint: t.mint,
        symbol: t.symbol,
        addedAt: t.addedAt,
        flag: t.flag,
        level: t.last?.level ?? 'NO_DATA',
        signals: t.last?.signals ?? [],
        checked: t.last?.checked ?? [],
        notChecked: t.last?.notChecked ?? [],
        priceUsd: now,
        liquidityUsd: t.last?.liquidityUsd ?? null,
        changeSinceFlagPct: flagPrice !== null && flagPrice > 0 && now !== null ? (now / flagPrice - 1) * 100 : null,
        exitQuote: t.last?.exitQuote ?? null,
        lastCheckAt: t.last?.ts ?? null,
        lastAlertAt: t.lastAlertAt,
      };
    })
    .sort((a, b) => rank[a.level] - rank[b.level] || (b.flag?.ts ?? '').localeCompare(a.flag?.ts ?? ''));
  const alerts = log
    .filter((r) => r.kind === 'alert' && r.source === 'demo')
    .slice(-50)
    .reverse()
    .map((r) => ({
      ts: r.ts,
      mint: r.mint,
      symbol: r.symbol,
      level: r.level,
      signals: r.signals,
      priceUsd: r.priceUsd,
      liquidityUsd: r.liquidityUsd,
      exitQuote: r.exitQuote,
      hash: r.hash,
    }));
  return {
    rulesVersion: cfg.config.version,
    rulesHash: cfg.hash,
    /** The w1 thresholds the Wallet screen applies to tokens a viewer adds from Radar (price and liquidity only). */
    rules: { priceCrash: cfg.config.rules.priceCrash, liquidityPulled: cfg.config.rules.liquidityPulled },
    exportedAt: new Date(nowMs).toISOString(),
    updatedAt: state.updatedAt,
    chainOk: verifyWatchLog(log),
    logRows: log.length,
    tip: tipHash(log),
    anchors: readWatchAnchors(dir).slice(-10).reverse(),
    targets,
    alerts,
    replay,
    /** Public name of the owner's Telegram bot (repo variable GUARDIAN_BOT_USERNAME), for the Wallet screen's hand-over link. */
    botUsername: /^[A-Za-z0-9_]{5,32}$/.test(process.env.GUARDIAN_BOT_USERNAME ?? '') ? process.env.GUARDIAN_BOT_USERNAME : null,
    dataBy: 'CoinGecko API',
  };
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const stateDir = path.resolve(arg(argv, '--stateDir') ?? 'state');
  const outDir = path.resolve(arg(argv, '--out') ?? 'snapshot');
  const snap = buildWatchSnapshot(stateDir, path.join(process.cwd(), 'config', 'watch.json'));
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'watch.json'), JSON.stringify(snap) + '\n', 'utf8');
  console.log(
    `watch export: ${(snap.targets as unknown[]).length} targets, ${(snap.alerts as unknown[]).length} alerts, chain ${snap.chainOk ? 'OK' : 'FAILED'}`,
  );
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}
