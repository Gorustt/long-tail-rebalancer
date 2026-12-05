#!/usr/bin/env bash
# sync-data-branch.sh — push a local radar state to the `guardian-data`
# branch after each radar cycle, for a machine that runs the radar
# itself (for example when the CoinGecko key lives on that machine
# and not in the GitHub repo secrets).
#
# Run from the repo root on the machine that holds the state, after
# `bash scripts/seed-data-branch.sh` has created the branch once:
#   bash scripts/sync-data-branch.sh [stateDir]     (default: state)
#
# Safety, same rules as the seed script and the collector workflow:
# - Verifies the local flag hash chain first; refuses on a broken chain.
# - Append-only: every log file already on guardian-data must be an
#   exact prefix of the local file. If the branch holds rows the local
#   state does not (another writer, a rewrite), it refuses.
# - Copies ONLY the radar data logs (allowlist), never .env or keys.
# - Scans the copy for secret-like text; refuses on any hit.
# - Plain push, never a force-push. A rejected push just fails this
#   run; the next run tries again.
# Only one writer should feed guardian-data: either this script or the
# GitHub Actions collector (which skips while no COINGECKO_API_KEY
# secret is set).
set -euo pipefail

STATE_DIR="${1:-state}"
BRANCH=guardian-data
DIRS="flags outcomes universe snapshots flag-anchors decision-records history discovery"
[ -d "$STATE_DIR/flags" ] || { echo "error: $STATE_DIR/flags not found — wrong state dir?" >&2; exit 1; }
STATE_DIR="$(cd "$STATE_DIR" && pwd)"

if ! git ls-remote --exit-code --heads origin "$BRANCH" >/dev/null 2>&1; then
  echo "error: $BRANCH does not exist on origin yet — run scripts/seed-data-branch.sh first." >&2
  exit 1
fi

npm run build >/dev/null
if ! node dist/scripts/backtest.js --stateDir "$STATE_DIR" >/dev/null; then
  echo "error: the local flag hash chain does not verify — refusing to sync." >&2
  exit 1
fi

ROOT="$(pwd)"
WORK="$(mktemp -d)"
cleanup() {
  cd "$ROOT"
  git worktree remove --force "$WORK" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
git fetch -q origin "$BRANCH"
rmdir "$WORK"
git worktree add -q --detach "$WORK" FETCH_HEAD

# Append-only check: each log row already published must still be there, unchanged.
for d in $DIRS; do
  [ -d "$WORK/state/$d" ] || continue
  while IFS= read -r -d '' remote; do
    rel="${remote#"$WORK/state/"}"
    local_file="$STATE_DIR/$rel"
    if [ ! -f "$local_file" ]; then
      echo "error: $rel is on $BRANCH but not in the local state — refusing (would drop published rows)." >&2
      exit 1
    fi
    size=$(wc -c < "$remote")
    if ! cmp -s -n "$size" "$remote" "$local_file"; then
      echo "error: $rel on $BRANCH is not a prefix of the local file — refusing (append-only)." >&2
      exit 1
    fi
  done < <(find "$WORK/state/$d" -type f -name '*.jsonl' -print0)
done

mkdir -p "$WORK/state"
for d in $DIRS; do
  if [ -d "$STATE_DIR/$d" ]; then
    rm -rf "$WORK/state/$d"
    cp -a "$STATE_DIR/$d" "$WORK/state/$d"
  fi
done
for f in intelligence.json quota-counter.json; do
  if [ -f "$STATE_DIR/$f" ]; then cp "$STATE_DIR/$f" "$WORK/state/$f"; fi
done
rm -rf "$WORK/state/history/.staging"
find "$WORK/state" \( -name .lock -o -name .maintenance-lock \) -delete
rm -rf "$WORK/snapshot"
node dist/scripts/export-snapshot.js --stateDir "$WORK/state" --out "$WORK/snapshot"
bash scripts/check-no-secrets.sh "$WORK" || { echo "error: secret-like text found — refusing to sync." >&2; exit 1; }

cd "$WORK"
git add -A state snapshot
if git diff --cached --quiet; then
  echo "Nothing new to sync."
  exit 0
fi
git commit -q -m "data: sync from local radar ($(date -u +%Y-%m-%dT%H:%MZ))"
git push -q origin "HEAD:refs/heads/$BRANCH"
echo "Synced $BRANCH: $(cat state/flags/*.jsonl 2>/dev/null | grep -c . || true) flag rows."
