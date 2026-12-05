/**
 * Guardian Watch — tokens handed over after a buy ("watch this after
 * buying"), through the user's own Telegram bot. Zero cost, no server:
 *
 *  - The dashboard's Strategy screen links to
 *      https://t.me/<bot>?start=watch_<mint>            (or watch_<mint>_<usd>)
 *    Telegram opens the user's bot and sends "/start watch_<mint>".
 *  - Each collector run reads the bot's new messages (getUpdates) and
 *    keeps ONLY messages from TELEGRAM_CHAT_ID (the user's own chat).
 *    Anyone else who writes to the bot is ignored without a reply.
 *  - Commands: /watch <mint> [usd], /unwatch <mint>, /list, /help, and
 *    the /start deep link above.
 *
 * The list is private: it lives in WATCH_PRIVATE_DIR (never committed,
 * never exported, never printed — the Actions log is public).
 */
import * as fs from 'fs';
import * as path from 'path';
import { isMint } from './fetch';
import { safeText } from './alert';

export const MAX_HANDOFF_TOKENS = 10;
export const DEFAULT_POSITION_USD = 100;
const MAX_POSITION_USD = 1_000_000;

export interface HandoffToken {
  mint: string;
  positionUsd: number;
  addedAt: string;
}

export interface HandoffList {
  /** Next Telegram update_id to read. */
  offset: number;
  tokens: HandoffToken[];
}

export type HandoffCommand =
  | { kind: 'watch'; mint: string; positionUsd: number | null }
  | { kind: 'unwatch'; mint: string }
  | { kind: 'list' }
  | { kind: 'help' }
  | { kind: 'bad'; reason: string };

function listPath(dir: string): string {
  return path.join(dir, 'handoff.json');
}

export function readHandoff(dir: string): HandoffList {
  try {
    const raw = JSON.parse(fs.readFileSync(listPath(dir), 'utf8')) as Partial<HandoffList>;
    const tokens = Array.isArray(raw.tokens)
      ? raw.tokens.filter((t): t is HandoffToken => typeof t?.mint === 'string' && isMint(t.mint) && typeof t.positionUsd === 'number')
      : [];
    return { offset: typeof raw.offset === 'number' ? raw.offset : 0, tokens };
  } catch {
    return { offset: 0, tokens: [] };
  }
}

export function writeHandoff(dir: string, list: HandoffList): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(listPath(dir), JSON.stringify(list, null, 1) + '\n', 'utf8');
}

function usd(s: string | undefined): number | null | 'bad' {
  if (s === undefined || s === '') return null;
  const n = Number(s.replace(/^\$/, ''));
  if (!Number.isFinite(n) || n <= 0 || n > MAX_POSITION_USD) return 'bad';
  return Math.round(n * 100) / 100;
}

/** Parse one message text from the user's chat. Returns null for chatter that isn't a command. */
export function parseHandoffCommand(text: string): HandoffCommand | null {
  const parts = text.trim().split(/\s+/);
  const cmd = (parts[0] ?? '').toLowerCase().replace(/@\w+$/, '');
  if (cmd === '/start') {
    const payload = parts[1];
    if (payload === undefined) return { kind: 'help' };
    const m = /^watch_([1-9A-HJ-NP-Za-km-z]{32,44})(?:_(\d{1,7}(?:\.\d{1,2})?))?$/.exec(payload);
    if (m === null || !isMint(m[1])) return { kind: 'bad', reason: 'That link did not carry a token address.' };
    const p = usd(m[2]);
    return { kind: 'watch', mint: m[1], positionUsd: p === 'bad' ? null : p };
  }
  if (cmd === '/watch') {
    const mint = parts[1];
    if (mint === undefined || !isMint(mint)) return { kind: 'bad', reason: 'Send /watch followed by the token address, and optionally how many USD you hold.' };
    const p = usd(parts[2]);
    if (p === 'bad') return { kind: 'bad', reason: 'The USD amount should be a number like 250.' };
    return { kind: 'watch', mint, positionUsd: p };
  }
  if (cmd === '/unwatch') {
    const mint = parts[1];
    if (mint === undefined || !isMint(mint)) return { kind: 'bad', reason: 'Send /unwatch followed by the token address.' };
    return { kind: 'unwatch', mint };
  }
  if (cmd === '/list') return { kind: 'list' };
  if (cmd === '/help') return { kind: 'help' };
  return null;
}

const HELP =
  'Guardian Watch checks the tokens you hand it every 15 minutes and messages you here when it is time to get out.\n' +
  '/watch &lt;token address&gt; [usd] — watch a token you bought\n' +
  '/unwatch &lt;token address&gt; — stop watching it\n' +
  '/list — what is being watched';

function short(mint: string): string {
  return `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

/** Apply one command to the list; returns the reply text (Telegram HTML). */
export function applyHandoffCommand(list: HandoffList, c: HandoffCommand, nowIso: string): string {
  switch (c.kind) {
    case 'help':
      return HELP;
    case 'bad':
      return safeText(c.reason);
    case 'list':
      if (list.tokens.length === 0) return 'Nothing handed over yet. Send /watch &lt;token address&gt;.';
      return ['Watching:', ...list.tokens.map((t) => `• <code>${safeText(t.mint)}</code> ($${t.positionUsd})`)].join('\n');
    case 'unwatch': {
      const before = list.tokens.length;
      list.tokens = list.tokens.filter((t) => t.mint !== c.mint);
      return before === list.tokens.length ? `${short(c.mint)} was not being watched.` : `Stopped watching ${short(c.mint)}.`;
    }
    case 'watch': {
      const existing = list.tokens.find((t) => t.mint === c.mint);
      if (existing !== undefined) {
        if (c.positionUsd !== null) existing.positionUsd = c.positionUsd;
        return `Already watching ${short(c.mint)} ($${existing.positionUsd}).`;
      }
      if (list.tokens.length >= MAX_HANDOFF_TOKENS) {
        return `You're already watching ${MAX_HANDOFF_TOKENS} tokens. Send /unwatch for one first.`;
      }
      const positionUsd = c.positionUsd ?? DEFAULT_POSITION_USD;
      list.tokens.push({ mint: c.mint, positionUsd, addedAt: nowIso });
      return (
        `Watching ${short(c.mint)} from now on ($${positionUsd} position for the exit quote). ` +
        'First check within 15 minutes; you hear from me only when it looks risky.'
      );
    }
  }
}

type FetchFn = typeof fetch;

interface TgUpdate {
  update_id?: number;
  message?: { chat?: { id?: number | string }; text?: string };
}

/**
 * Read new bot messages and apply the user's commands. Never throws;
 * returns counts only (no addresses) so the caller can log them.
 */
export async function pollHandoff(
  dir: string,
  cfg: { token: string | undefined; chatId: string | undefined },
  nowIso: string,
  fetchFn: FetchFn = fetch,
): Promise<{ read: number; applied: number; ignored: number; error: string | null }> {
  const out = { read: 0, applied: 0, ignored: 0, error: null as string | null };
  if (!cfg.token || !cfg.chatId) return out;
  const list = readHandoff(dir);
  let updates: TgUpdate[];
  try {
    const res = await fetchFn(
      `https://api.telegram.org/bot${cfg.token}/getUpdates?offset=${list.offset}&timeout=0&allowed_updates=${encodeURIComponent('["message"]')}`,
    );
    const body = (await res.json()) as { ok?: boolean; result?: TgUpdate[] };
    if (!res.ok || body.ok !== true || !Array.isArray(body.result)) {
      out.error = `getUpdates HTTP ${res.status}`;
      return out;
    }
    updates = body.result;
  } catch {
    out.error = 'getUpdates failed';
    return out;
  }
  const replies: string[] = [];
  for (const u of updates) {
    if (typeof u.update_id === 'number' && u.update_id >= list.offset) list.offset = u.update_id + 1;
    out.read += 1;
    const chat = u.message?.chat?.id;
    const text = u.message?.text;
    if (chat === undefined || String(chat) !== String(cfg.chatId) || typeof text !== 'string') {
      out.ignored += 1;
      continue;
    }
    const c = parseHandoffCommand(text);
    if (c === null) continue;
    replies.push(applyHandoffCommand(list, c, nowIso));
    out.applied += 1;
  }
  writeHandoff(dir, list);
  for (const r of replies) {
    try {
      await fetchFn(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
        body: JSON.stringify({ chat_id: cfg.chatId, parse_mode: 'HTML', text: r, disable_web_page_preview: true }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      });
    } catch {
      // a lost confirmation is fine; the list is already saved
    }
  }
  return out;
}
