/**
 * Mask token names in every judge Snapshot file (owner 2026-12-05).
 *
 * The radar export already shows display-safe names, but the Watch,
 * Scoreboard, replay and caught-early files carried the raw symbol
 * (an obscene ticker showed raw on the Wallet tab and in the Chat
 * hero). This walks a parsed JSON file and replaces each `symbol`
 * that sits next to a `mint` with its display name. Only the
 * published Snapshot copy changes; the state logs, the hash chain
 * and the flag rows keep the original symbol untouched.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { displayName } from './display-name';

/** Return a copy of `value` with every {mint, symbol} pair's symbol (and {mint, name} pair's name) display-safe. */
export function maskSymbols<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) out[k] = walk(x);
    if (typeof o.mint === 'string' && typeof o.symbol === 'string') {
      out.symbol = displayName(o.symbol, o.mint).name;
    }
    // A `name` next to a mint is masked too, unless the row already
    // carries `nameUnverified` (its name came out of displayName: masking
    // it again could rewrite a cut-off name).
    if (typeof o.mint === 'string' && typeof o.name === 'string' && !('nameUnverified' in o)) {
      out.name = displayName(o.name, o.mint).name;
    }
    return out;
  };
  return walk(value) as T;
}

/** Rewrite each .json file in `dir` in place with masked symbols. Returns the files changed. */
export function maskSnapshotDir(dir: string): string[] {
  const changed: string[] = [];
  if (!fs.existsSync(dir)) return changed;
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const file = path.join(dir, name);
    const text = fs.readFileSync(file, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    const next = JSON.stringify(maskSymbols(parsed)) + '\n';
    if (next !== JSON.stringify(parsed) + '\n') {
      fs.writeFileSync(file, next, 'utf8');
      changed.push(name);
    }
  }
  return changed;
}

if (require.main === module) {
  const i = process.argv.indexOf('--dir');
  const dir = path.resolve(i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : 'snapshot');
  const changed = maskSnapshotDir(dir);
  console.log(`mask-names: ${changed.length} file(s) changed in ${dir}${changed.length ? ': ' + changed.join(', ') : ''}`);
}
