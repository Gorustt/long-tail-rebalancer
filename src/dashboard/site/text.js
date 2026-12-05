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
    mintAuthorityActive: 'creator can still mint more',
    freezeAuthorityActive: 'wallets can be frozen',
    topHolderPctOver30: 'one wallet holds over 30%',
    lpCreatorHeldUnlocked: 'creator holds unlocked liquidity',
    honeypotFlagged: 'CoinGecko flags a honeypot'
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
    if ((sc !== null && sc < 50) || (oc !== null && oc < 50)) return 'Flagged, low data: Not enough data';
    return 'Flagged';
  }

  var api = { presetIn: presetIn, replayLabel: replayLabel, dangerText: dangerText, decisionAge: decisionAge, ageText: ageText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GuardianText = api;
})(typeof window !== 'undefined' ? window : this);
