#!/usr/bin/env bash
# check-no-secrets.sh — fail the build if a secret value is found in the tree.
#
# Scans every text file under the given directory (default: repo root),
# excluding node_modules/, dist/, .git/ and tests/fixtures/security/ (the
# fixtures there are INTENTIONALLY secret-like test data; the harness
# test-security-checks.sh tests this script against temp copies instead).
#
# What it catches (an assignment WITH a literal value — bare names,
# identifiers and code expressions never match):
#   - COINGECKO_API_KEY / WALLET_SECRET_KEY / TELEGRAM_BOT_TOKEN /
#     TELEGRAM_CHAT_ID assigned a literal value: a quoted string of 8+
#     chars, or a bare token of 16+ chars. `= prev`, `= JSON.stringify(..)`,
#     `: undefined` and empty placeholders do NOT match (they carry no
#     literal secret).
#   - CHAT_API_KEY / CLOUDFLARE_API_TOKEN assigned a literal value; Google
#     (Gemini) keys (AIza…)
#   - CoinGecko keys (CG- + 8 or more key chars), GitHub tokens (gho_/ghp_/
#     github_pat_), OpenAI keys (sk-), Slack tokens (xox[baprs]-)
#   - PEM private-key headers
#
# What it deliberately does NOT flag:
#   - bare names with no value (process.env.X reads, .env.example empty
#     placeholders, prose mentions such as "WALLET_SECRET_KEY is set")
#   - `${{ secrets.X }}` references in the workflow (filtered out)
#   - bare base58 strings (44-char signatures/addresses collide with the
#     87-88-char private-key pattern; the schema script guards state files)
#
# Usage: bash scripts/check-no-secrets.sh [dir]
# Exit 0 = clean, 1 = secret found.
set -u
ROOT="${1:-.}"
cd "$ROOT" || exit 1

# NOTE: the key-name alternative REQUIRES [=:] after the name AND a literal
# value after it, so prose ("WALLET_SECRET_KEY is set"), reads
# (process.env.X) and test assignments (`= prev`, `: undefined`,
# `= JSON.stringify(...)`) never match.
PATTERN='(COINGECKO_API_KEY|CHAT_API_KEY|CLOUDFLARE_API_TOKEN|WALLET_SECRET_KEY|TELEGRAM_BOT_TOKEN|TELEGRAM_CHAT_ID)[\"'\'']?[[:space:]]*[=:][[:space:]]*([\"'\''][^\"'\'',[:space:]]{8,}[\"'\'']|[A-Za-z0-9_/${}:]{16,})|CG-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{30,}|gho_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY'

FOUND=0
while IFS= read -r -d '' file; do
  matches=$(grep -I -n -E "$PATTERN" "$file" 2>/dev/null | grep -v -F '${{ secrets.' || true)
  if [ -n "$matches" ]; then
    # NEVER print the matched text — it may contain the secret itself.
    # File + line numbers only; the operator inspects the file locally.
    echo "SECRET FOUND in $file (lines: $(echo "$matches" | cut -d: -f1 | tr '\n' ' '))"
    FOUND=1
  fi
done < <(find . -type f \
  -not -path './node_modules/*' \
  -not -path './dist/*' \
  -not -path './.git/*' \
  -not -path './tests/fixtures/security/*' \
  -print0)

# An env file must never be in the tree at all (even an empty one is a
# trip hazard for the next edit).
for f in .env .env.local .dev.vars worker/.dev.vars; do
  if [ -f "$f" ]; then
    echo "SECRET RISK: $f exists in the tree (env files must never be committed)."
    FOUND=1
  fi
done

if [ "$FOUND" -eq 1 ]; then
  echo "check-no-secrets: FAIL — secret pattern found (see above)."
  exit 1
fi
echo "check-no-secrets: OK — no secret pattern found."
exit 0
