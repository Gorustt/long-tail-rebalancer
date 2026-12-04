/**
 * Meme Radar v0 — snapshot (single-cycle output, NOT history).
 *
 * The snapshot file holds ONE cycle: the latest ranked output,
 * overwritten on every run. It accumulates nothing — no history is
 * added in v0 (owner rule, 2026-12-02). It lives under state/
 * (gitignored) and contains only public market data + derived scores.
 * It never contains the API key or any secret.
 *
 * Validation is fail-closed and in-process: the CLI writes the file
 * only when the snapshot validates. Allowed values are allowlists
 * (same pattern as the P0 Evidence validator).
 */
import * as fs from 'fs';
import * as path from 'path';
import { RadarSnapshot } from './types';

const ADVICE = new Set(['INSUFFICIENT_DATA', 'AVOID', 'HIGH_RISK', 'INVESTIGATE', 'WATCHLIST']);
const LIFECYCLE = new Set(['NEW_POOL', 'ESTABLISHED', 'MATURE', 'UNKNOWN']);
const SCORE_STATUS = new Set(['PROVISIONAL', 'FINAL']);
const COMPONENT_STATUS = new Set(['COMPUTABLE', 'NOT_COMPUTABLE']);
const CONFIDENCE_BAND = new Set(['FULL', 'LOW_CONFIDENCE', 'INSUFFICIENT_DATA']);

// Secret-like patterns borrowed from scripts/check-no-secrets.sh.
// A snapshot must never carry a credential-shaped string.
const SECRET_RES = [
  /CG-[A-Za-z0-9_-]{8,}/,
  /gho_[A-Za-z0-9]{20,}/,
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /sk-[A-Za-z0-9]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

function hasSecretLikeString(v: unknown, errors: string[], where: string): void {
  if (typeof v === 'string') {
    for (const re of SECRET_RES) {
      if (re.test(v)) errors.push(`secret-like pattern in ${where}`);
    }
  } else if (Array.isArray(v)) {
    v.forEach((item, i) => hasSecretLikeString(item, errors, `${where}[${i}]`));
  } else if (typeof v === 'object' && v !== null) {
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      hasSecretLikeString(val, errors, `${where}.${k}`);
    }
  }
}

function isIso(s: unknown): s is string {
  return typeof s === 'string' && !Number.isNaN(Date.parse(s));
}

function isNumOrNull(v: unknown): boolean {
  return v === null || (typeof v === 'number' && Number.isFinite(v));
}

/**
 * Snapshot size bound (owner 2026-12-05, trending coverage): the 8
 * full-fetch slots plus the 10 trending ranks (a token can be both,
 * so the real maximum is 14 — 18 is the absolute bound when all 8
 * full slots go to new tokens and all 10 trending ranks score light).
 */
export const MAX_SNAPSHOT_TOKENS = 18;

export function validateSnapshot(s: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (typeof s !== 'object' || s === null || Array.isArray(s)) {
    return { ok: false, errors: ['snapshot is not an object'] };
  }
  const snap = s as Record<string, unknown>;
  if (snap.version !== 1) errors.push('version must be 1');
  if (!isIso(snap.generatedAt)) errors.push('generatedAt must be an ISO timestamp');
  if (snap.source !== 'coingecko-pro' && snap.source !== 'coingecko-demo') {
    errors.push('source must be coingecko-pro or coingecko-demo');
  }
  if (snap.mode !== 'live') errors.push('mode must be live');
  if (!Array.isArray(snap.tokens)) {
    errors.push('tokens must be an array');
  } else {
    if (snap.tokens.length > MAX_SNAPSHOT_TOKENS) errors.push(`tokens must be at most ${MAX_SNAPSHOT_TOKENS}`);
    snap.tokens.forEach((t, i) => {
      const tok = t as Record<string, unknown>;
      const where = `tokens[${i}]`;
      if (typeof tok.mint !== 'string' || tok.mint.length === 0) errors.push(`${where}.mint must be a non-empty string`);
      if (tok.symbol !== null && typeof tok.symbol !== 'string') errors.push(`${where}.symbol must be a string or null`);
      if (!LIFECYCLE.has(tok.lifecycle as string)) errors.push(`${where}.lifecycle not in allowlist`);
      if (!ADVICE.has(tok.advice as string)) errors.push(`${where}.advice not in allowlist`);
      if (!SCORE_STATUS.has(tok.scoreStatus as string)) errors.push(`${where}.scoreStatus not in allowlist`);
      if (!CONFIDENCE_BAND.has(tok.confidenceBand as string)) errors.push(`${where}.confidenceBand not in allowlist`);
      if (typeof tok.confidencePct !== 'number' || tok.confidencePct < 0 || tok.confidencePct > 100) {
        errors.push(`${where}.confidencePct must be 0-100`);
      }
      if (typeof tok.coveragePct !== 'number' || tok.coveragePct < 0 || tok.coveragePct > 100) {
        errors.push(`${where}.coveragePct must be 0-100`);
      }
      if (!isNumOrNull(tok.composite)) errors.push(`${where}.composite must be a number or null`);
      if (tok.composite !== null && ((tok.composite as number) < 0 || (tok.composite as number) > 100)) {
        errors.push(`${where}.composite must be 0-100`);
      }
      if (!Array.isArray(tok.components)) {
        errors.push(`${where}.components must be an array`);
      } else {
        tok.components.forEach((c, j) => {
          const comp = c as Record<string, unknown>;
          const cwhere = `${where}.components[${j}]`;
          if (!COMPONENT_STATUS.has(comp.status as string)) errors.push(`${cwhere}.status not in allowlist`);
          if (!isNumOrNull(comp.score)) errors.push(`${cwhere}.score must be a number or null`);
          if (comp.status === 'COMPUTABLE' && typeof comp.score !== 'number') errors.push(`${cwhere}.score must be a number when COMPUTABLE`);
          if (comp.status === 'NOT_COMPUTABLE' && comp.score !== null) errors.push(`${cwhere}.score must be null when NOT_COMPUTABLE`);
          if (!Array.isArray(comp.evidence) || !Array.isArray(comp.missing)) errors.push(`${cwhere}.evidence/missing must be arrays`);
        });
      }
      if (!Array.isArray(tok.flags) || !Array.isArray(tok.missing)) errors.push(`${where}.flags/missing must be arrays`);
      if (typeof tok.facts !== 'object' || tok.facts === null) errors.push(`${where}.facts must be an object`);
    });
  }
  if (!Array.isArray(snap.screenedOut)) errors.push('screenedOut must be an array');
  if (typeof snap.stats !== 'object' || snap.stats === null) errors.push('stats must be an object');
  hasSecretLikeString(s, errors, 'snapshot');
  return { ok: errors.length === 0, errors };
}

export function writeSnapshot(dir: string, snapshot: RadarSnapshot): string {
  const check = validateSnapshot(snapshot);
  if (!check.ok) {
    throw new Error(`Snapshot validation failed: ${check.errors.join('; ')}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'intelligence.json');
  fs.writeFileSync(filePath, JSON.stringify(snapshot, null, 2) + '\n', 'utf-8');
  return filePath;
}
