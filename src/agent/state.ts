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
}

export function defaultState(): AgentState {
  return { lastDcaAtMs: null, version: 1 };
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
        lastDcaAtMs: typeof parsed.lastDcaAtMs === 'number' ? parsed.lastDcaAtMs : null,
      },
      stateKnown: true,
    };
  } catch {
    return { state: defaultState(), stateKnown: false };
  }
}

export function saveAgentState(stateDir: string, state: AgentState): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify(state, null, 2));
}
