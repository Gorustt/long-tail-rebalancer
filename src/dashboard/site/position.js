/* Open position sheet: what you see when you tap a token in a wallet.
 *
 * MC, PNL ($ and %), balance, invested / sold, buys / sells, and two
 * buttons: Share PNL and Sell position. Sell position offers 25%, 50% or
 * 100%, priced from a live Jupiter quote through the Guardian bridge.
 * Every sell here is SIMULATED: a quote only, no transaction is built,
 * signed or sent, and nothing in the wallet changes.
 *
 * Pure functions are exported for the tests; app.js does the fetching
 * and the clicks. Simulation only, not financial advice.
 */
(function (root) {
  'use strict';

  var COST_PCT = 1.5; // fees a side, the same as Guardian's practice book (config/portfolio.json)
  var SELL_PCTS = [25, 50, 100];
  // Guardian's locked exit rules (config/portfolio-pf3.json, pf3); a test keeps these equal to the config.
  var EXIT = { takeHalfPct: 50, halfShare: 0.5, trailingPct: 25, stopLossPct: -40, poolDropPct: -50, maxHoldHours: 24 };
  var MAX_OPEN = 8;

  function isNum(x) { return typeof x === 'number' && isFinite(x); }
  function round2(n) { return Math.round(n * 100) / 100; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function usd(v, cents) {
    if (!isNum(v)) return '—';
    var a = Math.abs(v), s = v < 0 ? '−$' : '$';
    if (!cents && a >= 1e9) return s + (a / 1e9).toFixed(2) + 'B';
    if (!cents && a >= 1e6) return s + (a / 1e6).toFixed(2) + 'M';
    if (!cents && a >= 1e4) return s + (a / 1e3).toFixed(1) + 'K';
    if (a >= 0.01 || a === 0) return s + a.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return s + a.toPrecision(3);
  }
  function signed(v) { return isNum(v) ? (v > 0 ? '+' : '') + usd(v, true) : '—'; }
  function pct(v) {
    if (!isNum(v)) return '—';
    var a = Math.abs(v);
    return (v > 0 ? '+' : v < 0 ? '−' : '') + (a >= 100 ? Math.round(a).toLocaleString('en-US') : a.toFixed(2)) + '%';
  }
  function amount(n) {
    if (!isNum(n)) return '—';
    var a = Math.abs(n);
    if (a >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (a >= 1e3) return (n / 1e3).toFixed(2) + 'K';
    return a >= 1 ? n.toFixed(2) : n.toPrecision(3);
  }

  /** One of Guardian's open positions as the sheet shows it. */
  function fromGuardian(o, stakeUsd, tok) {
    if (!o || !isNum(o.entryPrice) || o.entryPrice <= 0 || !isNum(stakeUsd)) return null;
    var t = tok || {};
    // After the half sale the book carries what is left (qty) and the cash the half took out (soldUsd).
    var sold = isNum(o.soldUsd) && o.soldUsd > 0 ? o.soldUsd : 0;
    var qty = isNum(o.qty) && o.qty > 0 ? o.qty : (stakeUsd * (1 - COST_PCT / 100)) / o.entryPrice;
    var value = isNum(o.valueUsd) ? o.valueUsd : null;
    var pnlUsd = value === null ? null : round2(value + sold - stakeUsd);
    return {
      book: 'guardian', mint: o.mint, sym: t.sym || o.symbol || null, name: t.name || null, img: t.img || null,
      mc: isNum(t.mc) ? t.mc : null, priceUsd: isNum(o.priceUsd) ? o.priceUsd : null, qty: qty, valueUsd: value,
      pnlUsd: pnlUsd, pnlPct: isNum(o.pnlPct) ? o.pnlPct : null, investedUsd: stakeUsd, soldUsd: round2(sold), buys: 1, sells: sold > 0 ? 1 : 0, since: o.entryAt || null, entryPrice: o.entryPrice
    };
  }

  function num(x) { var n = typeof x === 'number' ? x : parseFloat(x); return isFinite(n) ? n : null; }

  /**
   * A token in the user's real wallet (read only). h: { mint, symbol, name, imageUrl, mc, valueUsd,
   * balance, balanceRaw, decimals }. trades: CoinGecko wallet trades in that token (or null while
   * loading, false when they could not be read); more: true when CoinGecko had more trades than one page.
   * Invested / Sold add up the USD volume of the wallet's buys and sells of this token;
   * PNL = value now + sold - invested. A token that only came in by transfer has nothing invested,
   * so its PNL % is not shown.
   */
  function fromWallet(h, trades, more) {
    if (!h || !h.mint) return null;
    var p = {
      book: 'wallet', mint: h.mint, sym: h.symbol || null, name: h.name || null, img: h.imageUrl || null,
      mc: num(h.mc), priceUsd: num(h.priceUsd), qty: num(h.balance), raw: /^[0-9]{1,30}$/.test(String(h.balanceRaw || '')) ? String(h.balanceRaw) : null,
      decimals: Number.isInteger(h.decimals) ? h.decimals : null, valueUsd: num(h.valueUsd),
      pnlUsd: null, pnlPct: null, investedUsd: null, soldUsd: null, buys: null, sells: null, partial: !!more, loading: trades === null || trades === undefined, error: trades === false
    };
    if (!Array.isArray(trades)) return p;
    var inv = 0, sold = 0, b = 0, s = 0, got = 0, first = null;
    trades.forEach(function (t) {
      var a = t && t.attributes ? t.attributes : t;
      if (!a) return;
      var v = num(a.volume_in_usd);
      if (a.to_token_address === h.mint) {
        b++; if (v !== null) inv += v;
        var q = num(a.to_token_amount); if (q !== null && q > 0 && v !== null) got += q;
        var ts = Date.parse(a.block_timestamp); if (isFinite(ts) && (first === null || ts < first)) first = ts;
      }
      else if (a.from_token_address === h.mint) { s++; if (v !== null) sold += v; }
    });
    p.buys = b; p.sells = s; p.investedUsd = round2(inv); p.soldUsd = round2(sold);
    // Entry: the average price paid on the buys read; held since the first of them.
    p.entryPrice = got > 0 && inv > 0 ? inv / got : null;
    p.since = first === null ? null : new Date(first).toISOString();
    if (p.valueUsd !== null) {
      p.pnlUsd = round2(p.valueUsd + sold - inv);
      p.pnlPct = inv > 0 ? Math.round(((p.valueUsd + sold - inv) / inv) * 10000) / 100 : null;
    }
    return p;
  }

  /** Raw units to sell from a raw balance string: an exact BigInt share, or null. */
  function sellRawOf(raw, pctSold) {
    if (!/^[0-9]{1,30}$/.test(String(raw || '')) || SELL_PCTS.indexOf(pctSold) < 0) return null;
    var units = (BigInt(raw) * BigInt(pctSold)) / 100n;
    return units >= 1n ? units.toString() : null;
  }

  /** Raw units to sell: pct of qty tokens, at dec decimals. A string, or null when nothing is left to sell. */
  function sellRaw(qty, dec, pctSold) {
    if (!isNum(qty) || qty <= 0 || !(Number.isInteger(dec) && dec >= 0 && dec <= 18) || SELL_PCTS.indexOf(pctSold) < 0) return null;
    var units = Math.floor(qty * Math.pow(10, dec) * pctSold / 100);
    if (!(units >= 1)) return null;
    var s = BigInt(units).toString();
    return s.length > 30 ? null : s;
  }

  /** The one-line toast for a simulated sell from a /api/quote answer. */
  function sellText(q, pctSold, sym) {
    if (!q || !isNum(q.usd) || q.usd <= 0) return null;
    var fee = round2(q.usd * COST_PCT / 100), net = round2(q.usd - fee);
    return 'Simulated: selling ' + pctSold + '% of ' + sym + ' gets about ' + usd(net, true) + ' after ' + usd(fee, true) + ' fees' +
      (isNum(q.impactPct) ? ' (price impact ' + q.impactPct + '%)' : '') + '. Nothing traded.';
  }

  function shareText(p) {
    if (p.book === 'wallet') {
      return (p.sym || 'Token') + ' PNL ' + signed(p.pnlUsd) + (isNum(p.pnlPct) ? ' (' + pct(p.pnlPct) + ')' : '') + ': ' + usd(p.investedUsd, true) + ' in, ' + usd(p.soldUsd, true) +
        ' out, ' + usd(p.valueUsd, true) + ' still held. Read with Guardian AI, data by CoinGecko API. Not financial advice.';
    }
    return 'Guardian AI paper trade: ' + (p.sym || 'token') + ' ' + pct(p.pnlPct) + ' (' + signed(p.pnlUsd) + ') on ' + usd(p.investedUsd, true) +
      ' invested. Simulation only, not financial advice.';
  }

  function exitPlan() {
    return 'Guardian sells half at +' + EXIT.takeHalfPct + '% and the rest on a ' + EXIT.trailingPct + '% trailing stop from the high. It sells all at ' +
      String(EXIT.stopLossPct).replace('-', '−') + '% (stop loss), if liquidity falls ' + Math.abs(EXIT.poolDropPct) + '% or Watch says get out, and after ' +
      EXIT.maxHoldHours + ' h at most. Locked on Solana devnet (pf3).';
  }

  /**
   * The sheet. opts: { avatar: html, busy: 'sell:<pct>' or null, open: true when the sell row is shown }.
   */
  function sheetHtml(p, opts) {
    var o = opts || {};
    var cls = function (v) { return isNum(v) ? (v < 0 ? 'dn' : v > 0 ? 'up' : '') : ''; };
    var head = '<div class="op-hd"><b>Open position</b><span class="op-mc"><small>MC</small> <b class="mono">' + usd(p.mc) + '</b></span></div>';
    var who = '<div class="op-who">' + (o.avatar || '') + '<div class="op-nm"><b>' + esc(p.sym || '—') + '</b>' + (p.name && p.name !== p.sym ? '<small>' + esc(p.name) + '</small>' : '') + '</div></div>';
    var grid = '<div class="op-grid">' +
      '<div><small>PNL</small><b class="mono ' + cls(p.pnlUsd) + '">' + signed(p.pnlUsd) + '</b>' + (isNum(p.pnlPct) ? ' <span class="chg ' + cls(p.pnlPct) + '">' + pct(p.pnlPct) + '</span>' : '') + '</div>' +
      '<div><small>Balance (' + amount(p.qty) + ' ' + esc(p.sym || '') + ')</small><b class="mono">' + usd(p.valueUsd, true) + '</b></div>' +
      '<div><small>Invested / Sold</small><b class="mono">' + usd(p.investedUsd, true) + ' / ' + usd(p.soldUsd, true) + '</b></div>' +
      '<div><small>Buys / Sells</small><b class="mono">' + (isNum(p.buys) ? p.buys : '—') + ' / ' + (isNum(p.sells) ? p.sells : '—') + '</b></div></div>';
    var plan = p.book === 'guardian' ? '<p class="op-plan">' + esc(exitPlan()) + '</p>'
      : p.loading ? '<p class="op-plan">Reading this wallet\'s trades in ' + esc(p.sym || 'this token') + ' from CoinGecko…</p>'
      : p.error ? '<p class="op-plan">Could not read this wallet\'s trades in ' + esc(p.sym || 'this token') + ' just now, so PNL is not shown. Your real wallet, read only.</p>'
      : '<p class="op-plan">Your real wallet, read only. Invested and Sold add up this wallet\'s buys and sells of ' + esc(p.sym || 'this token') + (p.partial ? ' in its latest 300 trades' : '') + '.' +
        (p.investedUsd === 0 ? ' Nothing was bought here, so it came in by transfer and has no PNL %.' : '') + '</p>';
    var sell = o.open ? '<div class="op-sell">' + SELL_PCTS.map(function (k) {
      var b = o.busy === 'sell:' + k;
      return '<button type="button" class="pbtn" data-ps="sell" data-pct="' + k + '"' + (o.busy ? ' disabled' : '') + '>' + (b ? 'Quoting…' : 'Sell ' + k + '%') + '</button>';
    }).join('') + '</div><p class="op-note">Simulated sell: a live Jupiter quote with ' + COST_PCT + '% fees taken off. No transaction, nothing signed, ' + (p.book === 'wallet' ? 'your wallet stays as it is.' : 'the position stays.') + '</p>' : '';
    var acts = '<div class="op-acts"><button type="button" class="pbtn" data-ps="share">Share PNL</button><button type="button" class="pbtn op-red" data-ps="open" aria-expanded="' + (o.open ? 'true' : 'false') + '">Sell position</button></div>';
    return '<div class="op" data-ps-mint="' + esc(p.mint) + '">' + head + who + grid + plan + acts + sell + '</div>';
  }

  var api = { COST_PCT: COST_PCT, EXIT: EXIT, MAX_OPEN: MAX_OPEN, SELL_PCTS: SELL_PCTS, fromGuardian: fromGuardian, fromWallet: fromWallet, sellRaw: sellRaw, sellRawOf: sellRawOf, sellText: sellText, shareText: shareText, exitPlan: exitPlan, sheetHtml: sheetHtml, esc: esc };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GuardianPosition = api;
})(typeof window !== 'undefined' ? window : this);
