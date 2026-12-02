#!/bin/bash
# run-radar-locked.sh — run the Meme Radar under the S1 cycle lock.
#
# Lock: kernel advisory flock(1), held by the wrapper for the whole
# Node run. The kernel releases it when the process (or the machine)
# stops — there is no stale lock to clean up, and the lock file is
# NEVER unlinked. A second writer is refused with exit code 3.
#
# Primary:  flock -n -F -E 3  (no-fork: the worker IS the lock holder;
#           needs util-linux >= 2.37). -n = non-blocking, -E 3 = exit 3
#           when the lock is held (the design's exit-code contract).
# Fallback: fd+exec pattern (same guarantee, no separate flock parent).
#           Used automatically when flock -F is unavailable.
#
# The wrapper sets S1_LOCK_HELD=cycle; the history writer refuses to
# touch history without it (accidental-bypass guard). A deliberate fake
# by the machine owner voids the single-writer guarantee (documented).
#
# The history dir is resolved from the working directory (matching the
# radar CLI, which writes state/ under the cwd). Run this script from
# the repo root.
#
# Two-lock pattern (for restore, Stage 6 — documented here, not used
# by the radar): acquire the cycle lock first, then the maintenance
# lock, on separate fds, in the same shell:
#   exec 9>>"$HISTORY_DIR/.lock"
#   flock -n 9 || exit 3
#   exec 8>>"$HISTORY_DIR/.maintenance-lock"
#   flock -n 8 || exit 3
#   export S1_LOCK_HELD=cycle
#   exec node ...   # restore holds BOTH locks; only restore holds both,
#                   # so no deadlock. Failure to acquire either lock
#                   # aborts the restore with nothing changed.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HISTORY_DIR="$(pwd)/state/history"
LOCK_FILE="$HISTORY_DIR/.lock"
CLI="${RADAR_CLI:-$ROOT/dist/src/intelligence/cli.js}"

mkdir -p "$HISTORY_DIR"
export S1_LOCK_HELD=cycle

if flock --help 2>&1 | grep -q 'no-fork'; then
  exec flock -n -F -E 3 "$LOCK_FILE" node "$CLI" "$@"
else
  # Fallback: fd+exec (no -F support). The worker holds fd 9; the lock
  # is released when the worker exits, even if a helper is still running.
  exec 9>>"$LOCK_FILE"
  flock -n 9 || exit 3
  exec node "$CLI" "$@"
fi
