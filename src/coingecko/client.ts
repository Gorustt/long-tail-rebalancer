/**
 * CoinGecko API client.
 *
 * Two modes, one switch:
 *  - No key  -> FREE Demo endpoints at api.coingecko.com/api/v3 (keyless).
 *  - Key set -> Pro endpoints at pro-api.coingecko.com/api/v3 with the
 *    x-cg-pro-api-key header (the hackathon Analyst key, when it arrives).
 *
 * The agent's core loop only needs Demo endpoints, so it runs fully
 * before the key arrives. Pro-only calls are guarded: they throw a
 * ProEndpointError instead of failing silently, so callers can degrade
 * gracefully (see src/agent/policy.ts circuit breaker).
 */

const DEMO_BASE = 'https://api.coingecko.com/api/v3';
const PRO_BASE = 'https://pro-api.coingecko.com/api/v3';

export class ProEndpointError extends Error {
  constructor(endpoint: string) {
    super(`Pro-only endpoint ${endpoint} needs COINGECKO_API_KEY (Analyst key not set yet)`);
    this.name = 'ProEndpointError';
  }
}

export class CoinGeckoClient {
  private base: string;
  private apiKey: string | undefined;
  private calls = 0;

  constructor(apiKey?: string) {
    this.apiKey = apiKey || process.env.COINGECKO_API_KEY || undefined;
    this.base = this.apiKey ? PRO_BASE : DEMO_BASE;
  }

  get mode(): 'demo' | 'pro' {
    return this.apiKey ? 'pro' : 'demo';
  }

  get callCount(): number {
    return this.calls;
  }

  /** Raw GET with retry on 429/5xx (honours Retry-After when present). */
  async get<T>(path: string, params: Record<string, string> = {}, opts: { proOnly?: boolean } = {}): Promise<T> {
    if (opts.proOnly && !this.apiKey) throw new ProEndpointError(path);
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    let lastErr: Error | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      this.calls++;
      const res = await fetch(url.toString(), {
        headers: this.apiKey ? { 'x-cg-pro-api-key': this.apiKey } : {},
      });
      if (res.ok) return (await res.json()) as T;
      if (res.status === 429 || res.status >= 500) {
        const waitMs = Number(res.headers.get('retry-after') || '2') * 1000 * (attempt + 1);
        lastErr = new Error(`CoinGecko ${res.status} on ${path} (attempt ${attempt + 1}/3)`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw new Error(`CoinGecko ${res.status} on ${path}: ${(await res.text()).slice(0, 200)}`);
    }
    throw lastErr ?? new Error(`CoinGecko request failed: ${path}`);
  }

  /** API usage monitor (Pro-only, GET /key). Returns null in demo mode. */
  async usage(): Promise<{ plan: string; monthly_call_credit: number; total_call_used: number } | null> {
    if (!this.apiKey) return null;
    return this.get('/key');
  }
}
