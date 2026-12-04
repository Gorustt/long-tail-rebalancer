#!/usr/bin/env bash
# restore-state.sh — restore Guardian state from the private storage repo.
#
# Standalone helper (Item 5 / Storage A7 Option B). NOT wired into any
# workflow. Restores state.json, decisions.jsonl, intents.json and
# approvals.json into STATE_DIR (default: state) from the storage repo
# given by STORAGE_REPO_URL, using the deploy key in STORAGE_DEPLOY_KEY.
#
# Required env:
#   STORAGE_REPO_URL   — git SSH URL of the private storage repo.
#   STORAGE_DEPLOY_KEY — path to the SSH private key file (read-only
#                        deploy key). The key value is NEVER printed.
# Optional env:
#   STATE_DIR          — destination directory (default: state).
#   STORAGE_BRANCH     — branch to restore (default: main).
#
# Behaviour: if STATE_DIR already contains a .git checkout of the
# storage repo, fetch + reset it; otherwise clone fresh. The key is
# used only via GIT_SSH_COMMAND with a temp ssh config
# (StrictHostKeyChecking=accept-new); the temp files are deleted on exit.
set -euo pipefail

: "${STORAGE_REPO_URL:?STORAGE_REPO_URL is not set — refusing to restore state.}"
: "${STORAGE_DEPLOY_KEY:?STORAGE_DEPLOY_KEY is not set — refusing to restore state.}"
STATE_DIR="${STATE_DIR:-state}"
STORAGE_BRANCH="${STORAGE_BRANCH:-main}"

if [ ! -f "$STORAGE_DEPLOY_KEY" ]; then
  echo "error: STORAGE_DEPLOY_KEY file not found: $STORAGE_DEPLOY_KEY" >&2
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

if [ -d "$STATE_DIR/.git" ]; then
  git -C "$STATE_DIR" fetch origin "$STORAGE_BRANCH"
  git -C "$STATE_DIR" reset --hard "origin/$STORAGE_BRANCH"
else
  rm -rf "$STATE_DIR"
  git clone --depth 1 --branch "$STORAGE_BRANCH" "$STORAGE_REPO_URL" "$STATE_DIR"
fi

echo "State restored into $STATE_DIR from $STORAGE_REPO_URL ($STORAGE_BRANCH)."
