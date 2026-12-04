/**
 * Meme Radar v0 — CoinGecko Analyst (Pro) client.
 *
 * Two transports, both sanctioned:
 *  - EnvKeyTransport: the operator/CI path. Reads the key ONLY from
 *    process.env.COINGECKO_API_KEY (the GitHub Secret in the workflow
 *    design, Tahap 2 §9). The key is never printed, never logged, never
 *    written to a file. Missing/invalid key fails hard at startup.
 *  - HelperTransport: the local agent path. Spawns the registered
 *    connector helper (custom.coingecko/bin/coingecko.py), which swaps
 *    in the real credential via the authd surrogate. The key never
 *    appears in an env var, an argument, or a log.
 *
 * No Demo fallback anywhere (Tahap 2: key missing/invalid → exit 1).
 * Retry policy (Tahap 2 §9): 429/5xx → 3 attempts, Retry-After +
 * exponential backoff (1s/2s/4s) + jitter; 404/400 → never retry.
 * Timeout 20s per attempt. Errors carry a fixed message + HTTP status
 * only — never a response body.
 */
import { spawnSync } from 'child_process';

export const PRO_BASE_URL = 'https://pro-api.coingecko.com/api/v3';

export class CoinGeckoError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'CoinGeckoError';
    this.status = status;
  }
}

export interface TransportResult {
  status: number;
  body: unknown;
}

export interface CoinGeckoTransport {
  get(path: string, params?: Record<string, string>): Promise<TransportResult>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetriableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export class EnvKeyTransport implements CoinGeckoTransport {
  private readonly apiKey: string;

  constructor(apiKey: string | undefined) {
    if (!apiKey || apiKey.trim().length === 0) {
      throw new CoinGeckoError(
        'COINGECKO_API_KEY is missing — set the env var (workflow secret) or use the connector helper transport. No Demo fallback.',
        null,
      );
    }
    this.apiKey = apiKey;
  }

  async get(path: string, params: Record<string, string> = {}): Promise<TransportResult> {
    const url = new URL(PRO_BASE_URL + path);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    let lastStatus: number | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      let response: Response;
      try {
        response = await fetch(url.toString(), {
          method: 'GET',
          headers: { Accept: 'application/json', 'x-cg-pro-api-key': this.apiKey },
          signal: AbortSignal.timeout(20_000),
        });
      } catch (err) {
        // Network failure / timeout: retry once more, then give up.
        if (attempt < 2) {
          await sleep(1000 * (attempt + 1) + Math.floor(Math.random() * 500));
          continue;
        }
        throw new CoinGeckoError(`CoinGecko request failed (network) for ${path}`, null);
      }
      lastStatus = response.status;
      if (response.ok) {
        const body: unknown = await response.json().catch(() => null);
        return { status: response.status, body };
      }
      if (!isRetriableStatus(response.status)) {
        throw new CoinGeckoError(`CoinGecko request rejected for ${path}`, response.status);
      }
      if (attempt < 2) {
        const retryAfter = response.headers.get('retry-after');
        const waitMs = retryAfter
          ? Math.min(Number(retryAfter) * 1000, 60_000)
          : 1000 * 2 ** attempt + Math.floor(Math.random() * 500);
        await sleep(Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 1000 * 2 ** attempt);
      }
    }
    throw new CoinGeckoError(`CoinGecko request failed after retries for ${path}`, lastStatus);
  }
}

export class HelperTransport implements CoinGeckoTransport {
  private readonly helperPath: string;

  constructor(helperPath: string) {
    this.helperPath = helperPath;
  }

  async get(path: string, params: Record<string, string> = {}): Promise<TransportResult> {
    const args: string[] = ['get', path];
    for (const [k, v] of Object.entries(params)) args.push('--param', `${k}=${v}`);
    const result = spawnSync('python3', [this.helperPath, ...args], {
      encoding: 'utf-8',
      timeout: 65_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) {
      throw new CoinGeckoError(
        `CoinGecko helper failed to run for ${path} (helper error)`,
        null,
      );
    }
    // The helper exits 1 only on network/credential errors; exit 0 for
    // any HTTP response (including 4xx/5xx). Never print stderr.
    if (result.status !== 0) {
      throw new CoinGeckoError(`CoinGecko helper failed for ${path} (exit ${result.status})`, null);
    }
    let envelope: { status?: unknown; body?: unknown };
    try {
      envelope = JSON.parse(result.stdout) as { status?: unknown; body?: unknown };
    } catch {
      throw new CoinGeckoError(`CoinGecko helper returned unparseable output for ${path}`, null);
    }
    if (typeof envelope.status !== 'number') {
      throw new CoinGeckoError(`CoinGecko helper returned no status for ${path}`, null);
    }
    if (envelope.status < 200 || envelope.status >= 300) {
      if (isRetriableStatus(envelope.status)) {
        // One retry through the helper for 429/5xx (helper has no
        // built-in retry; a single extra attempt is the whole budget).
        const retry = spawnSync('python3', [this.helperPath, ...args], {
          encoding: 'utf-8',
          timeout: 65_000,
          maxBuffer: 64 * 1024 * 1024,
        });
        if (retry.status === 0) {
          try {
            const second = JSON.parse(retry.stdout) as { status?: unknown; body?: unknown };
            if (typeof second.status === 'number' && second.status >= 200 && second.status < 300) {
              return { status: second.status, body: second.body ?? null };
            }
            throw new CoinGeckoError(
              `CoinGecko request rejected for ${path}`,
              typeof second.status === 'number' ? second.status : null,
            );
          } catch (err) {
            if (err instanceof CoinGeckoError) throw err;
            throw new CoinGeckoError(`CoinGecko helper returned unparseable output for ${path}`, null);
          }
        }
        throw new CoinGeckoError(`CoinGecko request failed after retry for ${path}`, envelope.status);
      }
      throw new CoinGeckoError(`CoinGecko request rejected for ${path}`, envelope.status);
    }
    return { status: envelope.status, body: envelope.body ?? null };
  }
}

export class CoinGeckoClient {
  readonly mode = 'pro' as const;
  private readonly transport: CoinGeckoTransport;
  callCount = 0;

  constructor(transport: CoinGeckoTransport) {
    this.transport = transport;
  }

  async get(path: string, params: Record<string, string> = {}): Promise<unknown> {
    this.callCount += 1;
    const { body } = await this.transport.get(path, params);
    return body;
  }

  /** Fail-fast connectivity + credential check. */
  async ping(): Promise<void> {
    const body = (await this.get('/ping')) as { gecko_says?: unknown } | null;
    if (!body || typeof body !== 'object' || typeof body.gecko_says !== 'string') {
      throw new CoinGeckoError('CoinGecko ping failed (unexpected response)', null);
    }
  }

  /**
   * API usage monitor (Pro-only, GET /key) — the source of truth for
   * the hybrid quota guard (AD-29). Returns the plan's monthly call
   * credit and the total calls used in the current period. Throws
   * CoinGeckoError when /key is unavailable or the response shape is
   * unexpected (the guard treats that as "unavailable" and falls
   * back to the persistent counter).
   *
   * Added by P0 Stage A3. The consolidation of the two CoinGecko
   * clients (this one vs src/coingecko/client.ts) is a separate
   * owner decision (plan v1.1 G-8) and is NOT made here:
   * src/coingecko/client.ts is untouched by Stage A.
   *
   * Accepted /key shapes (Stage B fix, 2026-12-03): the Pro API
   * returns the used count as `current_total_monthly_calls`
   * (verified live 2026-12-03 14:25 UTC against the Analyst key:
   * plan "Other", monthly_call_credit 500000,
   * current_total_monthly_calls 319, no `total_call_used` field).
   * The older `total_call_used` field is still accepted when
   * present, and `api_key_current_total_monthly_calls` /
   * `api_key_monthly_call_credit` are accepted as fallbacks. The
   * returned object is always the normalized shape below.
   */
  async usage(): Promise<{ plan: string; monthly_call_credit: number; total_call_used: number }> {
    const body = await this.get('/key');
    if (!body || typeof body !== 'object') {
      throw new CoinGeckoError('CoinGecko /key returned an unexpected response', null);
    }
    const b = body as {
      plan?: unknown;
      monthly_call_credit?: unknown;
      api_key_monthly_call_credit?: unknown;
      total_call_used?: unknown;
      current_total_monthly_calls?: unknown;
      api_key_current_total_monthly_calls?: unknown;
    };
    const used =
      typeof b.total_call_used === 'number'
        ? b.total_call_used
        : typeof b.current_total_monthly_calls === 'number'
          ? b.current_total_monthly_calls
          : typeof b.api_key_current_total_monthly_calls === 'number'
            ? b.api_key_current_total_monthly_calls
            : undefined;
    const credit =
      typeof b.monthly_call_credit === 'number'
        ? b.monthly_call_credit
        : typeof b.api_key_monthly_call_credit === 'number'
          ? b.api_key_monthly_call_credit
          : undefined;
    if (typeof b.plan !== 'string' || credit === undefined || used === undefined) {
      throw new CoinGeckoError('CoinGecko /key returned an unexpected response', null);
    }
    return { plan: b.plan, monthly_call_credit: credit, total_call_used: used };
  }
}
