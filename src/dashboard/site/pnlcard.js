/* PnL card: the picture Share PNL makes from the Open position sheet.
 *
 * Guardian AI mark, Agent trade or My trade, ticker and name, the big
 * PnL %, PnL in $, Entry, Now, Invested, time held, and "Data by
 * CoinGecko API" with the site address. Drawn on a canvas in the
 * browser (no token logo, so the image can always be saved), then
 * Save image or Share to X.
 *
 * model() and the text helpers are pure and tested; draw() needs a
 * canvas. Simulation only, not financial advice.
 */
(function (root) {
  'use strict';

  var SITE = 'gorustt.github.io/long-tail-rebalancer';
  var W = 1200, H = 675;
  var C = { bg: '#0D1311', card: '#141C19', line: '#24302B', ink: '#F4F5F6', ink3: '#8E949C', brand: '#5BC06A', up: '#4FD45C', dn: '#F0605D' };

  function isNum(x) { return typeof x === 'number' && isFinite(x); }
  var SUB = '₀₁₂₃₄₅₆₇₈₉';
  /** A price the way trader screens write it: $0.0₄157 for $0.0000157. */
  function priceText(p) {
    if (!isNum(p) || p <= 0) return '—';
    if (p >= 1) return '$' + p.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 });
    if (p >= 0.001) return '$' + p.toPrecision(3);
    var e = p.toExponential(2).split('e'), z = -Number(e[1]) - 1;
    var digits = e[0].replace('.', '').replace(/0+$/, '') || '0';
    return '$0.0' + String(z).split('').map(function (d) { return SUB.charAt(+d); }).join('') + digits;
  }
  function usdText(v) {
    if (!isNum(v)) return '—';
    var a = Math.abs(v), s = a >= 1e6 ? (a / 1e6).toFixed(2) + 'M' : a >= 1e4 ? (a / 1e3).toFixed(1) + 'K' : a.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return '$' + s;
  }
  function signedUsd(v) { return isNum(v) ? (v > 0 ? '+' : v < 0 ? '−' : '') + usdText(v) : '—'; }
  function pctText(v) {
    if (!isNum(v)) return '—';
    var a = Math.abs(v);
    return (v > 0 ? '+' : v < 0 ? '−' : '') + (a >= 100 ? Math.round(a).toLocaleString('en-US') : a.toFixed(2)) + '%';
  }
  /** Time held from an ISO start: 45m, 3h 12m, 2d 4h. */
  function heldText(sinceIso, nowMs) {
    var t = Date.parse(sinceIso);
    if (!isFinite(t) || !isNum(nowMs) || nowMs < t) return '—';
    var m = Math.floor((nowMs - t) / 60000);
    if (m < 60) return m + 'm';
    var h = Math.floor(m / 60);
    if (h < 48) return h + 'h ' + (m % 60) + 'm';
    return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
  }

  /** What the card shows, from an Open position (position.js). Null when there is no PnL to show. */
  function model(p, nowMs) {
    if (!p || !isNum(p.pnlUsd)) return null;
    return {
      label: p.book === 'guardian' ? 'Agent trade' : 'My trade',
      sym: String(p.sym || 'Token').slice(0, 24), name: p.name && p.name !== p.sym ? String(p.name).slice(0, 40) : '',
      pct: isNum(p.pnlPct) ? pctText(p.pnlPct) : signedUsd(p.pnlUsd), usd: isNum(p.pnlPct) ? signedUsd(p.pnlUsd) : 'PNL in $', up: p.pnlUsd >= 0,
      rows: [['Entry', priceText(p.entryPrice)], ['Now', priceText(p.priceUsd)], ['Invested', usdText(p.investedUsd)], ['Held', heldText(p.since, nowMs)]],
      site: SITE
    };
  }

  function shareUrl(text) {
    return 'https://twitter.com/intent/tweet?text=' + encodeURIComponent(text) + '&url=' + encodeURIComponent('https://' + SITE + '/');
  }

  function rr(x, cx, cy, w, h, r) {
    x.beginPath(); x.moveTo(cx + r, cy); x.arcTo(cx + w, cy, cx + w, cy + h, r); x.arcTo(cx + w, cy + h, cx, cy + h, r);
    x.arcTo(cx, cy + h, cx, cy, r); x.arcTo(cx, cy, cx + w, cy, r); x.closePath();
  }
  function shield(x, cx, cy, s) {
    x.beginPath();
    x.moveTo(cx, cy); x.lineTo(cx + s * 0.42, cy + s * 0.14); x.lineTo(cx + s * 0.42, cy + s * 0.5);
    x.quadraticCurveTo(cx + s * 0.4, cy + s * 0.86, cx, cy + s); x.quadraticCurveTo(cx - s * 0.4, cy + s * 0.86, cx - s * 0.42, cy + s * 0.5);
    x.lineTo(cx - s * 0.42, cy + s * 0.14); x.closePath();
    x.fillStyle = C.brand; x.fill();
    x.fillStyle = C.bg; x.beginPath(); x.arc(cx - s * 0.14, cy + s * 0.46, s * 0.07, 0, Math.PI * 2); x.arc(cx + s * 0.14, cy + s * 0.46, s * 0.07, 0, Math.PI * 2); x.fill();
  }
  function fit(x, text, max, size, weight, family) {
    var s = size;
    do { x.font = weight + ' ' + s + 'px ' + family; s -= 4; } while (x.measureText(text).width > max && s > 20);
  }

  /** Draw the card on a canvas (1200 x 675). */
  function draw(canvas, m) {
    canvas.width = W; canvas.height = H;
    var x = canvas.getContext('2d'), F = '"Plus Jakarta Sans", system-ui, sans-serif', L = 'Lexend, "Plus Jakarta Sans", system-ui, sans-serif';
    var tone = m.up ? C.up : C.dn;
    x.fillStyle = C.bg; x.fillRect(0, 0, W, H);
    var g = x.createRadialGradient(W * 0.2, H * 0.62, 20, W * 0.2, H * 0.62, 520);
    g.addColorStop(0, m.up ? 'rgba(79,212,92,0.22)' : 'rgba(240,96,93,0.22)'); g.addColorStop(1, 'rgba(13,19,17,0)');
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    x.textBaseline = 'alphabetic';
    // Mark and label.
    shield(x, 84, 52, 56);
    x.fillStyle = C.ink; x.font = '700 38px ' + L; x.fillText('Guardian AI', 130, 94);
    x.font = '700 26px ' + F;
    var lw = x.measureText(m.label).width + 40;
    rr(x, W - 64 - lw, 54, lw, 50, 25); x.fillStyle = m.label === 'Agent trade' ? '#173322' : C.card; x.fill();
    x.strokeStyle = m.label === 'Agent trade' ? C.brand : C.line; x.lineWidth = 2; x.stroke();
    x.fillStyle = m.label === 'Agent trade' ? C.brand : C.ink; x.fillText(m.label, W - 64 - lw + 20, 88);
    // Token, big PnL.
    fit(x, m.sym, 620, 60, 700, F); x.fillStyle = C.ink; x.fillText(m.sym, 64, 210);
    if (m.name) { fit(x, m.name, 620, 28, 400, F); x.fillStyle = C.ink3; x.fillText(m.name, 64, 252); }
    fit(x, m.pct, 640, 150, 700, F); x.fillStyle = tone; x.fillText(m.pct, 58, 420);
    x.font = '700 48px ' + F; x.fillText(m.usd, 64, 490);
    // Facts.
    rr(x, 748, 150, 388, 380, 22); x.fillStyle = C.card; x.fill(); x.strokeStyle = C.line; x.lineWidth = 2; x.stroke();
    m.rows.forEach(function (r, i) {
      var y = 214 + i * 88;
      x.fillStyle = C.ink3; x.font = '400 24px ' + F; x.fillText(r[0], 780, y);
      fit(x, r[1], 330, 36, 700, F); x.fillStyle = C.ink; x.fillText(r[1], 780, y + 44);
    });
    // Footer.
    x.fillStyle = C.line; x.fillRect(64, 572, W - 128, 2);
    x.fillStyle = C.ink3; x.font = '400 24px ' + F;
    x.fillText('Data by CoinGecko API · ' + m.site, 64, 620);
    var nf = 'Simulation only · Not financial advice', nw = x.measureText(nf).width;
    x.fillText(nf, W - 64 - nw, 620);
    return canvas;
  }

  /** The PnL card view inside the sheet. src: the card image as a data URL. */
  function viewHtml(m, src) {
    return '<div class="pc"><div class="op-hd"><b>PnL card</b></div>' +
      '<img class="pc-img" src="' + src + '" alt="' + String(m.label + ': ' + m.sym + ' ' + m.pct + ', ' + m.usd).replace(/"/g, '&quot;').replace(/</g, '&lt;') + '">' +
      '<div class="op-acts"><button type="button" class="pbtn pri" data-ps="save">Save image</button><button type="button" class="pbtn" data-ps="x">Share to X</button></div>' +
      '<p class="op-note">X can\'t pick up an image from a link: save the image, then add it to your post.</p>' +
      '<button type="button" class="pbtn" data-ps="back" style="width:100%;margin-top:12px">Back to position</button></div>';
  }

  var api = { SITE: SITE, model: model, priceText: priceText, heldText: heldText, pctText: pctText, signedUsd: signedUsd, shareUrl: shareUrl, draw: draw, viewHtml: viewHtml };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GuardianPnl = api;
})(typeof window !== 'undefined' ? window : this);
