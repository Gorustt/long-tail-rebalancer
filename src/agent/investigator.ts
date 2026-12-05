/**
 * AI investigator inv1 (P1-13), inv2 adds bundle_check (P1-15).
 *
 * After a flag (a token that passes a preset) or a Guardian Watch EXIT
 * alert, the chat model picks up to three extra checks from a fixed menu.
 * Guardian runs them with its own code, then the model writes a short
 * report from the results. The verdict is copied from the locked rules
 * and never changed here. Every step goes into a hash-chained log.
 *
 * The model only chooses among named checks and writes prose: it gets no
 * URL, no key and no way to run anything else. Its plan is validated
 * against the menu; anything off the menu is dropped.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { inGreyZone, type BundleConfig } from './bundles';

/** inv2 (P1-15) adds bundle_check; inv1 stays as locked in config/investigator.json. */
export const INVESTIGATOR_CONFIG_PATH = 'config/investigator-inv2.json';
export const GENESIS = '0'.repeat(64);

export type ToolName = 'sell_quote' | 'top_traders' | 'real_volume' | 'dev_history' | 'bundle_check';
export const TOOL_TEXT: Record<ToolName, string> = {
  sell_quote: 'Can a holder sell? Jupiter sell quotes into SOL at $100, $1,000 and $10,000 (quote only).',
  top_traders: "Are the biggest traders still holding or already out? CoinGecko top traders for the token.",
  real_volume: 'How much of the trading looks real? Wash-trade patterns in the last 300 trades.',
  dev_history: "What has the creator done? Other launches Guardian saw from the same wallet, and the creator's share.",
  bundle_check: 'Is "spread out" real? Groups the top 20 wallets by who first sent them SOL and recomputes the top 10 share.',
};

export interface InvestigatorConfig {
  version: string;
  maxTargetsPerRun: number;
  reinvestigateHours: number;
  maxChecks: number;
  tools: ToolName[];
  topTraders: { max: number; botTradeCount: number; soldOutShare: number };
  reportMaxChars: number;
  /** inv2: bundle-aware concentration, offered only in the grey zone. */
  bundle?: BundleConfig;
}

/** The menu for one target: bundle_check only when its plain top 10 sits in the grey zone. */
export function toolsFor(t: Pick<Target, 'top10Pct'>, cfg: InvestigatorConfig): ToolName[] {
  return cfg.tools.filter((k) => k !== 'bundle_check' || (cfg.bundle !== undefined && inGreyZone(t.top10Pct, cfg.bundle)));
}

export function loadInvestigatorConfig(file: string): { cfg: InvestigatorConfig; sha256: string } {
  const raw = fs.readFileSync(file, 'utf8');
  return { cfg: JSON.parse(raw) as InvestigatorConfig, sha256: crypto.createHash('sha256').update(raw, 'utf8').digest('hex') };
}

export interface Target {
  mint: string;
  symbol: string | null;
  trigger: 'flag' | 'exit_alert';
  why: string;
  verdict: string;
  facts: string[];
  /** Plain top 10 share without the pool (CoinGecko), for the bundle_check gate. */
  top10Pct?: number | null;
}

export interface RadarTokenLike {
  mint: string;
  symbol?: string | null;
  safety?: number | null;
  safetyConfidence?: number | null;
  opportunity?: number | null;
  liquidityUsd?: number | null;
  ageHours?: number | null;
  trendingRank?: number | null;
  presets?: Record<string, { verdict?: string }>;
  lowConfidence?: boolean;
  top10Pct?: number | null;
}

const r0 = (x: number | null | undefined) => (typeof x === 'number' && isFinite(x) ? Math.round(x) : null);

function presetWord(t: RadarTokenLike): string {
  const p = t.presets ?? {};
  const pass = ['safe', 'balanced', 'degen'].filter((k) => p[k]?.verdict === 'pass');
  const names = pass.map((k) => k.charAt(0).toUpperCase() + k.slice(1));
  if (!names.length) return 'passes no preset';
  return `passes the ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`} preset${names.length > 1 ? 's' : ''}`;
}

function factsOf(t: RadarTokenLike): string[] {
  const f: string[] = [];
  if (r0(t.safety) !== null) f.push(`Safety ${r0(t.safety)} with ${r0(t.safetyConfidence) ?? '?'}% of checks run`);
  if (r0(t.opportunity) !== null) f.push(`Upside ${r0(t.opportunity)}`);
  if (r0(t.liquidityUsd) !== null) f.push(`$${r0(t.liquidityUsd)!.toLocaleString('en-US')} in the pool`);
  if (typeof t.ageHours === 'number') f.push(`${Math.round(t.ageHours)}h old`);
  if (typeof t.trendingRank === 'number') f.push(`trending #${t.trendingRank}`);
  return f;
}

/** Newest triggers first: EXIT alerts, then preset passes; skips recently investigated mints. */
export function pickTargets(
  radar: RadarTokenLike[],
  exitAlerts: { mint: string; symbol?: string | null; ts: string; detail?: string }[],
  lastByMint: Record<string, string>,
  cfg: InvestigatorConfig,
  nowMs: number,
): Target[] {
  const fresh = (mint: string) => {
    const at = lastByMint[mint];
    return !at || nowMs - Date.parse(at) >= cfg.reinvestigateHours * 3_600_000;
  };
  const byMint = new Map(radar.map((t) => [t.mint, t]));
  const out: Target[] = [];
  const seen = new Set<string>();
  for (const a of [...exitAlerts].sort((x, y) => y.ts.localeCompare(x.ts))) {
    if (seen.has(a.mint) || !fresh(a.mint) || nowMs - Date.parse(a.ts) > 2 * 3_600_000) continue;
    const t = byMint.get(a.mint);
    seen.add(a.mint);
    out.push({ mint: a.mint, symbol: a.symbol ?? t?.symbol ?? null, trigger: 'exit_alert', why: `Guardian Watch said get out${a.detail ? `: ${a.detail}` : ''}`, verdict: t ? presetWord(t) : 'not on the radar now', facts: t ? factsOf(t) : [], top10Pct: t?.top10Pct ?? null });
  }
  const flagged = radar
    .filter((t) => !t.lowConfidence && Object.values(t.presets ?? {}).some((p) => p?.verdict === 'pass'))
    .sort((a, b) => (b.opportunity ?? 0) - (a.opportunity ?? 0));
  for (const t of flagged) {
    if (seen.has(t.mint) || !fresh(t.mint)) continue;
    seen.add(t.mint);
    out.push({ mint: t.mint, symbol: t.symbol ?? null, trigger: 'flag', why: `It ${presetWord(t)}`, verdict: presetWord(t), facts: factsOf(t), top10Pct: t.top10Pct ?? null });
  }
  return out.slice(0, cfg.maxTargetsPerRun);
}

export function planMessages(t: Target, cfg: InvestigatorConfig): { role: 'system' | 'user'; content: string }[] {
  const menu = toolsFor(t, cfg).map((k) => `- ${k}: ${TOOL_TEXT[k]}`).join('\n');
  return [
    {
      role: 'system',
      content:
        'You are Guardian\'s investigator for Solana tokens. Pick the extra checks that would most change what a trader should know. ' +
        `Answer with JSON only: {"checks": [up to ${cfg.maxChecks} names from the menu], "why": "one short sentence"}. ` +
        'Use only names from the menu. You do not decide buy or sell; locked rules do.',
    },
    { role: 'user', content: `Token ${t.symbol ?? t.mint.slice(0, 6)}. Trigger: ${t.why}. Facts: ${t.facts.join('; ') || 'none'}.\nMenu:\n${menu}` },
  ];
}

/** The model's plan, kept to the menu. null when it is not usable. */
export function parsePlan(raw: string, cfg: InvestigatorConfig, t?: Pick<Target, 'top10Pct'>): { checks: ToolName[]; why: string } | null {
  const menu: string[] = t ? toolsFor(t, cfg) : cfg.tools;
  const m = /\{[\s\S]*\}/.exec(String(raw ?? ''));
  if (!m) return null;
  let j: { checks?: unknown; why?: unknown };
  try {
    j = JSON.parse(m[0]);
  } catch {
    return null;
  }
  if (!Array.isArray(j.checks)) return null;
  const checks = [...new Set(j.checks.filter((c): c is ToolName => typeof c === 'string' && menu.includes(c)))].slice(0, cfg.maxChecks);
  if (!checks.length) return null;
  const why = typeof j.why === 'string' ? j.why.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
  return { checks, why };
}

/** Without a usable AI plan: exits look at the sell route and the top traders first. */
export function fallbackPlan(t: Target, cfg: InvestigatorConfig): ToolName[] {
  const order: ToolName[] = t.trigger === 'exit_alert' ? ['sell_quote', 'top_traders', 'dev_history', 'real_volume', 'bundle_check'] : ['sell_quote', 'bundle_check', 'real_volume', 'dev_history', 'top_traders'];
  const menu = toolsFor(t, cfg);
  return order.filter((k) => menu.includes(k)).slice(0, cfg.maxChecks);
}

export interface ToolResult {
  tool: ToolName;
  ok: boolean;
  summary: string;
  source: string;
}

export function reportMessages(t: Target, results: ToolResult[]): { role: 'system' | 'user'; content: string }[] {
  return [
    {
      role: 'system',
      content:
        'Write 2 or 3 plain sentences for a trader about what the extra checks found, using only the numbers given. ' +
        'Say what a check could not read. No advice to buy or sell, never call a token safe, no markdown. ' +
        'Use trader words: call the sell quote the "honeypot check", the creator "the dev", pool money "liquidity", real volume "wash trading" (the share that is not real); never write "sell test" or "the system".',
    },
    {
      role: 'user',
      content: `Token ${t.symbol ?? t.mint.slice(0, 6)}. Trigger: ${t.why}. Rules verdict: ${t.verdict}.\nResults:\n${results.map((r) => `- ${r.tool}: ${r.summary}`).join('\n')}`,
    },
  ];
}

export function cleanReport(raw: string, maxChars: number): string | null {
  let s = String(raw ?? '').replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim();
  if (!s || /\b(you should|buy now|sell now|is safe|guaranteed?)\b/i.test(s)) return null;
  if (s.length > maxChars) {
    const cut = s.slice(0, maxChars);
    const end = cut.lastIndexOf('. ');
    s = end > 60 ? cut.slice(0, end + 1) : cut.trimEnd() + '…';
  }
  return s;
}

export function templateReport(results: ToolResult[]): string {
  return results.map((r) => r.summary.replace(/\.?$/, '.')).join(' ');
}

/* ---------- top traders summary (CoinGecko /tokens/{mint}/top_traders) ---------- */

const fin = (x: unknown): number | null => {
  const n = typeof x === 'string' ? Number(x) : x;
  return typeof n === 'number' && isFinite(n) ? n : null;
};

export function summarizeTraders(body: unknown, cfg: InvestigatorConfig['topTraders']): string | null {
  const list = (body as { data?: { attributes?: { traders?: unknown } } })?.data?.attributes?.traders;
  if (!Array.isArray(list)) return null;
  const rows = (list as Record<string, unknown>[])
    .map((t) => ({ bal: fin(t?.token_balance) ?? 0, buys: fin(t?.total_buy_count) ?? 0, sells: fin(t?.total_sell_count) ?? 0, bought: fin(t?.total_buy_token_amount) ?? 0, sold: fin(t?.total_sell_token_amount) ?? 0 }))
    .filter((t) => t.buys + t.sells <= cfg.botTradeCount && t.bought > 0)
    .slice(0, cfg.max);
  if (!rows.length) return 'No top traders to read yet';
  const out = rows.filter((t) => t.sold >= cfg.soldOutShare * t.bought).length;
  const hold = rows.filter((t) => t.bal > 0 && t.sold < cfg.soldOutShare * t.bought).length;
  return `Of the ${rows.length} biggest traders, ${out} sold out and ${hold} still hold`;
}

/* ---------- hash-chained step log ---------- */

export interface StepRow {
  ts: string;
  runId: string;
  mint: string;
  symbol: string | null;
  step: 'trigger' | 'plan' | 'check' | 'report' | 'verdict';
  actor: 'ai' | 'rules' | 'guardian';
  text: string;
  tool?: ToolName;
  source?: string;
  model?: string;
  rulesVersion: string;
  rulesHash: string;
  prevHash: string;
  hash: string;
}
export type NewStep = Omit<StepRow, 'rulesVersion' | 'rulesHash' | 'prevHash' | 'hash'>;

export const stepHash = (row: Omit<StepRow, 'hash'>): string => crypto.createHash('sha256').update(JSON.stringify(row), 'utf8').digest('hex');

export function readSteps(dir: string): StepRow[] {
  const d = path.join(dir, 'log');
  if (!fs.existsSync(d)) return [];
  const rows: StepRow[] = [];
  for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line) as StepRow);
      } catch {
        // torn last line: verifySteps reports the chain
      }
    }
  }
  return rows;
}

export function verifySteps(rows: StepRow[]): boolean {
  let prev = GENESIS;
  for (const r of rows) {
    const { hash, ...rest } = r;
    if (r.prevHash !== prev || stepHash(rest) !== hash) return false;
    prev = hash;
  }
  return true;
}

export const stepTip = (rows: StepRow[]): string => (rows.length ? rows[rows.length - 1].hash : GENESIS);

export function chainSteps(existing: StepRow[], rows: NewStep[], rules: { version: string; hash: string }): StepRow[] {
  let prev = stepTip(existing);
  return rows.map((r) => {
    const withPrev = { ...r, rulesVersion: rules.version, rulesHash: rules.hash, prevHash: prev };
    const hash = stepHash(withPrev);
    prev = hash;
    return { ...withPrev, hash };
  });
}

export function appendSteps(dir: string, existing: StepRow[], rows: NewStep[], rules: { version: string; hash: string }): StepRow[] {
  if (!verifySteps(existing)) throw new Error('agent log chain is broken; refusing to append');
  const chained = chainSteps(existing, rows, rules);
  if (!chained.length) return chained;
  const d = path.join(dir, 'log');
  fs.mkdirSync(d, { recursive: true });
  fs.appendFileSync(path.join(d, `${chained[0].ts.slice(0, 10)}.jsonl`), chained.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return chained;
}

export const agentMemoText = (version: string, hash: string, tip: string, rows: number): string => `guardian-agent|rules=${version}:${hash}|tip=${tip}|rows=${rows}`;
