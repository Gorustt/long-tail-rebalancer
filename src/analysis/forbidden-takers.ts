/**
 * Guardian AI v2 — forbidden takers for the Jupiter quote path
 * (P0 Stage C1, G-C7).
 *
 * loadForbiddenTakers() is the ONLY source of the mandatory
 * forbidden-takers list for quoteOnly. It reads a single read-only
 * public address from the environment, validates it (base58,
 * exactly 32 bytes), and returns it as a one-element list.
 *
 * Fail-closed: when the value is missing or invalid, the function
 * THROWS — it never returns an empty list and never substitutes
 * anything else. The caller (analyzeToken) treats a throw as
 * "quote unavailable" and the analysis becomes DATA BELUM CUKUP
 * (AD-20). A public-address-only list is never treated as complete
 * in a later version; a complete list requires a separate
 * authoritative source.
 *
 * This module reads no private material, loads no signing key, and
 * imports nothing from the signing/execution layer.
 */
import { AnalysisError } from './types';
import bs58 from 'bs58';

/** The environment variable holding the read-only public address. */
const ENV_VAR = 'WALLET_PUBLIC_KEY';

/**
 * Load the forbidden-takers list.
 * @param env Environment to read from (default: process.env).
 *   Injectable so the quote CLI/tests can pass an explicit env
 *   instead of depending on ambient process state.
 * @returns A non-empty list of valid addresses (exactly one entry
 *   in the current version).
 * @throws AnalysisError('FORBIDDEN_TAKERS_UNAVAILABLE') when the
 *   value is missing or invalid.
 */
export function loadForbiddenTakers(env: NodeJS.ProcessEnv = process.env): string[] {
  const value = env[ENV_VAR];
  if (value === undefined || value.trim() === '') {
    throw new AnalysisError(
      'FORBIDDEN_TAKERS_UNAVAILABLE',
      `${ENV_VAR} is not set — the forbidden-takers list is unavailable`,
    );
  }
  const trimmed = value.trim();
  let decoded: Uint8Array;
  try {
    decoded = bs58.decode(trimmed);
  } catch {
    throw new AnalysisError(
      'FORBIDDEN_TAKERS_UNAVAILABLE',
      `${ENV_VAR} is not a valid base58 address`,
    );
  }
  if (decoded.length !== 32) {
    throw new AnalysisError(
      'FORBIDDEN_TAKERS_UNAVAILABLE',
      `${ENV_VAR} is not a valid address (expected 32 bytes)`,
    );
  }
  return [trimmed];
}
