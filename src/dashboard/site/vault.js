/* Guardian wallet and transfers: paper money only.
 *
 * Each device gets its own Guardian wallet the first time Guardian opens:
 * an address made from 32 random bytes, kept in this browser, holding
 * paper SOL and USDC (it starts with 1,000 USDC of practice money).
 * Nobody holds a key for that address, so it can't sign or receive
 * anything real: the page says never to send real funds there.
 *
 * Moves between the Guardian wallet and My wallet work like an exchange:
 *   Withdraw (Guardian -> My wallet): instant, no signature.
 *   Deposit (My wallet -> Guardian): you confirm by signing a short
 *   message in your wallet. Signing a message is free and sends nothing;
 *   no transaction is built, nothing happens on Solana.
 * My wallet's real balance never changes; its paper balance here is the
 * real balance plus the paper moves to and from it.
 *
 * Connect wallet reads Phantom or Solflare through the wallet's own
 * injected provider: the address and a message signature, never a seed
 * phrase or a private key.
 *
 * Pure functions are exported for the tests. Simulation only, not
 * financial advice.
 */
(function (root) {
  'use strict';

  var KEY = 'guardian.vault.v1';
  var MY_KEY = 'guardian.mywallet.v1';
  var START = { SOL: 0, USDC: 1000 };
  var ASSETS = ['SOL', 'USDC'];
  var DEC = { SOL: 9, USDC: 6 };
  var QUICK = [25, 50, 100];
  var MAX_LOG = 50;
  var ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  var B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

  function isNum(x) { return typeof x === 'number' && isFinite(x); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function short(a) { a = String(a || ''); return a.length > 10 ? a.slice(0, 4) + '…' + a.slice(-4) : a; }
  function rd(x, d) { var m = Math.pow(10, d); return Math.round(x * m) / m; }
  function floorTo(x, d) { var m = Math.pow(10, d); return Math.floor(x * m + 1e-7) / m; }

  /** Base58 (Bitcoin alphabet) of a byte array: how Solana writes addresses. */
  function base58(bytes) {
    var digits = [];
    for (var i = 0; i < bytes.length; i++) {
      var carry = bytes[i];
      for (var j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
      while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
    }
    var out = '';
    for (var k = 0; k < bytes.length && bytes[k] === 0; k++) out += '1';
    for (var q = digits.length - 1; q >= 0; q--) out += B58[digits[q]];
    return out;
  }
  function randomBytes(n) {
    var b = new Uint8Array(n);
    var c = root.crypto || (typeof globalThis !== 'undefined' && globalThis.crypto);
    if (c && c.getRandomValues) c.getRandomValues(b);
    else for (var i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256);
    return b;
  }

  /** A new Guardian wallet. rand(n) gives n random bytes (tests pass their own). */
  function newAccount(nowIso, rand) {
    var bytes = (rand || randomBytes)(32);
    return { v: 1, address: base58(bytes), createdAt: nowIso, cash: { SOL: START.SOL, USDC: START.USDC }, transfers: [] };
  }

  function okTransfer(t) {
    return t && (t.kind === 'withdraw' || t.kind === 'deposit') && ASSETS.indexOf(t.asset) >= 0 && isNum(t.amount) && t.amount > 0 &&
      isFinite(Date.parse(t.at)) && ADDR_RE.test(String(t.my || ''));
  }
  /** A saved Guardian wallet, or a new one when the save is missing or broken. */
  function parse(str, nowIso, rand) {
    var a = null;
    try { a = JSON.parse(str); } catch (e) { a = null; }
    if (!a || a.v !== 1 || !ADDR_RE.test(String(a.address || '')) || !a.cash || !isFinite(Date.parse(a.createdAt))) return newAccount(nowIso, rand);
    var cash = {};
    for (var i = 0; i < ASSETS.length; i++) {
      var v = a.cash[ASSETS[i]];
      if (!isNum(v) || v < 0) return newAccount(nowIso, rand);
      cash[ASSETS[i]] = rd(v, DEC[ASSETS[i]]);
    }
    var log = Array.isArray(a.transfers) ? a.transfers.filter(okTransfer).slice(0, MAX_LOG) : [];
    return { v: 1, address: a.address, createdAt: a.createdAt, cash: cash, transfers: log, paper: paperOf(a.paper) };
  }

  /* ---------- Paper buys from the Token Radar: kept on this device only ----------
   * A paper buy takes USDC from this wallet at a live Jupiter quote (quote only,
   * nothing signed or sent) less the same 1.5% cost a side as Guardian's books.
   * These trades never enter Guardian's own books, logs or reports. */
  var FEE_BPS = 150;
  var MINT_RE = ADDR_RE;
  function isRaw(x) { return typeof x === 'string' && /^\d{1,40}$/.test(x); }
  function okPos(p) { return p && MINT_RE.test(String(p.mint || '')) && isRaw(p.raw) && p.raw !== '0' && Number.isInteger(p.dec) && isNum(p.costUsd) && p.costUsd > 0 && isFinite(Date.parse(p.at)); }
  function okTrade(t) { return t && (t.side === 'buy' || t.side === 'sell') && MINT_RE.test(String(t.mint || '')) && isNum(t.usd) && isFinite(Date.parse(t.at)); }
  function paperOf(x) {
    var pos = {};
    if (x && x.pos && typeof x.pos === 'object') Object.keys(x.pos).forEach(function (m) { var p = x.pos[m]; if (okPos(p) && p.mint === m) pos[m] = p; });
    return { pos: pos, log: x && Array.isArray(x.log) ? x.log.filter(okTrade).slice(0, MAX_LOG) : [] };
  }
  function copy(a) { return JSON.parse(JSON.stringify(a)); }

  /** Sell-back loss at a buy size, from the honeypot check's sizes [[usd, receiveUsd]]: straight line on a log scale between the sizes it read. */
  function lossAt(sizes, usdIn) {
    var pts = (sizes || []).filter(function (x) { return x && isNum(x[0]) && x[0] > 0 && isNum(x[1]); }).map(function (x) { return [x[0], (1 - x[1] / x[0]) * 100]; }).sort(function (a, b) { return a[0] - b[0]; });
    if (!pts.length || !isNum(usdIn) || usdIn <= 0) return null;
    if (usdIn <= pts[0][0]) return rd(Math.max(0, pts[0][1]), 1);
    for (var i = 1; i < pts.length; i++) {
      if (usdIn <= pts[i][0]) {
        var k = (Math.log(usdIn) - Math.log(pts[i - 1][0])) / (Math.log(pts[i][0]) - Math.log(pts[i - 1][0]));
        return rd(Math.max(0, pts[i - 1][1] + k * (pts[i][1] - pts[i - 1][1])), 1);
      }
    }
    return rd(Math.max(0, pts[pts.length - 1][1]), 1);
  }
  /** The biggest size whose sell-back loss stays under maxLossPct, or null when none does. */
  function sizeFromSellTest(sizes, choices, maxLossPct) {
    var ok = (choices || []).filter(function (c) { var l = lossAt(sizes, c); return l !== null && l < maxLossPct; });
    return ok.length ? Math.max.apply(null, ok) : null;
  }
  /** Apply a buy quote (/api/quote side=buy). Returns { ok, acct, trade } or { ok: false, error }. */
  function applyPaperBuy(acct, q, sym, nowIso) {
    if (!q || q.side !== 'buy' || !MINT_RE.test(String(q.mint || '')) || !isRaw(q.outRaw) || q.outRaw === '0' || !isNum(q.usd) || q.usd <= 0) return { ok: false, error: 'The quote was not readable.' };
    if (!Number.isInteger(q.decimals)) return { ok: false, error: 'Couldn\'t read the token\'s decimals, so nothing was bought.' };
    if (q.usd > acct.cash.USDC + 1e-9) return { ok: false, error: 'Not enough USDC in the Guardian wallet.' };
    var b = copy(acct), at = nowIso || new Date().toISOString();
    b.paper = paperOf(b.paper);
    var net = (BigInt(q.outRaw) * BigInt(10000 - FEE_BPS) / BigInt(10000)).toString();
    var p = b.paper.pos[q.mint];
    if (p && p.dec !== q.decimals) return { ok: false, error: 'The token changed its decimals, so nothing was bought.' };
    var price = isNum(q.priceUsd) ? q.priceUsd : null;
    var fillPx = Number(net) > 0 ? q.usd / (Number(net) / Math.pow(10, q.decimals)) : null; // what one token cost, fee included
    if (p) { p.raw = (BigInt(p.raw) + BigInt(net)).toString(); p.costUsd = rd(p.costUsd + q.usd, 2); }
    else b.paper.pos[q.mint] = { mint: q.mint, sym: String(sym || '').slice(0, 40), raw: net, dec: q.decimals, costUsd: rd(q.usd, 2), entryPrice: fillPx, spotPrice: price, at: at };
    b.cash.USDC = rd(b.cash.USDC - q.usd, 6);
    var trade = { at: at, side: 'buy', mint: q.mint, sym: String(sym || '').slice(0, 40), usd: rd(q.usd, 2), feeUsd: rd(q.usd * FEE_BPS / 10000, 2), impactPct: isNum(q.impactPct) ? q.impactPct : null, priceUsd: price };
    b.paper.log = [trade].concat(b.paper.log).slice(0, MAX_LOG);
    return { ok: true, acct: b, trade: trade };
  }
  /** Apply a sell quote for the whole position (/api/quote side=sell, raw = what is held). */
  function applyPaperSell(acct, q, nowIso) {
    var p = q && acct.paper && acct.paper.pos[q.mint];
    if (!p) return { ok: false, error: 'No paper position in that token.' };
    if (q.side !== 'sell' || q.inRaw !== p.raw || !isNum(q.usd) || q.usd < 0) return { ok: false, error: 'The quote was not readable.' };
    var b = copy(acct), at = nowIso || new Date().toISOString();
    var fee = rd(q.usd * FEE_BPS / 10000, 2), got = rd(q.usd - fee, 2);
    delete b.paper.pos[q.mint];
    b.cash.USDC = rd(b.cash.USDC + got, 6);
    var trade = { at: at, side: 'sell', mint: q.mint, sym: p.sym, usd: got, feeUsd: fee, impactPct: isNum(q.impactPct) ? q.impactPct : null, pnlUsd: rd(got - p.costUsd, 2) };
    b.paper.log = [trade].concat(b.paper.log).slice(0, MAX_LOG);
    return { ok: true, acct: b, trade: trade };
  }
  /** Each paper position valued at a price (mint -> USD), else its buy price. */
  function paperRows(acct, prices) {
    var pos = (acct.paper && acct.paper.pos) || {};
    return Object.keys(pos).map(function (m) {
      var p = pos[m], tokens = Number(p.raw) / Math.pow(10, p.dec), entry = tokens > 0 ? p.costUsd / tokens : null;
      /* A snapshot price read before the buy is older than the fill, so the position shows at its buy price until a newer read. */
      var stale = prices && isNum(prices._at) && Date.parse(p.at) > prices._at;
      var live = !stale && prices && isNum(prices[m]) && prices[m] > 0 ? prices[m] : null, px = live !== null ? live : entry;
      var val = isNum(px) ? rd(tokens * px, 2) : null;
      return { mint: m, sym: p.sym, costUsd: p.costUsd, valueUsd: val, pnlPct: val === null ? null : rd((val / p.costUsd - 1) * 100, 1), live: live !== null, at: p.at, entryPrice: entry, priceUsd: px, raw: p.raw };
    }).sort(function (a, b) { return Date.parse(b.at) - Date.parse(a.at); });
  }

  function amountText(x, asset) {
    if (!isNum(x)) return '—';
    var d = asset === 'SOL' ? 4 : 2;
    var s = x !== 0 && Math.abs(x) < Math.pow(10, -d) ? String(rd(x, DEC[asset] || 9)) : x.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: d });
    return s + ' ' + asset;
  }

  /** Paper moves to and from one of your wallets: withdrawals in, deposits out. */
  function paperNet(acct, address) {
    var net = { SOL: 0, USDC: 0 };
    ((acct && acct.transfers) || []).forEach(function (t) {
      if (t.my !== address) return;
      net[t.asset] += t.kind === 'withdraw' ? t.amount : -t.amount;
    });
    net.SOL = rd(net.SOL, DEC.SOL); net.USDC = rd(net.USDC, DEC.USDC);
    return net;
  }
  /** What My wallet can send to Guardian: its real SOL and USDC plus paper moves, never below 0. */
  function myAvailable(real, acct, address) {
    var net = paperNet(acct, address), out = {};
    ASSETS.forEach(function (k) {
      var r = real && isNum(real[k]) ? real[k] : 0;
      out[k] = Math.max(0, rd(r + net[k], DEC[k]));
    });
    return out;
  }

  /** Read a typed amount: a number, or an error line. */
  function checkAmount(text, asset, avail) {
    var s = String(text == null ? '' : text).trim().replace(',', '.');
    if (!s) return { error: 'Enter an amount.' };
    if (!/^[0-9]*\.?[0-9]*$/.test(s) || s === '.') return { error: 'Enter a number, like 0.5.' };
    var dot = s.indexOf('.');
    if (dot >= 0 && s.length - dot - 1 > DEC[asset]) return { error: asset + ' takes up to ' + DEC[asset] + ' decimals.' };
    var n = Number(s);
    if (!(n > 0)) return { error: 'Enter an amount above 0.' };
    if (!isNum(avail) || n > avail + 1e-12) return { error: 'More than you have: ' + amountText(isNum(avail) ? avail : 0, asset) + ' available.' };
    return { amount: rd(n, DEC[asset]) };
  }
  /** The 25%, 50% and Max chips: a share of what is available, rounded down. */
  function quick(avail, pctOf, asset) {
    if (!isNum(avail) || avail <= 0 || QUICK.indexOf(pctOf) < 0) return 0;
    return pctOf === 100 ? rd(avail, DEC[asset]) : floorTo(avail * pctOf / 100, DEC[asset]);
  }

  /**
   * Move paper money. kind 'withdraw' (Guardian -> My wallet) or 'deposit' (My wallet -> Guardian).
   * o: { at, my (your wallet's address), avail (what that side holds), wallet (Phantom, Solflare), sig, id }.
   * Pure: returns { ok, acct, transfer } with a new account, or { ok: false, error }.
   */
  function applyTransfer(acct, kind, asset, amount, o) {
    o = o || {};
    if (kind !== 'withdraw' && kind !== 'deposit') return { ok: false, error: 'Unknown transfer.' };
    if (ASSETS.indexOf(asset) < 0) return { ok: false, error: 'Only SOL and USDC move here.' };
    if (!ADDR_RE.test(String(o.my || ''))) return { ok: false, error: 'Connect My wallet first.' };
    if (!isNum(amount) || amount <= 0) return { ok: false, error: 'Enter an amount above 0.' };
    var avail = kind === 'withdraw' ? acct.cash[asset] : o.avail;
    if (!isNum(avail) || amount > avail + 1e-12) return { ok: false, error: 'More than you have: ' + amountText(isNum(avail) ? avail : 0, asset) + ' available.' };
    if (kind === 'deposit' && !o.sig) return { ok: false, error: 'Confirm in your wallet first.' };
    var cash = { SOL: acct.cash.SOL, USDC: acct.cash.USDC };
    cash[asset] = rd(cash[asset] + (kind === 'withdraw' ? -amount : amount), DEC[asset]);
    var t = { id: o.id || String(Date.parse(o.at) || Date.now()), kind: kind, asset: asset, amount: rd(amount, DEC[asset]), at: o.at, my: o.my };
    if (o.wallet) t.wallet = String(o.wallet).slice(0, 20);
    if (o.sig) t.sig = String(o.sig).slice(0, 12);
    return { ok: true, transfer: t, acct: { v: 1, address: acct.address, createdAt: acct.createdAt, cash: cash, transfers: [t].concat(acct.transfers || []).slice(0, MAX_LOG), paper: paperOf(acct.paper) } };
  }

  function totalUsd(cash, solPrice) {
    var sol = cash && isNum(cash.SOL) ? cash.SOL : 0, usdc = cash && isNum(cash.USDC) ? cash.USDC : 0;
    if (sol > 0 && !isNum(solPrice)) return null;
    return rd(usdc + sol * (isNum(solPrice) ? solPrice : 0), 2);
  }

  function transferLine(t) {
    var amt = amountText(t.amount, t.asset);
    return t.kind === 'withdraw' ? 'Withdrew ' + amt + ' to My wallet ' + short(t.my) + ', no signature'
      : 'Deposited ' + amt + ' from My wallet ' + short(t.my) + ', signed' + (t.wallet ? ' in ' + t.wallet : '');
  }

  /** The message your wallet signs for a deposit. Plain text so the wallet shows exactly what it is. */
  function depositMessage(guardianAddr, myAddr, asset, amount, nowIso) {
    return 'Guardian AI paper deposit\n\n' +
      'Move ' + amountText(amount, asset) + ' of paper money\n' +
      'from your wallet ' + myAddr + '\n' +
      'to your Guardian wallet ' + guardianAddr + '\n\n' +
      'This is a signature, not a transaction: it costs nothing and sends nothing on Solana.\n' +
      'Time: ' + nowIso;
  }

  /* ---------- the cards ---------- */
  function usd(v) { return isNum(v) ? '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—'; }

  /** The Guardian wallet card at the top of the Guardian page. */
  function cardHtml(acct, solPrice, prices, symFn, noteFn) {
    var cashTot = totalUsd(acct.cash, solPrice), rows = paperRows(acct, prices);
    var inTok = rows.reduce(function (t, r) { return t + (isNum(r.valueUsd) ? r.valueUsd : 0); }, 0);
    var tot = isNum(cashTot) ? rd(cashTot + inTok, 2) : null;
    var nm = typeof symFn === 'function' ? symFn : function (r) { return r.sym || short(r.mint); };
    var pos = rows.length ? '<div class="vw-pos"><div class="foot big-l">Manual paper buys · ' + usd(rd(inTok, 2)) + ' in tokens</div>' + rows.map(function (r) {
      return '<button type="button" class="trow" data-vt="pos" data-mint="' + esc(r.mint) + '"><span class="vw-ic">' + esc(String(nm(r)).replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?') + '</span><div class="tmid"><div class="tsym">' + esc(nm(r)) + ' <span class="vw-man">Manual</span></div><div class="tsub">Cost ' + usd(r.costUsd) + (r.live ? '' : ' · price at buy') + '</div>' + (typeof noteFn === 'function' && noteFn(r) ? '<div class="tsub vw-plan">' + esc(noteFn(r)) + '</div>' : '') + '</div>' +
        '<div class="tr"><b class="mono">' + usd(r.valueUsd) + '</b><small class="mono ' + (isNum(r.pnlPct) ? (r.pnlPct < 0 ? 'dn' : r.pnlPct > 0 ? 'up' : '') : '') + '">' + (isNum(r.pnlPct) ? (r.pnlPct > 0 ? '+' : r.pnlPct < 0 ? '−' : '') + Math.abs(r.pnlPct).toFixed(1) + '%' : '—') + '</small></div></button>';
    }).join('') + '</div>' : '';
    var row = function (asset, sub) {
      var v = asset === 'USDC' ? acct.cash.USDC : isNum(solPrice) ? rd(acct.cash.SOL * solPrice, 2) : null;
      return '<div class="vw-asset"><span class="vw-ic vw-' + asset.toLowerCase() + '">' + asset.charAt(0) + '</span><div class="tmid"><b>' + asset + '</b><small>' + sub + '</small></div>' +
        '<div class="tr"><b class="mono">' + esc(amountText(acct.cash[asset], asset).replace(' ' + asset, '')) + '</b><small class="mono">' + usd(v) + '</small></div></div>';
    };
    return '<div class="card pad vw">' +
      '<div class="vw-top"><div><b>Your paper buys</b><small>Created with your account · this device only · separate from Guardian\'s practice wallet</small></div>' +
      '<button type="button" class="vw-copy mono" data-vt="copy" aria-label="Copy Guardian wallet address">' + esc(short(acct.address)) + ' <span aria-hidden="true">⧉</span></button></div>' +
      '<div class="foot big-l">Balance · paper money</div><div class="tv mono">' + usd(tot) + '</div>' +
      '<div class="vw-acts"><button type="button" class="pbtn pri" data-vt="deposit">Deposit</button><button type="button" class="pbtn" data-vt="withdraw">Withdraw</button><button type="button" class="pbtn" data-vt="history">History</button></div>' +
      row('SOL', isNum(solPrice) ? usd(solPrice) + ' · CoinGecko API' : 'price not read yet') + row('USDC', '$1.00') +
      pos + '<p class="foot vw-note">Paper wallet: no key exists for this address, so never send real funds to it. ' + (rows.length ? 'Paper buys stay on this device and never count in Guardian\'s own books.' : 'Paper buys from the Token Radar land here and never count in Guardian\'s own books.') + '</p></div>';
  }

  /**
   * The transfer sheet. s: { kind, asset, text, error, busy, my (address or null), live (wallet connected now),
   * walletName, avail: { SOL, USDC }, guardian (address) }.
   */
  function transferHtml(s) {
    var dep = s.kind === 'deposit';
    var from = dep ? 'My wallet' : 'Guardian wallet', to = dep ? 'Guardian wallet' : 'My wallet';
    var fromA = dep ? s.my : s.guardian, toA = dep ? s.guardian : s.my;
    var head = '<h2>' + (dep ? 'Deposit' : 'Withdraw') + '</h2><p class="sub">' + (dep ? 'From My wallet to your Guardian wallet. You confirm in your wallet with a free signature.' : 'From your Guardian wallet to My wallet. Instant, no signature.') + '</p>';
    if (!s.my) {
      return head + '<div class="card pad"><p>Connect My wallet first, so Guardian knows where ' + (dep ? 'the deposit comes from' : 'to send it') + '.</p>' +
        '<button type="button" class="pbtn pri" data-go="watch" data-seg="me">Go to My wallet</button></div>';
    }
    var avail = s.avail && isNum(s.avail[s.asset]) ? s.avail[s.asset] : 0;
    var route = '<div class="card vw-route"><div class="mrow"><div>From<small>' + from + '</small></div><span class="v mono">' + esc(short(fromA)) + '</span></div>' +
      '<div class="mrow"><div>To<small>' + to + '</small></div><span class="v mono">' + esc(short(toA)) + '</span></div></div>';
    var assets = '<div class="seg3 vw-seg">' + ASSETS.map(function (k) {
      return '<button type="button" data-vt="asset" data-asset="' + k + '" class="' + (k === s.asset ? 'on' : '') + '">' + k + '</button>';
    }).join('') + '</div>';
    var input = '<label class="vw-lbl" for="vw-amt">Amount</label><div class="vw-in"><input id="vw-amt" class="mono" inputmode="decimal" autocomplete="off" placeholder="0.00" value="' + esc(s.text || '') + '"' + (s.busy ? ' disabled' : '') + '><span>' + s.asset + '</span></div>' +
      '<div class="vw-q">' + QUICK.map(function (q) { return '<button type="button" class="pbtn" data-vt="quick" data-q="' + q + '"' + (s.busy ? ' disabled' : '') + '>' + (q === 100 ? 'Max' : q + '%') + '</button>'; }).join('') + '</div>' +
      '<p class="foot">Available: <span class="mono">' + esc(amountText(avail, s.asset)) + '</span>' + (dep ? ' (your real balance plus paper moves)' : '') + '</p>' +
      '<p class="vw-err" role="alert">' + esc(s.error || '') + '</p>';
    var label = s.busy ? (dep ? 'Waiting for your wallet…' : 'Moving…') : dep ? (s.live ? 'Confirm in ' + esc(s.walletName || 'wallet') : 'Connect wallet to confirm') : 'Withdraw now';
    var go = '<button type="button" class="pbtn pri" data-vt="submit"' + (s.busy ? ' disabled' : '') + '>' + label + '</button>';
    var note = '<p class="foot" style="margin-top:10px">Paper transfer: no transaction, nothing moves on Solana. ' + (dep ? 'Your wallet shows a message to sign; it costs nothing.' : 'My wallet\'s real balance stays as it is.') + '</p>';
    return head + route + '<div class="card pad">' + assets + input + go + '</div>' + note;
  }

  function historyHtml(acct, whenFn) {
    var w = typeof whenFn === 'function' ? whenFn : function (x) { return x; };
    var rows = (acct.transfers || []).map(function (t) {
      var dep = t.kind === 'deposit';
      return '<div class="trow"><span class="vw-ic ' + (dep ? 'vw-dep' : 'vw-wd') + '">' + (dep ? '↓' : '↑') + '</span><div class="tmid"><div class="tsym">' + (dep ? 'Deposit' : 'Withdraw') + '</div><div class="tsub">' +
        esc(dep ? 'From ' + short(t.my) + (t.wallet ? ', signed in ' + t.wallet : '') : 'To ' + short(t.my) + ', no signature') + '</div></div>' +
        '<div class="tr"><b class="mono ' + (dep ? 'up' : '') + '">' + (dep ? '+' : '−') + esc(amountText(t.amount, t.asset)) + '</b><small>' + esc(w(t.at)) + ' · Done</small></div></div>';
    }).join('');
    return '<h2>History</h2><p class="sub">Paper transfers on this device. Nothing here happened on Solana.</p><div class="card">' + (rows || '<div class="empty">No transfer yet.</div>') + '</div>';
  }

  /* ---------- browser state: the saved account, your connected wallet ---------- */
  function store(k, v) {
    try {
      if (v === undefined) return root.localStorage ? root.localStorage.getItem(k) : null;
      if (v === null) root.localStorage.removeItem(k); else root.localStorage.setItem(k, v);
    } catch (e) { /* private mode: the wallet lives for this visit */ }
    return null;
  }
  var mem = null;
  function load() {
    if (mem) return mem;
    var s = store(KEY);
    mem = parse(s, new Date().toISOString());
    if (s !== JSON.stringify(mem)) save(mem);
    return mem;
  }
  function save(a) { mem = a; store(KEY, JSON.stringify(a)); }

  /* Your wallet: Phantom or Solflare through its injected provider. The address and a signature, nothing else. */
  var my = { address: null, wallet: null, live: false, real: null, solPrice: null };
  (function () {
    try { var m = JSON.parse(store(MY_KEY) || 'null'); if (m && ADDR_RE.test(String(m.address || '')) && (m.wallet === 'Phantom' || m.wallet === 'Solflare')) { my.address = m.address; my.wallet = m.wallet; } } catch (e) { /* none saved */ }
  })();
  function changed() {
    try { if (root.dispatchEvent && typeof root.CustomEvent === 'function') root.dispatchEvent(new root.CustomEvent('guardian:mywallet')); } catch (e) { /* old browser */ }
  }
  function provider(name) {
    if (name === 'Phantom') { var p = root.phantom && root.phantom.solana; return p && p.isPhantom ? p : null; }
    if (name === 'Solflare') { var s = root.solflare; return s && s.isSolflare ? s : null; }
    return null;
  }
  function wallets() { return ['Phantom', 'Solflare'].filter(function (n) { return !!provider(n); }); }
  /** Links that open this page inside the wallet's own browser, for phones without an extension. */
  function openInLinks(pageUrl) {
    var u = encodeURIComponent(pageUrl), r = encodeURIComponent(String(pageUrl).split('#')[0]);
    return [{ name: 'Phantom', href: 'https://phantom.app/ul/browse/' + u + '?ref=' + r }, { name: 'Solflare', href: 'https://solflare.com/ul/v1/browse/' + u + '?ref=' + r }];
  }
  function keyOf(p) { var k = p && p.publicKey; return k && typeof k.toString === 'function' ? k.toString() : null; }
  function connect(name, silent) {
    var p = provider(name);
    if (!p) return Promise.reject(new Error('NO_WALLET'));
    return Promise.resolve(p.connect(silent && name === 'Phantom' ? { onlyIfTrusted: true } : undefined)).then(function (r) {
      var a = (r && r.publicKey && r.publicKey.toString()) || keyOf(p);
      if (!ADDR_RE.test(String(a || ''))) throw new Error('NO_ADDRESS');
      if (my.address !== a) my.real = null;
      my.address = a; my.wallet = name; my.live = true;
      store(MY_KEY, JSON.stringify({ address: a, wallet: name }));
      changed();
      return a;
    });
  }
  function disconnect() {
    var p = provider(my.wallet);
    if (p && typeof p.disconnect === 'function') { try { p.disconnect(); } catch (e) { /* already gone */ } }
    my.address = null; my.wallet = null; my.live = false; my.real = null;
    store(MY_KEY, null);
    changed();
  }
  /** Ask the connected wallet to sign the deposit message. Resolves to the signature in base58. */
  function signDeposit(text) {
    var p = provider(my.wallet);
    if (!p || !my.live || typeof p.signMessage !== 'function') return Promise.reject(new Error('NO_WALLET'));
    var bytes = new TextEncoder().encode(text);
    return Promise.resolve(p.signMessage(bytes, 'utf8')).then(function (r) {
      var sig = r && r.signature ? r.signature : r;
      if (!sig || !sig.length) throw new Error('NO_SIGNATURE');
      return base58(sig instanceof Uint8Array ? sig : new Uint8Array(sig));
    });
  }
  function setReal(address, cash) {
    if (address !== my.address || !cash) return;
    my.real = { SOL: cash.SOL, USDC: cash.USDC };
    if (isNum(cash.solPrice)) my.solPrice = cash.solPrice;
    changed();
  }
  function trySilent() {
    if (my.wallet === 'Phantom' && provider('Phantom')) connect('Phantom', true).catch(function () { /* asks on tap */ });
    else if (my.wallet === 'Solflare' && provider('Solflare') && provider('Solflare').isConnected) connect('Solflare').catch(function () { /* asks on tap */ });
  }

  var api = {
    START: START, ASSETS: ASSETS, DEC: DEC, QUICK: QUICK,
    base58: base58, newAccount: newAccount, parse: parse, paperNet: paperNet, myAvailable: myAvailable, checkAmount: checkAmount, quick: quick,
    applyTransfer: applyTransfer, lossAt: lossAt, sizeFromSellTest: sizeFromSellTest, applyPaperBuy: applyPaperBuy, applyPaperSell: applyPaperSell, paperRows: paperRows, FEE_BPS: FEE_BPS, totalUsd: totalUsd, transferLine: transferLine, depositMessage: depositMessage, amountText: amountText,
    cardHtml: cardHtml, transferHtml: transferHtml, historyHtml: historyHtml, openInLinks: openInLinks, short: short,
    load: load, save: save, my: my, wallets: wallets, connect: connect, disconnect: disconnect, signDeposit: signDeposit, setReal: setReal, trySilent: trySilent
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GuardianVault = api;
})(typeof window !== 'undefined' ? window : this);
