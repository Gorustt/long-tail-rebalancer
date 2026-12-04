/**
 * Guardian AI v2 — backend entry point (Stage D1).
 *
 * Usage: node dist/src/server/main.js
 *
 * Env:
 *   PORT (default 3100)
 *   GUARDIAN_STATE_DIR (default <cwd>/state)
 *   GUARDIAN_POLICY_PATH (default config/policy.json)
 *   GUARDIAN_ANALYSIS_CONFIG (default config/analysis.json)
 *   GUARDIAN_DEMO_MODE (default off; '1' or 'true' enables demo
 *     mode for the chat privacy guard — an explicit operator
 *     assertion that the state dir holds synthetic demo data.
 *     Anything else, including unset, means off.)
 *
 * The host is FIXED to 127.0.0.1 (loopback only) — there is no env
 * override and it is never the all-interfaces address. The startup line prints
 * host:port and the chat engine only; it never prints a key.
 */
import { createGuardianServer } from './api';
import { getChatProvider } from '../chat/provider';
import { envInt, envString } from '../util/env';

const HOST = '127.0.0.1';

/** Demo mode is explicit and off by default; never inferred from a path. */
function demoModeFromEnv(): boolean {
  const raw = process.env.GUARDIAN_DEMO_MODE;
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true';
}

function main(): void {
  // envInt/envString (not raw process.env): an empty PORT="" or
  // GUARDIAN_STATE_DIR="" in .env must mean "unset" — PORT="" was
  // a FATAL parseInt NaN, and GUARDIAN_STATE_DIR="" broke the
  // chat's state lookup (2026-12-05).
  const port = envInt('PORT', 3100);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`FATAL: invalid PORT "${process.env.PORT ?? ''}" — must be an integer from 1 to 65535`);
    process.exit(1);
  }
  const provider = getChatProvider();
  const demoMode = demoModeFromEnv();
  const server = createGuardianServer({
    stateDir: envString('GUARDIAN_STATE_DIR'),
    policyPath: envString('GUARDIAN_POLICY_PATH'),
    analysisConfigPath: envString('GUARDIAN_ANALYSIS_CONFIG'),
    provider,
    demoMode,
    // P0-5b: the production server genuinely uses live data, so it
    // declares 'live' explicitly. No default exists anywhere.
    analyzeOrigin: 'live',
  });
  server.on('error', (err) => {
    console.error(`FATAL: server failed to listen on ${HOST}:${port}: ${(err as Error).message}`);
    process.exit(1);
  });
  server.listen(port, HOST, () => {
    console.log(`Guardian backend listening on ${HOST}:${port} (engine: ${provider ? `llm (${provider.model})` : 'rules'}, demo mode: ${demoMode ? 'on' : 'off'})`);
  });
}

if (require.main === module) {
  main();
}
