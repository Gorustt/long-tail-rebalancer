/**
 * Token Radar READ-ONLY reader (MVP integration, A8).
 *
 * Reads the latest radar snapshot written by the Gate 1-2 Radar code
 * (`<stateDir>/intelligence.json`) and returns a small summary for the
 * dashboard and the mock AI chat. Pure file read + validation only:
 * no network, no API calls, no writes, never runs the radar itself.
 *
 * Fail-closed: a missing file returns null ("no radar data yet"); a
 * malformed file or a snapshot that fails `validateSnapshot` THROWS —
 * the caller must show "no radar data", never invented tokens.
 *
 * NOTE on the score field: `ScoredToken` has NO `score` field. The
 * score is `composite` (weighted average of COMPUTABLE components,
 * null when none are computable) — see `src/intelligence/types.ts`.
 * A null composite maps to 0 here and is never presented as a real
 * score; the advice/lifecycle travel alongside it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { validateSnapshot } from '../intelligence/snapshot';
import type { RadarSnapshot, ScoredToken } from '../intelligence/types';

export interface RadarTopToken {
  symbol: string;
  name: string;
  score: number;
  advice: string;
  lifecycle: string;
  mint: string;
}

export interface RadarSummary {
  generatedAt: string;
  tokenCount: number;
  top: RadarTopToken[];
}

/** Score of one token: `composite`, or 0 when null (no computable component). */
function scoreOf(token: ScoredToken): number {
  return typeof token.composite === 'number' ? token.composite : 0;
}

/**
 * Tokens sorted by score desc, take `n` (default 5). Symbol/name fall
 * back to '—' when the snapshot has null (never invented).
 */
export function topRadarTokens(snapshot: RadarSnapshot, n = 5): RadarTopToken[] {
  return [...snapshot.tokens]
    .sort((a, b) => scoreOf(b) - scoreOf(a))
    .slice(0, n)
    .map((t) => ({
      advice: t.advice,
      lifecycle: t.lifecycle,
      mint: t.mint,
      name: t.name ?? '—',
      score: scoreOf(t),
      symbol: t.symbol ?? '—',
    }));
}

/**
 * Load `<stateDir>/intelligence.json` and return the top-5 summary.
 * Missing file => null. Malformed JSON or failed validation => throws.
 */
export function loadRadarSummary(stateDir: string): RadarSummary | null {
  const file = path.join(stateDir, 'intelligence.json');
  if (!fs.existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e) {
    throw new Error(`Radar snapshot is malformed JSON (${file}): ${e instanceof Error ? e.message : String(e)}`);
  }
  const check = validateSnapshot(parsed);
  if (!check.ok) {
    throw new Error(`Radar snapshot failed validation (${file}): ${check.errors.join('; ')}`);
  }
  const snapshot = parsed as RadarSnapshot;
  return { generatedAt: snapshot.generatedAt, tokenCount: snapshot.tokens.length, top: topRadarTokens(snapshot, 5) };
}
