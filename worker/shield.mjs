// worker/shield.mjs — Guardian's own Safety and Upside checks, run on demand in the Worker.
//
// A token Guardian's radar has never picked up still gets Guardian's verdict:
// the same locked rules, ported line for line from the engine
//   scoreSafety, scoreOpportunity  (src/intelligence/radar-scores.ts)
//   applySafetyScreen              (src/intelligence/safety-screen.ts, p3-v1)
//   presetVerdicts                 (src/chat/radar-tools.ts)
// with the config copied from config/radar.json. A test runs both versions on
// the same inputs and checks the config still matches, so the two can't drift.
// Read only: nothing is written to the books, the flags or any log.
//
// On demand there is no earlier cycle, so the inputs that compare with the last
// cycle (volume, tx and liquidity trend, fade) are not available: they lower
// the confidence, never the score, exactly as in the engine.

/** Copied from config/radar.json (version p3-v1). */
export const RADAR_CFG = {
  version: 'p3-v1',
  safety: {
    dangerSignals: ['mintAuthorityActive', 'freezeAuthorityActive', 'lpCreatorHeldUnlocked', 'topHolderPctOver30', 'honeypotFlagged'],
    dangerThreshold: 50,
    penalties: { freezeAuthorityActive: 40, lpCreatorHeldUnlocked: 50, mintAuthorityActive: 60, thinLiquidityUsdUnder10000: 15, top10PctOver50: 20, topHolderPctOver15: 20, topHolderPctOver25: 40, earlyBuyerConcentrationOver60: 20 },
    thresholds: { thinLiquidityUsd: 10000, top10HighPct: 50, topHolderDangerPct: 30, topHolderHighPct: 25, topHolderMediumPct: 15, earlyBuyerConcentrationHighPct: 60 },
  },
  safetyScreen: {
    ceiling: 90,
    confidenceCap: { base: 50, perPoint: 0.4 },
    onchainWeightPct: 70,
    bondingCurveCap: 65,
    youngPool: { underHours: 24, cap: 80 },
    fewHolders: { under: 300, penalty: 10 },
    shallowLiquidity: { underUsd: 50000, penalty: 5 },
    devHolding: { overPct: 10, penalty: 15 },
    honeypotPenalty: 60,
  },
  opportunity: {
    fade: { holderDeclinePenalty: 15, liquidityDownPct: -30, liquidityDownPenalty: 15, priceVsPeakPct: -70, priceVsPeakPenalty: 20, volumeDownPenalty: 25, volumeDownPolls: 2 },
    weights: { age: 15, buySellRatio: 10, holderGrowth: 20, liquidityTrend: 10, trending: 5, txTrend: 10, uniqueBuyers: 15, volumeTrend: 15 },
    youngMaxAgeHours: 168,
  },
  presets: {
    safe: { safetyMin: 85, opportunityMin: 70 },
    balanced: { safetyMin: 70, opportunityMin: 60 },
    degen: { safetyMin: 50, opportunityMin: 50 },
  },
};

const round1 = (n) => Math.round(n * 10) / 10;

/* ---------- Safety (radar-scores.ts scoreSafety, p2-v2) ---------- */

export function scoreSafety(input, cfg = RADAR_CFG) {
  const p = cfg.safety.penalties;
  const t = cfg.safety.thresholds;
  let score = 100;
  const dangers = [];
  const reasons = [];
  const unavailable = [];
  let known = 0;
  const check = (present, label, apply) => {
    if (present === undefined || present === null) { unavailable.push(label); return; }
    known += 1;
    apply();
  };
  check(input.mintAuthorityActive, 'mint authority', () => {
    if (input.mintAuthorityActive === true) { score -= p.mintAuthorityActive; dangers.push('mintAuthorityActive'); reasons.push(`Mint authority active (-${p.mintAuthorityActive})`); } else reasons.push('Mint authority revoked');
  });
  check(input.freezeAuthorityActive, 'freeze authority', () => {
    if (input.freezeAuthorityActive === true) { score -= p.freezeAuthorityActive; dangers.push('freezeAuthorityActive'); reasons.push(`Freeze authority active (-${p.freezeAuthorityActive})`); } else reasons.push('Freeze authority revoked');
  });
  check(input.totalReserveUsd, 'liquidity reserve', () => {
    if (typeof input.totalReserveUsd === 'number' && input.totalReserveUsd < t.thinLiquidityUsd) { score -= p.thinLiquidityUsdUnder10000; reasons.push(`Thin liquidity $${Math.round(input.totalReserveUsd)} (-${p.thinLiquidityUsdUnder10000})`); }
  });
  check(input.topHolderPctExclPoolBurn, 'top holder share', () => {
    const pct = input.topHolderPctExclPoolBurn;
    if (pct > t.topHolderDangerPct) { dangers.push('topHolderPctOver30'); score -= p.topHolderPctOver25; reasons.push(`Top holder ${round1(pct)}% of supply (-${p.topHolderPctOver25})`); }
    else if (pct > t.topHolderHighPct) { score -= p.topHolderPctOver25; reasons.push(`Top holder ${round1(pct)}% of supply (-${p.topHolderPctOver25})`); }
    else if (pct > t.topHolderMediumPct) { score -= p.topHolderPctOver15; reasons.push(`Top holder ${round1(pct)}% of supply (-${p.topHolderPctOver15})`); }
  });
  check(input.top10Pct, 'top-10 holder share', () => {
    if (input.top10Pct > t.top10HighPct) { score -= p.top10PctOver50; reasons.push(`Top 10 holders ${round1(input.top10Pct)}% (-${p.top10PctOver50})`); }
  });
  check(input.lpCreatorHeldUnlocked, 'LP lock/burn state', () => {
    if (input.lpCreatorHeldUnlocked === true) { score -= p.lpCreatorHeldUnlocked; dangers.push('lpCreatorHeldUnlocked'); reasons.push(`LP held by creator, not locked/burned (-${p.lpCreatorHeldUnlocked})`); } else reasons.push('LP burned/locked or not creator-held');
  });
  const totalSignals = input.earlyBuyerConcentrationPct === undefined ? 6 : 7;
  if (input.earlyBuyerConcentrationPct !== undefined) {
    check(input.earlyBuyerConcentrationPct, 'early buyer concentration', () => {
      const pct = input.earlyBuyerConcentrationPct;
      if (pct > t.earlyBuyerConcentrationHighPct) { score -= p.earlyBuyerConcentrationOver60; reasons.push(`Top-3 buyers took ${round1(pct)}% of first-5-min buy volume (-${p.earlyBuyerConcentrationOver60})`); }
    });
  }
  return { score: Math.max(0, Math.min(100, round1(score))), confidence: round1((known / totalSignals) * 100), dangers, reasons, unavailable };
}

/* ---------- Safety screen (safety-screen.ts applySafetyScreen, screen-v1) ---------- */

const fmtUsd = (n) => (n >= 1000 ? `$${Math.round(n / 1000)}K` : `$${Math.round(n)}`);

export function applySafetyScreen(base, ctx, cfg = RADAR_CFG.safetyScreen) {
  const reasons = [...base.reasons];
  const dangers = [...base.dangers];
  const unavailable = [...base.unavailable];
  let score = base.score;
  let marketKnown = 0;
  if (typeof ctx.holderCount === 'number' && Number.isFinite(ctx.holderCount)) {
    marketKnown += 1;
    if (ctx.holderCount < cfg.fewHolders.under) { score -= cfg.fewHolders.penalty; reasons.push(`Only ${Math.round(ctx.holderCount)} holders (-${cfg.fewHolders.penalty})`); }
  } else unavailable.push('holder count');
  if (ctx.honeypot === 'yes' || ctx.honeypot === 'no') {
    marketKnown += 1;
    if (ctx.honeypot === 'yes') { score -= cfg.honeypotPenalty; dangers.push('honeypotFlagged'); reasons.push(`CoinGecko flags it as a honeypot (-${cfg.honeypotPenalty})`); }
  } else unavailable.push('honeypot flag');
  if (typeof ctx.devHoldingPct === 'number' && Number.isFinite(ctx.devHoldingPct)) {
    marketKnown += 1;
    if (ctx.devHoldingPct > cfg.devHolding.overPct) { score -= cfg.devHolding.penalty; reasons.push(`Developer holds ${round1(ctx.devHoldingPct)}% (-${cfg.devHolding.penalty})`); }
  } else unavailable.push('developer holding');
  if (typeof ctx.liquidityUsd === 'number' && ctx.liquidityUsd >= 10000 && ctx.liquidityUsd < cfg.shallowLiquidity.underUsd) {
    score -= cfg.shallowLiquidity.penalty;
    reasons.push(`Shallow liquidity ${fmtUsd(ctx.liquidityUsd)} (-${cfg.shallowLiquidity.penalty})`);
  }
  const w = Math.max(0, Math.min(100, cfg.onchainWeightPct)) / 100;
  const confidence = round1(w * base.confidence + (1 - w) * ((marketKnown / 3) * 100));
  const caps = [];
  const cap = (rawLimit, why) => {
    const limit = Math.floor(rawLimit * 10 + 1e-9) / 10;
    if (score > limit) { score = limit; caps.push(`Capped at ${round1(limit)}: ${why}`); }
  };
  cap(cfg.ceiling, 'no screen can prove a token safe');
  cap(cfg.confidenceCap.base + cfg.confidenceCap.perPoint * confidence, `only ${Math.round(confidence)}% of the checks ran`);
  if (ctx.phase === 'bonding-curve') cap(cfg.bondingCurveCap, 'still on the launchpad bonding curve');
  else if (typeof ctx.ageHours === 'number' && ctx.ageHours >= 0 && ctx.ageHours < cfg.youngPool.underHours) cap(cfg.youngPool.cap, `pool is under ${cfg.youngPool.underHours}h old`);
  return { score: Math.max(0, round1(score)), confidence, dangers, reasons: [...reasons, ...caps], unavailable, screen: 'screen-v1', raw: { score: base.score, confidence: base.confidence }, caps };
}

/* ---------- Upside (radar-scores.ts scoreOpportunity) ---------- */

const clamp01 = (x) => Math.max(0, Math.min(100, x));
const scale = (v, lo, hi) => (v <= lo ? 0 : v >= hi ? 100 : ((v - lo) / (hi - lo)) * 100);
const sgn = (x) => (x >= 0 ? '+' : '');
const missing = (x) => x === null || x === undefined;

export function scoreOpportunity(input, cfg = RADAR_CFG) {
  const w = cfg.opportunity.weights;
  const components = [];
  const unavailable = [];
  const reasons = [];
  const add = (key, weight, value, reason) => {
    if (missing(value)) { components.push({ key, score: null, weight, reason: `${reason} — data unavailable` }); unavailable.push(key); return; }
    components.push({ key, score: round1(clamp01(value)), weight, reason });
  };
  const young = cfg.opportunity.youngMaxAgeHours;
  add('age', w.age, missing(input.ageHours) ? null : input.ageHours <= young ? scale(young - input.ageHours, 0, young) : 10,
    missing(input.ageHours) ? 'pool age unknown' : `pool age ${round1(input.ageHours)}h`);
  add('holderGrowth', w.holderGrowth, missing(input.holderGrowthPct) ? null : scale(input.holderGrowthPct, -5, 20),
    missing(input.holderGrowthPct) ? 'holder growth unknown' : `holders ${sgn(input.holderGrowthPct)}${round1(input.holderGrowthPct)}%`);
  add('uniqueBuyers', w.uniqueBuyers, missing(input.uniqueBuyers) ? null : scale(input.uniqueBuyers, 10, 150),
    missing(input.uniqueBuyers) ? 'buyer wallets unknown' : `${input.uniqueBuyers} distinct buyers`);
  add('volumeTrend', w.volumeTrend, missing(input.volumeTrendPct) ? null : scale(input.volumeTrendPct, -30, 50),
    missing(input.volumeTrendPct) ? 'volume trend unknown' : `volume ${sgn(input.volumeTrendPct)}${round1(input.volumeTrendPct)}%`);
  add('txTrend', w.txTrend, missing(input.txTrendPct) ? null : scale(input.txTrendPct, -30, 50),
    missing(input.txTrendPct) ? 'tx trend unknown' : `tx count ${sgn(input.txTrendPct)}${round1(input.txTrendPct)}%`);
  add('buySellRatio', w.buySellRatio, missing(input.buySellRatio) ? null : scale(input.buySellRatio, 0.35, 0.65),
    missing(input.buySellRatio) ? 'buy/sell ratio unknown' : `buy share ${round1(input.buySellRatio * 100)}%`);
  add('liquidityTrend', w.liquidityTrend, missing(input.liquidityTrendPct) ? null : scale(input.liquidityTrendPct, -20, 30),
    missing(input.liquidityTrendPct) ? 'liquidity trend unknown' : `liquidity ${sgn(input.liquidityTrendPct)}${round1(input.liquidityTrendPct)}%`);
  add('trending', w.trending, missing(input.trending) ? null : input.trending ? 100 : 20,
    missing(input.trending) ? 'trending unknown' : input.trending ? 'in trending_pools' : 'not trending');
  const present = components.filter((c) => c.score !== null);
  const totalWeight = components.reduce((s, c) => s + c.weight, 0);
  const presentWeight = present.reduce((s, c) => s + c.weight, 0);
  let score = presentWeight === 0 ? 0 : present.reduce((s, c) => s + c.score * c.weight, 0) / presentWeight;
  const fade = cfg.opportunity.fade;
  let fading = false;
  if ((input.volumeDownPolls ?? 0) >= fade.volumeDownPolls) { score -= fade.volumeDownPenalty; fading = true; reasons.push(`Volume down ${input.volumeDownPolls} polls in a row (-${fade.volumeDownPenalty})`); }
  if (!missing(input.priceVsPeakPct) && input.priceVsPeakPct <= fade.priceVsPeakPct) { score -= fade.priceVsPeakPenalty; fading = true; reasons.push(`Price ${round1(input.priceVsPeakPct)}% below peak (-${fade.priceVsPeakPenalty})`); }
  if (!missing(input.liquidityVsPeakPct) && input.liquidityVsPeakPct <= fade.liquidityDownPct) { score -= fade.liquidityDownPenalty; fading = true; reasons.push(`Liquidity ${round1(input.liquidityVsPeakPct)}% below peak (-${fade.liquidityDownPenalty})`); }
  if (input.holderDeclining === true) { score -= fade.holderDeclinePenalty; fading = true; reasons.push(`Holders declining (-${fade.holderDeclinePenalty})`); }
  for (const c of present) reasons.push(`${c.key}: ${c.score} (${c.reason})`);
  return { score: Math.max(0, Math.min(100, round1(score))), confidence: round1((presentWeight / totalWeight) * 100), components, fading, reasons, unavailable };
}

/* ---------- presets (radar-tools.ts presetVerdicts) ---------- */

export function presetVerdicts(safety, opportunity, cfg = RADAR_CFG) {
  const out = {};
  for (const preset of ['safe', 'balanced', 'degen']) {
    const p = cfg.presets[preset];
    const saf = safety?.score ?? null;
    const safConf = safety?.confidence ?? null;
    const opp = opportunity?.score ?? null;
    const oppConf = opportunity?.confidence ?? null;
    const dangers = safety?.dangers ?? [];
    if (saf === null) out[preset] = { verdict: 'unknown', reason: 'Safety unavailable' };
    else if (opp === null) out[preset] = { verdict: 'unknown', reason: 'Opportunity unavailable' };
    else if (dangers.length > 0) out[preset] = { verdict: 'fail', reason: `Danger: ${dangers.join(', ')}` };
    else if (saf < p.safetyMin) out[preset] = { verdict: 'fail', reason: `Safety ${saf} (confidence ${safConf ?? '?'}) < ${p.safetyMin}`, failedOn: 'safety' };
    else if (opp < p.opportunityMin) out[preset] = { verdict: 'fail', reason: `Opportunity ${opp} (confidence ${oppConf ?? '?'}) < ${p.opportunityMin}`, failedOn: 'opportunity' };
    else out[preset] = { verdict: 'pass', reason: `Safety ${saf} (confidence ${safConf ?? '?'}) >= ${p.safetyMin}, Opportunity ${opp} (confidence ${oppConf ?? '?'}) >= ${p.opportunityMin}` };
  }
  return out;
}

/* ---------- the on-demand run ---------- */

const num = (x) => (x === null || x === undefined || x === '' || !isFinite(Number(x)) ? null : Number(x));

/** The engine's holder exclusions (src/intelligence/safety.ts POOL_PROGRAM_HOLDER_EXCLUSIONS): burn, token and pool programs. */
export const HOLDER_EXCLUSIONS = new Set(['11111111111111111111111111111111', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', 'GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL', '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1', 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
  'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG', 'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB', '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P']);

/**
 * The engine's liquidity and holder inputs from the live reads: the primary pool is the one with the
 * biggest reserve (same-pool rule), and top holders leave out the programs above, the token's pools
 * (the pump.fun curve included) and wallets CoinGecko labels as LP, pool, curve, burn or lock
 * (the engine reads pool vaults over RPC; the labels stand in for that here).
 */
export function engineInputs(raw) {
  const pools = (((raw.token || {}).included) || []).filter((x) => x && x.type === 'pool' && x.attributes);
  let primary = null;
  for (const p of pools) { const v = num(p.attributes.reserve_in_usd); if (v !== null && v > 0 && (!primary || v > primary.v)) primary = { v, addr: p.attributes.address }; }
  const skip = new Set([...HOLDER_EXCLUSIONS, ...pools.map((p) => p.attributes.address).filter(Boolean)]);
  const rows = ((((raw.topHolders || {}).data || {}).attributes || {}).holders) || [];
  const real = (Array.isArray(rows) ? rows : []).filter((h) => h && !skip.has(h.address) && !(h.label && /lp|pool|bonding|curve|burn|lock/i.test(h.label)));
  const pct = real.map((h) => num(h.percentage)).filter((x) => x !== null);
  return {
    primaryReserveUsd: primary ? primary.v : null,
    topHolderPct: pct.length ? Math.max(...pct) : null,
    top10Pct: pct.length ? Math.round(pct.slice(0, 10).reduce((a, b) => a + b, 0) * 10000) / 10000 : null,
  };
}
const yesNo = (x) => (x === 'yes' ? true : x === 'no' ? false : null);

/**
 * Guardian's check of one token from the Worker's live reads, in the same
 * shape as a radar token (safety, opportunity, presets, dangers,
 * lowConfidence), so the site and verdictWord read it the same way.
 * `r` is buildResearch's object, `raw` the CoinGecko answers, `trades`
 * the latest trades page (or null), `trending` true/false/null.
 */
export function shieldCheck(r, raw, trades, trending) {
  const ia = ((raw.info || {}).data || {}).attributes || {};
  const pa = (raw.pool && raw.pool.data && raw.pool.data.attributes) || {};
  const bonding = !!(r.holders && r.holders.bonding);
  const ageH = num(r.ageH);
  const young = bonding || (ageH !== null && ageH < 1);
  // LP: like the engine, only "locked or burned" is ever set from data (CoinGecko's lock reading at 99% or more);
  // anything else stays unknown, never guessed.
  const locked = num(pa.locked_liquidity_percentage);
  const ei = engineInputs(raw);
  const safetyInput = {
    mintAuthorityActive: yesNo(ia.mint_authority),
    freezeAuthorityActive: yesNo(ia.freeze_authority),
    // Like the engine: a bonding curve has no AMM pool, so "thin liquidity" does not apply to it.
    totalReserveUsd: bonding ? null : ei.primaryReserveUsd,
    topHolderPctExclPoolBurn: ei.topHolderPct,
    top10Pct: ei.top10Pct,
    lpCreatorHeldUnlocked: locked !== null && locked >= 99 ? false : null,
  };
  // The first-5-minutes buyer read only exists for tokens Guardian saw at launch.
  if (young) safetyInput.earlyBuyerConcentrationPct = null;
  const hp = ia.is_honeypot;
  const safety = applySafetyScreen(scoreSafety(safetyInput), {
    phase: bonding ? 'bonding-curve' : 'other',
    ageHours: ageH,
    holderCount: num(r.holders && r.holders.count),
    liquidityUsd: num(r.liq),
    honeypot: hp === 'yes' || hp === 'no' ? hp : hp === true ? 'yes' : hp === false ? 'no' : null,
    devHoldingPct: num(ia.developer_holding_percentage),
  });
  // Upside inputs from the latest trades page, as the engine reads them (trade count, not dollars).
  let uniqueBuyers = null, buySellRatio = null;
  const list = (Array.isArray(trades && trades.data) ? trades.data : []).map((x) => (x && x.attributes) || {});
  const buys = list.filter((a) => a.kind === 'buy'), sells = list.filter((a) => a.kind === 'sell');
  if (buys.length) uniqueBuyers = new Set(buys.map((a) => a.tx_from_address).filter(Boolean)).size;
  if (buys.length + sells.length) buySellRatio = buys.length / (buys.length + sells.length);
  const opportunity = scoreOpportunity({
    ageHours: ageH,
    holderGrowthPct: r.holders ? num(r.holders.chg7d) : null,
    uniqueBuyers,
    volumeTrendPct: null,
    txTrendPct: null,
    buySellRatio,
    liquidityTrendPct: null,
    trending: trending === true || trending === false ? trending : null,
    volumeDownPolls: 0,
    priceVsPeakPct: null,
    liquidityVsPeakPct: null,
    holderDeclining: false,
  });
  const presets = presetVerdicts(safety, opportunity);
  return {
    version: RADAR_CFG.version,
    safety: safety.score,
    safetyConfidence: safety.confidence,
    opportunity: opportunity.score,
    opportunityConfidence: opportunity.confidence,
    dangers: safety.dangers.filter((d) => RADAR_CFG.safety.dangerSignals.includes(d)),
    safetyReasons: safety.reasons,
    upsideReasons: opportunity.reasons,
    notChecked: [...safety.unavailable, ...opportunity.unavailable],
    presets,
    lowConfidence: safety.confidence < 50 || opportunity.confidence < 50,
  };
}

/** Is the token's main pool in CoinGecko's Solana trending pools right now. */
export function inTrending(json, mint) {
  const list = (json && json.data) || [];
  if (!Array.isArray(list) || !list.length) return null;
  return list.some((p) => {
    const id = p && p.relationships && p.relationships.base_token && p.relationships.base_token.data && p.relationships.base_token.data.id;
    return id === 'solana_' + mint;
  });
}
