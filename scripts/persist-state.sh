#!/usr/bin/env bash
# persist-state.sh — persist Guardian state to the private storage repo.
#
# Standalone helper (Item 5 / Storage A7 Option B). NOT wired into any
# workflow. Commits and pushes ONLY state.json, decisions.jsonl,
# intents.json and approvals.json from STATE_DIR (default: state) —
# explicit `git add` of those files only, never `git add -A`.
#
# Required env:
#   STORAGE_REPO_URL   — git SSH URL of the private storage repo.
#   STORAGE_DEPLOY_KEY — path to the SSH private key file. The key
#                        value is NEVER printed.
# Optional env:
#   STATE_DIR          — directory holding the state files (default: state).
#   STORAGE_BRANCH     — branch to push (default: main).
#
# Behaviour: push retries up to 3x ONLY on transient errors; on
# conflict (non-fast-forward / rejected push) it aborts non-zero —
# never force-pushes, never overwrites remote state.
set -euo pipefail

: "${STORAGE_REPO_URL:?STORAGE_REPO_URL is not set — refusing to persist state.}"
: "${STORAGE_DEPLOY_KEY:?STORAGE_DEPLOY_KEY is not set — refusing to persist state.}"
STATE_DIR="${STATE_DIR:-state}"
STORAGE_BRANCH="${STORAGE_BRANCH:-main}"

if [ ! -f "$STORAGE_DEPLOY_KEY" ]; then
  echo "error: STORAGE_DEPLOY_KEY file not found: $STORAGE_DEPLOY_KEY" >&2
  exit 1
fi
if [ ! -d "$STATE_DIR/.git" ]; then
  echo "error: $STATE_DIR is not a git checkout (run restore-state.sh first) — refusing to persist." >&2
  exit 1
fi

KEY_FILE="$(mktemp)"
SSH_CONFIG="$(mktemp)"
cleanup() {
  rm -f "$KEY_FILE" "$SSH_CONFIG"
}
trap cleanup EXIT

cp "$STORAGE_DEPLOY_KEY" "$KEY_FILE"
chmod 0600 "$KEY_FILE"
printf 'Host *\n  StrictHostKeyChecking accept-new\n  IdentityFile %s\n  IdentitiesOnly yes\n' "$KEY_FILE" > "$SSH_CONFIG"

export GIT_SSH_COMMAND="ssh -F $SSH_CONFIG"

cd "$STATE_DIR"
git add state.json decisions.jsonl intents.json approvals.json
if git diff --cached --quiet; then
  echo "No state changes to persist."
  exit 0
fi
git commit -m "guardian state update"
# Push with retry (up to 3 attempts) ONLY on transient errors.
# A rejected (non-fast-forward) push is a conflict: abort, never force-push.
attempt=1
while [ "$attempt" -le 3 ]; do
  if git push origin "$STORAGE_BRANCH"; then
    echo "State persisted to $STORAGE_REPO_URL ($STORAGE_BRANCH)."
    exit 0
  fi
  push_status=$?
  # Detect a conflict rejection: the remote is ahead. Abort at once.
  if git fetch origin "$STORAGE_BRANCH" && ! git merge-base --is-ancestor "origin/$STORAGE_BRANCH" HEAD; then
    echo "error: push rejected — remote $STORAGE_BRANCH is ahead (conflict). Aborting; resolve manually, never force-push." >&2
    exit 1
  fi
  echo "Push attempt $attempt failed (transient?) — retrying..." >&2
  attempt=$((attempt + 1))
  sleep 2
done
echo "error: push failed after 3 attempts — aborting." >&2
exit 1
