/**
 * Guardian brief: the structured answer the chat shows when someone
 * asks about a token (owner 2026-12-05: "the answer must impress").
 *
 * Built only from numbers the radar already holds — CoinGecko onchain
 * (GeckoTerminal) token, pool and token-info data, the Solana RPC
 * authority/LP reads, and Guardian's own scores. Nothing is estimated
 * or invented: a fact that is missing is listed under notChecked, and
 * every line names its source. The same brief serves Snapshot mode
 * (no AI on Pages) and the live chat (shown under the AI's answer).
 *
 * Shape:
 *  - reds / greens: the strongest red and green flags, each one line
 *    with its number and source, strongest first.
 *  - changes: what would change Guardian's verdict.
 *  - peers: how the token compares with today's trending tokens.
 *  - watch: what Guardian would watch after you buy (exit signals,
 *    with the actual trigger levels for this token).
 *  - details: every fact, in display order (the chat shows the first
 *    half and a "Show more" for the rest).
 */
import type { MarketPulse } from '../intelligence/fetch';
import type { TokenInfo } from '../intelligence/token-info';
import type { RadarConfig } from '../intelligence/radar-scores';
import type { TokenPage } from '../intelligence/token-page';

export type BriefSource = 'GeckoTerminal' | 'CoinGecko token info' | 'Solana RPC' | 'Guardian' | 'Guardian log';

export interface BriefLine {
  text: string;
  source: BriefSource;
}

export interface BriefDetail {
  label: string;
  value: string;
  source: BriefSource;
}

export interface TokenBrief {
  reds: BriefLine[];
  greens: BriefLine[];
  changes: string[];
  peers: string[];
  watch: string[];
  details: BriefDetail[];
  notChecked: string[];
}

/** The fields of a radar token the brief reads (a structural subset of RadarToken). */
export interface BriefToken {
  mint: string;
  name?: string;
  symbol: string | null;
  phase: 'bonding-curve' | 'migrated' | 'other';
  graduationPct: number | null;
  priceUsd: number | null;
  volumeH24Usd: number | null;
  liquidityUsd: number | null;
  holders: number | null;
  safety: number | null;
  safetyConfidence: number | null;
  opportunity: number | null;
  opportunityConfidence: number | null;
  trendingRank: number | null;
  market: MarketPulse | null;
  info: TokenInfo | null;
  /** Launches by this token's developer wallet among Guardian's last 48h of reads (see dashboard.ts). */
  devLaunchesSeen?: number | null;
  ageHours: number | null;
  flags?: string[];
  dangers?: string[];
  safetyReasons?: string[];
  notChecked?: string[];
  lowConfidence?: boolean;
  top10Pct?: number | null;
  top1Pct?: number | null;
  marketCapUsd?: number | null;
  uniqueTradersH24?: number | null;
  holderTrend7dPct?: number | null;
  safetyRaw?: { score: number; confidence: number } | null;
  safetyCaps?: string[];
  opportunityParts?: { key: string; score: number; reason: string }[];
  fading?: boolean | null;
  presets?: Record<string, { verdict: string; reason?: string; failedOn?: string }>;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function netTxt(b: number | null | undefined, s: number | null | undefined): string {
  if (!isNum(b) || !isNum(s)) return '—';
  const n = b - s;
  return `${n > 0 ? '+' : n < 0 ? '−' : ''}${int(Math.abs(n))}`;
}

export function fmtUsd(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  if (a >= 1) return `$${n.toFixed(2)}`;
  if (a === 0) return '$0';
  return `$${n.toPrecision(3)}`;
}
const pct = (n: number): string => `${Math.round(n * 10) / 10}%`;
const signed = (n: number): string => `${n > 0 ? '+' : ''}${Math.round(n * 10) / 10}%`;
const int = (n: number): string => Math.round(n).toLocaleString('en-US');
function age(h: number): string {
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  if (h < 48) return `${Math.round(h)}h`;
  return `${Math.round(h / 24)} days`;
}
function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

interface Scored extends BriefLine {
  w: number;
}

export function buildTokenBrief(t: BriefToken, peers: BriefToken[], cfg: RadarConfig, page?: TokenPage | null): TokenBrief {
  const pool = page?.pool ?? null;
  const w = pool?.windows ?? null;
  const reds: Scored[] = [];
  const greens: Scored[] = [];
  const red = (w: number, text: string, source: BriefSource): void => {
    reds.push({ w, text, source });
  };
  const green = (w: number, text: string, source: BriefSource): void => {
    greens.push({ w, text, source });
  };
  const info = t.info;
  const reasons = t.safetyReasons ?? [];
  const has = (re: RegExp): boolean => reasons.some((r) => re.test(r));

  // Authorities and LP (Solana RPC, the p2 checks).
  if ((t.dangers ?? []).includes('mintAuthorityActive')) red(100, 'Mint authority is active: the creator can print more tokens', 'Solana RPC');
  else if (has(/^Mint authority revoked/)) green(30, 'Mint authority revoked: no new tokens can be printed', 'Solana RPC');
  if ((t.dangers ?? []).includes('freezeAuthorityActive')) red(95, 'Freeze authority is active: wallets can be frozen', 'Solana RPC');
  else if (has(/^Freeze authority revoked/)) green(28, 'Freeze authority revoked: your tokens cannot be frozen', 'Solana RPC');
  if ((t.dangers ?? []).includes('lpCreatorHeldUnlocked')) red(95, 'Liquidity is held by the creator and not locked', 'Solana RPC');
  else if (has(/^LP burned\/locked/)) green(35, 'Liquidity is burned or locked', 'Solana RPC');
  if ((t.dangers ?? []).includes('honeypotFlagged') || info?.honeypot === 'yes') red(100, 'CoinGecko flags it as a honeypot: you may not be able to sell', 'CoinGecko token info');
  else if (info?.honeypot === 'no') green(25, 'CoinGecko does not flag it as a honeypot', 'CoinGecko token info');

  // Holders (GeckoTerminal top holders + token info).
  const top10 = isNum(t.top10Pct) ? t.top10Pct : isNum(info?.top10Pct) ? (info?.top10Pct as number) : null;
  if (top10 !== null) {
    if (top10 > 50) red(70, `Top 10 wallets hold ${pct(top10)} of supply`, 'GeckoTerminal');
    else if (top10 <= 25) green(40, `Spread out: top 10 wallets hold ${pct(top10)}`, 'GeckoTerminal');
  }
  if (isNum(t.top1Pct) && t.top1Pct > 15) red(75, `One wallet holds ${pct(t.top1Pct)} of supply`, 'GeckoTerminal');
  const holders = isNum(t.holders) ? t.holders : isNum(info?.holdersCount) ? (info?.holdersCount as number) : null;
  if (holders !== null) {
    if (holders < 300) red(50, `Only ${int(holders)} holders`, 'GeckoTerminal');
    else if (holders >= 5000) green(30, `${int(holders)} holders`, 'GeckoTerminal');
  }
  if (isNum(t.holderTrend7dPct) && t.holderTrend7dPct <= -5) red(35, `Holders down ${pct(-t.holderTrend7dPct)} over 7 days`, 'GeckoTerminal');
  if (isNum(info?.devHoldingPct)) {
    const d = info?.devHoldingPct as number;
    if (d > 10) red(65, `Developer wallet holds ${pct(d)}`, 'CoinGecko token info');
    else if (d <= 1) green(22, `Developer wallet holds ${pct(d)}`, 'CoinGecko token info');
  }

  // Liquidity and market structure (GeckoTerminal pools).
  if (isNum(t.liquidityUsd)) {
    if (t.liquidityUsd < 10_000) red(80, `Thin liquidity ${fmtUsd(t.liquidityUsd)}: small sells move the price a lot`, 'GeckoTerminal');
    else if (t.liquidityUsd < 50_000) red(45, `Shallow liquidity ${fmtUsd(t.liquidityUsd)}`, 'GeckoTerminal');
    else if (t.liquidityUsd >= 250_000) green(32, `Deep liquidity ${fmtUsd(t.liquidityUsd)}`, 'GeckoTerminal');
  }
  if (isNum(t.marketCapUsd) && isNum(t.liquidityUsd) && t.liquidityUsd > 0) {
    const r = t.marketCapUsd / t.liquidityUsd;
    if (r > 30) red(40, `Market cap is ${Math.round(r)}× its liquidity: exits get crowded`, 'GeckoTerminal');
  }
  const m = t.market ?? (w
    ? { pool: pool!.address, chg5m: w.m5.priceChangePct, chg1h: w.h1.priceChangePct, chg24h: w.h24.priceChangePct, buysM5: w.m5.buys, sellsM5: w.m5.sells, buysH1: w.h1.buys, sellsH1: w.h1.sells, buyersH1: w.h1.buyers, sellersH1: w.h1.sellers }
    : null);
  // GeckoTerminal's pool lock share answers the lock question when the
  // on-chain LP check did not run, so the brief never says "100% locked"
  // and "LP lock not checked" side by side (judge review 2026-12-05).
  const gtLockPct = pool && isNum(pool.lockedLiquidityPct) && !(t.dangers ?? []).includes('lpCreatorHeldUnlocked') && !has(/^LP burned\/locked/) ? pool.lockedLiquidityPct : null;
  if (pool && isNum(pool.lockedLiquidityPct) && !(t.dangers ?? []).includes('lpCreatorHeldUnlocked') && !has(/^LP burned\/locked/)) {
    if (pool.lockedLiquidityPct >= 90) green(30, `${pct(pool.lockedLiquidityPct)} of the pool's liquidity is locked`, 'GeckoTerminal');
    else if (pool.lockedLiquidityPct < 10 && t.phase !== 'bonding-curve') red(35, `Only ${pct(pool.lockedLiquidityPct)} of the pool's liquidity is locked`, 'GeckoTerminal');
  }
  if (m && isNum(m.buyersH1) && isNum(m.sellersH1) && m.buyersH1 + m.sellersH1 >= 20) {
    if (m.sellersH1 > m.buyersH1 * 1.3) red(45, `More sellers than buyers in the last hour (${int(m.sellersH1)} vs ${int(m.buyersH1)})`, 'GeckoTerminal');
    else if (m.buyersH1 > m.sellersH1 * 1.3) green(38, `More buyers than sellers in the last hour (${int(m.buyersH1)} vs ${int(m.sellersH1)})`, 'GeckoTerminal');
  }
  if (m && isNum(m.chg24h) && m.chg24h <= -40) red(50, `Price ${signed(m.chg24h)} in 24h`, 'GeckoTerminal');
  if (m && isNum(m.chg1h) && m.chg1h >= 50) red(35, `Price ${signed(m.chg1h)} in the last hour: buying now is chasing`, 'GeckoTerminal');

  // Age and launch phase.
  if (t.phase === 'bonding-curve') {
    red(55, `Still on the launchpad bonding curve${isNum(t.graduationPct) ? ` (${pct(t.graduationPct)} to graduation)` : ''}`, 'GeckoTerminal');
  } else if (isNum(t.ageHours)) {
    if (t.ageHours < 24) red(40, `Pool is only ${age(t.ageHours)} old`, 'GeckoTerminal');
    else if (t.ageHours >= 24 * 7) green(26, `Pool has traded for ${age(t.ageHours)}`, 'GeckoTerminal');
  }

  // CoinGecko info: GT score and socials.
  if (isNum(info?.gtScore)) {
    const g = info?.gtScore as number;
    if (g >= 70) green(24, `GeckoTerminal trust score ${Math.round(g)} of 100`, 'CoinGecko token info');
    else if (g < 30) red(30, `GeckoTerminal trust score only ${Math.round(g)} of 100`, 'CoinGecko token info');
  }
  if (info && !info.hasSocials) red(25, 'No website or socials listed', 'CoinGecko token info');

  // Guardian's own signals.
  if (t.fading) red(42, 'Momentum is fading (volume, price or holders falling)', 'Guardian');
  if ((t.flags ?? []).includes('SYMBOL_DUPLICATE')) red(30, 'Other tokens use the same ticker: check the contract address', 'Guardian');
  const strongParts = (t.opportunityParts ?? []).filter((p) => p.score >= 80 && p.key !== 'trending');
  for (const p of strongParts.slice(0, 2)) {
    const label: Record<string, string> = {
      holderGrowth: 'Holders growing',
      uniqueBuyers: 'Many distinct buyers',
      volumeTrend: 'Volume rising',
      txTrend: 'Trades picking up',
      buySellRatio: 'Buyers outweigh sellers',
      liquidityTrend: 'Liquidity growing',
      age: 'Young and active',
    };
    if (label[p.key]) green(20, `${label[p.key]} (${p.reason})`, 'Guardian');
  }

  reds.sort((a, b) => b.w - a.w);
  greens.sort((a, b) => b.w - a.w);
  const top1 = isNum(t.top1Pct) ? t.top1Pct : page?.holders?.holders[0]?.pct ?? null;
  const strip = (xs: Scored[]): BriefLine[] => xs.slice(0, 4).map(({ text, source }) => ({ text, source }));

  // What would change the verdict.
  const changes: string[] = [];
  const presets = t.presets ?? {};
  for (const [name, v] of Object.entries(presets)) {
    if (v.verdict !== 'fail') continue;
    const p = (cfg.presets as Record<string, { safetyMin: number; opportunityMin: number }>)[name];
    if (!p) continue;
    const title = name.charAt(0).toUpperCase() + name.slice(1);
    if (v.failedOn === 'opportunity' && isNum(t.opportunity)) {
      changes.push(`${title} wants an upside score of ${p.opportunityMin}; it has ${Math.round(t.opportunity * 10) / 10} now`);
    } else if (v.failedOn === 'safety' && isNum(t.safety)) {
      changes.push(`${title} wants a safety score of ${p.safetyMin}; it has ${Math.round(t.safety * 10) / 10} now`);
    }
  }
  for (const c of t.safetyCaps ?? []) {
    if (/under \d+h old/.test(c)) changes.push('Safety can rise once the pool is a day old (young pools are capped)');
    else if (/bonding curve/.test(c)) changes.push('Safety can rise once the token leaves its launchpad for a normal pool');
    else if (/checks ran/.test(c)) changes.push('Safety can rise once the checks that could not run come in');
  }
  if (t.lowConfidence) changes.push('Guardian answers once at least half of its safety checks and half of its upside checks can run');

  // Today's trending peers.
  const peerSet = peers.filter((p) => p.mint !== t.mint && isNum(p.trendingRank));
  const peerLines: string[] = [];
  const cmp = (label: string, mine: number | null, theirs: (number | null)[], fmt: (n: number) => string): void => {
    const vals = theirs.filter(isNum);
    const med = median(vals);
    if (mine === null || med === null || vals.length < 3) return;
    peerLines.push(`${label}: ${fmt(mine)}; a typical trending token has ${fmt(med)}`);
  };
  cmp('Money in the pool', isNum(t.liquidityUsd) ? t.liquidityUsd : null, peerSet.map((p) => p.liquidityUsd), fmtUsd);
  cmp('Holders', holders, peerSet.map((p) => (isNum(p.holders) ? p.holders : p.info?.holdersCount ?? null)), int);
  cmp('Safety', isNum(t.safety) ? t.safety : null, peerSet.map((p) => (p.lowConfidence ? null : p.safety)), (n) => String(Math.round(n * 10) / 10));

  // What Guardian would watch after you buy (fade rules of the config, with this token's levels).
  const f = cfg.opportunity.fade;
  const watch: string[] = [];
  if (isNum(t.liquidityUsd)) watch.push(`Money in the pool drops ${Math.abs(f.liquidityDownPct)}%, under ${fmtUsd(t.liquidityUsd * (1 + f.liquidityDownPct / 100))}`);
  if (isNum(t.priceUsd)) watch.push(`Price falls ${Math.abs(f.priceVsPeakPct)}% from its peak (by ${fmtUsd(t.priceUsd * (1 + f.priceVsPeakPct / 100))} at the latest)`);
  watch.push(`Trading volume drops ${f.volumeDownPolls} checks in a row`);
  if (holders !== null) watch.push(`Holder count starts falling (now ${int(holders)})`);
  if (isNum(top1)) watch.push(`One wallet climbs above ${cfg.safety.thresholds.topHolderMediumPct}% (now ${pct(top1)})`);

  // Every fact, in display order: the first half is shown, the rest behind "Show more".
  const details: BriefDetail[] = [];
  const d = (label: string, value: string | null, source: BriefSource): void => {
    if (value !== null) details.push({ label, value, source });
  };
  const money = (v: number | null | undefined): string | null => (isNum(v) ? fmtUsd(v) : null);
  const chg = (v: number | null | undefined): string => (isNum(v) ? signed(v) : '—');
  d('Price', money(pool?.priceUsd ?? t.priceUsd), 'GeckoTerminal');
  d('Liquidity', money(pool?.reserveUsd ?? t.liquidityUsd), 'GeckoTerminal');
  d('Volume 24h', money(w?.h24.volumeUsd ?? t.volumeH24Usd), 'GeckoTerminal');
  d('Market cap', money(pool?.marketCapUsd ?? t.marketCapUsd), 'GeckoTerminal');
  d('Holders', holders !== null ? int(holders) : null, 'GeckoTerminal');
  d('Top 10 holders', top10 !== null ? pct(top10) : null, 'GeckoTerminal');
  d('Largest holder', isNum(top1) ? pct(top1) : null, 'GeckoTerminal');
  d('Pool age', t.phase === 'bonding-curve' ? 'on bonding curve' : isNum(t.ageHours) ? age(t.ageHours) : null, 'GeckoTerminal');
  d('Change 5m / 1h / 6h / 24h', w ? `${chg(w.m5.priceChangePct)} / ${chg(w.h1.priceChangePct)} / ${chg(w.h6.priceChangePct)} / ${chg(w.h24.priceChangePct)}` : m && (isNum(m.chg1h) || isNum(m.chg24h)) ? `${chg(m.chg5m)} / ${chg(m.chg1h)} / — / ${chg(m.chg24h)}` : null, 'GeckoTerminal');
  d('Buyers vs sellers 1h', m && isNum(m.buyersH1) && isNum(m.sellersH1) ? `${int(m.buyersH1)} vs ${int(m.sellersH1)}` : null, 'GeckoTerminal');
  d('Buys vs sells 24h', w && isNum(w.h24.buys) && isNum(w.h24.sells) ? `${int(w.h24.buys)} vs ${int(w.h24.sells)}` : null, 'GeckoTerminal');
  d('Volume 5m / 1h / 6h', w ? `${money(w.m5.volumeUsd) ?? '—'} / ${money(w.h1.volumeUsd) ?? '—'} / ${money(w.h6.volumeUsd) ?? '—'}` : null, 'GeckoTerminal');
  d('FDV', money(pool?.fdvUsd), 'GeckoTerminal');
  d('Traders 24h', isNum(t.uniqueTradersH24) ? int(t.uniqueTradersH24) : null, 'GeckoTerminal');
  d('Locked liquidity', pool && isNum(pool.lockedLiquidityPct) ? pct(pool.lockedLiquidityPct) : null, 'GeckoTerminal');
  d('DEX', pool?.dexId ?? null, 'GeckoTerminal');
  const hd = info?.holdersDist;
  d('Holder split', hd && isNum(hd.top10) ? `top 10 ${pct(hd.top10)} · 11-20 ${isNum(hd.p11to20) ? pct(hd.p11to20) : '—'} · 21-40 ${isNum(hd.p21to40) ? pct(hd.p21to40) : '—'} · rest ${isNum(hd.rest) ? pct(hd.rest) : '—'}` : null, 'CoinGecko token info');
  // Dev line (GMGN study item 5): holding now, the wallet, and the
  // launches Guardian saw from it. "Sold" is never claimed: 0% now can
  // also mean the developer never bought.
  d('Developer holds', isNum(info?.devHoldingPct) ? `${pct(info?.devHoldingPct as number)}${(info?.devHoldingPct as number) === 0 ? ' now (sold, or never bought)' : ' now'}` : null, 'CoinGecko token info');
  d('Developer wallet', info?.devAddress ? `${info.devAddress.slice(0, 4)}…${info.devAddress.slice(-4)}` : null, 'CoinGecko token info');
  d('Launches by this wallet', isNum(t.devLaunchesSeen) && info?.devAddress ? `${int(t.devLaunchesSeen)} among the tokens Guardian read in 48h` : null, 'Guardian log');
  d('Net buys 5m / 1h', m && (isNum(m.buysM5) || isNum(m.buysH1)) ? `${netTxt(m.buysM5, m.sellsM5)} / ${netTxt(m.buysH1, m.sellsH1)} (buys minus sells)` : null, 'GeckoTerminal');
  const gp = info?.gtParts;
  d('GT trust score', isNum(info?.gtScore) ? `${Math.round(info?.gtScore as number)} / 100${gp ? ` (pool ${Math.round(gp.pool ?? 0)}, transactions ${Math.round(gp.transaction ?? 0)}, creation ${Math.round(gp.creation ?? 0)}, info ${Math.round(gp.info ?? 0)}, holders ${Math.round(gp.holders ?? 0)})` : ''}` : null, 'CoinGecko token info');
  d('Honeypot flag', info?.honeypot === 'yes' ? 'Flagged' : info?.honeypot === 'no' ? 'Not flagged' : null, 'CoinGecko token info');
  const auth = (active: boolean, revoked: boolean, cg: boolean | null | undefined): string | null =>
    active ? 'Active' : revoked ? 'Revoked' : cg === true ? 'Active' : cg === false ? 'Revoked' : null;
  const mintA = auth((t.dangers ?? []).includes('mintAuthorityActive'), has(/^Mint authority revoked/), info?.mintAuthority);
  d('Mint authority', mintA, (t.dangers ?? []).includes('mintAuthorityActive') || has(/^Mint authority revoked/) ? 'Solana RPC' : 'CoinGecko token info');
  const frzA = auth((t.dangers ?? []).includes('freezeAuthorityActive'), has(/^Freeze authority revoked/), info?.freezeAuthority);
  d('Freeze authority', frzA, (t.dangers ?? []).includes('freezeAuthorityActive') || has(/^Freeze authority revoked/) ? 'Solana RPC' : 'CoinGecko token info');
  if (gtLockPct !== null) d('Liquidity lock', `${pct(gtLockPct)} of the pool locked`, 'GeckoTerminal');
  else d('Liquidity lock', (t.dangers ?? []).includes('lpCreatorHeldUnlocked') ? 'Creator-held, unlocked' : has(/^LP burned\/locked/) ? 'Burned or locked' : null, 'Solana RPC');
  const links = info?.links;
  d('Socials', info ? (info.hasSocials ? [links?.websites.length ? 'website' : null, links?.twitter ? 'X' : null, links?.telegram ? 'Telegram' : null, links?.discord ? 'Discord' : null].filter(Boolean).join(', ') || 'Listed' : 'None listed') : null, 'CoinGecko token info');
  d('Trending rank', isNum(t.trendingRank) ? `#${t.trendingRank}` : null, 'GeckoTerminal');
  d(
    'Safety before Guardian\'s caps',
    t.safetyRaw ? `${Math.round(t.safetyRaw.score * 10) / 10} (${Math.round(t.safetyRaw.confidence)}% checked)` : null,
    'Guardian',
  );

  const notChecked = [...new Set(t.notChecked ?? [])].filter((x) => !(gtLockPct !== null && x === 'LP lock/burn state'));
  if (!info) notChecked.push('CoinGecko token info (dev holding, honeypot flag, GT score, socials)');
  if (top10 === null) notChecked.push('top-10 holder share');

  return {
    reds: strip(reds),
    greens: strip(greens),
    changes: [...new Set(changes)].slice(0, 3),
    peers: peerLines,
    watch,
    details,
    notChecked: [...new Set(notChecked)],
  };
}
