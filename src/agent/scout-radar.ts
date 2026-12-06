/**
 * Guardian Scout on the Token Radar (P0-12): display data only.
 * Built from the Scout (sc2) and Smart Money (sm1) logs, read as written:
 * no API call, no log row, no rule. Every number is copied or counted from
 * those rows; a missing log becomes null and the site says "No data yet".
 */
import type { Inputs } from './pages';

const H = 3_600_000;

type Row = NonNullable<Inputs['scoutRows']>[number] & { lowPct?: number | null; highPct?: number | null };

export interface ScoutSignal {
  ts: string; detector: string; detectorName: string; symbol: string | null; mint: string; reason: string;
  /** The 6-hour grade once written; null while it waits (dueAt). */
  outcome: { grade: string; changePct: number | null; rug: boolean; at: string } | null;
  dueAt: string;
}

export interface ScoutReportRow { detector: string; name: string; version: string | null; signals: number; n: number; median6hPct: number | null; rugs: number; tooEarly: boolean }

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = xs.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  const v = s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  return Math.round(v * 10) / 10;
}

/** One line per detector, from the locked config numbers. */
export function detectorLines(inp: Inputs): { key: string; name: string; what: string; version: string | null }[] {
  const out: { key: string; name: string; what: string; version: string | null }[] = [];
  const sc = inp.configs.sc2;
  const sg = sc?.signals;
  if (sg?.newPair) out.push({ key: 'newPair', name: sg.newPair.name, version: sc.version, what: `Under ${sg.newPair.maxAgeHours}h old, ${sg.newPair.minBuyers24h}+ buyers, Top 10 under ${sg.newPair.maxTop10Pct}%, mint and freeze revoked` });
  if (sg?.retest) out.push({ key: 'retest', name: sg.retest.name, version: sc.version, what: `Ran ${sg.retest.minPeakMultiple}x or more in ${sg.retest.windowHours}h, back near the start, buyers still in` });
  if (sg?.realTraders) out.push({ key: 'realTraders', name: sg.realTraders.name, version: sc.version, what: `Wash trading under ${sg.realTraders.maxWashPct}%, ${sg.realTraders.minBuyers24h}+ buyers and $${Number(sg.realTraders.minVolume24hUsd).toLocaleString('en-US')}+ volume in 24h` });
  const sm = inp.configs.sm1;
  if (sm?.signal) out.push({ key: 'smartMoney', name: 'Smart Money', version: sm.version, what: `${sm.signal.minWallets}+ proven wallets bought within ${sm.signal.windowHours}h, passed the Shield` });
  return out;
}

export function buildScoutRadar(inp: Inputs): Record<string, unknown> | null {
  if (!inp.scoutRows && !inp.smRows) return null;
  const now = Date.parse(inp.nowIso);
  const dets = detectorLines(inp);
  const nameOf = (k: string): string => dets.find((d) => d.key === k)?.name ?? k;
  const scoutAfter = inp.configs.sc2?.grade?.afterHours ?? 6;
  const smAfter = inp.configs.sm1?.grade?.afterHours ?? 6;

  // Each signal with its detector, and the grade row that names it.
  const all: { r: Row; det: string; afterH: number; version: string | null }[] = [];
  for (const r of (inp.scoutRows ?? []) as Row[]) if (r.kind === 'signal' && r.type) all.push({ r, det: r.type, afterH: scoutAfter, version: inp.configs.sc2?.version ?? null });
  for (const r of (inp.smRows ?? []) as Row[]) if (r.kind === 'signal') all.push({ r, det: 'smartMoney', afterH: smAfter, version: inp.configs.sm1?.version ?? null });
  const grades = new Map<string, Row>();
  for (const r of [...(inp.scoutRows ?? []), ...(inp.smRows ?? [])] as Row[]) if (r.kind === 'grade' && r.signalHash) grades.set(r.signalHash, r);
  const outcome = (r: Row): ScoutSignal['outcome'] => {
    const g = r.hash ? grades.get(r.hash) : undefined;
    return g ? { grade: g.grade ?? 'no price', changePct: typeof g.changePct === 'number' ? g.changePct : null, rug: g.rug === true, at: g.ts } : null;
  };

  const signals: ScoutSignal[] = all
    .filter((x) => now - Date.parse(x.r.ts) <= 24 * H)
    .sort((a, b) => Date.parse(b.r.ts) - Date.parse(a.r.ts))
    .map((x) => ({
      ts: x.r.ts, detector: x.det, detectorName: nameOf(x.det), symbol: x.r.symbol ?? null, mint: x.r.mint, reason: x.r.reason ?? '',
      outcome: outcome(x.r), dueAt: new Date(Date.parse(x.r.ts) + x.afterH * H).toISOString(),
    }));

  // Report card: every signal under the rules running now, and the 6-hour grades written for them.
  const minScout = inp.configs.sc2?.grade?.minGraded ?? 30;
  const minSm = inp.configs.sm1?.grade?.minGraded ?? 30;
  const report: ScoutReportRow[] = dets.map((d) => {
    const mine = all.filter((x) => x.det === d.key && (!d.version || !x.r.rulesVersion || x.r.rulesVersion === d.version));
    const gs = mine.map((x) => outcome(x.r)).filter((g): g is NonNullable<typeof g> => !!g);
    const chg = gs.map((g) => g.changePct).filter((c): c is number => typeof c === 'number');
    return { detector: d.key, name: d.name, version: d.version, signals: mine.length, n: chg.length, median6hPct: median(chg), rugs: gs.filter((g) => g.rug).length, tooEarly: gs.length < (d.key === 'smartMoney' ? minSm : minScout) };
  });

  const counts: Record<string, number> = {};
  for (const s of signals) counts[s.detector] = (counts[s.detector] ?? 0) + 1;
  return {
    detectors: dets,
    last24h: { signals: signals.length, byDetector: counts, graded: signals.filter((s) => s.outcome).length },
    signals: signals.slice(0, 40),
    more: Math.max(0, signals.length - 40),
    report,
    grade: { afterHours: scoutAfter, upPct: inp.configs.sc2?.grade?.upPct ?? null, crashPct: inp.configs.sc2?.grade?.crashPct ?? null, minGraded: minScout },
  };
}
