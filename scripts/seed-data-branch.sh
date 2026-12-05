#!/usr/bin/env bash
# seed-data-branch.sh — copy an existing radar state into the
# `guardian-data` branch once, so the Data collector workflow
# continues the SAME flag hash chain instead of starting a new one.
#
# Run from the repo root on the machine that holds the state:
#   bash scripts/seed-data-branch.sh [stateDir]     (default: state)
#
# - Verifies the flag hash chain first (npm run backtest); refuses on
#   a broken chain.
# - Copies ONLY the radar data logs (allowlist below) — never .env,
#   keys, portfolio files, analysis records or chat limits.
# - Scans the copy for secret-like text; refuses on any hit.
# - Refuses if guardian-data already exists (never overwrites, never
#   force-pushes).
set -euo pipefail

STATE_DIR="${1:-state}"
BRANCH=guardian-data
[ -d "$STATE_DIR/flags" ] || { echo "error: $STATE_DIR/flags not found — wrong state dir?" >&2; exit 1; }

if git ls-remote --exit-code --heads origin "$BRANCH" >/dev/null 2>&1; then
  echo "error: $BRANCH already exists on origin — nothing to seed (never overwritten)." >&2
  exit 1
fi

npm run build >/dev/null
if ! node dist/scripts/backtest.js --stateDir "$STATE_DIR" >/dev/null; then
  echo "error: the flag hash chain does not verify — refusing to seed." >&2
  exit 1
fi

ROOT="$(pwd)"
if git show-ref --verify --quiet "refs/heads/$BRANCH"; then
  echo "error: a local branch $BRANCH already exists — delete it first (git branch -D $BRANCH)." >&2
  exit 1
fi
WORK="$(mktemp -d)"
cleanup() {
  cd "$ROOT"
  git worktree remove --force "$WORK" >/dev/null 2>&1 || true
  rm -rf "$WORK"
  git branch -D "$BRANCH" >/dev/null 2>&1 || true
}
trap cleanup EXIT
rmdir "$WORK"
git worktree add --detach "$WORK" HEAD >/dev/null
git -C "$WORK" checkout -q --orphan "$BRANCH"
git -C "$WORK" rm -rq --cached . >/dev/null
find "$WORK" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
mkdir -p "$WORK/state"
for d in flags outcomes universe snapshots flag-anchors decision-records history discovery; do
  if [ -d "$STATE_DIR/$d" ]; then
    cp -a "$STATE_DIR/$d" "$WORK/state/$d"
  fi
done
for f in intelligence.json quota-counter.json; do
  if [ -f "$STATE_DIR/$f" ]; then cp "$STATE_DIR/$f" "$WORK/state/$f"; fi
done
rm -rf "$WORK/state/history/.staging"
find "$WORK/state" \( -name .lock -o -name .maintenance-lock \) -delete
node dist/scripts/export-snapshot.js --stateDir "$WORK/state" --out "$WORK/snapshot"
printf '# Guardian data\n\nAppend-only radar state written by the Data collector workflow. Do not edit by hand.\n' > "$WORK/README.md"
bash scripts/check-no-secrets.sh "$WORK" || { echo "error: secret-like text found — refusing to seed." >&2; exit 1; }

cd "$WORK"
git add -A
git commit -q -m "data: seed from existing radar state"
git push origin "HEAD:refs/heads/$BRANCH"
echo "Seeded $BRANCH with $(find state/flags -name '*.jsonl' | wc -l) flag day files."
