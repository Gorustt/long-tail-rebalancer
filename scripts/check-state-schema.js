/**
 * check-state-schema.js — validate state.json + decisions.jsonl against
 * the allowlist, and reject secret-looking values inside state files.
 *
 * Usage: node scripts/check-state-schema.js [dir]
 *   dir defaults to `state`. Pass `state-demo` for the demo snapshot.
 *   Missing dir / missing files = OK (nothing to validate).
 *   Exit 0 = valid, 1 = invalid (errors printed).
 *
 * Rules:
 *   - state.json: only allowlisted top-level keys; holdings/trips entries
 *     only allowlisted keys.
 *   - state-demo/state.json MUST carry `"demo": true`; state/state.json
 *     MUST NOT carry `"demo": true` (actual state is never demo).
 *   - decisions.jsonl: one JSON object per line, only allowlisted keys
 *     at every level (entry / details / trigger / trades / quote /
 *     trade / confirmation / txOutcomes / breakerTrips / smartMoneySignals).
 *   - Any string value matching a secret pattern (CG- keys, GitHub
 *     tokens, PEM headers) fails. Bare base58 signatures/addresses are
 *     NOT flagged (they collide with the private-key pattern by design).
 */
const fs = require('fs');
const path = require('path');

const SECRET_RE = /(CG-[A-Za-z0-9_-]{8,}|gho_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY)/;

const STATE_KEYS = new Set([
  'version', 'lastDcaAtMs', 'lastCycle', 'totalUsd', 'priceSource',
  'holdings', 'trips', 'lastActionAt', 'lastTxSignature', 'demo', 'note',
]);
const HOLDING_KEYS = new Set([
  'symbol', 'coinId', 'amount', 'priceUsd', 'priceChange24hPct',
  'valueUsd', 'currentPct', 'targetPct', 'driftPct',
]);
const TRIP_KEYS = new Set(['symbol', 'tripped', 'reasons', 'exitTo']);
const ENTRY_KEYS = new Set([
  'timestamp', 'mode', 'execution', 'decision', 'reason', 'details',
  'trades', 'txSignatures', 'txConfirmed', 'txOutcomes', 'dcaHalted',
  'breakerTrips', 'smartMoneySignals', 'totalUsd',
]);
const DETAILS_KEYS = new Set(['dcaStateKnown', 'priceSource', 'trigger']);
const TRIGGER_KEYS = new Set(['totalUsd', 'trigger']);
const INNER_TRIGGER_KEYS = new Set(['symbol', 'driftPct', 'thresholdPct']);
const TRADE_RESULT_KEYS = new Set(['trade', 'status', 'quote', 'txSignature', 'confirmation', 'error']);
const QUOTE_KEYS = new Set(['inputMint', 'outputMint', 'inAmount', 'outAmount', 'priceImpactPct', 'routePlan']);
const TRADE_KEYS = new Set(['from', 'to', 'amountUsd', 'reason']);
const CONFIRMATION_KEYS = new Set(['status', 'slot', 'error']);
const TX_OUTCOME_KEYS = new Set(['signature', 'outcome', 'error']);
const SM_SIGNAL_KEYS = new Set(['wallet', 'pnl30dPct', 'recentTrade', 'note']);
const SM_TRADE_KEYS = new Set(['token', 'side', 'amountUsd']);

const errors = [];
function fail(msg) { errors.push(msg); }
function checkKeys(obj, allowed, where) {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    fail(`${where}: expected an object`);
    return;
  }
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) fail(`${where}: field "${k}" is not in the allowlist`);
  }
}
function scanStrings(value, where) {
  if (typeof value === 'string') {
    if (SECRET_RE.test(value)) fail(`${where}: secret-looking value (value withheld — inspect the file locally)`);
    return;
  }
  if (Array.isArray(value)) value.forEach((v, i) => scanStrings(v, `${where}[${i}]`));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) scanStrings(v, `${where}.${k}`);
  }
}

function main() {
  const dir = process.argv[2] || 'state';
  const isDemoDir = path.basename(path.resolve(dir)) === 'state-demo';
  const statePath = path.join(dir, 'state.json');
  const logPath = path.join(dir, 'decisions.jsonl');

  if (fs.existsSync(statePath)) {
    let state;
    try {
      state = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
    } catch (e) {
      fail(`state.json: invalid JSON (${e.message})`);
      state = null;
    }
    if (state) {
      checkKeys(state, STATE_KEYS, 'state.json');
      if (isDemoDir && state.demo !== true) fail('state-demo/state.json: must carry "demo": true');
      if (!isDemoDir && state.demo === true) fail('state/state.json: actual state must not carry "demo": true');
      if (Array.isArray(state.holdings)) {
        state.holdings.forEach((h, i) => checkKeys(h, HOLDING_KEYS, `state.json.holdings[${i}]`));
      }
      if (Array.isArray(state.trips)) {
        state.trips.forEach((t, i) => checkKeys(t, TRIP_KEYS, `state.json.trips[${i}]`));
      }
      scanStrings(state, 'state.json');
    }
  }

  if (fs.existsSync(logPath)) {
    const lines = fs.readFileSync(logPath, 'utf-8').split('\n').filter(Boolean);
    lines.forEach((line, li) => {
      let e;
      try {
        e = JSON.parse(line);
      } catch (err) {
        fail(`decisions.jsonl:${li + 1}: invalid JSON (${err.message})`);
        return;
      }
      const where = `decisions.jsonl:${li + 1}`;
      checkKeys(e, ENTRY_KEYS, where);
      if (e.details) {
        checkKeys(e.details, DETAILS_KEYS, `${where}.details`);
        if (e.details.trigger) {
          checkKeys(e.details.trigger, TRIGGER_KEYS, `${where}.details.trigger`);
          if (e.details.trigger.trigger) {
            checkKeys(e.details.trigger.trigger, INNER_TRIGGER_KEYS, `${where}.details.trigger.trigger`);
          }
        }
      }
      if (Array.isArray(e.trades)) {
        e.trades.forEach((t, i) => {
          checkKeys(t, TRADE_RESULT_KEYS, `${where}.trades[${i}]`);
          if (t.trade) checkKeys(t.trade, TRADE_KEYS, `${where}.trades[${i}].trade`);
          if (t.quote) checkKeys(t.quote, QUOTE_KEYS, `${where}.trades[${i}].quote`);
          if (t.confirmation) checkKeys(t.confirmation, CONFIRMATION_KEYS, `${where}.trades[${i}].confirmation`);
        });
      }
      if (Array.isArray(e.txOutcomes)) {
        e.txOutcomes.forEach((t, i) => checkKeys(t, TX_OUTCOME_KEYS, `${where}.txOutcomes[${i}]`));
      }
      if (Array.isArray(e.breakerTrips)) {
        e.breakerTrips.forEach((t, i) => checkKeys(t, TRIP_KEYS, `${where}.breakerTrips[${i}]`));
      }
      if (Array.isArray(e.smartMoneySignals)) {
        e.smartMoneySignals.forEach((s, i) => {
          checkKeys(s, SM_SIGNAL_KEYS, `${where}.smartMoneySignals[${i}]`);
          if (s.recentTrade) checkKeys(s.recentTrade, SM_TRADE_KEYS, `${where}.smartMoneySignals[${i}].recentTrade`);
        });
      }
      scanStrings(e, where);
    });
  }

  if (errors.length > 0) {
    for (const m of errors) console.error(`SCHEMA FAIL: ${m}`);
    console.error(`check-state-schema: FAIL — ${errors.length} problem(s) in ${dir}.`);
    process.exit(1);
  }
  console.log(`check-state-schema: OK — ${dir} valid (or empty).`);
}

main();
