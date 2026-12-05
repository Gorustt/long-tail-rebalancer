/**
 * "What Guardian did in the last 24 hours" (act1), counted from the
 * collector's own logs, never estimated:
 *   pools      distinct pools read (state/universe)
 *   tokens     distinct tokens scored (state/snapshots)
 *   flagged    distinct tokens flagged, and blocked (state/flags, kind)
 *   cycles     radar cycles recorded, and how many failed (state/history)
 *   anchors    devnet memos: flag-log anchors + Watch anchors
 *   alerts     Watch alerts
 */
import * as fs from 'fs';
import * as path from 'path';

export interface ActivitySummary {
  version: 'act1';
  from: string;
  to: string;
  pools: number;
  tokens: number;
  flagged: number;
  blocked: number;
  cycles: number;
  failedCycles: number;
  anchors: number;
  alerts: number;
}

type Row = Record<string, unknown>;

/** Rows of today's and yesterday's dated jsonl files in `dir`; bad lines are skipped. */
export function readDated(dir: string, nowMs: number): Row[] {
  const out: Row[] = [];
  for (const back of [1, 0]) {
    const day = new Date(nowMs - back * 86_400_000).toISOString().slice(0, 10);
    out.push(...readJsonl(path.join(dir, `${day}.jsonl`)));
  }
  return out;
}

export function readJsonl(file: string): Row[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows: Row[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as Row);
    } catch {
      /* skip */
    }
  }
  return rows;
}

const inWindow = (ts: unknown, fromMs: number, toMs: number) => {
  const t = typeof ts === 'string' ? Date.parse(ts) : NaN;
  return Number.isFinite(t) && t > fromMs && t <= toMs;
};

export function summarizeActivity(
  input: { universe: Row[]; snapshots: Row[]; flags: Row[]; history: Row[]; flagAnchors: Row[]; watchAnchors: Row[]; alerts: Row[] },
  nowMs: number,
): ActivitySummary {
  const from = nowMs - 86_400_000;
  const win = (rows: Row[], key: string) => rows.filter((r) => inWindow(r[key], from, nowMs));
  const distinct = (rows: Row[], key: string) => new Set(rows.map((r) => r[key]).filter((v) => typeof v === 'string')).size;
  const flags = win(input.flags, 'ts');
  const cycles = win(input.history, 'startedAt').filter((r) => r.recordType === 'cycle');
  return {
    version: 'act1',
    from: new Date(from).toISOString(),
    to: new Date(nowMs).toISOString(),
    pools: distinct(win(input.universe, 'ts'), 'pool'),
    tokens: distinct(win(input.snapshots, 'ts'), 'mint'),
    flagged: distinct(flags.filter((r) => r.kind === 'flag'), 'mint'),
    blocked: distinct(flags.filter((r) => r.kind === 'block'), 'mint'),
    cycles: cycles.length,
    failedCycles: cycles.filter((r) => r.status === 'failed').length,
    anchors: win(input.flagAnchors, 'anchoredAt').length + win(input.watchAnchors, 'anchoredAt').length,
    alerts: win(input.alerts, 'ts').length,
  };
}

export function activityFromState(stateDir: string, nowMs: number, alerts: Row[]): ActivitySummary {
  return summarizeActivity(
    {
      universe: readDated(path.join(stateDir, 'universe'), nowMs),
      snapshots: readDated(path.join(stateDir, 'snapshots'), nowMs),
      flags: readDated(path.join(stateDir, 'flags'), nowMs),
      history: readDated(path.join(stateDir, 'history'), nowMs),
      flagAnchors: readDated(path.join(stateDir, 'flag-anchors'), nowMs),
      watchAnchors: readJsonl(path.join(stateDir, 'watch', 'anchors.jsonl')),
      alerts,
    },
    nowMs,
  );
}

if (require.main === module) {
  const arg = (k: string, d: string) => {
    const i = process.argv.indexOf(k);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d;
  };
  const stateDir = path.resolve(arg('--stateDir', 'state'));
  const out = path.resolve(arg('--out', 'snapshot/activity.json'));
  let alerts: Row[] = [];
  try {
    const w = JSON.parse(fs.readFileSync(path.resolve(arg('--watch', 'snapshot/watch.json')), 'utf8')) as { alerts?: Row[] };
    alerts = Array.isArray(w.alerts) ? w.alerts : [];
  } catch {
    alerts = [];
  }
  const s = activityFromState(stateDir, Date.now(), alerts);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(s) + '\n');
  console.log(`activity: ${s.pools} pools, ${s.tokens} tokens, ${s.flagged} flagged, ${s.cycles} cycles, ${s.anchors} anchors`);
}
