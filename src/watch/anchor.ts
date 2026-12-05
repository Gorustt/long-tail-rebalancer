/**
 * Guardian Watch — devnet anchor of the watch log tip.
 *
 * Memo text: "guardian-watch|rules=<version>:<rulesHash>|tip=<tipHash>|rows=<n>".
 * One memo per new tip, at most once per `minIntervalMs` (hourly from
 * the collector). The FIRST memo also pre-registers the rules: its
 * rules hash is on devnet before any later alert, so the rules can't
 * be tuned after the fact without it showing.
 *
 * Devnet only: the connection passed in must be a devnet RPC; the only
 * transaction is a memo (no transfers).
 */
import * as fs from 'fs';
import * as path from 'path';
import { Connection, Keypair } from '@solana/web3.js';
import { sendMemo } from '../decision/memo';
import { readWatchLog, tipHash, verifyWatchLog } from './store';

export interface WatchAnchorRow {
  anchoredAt: string;
  tipHash: string;
  rows: number;
  rulesVersion: string;
  rulesHash: string;
  memo: string;
  memoTx: string | null;
  status: 'sent' | 'failed';
}

function anchorsPath(dir: string): string {
  return path.join(dir, 'anchors.jsonl');
}

export function readWatchAnchors(dir: string): WatchAnchorRow[] {
  try {
    return fs
      .readFileSync(anchorsPath(dir), 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as WatchAnchorRow);
  } catch {
    return [];
  }
}

export function watchMemoText(rulesVersion: string, rulesHash: string, tip: string, rows: number): string {
  return `guardian-watch|rules=${rulesVersion}:${rulesHash}|tip=${tip}|rows=${rows}`;
}

/** Is an anchor due? (new tip, and the last sent anchor is older than minIntervalMs) */
export function anchorDue(anchors: WatchAnchorRow[], tip: string, nowMs: number, minIntervalMs: number): boolean {
  const sent = anchors.filter((a) => a.status === 'sent');
  const last = sent[sent.length - 1];
  if (last === undefined) return true;
  if (last.tipHash === tip) return false;
  return nowMs - Date.parse(last.anchoredAt) >= minIntervalMs;
}

export async function anchorWatchLog(
  connection: Connection,
  keypair: Keypair,
  dir: string,
  rules: { version: string; hash: string },
  nowMs: number,
  minIntervalMs = 55 * 60_000,
  send: typeof sendMemo = sendMemo,
): Promise<WatchAnchorRow | null> {
  const log = readWatchLog(dir);
  if (!verifyWatchLog(log)) throw new Error('watch log chain is broken — not anchoring');
  const tip = tipHash(log);
  if (!anchorDue(readWatchAnchors(dir), tip, nowMs, minIntervalMs)) return null;
  const memo = watchMemoText(rules.version, rules.hash, tip, log.length);
  let memoTx: string | null = null;
  try {
    memoTx = await send(connection, keypair, memo);
  } catch {
    memoTx = null;
  }
  const row: WatchAnchorRow = {
    anchoredAt: new Date(nowMs).toISOString(),
    tipHash: tip,
    rows: log.length,
    rulesVersion: rules.version,
    rulesHash: rules.hash,
    memo,
    memoTx,
    status: memoTx === null ? 'failed' : 'sent',
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(anchorsPath(dir), JSON.stringify(row) + '\n', 'utf8');
  return row;
}
