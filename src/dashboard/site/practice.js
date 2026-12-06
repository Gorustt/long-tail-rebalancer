/* My portfolio: a practice book kept on this device only (localStorage).
 *
 * $1,000 of practice money, separate from Guardian's own public book.
 * Every buy and sell fills at a live Jupiter quote taken through the
 * Guardian bridge (quote only: no wallet, nothing signed), with the price
 * impact shown and the same 1.5% cost a side that Guardian's book pays.
 * Token amounts are kept in raw units as integer strings (BigInt math),
 * so a sale of 25% or 50% never rounds a balance away.
 *
 * Pure functions are exported for the tests; app.js does the fetching
 * and the clicks. Simulation only, not financial advice.
 */
(function (root) {
  'use strict';

  var VERSION = 1;
  var START_USD = 1000;
  var FEE_BPS = 150; // 1.5% a side, the same as Guardian's practice book (config/portfolio.json)
  var BUY_SIZES = [25, 50, 100];
  var SELL_PCTS = [25, 50, 100];
  var MAX_LOG = 60;
  // Risk brakes: checked before every buy; sells always work so you can get out.
  var RAILS = { maxTradeUsd: 100, maxOpen: 5, dailyLossUsd: 100, paused: false, resumeDay: null };
  var RAIL_CHOICES = { maxTradeUsd: [25, 50, 100], maxOpen: [3, 5, 10], dailyLossUsd: [50, 100, 200] };

  function isNum(x) { return typeof x === 'number' && isFinite(x); }
  function round2(n) { return Math.round(n * 100) / 100; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function isRaw(s) { return typeof s === 'string' && /^\d{1,40}$/.test(s); }
  function isMint(s) { return typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s); }

  function newBook(nowIso) {
    return { v: VERSION, startUsd: START_USD, cashUsd: START_USD, createdAt: nowIso || new Date().toISOString(), pos: {}, log: [], rails: railsOf(null) };
  }

  function railsOf(r) {
    var out = {};
    Object.keys(RAILS).forEach(function (k) { out[k] = RAILS[k]; });
    if (!r || typeof r !== 'object') return out;
    Object.keys(RAIL_CHOICES).forEach(function (k) { if (RAIL_CHOICES[k].indexOf(r[k]) >= 0) out[k] = r[k]; });
    out.paused = r.paused === true;
    out.resumeDay = typeof r.resumeDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.resumeDay) ? r.resumeDay : null;
    return out;
  }

  /** The calendar day of a time, in the viewer's zone (offsetMin east of UTC). */
  function dayKey(iso, offsetMin) {
    var t = Date.parse(iso);
    return isFinite(t) ? new Date(t + (offsetMin || 0) * 60000).toISOString().slice(0, 10) : '';
  }

  /** Net P/L of today's sells. */
  function pnlToday(book, nowIso, offsetMin) {
    var d = dayKey(nowIso, offsetMin);
    return round2(book.log.filter(function (t) { return t.side === 'sell' && isNum(t.pnlUsd) && dayKey(t.at, offsetMin) === d; }).reduce(function (a, t) { return a + t.pnlUsd; }, 0));
  }

  /** Brake state: 'on', 'paused' or 'halted' (daily loss limit hit and not resumed today). */
  function brakeState(book, nowIso, offsetMin) {
    var r = book.rails || railsOf(null);
    if (r.paused) return 'paused';
    var today = dayKey(nowIso, offsetMin);
    if (pnlToday(book, nowIso, offsetMin) <= -r.dailyLossUsd && r.resumeDay !== today) return 'halted';
    return 'on';
  }

  /** Why a buy is refused before any quote, or null. Pure. */
  function checkBuy(book, mint, usd, nowIso, offsetMin) {
    var r = book.rails || railsOf(null);
    var st = brakeState(book, nowIso, offsetMin);
    if (st === 'paused') return 'Paused: buys are off until you resume. Sells still work.';
    if (st === 'halted') return 'Daily loss limit hit (' + signed(pnlToday(book, nowIso, offsetMin)) + ' today, limit ' + usd0(r.dailyLossUsd) + '): buys are off until you resume. Sells still work.';
    if (usd > r.maxTradeUsd) return 'Over your max per trade (' + usd0(r.maxTradeUsd) + ').';
    if (!book.pos[mint] && Object.keys(book.pos).length >= r.maxOpen) return 'You already hold ' + r.maxOpen + ' tokens, your max open positions.';
    if (usd > book.cashUsd + 1e-9) return 'Not enough practice cash for that buy.';
    return null;
  }

  /** A refused order goes in the trade list with its reason. Pure. */
  function logBlocked(book, mint, sym, usd, reason, nowIso) {
    var b = JSON.parse(JSON.stringify(book));
    b.log = [{ at: nowIso, side: 'blocked', mint: mint, sym: String(sym || '').slice(0, 40), usd: usd, reason: reason }].concat(b.log).slice(0, MAX_LOG);
    return b;
  }

  /** Change one brake. Pure; an unknown key or value leaves the book as it was. */
  function setRail(book, key, value, nowIso, offsetMin) {
    var b = JSON.parse(JSON.stringify(book));
    b.rails = railsOf(b.rails);
    if (key === 'paused') b.rails.paused = value === true;
    else if (key === 'resume') { b.rails.paused = false; b.rails.resumeDay = dayKey(nowIso, offsetMin); }
    else if (RAIL_CHOICES[key] && RAIL_CHOICES[key].indexOf(value) >= 0) b.rails[key] = value;
    else return book;
    return b;
  }

  /** A saved book, checked field by field; anything odd starts a new book. */
  function parse(text, nowIso) {
    var b;
    try { b = JSON.parse(text); } catch (e) { return newBook(nowIso); }
    if (!b || b.v !== VERSION || !isNum(b.cashUsd) || b.cashUsd < 0 || !b.pos || typeof b.pos !== 'object' || !Array.isArray(b.log)) return newBook(nowIso);
    var pos = {};
    Object.keys(b.pos).forEach(function (m) {
      var p = b.pos[m];
      if (isMint(m) && p && isRaw(p.raw) && p.raw !== '0' && Number.isInteger(p.dec) && p.dec >= 0 && p.dec <= 18 && isNum(p.costUsd)) {
        pos[m] = { mint: m, sym: String(p.sym || '').slice(0, 40), raw: p.raw, dec: p.dec, costUsd: p.costUsd, boughtAt: String(p.boughtAt || ''), lastPrice: isNum(p.lastPrice) ? p.lastPrice : null, lastAt: p.lastAt || null };
      }
    });
    return { v: VERSION, startUsd: isNum(b.startUsd) ? b.startUsd : START_USD, cashUsd: b.cashUsd, createdAt: String(b.createdAt || nowIso || ''), pos: pos, log: b.log.slice(0, MAX_LOG), rails: railsOf(b.rails) };
  }

  function tokensOf(raw, dec) { return Number(raw) / Math.pow(10, dec); }
  function feeOf(usd) { return round2(usd * FEE_BPS / 10000); }

  /** Raw units to sell for a share of a position (100% sells it all). */
  function sellRaw(raw, pct) {
    if (!isRaw(raw) || SELL_PCTS.indexOf(pct) < 0) return null;
    if (pct === 100) return raw;
    var r = BigInt(raw) * BigInt(pct) / BigInt(100);
    return r > BigInt(0) ? r.toString() : null;
  }

  /**
   * Apply a buy quote (from /api/quote) to the book. The tokens received are
   * the quote's out amount less the 1.5% cost. Returns { ok, book, trade } or
   * { ok: false, error }. Never changes the book it was given.
   */
  function applyBuy(book, q, sym, nowIso) {
    if (!q || q.side !== 'buy' || !isMint(q.mint) || !isRaw(q.outRaw) || q.outRaw === '0' || !isNum(q.usd) || q.usd <= 0) return { ok: false, error: 'The quote was not readable.' };
    if (!Number.isInteger(q.decimals)) return { ok: false, error: "Couldn't read the token's decimals right now, so nothing was bought." };
    if (q.usd > book.cashUsd + 1e-9) return { ok: false, error: 'Not enough practice cash for that buy.' };
    var net = (BigInt(q.outRaw) * BigInt(10000 - FEE_BPS) / BigInt(10000)).toString();
    var b = JSON.parse(JSON.stringify(book));
    var at = nowIso || new Date().toISOString();
    var p = b.pos[q.mint];
    var price = isNum(q.priceUsd) ? q.priceUsd : null;
    if (p && p.dec !== q.decimals) return { ok: false, error: 'The token changed its decimals, so nothing was bought.' };
    if (p) { p.raw = (BigInt(p.raw) + BigInt(net)).toString(); p.costUsd = round2(p.costUsd + q.usd); p.lastPrice = price || p.lastPrice; p.lastAt = at; }
    else b.pos[q.mint] = { mint: q.mint, sym: String(sym || '').slice(0, 40), raw: net, dec: q.decimals, costUsd: round2(q.usd), boughtAt: at, lastPrice: price, lastAt: at };
    b.cashUsd = round2(b.cashUsd - q.usd);
    var trade = { at: at, side: 'buy', mint: q.mint, sym: String(sym || '').slice(0, 40), usd: round2(q.usd), feeUsd: feeOf(q.usd), impactPct: isNum(q.impactPct) ? q.impactPct : null, tokens: tokensOf(net, q.decimals) };
    b.log = [trade].concat(b.log).slice(0, MAX_LOG);
    return { ok: true, book: b, trade: trade };
  }

  /**
   * Apply a sell quote. q.inRaw must be the raw amount asked for. Cash gets
   * the quote's USDC out less the 1.5% cost; P/L is against the share of
   * the cost basis that was sold.
   */
  function applySell(book, q, nowIso) {
    var p = q && book.pos[q.mint];
    if (!p) return { ok: false, error: 'No position in that token.' };
    if (q.side !== 'sell' || !isRaw(q.inRaw) || !isNum(q.usd) || q.usd < 0) return { ok: false, error: 'The quote was not readable.' };
    var held = BigInt(p.raw), sold = BigInt(q.inRaw);
    if (sold <= BigInt(0) || sold > held) return { ok: false, error: 'That is more than you hold.' };
    var b = JSON.parse(JSON.stringify(book));
    var bp = b.pos[q.mint];
    var at = nowIso || new Date().toISOString();
    var fee = feeOf(q.usd);
    var got = round2(q.usd - fee);
    var share = sold === held ? 1 : Number(sold * BigInt(1000000) / held) / 1000000;
    var cost = round2(bp.costUsd * share);
    var left = held - sold;
    if (left === BigInt(0)) delete b.pos[q.mint];
    else { bp.raw = left.toString(); bp.costUsd = round2(bp.costUsd - cost); if (isNum(q.priceUsd)) { bp.lastPrice = q.priceUsd; bp.lastAt = at; } }
    b.cashUsd = round2(b.cashUsd + got);
    var trade = { at: at, side: 'sell', mint: q.mint, sym: p.sym, usd: got, feeUsd: fee, impactPct: isNum(q.impactPct) ? q.impactPct : null, pct: share === 1 ? 100 : Math.round(share * 100), pnlUsd: round2(got - cost) };
    b.log = [trade].concat(b.log).slice(0, MAX_LOG);
    return { ok: true, book: b, trade: trade };
  }

  /**
   * Value every position at a price (prices: mint -> USD; else the last
   * price the book saw). Pure: returns the rows and the total.
   */
  function valueOf(book, prices) {
    var rows = Object.keys(book.pos).map(function (m) {
      var p = book.pos[m];
      var live = prices && isNum(prices[m]) && prices[m] > 0 ? prices[m] : null;
      var price = live !== null ? live : p.lastPrice;
      var val = isNum(price) ? round2(tokensOf(p.raw, p.dec) * price) : null;
      return { mint: m, sym: p.sym, valueUsd: val, costUsd: p.costUsd, pnlUsd: val === null ? null : round2(val - p.costUsd), pnlPct: val === null || !(p.costUsd > 0) ? null : round2((val / p.costUsd - 1) * 100), priceLive: live !== null, boughtAt: p.boughtAt };
    });
    var known = rows.every(function (r) { return r.valueUsd !== null; });
    var total = round2(book.cashUsd + rows.reduce(function (s, r) { return s + (r.valueUsd || 0); }, 0));
    return { rows: rows, totalUsd: total, complete: known, changeUsd: round2(total - book.startUsd), changePct: round2((total / book.startUsd - 1) * 100) };
  }

  /**
   * The token for "Try a $100 buy": the top trending token Guardian says
   * Entry OK; else the top trending token that only says Wait. Never one
   * that says Avoid or has not enough data. list: [{ mint, sym, label, rank }].
   */
  function pickTry(list) {
    var ranked = (list || []).filter(function (t) { return t && isMint(t.mint) && isNum(t.rank); }).sort(function (a, b) { return a.rank - b.rank; });
    return ranked.filter(function (t) { return t.label === 'Entry OK'; })[0] || ranked.filter(function (t) { return t.label === 'Wait'; })[0] || null;
  }

  function usd(n) {
    if (!isNum(n)) return '—';
    var s = n < 0 ? '−$' : '$';
    return s + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function signed(n) { return !isNum(n) ? '—' : (n < 0 ? '−$' : '+$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function usd0(n) { return '$' + Number(n).toLocaleString('en-US'); }
  function pct(n) { return !isNum(n) ? '—' : (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n).toFixed(1) + '%'; }
  function impactText(x) { return !isNum(x) ? 'price impact not measured' : x < 0.1 ? 'price impact under 0.1%' : 'price impact ' + x.toFixed(1) + '%'; }

  /** One line for the toast after a fill. */
  function tradeText(t) {
    if (t.side === 'buy') return 'Bought ' + usd(t.usd) + ' of ' + t.sym + ' (' + impactText(t.impactPct) + ', fees ' + usd(t.feeUsd) + '). Practice money.';
    return 'Sold ' + t.pct + '% of ' + t.sym + ' for ' + usd(t.usd) + ', ' + signed(t.pnlUsd) + ' (' + impactText(t.impactPct) + ', fees ' + usd(t.feeUsd) + '). Practice money.';
  }

  /**
   * The My portfolio card. v = valueOf(book, prices); tryPick = pickTry(...);
   * busy = the key of the order being quoted, if any.
   */
  function sel(key, cur, fmt) {
    return '<select class="psel" data-rail="' + key + '" aria-label="' + esc(RAIL_LABEL[key]) + '">' + RAIL_CHOICES[key].map(function (x) {
      return '<option value="' + x + '"' + (x === cur ? ' selected' : '') + '>' + fmt(x) + '</option>';
    }).join('') + '</select>';
  }
  var RAIL_LABEL = { maxTradeUsd: 'Max per trade', maxOpen: 'Max open tokens', dailyLossUsd: 'Daily loss limit' };

  /** The risk brakes card. ctx = { state, pnlToday }. */
  function brakesHtml(book, ctx) {
    var r = book.rails || railsOf(null);
    var row = function (label, sub, ctl) { return '<div class="mrow"><div>' + label + (sub ? '<small>' + sub + '</small>' : '') + '</div>' + ctl + '</div>'; };
    var status = ctx.state === 'paused' ? '<span class="pill Wait">Paused</span> Buys are off. Sells still work.'
      : ctx.state === 'halted' ? '<span class="pill Avoid">Stopped</span> Daily loss limit hit. Buys are off until you resume. <button type="button" class="lnk" data-pt="resume">Resume for today</button>'
        : '<span class="pill Pass">On</span> Every buy is checked against these first.';
    return '<div class="card"><div class="hd"><b>Risk brakes</b><small class="hd-r">this device</small></div>' +
      row('Max per trade', '', sel('maxTradeUsd', r.maxTradeUsd, usd0)) +
      row('Max open tokens', Object.keys(book.pos).length + ' open now', sel('maxOpen', r.maxOpen, String)) +
      row('Daily loss limit', 'sold today ' + signed(ctx.pnlToday), sel('dailyLossUsd', r.dailyLossUsd, usd0)) +
      '<div class="mrow"><div>Pause buys<small>a kill switch for My portfolio only; Guardian keeps trading its own book</small></div><button type="button" class="sw' + (r.paused ? ' on' : '') + '" data-pt="pause" role="switch" aria-checked="' + r.paused + '" aria-label="Pause buys"></button></div>' +
      '<p class="foot pad" style="margin:0">' + status + '</p></div>';
  }

  function html(book, v, tryPick, busy, ctx) {
    ctx = ctx || { state: 'on', pnlToday: 0 };
    var up = v.changeUsd >= 0;
    var out = '<div class="card pad"><div class="foot big-l">My portfolio · practice money on this device</div>' +
      '<div class="tv mono">' + usd(v.totalUsd) + '</div>' +
      '<div><span class="mono ' + (up ? 'up' : 'dn') + '">' + signed(v.changeUsd) + '</span> <span class="chg ' + (up ? 'up' : 'dn') + '">' + pct(v.changePct) + '</span> <span class="foot">since the ' + usd(book.startUsd).replace('.00', '') + ' start · cash ' + usd(book.cashUsd) + '</span></div>';
    if (tryPick && book.cashUsd >= 100 && v.rows.length === 0 && ctx.state === 'on' && (book.rails || RAILS).maxTradeUsd >= 100) {
      out += '<button type="button" class="pbtn pri" data-pt="buy" data-mint="' + esc(tryPick.mint) + '" data-usd="100" data-sym="' + esc(tryPick.sym) + '"' + (busy ? ' disabled' : '') + '>' + (busy === 'buy:' + tryPick.mint + ':100' ? 'Getting a Jupiter quote…' : 'Try a $100 buy of ' + esc(tryPick.sym)) + '</button>' +
        '<p class="foot" style="margin:6px 0 0">Guardian says ' + esc(tryPick.label) + ' on it right now. Buy any other token from its page on Token Radar.</p>';
    }
    out += '<p class="foot" style="margin:10px 0 0">Every buy and sell fills at a live Jupiter quote, with the price impact shown and 1.5% fees a side, like Guardian\'s book. Quote only: no wallet, nothing signed. This book is yours, apart from Guardian\'s.</p></div>';
    out += brakesHtml(book, ctx);
    out += '<div class="card"><div class="hd"><b>My positions</b><small class="hd-r">' + v.rows.length + ' open</small></div>';
    out += v.rows.length ? v.rows.map(function (r) {
      return '<div class="prow"><div class="trow" style="border:0"><button type="button" class="tmid lnkrow" data-tok="' + esc(r.mint) + '"><div class="tsym">' + esc(r.sym) + '</div><div class="tsub">Cost ' + usd(r.costUsd) + (r.priceLive ? '' : ' · last price') + '</div></button>' +
        '<div class="tr"><b class="mono">' + usd(r.valueUsd) + '</b><small class="' + (r.pnlUsd < 0 ? 'dn' : 'up') + '">' + signed(r.pnlUsd) + ' · ' + pct(r.pnlPct) + '</small></div></div>' +
        '<div class="pacts">' + SELL_PCTS.map(function (p) {
          var k = 'sell:' + r.mint + ':' + p;
          return '<button type="button" class="pbtn" data-pt="sell" data-mint="' + esc(r.mint) + '" data-pct="' + p + '"' + (busy ? ' disabled' : '') + '>' + (busy === k ? 'Quoting…' : 'Sell ' + p + '%') + '</button>';
        }).join('') + '</div></div>';
    }).join('') : '<div class="empty">No position yet.</div>';
    out += '</div>';
    out += '<div class="card"><details><summary>My trades (' + book.log.length + ')</summary><div class="in">' + (book.log.length ? book.log.map(function (t) {
      if (t.side === 'blocked') return '<p style="margin:0 0 8px"><b>Blocked: buy ' + usd(t.usd) + ' of ' + esc(t.sym) + '</b><br><span class="foot">' + esc(t.reason) + ' ' + esc(String(t.at).slice(0, 16).replace('T', ' ')) + ' UTC</span></p>';
      return '<p style="margin:0 0 8px"><b>' + (t.side === 'buy' ? 'Bought' : 'Sold ' + t.pct + '% of') + ' ' + esc(t.sym) + '</b> <span class="mono">' + usd(t.usd) + '</span>' + (t.side === 'sell' ? ' <span class="mono ' + (t.pnlUsd < 0 ? 'dn' : 'up') + '">' + signed(t.pnlUsd) + '</span>' : '') + '<br><span class="foot">' + esc(impactText(t.impactPct)) + ', fees ' + usd(t.feeUsd) + ', ' + esc(String(t.at).slice(0, 16).replace('T', ' ')) + ' UTC</span></p>';
    }).join('') : '<p class="foot">No trade yet.</p>') +
      '<button type="button" class="lnk" data-pt="reset">Start over with $1,000</button></div></details></div>';
    return out;
  }

  /** Buy chips for a token's page. */
  function buyChips(mint, sym, book, busy, ctx) {
    var cash = book.cashUsd, r = book.rails || RAILS;
    var note = ctx && ctx.state === 'paused' ? 'Paused in My portfolio: buys are off until you resume.'
      : ctx && ctx.state === 'halted' ? 'Daily loss limit hit: buys are off until you resume in My portfolio.'
        : 'Fills at a live Jupiter quote into My portfolio. Max per trade ' + usd0(r.maxTradeUsd) + '. Practice money, nothing signed.';
    var off = ctx && ctx.state !== 'on';
    return '<div class="card pad"><div class="hd" style="padding:0 0 8px"><b>Practice buy</b><small class="hd-r">cash ' + usd(cash) + '</small></div><div class="pacts">' + BUY_SIZES.map(function (n) {
      var k = 'buy:' + mint + ':' + n;
      return '<button type="button" class="pbtn" data-pt="buy" data-mint="' + esc(mint) + '" data-usd="' + n + '" data-sym="' + esc(sym) + '"' + (busy || off || n > cash || n > r.maxTradeUsd ? ' disabled' : '') + '>' + (busy === k ? 'Quoting…' : 'Buy $' + n) + '</button>';
    }).join('') + '</div><p class="foot" style="margin:8px 0 0">' + note + '</p></div>';
  }

  var api = { VERSION: VERSION, START_USD: START_USD, FEE_BPS: FEE_BPS, BUY_SIZES: BUY_SIZES, SELL_PCTS: SELL_PCTS, newBook: newBook, parse: parse, dayKey: dayKey, pnlToday: pnlToday, brakeState: brakeState, checkBuy: checkBuy, logBlocked: logBlocked, setRail: setRail, RAIL_CHOICES: RAIL_CHOICES, sellRaw: sellRaw, applyBuy: applyBuy, applySell: applySell, valueOf: valueOf, pickTry: pickTry, tradeText: tradeText, html: html, buyChips: buyChips, esc: esc };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GuardianPractice = api;
})(this);
