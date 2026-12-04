/**
 * Env-var helpers — the empty-string trap (owner 2026-12-05, README
 * judge fresh-clone): an empty assignment (`FOO=`) in .env is exported
 * as the empty string, and `??` does NOT treat "" as unset. So
 * `GUARDIAN_STATE_DIR=""` made the chat server look for state in ""
 * instead of the default <repo>/state, and `PORT=""` was a FATAL
 * parseInt NaN. Every env var with a default must be read through
 * these helpers, which treat unset, empty, and whitespace-only the
 * same way: missing.
 *
 * Rule for .env.example: optional variables with a built-in default
 * are COMMENTED OUT, not set to empty. Only variables whose code
 * explicitly treats "" as unset (COINGECKO_API_KEY, CHAT_API_KEY,
 * JUPITER_API_KEY, DEVNET_KEYPAIR_PATH, COINGECKO_HELPER) may be
 * shown as empty assignments.
 */

/** The raw env value, or undefined when unset/empty/whitespace-only. */
export function envString(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** The env value, or the fallback when unset/empty/whitespace-only. */
export function envOr(name: string, fallback: string): string {
  return envString(name) ?? fallback;
}

/** An integer env value, or the fallback when unset/empty/unparseable. */
export function envInt(name: string, fallback: number): number {
  const raw = envString(name);
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * A possibly-empty string value (e.g. an opts field a caller filled
 * from the env), or the fallback when it is undefined/empty/
 * whitespace-only. Use where `??` used to silently accept "".
 */
export function valueOr(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}
