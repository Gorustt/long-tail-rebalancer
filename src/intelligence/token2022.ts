/**
 * Token-2022 trap scan t22-v1 (P0-6).
 *
 * One Solana RPC read per mint (getMultipleAccounts, jsonParsed). When the
 * mint is owned by the Token-2022 program, its extensions are read:
 *  - trap extensions (permanent delegate, non-transferable, frozen by
 *    default, pausable, transfer hook to a program not on the known list)
 *    are a hard danger: every preset says Avoid;
 *  - a transfer fee is flagged with its rate and who can change it.
 * An unreadable mint is "not checked", never a danger.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';

export const TOKEN2022_CONFIG_PATH = 'config/token2022.json';
export const T22_SOURCE = 'Solana RPC getMultipleAccounts (jsonParsed) on the token mint';

export type TrapCode = 'permanentDelegate' | 'nonTransferable' | 'defaultAccountStateFrozen' | 'pausable' | 'transferHook';

export interface Token2022Config {
  version: string;
  changelog: string[];
  programs: { token: string; token2022: string };
  traps: Record<TrapCode, string>;
  knownTransferHookPrograms: string[];
  read: { batchSize: number; maxMints: number; spacingMs: number };
}

export function loadToken2022Config(filePath: string): { cfg: Token2022Config; sha256: string } {
  const raw = fs.readFileSync(filePath);
  return { cfg: JSON.parse(raw.toString('utf8')) as Token2022Config, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

export interface TransferFee {
  bps: number;
  maxFee: string | null;
  /** Wallet that can change the fee; null = nobody can. */
  authority: string | null;
}

export interface MintScan {
  /** 'token' (classic SPL), 'token2022', 'other' (not a token mint), or null when unreadable. */
  program: 'token' | 'token2022' | 'other' | null;
  traps: { code: TrapCode; text: string }[];
  fee: TransferFee | null;
  /** Other Token-2022 extensions present (plain names), for the token page. */
  extensions: string[];
  /** Plain-language notes that are not dangers (e.g. a hook authority that could add one later). */
  notes: string[];
  /**
   * True when a Token-2022 mint's extensions could not be fully read (the
   * RPC returned an empty list or an unparseable entry; some node versions
   * hide every extension when one is unknown). Not checked, never a danger.
   */
  unchecked?: boolean;
}

interface ParsedExt {
  extension?: string;
  state?: Record<string, unknown>;
}

/** Account as returned by getMultipleAccounts with encoding jsonParsed. */
export interface ParsedMintAccount {
  owner?: string;
  data?: unknown;
}

const s = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

function fmtBps(bps: number): string {
  const pct = bps / 100;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(2).replace(/0+$/, '')}%`;
}

export function short(addr: string): string {
  return addr.length > 10 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}

/** Plain text for the fee flag, e.g. "Transfer fee 2% on every move; 7xKX…AsU can change it". */
export function feeText(fee: TransferFee): string {
  return `Transfer fee ${fmtBps(fee.bps)} on every transfer, including sells; ${fee.authority ? `${short(fee.authority)} can change it` : 'nobody can change it'}`;
}

/** Classify one mint account. `acct` null = unreadable (RPC gap) -> program null. */
export function classifyMint(acct: ParsedMintAccount | null | undefined, cfg: Token2022Config): MintScan {
  const out: MintScan = { program: null, traps: [], fee: null, extensions: [], notes: [] };
  if (!acct || typeof acct.owner !== 'string') return out;
  if (acct.owner === cfg.programs.token) {
    out.program = 'token';
    return out;
  }
  if (acct.owner !== cfg.programs.token2022) {
    out.program = 'other';
    return out;
  }
  out.program = 'token2022';
  const data = acct.data as { parsed?: { type?: string; info?: { extensions?: ParsedExt[] } } } | undefined;
  const exts = data?.parsed?.info?.extensions ?? [];
  if (exts.length === 0) {
    out.unchecked = true;
    out.notes.push("Guardian couldn't read this token's Token-2022 extensions, so the trap check didn't run");
    return out;
  }
  const trap = (code: TrapCode) => {
    if (!out.traps.some((t) => t.code === code)) out.traps.push({ code, text: cfg.traps[code] });
  };
  for (const e of exts) {
    const st = e.state ?? {};
    switch (e.extension) {
      case 'permanentDelegate':
        if (s(st.delegate)) trap('permanentDelegate');
        else out.extensions.push('permanent delegate (none set)');
        break;
      case 'nonTransferable':
        trap('nonTransferable');
        break;
      case 'defaultAccountState':
        if (String(st.accountState).toLowerCase() === 'frozen') trap('defaultAccountStateFrozen');
        else out.extensions.push('default account state');
        break;
      case 'pausableConfig':
      case 'pausable':
        if (s(st.authority) || st.paused === true) trap('pausable');
        else out.extensions.push('pausable (no authority)');
        break;
      case 'transferHook': {
        const prog = s(st.programId);
        if (prog && !cfg.knownTransferHookPrograms.includes(prog)) trap('transferHook');
        else if (prog) out.extensions.push('transfer hook (known program)');
        else if (s(st.authority)) out.notes.push(`No transfer hook now, but ${short(String(st.authority))} can add one later`);
        else out.extensions.push('transfer hook (none set)');
        break;
      }
      case 'transferFeeConfig': {
        const nf = (st.newerTransferFee ?? {}) as Record<string, unknown>;
        const bps = Number(nf.transferFeeBasisPoints);
        const auth = s(st.transferFeeConfigAuthority);
        if (Number.isFinite(bps) && (bps > 0 || auth)) {
          out.fee = { bps, maxFee: nf.maximumFee == null ? null : String(nf.maximumFee), authority: auth };
        } else {
          out.extensions.push('transfer fee (0%, fixed)');
        }
        break;
      }
      case 'unparseableExtension':
        out.unchecked = true;
        out.notes.push('One Token-2022 extension could not be read, so the trap check is incomplete');
        break;
      default:
        if (e.extension) out.extensions.push(e.extension.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase());
    }
  }
  return out;
}

export interface T22File {
  version: string;
  configHash: string;
  lockedAt: string | null;
  generatedAt: string;
  source: string;
  counts?: {
    scanned: number;
    token2022: number;
    traps: number;
    fees: number;
    unreadable: number;
    /** The same scan over every mint in the flag log (backtest comparison). */
    backtest?: { flaggedMints: number; token2022: number; withTrap: number; withFee: number; unreadable: number };
  };
  tokens: Record<string, MintScan>;
  note?: string;
}

export interface RadarTokenLike {
  mint: string;
  dangers?: string[];
  safetyReasons?: string[];
  presets?: Record<string, { verdict?: string; reason?: string }>;
  brief?: { reds?: { text: string; source?: string }[]; [k: string]: unknown };
  token2022?: unknown;
  [k: string]: unknown;
}

/**
 * Apply the scan to radar snapshot tokens (in place). A trap adds the danger
 * code `t22:<code>`, fails every preset with a plain reason and leads the
 * brief's red list. A fee is attached for the token page. Returns how many
 * tokens got a trap.
 */
export function applyToRadar(tokens: RadarTokenLike[], scans: Record<string, MintScan>): number {
  let n = 0;
  for (const t of tokens) {
    const sc = scans[t.mint];
    if (!sc || sc.program !== 'token2022') continue;
    t.token2022 = { traps: sc.traps.map((x) => x.text), fee: sc.fee, extensions: sc.extensions, notes: sc.notes, unchecked: sc.unchecked === true };
    if (sc.fee) {
      t.safetyReasons = [feeText(sc.fee), ...(t.safetyReasons ?? []).filter((r) => !r.startsWith('Transfer fee '))];
    }
    if (sc.traps.length === 0) continue;
    n += 1;
    const codes = sc.traps.map((x) => `t22:${x.code}`);
    t.dangers = [...(t.dangers ?? []).filter((d) => !d.startsWith('t22:')), ...codes];
    const reason = `Danger: Token-2022 trap (${sc.traps[0].text.toLowerCase()})`;
    const presets = t.presets ?? {};
    for (const k of Object.keys(presets)) presets[k] = { ...presets[k], verdict: 'fail', reason };
    t.presets = presets;
    const reds = (t.brief?.reds ?? []).filter((r) => r.source !== 'Solana RPC (Token-2022)');
    t.brief = { ...(t.brief ?? {}), reds: [...sc.traps.map((x) => ({ text: x.text, source: 'Solana RPC (Token-2022)' })), ...reds] };
  }
  return n;
}
