/*
 * Guardian AI · Agent menu (P0-11): Running · Strategies · History.
 * Reads one display file, snapshot/agent-pages.json, which the collector
 * builds from Guardian's own logs and devnet stamps. Every number on these
 * pages comes from that file; a part it does not have reads "No data yet".
 */
(function () {
  'use strict';
  var A = { tab: 'run', hist: 'all', data: null, el: null, err: false, timers: [], cd: null, io: null };
  var REDUCED = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var BOOK = { main: 'Main', A: 'A', B: 'B', C: 'C', S: 'S', all: 'Buy all', trending: 'Trending' };
  var NODATA = '<div class="empty">No data yet.</div>';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function short(m) { m = String(m || ''); return m.length > 10 ? m.slice(0, 4) + '…' + m.slice(-4) : m; }
  function sym(r) { return r.symbol || short(r.mint); }
  function num(n) { return typeof n === 'number' && isFinite(n); }
  function pct(n, d) {
    if (!num(n)) return '—';
    var a = Math.abs(n);
    return (n > 0 ? '+' : n < 0 ? '−' : '') + (a >= 100 ? Math.round(a).toLocaleString('en-US') : a.toFixed(d == null ? 1 : d)) + '%';
  }
  function cls(n) { return !num(n) ? '' : n > 0 ? 'up' : n < 0 ? 'dn' : ''; }
  function usd(p) {
    if (!num(p)) return '—';
    if (p >= 1) return '$' + p.toLocaleString('en-US', { maximumFractionDigits: 4 });
    var d = Math.min(12, Math.max(2, 2 - Math.floor(Math.log10(p))));
    return '$' + p.toFixed(d);
  }
  function hhmm(iso) { var d = new Date(iso); return isNaN(d) ? '—' : d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); }
  function dayLabel(day) {
    var d = new Date(day + 'T12:00:00Z'), today = new Date().toISOString().slice(0, 10);
    var s = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    return day === today ? 'Today · ' + s : s;
  }
  function ago(iso) {
    var m = Math.round((Date.now() - Date.parse(iso)) / 60000);
    if (!isFinite(m)) return '';
    if (m < 1) return 'just now';
    if (m < 60) return m + ' min ago';
    var h = Math.round(m / 60);
    return h < 48 ? h + 'h ago' : Math.round(h / 24) + 'd ago';
  }
  function txUrl(tx) { return /^[1-9A-HJ-NP-Za-km-z]{60,100}$/.test(String(tx || '')) ? 'https://explorer.solana.com/tx/' + tx + '?cluster=devnet' : null; }
  function txLink(tx, label) { var u = txUrl(tx); return u ? '<a class="ag-tx" href="' + u + '" target="_blank" rel="noopener">' + esc(label || 'Devnet') + ' ↗</a>' : ''; }
  function medTxt(m, n) { return num(m) ? pct(m) + ' (n=' + n + ')' : '— (n=' + (n || 0) + ')'; }

  function clearTimers() { A.timers.forEach(clearTimeout); A.timers = []; }
  function later(fn, ms) { A.timers.push(setTimeout(fn, ms)); }

  /* ---------------- shell ---------------- */

  function shell() {
    return '<div class="vtitle"><h2>What Guardian did</h2><p class="sub">Every 15 minutes Guardian runs one cycle. Watch the last one, see the rules it follows, and every decision it made. Paper money only.</p></div>' +
      '<div class="ag-seg" role="tablist" aria-label="Agent pages">' +
      ['run:Running', 'strat:Strategies', 'hist:History'].map(function (t) {
        var k = t.split(':');
        return '<button type="button" role="tab" data-ag="' + k[0] + '" aria-selected="' + (A.tab === k[0]) + '" class="' + (A.tab === k[0] ? 'on' : '') + '">' + k[1] + '</button>';
      }).join('') + '</div><div id="ag-body" class="ag-body"></div>' +
      '<p class="foot ag-src">Data by CoinGecko API · Simulation only · Not financial advice</p>';
  }

  function draw() {
    if (!A.el) return;
    clearTimers();
    if (A.cd) { clearInterval(A.cd); A.cd = null; }
    A.el.innerHTML = shell();
    var body = A.el.querySelector('#ag-body');
    if (!A.data) { body.innerHTML = '<div class="card pad">' + (A.err ? NODATA : '<div class="empty">Loading…</div>') + '</div>'; return; }
    body.innerHTML = A.tab === 'run' ? running(A.data.running || {}) : A.tab === 'strat' ? strategies(A.data.strategies || {}) : history(A.data.history);
    if (A.tab === 'run') startRun();
  }

  /* ---------------- Running ---------------- */

  var STEP_ICON = { scan: 'Scan', shield: 'Shield', signals: 'Signals', decide: 'Decide', exit: 'Exits', stamp: 'Stamp' };

  function running(r) {
    return statusCard(r.cycle) + liveCard(r) + holding(r.holding) +
      '<div class="ag-div"><span>Report</span></div>' + report(r.report);
  }

  function statusCard(c) {
    if (!c) return '<div class="card pad">' + NODATA + '</div>';
    var stale = Date.now() - Date.parse(c.at) > 45 * 60000;
    return '<div class="card ag-status' + (stale ? ' off' : '') + '"><span class="pdot"></span>' +
      '<div class="ag-st"><b>' + (stale ? 'Agent idle' : 'Agent running') + '</b><small>Last cycle ' + hhmm(c.at) + ' · ' + ago(c.at) + '</small></div>' +
      '<div class="ag-next"><small>Next cycle</small><b class="mono" id="ag-cd" data-at="' + esc(c.nextAt) + '">—</b></div></div>';
  }

  function counters(steps) {
    var by = {};
    (steps || []).forEach(function (s) { by[s.key] = s; });
    var sum = function (o) { return Object.keys(o || {}).reduce(function (t, k) { return t + (num(o[k]) ? o[k] : 0); }, 0); };
    return [
      ['Checked', by.scan ? by.scan.counts.tokens : null, 'scan'],
      ['Blocked', by.shield ? by.shield.counts.blocked : null, 'shield'],
      ['Bought', by.decide ? sum(by.decide.counts) : null, 'decide'],
      ['Sold', by.exit ? sum(by.exit.counts) : null, 'exit'],
    ];
  }

  function liveCard(r) {
    var steps = r.steps;
    if (!steps || !steps.length) return '<div class="card"><div class="hd"><b>Watch me work</b></div><div class="pad">' + NODATA + '</div></div>';
    return '<div class="card ag-live"><div class="hd"><b>Watch me work</b><span class="ag-rec"><i></i>REPLAY</span><small class="hd-r">Last cycle · ' + hhmm(r.cycle.at) + '</small></div>' +
      '<div class="ag-lane"><div class="ag-bar"><i id="ag-prog"></i></div>' + steps.map(function (s, i) {
        return '<div class="ag-node" data-i="' + i + '"><span>' + (i + 1) + '</span><small>' + esc(STEP_ICON[s.key] || s.title) + '</small></div>';
      }).join('') + '</div>' +
      '<div class="ag-ctr">' + counters(steps).map(function (c) {
        return '<div><b class="mono" data-to="' + (num(c[1]) ? c[1] : '') + '" data-k="' + c[2] + '">' + (num(c[1]) ? '0' : '—') + '</b><small>' + c[0] + '</small></div>';
      }).join('') + '</div>' +
      '<div class="ag-con" id="ag-con" aria-live="polite"></div>' +
      '<div class="ag-actions"><button type="button" class="ag-btn" id="ag-replay">Replay</button><small>Real rows from the last cycle, replayed step by step.</small></div></div>';
  }

  var TAG = { BLOCKED: 'r', BOUGHT: 'g', SKIPPED: 's', SOLD: 'a', SIGNAL: 'b', STAMPED: 'k' };

  function lineHtml(ev) {
    if (ev.type === 'head') {
      return '<div class="ag-ln head"><span class="n">' + (ev.i + 1) + '</span><div><b>' + esc(ev.step.title) + '</b><p>' + (ev.step.summary ? esc(ev.step.summary) : 'No data yet.') + '</p></div></div>';
    }
    var it = ev.item;
    var extra = num(it.returnPct) ? ' <b class="mono ' + cls(it.returnPct) + '">' + pct(it.returnPct) + '</b>' : '';
    return '<div class="ag-ln item"><span class="ag-tag ' + (TAG[it.tag] || 's') + '">' + esc(it.tag) + '</span><div><b>' + (it.mint ? esc(sym(it)) : '') +
      (it.book ? ' <span class="ag-bk">' + esc(BOOK[it.book] || it.book) + '</span>' : '') + extra + '</b><p>' + esc(it.text) + (it.tx ? ' ' + txLink(it.tx) : '') + '</p></div></div>';
  }

  function events(steps) {
    var ev = [];
    steps.forEach(function (s, i) {
      ev.push({ type: 'head', i: i, step: s });
      (s.items || []).forEach(function (it) { ev.push({ type: 'item', i: i, item: it }); });
      if (s.more) ev.push({ type: 'item', i: i, item: { tag: 'SKIPPED', text: '…and ' + s.more + ' more' } });
    });
    return ev;
  }

  function countUp(el) {
    var to = Number(el.getAttribute('data-to'));
    if (!el.getAttribute('data-to') || !isFinite(to)) return;
    if (REDUCED || to === 0) { el.textContent = String(to); return; }
    var t0 = performance.now();
    var tick = function (t) {
      var k = Math.min(1, Math.max(0, (t - t0) / 700));
      el.textContent = String(Math.round(to * (1 - Math.pow(1 - k, 3))));
      if (k < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  function play() {
    var r = A.data && A.data.running, steps = r && r.steps;
    var con = document.getElementById('ag-con');
    if (!steps || !con) return;
    clearTimers();
    con.innerHTML = '';
    var nodes = A.el.querySelectorAll('.ag-node'), prog = document.getElementById('ag-prog');
    var ctr = A.el.querySelectorAll('.ag-ctr b[data-k]');
    Array.prototype.forEach.call(nodes, function (n) { n.className = 'ag-node'; });
    Array.prototype.forEach.call(ctr, function (b) { if (b.getAttribute('data-to')) b.textContent = '0'; });
    var ev = events(steps);
    var show = function (e) {
      con.insertAdjacentHTML('beforeend', lineHtml(e));
      con.scrollTop = con.scrollHeight;
      if (e.type === 'head') {
        Array.prototype.forEach.call(nodes, function (n, j) { n.className = 'ag-node' + (j < e.i ? ' done' : j === e.i ? ' on' : ''); });
        if (prog) prog.style.width = (steps.length > 1 ? (e.i / (steps.length - 1)) * 100 : 100) + '%';
        Array.prototype.forEach.call(ctr, function (b) { if (b.getAttribute('data-k') === e.step.key) countUp(b); });
      }
    };
    if (REDUCED) {
      ev.forEach(show);
      Array.prototype.forEach.call(nodes, function (n) { n.className = 'ag-node done'; });
      return;
    }
    var t = 0;
    ev.forEach(function (e) { later(function () { show(e); }, t); t += e.type === 'head' ? 1000 : 450; });
    later(function () {
      Array.prototype.forEach.call(nodes, function (n) { n.className = 'ag-node done'; });
      con.insertAdjacentHTML('beforeend', '<div class="ag-ln end"><span class="ag-cur"></span>Cycle done. Next one in about 15 minutes.</div>');
      con.scrollTop = con.scrollHeight;
    }, t);
  }

  function startRun() {
    var cd = document.getElementById('ag-cd');
    if (cd) {
      var at = Date.parse(cd.getAttribute('data-at'));
      var upd = function () {
        var s = Math.round((at - Date.now()) / 1000);
        cd.textContent = s > 0 ? Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2) : 'due now';
      };
      upd();
      A.cd = setInterval(upd, 1000);
    }
    // Replay once the card is on screen (the Agent tab may be hidden when data arrives).
    var con = document.getElementById('ag-con');
    if (!con) return;
    if (!window.IntersectionObserver) { play(); return; }
    if (A.io) A.io.disconnect();
    A.io = new IntersectionObserver(function (es) {
      if (es.some(function (x) { return x.isIntersecting; })) { A.io.disconnect(); A.io = null; play(); }
    });
    A.io.observe(con);
  }

  function holding(h) {
    var head = '<div class="card"><div class="hd"><b>Holding now</b>' + (h ? '<small class="hd-r">' + h.length + ' open</small>' : '') + '</div>';
    if (!h) return head + '<div class="pad">' + NODATA + '</div></div>';
    if (!h.length) return head + '<div class="empty">Nothing open right now.</div></div>';
    var order = ['main', 'A', 'B', 'C', 'S'];
    h = h.slice().sort(function (a, b) { return order.indexOf(a.book) - order.indexOf(b.book) || Date.parse(b.entryAt) - Date.parse(a.entryAt); });
    return head + h.map(function (p) {
      var marks = [];
      if (num(p.halfAtPrice)) marks.push('Half at ' + usd(p.halfAtPrice));
      if (num(p.trailStopPrice)) marks.push('Trailing stop ' + usd(p.trailStopPrice));
      marks.push('Stop ' + usd(p.stopPrice));
      return '<div class="ag-pos"><div class="ag-pt"><b>' + esc(sym(p)) + '</b><span class="ag-bk">' + esc(p.bookName || BOOK[p.book] || p.book) + '</span>' +
        '<b class="mono ag-pl ' + cls(p.pnlPct) + '">' + pct(p.pnlPct) + '</b></div>' +
        '<div class="ag-pm mono">Bought ' + usd(p.entryPrice) + ' · now ' + usd(p.priceUsd) + ' · ' + hhmm(p.entryAt) + '</div>' +
        '<div class="ag-plan">' + esc(p.plan) + '</div><div class="ag-pm mono">' + esc(marks.join(' · ')) + '</div></div>';
    }).join('') + '</div>';
  }

  function tbl(head, rows) {
    return '<div class="ag-tbl"><table><thead><tr>' + head.map(function (h, i) { return '<th' + (i ? ' class="r"' : '') + '>' + esc(h) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      rows.join('') + '</tbody></table></div>';
  }

  function report(rp) {
    if (!rp) return '<div class="card pad">' + NODATA + '</div>';
    var out = '';
    var bookRow = function (b, base) {
      return '<tr class="' + (base ? 'base' : '') + '"><td><b>' + esc(b.name) + '</b>' + (b.tooEarly ? '<small>too early to call</small>' : '') + '</td><td class="r mono ' + cls(b.medianPct) + '">' + medTxt(b.medianPct, b.n) + '</td><td class="r mono">' + (num(b.winPct) ? Math.round(b.winPct) + '%' : '—') + '</td><td class="r mono">' + b.rugs + '</td></tr>';
    };
    out += '<div class="card"><div class="hd"><b>Books vs baselines</b><small class="hd-r">' + esc(dayLabel(rp.day)) + ' · closed trades</small></div>' +
      ((rp.books || []).length ? tbl(['Book', 'Median', 'Win', 'Rugs'], rp.books.map(function (b) { return bookRow(b); }).concat((rp.baselines || []).map(function (b) { return bookRow(b, true); }))) : '<div class="pad">' + NODATA + '</div>') +
      '<p class="foot pad0">Median return after costs (n = closed trades). Baselines buy every radar token, or every trending token, with the same exits.</p></div>';
    var sig = [];
    (rp.scout || []).forEach(function (s) {
      sig.push('<tr><td><b>Scout · ' + esc(s.name) + '</b>' + (s.tooEarly ? '<small>too early to call</small>' : '') + '</td><td class="r mono">' + s.signals + '</td><td class="r mono ' + cls(s.median6hPct) + '">' + medTxt(s.median6hPct, s.n) + '</td><td class="r mono">' + s.rugs + '</td></tr>');
    });
    if (rp.smartMoney) {
      var m = rp.smartMoney;
      sig.push('<tr><td><b>Smart Money</b>' + (m.tooEarly ? '<small>too early to call</small>' : '') + '</td><td class="r mono">' + m.signals + '</td><td class="r mono ' + cls(m.median6hPct) + '">' + medTxt(m.median6hPct, m.n) + '</td><td class="r mono">' + m.rugs + '</td></tr>');
    }
    out += '<div class="card"><div class="hd"><b>Scout &amp; Smart Money</b><small class="hd-r">signals today</small></div>' +
      (sig.length ? tbl(['Signal', 'Count', '6h median', 'Rugs'], sig) : '<div class="pad">' + NODATA + '</div>') +
      '<p class="foot pad0">Each signal is graded 6 hours later from its price at the signal.</p></div>';
    var sn = rp.snipers;
    out += '<div class="card"><div class="hd"><b>Snipers on our buys</b>' + (sn ? '<small class="hd-r">' + esc(sn.version) + ' · measured, not a rule</small>' : '') + '</div>' +
      (sn && sn.byBook.length ? '<div class="pad ag-pills">' + sn.byBook.map(function (b) {
        return '<div class="ag-snp"><b>' + esc(b.name) + '</b><span class="ag-pill ' + (num(b.stillHeldFloorPct) && b.stillHeldFloorPct > 0 ? 'a' : 's') + '">Snipers ≥ ' + (num(b.stillHeldFloorPct) ? b.stillHeldFloorPct + '%' : '—') + '</span><small>still held at our buy · ' + (num(b.boughtAtLaunchPct) ? b.boughtAtLaunchPct + '%' : '—') + ' bought at launch · n=' + b.measured + '</small></div>';
      }).join('') + '</div><p class="foot pad0">Still held is a floor: only the top 40 holders are read. Under 30 rugs it is too early to call.</p>' : '<div class="pad">' + NODATA + '</div>') + '</div>';
    return out;
  }

  /* ---------------- Strategies ---------------- */

  function strategies(s) {
    var cards = s.cards || [];
    var out = cards.length ? cards.map(card).join('') : '<div class="card pad">' + NODATA + '</div>';
    var rc = s.ruleChanges || [];
    out += '<div class="ag-div"><span>Rule changes</span></div><div class="card">' + (rc.length ? rc.map(function (r) {
      return '<div class="ag-rc"><div class="ag-rt"><span class="ag-ver">' + esc(r.version) + '</span><small>' + (r.date ? esc(new Date(r.date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })) + ' · ' + hhmm(r.date) : '') + '</small>' + txLink(r.tx, 'Locked') + '</div><p>' + esc(r.reason) + '</p></div>';
    }).join('') : '<div class="pad">' + NODATA + '</div>') + '<p class="foot pad0">Every rule change is a new version, logged and locked on Solana devnet before it trades.</p></div>';
    return out;
  }

  function card(c) {
    var res = c.results;
    var stats = res ? '<div class="ag-ev"><div><b class="mono ' + cls(res.medianPct) + '">' + medTxt(res.medianPct, res.n) + '</b><small>median since start</small></div><div><b class="mono">' + (num(res.winPct) ? Math.round(res.winPct) + '%' : '—') + '</b><small>win</small></div><div><b class="mono">' + res.rugs + '</b><small>rugs</small></div><div><b class="mono">' + res.open + '</b><small>open</small></div></div>' +
      (res.tooEarly ? '<p class="foot">Too early to call: under 30 closed trades.' + (res.leftOut ? ' ' + res.leftOut + ' trade(s) with a broken price left out.' : '') + '</p>' : '') : '<div class="empty">No data yet.</div>';
    var losses = (c.losses || []);
    return '<div class="card ag-card"><div class="ag-ch"><span class="ag-av">' + esc(c.book) + '</span><div><b>' + esc(c.name) + '</b><small>$' + esc(c.stakeUsd) + ' a buy · ' + esc(c.rules.version) + (c.scout ? ' + Scout ' + esc(c.scout.version) : '') + '</small></div>' + txLink(c.rules.tx, 'Locked') + '</div>' +
      '<div class="pad ag-rules"><h4>Buys when</h4><ul>' + (c.buysWhen || []).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' +
      '<h4>Sells</h4><ul>' + (c.sells || []).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' +
      '<h4>Results so far</h4>' + stats +
      (losses.length ? '<h4>Losses</h4><div class="ag-loss">' + losses.map(function (l) { return '<p><b>' + esc(sym(l)) + '</b> <b class="mono dn">' + pct(l.returnPct) + '</b> <small>' + esc(l.reason) + ' · ' + hhmm(l.at) + '</small></p>'; }).join('') + '</div>' : '') +
      '</div><details><summary>How it works</summary><div class="in"><ul>' + (c.method || []).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></div></details></div>';
  }

  /* ---------------- History ---------------- */

  var HF = { all: 'All', bought: 'Bought', sold: 'Sold', blocked: 'Blocked' };
  function histMatch(r, f) { return f === 'all' || (f === 'bought' && r.kind === 'buy') || (f === 'sold' && (r.kind === 'sell' || r.kind === 'half')) || (f === 'blocked' && r.kind === 'block'); }

  function history(h) {
    if (!h) return '<div class="card pad">' + NODATA + '</div>';
    var all = [].concat.apply([], h.days.map(function (d) { return d.rows; }));
    var chips = '<div class="ag-chips">' + Object.keys(HF).map(function (k) {
      var n = all.filter(function (r) { return histMatch(r, k); }).length;
      return '<button type="button" data-hf="' + k + '" class="' + (A.hist === k ? 'on' : '') + '">' + HF[k] + ' <span class="mono">' + n + '</span></button>';
    }).join('') + '</div>';
    var days = h.days.map(function (d) {
      var rows = d.rows.filter(function (r) { return histMatch(r, A.hist); });
      if (!rows.length) return '';
      return '<div class="ag-day">' + esc(dayLabel(d.day)) + '</div><div class="card">' + rows.map(hrow).join('') + '</div>';
    }).join('');
    return chips + (days || '<div class="card"><div class="empty">Nothing here yet.</div></div>') +
      '<p class="foot">Every row is in a hash-chained log. The Devnet link opens the stamp whose tip covers it; newer rows wait for the next hourly stamp.</p>';
  }

  var KIND = { buy: ['BOUGHT', 'g'], sell: ['SOLD', 'a'], half: ['HALF SOLD', 'a'], block: ['BLOCKED', 'r'] };
  function hrow(r) {
    var k = KIND[r.kind] || [r.kind, 's'];
    return '<div class="ag-hr"><span class="ag-tag ' + k[1] + '">' + k[0] + '</span><div class="ag-hb"><div class="ag-ht"><b>' + esc(sym(r)) + '</b><span class="ag-bk">' + esc(BOOK[r.book] || r.book) + '</span>' +
      (num(r.returnPct) ? '<b class="mono ' + cls(r.returnPct) + '">' + pct(r.returnPct) + '</b>' : '') + '<small class="mono">' + hhmm(r.ts) + '</small></div>' +
      '<p>' + esc(r.reason) + '</p><div class="ag-hs">' + (r.tx ? txLink(r.tx) : '<small>' + (r.stamp === 'pending' ? 'Stamp pending' : 'Not stamped') + '</small>') + '</div></div></div>';
  }

  /* ---------------- wiring ---------------- */

  function onClick(e) {
    var t = e.target.closest && e.target.closest('[data-ag],[data-hf],#ag-replay');
    if (!t || !A.el || !A.el.contains(t)) return;
    if (t.id === 'ag-replay') { play(); return; }
    if (t.getAttribute('data-ag')) { A.tab = t.getAttribute('data-ag'); draw(); return; }
    if (t.getAttribute('data-hf')) { A.hist = t.getAttribute('data-hf'); draw(); }
  }

  /** Called by app.js on every data load. `get(name)` returns a promise of snapshot/{name}.json. */
  function render(get, el) {
    if (!el) return;
    if (A.el !== el) { A.el = el; el.addEventListener('click', onClick); }
    var stamp = A.data && A.data.generatedAt;
    if (!A.data) draw();
    get('agent-pages').then(function (d) {
      A.data = d; A.err = false;
      // Redraw on new data only, so a replay in progress is not cut off every refresh.
      if (!stamp || d.generatedAt !== stamp) draw();
    }, function () { if (!A.data) { A.err = true; draw(); } });
  }

  window.GuardianAgent = { render: render };
})();
