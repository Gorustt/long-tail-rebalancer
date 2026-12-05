/**
 * Guardian Radar two-score module (P2) — deterministic scoring, pure functions.
 *
 * Two layers, both 0-100:
 *  - Safety: starts at 100. Penalties apply ONLY when a clear danger is
 *    PRESENT. A signal that is missing (NOT_COMPUTABLE) never lowers the
 *    score — it lowers confidence and is listed under `unavailable`
 *    (owner rule, 2026-12-05: data unavailable is not danger).
 *  - Opportunity: weighted average of the computable components; missing
 *    components redistribute their weight proportionally over the present
 *    ones (same pattern as the v0 composite). Fade rules then subtract.
 *
 * Confidence is separate from the score in both layers: the fraction of
 * the layer's weight whose inputs were available.
 */
import * as fs from 'fs';
import { DEFAULT_SAFETY_SCREEN, SafetyScreenConfig } from './safety-screen';

export interface SafetyConfig {
  penalties: {
    mintAuthorityActive: number;
    freezeAuthorityActive: number;
    lpCreatorHeldUnlocked: number;
    thinLiquidityUsdUnder10000: number;
    topHolderPctOver15: number;
    topHolderPctOver25: number;
    top10PctOver50: number;
    /** Top-3 buyers' share of first-5-min buy volume over the threshold (young tokens only). */
    earlyBuyerConcentrationOver60: number;
  };
  thresholds: {
    thinLiquidityUsd: number;
    topHolderMediumPct: number;
    topHolderHighPct: number;
    topHolderDangerPct: number;
    top10HighPct: number;
    /** Top-3 share of first-5-min buy volume (%) above which the penalty applies. */
    earlyBuyerConcentrationHighPct: number;
  };
  /** A present danger signal forces the DANGER classification. */
  dangerSignals: string[];
  dangerThreshold: number;
}

export interface OpportunityConfig {
  weights: {
    age: number;
    holderGrowth: number;
    uniqueBuyers: number;
    volumeTrend: number;
    txTrend: number;
    buySellRatio: number;
    liquidityTrend: number;
    trending: number;
  };
  youngMaxAgeHours: number;
  runnerThreshold: number;
  safeButQuietThreshold: number;
  fade: {
    volumeDownPolls: number;
    volumeDownPenalty: number;
    priceVsPeakPct: number;
    priceVsPeakPenalty: number;
    liquidityDownPct: number;
    liquidityDownPenalty: number;
    holderDeclinePenalty: number;
  };
}

export interface RadarConfig {
  version: string;
  safety: SafetyConfig;
  /**
   * p3-v1 Safety screen (owner 2026-12-05): caps and market checks
   * applied after the p2-v2 Safety checks (see safety-screen.ts).
   * null = no screen (the p2-v2 behaviour; a config file without the
   * section, e.g. config/radar-p2-v2.json, replays p2-v2 exactly).
   */
  safetyScreen: SafetyScreenConfig | null;
  opportunity: OpportunityConfig;
  freshness: { staleAfterMinutes: number; ttlMinutes: number };
  holdersChart: { minAgeHours: number; minPoints: number };
  schedule: { cycleMinutes: number; tokensPerCycle: number };
  credit: Record<string, unknown>;
  /**
   * Strategy presets (P2-4, LOCKED 2026-12-05 — see docs/flags-and-outcomes.md).
   * A flag is written per preset whose thresholds the token meets.
   */
  presets: {
    safe: PresetConfig;
    balanced: PresetConfig;
    degen: PresetConfig;
  };
  /** Locked result definitions for the evaluator (P2-4, do not change after seeing data). */
  outcomes: OutcomesConfig;
  /** Flag-log rules. */
  flags: { cooldownHours: number };
  /**
   * Decision limits (P4). LOCKED 2026-12-05 by owner approval:
   * Safe 1% / Balanced 2% / Degen 5%. Versioned separately
   * (d1-v2) from the radar thresholds (p2-v2) so locking them
   * never re-opens the radar config — the radar version stays
   * p2-v2, and a decision record carries both (p2-v2/d1-v2).
   * d1-v2 adds the low-confidence guard (owner approval
   * 2026-12-05): Safety or Opportunity confidence below 50
   * means the verdict is 'Not enough data', never an allow,
   * unless a real danger is measured (which still blocks).
   */
  decision: {
    version: string;
    priceImpactLimitsPct: { safe: number; balanced: number; degen: number };
  };
}

/** One strategy preset: flag thresholds + the simulation's trade size and exit rules. */
export interface PresetConfig {
  /** Minimum Opportunity score to flag. */
  opportunityMin: number;
  /** Minimum Safety score to flag (below this, a high Opportunity is a BLOCK). */
  safetyMin: number;
  /** Simulated trade size in SOL (Jupiter quote only, no transaction). */
  solPerTrade: number;
  /** Take-profit exit: price multiple of the flag price. */
  takeProfitPct: number;
  /** Stop-loss exit: price drop % from the flag price (negative). */
  stopLossPct: number;
  /** Timeout exit in hours. */
  timeoutHours: number;
}

export interface OutcomesConfig {
  /** RUN: price reaches this multiple of the flag price within runWindowHours. */
  runMultiple: number;
  runWindowHours: number;
  /** LEAD TIME: first time price reaches this multiple of the flag price. */
  leadMultiple: number;
  /** "late": the token already rose this % in the hour before the flag. */
  latePreRisePct: number;
  latePreRiseHours: number;
  /** RUG window after a flag/block, in hours. */
  rugWindowHours: number;
  /** RUG: price falls this % (from the flag price) within the rug window. */
  rugPriceDropPct: number;
  /** RUG: pool liquidity falls this % (from the flag-time liquidity). */
  rugLiquidityDropPct: number;
  /** RUN requires pool liquidity to stay >= this USD through the window. */
  minLiquidityUsd: number;
  /** OHLCV candle width in minutes for outcome checks (15-min candles cover 24h in one call; minute candles cannot — the 1000-candle limit). */
  ohlcvAggregateMinutes: number;
  /** OHLCV candles fetched per check (100 × 15 min = 25h coverage). */
  ohlcvLimit: number;
  /**
   * Outcome checks per flag, in hours after the flag (owner 2026-12-05):
   * +1/+3/+6/+12/+24h — NOT every 15 min. One 15-min OHLCV call already
   * covers 25h, so each checkpoint costs 2-3 calls. A confirmed RUG
   * stops further checks; a RUN keeps being checked until +24h so the
   * peak is final. Definitions (RUN/LEAD/RUG) are unchanged — the
   * lead time is computed from the candles, not from the check time.
   */
  checkpointsHours: number[];
}

/** Scorer implementation versions, recorded on every flag row so a flag is never re-scored with a newer version. */
export const SAFETY_VERSION = 'safety-v1';
export const OPPORTUNITY_VERSION = 'opportunity-v1';

export const DEFAULT_RADAR_CONFIG: RadarConfig = {
  version: 'p3-v1',
  safetyScreen: DEFAULT_SAFETY_SCREEN,
  safety: {
    penalties: {
      mintAuthorityActive: 60,
      freezeAuthorityActive: 40,
      lpCreatorHeldUnlocked: 50,
      thinLiquidityUsdUnder10000: 15,
      topHolderPctOver15: 20,
      topHolderPctOver25: 40,
      top10PctOver50: 20,
      earlyBuyerConcentrationOver60: 20,
    },
    thresholds: {
      thinLiquidityUsd: 10000,
      topHolderMediumPct: 15,
      topHolderHighPct: 25,
      topHolderDangerPct: 30,
      top10HighPct: 50,
      earlyBuyerConcentrationHighPct: 60,
    },
    dangerSignals: ['mintAuthorityActive', 'freezeAuthorityActive', 'lpCreatorHeldUnlocked', 'topHolderPctOver30', 'honeypotFlagged'],
    dangerThreshold: 50,
  },
  opportunity: {
    weights: {
      age: 15,
      holderGrowth: 20,
      uniqueBuyers: 15,
      volumeTrend: 15,
      txTrend: 10,
      buySellRatio: 10,
      liquidityTrend: 10,
      trending: 5,
    },
    youngMaxAgeHours: 168,
    runnerThreshold: 70,
    safeButQuietThreshold: 35,
    fade: {
      volumeDownPolls: 2,
      volumeDownPenalty: 25,
      priceVsPeakPct: -70,
      priceVsPeakPenalty: 20,
      liquidityDownPct: -30,
      liquidityDownPenalty: 15,
      holderDeclinePenalty: 15,
    },
  },
  freshness: { staleAfterMinutes: 5, ttlMinutes: 15 },
  holdersChart: { minAgeHours: 1, minPoints: 3 },
  schedule: { cycleMinutes: 30, tokensPerCycle: 8 },
  credit: {},
  presets: {
    safe: { opportunityMin: 70, safetyMin: 85, solPerTrade: 0.25, takeProfitPct: 60, stopLossPct: -20, timeoutHours: 24 },
    balanced: { opportunityMin: 60, safetyMin: 70, solPerTrade: 0.5, takeProfitPct: 100, stopLossPct: -30, timeoutHours: 24 },
    degen: { opportunityMin: 50, safetyMin: 50, solPerTrade: 1, takeProfitPct: 200, stopLossPct: -50, timeoutHours: 24 },
  },
  outcomes: {
    runMultiple: 2,
    runWindowHours: 24,
    leadMultiple: 1.5,
    latePreRisePct: 50,
    latePreRiseHours: 1,
    rugWindowHours: 6,
    rugPriceDropPct: 80,
    rugLiquidityDropPct: 70,
    minLiquidityUsd: 10000,
    ohlcvAggregateMinutes: 15,
    ohlcvLimit: 100,
    checkpointsHours: [1, 3, 6, 12, 24],
  },
  flags: { cooldownHours: 24 },
  decision: {
    version: 'd1-v2',
    priceImpactLimitsPct: { safe: 1, balanced: 2, degen: 5 },
  },
};

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** A finite positive number (a price-impact limit must be > 0 — a 0% limit would block every trade); the default otherwise. */
function posNum(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
}

/** A non-empty array of finite positive hours; the default when the value is missing or invalid. */
function numArray(v: unknown, fallback: number[]): number[] {
  if (!Array.isArray(v) || v.length === 0) return fallback;
  const out = v.filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0);
  return out.length > 0 ? [...out].sort((a, b) => a - b) : fallback;
}

/** Validate an unknown JSON value as a RadarConfig (defaults fill gaps). */
export function parseRadarConfig(raw: unknown): RadarConfig {
  const d = isObject(raw) ? raw : {};
  const def = DEFAULT_RADAR_CONFIG;
  const safety = isObject(d.safety) ? d.safety : {};
  const safetyPen = isObject(safety.penalties) ? safety.penalties : {};
  const safetyThr = isObject(safety.thresholds) ? safety.thresholds : {};
  const opp = isObject(d.opportunity) ? d.opportunity : {};
  const oppW = isObject(opp.weights) ? opp.weights : {};
  const fade = isObject(opp.fade) ? opp.fade : {};
  const fresh = isObject(d.freshness) ? d.freshness : {};
  const hc = isObject(d.holdersChart) ? d.holdersChart : {};
  const sched = isObject(d.schedule) ? d.schedule : {};
  const presets = isObject(d.presets) ? d.presets : {};
  const outcomes = isObject(d.outcomes) ? d.outcomes : {};
  const flags = isObject(d.flags) ? d.flags : {};
  const dec = isObject(d.decision) ? d.decision : {};
  const scr = isObject(d.safetyScreen) ? d.safetyScreen : null;
  const scrDef = DEFAULT_SAFETY_SCREEN;
  const sub = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});
  const decLim = isObject(dec.priceImpactLimitsPct) ? dec.priceImpactLimitsPct : {};
  const parsePreset = (raw: unknown, fallback: PresetConfig): PresetConfig => {
    const p = isObject(raw) ? raw : {};
    return {
      opportunityMin: num(p.opportunityMin, fallback.opportunityMin),
      safetyMin: num(p.safetyMin, fallback.safetyMin),
      solPerTrade: num(p.solPerTrade, fallback.solPerTrade),
      takeProfitPct: num(p.takeProfitPct, fallback.takeProfitPct),
      stopLossPct: num(p.stopLossPct, fallback.stopLossPct),
      timeoutHours: num(p.timeoutHours, fallback.timeoutHours),
    };
  };
  return {
    version: typeof d.version === 'string' ? d.version : def.version,
    safetyScreen:
      scr === null
        ? null
        : {
            ceiling: num(scr.ceiling, scrDef.ceiling),
            confidenceCap: {
              base: num(sub(scr.confidenceCap).base, scrDef.confidenceCap.base),
              perPoint: num(sub(scr.confidenceCap).perPoint, scrDef.confidenceCap.perPoint),
            },
            onchainWeightPct: num(scr.onchainWeightPct, scrDef.onchainWeightPct),
            bondingCurveCap: num(scr.bondingCurveCap, scrDef.bondingCurveCap),
            youngPool: {
              underHours: num(sub(scr.youngPool).underHours, scrDef.youngPool.underHours),
              cap: num(sub(scr.youngPool).cap, scrDef.youngPool.cap),
            },
            fewHolders: {
              under: num(sub(scr.fewHolders).under, scrDef.fewHolders.under),
              penalty: num(sub(scr.fewHolders).penalty, scrDef.fewHolders.penalty),
            },
            shallowLiquidity: {
              underUsd: num(sub(scr.shallowLiquidity).underUsd, scrDef.shallowLiquidity.underUsd),
              penalty: num(sub(scr.shallowLiquidity).penalty, scrDef.shallowLiquidity.penalty),
            },
            devHolding: {
              overPct: num(sub(scr.devHolding).overPct, scrDef.devHolding.overPct),
              penalty: num(sub(scr.devHolding).penalty, scrDef.devHolding.penalty),
            },
            honeypotPenalty: num(scr.honeypotPenalty, scrDef.honeypotPenalty),
          },
    safety: {
      penalties: {
        mintAuthorityActive: num(safetyPen.mintAuthorityActive, def.safety.penalties.mintAuthorityActive),
        freezeAuthorityActive: num(safetyPen.freezeAuthorityActive, def.safety.penalties.freezeAuthorityActive),
        lpCreatorHeldUnlocked: num(safetyPen.lpCreatorHeldUnlocked, def.safety.penalties.lpCreatorHeldUnlocked),
        thinLiquidityUsdUnder10000: num(safetyPen.thinLiquidityUsdUnder10000, def.safety.penalties.thinLiquidityUsdUnder10000),
        topHolderPctOver15: num(safetyPen.topHolderPctOver15, def.safety.penalties.topHolderPctOver15),
        topHolderPctOver25: num(safetyPen.topHolderPctOver25, def.safety.penalties.topHolderPctOver25),
        top10PctOver50: num(safetyPen.top10PctOver50, def.safety.penalties.top10PctOver50),
        earlyBuyerConcentrationOver60: num(safetyPen.earlyBuyerConcentrationOver60, def.safety.penalties.earlyBuyerConcentrationOver60),
      },
      thresholds: {
        thinLiquidityUsd: num(safetyThr.thinLiquidityUsd, def.safety.thresholds.thinLiquidityUsd),
        topHolderMediumPct: num(safetyThr.topHolderMediumPct, def.safety.thresholds.topHolderMediumPct),
        topHolderHighPct: num(safetyThr.topHolderHighPct, def.safety.thresholds.topHolderHighPct),
        topHolderDangerPct: num(safetyThr.topHolderDangerPct, def.safety.thresholds.topHolderDangerPct),
        top10HighPct: num(safetyThr.top10HighPct, def.safety.thresholds.top10HighPct),
        earlyBuyerConcentrationHighPct: num(safetyThr.earlyBuyerConcentrationHighPct, def.safety.thresholds.earlyBuyerConcentrationHighPct),
      },
      dangerSignals: Array.isArray(safety.dangerSignals)
        ? (safety.dangerSignals as unknown[]).filter((s): s is string => typeof s === 'string')
        : [...def.safety.dangerSignals],
      dangerThreshold: num(safety.dangerThreshold, def.safety.dangerThreshold),
    },
    opportunity: {
      weights: {
        age: num(oppW.age, def.opportunity.weights.age),
        holderGrowth: num(oppW.holderGrowth, def.opportunity.weights.holderGrowth),
        uniqueBuyers: num(oppW.uniqueBuyers, def.opportunity.weights.uniqueBuyers),
        volumeTrend: num(oppW.volumeTrend, def.opportunity.weights.volumeTrend),
        txTrend: num(oppW.txTrend, def.opportunity.weights.txTrend),
        buySellRatio: num(oppW.buySellRatio, def.opportunity.weights.buySellRatio),
        liquidityTrend: num(oppW.liquidityTrend, def.opportunity.weights.liquidityTrend),
        trending: num(oppW.trending, def.opportunity.weights.trending),
      },
      youngMaxAgeHours: num(opp.youngMaxAgeHours, def.opportunity.youngMaxAgeHours),
      runnerThreshold: num(opp.runnerThreshold, def.opportunity.runnerThreshold),
      safeButQuietThreshold: num(opp.safeButQuietThreshold, def.opportunity.safeButQuietThreshold),
      fade: {
        volumeDownPolls: num(fade.volumeDownPolls, def.opportunity.fade.volumeDownPolls),
        volumeDownPenalty: num(fade.volumeDownPenalty, def.opportunity.fade.volumeDownPenalty),
        priceVsPeakPct: num(fade.priceVsPeakPct, def.opportunity.fade.priceVsPeakPct),
        priceVsPeakPenalty: num(fade.priceVsPeakPenalty, def.opportunity.fade.priceVsPeakPenalty),
        liquidityDownPct: num(fade.liquidityDownPct, def.opportunity.fade.liquidityDownPct),
        liquidityDownPenalty: num(fade.liquidityDownPenalty, def.opportunity.fade.liquidityDownPenalty),
        holderDeclinePenalty: num(fade.holderDeclinePenalty, def.opportunity.fade.holderDeclinePenalty),
      },
    },
    freshness: {
      staleAfterMinutes: num(fresh.staleAfterMinutes, def.freshness.staleAfterMinutes),
      ttlMinutes: num(fresh.ttlMinutes, def.freshness.ttlMinutes),
    },
    holdersChart: {
      minAgeHours: num(hc.minAgeHours, def.holdersChart.minAgeHours),
      minPoints: num(hc.minPoints, def.holdersChart.minPoints),
    },
    schedule: {
      cycleMinutes: num(sched.cycleMinutes, def.schedule.cycleMinutes),
      tokensPerCycle: num(sched.tokensPerCycle, def.schedule.tokensPerCycle),
    },
    credit: isObject(d.credit) ? d.credit : {},
    presets: {
      safe: parsePreset(presets.safe, def.presets.safe),
      balanced: parsePreset(presets.balanced, def.presets.balanced),
      degen: parsePreset(presets.degen, def.presets.degen),
    },
    outcomes: {
      runMultiple: num(outcomes.runMultiple, def.outcomes.runMultiple),
      runWindowHours: num(outcomes.runWindowHours, def.outcomes.runWindowHours),
      leadMultiple: num(outcomes.leadMultiple, def.outcomes.leadMultiple),
      latePreRisePct: num(outcomes.latePreRisePct, def.outcomes.latePreRisePct),
      latePreRiseHours: num(outcomes.latePreRiseHours, def.outcomes.latePreRiseHours),
      rugWindowHours: num(outcomes.rugWindowHours, def.outcomes.rugWindowHours),
      rugPriceDropPct: num(outcomes.rugPriceDropPct, def.outcomes.rugPriceDropPct),
      rugLiquidityDropPct: num(outcomes.rugLiquidityDropPct, def.outcomes.rugLiquidityDropPct),
      minLiquidityUsd: num(outcomes.minLiquidityUsd, def.outcomes.minLiquidityUsd),
      ohlcvAggregateMinutes: num(outcomes.ohlcvAggregateMinutes, def.outcomes.ohlcvAggregateMinutes),
      ohlcvLimit: num(outcomes.ohlcvLimit, def.outcomes.ohlcvLimit),
      checkpointsHours: numArray(outcomes.checkpointsHours, def.outcomes.checkpointsHours),
    },
    flags: {
      cooldownHours: num(flags.cooldownHours, def.flags.cooldownHours),
    },
    decision: {
      version: typeof dec.version === 'string' ? dec.version : def.decision.version,
      priceImpactLimitsPct: {
        safe: posNum(decLim.safe, def.decision.priceImpactLimitsPct.safe),
        balanced: posNum(decLim.balanced, def.decision.priceImpactLimitsPct.balanced),
        degen: posNum(decLim.degen, def.decision.priceImpactLimitsPct.degen),
      },
    },
  };
}

export function loadRadarConfig(path: string): RadarConfig {
  return parseRadarConfig(JSON.parse(fs.readFileSync(path, 'utf8')));
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

// ---------------------------------------------------------------------------
// Safety
// ---------------------------------------------------------------------------

export interface SafetyInput {
  /** null = mint authority revoked/never set (safe). undefined = unknown. */
  mintAuthorityActive?: boolean | null;
  /** null = freeze authority revoked/never set (safe). undefined = unknown. */
  freezeAuthorityActive?: boolean | null;
  /** Total reserve USD across pools. null = unknown. */
  totalReserveUsd?: number | null;
  /** Largest single holder share %, EXCLUDING the pool vaults and burn addresses. null = unknown. */
  topHolderPctExclPoolBurn?: number | null;
  /** Top-10 holders combined share %. null = unknown. */
  top10Pct?: number | null;
  /**
   * SHADOW, never scored: top 10 after the same exclusions, taken from 20 fetched
   * holders, so a pool in the top 10 no longer shrinks it to 9 wallets. Logged
   * for a later versioned comparison (docs/api-audit.md).
   */
  top10PctOf20?: number | null;
  /**
   * LP held by the pool creator and NOT locked/burned.
   * true = danger present. false = LP burned/locked or held by others.
   * null/undefined = unknown (e.g. pool layout unverified).
   */
  lpCreatorHeldUnlocked?: boolean | null;
  /**
   * Top-3 buyers' share (%) of the first-5-minutes buy volume.
   * Young tokens only (bonding curve or age < 1h): undefined = the
   * signal does not apply (older token — not counted in the
   * confidence denominator); null = young token, data unavailable
   * (confidence down, score never down).
   */
  earlyBuyerConcentrationPct?: number | null;
}

export interface SafetyResult {
  score: number;
  /** 0-100: share of the layer's signals that were available. */
  confidence: number;
  dangers: string[];
  reasons: string[];
  unavailable: string[];
  /** Set when the p3 Safety screen ran (e.g. 'screen-v1'); see safety-screen.ts. */
  screen?: string;
  /** The p2-v2 score/confidence before the screen (audit). */
  raw?: { score: number; confidence: number };
  /** Caps the screen applied, in plain English. */
  caps?: string[];
}

const SAFETY_SIGNALS = 6;
/** The early-buyer signal only applies to young tokens (7th signal when defined). */
const SAFETY_SIGNALS_YOUNG = 7;

export function scoreSafety(input: SafetyInput, cfg: RadarConfig = DEFAULT_RADAR_CONFIG): SafetyResult {
  const p = cfg.safety.penalties;
  const t = cfg.safety.thresholds;
  let score = 100;
  const dangers: string[] = [];
  const reasons: string[] = [];
  const unavailable: string[] = [];
  let known = 0;

  const check = (present: unknown, label: string, apply: () => void): void => {
    if (present === undefined || present === null) {
      unavailable.push(label);
      return;
    }
    known += 1;
    apply();
  };

  check(input.mintAuthorityActive, 'mint authority', () => {
    if (input.mintAuthorityActive === true) {
      score -= p.mintAuthorityActive;
      dangers.push('mintAuthorityActive');
      reasons.push(`Mint authority active (-${p.mintAuthorityActive})`);
    } else {
      reasons.push('Mint authority revoked');
    }
  });
  check(input.freezeAuthorityActive, 'freeze authority', () => {
    if (input.freezeAuthorityActive === true) {
      score -= p.freezeAuthorityActive;
      dangers.push('freezeAuthorityActive');
      reasons.push(`Freeze authority active (-${p.freezeAuthorityActive})`);
    } else {
      reasons.push('Freeze authority revoked');
    }
  });
  check(input.totalReserveUsd, 'liquidity reserve', () => {
    if (typeof input.totalReserveUsd === 'number' && input.totalReserveUsd < t.thinLiquidityUsd) {
      score -= p.thinLiquidityUsdUnder10000;
      reasons.push(`Thin liquidity $${Math.round(input.totalReserveUsd)} (-${p.thinLiquidityUsdUnder10000})`);
    }
  });
  check(input.topHolderPctExclPoolBurn, 'top holder share', () => {
    const pct = input.topHolderPctExclPoolBurn as number;
    if (pct > t.topHolderDangerPct) {
      dangers.push('topHolderPctOver30');
      score -= p.topHolderPctOver25;
      reasons.push(`Top holder ${round1(pct)}% of supply (-${p.topHolderPctOver25})`);
    } else if (pct > t.topHolderHighPct) {
      score -= p.topHolderPctOver25;
      reasons.push(`Top holder ${round1(pct)}% of supply (-${p.topHolderPctOver25})`);
    } else if (pct > t.topHolderMediumPct) {
      score -= p.topHolderPctOver15;
      reasons.push(`Top holder ${round1(pct)}% of supply (-${p.topHolderPctOver15})`);
    }
  });
  check(input.top10Pct, 'top-10 holder share', () => {
    if ((input.top10Pct as number) > t.top10HighPct) {
      score -= p.top10PctOver50;
      reasons.push(`Top 10 holders ${round1(input.top10Pct as number)}% (-${p.top10PctOver50})`);
    }
  });
  check(input.lpCreatorHeldUnlocked, 'LP lock/burn state', () => {
    if (input.lpCreatorHeldUnlocked === true) {
      score -= p.lpCreatorHeldUnlocked;
      dangers.push('lpCreatorHeldUnlocked');
      reasons.push(`LP held by creator, not locked/burned (-${p.lpCreatorHeldUnlocked})`);
    } else {
      reasons.push('LP burned/locked or not creator-held');
    }
  });
  // 7th signal, young tokens only: when the field is undefined the
  // signal does not apply and the denominator stays 6 (older token).
  // When it is defined but null, it is unavailable (confidence down).
  const totalSignals = input.earlyBuyerConcentrationPct === undefined ? SAFETY_SIGNALS : SAFETY_SIGNALS_YOUNG;
  if (input.earlyBuyerConcentrationPct !== undefined) {
    check(input.earlyBuyerConcentrationPct, 'early buyer concentration', () => {
      const pct = input.earlyBuyerConcentrationPct as number;
      if (pct > t.earlyBuyerConcentrationHighPct) {
        score -= p.earlyBuyerConcentrationOver60;
        reasons.push(`Top-3 buyers took ${round1(pct)}% of first-5-min buy volume (-${p.earlyBuyerConcentrationOver60})`);
      }
    });
  }

  return {
    score: Math.max(0, Math.min(100, round1(score))),
    confidence: round1((known / totalSignals) * 100),
    dangers,
    reasons,
    unavailable,
  };
}

// ---------------------------------------------------------------------------
// Opportunity
// ---------------------------------------------------------------------------

export interface OpportunityInput {
  /** Pool age in hours. null = unknown. */
  ageHours?: number | null;
  /** Holder-count growth % over the chart window (holders_chart, or the Guardian's own snapshots for <1h-old tokens). null = unknown. */
  holderGrowthPct?: number | null;
  /** Distinct buyer wallets in the latest trades page. null = unknown. */
  uniqueBuyers?: number | null;
  /** Volume change % vs the previous cycle. null = unknown. */
  volumeTrendPct?: number | null;
  /** Tx-count change % vs the previous cycle. null = unknown. */
  txTrendPct?: number | null;
  /** Buys / (buys + sells) in the latest trades page, 0-1. null = unknown. */
  buySellRatio?: number | null;
  /** Liquidity change % vs the previous cycle. null = unknown. */
  liquidityTrendPct?: number | null;
  /** In CoinGecko trending_pools this cycle. null = unknown. */
  trending?: boolean | null;
  /** Consecutive polls with volume down. 0 = not fading. */
  volumeDownPolls?: number;
  /** Current price vs the cycle peak, % (negative = below peak). null = unknown. */
  priceVsPeakPct?: number | null;
  /** Liquidity change % vs the cycle peak. null = unknown. */
  liquidityVsPeakPct?: number | null;
  /** Holder count falling vs the previous cycle. */
  holderDeclining?: boolean;
}

export interface OpportunityComponent {
  key: string;
  score: number | null;
  weight: number;
  reason: string;
}

export interface OpportunityResult {
  score: number;
  confidence: number;
  components: OpportunityComponent[];
  fading: boolean;
  reasons: string[];
  unavailable: string[];
}

function clamp01(x: number): number {
  return Math.max(0, Math.min(100, x));
}

/** Linear 0-100 mapping: value <= lo -> 0, value >= hi -> 100. */
function scale(v: number, lo: number, hi: number): number {
  if (v <= lo) return 0;
  if (v >= hi) return 100;
  return ((v - lo) / (hi - lo)) * 100;
}

export function scoreOpportunity(input: OpportunityInput, cfg: RadarConfig = DEFAULT_RADAR_CONFIG): OpportunityResult {
  const w = cfg.opportunity.weights;
  const components: OpportunityComponent[] = [];
  const unavailable: string[] = [];
  const reasons: string[] = [];

  const add = (key: string, weight: number, value: number | null | undefined, reason: string): void => {
    if (value === null || value === undefined) {
      components.push({ key, score: null, weight, reason: `${reason} — data unavailable` });
      unavailable.push(key);
      return;
    }
    components.push({ key, score: round1(clamp01(value)), weight, reason });
  };

  // Age: young (<7d) scores high, old scores low — but growth can still lift an old token.
  add(
    'age',
    w.age,
    input.ageHours === null || input.ageHours === undefined
      ? null
      : input.ageHours <= cfg.opportunity.youngMaxAgeHours
        ? scale(cfg.opportunity.youngMaxAgeHours - input.ageHours, 0, cfg.opportunity.youngMaxAgeHours)
        : 10,
    input.ageHours === null || input.ageHours === undefined ? 'pool age unknown' : `pool age ${round1(input.ageHours)}h`,
  );
  add(
    'holderGrowth',
    w.holderGrowth,
    input.holderGrowthPct === null || input.holderGrowthPct === undefined ? null : scale(input.holderGrowthPct, -5, 20),
    input.holderGrowthPct === null || input.holderGrowthPct === undefined
      ? 'holder growth unknown'
      : `holders ${input.holderGrowthPct >= 0 ? '+' : ''}${round1(input.holderGrowthPct)}%`,
  );
  add(
    'uniqueBuyers',
    w.uniqueBuyers,
    input.uniqueBuyers === null || input.uniqueBuyers === undefined ? null : scale(input.uniqueBuyers, 10, 150),
    input.uniqueBuyers === null || input.uniqueBuyers === undefined
      ? 'buyer wallets unknown'
      : `${input.uniqueBuyers} distinct buyers`,
  );
  add(
    'volumeTrend',
    w.volumeTrend,
    input.volumeTrendPct === null || input.volumeTrendPct === undefined ? null : scale(input.volumeTrendPct, -30, 50),
    input.volumeTrendPct === null || input.volumeTrendPct === undefined
      ? 'volume trend unknown'
      : `volume ${input.volumeTrendPct >= 0 ? '+' : ''}${round1(input.volumeTrendPct)}%`,
  );
  add(
    'txTrend',
    w.txTrend,
    input.txTrendPct === null || input.txTrendPct === undefined ? null : scale(input.txTrendPct, -30, 50),
    input.txTrendPct === null || input.txTrendPct === undefined
      ? 'tx trend unknown'
      : `tx count ${input.txTrendPct >= 0 ? '+' : ''}${round1(input.txTrendPct)}%`,
  );
  add(
    'buySellRatio',
    w.buySellRatio,
    input.buySellRatio === null || input.buySellRatio === undefined ? null : scale(input.buySellRatio, 0.35, 0.65),
    input.buySellRatio === null || input.buySellRatio === undefined
      ? 'buy/sell ratio unknown'
      : `buy share ${round1(input.buySellRatio * 100)}%`,
  );
  add(
    'liquidityTrend',
    w.liquidityTrend,
    input.liquidityTrendPct === null || input.liquidityTrendPct === undefined ? null : scale(input.liquidityTrendPct, -20, 30),
    input.liquidityTrendPct === null || input.liquidityTrendPct === undefined
      ? 'liquidity trend unknown'
      : `liquidity ${input.liquidityTrendPct >= 0 ? '+' : ''}${round1(input.liquidityTrendPct)}%`,
  );
  add(
    'trending',
    w.trending,
    input.trending === null || input.trending === undefined ? null : input.trending ? 100 : 20,
    input.trending === null || input.trending === undefined ? 'trending unknown' : input.trending ? 'in trending_pools' : 'not trending',
  );

  const present = components.filter((c) => c.score !== null);
  const totalWeight = components.reduce((s, c) => s + c.weight, 0);
  const presentWeight = present.reduce((s, c) => s + c.weight, 0);
  let score =
    presentWeight === 0 ? 0 : present.reduce((s, c) => s + (c.score as number) * c.weight, 0) / presentWeight;

  // Fade rules: subtract, never below 0.
  const fade = cfg.opportunity.fade;
  let fading = false;
  if ((input.volumeDownPolls ?? 0) >= fade.volumeDownPolls) {
    score -= fade.volumeDownPenalty;
    fading = true;
    reasons.push(`Volume down ${input.volumeDownPolls} polls in a row (-${fade.volumeDownPenalty})`);
  }
  if (input.priceVsPeakPct !== null && input.priceVsPeakPct !== undefined && input.priceVsPeakPct <= fade.priceVsPeakPct) {
    score -= fade.priceVsPeakPenalty;
    fading = true;
    reasons.push(`Price ${round1(input.priceVsPeakPct)}% below peak (-${fade.priceVsPeakPenalty})`);
  }
  if (
    input.liquidityVsPeakPct !== null &&
    input.liquidityVsPeakPct !== undefined &&
    input.liquidityVsPeakPct <= fade.liquidityDownPct
  ) {
    score -= fade.liquidityDownPenalty;
    fading = true;
    reasons.push(`Liquidity ${round1(input.liquidityVsPeakPct)}% below peak (-${fade.liquidityDownPenalty})`);
  }
  if (input.holderDeclining === true) {
    score -= fade.holderDeclinePenalty;
    fading = true;
    reasons.push(`Holders declining (-${fade.holderDeclinePenalty})`);
  }
  for (const c of present) reasons.push(`${c.key}: ${c.score} (${c.reason})`);

  return {
    score: Math.max(0, Math.min(100, round1(score))),
    confidence: round1((presentWeight / totalWeight) * 100),
    components,
    fading,
    reasons,
    unavailable,
  };
}

// ---------------------------------------------------------------------------
// Freshness + classification
// ---------------------------------------------------------------------------

export type FreshnessLabel = 'fresh' | 'stale' | 'expired';

export function scoreFreshness(fetchedAt: string | null, nowMs: number, cfg: RadarConfig = DEFAULT_RADAR_CONFIG): FreshnessLabel {
  if (fetchedAt === null) return 'expired';
  const ageMin = (nowMs - Date.parse(fetchedAt)) / 60000;
  if (!Number.isFinite(ageMin) || ageMin < 0) return 'expired';
  if (ageMin > cfg.freshness.ttlMinutes) return 'expired';
  if (ageMin > cfg.freshness.staleAfterMinutes) return 'stale';
  return 'fresh';
}

export type RadarClass = 'RUNNER' | 'WATCH' | 'SAFE_QUIET' | 'FADING' | 'DANGER' | 'INSUFFICIENT_DATA';

export function classifyRadarToken(
  safety: SafetyResult,
  opportunity: OpportunityResult,
  cfg: RadarConfig = DEFAULT_RADAR_CONFIG,
): RadarClass {
  const hasDangerSignal = safety.dangers.some((d) => cfg.safety.dangerSignals.includes(d));
  if (hasDangerSignal || safety.score < cfg.safety.dangerThreshold) return 'DANGER';
  if (safety.confidence === 0 && opportunity.confidence === 0) return 'INSUFFICIENT_DATA';
  if (opportunity.fading) return 'FADING';
  if (opportunity.score >= cfg.opportunity.runnerThreshold) return 'RUNNER';
  if (opportunity.score < cfg.opportunity.safeButQuietThreshold) return 'SAFE_QUIET';
  return 'WATCH';
}
