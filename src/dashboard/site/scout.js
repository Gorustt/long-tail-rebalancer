/*
 * Guardian AI · Guardian Scout on the Token Radar (P0-12).
 * Reads snapshot/agent-pages.json (its `scout` part and the last cycle's
 * steps), which the collector builds from the Scout (sc2) and Smart Money
 * (sm1) logs. Every number here comes from that file; a part it does not
 * have reads "No data yet". "Looks good" means a token passed every Scout
 * check, not advice: Guardian's books decide buys with their own rules.
 */
(function () {
  'use strict';
  var C = { el: null, data: null, err: false, timers: [], io: null, open: null, all: {} };
  var REDUCED = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var NODATA = '<div class="empty">No data yet.</div>';
  var ORDER = ['newPair', 'retest', 'realTraders', 'smartMoney'];

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function num(n) { return typeof n === 'number' && isFinite(n); }
  function short(m) { m = String(m || ''); return m.length > 10 ? m.slice(0, 4) + '…' + m.slice(-4) : m; }
  function sym(r) { return r.symbol || short(r.mint); }
  function pct(n) { if (!num(n)) return '—'; var a = Math.abs(n); return (n > 0 ? '+' : n < 0 ? '−' : '') + (a >= 100 ? Math.round(a).toLocaleString('en-US') : a.toFixed(1)) + '%'; }
  function hhmm(iso) { var d = new Date(iso); return isNaN(d) ? '—' : d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); }
  function ago(iso) {
    var m = Math.round((Date.now() - Date.parse(iso)) / 60000);
    if (!isFinite(m)) return '';
    if (m < 1) return 'just now';
    if (m < 60) return m + ' min ago';
    var h = Math.round(m / 60);
    return h < 48 ? h + 'h ago' : Math.round(h / 24) + 'd ago';
  }
  /* The log keeps plain numbers ("$879136", "3426 trades"); show them with thousands separators. */
  function nice(t) { return String(t || '').replace(/(^|[^\w.,-])(\d{4,})(?![\d.])/g, function (_, a, n) { return a + Number(n).toLocaleString('en-US'); }); }
  function initials(r) { return sym(r).replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?'; }
  function later(fn, ms) { C.timers.push(setTimeout(fn, ms)); }
  function clearTimers() { C.timers.forEach(clearTimeout); C.timers = []; }

  /* ---------------- status + replay ---------------- */

  function statusCard(cycle) {
    if (!cycle) return '<div class="card pad">' + NODATA + '</div>';
    var stale = Date.now() - Date.parse(cycle.at) > 45 * 60000;
    var mins = Math.max(0, Math.round((Date.parse(cycle.nextAt) - Date.now()) / 60000));
    return '<div class="card sc-status' + (stale ? ' off' : '') + '"><span class="pdot"></span><div><b>' + (stale ? 'Scout is idle' : 'Scout is scanning') + '</b>' +
      '<p>Scout reads the market every 15 minutes on its own and flags only tokens that pass every check. ' + (stale ? 'Last check ' + ago(cycle.at) + '.' : 'Next check ' + (mins ? 'in ~' + mins + ' min.' : 'due now.')) + '</p></div></div>';
  }

  function stepsBy(steps) { var by = {}; (steps || []).forEach(function (s) { by[s.key] = s; }); return by; }

  /* The four replay stages from the last cycle's real rows: Scan, Shield, Pattern (Scout and Smart Money), Verdict. */
  function events(steps) {
    var by = stepsBy(steps), ev = [];
    var scan = by.scan, sh = by.shield, sg = by.signals;
    ev.push({ lane: 0, cls: '', text: scan && scan.summary ? scan.summary : 'Scan: no data yet.' });
    if (sh) {
      ev.push({ lane: 1, cls: sh.counts.blocked ? 'rd' : 'gr', text: sh.summary || 'Shield: no data yet.' });
      (sh.items || []).forEach(function (it) { ev.push({ lane: 1, cls: 'rd', text: '✗ ' + sym(it) + ': ' + it.text }); });
      if (sh.more) ev.push({ lane: 1, cls: 'dim', text: '…and ' + sh.more + ' more blocked' });
    }
    var sigs = sg ? sg.items || [] : [];
    ev.push({ lane: 2, cls: '', text: sg && sg.summary ? sg.summary : 'Patterns: no data yet.' });
    sigs.forEach(function (it) { ev.push({ lane: 2, cls: 'gr', text: '✓ ' + sym(it) + ' · ' + String(it.book || '').replace('Scout · ', '') + ': ' + it.text }); });
    var n = sg ? (sg.counts.scout || 0) + (sg.counts.smartMoney || 0) : null;
    ev.push({ lane: 3, cls: n ? 'gr' : 'yl', text: n === null ? 'Verdict: no data yet.' : n ? 'LOOKS GOOD → ' + sigs.map(sym).join(', ') : 'NO CALL → nothing passed every check this cycle' });
    ev.push({ lane: 3, cls: 'dim', text: 'every row stamped on Solana devnet' });
    return { ev: ev, n: n, names: sigs.map(sym) };
  }

  function liveCard(r) {
    var steps = r && r.steps;
    if (!steps || !steps.length) return '<div class="card"><div class="hd"><b>Watch me scout</b></div><div class="pad">' + NODATA + '</div></div>';
    var by = stepsBy(steps);
    var ctr = [['checked', by.scan ? by.scan.counts.tokens : null, ''], ['blocked', by.shield ? by.shield.counts.blocked : null, 'dn'], ['looks good', by.signals ? (by.signals.counts.scout || 0) + (by.signals.counts.smartMoney || 0) : null, 'up']];
    return '<div class="card sc-live"><div class="hd"><span class="ag-rec"><i></i>REPLAY</span><b>Watch me scout</b><small class="hd-r">last cycle ' + hhmm(r.cycle.at) + '</small></div>' +
      '<div class="sc-body"><div class="sc-lane" id="sc-lane">' + ['Scan', 'Shield', 'Pattern', 'Verdict'].map(function (x, i) { return '<span>' + (i + 1) + ' · ' + x + '</span>'; }).join('') + '</div>' +
      '<div class="sc-cons" id="sc-cons" aria-live="polite"></div>' +
      '<div class="sc-res" id="sc-res"><span class="foot">Starting…</span></div>' +
      '<div class="sc-ctr">' + ctr.map(function (c) { return '<span>' + c[0] + ' <b class="mono ' + c[2] + '" data-to="' + (num(c[1]) ? c[1] : '') + '">' + (num(c[1]) ? '0' : '—') + '</b></span>'; }).join('') + '</div>' +
      '<button type="button" class="ag-btn sc-again" data-sc="replay">Replay</button></div></div>';
  }

  function play() {
    var r = C.data && C.data.running, steps = r && r.steps, cons = document.getElementById('sc-cons');
    if (!steps || !cons) return;
    clearTimers();
    var lane = C.el.querySelectorAll('#sc-lane span'), res = document.getElementById('sc-res'), ctr = C.el.querySelectorAll('.sc-ctr b[data-to]');
    var E = events(steps);
    cons.innerHTML = '';
    Array.prototype.forEach.call(ctr, function (b) { if (b.getAttribute('data-to')) b.textContent = '0'; });
    res.className = 'sc-res'; res.innerHTML = '<span class="foot">Replaying the last cycle…</span>';
    var show = function (e) {
      Array.prototype.forEach.call(lane, function (s, i) { s.className = i < e.lane ? 'done' : i === e.lane ? 'on' : ''; });
      Array.prototype.forEach.call(cons.querySelectorAll('.cur'), function (x) { x.classList.remove('cur'); });
      var d = document.createElement('div'); d.className = (e.cls || '') + ' cur'; d.textContent = '› ' + nice(e.text); cons.appendChild(d);
      while (cons.children.length > 9) cons.removeChild(cons.firstChild);
      var k = ['', 'checked', 'blocked', 'looks good'][e.lane + 0];
      Array.prototype.forEach.call(ctr, function (b, i) { if (i <= Math.min(e.lane, 2) && b.getAttribute('data-to') && (i < 2 || e.lane === 3)) b.textContent = b.getAttribute('data-to'); });
      return k;
    };
    var end = function () {
      Array.prototype.forEach.call(lane, function (s) { s.className = 'done'; });
      Array.prototype.forEach.call(ctr, function (b) { if (b.getAttribute('data-to')) b.textContent = b.getAttribute('data-to'); });
      var good = E.n > 0;
      res.className = 'sc-res ' + (E.n === null ? '' : good ? 'ok' : 'warn');
      res.innerHTML = E.n === null ? '<span class="foot">No data yet.</span>' : '<span class="pill ' + (good ? 'Pass' : 'Wait') + '">' + (good ? 'LOOKS GOOD' : 'NO CALL') + '</span><b>' + esc(good ? E.names.join(', ') : 'Nothing passed every check') + '</b>';
    };
    if (REDUCED) { E.ev.forEach(show); end(); return; }
    var t = 0;
    E.ev.forEach(function (e, i) { later(function () { show(e); }, t); t += i === 0 || E.ev[i + 1] && E.ev[i + 1].lane !== e.lane ? 1000 : 520; });
    later(end, t);
  }

  /* ---------------- last 24 hours ---------------- */

  function outcome(s) {
    var o = s.outcome;
    if (!o) return '<span class="sc-out wait">6h result at ' + hhmm(s.dueAt) + '</span>';
    if (o.rug) return '<span class="sc-out bad">Rugged' + (num(o.changePct) ? ' ' + pct(o.changePct) : '') + '</span>';
    if (o.grade === 'up') return '<span class="sc-out ok">Up ' + pct(o.changePct) + ' in 6h</span>';
    if (o.grade === 'crash') return '<span class="sc-out bad">Crashed ' + pct(o.changePct) + ' in 6h</span>';
    if (o.grade === 'flat') return '<span class="sc-out">Flat ' + pct(o.changePct) + ' in 6h</span>';
    return '<span class="sc-out">No price at 6h</span>';
  }

  function sigRow(s) {
    return '<div class="sc-sig" data-scm="' + esc(s.mint) + '" role="button" tabindex="0"><span class="av">' + esc(initials(s)) + '</span><div class="sc-st"><div class="sc-sn"><b>' + esc(sym(s)) + '</b><span class="pill Pass">Looks good</span><small class="mono">' + hhmm(s.ts) + '</small></div>' +
      '<p>' + esc(nice(s.reason)) + '</p>' + outcome(s) + '</div><button type="button" class="sc-buy" data-scm="' + esc(s.mint) + '">Buy</button></div>';
  }

  function today(sc) {
    if (!sc) return '<div class="card pad">' + NODATA + '</div>';
    var L = sc.last24h || {}, graded = (sc.signals || []).filter(function (s) { return s.outcome; }), rugs = graded.filter(function (s) { return s.outcome.rug; }).length;
    var nums = '<div class="card"><div class="hd"><b>Last 24 hours</b><small class="hd-r">Scout + Smart Money</small></div><div class="sc-nums">' +
      '<div><b class="mono up">' + (num(L.signals) ? L.signals : '—') + '</b><small>looked good</small></div><div><b class="mono">' + (num(L.graded) ? L.graded : '—') + '</b><small>6h results in</small></div><div><b class="mono' + (rugs ? ' dn' : '') + '">' + rugs + '</b><small>rugged</small></div></div></div>';
    var dets = (sc.detectors || []).slice().sort(function (a, b) { return ORDER.indexOf(a.key) - ORDER.indexOf(b.key); });
    var groups = dets.map(function (d) {
      var rows = (sc.signals || []).filter(function (s) { return s.detector === d.key; }), all = C.all[d.key], shown = all ? rows : rows.slice(0, 4);
      return '<div class="card sc-grp"><div class="sc-gh"><b>' + esc(d.name) + '</b><span class="sc-n mono">' + rows.length + '</span><p>' + esc(d.what) + '</p></div>' +
        (rows.length ? shown.map(sigRow).join('') + (rows.length > shown.length ? '<button type="button" class="sc-more" data-sc="all" data-k="' + esc(d.key) + '">Show all ' + rows.length + '</button>' : '') : '<div class="empty">No ' + esc(d.name) + ' signal in the last 24 hours.</div>') + '</div>';
    }).join('');
    return nums + '<div class="sc-sub"><h3>Looks good · last 24 hours</h3><p class="foot">Passed every check of its detector. Tap one for its sheet and Paper buy.</p></div>' + groups +
      (sc.more ? '<p class="foot">…and ' + sc.more + ' older signals in the log.</p>' : '');
  }

  /* ---------------- report card ---------------- */

  function report(sc) {
    if (!sc || !sc.report) return '<div class="card pad">' + NODATA + '</div>';
    var g = sc.grade || {}, rows = sc.report.slice().sort(function (a, b) { return ORDER.indexOf(a.detector) - ORDER.indexOf(b.detector); });
    return '<div class="card"><div class="hd"><b>Scout\'s report card</b><small class="hd-r">since its rules were locked</small></div><div class="ag-tbl"><table><thead><tr><th>Detector</th><th class="r">Signals</th><th class="r">6h median</th><th class="r">Rugs</th></tr></thead><tbody>' +
      rows.map(function (r) {
        return '<tr><td><b>' + esc(r.name) + '</b><small>' + esc(r.version || '') + (r.tooEarly ? ' · too early to call' : '') + '</small></td><td class="r mono">' + r.signals + '</td>' +
          '<td class="r mono ' + (num(r.median6hPct) ? (r.median6hPct < 0 ? 'dn' : r.median6hPct > 0 ? 'up' : '') : '') + '">' + (num(r.median6hPct) ? pct(r.median6hPct) : '—') + ' <small>(n=' + r.n + ')</small></td><td class="r mono' + (r.rugs ? ' dn' : '') + '">' + r.rugs + '</td></tr>';
      }).join('') + '</tbody></table></div>' +
      '<p class="foot pad0">Each signal is graded ' + (g.afterHours || 6) + ' hours later: up at +' + (g.upPct || 20) + '% or more, crash at ' + String(g.crashPct || -30).replace('-', '−') + '% or less. Under ' + (g.minGraded || 30) + ' graded signals: too early to call.</p></div>' +
      '<div class="card pad sc-rec"><b>I can\'t edit my record.</b><p class="foot">Every "Looks good" is a row in a hash-chained log stamped on Solana devnet before its result is known.</p></div>';
  }

  /* ---------------- shell ---------------- */

  function draw() {
    if (!C.el) return;
    clearTimers();
    if (!C.data) { C.el.innerHTML = '<div class="sc-div"><span>Guardian Scout</span></div><div class="card pad">' + (C.err ? NODATA : '<div class="empty">Loading…</div>') + '</div>'; return; }
    var r = C.data.running || {}, sc = C.data.scout;
    var n24 = sc && sc.last24h && num(sc.last24h.signals) ? sc.last24h.signals : null;
    C.el.innerHTML = '<button type="button" class="sc-div sc-jump" data-sc="jump"><span>Guardian Scout' + (n24 !== null ? ' · ' + n24 + ' looked good in 24h' : '') + ' ↓</span></button>' + statusCard(r.cycle) + liveCard(r) + today(sc) +
      '<div class="sc-div dim"><span>Report</span></div>' + report(sc) +
      '<p class="foot sc-foot">"Looks good" = passed Scout\'s checks, not financial advice. Guardian\'s books decide buys with their own rules.<br>Data by CoinGecko API</p>';
    var cons = document.getElementById('sc-cons');
    if (!cons) return;
    if (!window.IntersectionObserver) { play(); return; }
    if (C.io) C.io.disconnect();
    C.io = new IntersectionObserver(function (es) { if (es.some(function (x) { return x.isIntersecting; })) { C.io.disconnect(); C.io = null; play(); } });
    C.io.observe(cons);
  }

  function find(m) { return ((C.data && C.data.scout && C.data.scout.signals) || []).filter(function (s) { return s.mint === m; })[0] || null; }

  function onClick(e) {
    var t = e.target.closest && e.target.closest('[data-sc],[data-scm]');
    if (!t || !C.el || !C.el.contains(t)) return;
    if (t.getAttribute('data-sc') === 'jump') { var nx = t.nextElementSibling; if (nx && nx.scrollIntoView) nx.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
    if (t.getAttribute('data-sc') === 'replay') { play(); return; }
    if (t.getAttribute('data-sc') === 'all') { C.all[t.getAttribute('data-k')] = true; draw(); return; }
    var m = t.getAttribute('data-scm');
    var sg = find(m);
    if (m && C.open) C.open(m, sg ? { reason: nice(sg.reason), detector: sg.detector, detectorName: sg.detectorName, symbol: sg.symbol } : null);
  }

  /** Called by app.js on every data load. get(name) returns a promise of snapshot/{name}.json; opts.open(mint, signal) opens the token sheet. */
  function render(get, el, opts) {
    if (!el) return;
    C.open = opts && opts.open;
    if (C.el !== el) {
      C.el = el; el.addEventListener('click', onClick);
      el.addEventListener('keydown', function (e) { if ((e.key === 'Enter' || e.key === ' ') && e.target.getAttribute && e.target.getAttribute('data-scm') && e.target.tagName !== 'BUTTON') { e.preventDefault(); onClick(e); } });
    }
    var stamp = C.data && C.data.generatedAt;
    if (!C.data) draw();
    get('agent-pages').then(function (d) {
      C.data = d; C.err = false;
      if (!stamp || d.generatedAt !== stamp) draw();
    }, function () { if (!C.data) { C.err = true; draw(); } });
  }

  window.GuardianScout = { render: render };
})();
