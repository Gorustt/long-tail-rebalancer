/**
 * Append-only decision log. Every cycle writes one JSON line with the
 * trigger numbers, the trades, and (in live mode) the tx signatures.
 * This log is the agent's receipts: judges can audit every action.
 */
import * as fs from 'fs';
import * as path from 'path';

export interface TxOutcome {
  signature: string;
  /** 'unknown' = sent but confirmation timed out — never a success. */
  outcome: 'confirmed' | 'failed' | 'unknown';
  error?: string;
}

export interface LogEntry {
  timestamp: string;
  mode: 'demo' | 'pro';
  execution: 'dry-run' | 'live';
  decision: string;
  reason: string;
  details: Record<string, unknown>;
  trades: unknown[];
  /** All signatures that were SENT (confirmed or not). */
  txSignatures: string[];
  /** Signatures verified CONFIRMED on-chain (receipt checked). */
  txConfirmed: string[];
  /** Per-signature confirmation outcomes (confirmed / failed / unknown). */
  txOutcomes: TxOutcome[];
  /** True when DCA was halted this cycle because the breaker tripped. */
  dcaHalted?: boolean;
  breakerTrips: unknown[];
  smartMoneySignals: unknown[];
  totalUsd: number;
  /** Item 5 (A7 Option B): cycle/intent/approval traceability. All optional — existing callers keep compiling. */
  cycleId?: string;
  chain?: string;
  requestId?: string;
  router?: string;
  riskScore?: unknown;
  recommendedExit?: unknown;
  revalidation?: unknown;
  approvalId?: string;
  intentId?: string;
}

export class DecisionLog {
  private file: string;

  constructor(stateDir: string) {
    fs.mkdirSync(stateDir, { recursive: true });
    this.file = path.join(stateDir, 'decisions.jsonl');
  }

  /**
   * Append with fsync (Item 5, D-18): open/write/fsync/close, so a
   * logged decision survives a crash. The audit trail is fail-closed:
   * readAll still throws on an unparseable line — a corrupt log must
   * abort, never silently drop decisions.
   */
  append(entry: LogEntry): void {
    const fd = fs.openSync(this.file, 'a');
    try {
      fs.writeSync(fd, JSON.stringify(entry) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  readAll(): LogEntry[] {
    if (!fs.existsSync(this.file)) return [];
    return fs
      .readFileSync(this.file, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogEntry);
  }

  get path(): string {
    return this.file;
  }
}
