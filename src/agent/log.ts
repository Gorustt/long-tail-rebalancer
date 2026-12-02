/**
 * Centralized cycle logging + sanitization (Tahap 1).
 *
 * Rule: every line the cycle prints to stdout/stderr goes through
 * this module. Local runs (SANITIZED_LOG unset) print everything, as
 * before. CI runs (SANITIZED_LOG=1) print only redacted lines, and
 * fatal errors print a classified fixed message — never the raw
 * payload (raw RPC/API response text, mint/account addresses,
 * signatures, balances, or URLs carrying tokens).
 *
 * Fail-closed: if anything in the sanitizer throws, callers get the
 * generic message. No fallback ever prints the original payload.
 * formatFatal never reads err.stack, and never interpolates any part
 * of the raw message, response body, or URL into sanitized output:
 * the raw message is only a classifier input (boolean tests).
 */
export function isSanitizedLog(): boolean {
  return process.env.SANITIZED_LOG === '1';
}

// Redaction patterns — layer 3 of 3 (defense in depth; the guarantee
// is construction + classification, not these patterns):
//  - base58 runs of 32-88 chars: wallet addresses, mint addresses,
//    token accounts (44), transaction signatures (87-88).
//  - dollar amounts: $1,234.56 (any $ followed by digits).
//  - 0x hex runs of 32+ (defense in depth).
//  - bare numbers of 7+ digits (lamports, slots, raw amounts).
// Safe output is unaffected: "Decision: no-data (dry-run)",
// "Prices: live-demo (CoinGecko demo mode, 1 calls)", "Trades planned: 0"
// contain no 32+ base58 run, no $ amount, and no 7+ digit number
// (base58 excludes 0/O/I/l, so ordinary words and coin ids never match).
const BASE58_RE = /[1-9A-HJ-NP-Za-km-z]{32,88}/g;
const USD_RE = /\$[\d,]+(\.\d+)?/g;
const HEX_RE = /0x[0-9a-fA-F]{32,}/g;
const BIG_NUMBER_RE = /\b\d{7,}\b/g;

export function sanitizeLine(text: string): string {
  return text
    .replace(BASE58_RE, '[REDACTED]')
    .replace(USD_RE, '$[REDACTED]')
    .replace(HEX_RE, '[REDACTED]')
    .replace(BIG_NUMBER_RE, '[REDACTED]');
}

/** Print one stdout line; redacted first when sanitized. */
export function logLine(line: string): void {
  console.log(isSanitizedLog() ? sanitizeLine(line) : line);
}

/** Print one stderr line; same redaction rule. */
export function logWarnLine(line: string): void {
  console.warn(isSanitizedLog() ? sanitizeLine(line) : line);
}

/** Print one stderr line; same redaction rule. */
export function logErrorLine(line: string): void {
  console.error(isSanitizedLog() ? sanitizeLine(line) : line);
}

/**
 * One-line fatal message for the top-level catch handler.
 * Non-sanitized: the full original message (local debugging).
 * Sanitized: ONLY a fixed classified message, or the generic line.
 * The raw message is used ONLY to select among the fixed strings;
 * no substring of it is ever interpolated (not even a status code).
 * Unknown errors never print their message. If classification itself
 * throws, the generic line is returned.
 */
export function formatFatal(err: unknown): string {
  if (!isSanitizedLog()) {
    return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  }
  try {
    const name = err instanceof Error ? err.name : 'Error';
    const safeName = /^[A-Za-z][A-Za-z0-9_]*$/.test(name) ? name : 'Error';
    // Classification by TYPE first (stronger than message text).
    if (err instanceof Error && err.name === 'ProEndpointError') {
      return 'Pro-only endpoint requested without an API key — cycle aborted, no decision, no transaction.';
    }
    const msg = err instanceof Error ? err.message : '';
    if (/No WALLET_PUBLIC_KEY/i.test(msg)) {
      return 'No WALLET_PUBLIC_KEY or WALLET_SECRET_KEY configured — refusing to fall back to mock holdings.';
    }
    if (/not a valid Solana address/i.test(msg)) {
      return 'Invalid WALLET_PUBLIC_KEY — refusing to run (fail-safe).';
    }
    if (/Both WALLET_PUBLIC_KEY/i.test(msg)) {
      return 'Both WALLET_PUBLIC_KEY and WALLET_SECRET_KEY are set — refusing to run (ambiguous).';
    }
    if (/could not be parsed/i.test(msg)) {
      return 'Wallet key could not be parsed — refusing to run (fail-safe).';
    }
    if (/Live price fetch incomplete/i.test(msg)) {
      return 'Live price fetch incomplete — refusing to decide on partial prices.';
    }
    if (/policy targets must sum/i.test(msg)) {
      return 'Policy targets must sum to 100 — refusing to run.';
    }
    if (/Mainnet blocked/i.test(msg)) {
      return 'Mainnet blocked — refusing to run.';
    }
    if (/could not be unpacked/i.test(msg)) {
      return 'Token mint could not be unpacked — refusing to treat holdings as 0.';
    }
    if (/CoinGecko \d+/.test(msg)) {
      return 'CoinGecko request failed — cycle aborted, no decision, no transaction.';
    }
    if (/Jupiter (quote|swap) \d+/.test(msg)) {
      return 'Jupiter request failed — cycle aborted, no transaction.';
    }
    return `Cycle failed (${safeName}) — no decision, no transaction.`;
  } catch {
    return 'Cycle failed (error redacted) — no decision, no transaction.';
  }
}

let handlersInstalled = false;

/**
 * Route the runtime's own printers through the logger. Node's default
 * uncaughtException / unhandledRejection / warning printers bypass
 * every logger in the codebase and would dump raw errors (possibly
 * with response bodies) to stderr. Install once, at the top of the
 * cycle binary, before any other work. Each handler prints only the
 * classified message (sanitized) or the error with stack (local),
 * then exits non-zero — the process never continues after an uncaught
 * error. Handlers never throw: any failure inside them falls through
 * to exit(1) with no output.
 */
export function installGlobalHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  process.on('uncaughtException', (err) => {
    try {
      if (isSanitizedLog()) logErrorLine(formatFatal(err));
      else console.error(err instanceof Error ? (err.stack ?? err.message) : err);
    } catch {
      // Never throw from the handler; exit below with no output.
    }
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    try {
      if (isSanitizedLog()) logErrorLine(formatFatal(reason));
      else console.error(reason);
    } catch {
      // Never throw from the handler; exit below with no output.
    }
    process.exit(1);
  });
  process.on('warning', () => {
    // Verified (Node 20.20.2 and 24.22.1): installing a 'warning'
    // listener does NOT suppress Node's default warning printer —
    // the raw warning still prints to stderr. The printer is
    // suppressed only by --no-warnings (NODE_OPTIONS on the
    // workflow's test and dry-run steps). This handler therefore
    // prints only a fixed constant line and never reads the warning
    // object (no name, message, or stack), so nothing from a
    // warning can reach the log.
    try {
      logErrorLine('Process warning occurred — details withheld.');
    } catch {
      // Never throw from the handler.
    }
  });
}
