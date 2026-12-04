/**
 * Persistent agent state (state/state.json).
 *
 * The state file is the agent's memory across cron runs: when the last
 * DCA fired, the last actioned decision, and the last confirmed
 * transaction. The dashboard also reads it.
 *
 * Fail-closed rule: if the state file is missing or unreadable, the
 * caller MUST NOT treat "never" as "due now" — DCA is anchored at the
 * current time instead of firing (see policy.decideDca). A missing
 * state file therefore never causes a trade by itself.
 *
 * Item 5 (A7 Option B / D-P0-3 Policy B): every state write is ATOMIC
 * (tmp file in the same directory + fsync + rename), so a crash
 * mid-write can never leave a torn state.json behind — the previous
 * good state survives. `pendingUnknownTx` tracks intentIds whose
 * outcome is UNKNOWN (recomputed from intents.json on every save);
 * Item 6 reconciliation resolves them. `cycleSeq` counts committed
 * cycles; `lastScheduledCycle` records the last scheduled-run cycle
 * start, and `cycleGapAlarm` warns when scheduled runs stop arriving.
 */
import * as fs from 'fs';
import * as path from 'path';

export interface AgentState {
  version: number;
  /**
   * ms epoch of the last DCA that was planned (dry-run) or confirmed
   * (live). null = DCA has never run; the caller anchors it at nowMs.
   */
  lastDcaAtMs: number | null;
  lastCycle?: string;
  totalUsd?: number;
  priceSource?: string;
  holdings?: unknown;
  trips?: unknown;
  /** ISO timestamp of the last cycle that planned/confirmed a trade. */
  lastActionAt?: string | null;
  /** Signature of the last CONFIRMED transaction (never a merely-sent one). */
  lastTxSignature?: string | null;
  /** IntentIds with outcome unknown (recomputed from intents; kept in sync on save). */
  pendingUnknownTx?: string[];
  /** Cycle id of the last committed cycle. */
  lastCycleId?: string;
  /** Counter of committed cycles (incremented only when a cycle reaches the state save). */
  cycleSeq?: number;
  /**
   * ISO timestamp of the last cycle start; set ONLY when
   * process.env.GITHUB_EVENT_NAME === 'schedule'.
   */
  lastScheduledCycle?: string;
}

export function defaultState(): AgentState {
  return { cycleSeq: 0, lastDcaAtMs: null, pendingUnknownTx: [], version: 1 };
}

/**
 * Atomically write `data` to `filePath`: create the parent directory,
 * write a temp file in the SAME directory, fsync the file, then rename
 * over the target. A crash before the rename leaves the old file
 * intact; a crash after it leaves the new file complete. The temp
 * file name is unique per call (pid + random) so concurrent writers
 * cannot collide. The directory fsync is best-effort (ignored on
 * filesystems that do not support it).
 */
export function atomicWriteFile(filePath: string, data: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
  try {
    const dirFd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // Best-effort directory fsync only — ignore errors.
  }
}

/** `p0-<ISO ms>-<6 lowercase hex>`; the hex suffix keeps ids unique within a millisecond. */
export function generateCycleId(nowMs: number): string {
  const hex = Math.floor(Math.random() * 0xffffff)
    .toString(16)
    .padStart(6, '0');
  return `p0-${new Date(nowMs).toISOString()}-${hex}`;
}

/**
 * Gap alarm for scheduled runs: alarm when `lastScheduledCycle` is set
 * and more than 15 minutes have passed since it. An unset or
 * unparseable timestamp never alarms (gapMs null).
 */
export function cycleGapAlarm(state: AgentState, nowMs: number): { gapMs: number | null; alarm: boolean } {
  if (!state.lastScheduledCycle) return { alarm: false, gapMs: null };
  const lastMs = Date.parse(state.lastScheduledCycle);
  if (Number.isNaN(lastMs)) return { alarm: false, gapMs: null };
  const gapMs = nowMs - lastMs;
  return { alarm: gapMs > 15 * 60 * 1000, gapMs };
}

/**
 * Returns the stored state plus whether a state file actually existed
 * and parsed. stateKnown=false means "no usable memory" — callers must
 * anchor schedules, never fire on first sight.
 */
export function loadAgentState(stateDir: string): { state: AgentState; stateKnown: boolean } {
  const file = path.join(stateDir, 'state.json');
  try {
    if (!fs.existsSync(file)) return { state: defaultState(), stateKnown: false };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<AgentState>;
    if (typeof parsed !== 'object' || parsed === null) return { state: defaultState(), stateKnown: false };
    return {
      state: {
        ...defaultState(),
        ...parsed,
        cycleSeq: typeof parsed.cycleSeq === 'number' ? parsed.cycleSeq : 0,
        lastCycleId: typeof parsed.lastCycleId === 'string' ? parsed.lastCycleId : undefined,
        lastDcaAtMs: typeof parsed.lastDcaAtMs === 'number' ? parsed.lastDcaAtMs : null,
        lastScheduledCycle: typeof parsed.lastScheduledCycle === 'string' ? parsed.lastScheduledCycle : undefined,
        pendingUnknownTx: Array.isArray(parsed.pendingUnknownTx) ? parsed.pendingUnknownTx.filter((x): x is string => typeof x === 'string') : [],
      },
      stateKnown: true,
    };
  } catch {
    return { state: defaultState(), stateKnown: false };
  }
}

export function saveAgentState(stateDir: string, state: AgentState): void {
  atomicWriteFile(path.join(stateDir, 'state.json'), JSON.stringify(state, null, 2));
}
