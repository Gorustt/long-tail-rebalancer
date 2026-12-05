#!/usr/bin/env bash
# test-security-checks.sh — harness for the two sanitisation scripts.
#
# Builds 4 fixtures in temp dirs and asserts each script gives the
# expected verdict:
#   F1 secret-positive    -> check-no-secrets MUST FAIL (exit 1)
#   F2 secret-negative    -> check-no-secrets MUST PASS (exit 0)
#   F3 state-out-of-allowlist -> check-state-schema MUST FAIL (exit 1)
#   F4 state-clean        -> check-state-schema MUST PASS (exit 0)
#
# The fixture files also live in tests/fixtures/security/ for review;
# the harness copies their CONTENT into temp trees (the committed
# fixtures are excluded from the repo-wide secret scan by design).
# Usage: bash scripts/test-security-checks.sh
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAIL=0

expect() { # expect <name> <wanted-exit> <command...>
  local name="$1" want="$2"; shift 2
  "$@" >/dev/null 2>&1
  local got=$?
  if [ "$got" -eq "$want" ]; then
    echo "  PASS $name (exit $got as expected)"
  else
    echo "  FAIL $name (exit $got, wanted $want)"
    FAIL=1
  fi
}

echo "test-security-checks: fixtures from $ROOT/tests/fixtures/security"

# F1: secret-positive — a file carrying a (FAKE) key value.
mkdir -p "$TMP/f1"
cp "$ROOT/tests/fixtures/security/secret-positive.env" "$TMP/f1/.env.example"
expect "F1 secret-positive fails" 1 bash "$ROOT/scripts/check-no-secrets.sh" "$TMP/f1"

# F2: secret-negative — a clean tree (only empty placeholders + references).
mkdir -p "$TMP/f2"
cp "$ROOT/tests/fixtures/security/secret-negative.env" "$TMP/f2/.env.example"
cp "$ROOT/tests/fixtures/security/secret-negative-code.ts" "$TMP/f2/code.ts"
expect "F2 secret-negative passes" 0 bash "$ROOT/scripts/check-no-secrets.sh" "$TMP/f2"

# F3: state with a field outside the allowlist (+ a secret-looking value).
mkdir -p "$TMP/f3/state"
cp "$ROOT/tests/fixtures/security/state-out-of-allowlist.json" "$TMP/f3/state/state.json"
expect "F3 state-out-of-allowlist fails" 1 node "$ROOT/scripts/check-state-schema.js" "$TMP/f3/state"

# F4: clean state (valid allowlist fields, demo-labelled) passes.
mkdir -p "$TMP/f4/state-demo"
cp "$ROOT/tests/fixtures/security/state-clean.json" "$TMP/f4/state-demo/state.json"
cp "$ROOT/tests/fixtures/security/decisions-clean.jsonl" "$TMP/f4/state-demo/decisions.jsonl"
expect "F4 state-clean passes" 0 node "$ROOT/scripts/check-state-schema.js" "$TMP/f4/state-demo"

# F5: a Gemini-style key in Worker code fails (built at run time, never committed).
mkdir -p "$TMP/f5/worker"
printf 'const k = "%s%s";\n' "AIza" "$(head -c 35 /dev/zero | tr '\0' 'x')" > "$TMP/f5/worker/guardian-api.js"
expect "F5 gemini-key fails" 1 bash "$ROOT/scripts/check-no-secrets.sh" "$TMP/f5"

# F6: a wrangler .dev.vars file in the tree fails, even empty.
mkdir -p "$TMP/f6/worker"
touch "$TMP/f6/worker/.dev.vars"
expect "F6 dev-vars-file fails" 1 bash "$ROOT/scripts/check-no-secrets.sh" "$TMP/f6"

if [ "$FAIL" -eq 1 ]; then
  echo "test-security-checks: FAIL"
  exit 1
fi
echo "test-security-checks: OK — all 6 fixtures gave the expected verdict."
exit 0
