// Fixture F2 — secret-negative code (reads + error text only).
// check-no-secrets.sh MUST pass on this file.
const raw = process.env.WALLET_SECRET_KEY;
if (!raw) throw new Error('WALLET_SECRET_KEY is set but could not be parsed');
const key = process.env.COINGECKO_API_KEY;
