/**
 * Telegram alerts (optional). No-op when TELEGRAM_BOT_TOKEN / CHAT_ID
 * are unset — the decision log is the primary record either way.
 */

export async function sendTelegram(message: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      body: JSON.stringify({ chat_id: chatId, parse_mode: 'HTML', text: message }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function formatDecisionAlert(
  decision: string,
  reason: string,
  trades: { from: string; to: string; amountUsd: number }[],
  txSignatures: string[],
): string {
  const lines = [`<b>Long Tail Rebalancer — ${decision}</b>`, reason];
  for (const t of trades) lines.push(`• Swap $${t.amountUsd} ${t.from} → ${t.to}`);
  for (const sig of txSignatures) lines.push(`• tx: <code>${sig}</code>`);
  return lines.join('\n');
}
