/**
 * Data answer — the chat's non-LLM answer (owner 2026-12-05).
 *
 * When the AI provider is out of quota, over the daily limit,
 * unavailable, or not configured, the chat still answers a token
 * or list question from the radar's own tool data. Every number
 * here is copied from a tool result; nothing is computed or
 * invented, and no verdict is ever re-derived (the preset lines
 * are the engine's own). Short by design: a header line, a preset
 * table, the dangers, what was not checked, the trader basics and
 * the latest flag, with times in the viewer's time zone.
 */

export interface DataAnswerOptions {
  /** IANA time zone of the viewer (e.g. 'Europe/Berlin'); default Asia/Jakarta (WIB). */
  timeZone?: string;
}

const DEFAULT_TZ = 'Asia/Jakarta';

/** A valid IANA zone, else the default (a bad value from the browser must never throw). */
export function safeTimeZone(tz: unknown): string {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 64) return DEFAULT_TZ;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return tz;
  } catch {
    return DEFAULT_TZ;
  }
}

/** "5 Dec 01:25 WIB" in the viewer's zone (WIB for Asia/Jakarta, else the zone's short name). */
export function formatLocalTime(isoTs: string, timeZone?: string): string {
  const ms = Date.parse(isoTs);
  if (Number.isNaN(ms)) return isoTs;
  const tz = safeTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZoneName: 'short',
  }).formatToParts(new Date(ms));
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  const zone = tz === DEFAULT_TZ ? 'WIB' : get('timeZoneName');
  return `${get('day')} ${get('month')} ${get('hour')}:${get('minute')} ${zone}`.trim();
}

/** Compact USD: $0.000123, $1.23, $45.2K, $1.2M. Null -> null. */
export function formatUsd(v: unknown): string | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const a = Math.abs(v);
  if (a >= 1e9) return `$${(v / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  if (a >= 1) return `$${v.toFixed(2)}`;
  if (a === 0) return '$0';
  return `$${v.toPrecision(3)}`;
}

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function scorePart(label: string, layer: Record<string, unknown> | null): string {
  if (layer === null || typeof layer.score !== 'number') return `${label} n/a`;
  const conf = typeof layer.confidence === 'number' ? ` (confidence ${layer.confidence})` : '';
  return `${label} ${layer.score}${conf}`;
}

const NAMES: Record<string, string> = { safe: 'Safe', balanced: 'Balanced', degen: 'Degen' };

/** Escape the characters our tiny markdown renderer treats as markup inside a table cell. */
function cell(s: string): string {
  return s.replace(/\|/g, '/').replace(/\n/g, ' ');
}

/**
 * Render a get_token (+ get_flag_history) result as the short data
 * answer. Returns null when the token result is not usable.
 */
export function renderTokenDataAnswer(tokenResult: unknown, flagResult: unknown, opts: DataAnswerOptions = {}): string | null {
  const t = obj(tokenResult);
  if (t === null || typeof t.mint !== 'string') return null;
  const name = typeof t.symbol === 'string' && t.symbol.trim() !== '' ? t.symbol : `${t.mint.slice(0, 4)}…${t.mint.slice(-4)}`;
  const safety = obj(t.safety);
  const opp = obj(t.opportunity);
  const lines: string[] = [];
  lines.push(`**${name}** · ${scorePart('Safety', safety)} · ${scorePart('Opportunity', opp)}`);
  if (typeof t.confidenceLabel === 'string' && t.confidenceLabel !== '') lines.push(t.confidenceLabel);
  const presets = obj(t.presets);
  if (presets !== null) {
    lines.push('', '| Preset | Verdict |', '|---|---|');
    for (const key of ['safe', 'balanced', 'degen']) {
      const p = obj(presets[key]);
      if (p === null) continue;
      const v = p.verdict === 'pass' ? 'Passes' : p.verdict === 'fail' ? 'Fails' : 'Not enough data';
      const reason = typeof p.reason === 'string' && p.reason !== '' && p.verdict !== 'pass' ? ` · ${p.reason}` : '';
      lines.push(`| ${NAMES[key]} | ${cell(v + reason)} |`);
    }
    lines.push('');
  }
  const dangers = strings(safety?.dangers);
  if (dangers.length > 0) lines.push(`Danger: ${dangers.join(', ')}`);
  const reasons = strings(safety?.reasons).slice(0, 2);
  if (reasons.length > 0) lines.push(`Why: ${reasons.join('; ')}`);
  const notChecked = [...new Set([...strings(safety?.unavailable), ...strings(opp?.unavailable)])];
  if (notChecked.length > 0) lines.push(`Not checked: ${notChecked.join(', ')}`);
  const basics = [
    formatUsd(t.priceUsd) === null ? null : `Price ${formatUsd(t.priceUsd)}`,
    formatUsd(t.liquidityUsd) === null ? null : `Liquidity ${formatUsd(t.liquidityUsd)}`,
    formatUsd(t.volumeH24Usd) === null ? null : `Volume 24h ${formatUsd(t.volumeH24Usd)}`,
  ].filter((x): x is string => x !== null);
  if (basics.length > 0) lines.push(basics.join(' · '));
  const flags = obj(flagResult)?.flags;
  if (Array.isArray(flags) && flags.length > 0) {
    const f = obj(flags[0]);
    if (f !== null && typeof f.ts === 'string') {
      const preset = typeof f.preset === 'string' ? NAMES[f.preset] ?? f.preset : 'preset';
      const kind = f.kind === 'block' ? 'blocked' : 'flagged';
      lines.push(`Last ${kind}: ${formatLocalTime(f.ts, opts.timeZone)} (${preset})`);
    }
  }
  if (typeof t.fetchedAt === 'string') lines.push(`Data as of ${formatLocalTime(t.fetchedAt, opts.timeZone)}`);
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** The one-line note under a data answer (why the model did not write it). */
export const DATA_ANSWER_NOTE = 'Answered from radar data (AI summary unavailable right now).';
