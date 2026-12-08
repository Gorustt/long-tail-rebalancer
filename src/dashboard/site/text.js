/* Guardian AI dashboard: small pure text helpers shared by app.js.
 * Loaded before app.js in the browser (window.GuardianText) and
 * required by the tests in Node. No data, no keys, no network.
 */
(function (root) {
  'use strict';

  var PRESETS = ['safe', 'balanced', 'degen'];

  /**
   * The preset a question names, else `fallback`.
   * "Is X safe for the Balanced preset?" names Balanced: the word
   * "safe" alone is a question about safety, not the Safe preset, so a
   * preset is read from "<name> preset" first, then from Balanced or
   * Degen anywhere, and Safe only as "Safe preset" or "Safe picks".
   */
  function presetIn(q, fallback) {
    var s = String(q || '');
    var m = /\b(safe|balanced|degen)\s+preset\b/i.exec(s);
    if (m) return m[1].toLowerCase();
    m = /\b(balanced|degen)\b/i.exec(s);
    if (m) return m[1].toLowerCase();
    if (/\bsafe\s+(picks?|tokens?|list)\b/i.test(s)) return 'safe';
    if (fallback === null) return null;
    return PRESETS.indexOf(fallback) >= 0 ? fallback : 'balanced';
  }

  /** Plain words for the radar's danger codes (never show a raw identifier). */
  var DANGER_TEXT = {
    mintAuthorityActive: 'dev can still mint more',
    freezeAuthorityActive: 'wallets can be frozen',
    topHolderPctOver30: 'one wallet holds over 30%',
    lpCreatorHeldUnlocked: 'dev holds unlocked liquidity',
    honeypotFlagged: 'CoinGecko flags a honeypot',
    't22:permanentDelegate': 'someone can take tokens from any wallet (Token-2022)',
    't22:nonTransferable': 'the token can\'t be transferred or sold (Token-2022)',
    't22:defaultAccountStateFrozen': 'new wallets start frozen (Token-2022)',
    't22:pausable': 'the issuer can pause all transfers (Token-2022)',
    't22:transferHook': 'every transfer runs the issuer\'s program (Token-2022)',
    'dev:rug-history': 'the creator\'s earlier token rugged'
  };
  function dangerText(code) {
    if (Object.prototype.hasOwnProperty.call(DANGER_TEXT, code)) return DANGER_TEXT[code];
    return String(code == null ? '' : code).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  }

  /**
   * How old a stored decision is, and whether it is too old to show as
   * the answer. A decision older than `maxMin` (default 60) is history:
   * the card says so and the live verdict line leads.
   */
  function decisionAge(ts, nowMs, maxMin) {
    var t = Date.parse(ts);
    if (!isFinite(t)) return { min: null, stale: true };
    var min = Math.max(0, Math.round((nowMs - t) / 60000));
    return { min: min, stale: min > (typeof maxMin === 'number' ? maxMin : 60) };
  }
  function ageText(min) {
    if (min == null) return 'at an unknown time';
    if (min < 60) return min + ' min ago';
    if (min < 48 * 60) return Math.round(min / 60) + ' h ago';
    return Math.round(min / 1440) + ' days ago';
  }

  /**
   * What a replay row says the Guardian did. A radar flag whose Safety
   * or Opportunity confidence is under 50 was answered Not enough data
   * by the decision rules (d1-v2), so it never reads as a plain flag.
   */
  function replayLabel(f) {
    if (!f) return '';
    if (f.kind === 'block') return 'Blocked';
    var sc = typeof f.safetyConfidence === 'number' ? f.safetyConfidence : null;
    var oc = typeof f.opportunityConfidence === 'number' ? f.opportunityConfidence : null;
    if ((sc !== null && sc < 50) || (oc !== null && oc < 50)) return 'Flagged on thin data: Not enough data';
    return 'Flagged';
  }


  var PRESET_NAMES = { safe: 'Safe', balanced: 'Balanced', degen: 'Degen' };
  function num(x) { return typeof x === 'number' && isFinite(x); }
  function r0(x) { return Math.round(x); }

  /**
   * One word and one reason for a radar row, before any badge (GMGN
   * study, 5 Dec: numbers without a verdict mean nothing to a new
   * trader). The word follows the engine's own preset verdict; this
   * never re-scores. Order: a measured danger, then missing data, then
   * the preset's pass or fail.
   */
  /**
   * Colour = meaning (display only, never a score). A number that is a
   * warning sign gets 'risk' (red) or 'warn' (amber), never green:
   * a 24h move of +300% or more, or -50% or worse (risk); pool money
   * under $100k (warn); one outside wallet over 10% of supply (warn).
   */
  function riskCue(kind, value) {
    var v = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof v !== 'number' || !isFinite(v)) return '';
    if (kind === 'chg24h') return v >= 300 || v <= -50 ? 'risk' : '';
    if (kind === 'liquidity') return v < 100000 ? 'warn' : '';
    if (kind === 'largest') return v > 10 ? 'warn' : '';
    return '';
  }

  function rowVerdict(t, preset) {
    t = t || {};
    var P = PRESET_NAMES[preset] || 'Balanced';
    var b = t.brief || {};
    var reds = b.reds || [], greens = b.greens || [];
    if (t.dangers && t.dangers.length) return { word: 'Avoid', cls: 'block', reason: cap(t.dangers.map(dangerText).join(', ')) };
    var v = t.presets && t.presets[preset];
    var sc = t.safetyConfidence, oc = t.opportunityConfidence;
    if (t.lowConfidence || !v || v.verdict === 'unknown') {
      var conf = num(sc) && num(oc) ? Math.min(sc, oc) : num(sc) ? sc : num(oc) ? oc : null;
      var miss = (b.notChecked && b.notChecked[0]) || (t.notChecked && t.notChecked[0]) || null;
      var again = lookAgain(t);
      if (again) return { word: 'Not enough data', cls: 'unknown', reason: again };
      return { word: 'Not enough data', cls: 'unknown', reason: miss ? 'Missing ' + miss + ', so Guardian won\'t guess' : conf !== null ? 'Only ' + r0(conf) + '% of the checks could run, so Guardian won\'t guess' : 'Too few checks could run, so Guardian won\'t guess' };
    }
    if (v.verdict === 'pass') return { word: 'Pass', cls: 'allow', reason: greens.length ? greens[0].text : 'Safety ' + r0(t.safety) + ', Upside ' + r0(t.opportunity) };
    var gap = presetGap(v);
    return { word: 'Wait', cls: 'wait', reason: gap || (reds.length ? reds[0].text : 'Scores under the ' + P + ' bar'), gap: gap };
  }
  /**
   * Why a preset said no, in plain words, from the engine's own reason
   * ("Opportunity 54 (confidence 80) < 60" -> "Upside 54, needs 60").
   * Null when the reason has no score gap (a danger, missing data).
   */
  function presetGap(v) {
    var m = v && /(Safety|Opportunity) ([\d.]+) \(confidence [\d.]+\) < ([\d.]+)/.exec(String(v.reason || ''));
    if (!m) return null;
    return (m[1] === 'Opportunity' ? 'Upside ' : 'Safety ') + r0(Number(m[2])) + ', needs ' + r0(Number(m[3]));
  }
  /**
   * A token read in its first minutes has no holder list on CoinGecko
   * yet. Guardian reads it again 20+ minutes after the first look, up
   * to 3 looks within 6 hours (recheck.ts). Returns the plain line, or
   * null when no further look is coming.
   */
  function lookAgain(t, nowMs) {
    var first = Date.parse(t.firstSeenAt || '');
    var looks = num(t.looks) ? t.looks : 1;
    if (!isFinite(first) || looks >= 3) return null;
    var now = num(nowMs) ? nowMs : Date.now();
    if (now - first > 6 * 3600000) return null;
    var young = num(t.ageHours) && t.ageHours < 1;
    if (!young && looks === 1) return null;
    return looks === 1
      ? 'It was minutes old, before CoinGecko listed its holders. Guardian reads it again about 20 minutes later'
      : 'Read ' + looks + ' times so far, still missing data. Guardian tries once more, then stops';
  }
  /** Internal names that leak into reasons, said in plain words. */
  function plainReason(s) { return String(s || '').replace(/Real Volume/g, 'real trading volume'); }
  function cap(s) { s = String(s || ''); return s.charAt(0).toUpperCase() + s.slice(1); }

  /** Names compared for look-alikes: letters and digits only, lower case. */
  function nameKey(s) { return String(s == null ? '' : s).toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''); }

  /**
   * Look-alike tags (GMGN study item 2): among tokens that share a
   * name, every younger one is tagged with the oldest one, which is the
   * one Guardian calls the original (ties: the deeper pool). Only
   * tokens Guardian has seen are compared, so the tag says "older
   * token", never "the real one".
   * rows: [{ mint, name, ageHours, liquidityUsd }]
   * returns { [mint]: { mint, name, others } } for the younger ones.
   */
  function lookalikes(rows) {
    var groups = {};
    (rows || []).forEach(function (r) {
      if (!r || typeof r.mint !== 'string') return;
      var k = nameKey(r.name);
      if (k.length < 2) return;
      var g = groups[k] = groups[k] || [];
      if (!g.some(function (x) { return x.mint === r.mint; })) g.push(r);
    });
    var out = {};
    Object.keys(groups).forEach(function (k) {
      var g = groups[k];
      if (g.length < 2) return;
      var aged = g.filter(function (r) { return num(r.ageHours); });
      if (!aged.length) return;
      aged.sort(function (a, b) { return b.ageHours - a.ageHours || (num(b.liquidityUsd) ? b.liquidityUsd : -1) - (num(a.liquidityUsd) ? a.liquidityUsd : -1); });
      var orig = aged[0];
      g.forEach(function (r) { if (r.mint !== orig.mint) out[r.mint] = { mint: orig.mint, name: orig.name, others: g.length - 1 }; });
    });
    return out;
  }

  /** Buys minus sells in one window, or null when either is missing. */
  function netBuys(m, w) {
    if (!m) return null;
    var b = m['buys' + w], s = m['sells' + w];
    return num(b) && num(s) ? b - s : null;
  }
  function signedInt(n) { return (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(Math.round(n)).toLocaleString('en-US'); }
  /** "Net buys 5m +4 · 1h +120", or null when neither window is known. */
  function netBuysText(m) {
    var a = netBuys(m, 'M5'), b = netBuys(m, 'H1'), parts = [];
    if (a !== null) parts.push('5m ' + signedInt(a));
    if (b !== null) parts.push('1h ' + signedInt(b));
    return parts.length ? 'Net buys ' + parts.join(' · ') : null;
  }

  /** "+12.3%" / "−4%" with a real minus, or null. */
  function signedPct(p) {
    if (!num(p)) return null;
    var r = Math.round(p * 10) / 10;
    return (r > 0 ? '+' : r < 0 ? '−' : '') + Math.abs(r) + '%';
  }

  /**
   * Words for one Scoreboard "at flag → now" card (rules sb2). Every
   * field comes from the card itself; nothing is re-scored here.
   */
  /**
   * One score in words. Under 50% checked the number is not shown: a
   * Safety 100 on 43% of the checks reads as safe when it is unknown.
   */
  function scoreWords(name, score, confidence) {
    if (num(confidence) && confidence < 50) return name + ': not enough data (' + Math.round(confidence) + '% checked)';
    if (!num(score)) return name + ': n/a';
    return name + ' ' + Math.round(score) + ' (' + (num(confidence) ? Math.round(confidence) : '?') + '% checked)';
  }
  // Upside (Opportunity) weights: the locked config/radar.json opportunity.weights
  // (tests/site-text.test.ts checks they match).
  var UPSIDE_WEIGHTS = { age: 15, buySellRatio: 10, holderGrowth: 20, liquidityTrend: 10, trending: 5, txTrend: 10, uniqueBuyers: 15, volumeTrend: 15 };
  var UPSIDE_LABELS = { age: 'Young pool', buySellRatio: 'Buys vs sells', holderGrowth: 'Holder growth', liquidityTrend: 'Liquidity trend', trending: 'Trending', txTrend: 'Trade count trend', uniqueBuyers: 'Distinct buyers', volumeTrend: 'Volume trend' };
  /**
   * The points behind Safety and Upside, from what the radar already carries:
   * Safety starts at 100, loses the points named in its reasons, then any cap;
   * Upside is the weighted average of its parts, less any fading penalty.
   */
  function scoreBreakdown(t) {
    var out = { safety: [], safetyCaps: [], safetyTotal: num(t && t.safety) ? Math.round(t.safety) : null, upside: [], fade: 0, upsideTotal: num(t && t.opportunity) ? Math.round(t.opportunity * 10) / 10 : null };
    (t && t.safetyReasons || []).forEach(function (r) {
      var m = /^(.*?)\s*\((-\d+(?:\.\d+)?)\)\s*$/.exec(r);
      if (/^Capped at /.test(r)) out.safetyCaps.push(r);
      else if (m) out.safety.push({ label: m[1], pts: Number(m[2]) });
      else out.safety.push({ label: r, pts: 0 });
    });
    var parts = (t && t.opportunityParts || []).filter(function (p) { return num(p.score) && UPSIDE_WEIGHTS[p.key]; });
    var w = parts.reduce(function (a, p) { return a + UPSIDE_WEIGHTS[p.key]; }, 0);
    var sum = 0;
    parts.forEach(function (p) {
      var pts = w ? p.score * UPSIDE_WEIGHTS[p.key] / w : 0;
      sum += pts;
      out.upside.push({ label: UPSIDE_LABELS[p.key] || p.key, pts: Math.round(pts * 10) / 10, why: String(p.reason || '').replace(/^in trending_pools$/, 'on CoinGecko trending').replace(/^tx count/, 'trades') });
    });
    out.upside.sort(function (a, b) { return b.pts - a.pts; });
    if (out.upsideTotal !== null && parts.length) {
      var gap = Math.round((sum - out.upsideTotal) * 10) / 10;
      if (gap >= 0.5) out.fade = -gap;
    }
    return out;
  }
  function flagCardText(c) {
    var s = c && c.scores;
    var conf = function (x) { return num(x) ? Math.round(x) : '?'; };
    var atFlag = s && num(s.safety) && num(s.opportunity)
      ? scoreWords('Safety', s.safety, s.safetyConfidence) + ' · ' + scoreWords('Upside', s.opportunity, s.opportunityConfidence)
      : 'Scores not recorded';
    var latestMs = c.latestAt ? Date.parse(c.latestAt) : NaN;
    var flagMs = c.ts ? Date.parse(c.ts) : NaN;
    var quiet = num(latestMs) && num(flagMs) && latestMs <= flagMs;
    var sixH;
    if (c.status !== 'done') sixH = 'Not finished';
    else if (c.rug) sixH = 'Rugged within 6h' + (num(c.returnPct) ? ', ' + signedPct(c.returnPct) + ' after costs' : '');
    else sixH = num(c.returnPct) ? signedPct(c.returnPct) + ' after costs' : 'No price';
    return {
      group: c.group === 'allowed' ? 'Allowed' : 'Not enough data',
      cls: c.group === 'allowed' ? 'allow' : 'unknown',
      atFlag: atFlag,
      sixH: sixH,
      sixHCls: c.rug || (num(c.returnPct) && c.returnPct < 0) ? 'down' : num(c.returnPct) && c.returnPct > 0 ? 'up' : '',
      now: num(c.latestPct) ? (quiet ? 'No trades since the flag, ' : '') + signedPct(c.latestPct) + ' vs the flag price' : 'No later price',
      nowCls: num(c.latestPct) ? (c.latestPct < 0 ? 'down' : c.latestPct > 0 ? 'up' : '') : '',
      // GeckoTerminal skips 15-min candles with no trades, so the "latest" candle can be the
      // one the flag fell in; then it is the last trade we know of, not a later close.
      nowLabel: quiet ? 'Last trade' : 'Latest close',
      nowAt: c.latestAt || null,
    };
  }

  /**
   * Lifecycle of a new pair (GMGN-style New / Near-bond / Migrated),
   * from the radar row's own phase and graduation. Display only.
   * New = still on a launchpad bonding curve, under 70% (or unknown);
   * Near-bond = on the curve at 70% or more; Migrated = a real pool,
   * graduated from a launchpad or launched straight on a DEX.
   */
  var NEAR_BOND_PCT = 70;
  function lifecycle(t) {
    t = t || {};
    if (t.phase === 'bonding-curve') {
      if (num(t.graduationPct) && t.graduationPct >= NEAR_BOND_PCT) return { stage: 'nearBond', label: 'Almost listed', title: 'On the launchpad curve, ' + Math.round(t.graduationPct) + '% of the way to its pool' };
      return { stage: 'new', label: 'New launch', title: num(t.graduationPct) ? 'On the launchpad curve, ' + Math.round(t.graduationPct) + '% of the way to its pool' : 'On the launchpad curve' };
    }
    return { stage: 'migrated', label: 'Listed', title: t.phase === 'migrated' ? 'Graduated to a DEX pool' : 'Trades in a DEX pool' };
  }
  var LIFECYCLE_STAGES = ['new', 'nearBond', 'migrated'];

  /**
   * What the new-pair funnel did with this token in its latest cycle,
   * from latest.json (shortList and the leftOut sample). null when the
   * funnel did not see it, or it is not in the sample: never guessed.
   */
  var FUNNEL_STAGE_NAMES = { alive: 'activity', safe: 'safety', organic: 'real trading' };
  function funnelStatus(mint, F) {
    if (!F || !mint) return null;
    var sl = F.shortList || [];
    for (var i = 0; i < sl.length; i++) {
      if (sl[i] && sl[i].mint === mint) return { word: 'Top new pick #' + (i + 1), cls: 'allow', reason: '' };
    }
    var lo = F.leftOut || [];
    for (var j = 0; j < lo.length; j++) {
      var x = lo[j];
      if (!x || x.mint !== mint) continue;
      if (x.droppedAt) return { word: 'Failed the ' + (FUNNEL_STAGE_NAMES[x.droppedAt] || x.droppedAt) + ' check', cls: 'block', reason: plainReason((x.reasons && x.reasons[0]) || '') };
      if (x.notCheckedAt) return { word: 'Couldn\'t check ' + (FUNNEL_STAGE_NAMES[x.notCheckedAt] || x.notCheckedAt), cls: 'unknown', reason: (x.notChecked && x.notChecked[0]) ? 'missing ' + plainReason(x.notChecked[0]) : '' };
    }
    return null;
  }

  /**
   * The one-tap demo token: from this cycle's rows only (a stale row
   * would show yesterday's numbers), scored with confidence, verified
   * name. Prefers a token that passes the chosen preset, so the demo
   * can show a real Allow; then GeckoTerminal trending order; then the
   * highest Opportunity. Also picks a fresh token with a danger.
   */
  function demoPick(tokens, preset, genMs, cycleMs) {
    var fresh = (tokens || []).filter(function (t) {
      var ts = Date.parse(t.ts);
      return isFinite(ts) && genMs - ts <= cycleMs && !t.lowConfidence && !t.nameUnverified && num(t.safety) && num(t.opportunity);
    });
    var passes = function (t) { return !!(t.presets && t.presets[preset] && t.presets[preset].verdict === 'pass') && !(t.dangers && t.dangers.length); };
    var order = function (a, b) {
      var ra = num(a.trendingRank) ? a.trendingRank : Infinity, rb = num(b.trendingRank) ? b.trendingRank : Infinity;
      return ra - rb || b.opportunity - a.opportunity;
    };
    var pass = fresh.filter(passes).sort(order);
    var all = fresh.slice().sort(order);
    var danger = fresh.filter(function (t) { return t.dangers && t.dangers.length > 0; }).sort(order);
    return { main: pass[0] || all[0] || null, passes: !!pass[0], danger: danger[0] || null };
  }


  /**
   * P0-4: the biggest tested sell that loses under 5%, from the Jupiter
   * sell quotes ({usd, route, receiveUsd, lossPct}). null when nothing was quoted.
   */
  function exitCap(sizes) {
    var ok = (sizes || []).filter(function (q) { return q && q.route && num(q.lossPct) && num(q.usd); });
    if (!ok.length) return null;
    var under = ok.filter(function (q) { return q.lossPct < 5; }).sort(function (a, b) { return b.usd - a.usd; })[0];
    if (!under) return 'Even a $' + Number(Math.min.apply(null, ok.map(function (q) { return q.usd; }))).toLocaleString('en-US') + ' sell loses 5% or more';
    return 'Can exit up to ~$' + Number(under.usd).toLocaleString('en-US') + ' with under 5% loss';
  }
  /**
   * Answer animation (P1-20). countFrame: the shown text of a tile number
   * at progress k (0..1), keeping its prefix, suffix, decimals and commas;
   * text with no number stays as it is. animPlan: when each part appears,
   * in ms; everything ends within 3 seconds.
   */
  function countFrame(full, k) {
    var m = String(full).match(/^([^0-9]*)([0-9][0-9,]*(?:\.[0-9]+)?)([\s\S]*)$/);
    if (!m || k >= 1) return String(full);
    var target = Number(m[2].replace(/,/g, '')), dec = (m[2].split('.')[1] || '').length;
    var e = 1 - Math.pow(1 - Math.max(0, k), 3);
    var v = target * e;
    var s = m[2].indexOf(',') >= 0 ? v.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec }) : v.toFixed(dec);
    return m[1] + s + m[3];
  }
  function animPlan(nSteps, nPills) {
    var T = nSteps ? Math.min(260, 1400 / nSteps) : 0;
    var steps = [];
    for (var i = 0; i < nSteps; i++) steps.push({ on: Math.round(i * T), done: Math.round(i * T + T * 0.85) });
    var card = Math.round(nSteps * T + 120);
    var count = card + 150;
    var pills = [];
    for (var j = 0; j < nPills; j++) pills.push(Math.min(2800, count + 700 + j * 70));
    var receipt = Math.min(2900, (pills.length ? pills[pills.length - 1] : count + 700) + 120);
    return { steps: steps, card: card, count: count, countMs: 700, pills: pills, receipt: receipt, end: 3000 };
  }
  /** A local evidence note, not a market-data export. Only allowlisted fields leave the card. */
  function movementReceipt(m) {
    var addr = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
    if (!m || typeof m.mint !== 'string' || !addr.test(m.mint) || ['1h', '24h'].indexOf(m.window) < 0) return null;
    var ms = typeof m.at === 'string' ? Date.parse(m.at) : NaN;
    if (!isFinite(ms)) return null;
    var src = 'https://www.geckoterminal.com/solana/';
    var ids = new Set();
    var rows = (Array.isArray(m.rows) ? m.rows : []).slice(0, 3).filter(function (r) {
      if (!r || typeof r.address !== 'string' || !addr.test(r.address) || ids.has(r.address)) return false;
      ids.add(r.address); return true;
    });
    if (!rows.length) return null;
    function direction(v) {
      return typeof v !== 'number' || !isFinite(v) ? 'Not verified' : v > 0 ? 'Up' : v < 0 ? 'Down' : 'No visible change';
    }
    function poolLink(r) { return '[' + r.address + '](' + src + 'pools/' + r.address + ')'; }
    var lines = [
      '# Guardian evidence note', '',
      '- Network: Solana',
      '- Token: [' + m.mint + '](' + src + 'tokens/' + m.mint + ')',
      '- Report generated: ' + new Date(ms).toISOString() + ' (not the time of a market observation)',
      '- Rolling window: ' + m.window,
      '- Pool read: ' + (m.cached === true ? 'cached' : 'not flagged as cached by Guardian'),
      '- Source: [Data provided by CoinGecko](https://www.coingecko.com/en/api/) and linked GeckoTerminal pool pages.', '',
      '## What the pools showed', '',
      'Up to three same-quote pools selected by liquidity from the first page of CoinGecko results.'
    ];
    if (typeof m.quoteMint === 'string' && addr.test(m.quoteMint)) lines.push('Shared quote mint: `' + m.quoteMint + '`.');
    lines.push('');
    rows.forEach(function (r) {
      var word = r.status === 'ok' ? direction(r.change) : r.status === 'short-history' ? 'Not enough history'
        : r.status === 'no-activity-data' ? 'No verified volume' : 'No price data';
      lines.push('- ' + poolLink(r) + ': ' + word);
    });
    var c = m.crossCheck, maxSec = 8640000000000, needSec = m.window === '1h' ? 3600 : 86400;
    if (c && Number.isSafeInteger(c.start) && Number.isSafeInteger(c.end) && c.start > 0 && c.end <= maxSec && c.end - c.start === needSec) {
      lines.push('', '## Same-window price history check', '',
        'Closed USD price window: ' + new Date(c.start * 1000).toISOString() + ' to ' + new Date(c.end * 1000).toISOString() + '.',
        'Method: [CoinGecko pool candles](https://docs.coingecko.com/reference/pool-ohlcv-contract-address), base token in USD; first candle open to last closed candle close.');
      var shown = new Set();
      (Array.isArray(c.rows) ? c.rows : []).slice(0, 2).forEach(function (r) {
        if (!r || !ids.has(r.address) || shown.has(r.address)) return;
        shown.add(r.address);
        lines.push('- ' + poolLink(r) + ': ' + direction(r.change));
      });
      if (shown.size < 2) lines.push('- Matching history for two pools was not available.');
    }
    lines.push('', '## Limits', '',
      'This note records what Guardian checked, not what caused the move. It does not establish a liquidity withdrawal.',
      'Source links open current pool pages, not snapshots. Market prices and volumes are not exported.', '');
    return { name: 'guardian-evidence-' + m.mint.slice(0, 8) + '-' + m.window + '-' + new Date(ms).toISOString().slice(0,10) + '.md', markdown: lines.join('\n') };
  }
  var api = { movementReceipt: movementReceipt, countFrame: countFrame, animPlan: animPlan, presetIn: presetIn, replayLabel: replayLabel, dangerText: dangerText, decisionAge: decisionAge, ageText: ageText,
    rowVerdict: rowVerdict, presetGap: presetGap, scoreWords: scoreWords, scoreBreakdown: scoreBreakdown, UPSIDE_WEIGHTS: UPSIDE_WEIGHTS, riskCue: riskCue, lookAgain: lookAgain, lookalikes: lookalikes, nameKey: nameKey, netBuys: netBuys, netBuysText: netBuysText, signedInt: signedInt,
    signedPct: signedPct, flagCardText: flagCardText, lifecycle: lifecycle, LIFECYCLE_STAGES: LIFECYCLE_STAGES, funnelStatus: funnelStatus, demoPick: demoPick, plainReason: plainReason, exitCap: exitCap };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GuardianText = api;
})(typeof window !== 'undefined' ? window : this);
