#!/usr/bin/env bash
# pre-commit.sh — local gate: typecheck + tests + both sanitisation scripts.
# The git hook .githooks/pre-commit calls this. CI runs the same checks.
set -e
cd "$(dirname "$0")/.."
npm run build >/dev/null
npm run typecheck
npm test
bash scripts/check-no-secrets.sh
node scripts/check-state-schema.js state
node scripts/check-state-schema.js state-demo
echo "pre-commit: OK — typecheck, tests and sanitisation all green."
