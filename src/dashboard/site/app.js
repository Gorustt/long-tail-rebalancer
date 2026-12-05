/* Guardian AI dashboard — single-page app, no framework.
 *
 * Two data modes:
 * - live: the local server's read-only API (/api/*) and the AI chat.
 * - snapshot: the JSON the Data collector exports to the
 *   guardian-data branch (GitHub Pages), else the copy bundled with
 *   the page. The time of the export is always shown.
 * Every number on screen comes from those files; nothing is typed
 * by hand, and no verdict is re-derived here (preset verdicts come
 * from the engine). No key or secret is ever in this file.
 */
(function () {
  'use strict';

  var RAW = 'https://raw.githubusercontent.com/gorustt/long-tail-rebalancer/guardian-data/snapshot/';
  var LIVE = { radar: '/api/radar', flags: '/api/flags', backtest: '/api/backtest', decisions: '/api/decisions', config: '/api/config', prices: '/api/prices', pages: '/api/pages', watch: '/api/watch', 'real-volume': '/api/real-volume', scoreboard: '/api/scoreboard', discovery: '/api/discovery', run: '/api/run', strategy: RAW + 'strategy.json', holdings: RAW + 'holdings.json', explain: RAW + 'explain.json', activity: RAW + 'activity.json', exitcheck: RAW + 'exitcheck.json', portfolio: RAW + 'portfolio.json', agent: RAW + 'agent.json', signals: RAW + 'signals.json' };
  var PRESETS = ['safe', 'balanced', 'degen'];
  var NAMES = { safe: 'Safe', balanced: 'Balanced', degen: 'Degen' };
  var MIN_N = 30;
  /* Public demo bridge (P0-8): a small server (Cloudflare Worker) that keeps the
     CoinGecko and AI keys. Its address comes from the page's guardian-api meta
     tag, set at deploy time; empty means the page answers from the snapshot. */
  var API = (function () {
    var m = document.querySelector('meta[name="guardian-api"]');
    var u = m ? String(m.getAttribute('content') || '').trim().replace(/\/+$/, '') : '';
    return /^https:\/\/[a-z0-9.-]+(\/[A-Za-z0-9._-]+)*$/i.test(u) ? u : '';
  })();
  var TZ = 'UTC';
  try { TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { TZ = 'UTC'; }

  var S = { tw: ['m5', 'h1', 'h6', 'h24'].indexOf(store('tw2')) >= 0 ? store('tw2') : 'h1', mode: null, base: null, meta: null, status: null, cache: {}, preset: store('preset') || 'balanced', filter: 'trending', more: false, view: 'agent', replayT: 1000, timer: null };
  if (PRESETS.indexOf(S.preset) < 0) S.preset = 'balanced';

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id); }
  var TXT = window.GuardianText;
  var dangerText = TXT.dangerText;
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function store(k, v) {
    try {
      if (v === undefined) return localStorage.getItem('guardian.' + k);
      localStorage.setItem('guardian.' + k, v);
    } catch (e) { /* private mode */ }
    return null;
  }
  function isNum(x) { return typeof x === 'number' && isFinite(x); }
  function n1(x) { return isNum(x) ? (Math.round(x * 10) / 10).toString() : '—'; }
  function usd(v) {
    if (!isNum(v)) return '—';
    var a = Math.abs(v);
    if (a >= 1e9) return '$' + (v / 1e9).toFixed(1) + 'B';
    if (a >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
    if (a >= 1) return '$' + v.toFixed(2);
    if (a === 0) return '$0';
    return '$' + v.toPrecision(3);
  }
  function zoneName(d) {
    if (TZ === 'Asia/Jakarta' || TZ === 'Asia/Pontianak') return 'WIB';
    if (TZ === 'Asia/Makassar') return 'WITA';
    if (TZ === 'Asia/Jayapura') return 'WIT';
    try {
      var p = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, timeZoneName: 'short' }).formatToParts(d);
      for (var i = 0; i < p.length; i++) if (p[i].type === 'timeZoneName') return p[i].value;
    } catch (e) { /* ignore */ }
    return '';
  }
  function fmtTime(iso, opts) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    var o = { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false };
    if (!(opts && opts.timeOnly)) { o.day = 'numeric'; o.month = 'short'; }
    var s;
    try { s = new Intl.DateTimeFormat('en-GB', o).format(d); } catch (e) { s = d.toISOString().slice(0, 16).replace('T', ' '); }
    return s.replace(',', '') + ' ' + zoneName(d);
  }
  function fmtDate(iso) {
    if (!iso) return '—';
    try { return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' }).format(new Date(iso)); } catch (e) { return String(iso).slice(0, 10); }
  }
  function fmtAge(h) {
    if (!isNum(h)) return '—';
    if (h < 1) return Math.max(1, Math.round(h * 60)) + 'm';
    if (h < 48) return Math.round(h) + 'h';
    return Math.round(h / 24) + 'd';
  }
  function ago(iso) {
    var ms = Date.now() - Date.parse(iso);
    if (!isFinite(ms)) return '';
    var m = Math.round(ms / 60000);
    if (m < 60) return m + ' min ago';
    var h = Math.round(m / 60);
    return h < 48 ? h + 'h ago' : Math.round(h / 24) + ' days ago';
  }
  function shortMint(m) { return m && m.length > 10 ? m.slice(0, 4) + '…' + m.slice(-4) : (m || ''); }
  function tokName(t) { return t.name || t.symbol || shortMint(t.mint); }
  function hue(s) { var h = 0; for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h % 360; }
  // Token logos come from CoinGecko / GeckoTerminal only (the server
  // drops any other host). A missing or broken image falls back to
  // the initials avatar; a logo never touches a score.
  function logoUrl(t) {
    var u = t && t.imageUrl;
    return typeof u === 'string' && /^https:\/\/([a-z0-9-]+\.)*(coingecko|geckoterminal)\.com\//i.test(u) ? u : null;
  }
  function avatar(t) {
    var n = tokName(t).replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
    var u = logoUrl(t);
    return '<i style="background:hsl(' + hue(t.mint) + ',32%,46%)">' + esc(n) +
      (u ? '<img src="' + esc(u) + '" alt="' + esc(tokName(t)) + ' logo" width="28" height="28" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()">' : '') + '</i>';
  }
  function wilson(k, n) {
    if (n <= 0) return null;
    var z = 1.96, p = k / n, d = 1 + z * z / n;
    var c = (p + z * z / (2 * n)) / d;
    var h = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d;
    return [Math.max(0, Math.round((c - h) * 100)), Math.min(100, Math.round((c + h) * 100))];
  }
  function sk(n) { var s = ''; for (var i = 0; i < (n || 3); i++) s += '<span class="sk' + (i === n - 1 ? ' w60' : '') + '"></span>'; return s; }
  function errBox(msg) { return '<div class="card muted">' + esc(msg) + '</div>'; }

  /* ---------- data ---------- */
  function fetchJSON(url, ms) {
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var t = ctl && ms ? setTimeout(function () { ctl.abort(); }, ms) : null;
    return fetch(url, ctl ? { signal: ctl.signal, cache: 'no-cache' } : {}).then(function (r) {
      if (t) clearTimeout(t);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }
  function get(name) {
    var hit = S.cache[name];
    if (hit && (S.mode !== 'live' || Date.now() - hit.at < 60000)) return hit.p;
    var url = S.mode === 'live' ? LIVE[name] : S.base + name + '.json';
    var p = fetchJSON(url, 15000).catch(function (e) { delete S.cache[name]; throw e; });
    S.cache[name] = { at: Date.now(), p: p };
    return p;
  }
  function detect() {
    var pages = /\.github\.io$/.test(location.hostname) || location.protocol === 'file:';
    var live = pages ? Promise.reject(new Error('pages')) : fetchJSON('/api/status', 5000);
    return live.then(function (s) { S.mode = 'live'; S.status = s; }, function () {
      return fetchJSON(RAW + 'meta.json', 6000).then(function (m) { S.base = RAW; return m; }, function () {
        return fetchJSON('snapshot/meta.json', 6000).then(function (m) { S.base = 'snapshot/'; return m; });
      }).then(function (m) { S.mode = 'snapshot'; S.meta = m; }, function () { S.mode = 'offline'; });
    }).then(function () {
      if (S.mode === 'live' || !API) return;
      // Not waited on: the page opens from the snapshot, the bridge joins when it answers.
      fetchJSON(API + '/api/health', 5000).then(function (h) { S.bridge = h && h.ok ? h : null; if (S.bridge && S.mode === 'snapshot') showMode(); }, function () { S.bridge = null; });
    });
  }
  /** The bridge's live AI chat; rejects when it is off, busy or out of quota (the snapshot answer stays). */
  function bridgeChat(q) {
    if (!API || !S.bridge || !S.bridge.chat) return Promise.reject(new Error('off'));
    var ctl = window.AbortController ? new AbortController() : null;
    var t = ctl ? setTimeout(function () { ctl.abort(); }, 25000) : null;
    return fetch(API + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: q, timeZone: TZ }), signal: ctl ? ctl.signal : undefined })
      .then(function (r) { if (t) clearTimeout(t); return r.json().then(function (b) { if (!r.ok || !b.answer) throw new Error(b.error || ('HTTP ' + r.status)); return b; }); });
  }
  /** One live CoinGecko read through the bridge (allowlisted, cached 60 s there). */
  function bridgeCg(path) {
    if (!API || !S.bridge || !S.bridge.coingecko) return Promise.reject(new Error('off'));
    return fetchJSON(API + '/api/cg' + path, 10000);
  }
  function showMode() {
    var el = $('mode');
    var label;
    el.className = 'mode';
    if (S.mode === 'live') {
      var tier = S.status && S.status.tier === 'pro' ? 'CoinGecko Analyst' : S.status && S.status.tier === 'demo' ? 'CoinGecko Demo' : 'CoinGecko not connected';
      label = 'Live · ' + tier;
    } else if (S.mode === 'snapshot') {
      el.className = 'mode snap';
      label = 'Data as of ' + fmtTime(S.meta.exportedAt);
      var stale = Date.now() - Date.parse(S.meta.exportedAt) > 3 * 3600000;
      $('banner').innerHTML = 'Snapshot of real radar data, exported ' + esc(fmtTime(S.meta.exportedAt)) + ' (' + esc(ago(S.meta.exportedAt)) + ')' +
        (stale ? '. The collector has not updated it since then.' : '.') +
        (S.bridge && S.bridge.chat ? ' Verdicts come from this snapshot; the chat adds a live AI explanation.' : ' Chat answers from this snapshot.');
      $('banner-wrap').hidden = false;
      $('composer-note').textContent = S.bridge && S.bridge.chat ? 'Live AI chat · verdicts from Guardian\'s saved check, updated every 15 min' : 'Answers use Guardian\'s saved data, updated every 15 min';
    } else {
      el.className = 'mode off';
      label = 'Offline';
      $('banner').textContent = 'No data source reached. Run the server locally (README) or try again later.';
      $('banner-wrap').hidden = false;
    }
    el.querySelector('span').textContent = label;
  }

  /* ---------- views ---------- */
  var loaded = {};
  /* Wallet: Guardian Watch screen lives in wallet.js (own file); mounted here when present. */
  function loadWallet() {
    var root = document.getElementById('watch-root');
    if (root && window.GuardianWallet && typeof window.GuardianWallet.mount === 'function') window.GuardianWallet.mount(root, get);
  }
  var loaders = { agent: loadStrategy, positions: loadPositions, chat: loadChat, radar: loadRadar, wallet: loadWallet, settings: loadSettings };
  /* Old addresses still open the right screen (Strategy became Agent, Wallet is Watch). */
  var ALIAS = { strategy: 'agent', watch: 'wallet' };
  function show(v) {
    v = ALIAS[v] || v;
    S.view = v;
    document.querySelectorAll('.view[id]').forEach(function (s) { if (s.id !== 'banner-wrap') s.classList.toggle('on', s.id === v); });
    document.querySelectorAll('[data-v]').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-v') === v); });
    if (loaders[v] && (!loaded[v] || S.mode === 'live')) { loaded[v] = true; loaders[v](); }
    if (location.hash !== '#' + v) history.replaceState(null, '', '#' + v);
    window.scrollTo(0, 0);
  }
  // A typed or linked #view (and the browser's back button) switches the view too.
  window.addEventListener('hashchange', function () {
    var h = location.hash.slice(1);
    h = ALIAS[h] || h;
    if (h !== S.view && ['agent', 'positions', 'chat', 'radar', 'wallet', 'docs', 'settings'].indexOf(h) >= 0) show(h);
  });
  document.addEventListener('click', function (e) {
    var wb = e.target.closest('[data-watch]');
    if (wb) { e.stopPropagation(); toggleWatch(wb.getAttribute('data-watch')); return; }
    var gb = e.target.closest('[data-go]');
    if (gb) { go(gb.getAttribute('data-go')); return; }
    var ct = e.target.closest('[data-cite]');
    if (ct) { e.preventDefault(); openCite(ct.getAttribute('data-cite')); return; }
    var nav = e.target.closest('[data-v]');
    if (nav) { show(nav.getAttribute('data-v')); return; }
    var tok = e.target.closest('[data-mint]');
    if (tok) { openDrawer(tok.getAttribute('data-mint')); return; }
    var mb = e.target.closest('[data-more]');
    if (mb) {
      var box = mb.parentNode.querySelector('.more');
      if (box) { box.hidden = !box.hidden; mb.textContent = box.hidden ? 'Show more' : 'Show less'; }
      return;
    }
    var q = e.target.closest('[data-q]');
    if (q) { ask(q.getAttribute('data-q')); }
  });

  /* ---------- markdown (tiny, safe) ---------- */
  function inline(s) { return esc(s).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>'); }
  function md(text) {
    var lines = String(text || '').split('\n');
    var out = '', list = false, i = 0;
    function endList() { if (list) { out += '</ul>'; list = false; } }
    while (i < lines.length) {
      var t = lines[i].trim();
      if (t.charAt(0) === '|' && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())) {
        endList();
        var head = t.split('|').slice(1, -1);
        out += '<table><thead><tr>' + head.map(function (c) { return '<th>' + inline(c.trim()) + '</th>'; }).join('') + '</tr></thead><tbody>';
        i += 2;
        while (i < lines.length && lines[i].trim().charAt(0) === '|') {
          out += '<tr>' + lines[i].trim().split('|').slice(1, -1).map(function (c) { return '<td>' + inline(c.trim()) + '</td>'; }).join('') + '</tr>';
          i++;
        }
        out += '</tbody></table>';
        continue;
      }
      if (t === '') { endList(); }
      else if (/^[-*•]\s+/.test(t)) {
        if (!list) { out += '<ul>'; list = true; }
        out += '<li>' + inline(t.replace(/^[-*•]\s+/, '')) + '</li>';
      } else if (/^Simulation only · not financial advice/.test(t)) {
        endList(); out += '<p class="foot-line">' + inline(t) + '</p>';
      } else if (/^Answered from (radar data|Guardian)/.test(t)) {
        endList(); out += '<p class="data-note">' + inline(t) + '</p>';
      } else { endList(); out += '<p>' + inline(t) + '</p>'; }
      i++;
    }
    endList();
    return out;
  }

  /* ---------- chat ---------- */
  var AI_HEAD = '<div class="ai-head"><svg class="mark"><use href="#logo"/></svg>Guardian</div>';
  /* ---------- recorded Guardian run (scripts/record-run.ts) ---------- */
  var RUN = { data: null, timer: null, i: 0, io: null };
  // Runs recorded before P1-18 carry the old words; show today's words.
  var VWORD = { 'Risky': 'Avoid', 'Skip for now': 'Wait', 'Worth watching': 'Pass' };
  function vword(w) { return VWORD[w] || w; }
  var VCLS = { 'Avoid': 'bad', 'Wait': 'mid', 'Pass': 'good', 'Risky': 'bad', 'Skip for now': 'mid', 'Worth watching': 'good', 'Not enough data': 'mid' };
  function runField(run, ref) {
    var p = String(ref).split('.');
    var c = (run.calls || []).filter(function (x) { return x.id === p[0]; })[0];
    var f = c && (c.fields || []).filter(function (x) { return x.key === p[1]; })[0];
    return f ? { call: c, field: f } : null;
  }
  function runParts(run, parts) {
    return (parts || []).map(function (p) {
      if (typeof p === 'string') return esc(p);
      var hit = runField(run, p.ref);
      if (!hit) return '<span class="cite miss">?</span>';
      var rk = riskOf(p.ref, hit.field.raw);
      return '<button type="button" class="cite' + (hit.call.source === 'guardian' ? ' own' : '') + (rk ? ' ' + rk : '') + '" data-cite="' + esc(p.ref) + '" title="' + esc(hit.field.label) + '">' + esc(hit.field.display) + (rk ? ' \u26A0' : '') + '</button>';
    }).join('');
  }
  // Colour = meaning (display only, never a score): a number that is a
  // warning sign shows amber or red with a mark, never green. Cues:
  // a 24h move over +300% or under -50% (red), pool money under $100k
  // (amber), the largest outside wallet over 10% (amber).
  function riskOf(ref, raw) {
    var k = { 'pool.chg24h': 'chg24h', 'pool.reserve': 'liquidity', 'holders.largest': 'largest' }[ref];
    return k ? TXT.riskCue(k, raw) : '';
  }
  function runRaw(run, ref) { var h = runField(run, ref); return h ? h.field.raw : null; }
  function metricBox(run, ref, label) {
    var h = runField(run, ref);
    if (!h) return '';
    var rk = riskOf(ref, h.field.raw);
    var shown = h.field.display;
    return '<div class="mbox' + (rk ? ' ' + rk : '') + '"><small>' + esc(label) + '</small><b>' + esc(shown) + (rk ? ' ⚠' : '') + '</b></div>';
  }
  function boxHtml(label, value, rk) {
    return '<div class="mbox' + (rk ? ' ' + rk : '') + '"><small>' + esc(label) + '</small><b>' + esc(value) + (rk ? ' \u26A0' : '') + '</b></div>';
  }
  function liqBar(then, now) {
    if (!isNum(then) || !isNum(now) || then <= 0) return '';
    var max = Math.max(then, now), pct = Math.round((now / then - 1) * 100);
    return '<div class="liqbar"><div><small>Liquidity at the flag</small><span><i style="width:' + Math.round(then / max * 100) + '%"></i></span><b>' + esc(usd(then)) + '</b></div>' +
      '<div><small>Liquidity now</small><span><i class="' + (pct <= -10 ? 'dn' : '') + '" style="width:' + Math.round(now / max * 100) + '%"></i></span><b>' + esc(usd(now)) + ' (' + (pct > 0 ? '+' : '') + pct + '%)</b></div></div>';
  }
  function bsBar(buys, sells, label) {
    var b = Number(buys), s = Number(sells);
    if (!isFinite(b) || !isFinite(s) || b + s <= 0) return '';
    var pb = Math.round(b / (b + s) * 100);
    return '<div class="bsbar" role="img" aria-label="' + esc(b + ' buys and ' + s + ' sells') + '"><div class="bsbar-t"><span>' + esc(b) + ' buys</span><span>' + esc(label || '') + '</span><span>' + esc(s) + ' sells</span></div>' +
      '<div class="bsbar-b"><i style="width:' + pb + '%"></i><em style="width:' + (100 - pb) + '%"></em></div></div>';
  }

  function callLine(c) {
    if (c.source === 'guardian') return '<span class="cl-path"><span class="own-tag">Guardian</span> own scores</span><span class="cl-st"></span><span class="cl-ms"></span><span class="cl-sum">Guardian\'s own scores, not CoinGecko data</span>';
    var st = c.error ? '<b class="dn">' + esc(c.status ? String(c.status) : 'failed') + '</b>' : '<b class="okc">' + esc(String(c.status)) + '</b>';
    return '<code class="cl-path">' + esc(c.path.replace(/(\/tokens\/|\/pools\/)([1-9A-HJ-NP-Za-km-z]{32,44})/g, function (m, a, b) { return a + shortMint(b); }).replace(/^\/onchain\/networks\/solana/, '')) + '</code>' +
      '<span class="cl-st">' + st + '</span><span class="cl-ms">' + (isNum(c.ms) ? c.ms + ' ms' : '') + '</span><span class="cl-sum">' + esc(c.summary) + '</span>';
  }
  function xrayHtml(c) {
    var rows = (c.fields || []).map(function (f) {
      return '<tr data-xf="' + esc(c.id + '.' + f.key) + '"><td>' + esc(f.label) + '<small>' + esc(f.path) + '</small></td><td class="num"><b>' + esc(f.display) + '</b><small>' + esc(f.raw === null ? '—' : JSON.stringify(f.raw)) + '</small></td></tr>';
    }).join('');
    var head = c.source === 'guardian'
      ? '<p class="small muted">Guardian\'s own scores, not CoinGecko data.</p>'
      : '<p class="small muted">' + esc(c.method || 'GET') + ' ' + esc(c.path) + (Object.keys(c.query || {}).length ? '?' + esc(Object.keys(c.query).map(function (k) { return k + '=' + c.query[k]; }).join('&')) : '') + '<br>Recorded ' + esc(fmtTime(c.at)) + (c.error ? ' · ' + esc(c.error) : '') + ' · Data by CoinGecko API</p>';
    return head + (rows ? '<table class="xray"><tbody>' + rows + '</tbody></table>' : '<p class="small muted">No fields from this call.</p>');
  }
  function stepHtml(run, s, n) {
    var c = (run.calls || []).filter(function (x) { return x.id === s.call; })[0] || { id: s.call, fields: [], summary: '', source: 'coingecko', path: '', query: {} };
    return '<div class="rstep" data-step="' + n + '">' +
      '<p class="think">' + esc(s.think) + '</p>' +
      '<details class="rcall" data-call="' + esc(c.id) + '"><summary>' + callLine(c) + '</summary>' + xrayHtml(c) + '</details>' +
      '<p class="rbrief">' + runParts(run, s.brief) + '</p></div>';
  }
  function verdictHtml(run) {
    var v = run.verdict || {};
    var memo = run.memo && run.memo.tx
      ? 'Timestamped decision receipt (devnet): this check\'s fingerprint <code>' + esc(String(run.sha256).slice(0, 10)) + '…</code> · <a href="https://explorer.solana.com/tx/' + encodeURIComponent(run.memo.tx) + '?cluster=devnet" target="_blank" rel="noopener">View receipt</a>'
      : 'Fingerprint <code>' + esc(String(run.sha256 || '').slice(0, 10)) + '…</code> · no devnet receipt for this check';
    return '<div class="rverdict ' + (VCLS[v.word] || 'mid') + '"><small>Guardian\'s answer · Balanced setting</small><b>' + esc(vword(v.word) || '—') + '</b><p>' + runParts(run, v.reason) + '</p><p class="small muted">' + memo + '</p></div>';
  }
  function runSummary(run) {
    var n = (run.calls || []).filter(function (c) { return c.source === 'coingecko'; }).length;
    var t = run.token || {};
    var v = run.verdict || {};
    var cls = VCLS[v.word] || 'mid';
    var why = '<p class="vreason">' + runParts(run, v.reason) + '</p>', danger = vword(v.word) === 'Avoid';
    return (danger ? why : '') + '<div class="rsum"><div>' + avatar({ mint: t.mint, symbol: t.symbol, imageUrl: t.imageUrl }) + '<div><b>' + esc(t.name && t.name !== t.symbol ? t.name : (t.symbol || shortMint(t.mint))) + '</b><small>' + esc(t.symbol ? '$' + t.symbol : '') + ' · checked ' + esc(ago(run.recordedAt)) + '</small></div></div>' +
      '<div class="vside"><span class="vpill big ' + cls + '">' + esc(vword(v.word) || '\u2014') + '</span><small>Simulation only, not advice</small></div></div>' +
      (danger ? '' : why) +
      '<div class="mboxes">' + metricBox(run, 'pool.chg24h', '24h %') + metricBox(run, 'pool.reserve', 'Liquidity') + metricBox(run, 'pool.fdv', 'MC') + metricBox(run, 'pool.age', 'Age') + '</div>' +
      bsBar(runRaw(run, 'trades.buys'), runRaw(run, 'trades.sells'), 'last ' + (runRaw(run, 'trades.n') || '') + ' trades');
  }
  /** Long parts (entry timing, exit check, AI note, investigator report) fold away so the card stays short; shown once one has content. */
  function runMore(run) {
    var m = run.token && run.token.mint;
    return m ? '<details class="rmore" hidden><summary>Show details</summary>' + entrySlot(m) + aiSlot(m) + '</details>' : '';
  }
  /* ---------- P1-20: answer animation (transform/opacity only, 3 s max, Skip, reduced motion) ---------- */
  function reduceMotion() { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
  function chkHtml(items, head) {
    return '<div class="achk-wrap"><div class="achk-hd"><small>' + esc(head) + '</small><button type="button" class="linkbtn askip" hidden>Skip to answer</button></div><ol class="achk">' +
      items.map(function (x) { return '<li><span class="ck" aria-hidden="true"></span><span class="al">' + esc(x[0]) + '</span><b class="num">' + esc(x[1]) + '</b></li>'; }).join('') + '</ol></div>';
  }
  /** tx: a devnet signature, or an explorer.solana.com link from Guardian's own decision file. */
  function receiptHtml(tx) {
    if (!tx) return '';
    var url = /^https:\/\/explorer\.solana\.com\//.test(tx) ? tx : 'https://explorer.solana.com/tx/' + encodeURIComponent(tx) + '?cluster=devnet';
    return '<p class="receipt">Decision receipt written to Solana devnet \u2713 · <a href="' + esc(url) + '" target="_blank" rel="noopener">View on Explorer \u2197</a></p>';
  }
  function countUp(b, ms, root) {
    var full = b.getAttribute('data-full');
    if (full === null) { full = b.textContent; b.setAttribute('data-full', full); }
    var t0 = null;
    var step = function (ts) {
      if (!root.classList.contains('anim')) { b.textContent = full; return; }
      if (t0 === null) t0 = ts;
      var k = Math.min(1, (ts - t0) / ms);
      b.textContent = TXT.countFrame(full, k);
      if (k < 1) requestAnimationFrame(step);
    };
    b.textContent = TXT.countFrame(full, 0);
    requestAnimationFrame(step);
  }
  /** Play an answer: checklist steps tick in order, then the verdict stamps, tiles count up, pills slide in, the receipt line shows. */
  function animAnswer(root) {
    if (!root) return;
    (root._t || []).forEach(clearTimeout);
    root._t = [];
    var sk = root.querySelector('.askip');
    var finish = function () {
      (root._t || []).forEach(clearTimeout);
      root._t = [];
      root.classList.remove('anim', 'go');
      root.querySelectorAll('[data-full]').forEach(function (b) { b.textContent = b.getAttribute('data-full'); });
      if (sk) sk.hidden = true;
    };
    if (sk) sk.onclick = finish;
    if (reduceMotion()) { finish(); return; }
    root.querySelectorAll('.on,.done').forEach(function (x) { x.classList.remove('on', 'done'); });
    root.classList.remove('go');
    void root.offsetWidth;
    root.classList.add('anim');
    if (sk) sk.hidden = false;
    var at = function (ms, fn) { root._t.push(setTimeout(fn, ms)); };
    var lis = root.querySelectorAll('.achk li'), pills = root.querySelectorAll('.acard .pills .pill');
    var plan = TXT.animPlan(lis.length, pills.length);
    lis.forEach(function (li, i) { at(plan.steps[i].on, function () { li.classList.add('on'); }); at(plan.steps[i].done, function () { li.classList.add('done'); }); });
    at(plan.card, function () { root.classList.add('go'); });
    at(plan.count, function () { root.querySelectorAll('.acard .mboxes .mbox b').forEach(function (b) { countUp(b, plan.countMs, root); }); });
    pills.forEach(function (p, i) { at(plan.pills[i], function () { p.classList.add('on'); }); });
    at(plan.receipt, function () { root.querySelectorAll('.receipt').forEach(function (r) { r.classList.add('on'); }); });
    at(plan.end, finish);
  }
  /** Play when the answer first scrolls into view (the home card), else now. */
  function animWhenSeen(root) {
    if (!root) return;
    if (!('IntersectionObserver' in window)) { animAnswer(root); return; }
    if (RUN.io) RUN.io.disconnect();
    RUN.io = new IntersectionObserver(function (es) {
      if (es.some(function (e) { return e.isIntersecting; })) { RUN.io.disconnect(); RUN.io = null; animAnswer(root); }
    }, { threshold: 0.3 });
    RUN.io.observe(root);
  }
  function runChecklist(run) {
    var d = function (ref) { var h = runField(run, ref); return h ? h.field.display : '\u2014'; };
    var whole = function (ref) { var x = Number(runRaw(run, ref)); return isFinite(x) ? String(Math.round(x)) : '\u2014'; };
    var nums = {
      trending: d('trending.rank'),
      pool: 'Liquidity ' + d('pool.reserve'),
      info: 'Top 10 ' + d('info.top10'),
      holders: 'Top holder ' + d('holders.largest'),
      trades: d('trades.buys') + ' buys · ' + d('trades.sells') + ' sells',
      guardian: 'Upside ' + whole('guardian.opp') + ' · Safety ' + whole('guardian.safety')
    };
    return (run.steps || []).map(function (s) {
      var c = (run.calls || []).filter(function (x) { return x.id === s.call; })[0] || {};
      var label = c.source === 'guardian' ? 'Guardian\'s scores' : String(c.summary || s.call || '');
      return [label.charAt(0).toUpperCase() + label.slice(1), nums[s.call] || ''];
    });
  }
  function runPills(run) {
    var mint = run.token && run.token.mint;
    var rt = S.radar && S.radar.tokens ? S.radar.tokens.filter(function (x) { return x.mint === mint; })[0] : null;
    var num = function (ref) { var x = runRaw(run, ref); return x === null || x === undefined || x === '' || !isFinite(Number(x)) ? null : Number(x); };
    return pillsHtml(rt || { top10Pct: num('info.top10'), info: { devHoldingPct: num('info.dev') } });
  }
  /** mode: 'init' plays when first seen, false plays now, true shows the answer at once. */
  function renderRun(mode) {
    var el = $('run');
    var run = RUN.data;
    if (!el || !run) return;
    if (RUN.timer) { clearTimeout(RUN.timer); RUN.timer = null; }
    var steps = run.steps || [];
    var danger = vword((run.verdict || {}).word) === 'Avoid';
    el.hidden = false;
    el.innerHTML = '<div class="ans' + (danger ? ' danger' : '') + '" id="run-ans">' + chkHtml(runChecklist(run), 'Replaying Guardian\'s saved check') +
      '<div class="acard">' + runSummary(run) + runPills(run) + runMore(run) + '</div>' + receiptHtml(run.memo && run.memo.tx) + '</div>' +
      '<details class="rhow" id="run-how"><summary>How Guardian checked (' + (run.calls || []).filter(function (c) { return c.source === 'coingecko'; }).length + ' CoinGecko calls)</summary>' +
      '<div class="rbar"><button type="button" class="btn" id="run-replay">Replay</button></div>' +
      '<div class="rbody msg-ai">' + AI_HEAD + '<div id="run-steps">' + steps.map(function (s, n) { return stepHtml(run, s, n); }).join('') + verdictHtml(run) + '</div></div></details>' +
      '<p class="rhonest">Real CoinGecko answers, saved at the time shown. Tap any number to see where it came from. Scores and answers are Guardian\'s own, not CoinGecko\'s. Simulation only, not advice. Data by CoinGecko API.</p>';
    fillEntry(el); fillExit(el); fillAi(el); fillInv(el);
    var ans = $('run-ans');
    if (mode === 'init') animWhenSeen(ans);
    else if (!mode) animAnswer(ans);
    $('run-replay').addEventListener('click', function () { renderRun(false); el.scrollIntoView({ block: 'start', behavior: 'smooth' }); });
  }
  function openCite(ref) {
    var id = String(ref).split('.')[0];
    var box = $('run-steps');
    if (!box) return;
    var d = box.querySelector('details[data-call="' + id + '"]');
    if (!d) return;
    d.open = true;
    box.querySelectorAll('tr.hl').forEach(function (r) { r.classList.remove('hl'); });
    var row = d.querySelector('tr[data-xf="' + ref + '"]');
    if (row) { row.classList.add('hl'); row.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
  }
  function renderChips() {
    var chips = [['run', 'Is this token safe?'], ['radar', 'Find your best token'], ['agent', 'What did Guardian do today?'], ['wallet', 'Should I exit?']];
    $('sugs').innerHTML = chips.map(function (c) { return '<button class="sug" type="button" data-go="' + c[0] + '">' + esc(c[1]) + '</button>'; }).join('');
  }
  function go(where) {
    if (where === 'run') {
      if (!RUN.data) { ask("What's trending on Solana right now?"); return; }
      $('run').hidden = false;
      renderRun(false);
      $('run').scrollIntoView({ block: 'start', behavior: 'smooth' });
      return;
    }
    if (where === 'radar') { S.filter = 'trending'; S.more = false; }
    show(where);
    if (where === 'radar' && S.radar) renderRadar();
  }
  function loadChat() {
    var hero = $('hero');
    get('backtest').then(function (bt) { hero.innerHTML = heroHtml(bt); }, function () { hero.innerHTML = '<p class="muted small" style="margin:0">Track record unavailable right now.</p>'; });
    renderScoreboard();
    renderActivity();
    renderChips();
    $('try').hidden = true;
    get('run').then(function (run) { RUN.data = run && run.steps ? run : null; if (RUN.data) renderRun('init'); else $('run').hidden = true; }, function () { RUN.data = null; $('run').hidden = true; });
  }
  /** The one flow in one tap: the radar's top token, asked for the chosen preset. */
  function tryToken(rd) {
    // This cycle's rows only; a token that passes the chosen preset first (text.js demoPick).
    return TXT.demoPick(rd.tokens, S.preset, rd.generatedAt ? Date.parse(rd.generatedAt) : Date.now(), CYCLE_MS);
  }
  function renderTry(rd) {
    var el = $('try');
    if (el) { el.hidden = true; return; } // retired: the recorded run (above) is the one-tap demo
    var pick = tryToken(rd);
    if (!pick.main) { el.hidden = true; return; }
    var q1 = 'Is ' + tokName(pick.main) + ' safe for the ' + NAMES[S.preset] + ' preset?';
    var steps = ['Radar found it on CoinGecko', 'Guardian explains the scores', 'decides for your preset', S.mode === 'live' ? 'writes a devnet receipt' : 'shows its devnet receipt'];
    el.innerHTML = '<h3>See Guardian work in one tap</h3><p class="muted small" style="margin:0 0 10px">' + esc(steps.join(' → ')) + '</p>' +
      '<div class="try-row"><button type="button" class="btn primary" data-q="' + esc(q1) + '">' + esc(q1) + '</button>' +
      (pick.danger && pick.danger.mint !== pick.main.mint ? '<button type="button" class="btn" data-q="' + esc('Why is ' + tokName(pick.danger) + ' dangerous?') + '">' + esc('Why is ' + tokName(pick.danger) + ' dangerous?') + '</button>' : '') + '</div>';
    el.hidden = false;
  }
  function heroHtml(bt) {
    if (!bt.chainOk) return '<h3>Caught early</h3><p class="muted small">Guardian\'s saved record did not check out, so no numbers are shown.</p>';
    // All-time under the locked rules (owner 2026-12-05), one row per token (earliest flag), newest first.
    var byMint = {};
    (bt.caughtEarly || []).forEach(function (r) {
      var g = byMint[r.mint];
      if (!g) { byMint[r.mint] = g = { symbol: r.symbol, mint: r.mint, ts: r.ts, lead: r.leadTimeMin, peakMultiple: r.peakMultiple, presets: [] }; }
      if (Date.parse(r.ts) < Date.parse(g.ts)) { g.ts = r.ts; g.lead = r.leadTimeMin; }
      if (isNum(r.peakMultiple) && (!isNum(g.peakMultiple) || r.peakMultiple > g.peakMultiple)) g.peakMultiple = r.peakMultiple;
      if (g.presets.indexOf(r.preset) < 0) g.presets.push(r.preset);
    });
    var rows = Object.keys(byMint).map(function (k) { return byMint[k]; }).sort(function (a, b) { return Date.parse(b.ts) - Date.parse(a.ts); });
    var since = bt.windowStart ? ' since ' + fmtDate(bt.windowStart) : '';
    if (rows.length === 0) {
      return '<h3>Caught early</h3><p class="muted small" style="margin:0">None yet' + esc(since) + '. Guardian has picked ' + bt.flagRows + ' tokens; one counts only if Guardian picked it before it doubled, with enough data to judge.</p>';
    }
    return '<h3>Caught early</h3><p class="muted small" style="margin:0 0 6px">' + rows.length + ' tokens Guardian picked before they doubled, since ' + esc(fmtDate(bt.windowStart)) + '</p>' +
      rows.slice(0, 5).map(function (g) {
        var extreme = isNum(g.peakMultiple) && g.peakMultiple > 100;
        return '<div class="erow"><div><b>' + esc(g.symbol) + '</b><small>picked ' + esc(fmtTime(g.ts)) + ' · ' + esc(g.presets.map(function (p) { return NAMES[p] || p; }).join(', ')) + '</small></div>' +
          '<div class="num">' + (isNum(g.lead) ? '<b>' + g.lead + ' min</b>' : '—') + '<small>before it rose 50%</small></div>' +
          '<div class="num"><b class="up">' + (isNum(g.peakMultiple) ? n1(g.peakMultiple) + '×' : '—') + '</b><small>' + (extreme ? 'highest it went · unusually big, double-check' : 'highest it went') + '</small></div></div>';
      }).join('');
  }
  function renderSugs(rd) {
    var top = null;
    if (rd) {
      var gen0 = rd.generatedAt ? Date.parse(rd.generatedAt) : Date.now();
      var c = rd.tokens.filter(function (t) { return !t.lowConfidence && isNum(t.trendingRank) && !t.nameUnverified && isFresh(t, gen0); }).sort(function (a, b) { return a.trendingRank - b.trendingRank; });
      top = c[0] || null;
    }
    var qs = ["What's trending on Solana right now?", 'Show ' + NAMES[S.preset] + ' picks'];
    if (top) qs.splice(1, 0, 'Is ' + tokName(top) + ' safe for the ' + NAMES[S.preset] + ' preset?');
    $('sugs').innerHTML = qs.map(function (q) { return '<button class="sug" type="button" data-q="' + esc(q) + '">' + esc(q) + '</button>'; }).join('');
  }
  function ask(question) {
    var q = String(question || '').trim();
    if (!q) return;
    if (S.view !== 'chat') show('chat');
    closeDrawer();
    var hero = $('hero');
    // The #1 trending card stays whole and on its own; answers go in the thread below it.
    if (RUN.io) { RUN.io.disconnect(); RUN.io = null; var ra = $('run-ans'); if (ra && ra.classList.contains('anim')) { var skp = ra.querySelector('.askip'); if (skp) skp.click(); } }
    if (hero) hero.hidden = true;
    if ($('scoreboard')) $('scoreboard').hidden = true;
    $('try').hidden = true;
    var th = $('thread');
    var u = document.createElement('div');
    u.className = 'msg-user';
    u.textContent = q;
    th.appendChild(u);
    var a = document.createElement('div');
    a.className = 'msg-ai';
    a.innerHTML = AI_HEAD + sk(2);
    th.appendChild(a);
    if ($('thread-h')) $('thread-h').hidden = false;
    // Show the start of the new answer (the question at the top) and keep the view still while it fills in.
    u.scrollIntoView({ block: 'start', behavior: reduceMotion() ? 'auto' : 'smooth' });
    var done = function (html) { a.innerHTML = AI_HEAD + html; fillRv(a); fillAi(a); fillInv(a); fillEntry(a); fillExit(a); animAnswer(a.querySelector('.ans')); };
    if (S.mode !== 'live') {
      snapshotAnswer(q).then(function (html) {
        var generic = html.indexOf('<!--generic-->') === 0;
        var aiOn = !!(S.bridge && S.bridge.chat);
        if (!(generic && aiOn)) done(html);
        // A live CoinGecko read of an unscored token is the whole answer; the AI has no numbers for it.
        if (!aiOn || html.indexOf('<!--live-->') === 0) return;
        bridgeChat(q).then(function (b) {
          var ai = '<div class="ai-text">' + md(b.answer) + '</div><p class="small muted">Written by ' + esc(b.model || 'AI') + ' just now from Guardian\'s numbers. The verdict comes from Guardian\'s rules, not the AI.</p>';
          if (generic) done(ai); else a.insertAdjacentHTML('beforeend', ai);
        }, function () {
          var note = '<p class="small muted">Live AI is busy right now, so this answer uses Guardian\'s saved data only.</p>';
          if (generic) done(html + note); else a.insertAdjacentHTML('beforeend', note);
        });
      }, function () { done('<p>The snapshot could not be read. Try again in a moment.</p>'); });
      return;
    }
    fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: q, timeZone: TZ }) })
      .then(function (r) { return r.json().then(function (b) { return { status: r.status, body: b }; }); })
      .then(function (res) {
        var b = res.body || {};
        if (b.error === 'CHAT_RATE_LIMITED') { done('<p>Too many questions this minute. Try again shortly.</p>'); return; }
        var text = b.answer || '';
        if (b.limitReached && text.indexOf('Answered from radar data') < 0) {
          text = "Today's AI chat limit is used up. Ask about a token by name, the trending list or a preset, and I'll answer from radar data.";
        }
        var card = b.decisionCard && b.decisionCard.verdict !== 'pending' ? decisionHtml(b.decisionCard) : '';
        get('radar').then(function (rd) {
          var t = findToken(q, rd.tokens || []);
          // Answer first: the verdict and its numbers, then the AI's explanation.
          done(t ? briefHtml(t, presetIn(q)) + '<div class="ai-text">' + md(text) + '</div>' + card : md(text) + card);
        }, function () { done(md(text) + card); });
      })
      .catch(function () { done('<p>Chat is busy, try again in a minute.</p>'); });
  }
  $('chat-form').addEventListener('submit', function (e) { e.preventDefault(); var i = $('q'); var v = i.value; i.value = ''; ask(v); });

  function decisionHtml(c) {
    var label = c.verdict === 'allow' ? 'Yes' : c.verdict === 'block' ? 'No' : 'Not enough data';
    var qd = c.quote;
    var impact = qd && isNum(qd.priceImpactPct) ? n1(qd.priceImpactPct) + '%' : '—';
    var proof = c.explorerUrl ? '<a href="' + esc(c.explorerUrl) + '" target="_blank" rel="noopener">View receipt ↗</a>' : 'Devnet receipt pending';
    return '<div class="decision"><div class="hd"><b>Would Guardian buy? · ' + esc(NAMES[c.preset] || 'Balanced') + '</b><span class="verdict ' + esc(c.verdict) + '">' + label + '</span></div>' +
      '<div class="small" style="color:var(--ink2)">' + esc(TXT.plainReason(c.reason || '')) + '</div>' +
      (c.notChecked && c.notChecked.length ? '<div class="small muted">Couldn\'t check: ' + esc(c.notChecked.join(', ')) + '</div>' : '') +
      '<div class="kv"><div><small>Test buy (Jupiter quote, no trade)</small>' + (qd ? (qd.inAmountLamports / 1e9).toFixed(2) + ' SOL' : '—') + '</div>' +
      '<div><small>Your buy would move the price</small>' + esc(impact) + ' <span class="muted small">max ' + esc(n1(c.priceImpactLimitPct)) + '%</span></div>' +
      '<div><small>Rules version</small>' + esc(c.configVersion || '—') + '</div></div>' +
      '<div class="ft"><span>Timestamped decision receipt · ' + esc(fmtTime(c.decidedAt)) + '</span><span>' + proof + '</span></div></div>';
  }

  /** A decision the live Guardian made earlier, as exported (shown in Snapshot mode, labelled as recorded). */
  function recordedDecisionHtml(d) {
    var reason = d.reasons && d.reasons.length ? d.reasons.join('; ') : (d.verdict === 'allow' ? 'Clears the setting, no danger found, and a buy would barely move the price.' : '');
    var age = TXT.decisionAge(d.decidedAt, Date.now(), 60);
    // An old receipt is history, not today's answer: the verdict line above leads.
    var lead = age.stale
      ? 'An older answer, ' + TXT.ageText(age.min) + '. Prices have moved since, so go by the answer above. Kept as a receipt:'
      : 'Guardian\'s latest saved answer for this token (' + TXT.ageText(age.min) + '):';
    return '<p class="small muted" style="margin:10px 0 0">' + esc(lead) + '</p>' +
      '<div class="' + (age.stale ? 'decision-old' : '') + '">' +
      decisionHtml({ verdict: d.verdict, preset: d.preset, reason: reason, quote: d.quote, priceImpactLimitPct: d.priceImpactLimitPct, configVersion: d.configVersion, decidedAt: d.decidedAt, explorerUrl: d.explorerUrl, notChecked: [] }) + '</div>';
  }

  /* Snapshot-mode chat: answers only from the exported files. */
  function findToken(q, tokens) {
    var words = q.toLowerCase().replace(/[^a-z0-9$…\s]/gi, ' ').split(/\s+/).filter(Boolean);
    var stop = { is: 1, the: 1, a: 1, for: 1, safe: 1, preset: 1, show: 1, what: 1, about: 1, it: 1, on: 1, balanced: 1, degen: 1, picks: 1, right: 1, now: 1 };
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      if (q.indexOf(t.mint) >= 0) return t;
    }
    for (var j = 0; j < tokens.length; j++) {
      var nm = String(tokName(tokens[j])).toLowerCase().replace(/^\$/, '');
      if (nm.length >= 2 && !stop[nm] && words.indexOf(nm) >= 0) return tokens[j];
    }
    return null;
  }
  /** The preset the question names, else the one picked in the header. */
  function presetIn(q) { return TXT.presetIn(q, S.preset); }

  /** One-line verdict, first thing in every token answer. */
  function verdictLine(t, preset) {
    var nm = tokName(t), P = NAMES[preset];
    var rv = TXT.rowVerdict(t, preset);
    var sc = TXT.scoreWords('Safety', t.safety, t.safetyConfidence) + ' · ' + TXT.scoreWords('Upside', t.opportunity, t.opportunityConfidence);
    var head = rv.word === 'Avoid' ? nm + ': Avoid. ' + rv.reason + '.'
      : rv.word === 'Not enough data' ? nm + ': ' + rv.word + '. ' + rv.reason + '.'
      : rv.word === 'Pass' ? nm + ': ' + P + ' preset: passes.'
      : nm + ': ' + P + ' preset: not yet' + (rv.gap ? ' (' + rv.gap + ')' : '') + '.';
    return { cls: rv.cls, text: head, scores: sc };
  }

  function srcTag(s) { return ' <span class="src">' + esc(s) + '</span>'; }
  function lineList(xs, cls) {
    return '<ul class="bl ' + cls + '">' + xs.map(function (l) { return '<li>' + esc(l.text) + srcTag(l.source) + '</li>'; }).join('') + '</ul>';
  }

  /**
   * The Guardian brief under a token answer: verdict first, strongest
   * red and green flags with sources, then about half of the token's
   * facts; "Show more" opens the rest in place (what would change it,
   * trending peers, what Guardian would watch after a buy).
   */
  /** The checks behind a radar token's answer, one line each, with the number each read gave. */
  function briefChecklist(t) {
    var i = t.info || {}, rs = t.safetyReasons || [], dg = t.dangers || [], m = t.market || {};
    var au = function (key, re, cg) { return dg.indexOf(key) >= 0 ? 'active' : rs.some(function (r) { return re.test(r); }) ? 'revoked' : cg === true ? 'active' : cg === false ? 'revoked' : '\u2014'; };
    var sc = function (name, v, c) { return isNum(c) && c < 50 ? name + ' \u2014' : name + ' ' + (isNum(v) ? Math.round(v) : '\u2014'); };
    return [
      ['Trending pools', isNum(t.trendingRank) ? '#' + t.trendingRank : 'Not trending'],
      ['Pool price and liquidity', 'Liquidity ' + usd(t.liquidityUsd)],
      ['Mint and freeze', 'Mint: ' + au('mintAuthorityActive', /^Mint authority revoked/, i.mintAuthority) + ' · Freeze: ' + au('freezeAuthorityActive', /^Freeze authority revoked/, i.freezeAuthority)],
      ['Holders', 'Top 10 ' + (isNum(t.top10Pct) ? n1(t.top10Pct) + '%' : '\u2014')],
      ['Buys vs sells, last hour', isNum(m.buysH1) && isNum(m.sellsH1) ? m.buysH1 + ' buys · ' + m.sellsH1 + ' sells' : '\u2014'],
      ['Guardian\'s scores', sc('Upside', t.opportunity, t.opportunityConfidence) + ' · ' + sc('Safety', t.safety, t.safetyConfidence)]
    ];
  }
  function briefHtml(t, preset, receiptTx) {
    var b = t.brief || { reds: [], greens: [], changes: [], peers: [], watch: [], details: [], notChecked: t.notChecked || [] };
    var v = verdictLine(t, preset);
    var rv = TXT.rowVerdict(t, preset);
    var chg = t.market ? t.market.chg24h : null;
    var h = '<div class="brief"><div class="ans' + (rv.word === 'Avoid' ? ' danger' : '') + '">' + chkHtml(briefChecklist(t), S.mode === 'live' ? 'Guardian\'s check' : 'Replaying Guardian\'s saved check') +
      '<div class="acard"><p class="verdict-line ' + v.cls + '">' + esc(v.text) + '</p><p class="small muted" style="margin:-4px 0 8px">' + esc(v.scores) + '</p>' +
      '<p style="margin:0 0 8px"><span class="vpill big ' + (VCLS[rv.word] || 'mid') + '">' + esc(rv.word) + '</span></p>' +
      '<div class="mboxes">' + boxHtml('24h %', pctTxt(chg), TXT.riskCue('chg24h', chg)) + boxHtml('Liquidity', usd(t.liquidityUsd), TXT.riskCue('liquidity', t.liquidityUsd)) +
      boxHtml('Holders', isNum(t.holders) ? Math.round(t.holders).toLocaleString('en-US') : '\u2014', '') + boxHtml('Age', fmtAge(t.ageHours), '') + '</div>' +
      pillsHtml(t) + '</div>' + receiptHtml(receiptTx) + '</div>' +
      entrySlot(t.mint) + aiSlot(t.mint);
    if (b.reds.length) h += '<h4>Why to be careful</h4>' + lineList(b.reds.slice(0, 3), 'red');
    if (b.greens.length) h += '<h4>What looks good</h4>' + lineList(b.greens.slice(0, 3), 'green');
    var half = Math.ceil(b.details.length / 2);
    var cell = function (d) { return '<div><small>' + esc(d.label) + '</small><b>' + esc(d.value) + '</b><em>' + esc(d.source) + '</em></div>'; };
    if (b.details.length) h += '<div class="facts">' + b.details.slice(0, half).map(cell).join('') + '</div>';
    var more = '';
    if (b.details.length > half) more += '<div class="facts">' + b.details.slice(half).map(cell).join('') + '</div>';
    if (b.reds.length > 3) more += '<h4>More to be careful about</h4>' + lineList(b.reds.slice(3), 'red');
    if (b.changes.length) more += '<h4>What would change the answer</h4><ul class="bl">' + b.changes.map(function (c) { return '<li>' + esc(c) + '</li>'; }).join('') + '</ul>';
    if (b.peers.length) more += '<h4>Next to today\'s trending tokens</h4><ul class="bl">' + b.peers.map(function (c) { return '<li>' + esc(c) + srcTag('GeckoTerminal') + '</li>'; }).join('') + '</ul>';
    if (b.watch.length) more += '<h4>If you buy, Guardian warns you when</h4><ul class="bl">' + b.watch.map(function (c) { return '<li>' + esc(c) + '</li>'; }).join('') + '</ul>';
    if (more) h += '<div class="more" hidden>' + more + '</div><button class="btn more-btn" type="button" data-more>Show more</button>';
    h += rvSlot(t.mint);
    if (b.notChecked.length) h += '<p class="small muted nc">Guardian couldn\'t check: ' + esc(b.notChecked.join(', ')) + '</p>';
    h += '<p class="small muted">Safety is a screening signal, not a guarantee. Data as of ' + esc(fmtTime(t.ts)) + ' · Data by CoinGecko API</p></div>';
    return h;
  }

  /* General crypto questions in snapshot mode: a short built-in glossary (no AI). */
  var GLOSSARY = [
    [/rug ?pull|\brug\b/i, 'A rug pull is when the people behind a token drain its liquidity or dump their supply, so the price collapses and holders cannot sell at a fair price. Guardian counts a rug as the price falling 80% or liquidity falling 70% within 6 hours of a flag.'],
    [/honeypot/i, 'A honeypot is a token you can buy but cannot sell, usually because of a hidden rule in the token. Guardian reads CoinGecko\'s honeypot flag; a flagged token is always blocked.'],
    [/mint authority/i, 'Mint authority is the right to create new tokens. If it is still active, the creator can print supply and dilute holders. Guardian reads it from the Solana chain; revoked is what you want.'],
    [/freeze authority/i, 'Freeze authority lets someone freeze a wallet\'s tokens so they cannot be moved or sold. Guardian reads it from the Solana chain; revoked is what you want.'],
    [/bonding curve|pump\.?fun|graduat/i, 'A bonding curve is the launchpad stage of a new token: the price follows a formula until enough is bought, then the token "graduates" to a normal DEX pool. Tokens still on the curve are riskier, so Guardian caps their Safety at 65.'],
    [/price impact|slippage/i, 'Price impact is how much your own buy moves the price. In a thin pool a small buy can cost several percent. Guardian checks it with a Jupiter quote (no trade) and allows at most 1% for Safe, 2% for Balanced and 5% for Degen.'],
    [/\blp\b|liquidity (lock|burn)|locked liquidity|burn/i, 'Liquidity is the pool of tokens and SOL that lets people trade. If the dev holds the LP tokens unlocked, they can pull the liquidity at any time; burned or locked LP removes that risk. Guardian reads it on chain.'],
    [/liquidity/i, 'Liquidity is the money in a token\'s trading pool. More liquidity means you can buy and sell with less price impact. Guardian treats under $10K as thin and under $50K as shallow.'],
    [/market cap|mcap|fdv/i, 'Market cap is price times circulating supply. For small tokens, compare it with liquidity: a market cap far above liquidity means a crowded exit if holders start selling.'],
    [/holder|whale|top ?10|concentrat/i, 'Holder concentration is how much of the supply the largest wallets hold. If the top 10 wallets hold most of it, a few sellers can crash the price. Guardian reads holders and the top-10 share from CoinGecko onchain.'],
    [/upside|opportunity/i, 'Upside is Guardian\'s 0 to 100 score for early momentum: holder growth, distinct buyers, rising volume and trades, buyers versus sellers, liquidity trend, age and trending rank. It is shown with a confidence for how much of it could be measured.'],
    [/safety|confidence/i, 'Safety is Guardian\'s 0 to 100 screening score: it starts at 100 and loses points for measured red flags, then is capped by how many checks ran, so it never reads as a guarantee. Confidence is the share of checks that ran; below 50, Guardian says "Not enough data".'],
    [/gt score|geckoterminal score|trust score/i, 'The GT score is GeckoTerminal\'s 0 to 100 trust score, built from pool, transactions, creation, info and holders. Guardian shows it for context next to its own checks.'],
    [/trending/i, null],
  ];
  function glossary(q) {
    for (var i = 0; i < GLOSSARY.length; i++) if (GLOSSARY[i][0].test(q)) return GLOSSARY[i][1];
    return null;
  }

  /* ---------- Real Volume (rules rv1) ----------
     How much of a token's latest trades look like wash trading, from the
     trades page the radar already reads (CoinGecko onchain). A slot is
     placed where it belongs and filled once real-volume.json is read. */
  /* ---------- AI explanation (ex1) ----------
     Two plain sentences per top token, written by the chat model in the
     collector from the facts Guardian shows (the site has no server to
     hold a key). The verdict stays Guardian's own rules, never the AI. */
  /* Entry timing (Strategy s1-v2) next to the preset line, so a token's
     "Buy now" there and its preset verdict here are never two bare words
     that seem to disagree: timing and preset are different checks. */
  function breakdownHtml(t) {
    var b = TXT.scoreBreakdown(t);
    if (!b.safety.length && !b.upside.length) return '';
    var pts = function (v) { return v === 0 ? '✓' : (v > 0 ? '+' : '−') + Math.abs(v).toFixed(Math.abs(v) < 10 && v % 1 ? 1 : 0); };
    var row = function (label, v, why) { return '<tr><td>' + esc(label) + (why ? ' <span class="muted">' + esc(why) + '</span>' : '') + '</td><td class="num">' + esc(v) + '</td></tr>'; };
    var h = '<details class="sbk"><summary>How the scores add up</summary>';
    if (b.safety.length || b.safetyCaps.length) {
      h += '<h4>Safety: starts at 100</h4><table class="sbk-t">' + b.safety.map(function (x) { return row(x.label, pts(x.pts)); }).join('') +
        b.safetyCaps.map(function (c) { return row(c, ''); }).join('') + row('Safety', b.safetyTotal === null ? '—' : String(b.safetyTotal)) + '</table>';
    }
    if (b.upside.length) {
      h += '<h4>Upside: weighted parts</h4><table class="sbk-t">' + b.upside.map(function (x) { return row(x.label, '+' + x.pts.toFixed(1), x.why); }).join('') +
        (b.fade ? row('Fading (volume, price or holders falling)', b.fade.toFixed(1)) : '') + row('Upside', b.upsideTotal === null ? '—' : b.upsideTotal.toFixed(1)) + '</table>';
    }
    return h + '<p class="srcline">Points come from Guardian\'s locked scoring rules on CoinGecko data. A part with no data is left out and lowers confidence, not the score.</p></details>';
  }
  function entrySlot(mint) { return '<div class="entry-slot" data-entry="' + esc(mint) + '"></div><div class="exit-slot" data-exit="' + esc(mint) + '"></div>'; }
  var EXIT_CLS = { NO_ROUTE: 'bad', THIN: 'warn', OK: 'good' };
  function exitHtml(r) {
    var sizes = (r.sizes || []).map(function (q) {
      var usd = '$' + Number(q.usd).toLocaleString('en-US');
      if (q.route === false) return usd + ': no route';
      if (q.route && isNum(q.receiveUsd)) return usd + ' → $' + Math.round(q.receiveUsd).toLocaleString('en-US') + (isNum(q.lossPct) && q.lossPct >= 1 ? ' (−' + Math.round(q.lossPct) + '%)' : '');
      return usd + ': not checked';
    }).join(' · ');
    var cap = TXT.exitCap(r.sizes);
    return '<div class="exitck ' + (EXIT_CLS[r.status] || '') + '"><p><b>Can you get out?</b> ' + esc(r.text) + '</p>' +
      (cap ? '<p><b>' + esc(cap) + '.</b></p>' : '') +
      (sizes ? '<p class="small">' + esc(sizes) + '</p>' : '') +
      '<p class="srcline">Sell quotes into SOL read ' + esc(ago(r.at)) + ': Jupiter quote only, nothing signed or sent. Test mode: shown beside the verdict, not part of it yet.</p></div>';
  }
  /** A filled slot inside a folded "Show details" box makes the box show. */
  function showMore(el) { var d = el && el.closest ? el.closest('details.rmore') : null; if (d && el.innerHTML) d.hidden = false; }
  function fillExit(root) {
    var slots = root ? root.querySelectorAll('[data-exit]') : [];
    if (!slots.length) return;
    get('exitcheck').then(function (d) {
      slots.forEach(function (el) {
        var r = d && d.tokens ? d.tokens[el.getAttribute('data-exit')] : null;
        if (!r || r.status === 'NOT_CHECKED') { el.innerHTML = ''; return; }
        el.innerHTML = exitHtml(r);
        showMore(el);
        var box = el.closest('.brief') || el.parentNode;
        var nc = box && box.querySelector('.nc');
        if (nc) {
          var k = nc.textContent.indexOf(': ');
          var left = nc.textContent.slice(k + 2).split(', ').filter(function (x) { return x !== 'honeypot flag'; });
          if (left.length) nc.textContent = nc.textContent.slice(0, k + 2) + left.join(', '); else nc.remove();
        }
      });
    }, function () {});
  }
  function entryFor(st, mint) {
    var eps = (st && st.tokens || []).filter(function (e) { return e.mint === mint && !e.replay && ST_WORD[e.state]; });
    eps.sort(function (a, b) { return String(b.flagAt).localeCompare(String(a.flagAt)); });
    return eps[0] || null;
  }
  function entryText(e) {
    var by = (e.presets || []).map(function (p) { return NAMES[p] || p; }).join(', ');
    return 'Entry timing: ' + (ST_WORD[e.state] || e.state) + (e.checkAt ? ' (re-checked ' + fmtTime(e.checkAt, { timeOnly: true }) + ')' : '') + (by ? ', after a ' + by + ' flag' : '') + '. Timing and the preset are separate checks.';
  }
  function fillEntry(root) {
    var slots = root ? root.querySelectorAll('[data-entry]') : [];
    if (!slots.length) return;
    get('strategy').then(function (st) {
      slots.forEach(function (el) {
        var e = entryFor(st, el.getAttribute('data-entry'));
        el.innerHTML = e ? '<p class="small entry-line">' + esc(entryText(e)) + '</p>' : '';
        showMore(el);
      });
    }, function () {});
  }
  function aiSlot(mint) { return '<div class="ai-slot" data-ai="' + esc(mint) + '"></div><div class="inv-slot" data-inv="' + esc(mint) + '"></div>'; }
  function fillAi(root) {
    var slots = root ? root.querySelectorAll('[data-ai]') : [];
    if (!slots.length) return;
    get('explain').then(function (d) {
      slots.forEach(function (el) {
        var e = d && d.tokens ? d.tokens[el.getAttribute('data-ai')] : null;
        el.innerHTML = e && e.text ? '<div class="aiex"><p>' + esc(e.text) + '</p><p class="srcline">Written by ' + esc(e.model || 'AI') + ' ' + esc(ago(e.at)) + ' from the facts on this page. The verdict comes from Guardian\'s rules, not the AI.</p></div>' : '';
        showMore(el);
      });
    }, function () {});
  }
  /* AI investigator inv1 (scripts/investigate.ts): AI picks extra checks, rules keep the verdict. */
  var INV_TOOL = { sell_quote: 'Honeypot check', top_traders: 'Top traders', real_volume: 'Wash trading', dev_history: 'Dev wallet' };
  function invHtml(r, model) {
    var checks = (r.checks || []).map(function (c) { return '<li><b>' + esc(INV_TOOL[c.tool] || 'Check') + ':</b> ' + esc(c.text) + '</li>'; }).join('');
    var by = r.reportBy === 'ai' ? 'Report written by ' + esc(model || 'AI') : 'AI was unavailable, so this is Guardian\'s template report';
    return '<div class="invx"><p class="invh">Guardian investigated ' + esc(ago(r.at)) + '</p><p>' + esc(r.report) + '</p>' +
      (checks ? '<details><summary>' + (r.checks.length) + ' checks it ran</summary><ul class="bl">' + checks + '</ul></details>' : '') +
      '<p class="srcline">' + esc(r.trigger) + '. ' + by + '. ' + esc(r.verdict) + ' Every step is logged and anchored on devnet.</p></div>';
  }
  function fillInv(root) {
    var slots = root ? root.querySelectorAll('[data-inv]') : [];
    if (!slots.length) return;
    get('agent').then(function (d) {
      var model = null;
      (d && d.steps || []).forEach(function (x) { if (x.model) model = x.model; });
      slots.forEach(function (el) {
        var r = d && d.reports ? d.reports[el.getAttribute('data-inv')] : null;
        el.innerHTML = r && r.report ? invHtml(r, model) : '';
        showMore(el);
      });
    }, function () {});
  }
  function rvSlot(mint) { return '<div class="rv-slot" data-rv="' + esc(mint) + '"></div>'; }
  function fillRv(root) {
    var slots = root ? root.querySelectorAll('[data-rv]') : [];
    if (!slots.length) return;
    get('real-volume').then(function (d) {
      slots.forEach(function (el) {
        var c = d && d.tokens ? d.tokens[el.getAttribute('data-rv')] : null;
        el.innerHTML = c ? rvHtml(c, d) : '';
      });
    }, function () {});
  }
  function rvHtml(c, d) {
    var cls = c.verdict === 'low' ? 'g' : c.verdict === 'high' ? 'r' : c.verdict === 'mid' ? 'a' : '';
    var h = '<div class="rv"><h4>Real volume <span class="pill ' + cls + '">' + esc(c.label) + '</span></h4>';
    var span = isNum(c.windowMinutes) ? (c.windowMinutes >= 90 ? n1(c.windowMinutes / 60) + ' h' : Math.round(c.windowMinutes) + ' min') : null;
    if (c.verdict === 'none') {
      h += '<p class="small">Only ' + int(c.tradeCount) + ' trades (' + usd(c.totalVolumeUsd) + ') on the latest page: too few to judge.</p>';
    } else {
      var realPct = c.totalVolumeUsd > 0 ? Math.max(0, Math.min(100, (c.realVolumeUsd / c.totalVolumeUsd) * 100)) : 0;
      h += '<p class="small"><b>' + usd(c.realVolumeUsd) + '</b> of ' + usd(c.totalVolumeUsd) + ' looks real across the last ' + int(c.tradeCount) + ' trades' + (span ? ' (' + span + ')' : '') + '. ' +
        (isNum(c.washSharePct) ? n1(c.washSharePct) + '% matches wash-trading patterns.' : '') + '</p>' +
        '<div class="rvbar" title="Real ' + n1(realPct) + '%"><em style="width:' + realPct.toFixed(1) + '%"></em></div>';
      var cell = function (label, value, src) { return '<div><small>' + esc(label) + '</small><b>' + esc(value) + '</b><em>' + esc(src) + '</em></div>'; };
      h += '<div class="facts">' +
        cell('Buy + sell in one tx', usd(c.byPattern.sameTxRoundTrip), 'rv1 pattern') +
        cell('Wallet round trips', usd(c.byPattern.walletRoundTrip), 'rv1 pattern') +
        cell('Dust padding', usd(c.byPattern.dustPadding), 'rv1 pattern') +
        cell('Wallets', int(c.wallets), 'trades page') +
        cell('Wallets on both sides', isNum(c.bothSidesWalletPct) ? n1(c.bothSidesWalletPct) + '%' : '—', 'trades page') +
        cell('CoinGecko flagged', isNum(c.anomalousSharePct) ? n1(c.anomalousSharePct) + '%' : 'not compared', 'include_anomalous') +
        '</div>';
    }
    h += srcLine('CoinGecko onchain pool trades (up to 300, last 24h) · rules ' + (d.rulesVersion || 'rv1') + (d.lockTx ? ' (locked on devnet)' : ''), c.fetchedAt) + '</div>';
    return h;
  }

  /* ---------- Scoreboard (rules sb2) on the landing ----------
     $100 in every token Guardian looked at, 6 hours later: what it
     allowed (both confidences 50+), what it only flagged with Not enough
     data, what it refused, and three baselines. Honest when small.
     An sb1 export (no notEnough group) still renders as before. */
  function money(v) { return isNum(v) ? (v < 0 ? '−$' : '+$') + Math.abs(Math.round(v)).toLocaleString('en-US') : '—'; }
  function meanTxt(g) {
    if (!g || !g.done) return '—';
    return pctTxt(g.meanReturnPct) + (isNum(g.meanCi.lo) ? ' <small class="muted">(' + pctTxt(g.meanCi.lo) + ' to ' + pctTxt(g.meanCi.hi) + ')</small>' : '');
  }
  function rugTxt(g) { return g && g.rugs && g.rugs.n ? g.rugs.k + ' of ' + g.rugs.n : '—'; }
  function sbRow(name, note, g, net) {
    return '<tr><td><b>' + esc(name) + '</b><small>' + esc(note) + '</small></td><td class="num">' + (g ? int(g.done) : '—') + '</td><td class="num">' + meanTxt(g) + '</td>' +
      '<td class="num ' + (isNum(net) ? (net >= 0 ? 'up' : 'down') : '') + '">' + money(net) + '</td><td class="num">' + rugTxt(g) + '</td></tr>';
  }
  /** One "at flag → now" card: the scores Guardian saw, the 6h result, the latest close. */
  function flagCardHtml(c) {
    var w = TXT.flagCardText(c);
    return '<div class="fcard"><div class="fc-top"><b>' + esc(c.symbol || shortMint(c.mint)) + '</b><span class="vline ' + w.cls + '"><b>' + esc(w.group) + '</b></span><small>flagged ' + esc(fmtTime(c.ts)) + '</small></div>' +
      '<div class="fc-kv"><div><small>At flag</small>' + esc(w.atFlag) + '</div>' +
      '<div><small>6 hours later</small><span class="' + w.sixHCls + '">' + esc(w.sixH) + '</span></div>' +
      '<div><small>' + esc(w.nowLabel) + (w.nowAt ? ' (' + esc(fmtTime(w.nowAt)) + ')' : '') + '</small><span class="' + w.nowCls + '">' + esc(w.now) + '</span></div></div></div>';
  }
  /**
   * The compact Scoreboard near the top of Chat: raw rug counts out of N
   * per group, N always stated, no win rate or money headline while
   * fewer than 30 of Guardian's own picks have finished.
   */
  function sbMiniRow(name, g) {
    var n = g && g.rugs && isNum(g.rugs.n) ? g.rugs.n : g && isNum(g.done) ? g.done : 0;
    var k = g && g.rugs && isNum(g.rugs.k) ? g.rugs.k : null;
    return '<div class="sbm-row"><span>' + esc(name) + '</span><b class="num">' + (n ? (k === null ? '—' : int(k)) + ' of ' + int(n) : 'none yet') + '</b></div>';
  }
  function renderSbMini(p, hz, sb, min) {
    var el = $('sb-mini');
    if (!el) return;
    var P = NAMES[p.preset] || p.preset;
    var early = p.allowed.done < min;
    el.innerHTML = '<h3>Does Guardian help? <small class="muted">rugs within 6 hours of being seen</small></h3>' +
      '<div class="sbm">' + sbMiniRow('Guardian said yes (' + P + ')', p.allowed) +
      (p.notEnough ? sbMiniRow('Not enough data, so no yes', p.notEnough) : '') +
      sbMiniRow('Guardian said no', p.refused) +
      sbMiniRow('Buy everything it checked', hz.buyAll) +
      sbMiniRow('CoinGecko trending', hz.trending) + '</div>' +
      '<p class="small ' + (early ? 'muted' : '') + '">' + (early ? 'Too early to tell: ' + int(p.allowed.done) + ' of the ' + min + ' finished picks needed. Counts only, no win rate yet.' : 'Full numbers below in the Scoreboard.') +
      (sb.lockedAt ? ' Rules locked on devnet before counting.' : '') + '</p>' +
      '<button type="button" class="linkbtn" id="sb-more">See the full Scoreboard</button>';
    el.hidden = false;
    $('sb-more').addEventListener('click', function () { var f = $('scoreboard'); if (f) f.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
  }
  /* What Guardian did in the last 24 hours (act1), counted from its own logs. */
  function renderActivity() {
    var el = $('act24');
    if (!el) return;
    get('activity').then(function (a) {
      if (!a || a.version !== 'act1') { el.hidden = true; return; }
      var box = function (n, label) { return '<div class="a24"><b class="num">' + int(n) + '</b><small>' + esc(label) + '</small></div>'; };
      el.innerHTML = '<h3>What Guardian did in the last 24 hours</h3><div class="a24s">' +
        box(a.pools, 'pools read') + box(a.tokens, 'tokens scored') + box(a.flagged, 'tokens flagged') + box(a.blocked, 'tokens blocked') +
        box(a.anchors, 'devnet receipts') + box(a.alerts, 'Watch alerts') + '</div>' +
        '<p class="srcline">' + int(a.cycles) + ' radar cycles' + (a.failedCycles ? ', ' + int(a.failedCycles) + ' failed and logged' : '') + ' · counted from Guardian\'s own logs ' + esc(ago(a.to)) + ' · Data by CoinGecko API</p>';
      el.hidden = false;
    }, function () { el.hidden = true; });
  }
  function renderScoreboard() {
    var el = $('scoreboard');
    if (!el) return;
    get('scoreboard').then(function (d) {
      var sb = d && d.scoreboard;
      var hz = sb && sb.horizons ? sb.horizons['6'] : null;
      if (!hz) { el.hidden = true; return; }
      var p = hz.presets.filter(function (x) { return x.preset === S.preset; })[0] || hz.presets[0];
      if (!p) { el.hidden = true; return; }
      var min = 30;
      var verdict;
      if (p.allowed.done < min) verdict = 'Too early to tell: ' + p.allowed.done + ' of the ' + min + ' test trades needed have finished (' + (NAMES[p.preset] || p.preset) + ').';
      else verdict = { better: 'Guardian\'s picks did better than buying everything it checked, by more than luck explains.', worse: 'Guardian\'s picks did worse than buying everything it checked.', 'no-clear-difference': 'No clear difference yet from buying everything it checked.' }[p.vsBuyAll] || '';
      var refusedNote = isNum(p.lossAvoidedUsd) && p.lossAvoidedUsd < 0 ? 'kept you out of ' + money(p.lossAvoidedUsd).replace('−', '') + ' in losses' : 'checked, never picked in a day';
      var rnd = p.random && p.random.draws ? { done: p.random.size, meanReturnPct: null, meanCi: {}, rugs: null } : null;
      var split = !!(p.notEnough && p.anyFlag);
      var tbl = '<div class="sbt-wrap"><table class="sbt"><thead><tr><th></th><th class="num">Tokens</th><th class="num">Avg per $100</th><th class="num">Net</th><th class="num">Rugs</th></tr></thead><tbody>' +
        sbRow('Guardian said yes', NAMES[p.preset] + (split ? ', with enough data' : ''), p.allowed, p.allowed.netUsd) +
        (split ? sbRow('Not enough data', 'picked on thin data, so Guardian did not say yes', p.notEnough, p.notEnough.netUsd) : '') +
        sbRow('Guardian said no', refusedNote, p.refused, p.refused.netUsd) +
        sbRow('Buy everything checked', 'every token Guardian checked', hz.buyAll, hz.buyAll.netUsd) +
        sbRow('Random picks', p.random && p.random.draws ? 'typical of 1,000 random tries, from ' + money(p.random.lowNetUsd) + ' to ' + money(p.random.highNetUsd) : 'not enough tokens yet', rnd, p.random ? p.random.medianNetUsd : null) +
        sbRow('CoinGecko trending', 'every trending token, when first seen', hz.trending, hz.trending.netUsd) +
        '</tbody></table></div>';
      var rv = hz.realVolumeTest;
      var rvLine = rv && rv.mostlyFake.done + rv.mostlyReal.done > 0
        ? '<p class="small">Fake-volume check: ' + rugTxt(rv.mostlyFake) + ' rugged when most trading looked fake, vs ' + rugTxt(rv.mostlyReal) + ' when it looked real' + (rv.rugVerdict === 'too-early' ? ' (too early to tell).' : rv.rugVerdict === 'worse' ? ' (fake volume rugs more, by more than luck explains).' : '.') + '</p>'
        : '';
      var sb1Line = split && p.anyFlag.done > 0
        ? '<p class="small muted">Counting both groups as yes (the first scoreboard rules): ' + int(p.anyFlag.done) + ' tokens, ' + (isNum(p.anyFlag.meanReturnPct) ? pctTxt(p.anyFlag.meanReturnPct) + ' per $100, ' : '') + 'net ' + money(p.anyFlag.netUsd) + '.</p>'
        : '';
      var cards = split && p.cards && p.cards.length ? '<h4 class="fc-h">Each pick: price when picked, 6 hours later, and now</h4>' + p.cards.map(flagCardHtml).join('') : '';
      var lock = sb.lockedAt ? '<span title="Rules ' + esc(sb.rulesVersion) + '">Rules locked on devnet ' + esc(fmtTime(sb.lockedAt)) + '</span>' + (sb.lockTx ? ' · <a href="https://explorer.solana.com/tx/' + encodeURIComponent(sb.lockTx) + '?cluster=devnet" target="_blank" rel="noopener">receipt ↗</a>' : '') : 'Rules not yet locked on devnet';
      var live = p.split && p.split.live ? ' · ' + p.split.live.done + ' finished since the lock' : '';
      renderSbMini(p, hz, sb, min);
      el.innerHTML = '<h3>Scoreboard</h3><p class="muted small" style="margin:0 0 6px">If you had put $100 into each token when Guardian saw it and sold 6 hours later, 3% trading costs included:</p>' +
        '<p class="verdict-line ' + (p.allowed.done < min ? 'unknown' : p.vsBuyAll === 'better' ? 'allow' : p.vsBuyAll === 'worse' ? 'block' : '') + '">' + esc(verdict) + '</p>' + tbl + sb1Line + rvLine + cards +
        '<p class="srcline">' + lock + live + ' · updated ' + esc(ago(sb.generatedAt)) + ' · prices: CoinGecko 15-minute candles · Data by CoinGecko API</p>' +
        '<div id="signal-card"></div>';
      el.hidden = false;
      renderSignalCard();
    }, function () { el.hidden = true; });
  }

  /* Danger-signal report card sc1: rug rate with vs without each signal, Wilson 95% interval. */
  function renderSignalCard() {
    var el = $('signal-card');
    if (!el) return;
    get('signals').then(function (d) {
      if (!d || !d.rows || !d.rows.length) return;
      var rate = function (r) { return r.n ? r.k + ' of ' + r.n + (isNum(r.pct) ? ' (' + n1(r.pct) + '%, ' + n1(r.lo) + '–' + n1(r.hi) + '%)' : '') : '—'; };
      var word = { riskier: 'Rugs more', safer: 'Rugs less', 'no-clear-difference': 'No clear difference' };
      var rows = d.rows.map(function (r) {
        var st = r.status === 'collecting' ? 'Collecting data (' + (r.with.n + r.without.n) + ' measured)' : word[r.status];
        return '<tr><td>' + esc(r.label) + '</td><td class="num">' + esc(rate(r.with)) + '</td><td class="num">' + esc(rate(r.without)) + '</td><td class="' + (r.status === 'riskier' ? 'down' : '') + '">' + esc(st) + '</td></tr>';
      }).join('');
      var props = d.rows.filter(function (r) { return r.proposal; }).map(function (r) { return '<li>' + esc(r.proposal) + '</li>'; }).join('');
      el.innerHTML = '<h4 class="fc-h">Do the danger signals work?</h4><p class="small muted">Rugged = ' + esc(d.rugLine) + ', among every token Guardian checked. A verdict needs ' + int(d.minN) + ' tokens on each side.</p>' +
        '<div class="sbt-wrap"><table class="sbt"><thead><tr><th>Signal</th><th class="num">Rugged with it</th><th class="num">Rugged without it</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
        (props ? '<ul class="plain small">' + props + '</ul>' : '') +
        '<p class="srcline">Report only: it never changes a verdict. A new rule needs a new rules version, a changelog and a devnet lock. Updated ' + esc(ago(d.generatedAt)) + '.</p>';
    }, function () {});
  }

  /** A token Guardian has not scored: live CoinGecko numbers through the bridge, no verdict (Not enough data). */
  /** A short token name in the question (1-2 words once filler is dropped), else null. */
  function nameIn(q) {
    var stop = { is: 1, the: 1, a: 1, an: 1, for: 1, safe: 1, check: 1, about: 1, what: 1, whats: 1, how: 1, token: 1, coin: 1, price: 1, of: 1, it: 1, this: 1, should: 1, i: 1, buy: 1, sell: 1, exit: 1, me: 1, tell: 1, on: 1, now: 1, today: 1, any: 1, risk: 1, risky: 1, can: 1, you: 1, please: 1, and: 1, ok: 1, good: 1, bad: 1, legit: 1, scam: 1, rug: 1 };
    var w = q.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(function (x) { return x && !stop[x]; });
    if (w.length < 1 || w.length > 2) return null;
    var n = w.join(' ');
    return n.length >= 2 && n.length <= 32 ? n : null;
  }
  /** Find a Solana token by name with CoinGecko's pool search, then read it live. */
  function nameLookup(nm, liveFoot, foot) {
    return bridgeCg('/onchain/search/pools?network=solana&query=' + encodeURIComponent(nm)).then(function (r) {
      var key = nm.replace(/\s+/g, '');
      var pools = ((r && r.data) || []).filter(function (p) {
        var base = String((p.attributes && p.attributes.name) || '').split(' / ')[0].toLowerCase().replace(/[^a-z0-9]/g, '');
        return base === key && p.relationships && p.relationships.base_token && p.relationships.base_token.data;
      });
      if (!pools.length) return '<!--generic-->' + md('Guardian found no Solana token named "' + nm + '" on CoinGecko. Paste its contract address and I\'ll check it.' + foot);
      var mint = String(pools[0].relationships.base_token.data.id).replace(/^solana_/, '');
      var mints = {};
      pools.forEach(function (p) { mints[p.relationships.base_token.data.id] = 1; });
      var others = Object.keys(mints).length - 1;
      var head = '**' + String(pools[0].attributes.name).split(' / ')[0] + '** · ' + mint.slice(0, 4) + '…: Guardian hasn\'t checked this token yet, so here is a live CoinGecko read of the top Solana match.' +
        (others > 0 ? ' ' + others + ' other token' + (others > 1 ? 's use' : ' uses') + ' this name too, so paste the contract address to check a specific one.' : '');
      return liveTokenHtml(mint).then(function (h) { return '<!--live-->' + md(head) + h + md(liveFoot); });
    }).catch(function () { return '<!--generic-->' + md('Guardian couldn\'t search CoinGecko for "' + nm + '" just now. Paste its contract address or try again in a minute.' + foot); });
  }
  function liveTokenHtml(mint) {
    var enc = encodeURIComponent(mint);
    return Promise.all([
      bridgeCg('/onchain/networks/solana/tokens/' + enc + '?include=top_pools').catch(function () { return null; }),
      bridgeCg('/onchain/networks/solana/tokens/' + enc + '/info').catch(function () { return null; })
    ]).then(function (r) {
      var tok = r[0], info = r[1];
      if (!tok && !info) throw new Error('no data');
      var a = (tok && tok.data && tok.data.attributes) || {}, ia = (info && info.data && info.data.attributes) || {};
      var pool = ((tok && tok.included) || []).filter(function (x) { return x && x.type === 'pool'; })[0];
      var pa = (pool && pool.attributes) || {};
      var f = function (x) { return x === null || x === undefined || x === '' ? null : Number(x); };
      var hd = ia.holders || {}, dist = hd.distribution_percentage || {};
      var top10 = f(dist.top_10);
      var auth = function (x) { return x === 'no' ? 'revoked' : x === 'yes' ? 'not revoked' : '—'; };
      var chg = f(pa.price_change_percentage && pa.price_change_percentage.h24);
      var nm = a.symbol || ia.symbol || shortMint(mint);
      return '<div class="brief"><p class="verdict-line unknown">' + esc(nm) + ': Not enough data. Guardian hasn\'t scored this token yet, so it gives no verdict.</p>' +
        '<p><span class="vpill">Not enough data</span></p>' +
        '<div class="mboxes">' + boxHtml('Liquidity', usd(f(a.total_reserve_in_usd)), TXT.riskCue('liquidity', f(a.total_reserve_in_usd))) + boxHtml('MC', usd(f(a.market_cap_usd) || f(a.fdv_usd)), '') +
        boxHtml('24h %', pctTxt(chg), TXT.riskCue('chg24h', chg)) + boxHtml('Holders', isNum(f(hd.count)) ? Math.round(f(hd.count)).toLocaleString('en-US') : '\u2014', '') + '</div>' +
        '<div class="pills"><span class="pill' + (isNum(top10) && top10 > 30 ? ' bad' : '') + '">Top 10 <b>' + (isNum(top10) ? esc(n1(top10)) + '%' : '\u2014') + '</b></span></div>' +
        '<p class="small">Mint: ' + esc(auth(ia.mint_authority)) + ' · Freeze: ' + esc(auth(ia.freeze_authority)) + '</p>' +
        '<p class="small muted">Live CoinGecko numbers for ' + esc(shortMint(mint)) + ', read just now. Guardian scores a token when it reaches its radar, usually within 15 minutes of trending. Data by CoinGecko API</p></div>';
    });
  }
  function snapshotAnswer(q) {
    return get('radar').then(function (rd) {
      var tokens = rd.tokens;
      var foot = '\nAnswered from Guardian\'s saved data, checked every 15 minutes.\nSimulation only · not financial advice · Data by CoinGecko API';
      var t = findToken(q, tokens);
      if (t) {
        return get('decisions').catch(function () { return { decisions: [] }; }).then(function (dd) {
          var want = presetIn(q);
          var mine = (dd.decisions || []).filter(function (d) { return d.mint === t.mint; });
          // Only a decision for the preset asked about, newest first (never another preset's card).
          var rec = mine.filter(function (d) { return d.preset === want; }).sort(function (a, b) { return String(b.decidedAt).localeCompare(String(a.decidedAt)); })[0] || null;
          var fresh = rec && rec.explorerUrl && !TXT.decisionAge(rec.decidedAt, Date.now(), 60).stale ? rec.explorerUrl : null;
          return briefHtml(t, want, fresh) + (rec ? recordedDecisionHtml(rec) : '') + md(foot);
        });
      }
      var lists = rd.trending || {}, hit = null, win = '';
      ['m5', 'h1', 'h6'].forEach(function (k) { (lists[k] ? lists[k].items : []).forEach(function (it) { if (!hit && q.indexOf(it.mint) >= 0) { hit = it; win = k; } }); });
      if (hit) {
        return md('**' + hit.name + '**: Guardian hasn\'t checked this token yet. It is #' + hit.rank + ' on GeckoTerminal\'s ' + ({ m5: '5-minute', h1: '1-hour', h6: '6-hour' })[win] + ' trending list.\n\n' +
          '- **Price:** ' + usd(hit.priceUsd) + ' (1h ' + (isNum(hit.chg1h) ? sgnPct(hit.chg1h) : '—') + ', 24h ' + (isNum(hit.chg24h) ? sgnPct(hit.chg24h) : '—') + ')\n' +
          '- **Liquidity:** ' + usd(hit.reserveUsd) + '\n- **Volume 24h:** ' + usd(hit.volumeH24Usd) + '\n\n' +
          'Not checked yet: who can print or freeze coins, holders, pool lock, honeypot. Guardian gives no answer until it checks it, usually within 15 minutes.' + foot);
      }
      var ca = q.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
      var liveFoot = '\nSimulation only · not financial advice · Data by CoinGecko API';
      if (ca && S.bridge && S.bridge.coingecko) return liveTokenHtml(ca[0]).then(function (h) { return '<!--live-->' + h + md(liveFoot); }, function () { return md('Guardian hasn\'t checked this token yet, and the live CoinGecko read did not answer just now. Try again in a minute.' + foot); });
      var preset = TXT.presetIn(q, null);
      var list = null, title = '';
      if (/trending/i.test(q)) {
        var gen1 = rd.generatedAt ? Date.parse(rd.generatedAt) : Date.now();
        list = tokens.filter(function (x) { return isNum(x.trendingRank) && isFresh(x, gen1); }).sort(function (a, b) { return a.trendingRank - b.trendingRank; });
        title = 'Trending on CoinGecko at ' + fmtTime(rd.generatedAt);
      } else if (preset) {
        list = tokens.filter(function (x) { return !x.lowConfidence && x.presets && x.presets[preset] && x.presets[preset].verdict === 'pass'; });
        title = 'Tokens that clear ' + NAMES[preset] + ' at ' + fmtTime(rd.generatedAt);
      }
      if (list) {
        if (list.length === 0) return md('No token in this snapshot. ' + foot);
        var rows = list.slice(0, 8).map(function (x) {
          return '| ' + tokName(x).replace(/\|/g, '/') + ' | ' + TXT.scoreWords('Safety', x.safety, x.safetyConfidence).replace(/^Safety:? /, '') + ' | ' + TXT.scoreWords('Upside', x.opportunity, x.opportunityConfidence).replace(/^Upside:? /, '') + ' |' + (x.lowConfidence ? ' Not enough data |' : ' |');
        });
        return md('**' + title + '**\n\n| Token | Safety | Upside | |\n|---|---|---|---|\n' + rows.join('\n') + '\n' + foot);
      }
      var g = glossary(q);
      var nm = !g && S.bridge && S.bridge.coingecko ? nameIn(q) : null;
      if (nm) return nameLookup(nm, liveFoot, foot);
      // A glossary answer is the fallback; with live AI on, the AI's answer replaces it (one answer, not two).
      if (g) return '<!--generic-->' + md(g + '\n\nAsk about any token on the radar by name or contract address and I\'ll check it.');
      return '<!--generic-->' + md('Ask about a token by name or contract address, what is trending, a setting (Safe, Balanced, Degen), or a word like rug pull, honeypot, mint authority or price impact.');
    });
  }

  /* ---------- radar ---------- */
  function loadRadar() {
    if (!S.cache.radar) $('radar-body').innerHTML = '<span class="sk h40"></span>' + sk(4);
    Promise.all([get('radar'), get('backtest').catch(function () { return null; }), get('prices').catch(function () { return { prices: {} }; }), get('discovery').catch(function () { return null; })]).then(function (p) {
      S.radar = p[0]; S.prices = p[2].prices || {}; S.disc = p[3];
      var rd = p[0], bt = p[1];
      $('radar-sub').textContent = rd.generatedAt ? 'Today\'s trending Solana tokens, each one checked by Guardian. Scored ' + fmtTime(rd.generatedAt) + '.' : 'No radar snapshot yet.';
      var refused = bt && bt.chainOk ? (bt.lowConfidenceDegenRugs || []).length : null;
      $('radar-stats').innerHTML =
        stat('Tokens tracked', rd.counts.tracked, 'today (UTC)') +
        stat('Flagged', rd.counts.runners, 'passed a preset today') +
        stat('Blocked', rd.counts.blocks, 'measured danger today') +
        stat('Rugs held back', refused === null ? '—' : refused, 'flagged under 50% confidence, later rugged; Guardian answered Not enough data, not Pass');
      renderRadar();
    }, function () { $('radar-body').innerHTML = errBox('Could not load the radar. Try again in a moment.'); });
  }
  /** Replay label: a radar flag under 50% confidence was never an Allow (d1-v2 answers Not enough data). */
  function replayLabel(f) { return TXT.replayLabel(f); }
  function stat(label, v, note) { return '<div class="stat"><small>' + esc(label) + '</small><b>' + esc(v) + '</b><em>' + esc(note) + '</em></div>'; }
  function change(mint, hours) {
    var s = S.prices && S.prices[mint];
    if (!s || s.length < 2) return null;
    var b = s[s.length - 1], a = null;
    if (hours) {
      var cut = b[0] - hours * 3600000;
      for (var i = 0; i < s.length - 1; i++) { if (s[i][0] <= cut) a = s[i]; else break; }
      // The series must reach back at least most of the window.
      if (!a && s[0][0] <= cut + hours * 3600000 * 0.2) a = s[0];
      if (!a) return null;
    } else a = s[0];
    if (!(a[1] > 0)) return null;
    return { pct: (b[1] / a[1] - 1) * 100, hours: (b[0] - a[0]) / 3600000 };
  }
  function chgHtml(c, full) {
    if (!c) return '<span class="muted">—</span>';
    // An extreme pump is a warning sign, not good news: red with a mark.
    var hot = TXT.riskCue('chg24h', c.pct) === 'risk' && c.pct > 0;
    var cls = hot ? 'down' : c.pct >= 0 ? 'up' : 'down';
    return '<span class="' + cls + '"' + (hot ? ' title="Extreme move: easy to dump"' : '') + '>' + (c.pct > 0 ? '+' : c.pct < 0 ? '−' : '') + n1(Math.abs(c.pct)) + '%' + (hot ? ' \u26A0' : '') + '</span>' + (full && c.hours < full * 0.8 ? '<small class="muted"> ' + Math.max(1, Math.round(c.hours)) + 'h</small>' : '');
  }
  // CoinGecko's own % change on the token's primary pool, when the
  // snapshot carries it (full window by definition).
  function cgChange(t, k) {
    var m = t && t.market;
    return m && isNum(m[k]) ? { pct: m[k], hours: k === 'chg1h' ? 1 : 24 } : null;
  }
  function int(x) { return isNum(x) ? Math.round(x).toLocaleString('en-US') : '—'; }
  // CoinGecko check in the token drawer: shown for context; the locked
  function scoreHtml(s, c, danger) {
    if (!isNum(s)) return '<span class="muted">n/a</span>';
    // Below 50 confidence the number is not shown: a 100 built on
    // three of seven checks reads as "safe" when it is only "unknown".
    if (isNum(c) && c < 50) return '<span class="score" title="Too few checks could run to give a score"><b class="muted nd">Not enough data</b><small>' + Math.round(c) + '% checked</small></span>';
    var cls = danger ? 'down' : '';
    return '<span class="score"><b class="' + cls + '">' + Math.round(s) + '</b><small>' + (isNum(c) ? Math.round(c) + '% checked' : 'checks ?') + '</small></span>';
  }
  function dots(t) {
    if (t.lowConfidence) return '<span class="pill">Not enough data</span>';
    if (!t.presets) return '';
    return '<span class="dots">' + PRESETS.map(function (p) {
      var v = t.presets[p] || {};
      var cls = v.verdict === 'pass' ? 'pass' : v.verdict === 'fail' ? 'fail' : '';
      return '<span class="dot ' + cls + '" title="' + esc(NAMES[p] + ': ' + (v.verdict === 'pass' ? 'passes' : v.verdict === 'fail' ? 'fails · ' + v.reason : 'not enough data')) + '">' + NAMES[p].charAt(0) + '</span>';
    }).join('') + '</span>';
  }
  // A row belongs to the latest cycle when it was scored within 10
  // minutes of the newest row (one cycle writes all rows together).
  var CYCLE_MS = 10 * 60000;
  var NEW_RECENT_H = 3;
  function isFresh(t, gen) { return gen - Date.parse(t.ts) <= CYCLE_MS; }
  function ageNow(t) { return isNum(t.ageHours) ? t.ageHours + Math.max(0, (Date.now() - Date.parse(t.ts)) / 3600000) : null; }
  function liqHtml(t) {
    if (isNum(t.liquidityUsd)) return usd(t.liquidityUsd);
    if (t.phase === 'bonding-curve' && isNum(t.graduationPct)) return '<span class="muted" title="Still on the launchpad bonding curve; no pool liquidity yet">Curve ' + Math.round(t.graduationPct) + '%</span>';
    return '<span class="muted">—</span>';
  }
  /* ---------- Watch (owner 2026-12-05: Radar gets a Watch button; the list lives in Wallet) ----------
     The watch list is kept in this browser under WATCH_KEY. wallet.js (Guardian Watch) reads it and
     owns the Wallet screen and alerts; when it is loaded, its watchToken/unwatchToken/isWatched are used. */
  var WATCH_KEY = 'guardian.watch.v1';
  function watchList() {
    try { var v = JSON.parse(localStorage.getItem(WATCH_KEY) || '[]'); return Array.isArray(v) ? v.filter(function (x) { return x && typeof x.mint === 'string'; }) : []; } catch (e) { return []; }
  }
  function gw() { var G = window.GuardianWallet; return G && typeof G.watchToken === 'function' && typeof G.isWatched === 'function' ? G : null; }
  function isWatched(mint) { var G = gw(); return G ? !!G.isWatched(mint) : watchList().some(function (x) { return x.mint === mint; }); }
  function watchBtn(mint, big) {
    var on = isWatched(mint);
    return '<button type="button" class="' + (big ? 'btn' : 'wbtn') + (on ? ' on' : '') + '" data-watch="' + esc(mint) + '" aria-pressed="' + on + '">' + (on ? 'Watching' : 'Watch') + '</button>';
  }
  function watchItem(mint) {
    var t = S.radar && S.radar.tokens.filter(function (x) { return x.mint === mint; })[0];
    var tw = null;
    if (!t && S.radar && S.radar.trending) {
      ['m5', 'h1', 'h6'].forEach(function (w) { var l = S.radar.trending[w]; if (!tw && l) tw = l.items.filter(function (x) { return x.mint === mint; })[0] || null; });
    }
    var src = t || tw || {};
    return { mint: mint, pool: (t && t.primaryPool) || (tw && tw.pool) || null, symbol: t ? tokName(t) : tw ? tw.name : shortMint(mint),
      preset: S.preset, entryPrice: isNum(src.priceUsd) ? src.priceUsd : null, sizeUsd: null, addedAt: new Date().toISOString() };
  }
  function toggleWatch(mint) {
    var on = isWatched(mint);
    var G = gw(), note = '';
    if (G) {
      if (on) { if (typeof G.unwatchToken === 'function') G.unwatchToken(mint); }
      else {
        var it = watchItem(mint);
        var t = S.radar && S.radar.tokens.filter(function (x) { return x.mint === mint; })[0];
        var r = G.watchToken(mint, { symbol: it.symbol, priceUsd: it.entryPrice, liquidityUsd: t && isNum(t.liquidityUsd) ? t.liquidityUsd : null, sizeUsd: null }) || {};
        if (r.ok === false) note = r.reason ? String(r.reason) : 'Could not add';
      }
    } else {
      var l = watchList().filter(function (x) { return x.mint !== mint; });
      if (!on) l.unshift(watchItem(mint));
      try { localStorage.setItem(WATCH_KEY, JSON.stringify(l.slice(0, 20))); } catch (e) { /* storage off: nothing kept */ }
      try { window.dispatchEvent(new CustomEvent('guardian:watch', { detail: { mint: mint, on: !on } })); } catch (e) { /* old browser */ }
    }
    var now = isWatched(mint);
    document.querySelectorAll('[data-watch]').forEach(function (b) {
      if (b.getAttribute('data-watch') !== mint) return;
      b.classList.toggle('on', now); b.setAttribute('aria-pressed', String(now)); b.textContent = now ? 'Watching' : 'Watch';
      b.title = note;
      if (note) { b.textContent = 'Not added'; setTimeout(function () { b.textContent = isWatched(mint) ? 'Watching' : 'Watch'; }, 2000); }
    });
  }
  /** "Look-alike of X": opens the older token when Guardian scored it, else asks about it. */
  function alikeTag(a) {
    var known = S.radar && S.radar.tokens.some(function (x) { return x.mint === a.mint; });
    var attr = known ? ' data-mint="' + esc(a.mint) + '"' : ' data-q="' + esc('Is ' + a.mint + ' safe for the ' + NAMES[S.preset] + ' preset?') + '"';
    return '<button type="button" class="alike"' + attr + ' title="An older token Guardian has seen uses this name">Copycat of ' + esc(a.name) + '</button>';
  }
  /** Net buys (buys minus sells) in the last hour, small, under the 1h change. */
  function netHtml(m) {
    var n = TXT.netBuys(m, 'H1');
    if (n === null) return '';
    var m5 = TXT.netBuys(m, 'M5');
    return '<small class="net ' + (n > 0 ? 'up' : n < 0 ? 'down' : '') + '" title="Buys minus sells' + (m5 !== null ? ', 5m ' + TXT.signedInt(m5) : '') + ', 1h ' + TXT.signedInt(n) + ' (GeckoTerminal)">' + TXT.signedInt(n) + ' net</small>';
  }
  /** Look-alike map over every token the radar holds plus GeckoTerminal's trending lists. */
  function lookalikeMap(rd) {
    var rows = rd.tokens.map(function (t) { return { mint: t.mint, name: tokName(t), ageHours: ageNow(t), liquidityUsd: t.liquidityUsd }; });
    var tr = rd.trending || {};
    Object.keys(tr).forEach(function (w) {
      ((tr[w] && tr[w].items) || []).forEach(function (it) {
        var c = Date.parse(it.createdAt);
        rows.push({ mint: it.mint, name: it.name || it.symbol, ageHours: isFinite(c) ? (Date.now() - c) / 3600000 : null, liquidityUsd: it.reserveUsd });
      });
    });
    return TXT.lookalikes(rows);
  }
  /* Holder pill row: Top 10 · Dev · Snipers · Bundlers · Insiders (% of supply, pool left out). */
  function pillsHtml(t) {
    var i = t.info || {}, hp = t.holderPills || {};
    var pc = function (x) { return isNum(x) ? n1(x) + '%' : '—'; };
    var devSold = isNum(i.devHoldingPct) && i.devHoldingPct === 0 && i.devAddress;
    var p = [
      ['Top 10', pc(t.top10Pct), isNum(t.top10Pct) && t.top10Pct > 30, 'Top 10 wallets, pool left out'],
      ['Dev', pc(i.devHoldingPct) + (devSold ? ' DS' : ''), isNum(i.devHoldingPct) && i.devHoldingPct > 5, devSold ? 'Dev wallet holds 0% now (sold, or never held)' : 'Dev wallet'],
      ['Snipers', pc(hp.snipersPct), false, 'Still held by wallets that bought in the first blocks'],
      ['Bundlers', pc(hp.bundlersPct), false, 'Still held by wallets that bought together in one block'],
      ['Insiders', pc(t.insidersPct), false, 'Held by top wallets funded by the same source']
    ];
    return '<div class="pills">' + p.map(function (x) { return '<span class="pill' + (x[2] ? ' bad' : '') + '" title="' + esc(x[3]) + '">' + x[0] + ' <b>' + esc(x[1]) + '</b></span>'; }).join('') + '</div>';
  }
  function radarRows(list, twins, opts) {
    return list.map(function (t) {
      var danger = t.dangers && t.dangers.length > 0;
      var sub = [];
      if (opts.gtRank) sub.push('Trending #' + opts.gtRank);
      if (opts.rank && isNum(t.trendingRank)) sub.push('Trending #' + t.trendingRank);
      if (isNum(t.hot5mRank)) sub.push('Hot right now #' + t.hot5mRank);
      sub.push(shortMint(t.mint));
      if (opts.life) sub.push(TXT.lifecycle(t).label);
      else if (t.phase === 'bonding-curve') sub.push('Bonding' + (isNum(t.graduationPct) ? ' ' + Math.round(t.graduationPct) + '%' : ''));
      if (t.scoring === 'light') sub.push('Quick check only');
      var a = ageNow(t);
      if (isNum(a) && a > 24 * 30) sub.push('Older than 30d');
      if (t.nameUnverified) sub.push('Copycat');
      if (t.info && t.info.honeypot === 'yes') sub.push('CoinGecko: you may not be able to sell');
      var rv = TXT.rowVerdict(t, S.preset);
      var alike = twins[t.mint];
      return '<tr class="row' + (t.lowConfidence ? ' low' : '') + '" data-mint="' + esc(t.mint) + '">' +
        '<td class="sticky"><div class="tok">' + avatar(t) + '<div><b>' + esc(tokName(t)) + '</b>' +
        '<span class="vline ' + rv.cls + '"><b>' + esc(rv.word) + '</b> · ' + esc(rv.reason) + '</span>' +
        '<small>' + esc(sub.join(' · ')) + '</small>' + pillsHtml(t) + (alike ? alikeTag(alike) : '') + funnelTag(t.mint) + '</div>' + watchBtn(t.mint) + '</div></td>' +
        '<td data-label="Safety">' + scoreHtml(t.safety, t.safetyConfidence, danger) + '</td>' +
        '<td data-label="Upside">' + scoreHtml(t.opportunity, t.opportunityConfidence, false) + '</td>' +
        '<td class="hide-m">' + dots(t) + '</td>' +
        '<td class="num" data-label="Price">' + px(t.priceUsd) + '</td>' +
        '<td class="num" data-label="1h">' + chgHtml(cgChange(t, 'chg1h') || change(t.mint, 1), 1) + netHtml(t.market) + '</td>' +
        '<td class="num hide-m show-c" data-label="24h">' + chgHtml(cgChange(t, 'chg24h') || change(t.mint, 24), 24) + '</td>' +
        '<td class="num hide-m show-c" data-label="Liquidity">' + liqHtml(t) + '</td>' +
        '<td class="num hide-m">' + usd(t.volumeH24Usd) + '</td>' +
        '<td class="num hide-m">' + fmtAge(a) + (opts.seen ? '<small class="muted"> · seen ' + esc(ago(t.ts)) + '</small>' : '') + '</td></tr>';
    }).join('');
  }
  /** What the new-pair filter did with this token in its latest cycle; nothing when it did not see it. */
  function funnelTag(mint) {
    var f = TXT.funnelStatus(mint, S.disc && S.disc.funnel);
    if (!f) return '';
    return '<small class="fstat ' + f.cls + '" title="New-pair filter, latest cycle">New-pair check: ' + esc(f.word) + (f.reason ? ' · ' + esc(f.reason) : '') + '</small>';
  }
  /** A GeckoTerminal trending row Guardian has not scored yet (GeckoTerminal's own numbers). */
  function gtRow(it) {
    var a = it.createdAt ? (Date.now() - Date.parse(it.createdAt)) / 3600000 : null;
    var img = avatar({ mint: it.mint, name: it.name, symbol: it.symbol, imageUrl: it.imageUrl });
    return '<tr class="row low gtonly" data-q="' + esc('Is ' + it.mint + ' safe for the ' + NAMES[S.preset] + ' preset?') + '">' +
      '<td class="sticky"><div class="tok">' + img + '<div><b>' + esc(it.name) + '</b><small>' + esc(['#' + it.rank, shortMint(it.mint), it.nameUnverified ? 'Copycat' : null].filter(Boolean).join(' · ')) + '</small></div>' + watchBtn(it.mint) + '</div></td>' +
      '<td colspan="3" class="nsy"><span class="muted small">Guardian hasn\'t checked it yet</span></td>' +
      '<td class="num" data-label="Price">' + px(it.priceUsd) + '</td>' +
      '<td class="num" data-label="1h">' + chgHtml(isNum(it.chg1h) ? { pct: it.chg1h } : null) + '</td>' +
      '<td class="num hide-m">' + chgHtml(isNum(it.chg24h) ? { pct: it.chg24h } : null) + '</td>' +
      '<td class="num hide-m">' + usd(it.reserveUsd) + '</td>' +
      '<td class="num hide-m">' + usd(it.volumeH24Usd) + '</td>' +
      '<td class="num hide-m">' + fmtAge(a) + '</td></tr>';
  }
  function radarTable(rows) {
    return '<div class="tbl-wrap rtable"><table><thead><tr><th class="sticky">Token</th><th>Safety</th><th>Upside</th><th class="hide-m">Presets</th><th class="num">Price</th><th class="num">1h</th><th class="num hide-m">24h</th><th class="num hide-m">Liquidity</th><th class="num hide-m">Vol 24h</th><th class="num hide-m">Age</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }
  function moreBtn(id, open, n, label) {
    return n > 0 ? '<button type="button" class="btn toggle-low" id="' + id + '">' + (open ? 'Hide ' : 'Show ') + label + ' (' + n + ')</button>' : '';
  }
  /* ---------- Guardian list (discovery v2, shadow) ---------- */
  var SRC_NAMES = { 'trend-5m': 'GT 5m', 'trend-1h': 'GT 1h', 'trend-6h': 'GT 6h', 'trend-24h': 'GT 24h', 'mf-runners-1h': 'Runners', 'mf-fresh-5m': 'Fresh' };
  var PART_NAMES = { activity: 'activity', buyPressure: 'buy pressure', depth: 'depth', momentum: 'momentum', freshness: 'freshness' };
  function p4Test(rep) {
    var p = rep && rep.test && rep.test.p4, t = rep && rep.tuning && rep.tuning.p4;
    var entries = (p ? p.entries : 0) + (t ? t.entries : 0);
    if (!entries) return '';
    var h = p && p.horizons['24h'], th = t && t.horizons['24h'];
    var n = (h ? h.n : 0) + (th ? th.n : 0);
    if (!h || h.tooEarly) return ' Radar p4 (in test): ' + entries + ' flag' + (entries === 1 ? '' : 's') + ' logged, ' + n + ' resolved at 24h, too early to call.';
    return ' Radar p4 flags (in test), 24h: median ' + (h.medianNetPct > 0 ? '+' : '') + n1(h.medianNetPct) + '% after costs, ' + h.win.k + ' of ' + h.win.n + ' up (95% CI ' + h.win.lo + '-' + h.win.hi + '%), rugs ' + h.rug.k + '.';
  }
  function discTest(rep) {
    return discTest0(rep) + p4Test(rep);
  }
  /* ---------- New-pair funnel (radar p4, in test; version from latest.json) ---------- */
  var STAGE_NAMES = { alive: 'Alive', safe: 'Safe', organic: 'Organic' };
  function funnelProof(rep) {
    var pr = rep && rep.stageProof;
    if (!pr || !pr.length) return '';
    return ' Does each stage drop rugs rather than winners? ' + pr.map(function (x) {
      return STAGE_NAMES[x.stage] + ': ' + (x.verdict === 'too early to call'
        ? x.dropped.n + ' dropped and ' + x.kept.n + ' kept resolved at 24h, too early to call'
        : 'dropped ' + x.dropped.k + ' of ' + x.dropped.n + ' rugged (95% CI ' + x.dropped.lo + '-' + x.dropped.hi + '%), kept ' + x.kept.k + ' of ' + x.kept.n + ' (' + x.kept.lo + '-' + x.kept.hi + '%), ' + x.verdict);
    }).join('. ') + '.';
  }
  function funnelTest(rep) {
    var f = rep && rep.test && rep.test.f2 && rep.test.f2.horizons['24h'];
    var t = rep && rep.tuning && rep.tuning.f2 && rep.tuning.f2.horizons['24h'];
    var n = (f ? f.n : 0) + (t ? t.n : 0);
    if (!f || f.tooEarly) return 'Short list vs GeckoTerminal trending and random new pools: ' + n + ' trades resolved at 24h, too early to call.';
    return 'Short list, test half at 24h: median ' + (f.medianNetPct > 0 ? '+' : '') + n1(f.medianNetPct) + '% after costs, rugs ' + f.rug.k + ' of ' + f.rug.n + ' (95% CI ' + f.rug.lo + '-' + f.rug.hi + '%).';
  }
  function funnelHtml() {
    var d = S.disc, F = d && d.funnel;
    if (!F || !F.counts) return '';
    var c = F.counts;
    var line = c.universe + ' new pairs under 24h' + ' → ' + c.alive + ' still trading after 30 min → ' + c.safe + ' pass safety → ' + c.organic + ' look organic → top ' + c.short;
    var nc = (c.notChecked.alive || 0) + (c.notChecked.safe || 0) + (c.notChecked.organic || 0);
    var top = (F.reasons && F.reasons.safe && F.reasons.safe[0]) ? ' Most common safety drop: ' + F.reasons.safe[0].reason.replace(/#/g, 'N') + '.' : '';
    var rows = (F.shortList || []).map(function (t, i) {
      var img = avatar({ mint: t.mint, name: t.name, symbol: t.symbol, imageUrl: t.imageUrl });
      return '<li class="tok">' + img + '<div><b>' + esc((i + 1) + '. ' + (t.symbol || t.name || shortMint(t.mint))) + '</b> <small class="muted">' + esc(isNum(t.score) ? 'score ' + Math.round(t.score) : '') + '</small><br><small>' + esc(t.path) + '</small></div></li>';
    }).join('');
    return '<div class="card small"><b>New-pair filter (' + esc(F.config || 'p4') + ', in test)</b><br>This cycle, ' + esc(ago(F.at)) + ': ' + esc(line) + '.' +
      (nc ? ' ' + nc + ' not checked yet (data not read), so they cannot make the list.' : '') + esc(top) +
      (F.mode === 'limited' ? ' Limited mode: megafilter needs a paid CoinGecko key.' : '') +
      (rows ? '<ol class="plain">' + rows + '</ol>' : '<br>No new pair made it through every stage this cycle.') +
      '<br><span class="muted">' + esc(funnelTest(d.report) + funnelProof(d.report)) + ' Simulation only, not advice. ' +
      '</span><a href="https://github.com/gorustt/long-tail-rebalancer/blob/main/docs/radar-p4.md" target="_blank" rel="noopener">Method</a></div>';
  }
  function discTest0(rep) {
    if (!rep || !rep.cycles) return 'The test starts with the first logged cycle.';
    var b = rep.test && rep.test.d2 && rep.test.d2.horizons['24h'];
    var g = rep.test && rep.test.gtH1 && rep.test.gtH1.horizons['24h'];
    var t = rep.tuning && rep.tuning.d2 && rep.tuning.d2.horizons['24h'];
    var n = (b ? b.n : 0), tn = (t ? t.n : 0);
    if (!b || b.tooEarly || !g || g.tooEarly) {
      return 'Test so far: ' + rep.cycles + ' cycle' + (rep.cycles === 1 ? '' : 's') + ' logged, ' + (n + tn) + ' trades resolved at 24h, too early to call. Until Guardian\'s list beats GeckoTerminal trending on the test half, Trending now stays the default.';
    }
    var line = function (name, h) { return name + ': median ' + (h.medianNetPct > 0 ? '+' : '') + n1(h.medianNetPct) + '% after costs, ' + h.win.k + ' of ' + h.win.n + ' up (95% CI ' + h.win.lo + '-' + h.win.hi + '%), rugs ' + h.rug.k; };
    return 'Test half, 24h: ' + line('Guardian list', b) + '. ' + line('GeckoTerminal 1h trending', g) + '.';
  }
  function discRow(t, i, byMint) {
    var a = t.createdAt ? (Date.now() - Date.parse(t.createdAt)) / 3600000 : null;
    var img = avatar({ mint: t.mint, name: t.name, symbol: t.symbol, imageUrl: t.imageUrl });
    var src = (t.sources || []).map(function (x) { return (SRC_NAMES[x.tag] || x.tag) + ' #' + x.rank; }).join(' · ');
    var parts = t.parts || {};
    var weak = Object.keys(PART_NAMES).filter(function (k) { return isNum(parts[k]) && parts[k] < 0.35; }).map(function (k) { return PART_NAMES[k]; });
    var missing = Object.keys(PART_NAMES).filter(function (k) { return parts[k] === null || parts[k] === undefined; }).map(function (k) { return PART_NAMES[k]; });
    var why = t.pass ? (weak.length ? 'Weak: ' + weak.join(', ') : 'No weak part') : t.gateFails.join('; ');
    var buy = isNum(t.traders1h) && t.traders1h > 0 && isNum(t.buyers1h) ? Math.round(t.buyers1h / t.traders1h * 100) + '% bought' : '';
    var open = byMint[t.mint] ? ' data-mint="' + esc(t.mint) + '"' : ' data-q="' + esc('Is ' + t.mint + ' safe for the ' + NAMES[S.preset] + ' preset?') + '"';
    return '<tr class="row' + (t.pass ? '' : ' low') + '"' + open + '>' +
      '<td class="sticky"><div class="tok">' + img + '<div><b>' + esc((t.pass ? (i + 1) + '. ' : '') + (t.symbol || t.name || shortMint(t.mint))) + '</b><small>' + esc([src, shortMint(t.mint)].filter(Boolean).join(' · ')) + '</small>' +
      '<span class="' + (t.pass ? 'muted small' : 'danger-line') + '">' + esc(why) + '</span></div>' + watchBtn(t.mint) + '</div></td>' +
      '<td><b>' + (isNum(t.score) ? Math.round(t.score) : '—') + '</b><small class="muted"> ' + esc(isNum(t.completeness) ? t.completeness + '% data' : '') + '</small>' + (missing.length ? '<small class="muted"><br>no ' + esc(missing.join(', ')) + '</small>' : '') + '</td>' +
      '<td class="num">' + int(t.traders1h) + '<small class="muted"><br>' + esc(buy) + '</small></td>' +
      '<td class="num">' + usd(t.priceUsd) + '</td>' +
      '<td class="num">' + chgHtml(isNum(t.chg1h) ? { pct: t.chg1h } : null) + '</td>' +
      '<td class="num hide-m">' + usd(t.reserveUsd) + '</td>' +
      '<td class="num hide-m">' + usd(t.volume1hUsd) + '</td>' +
      '<td class="num hide-m">' + fmtAge(a) + '</td></tr>';
  }
  function discTable(rows) {
    return '<div class="tbl-wrap"><table><thead><tr><th class="sticky">Token</th><th>Discovery</th><th class="num">Traders 1h</th><th class="num">Price</th><th class="num">1h</th><th class="num hide-m">Liquidity</th><th class="num hide-m">Vol 1h</th><th class="num hide-m">Age</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }
  function discHtml(rd) {
    var d = S.disc;
    if (!d || !d.latest) return errBox('Guardian\'s own list appears after the next collector cycle.');
    var L = d.latest;
    var byMint = {};
    rd.tokens.forEach(function (t) { byMint[t.mint] = t; });
    var pass = L.tokens.filter(function (t) { return t.pass; });
    var fail = L.tokens.filter(function (t) { return !t.pass; });
    var lists = (L.lists || []).map(function (l) { return (SRC_NAMES[l.tag] || l.tag) + ' ' + l.n; }).join(', ');
    return '<p class="radar-note">Guardian\'s own list (' + esc(L.config) + ', in test): ' + esc(L.universe) + ' tokens from GeckoTerminal trending and two megafilter searches (' + esc(lists) + '), read ' + esc(ago(L.fetchedAt)) + '. One pool per token, the deepest. Ranked by activity, buy pressure, depth, momentum and freshness; copycat symbols and one-sided bot buying are left out. ' +
      '<a href="https://github.com/gorustt/long-tail-rebalancer/blob/main/docs/radar-discovery.md" target="_blank" rel="noopener">Method</a></p>' +
      '<div class="card small">' + esc(discTest(d.report)) + '</div>' +
      (pass.length ? discTable(pass.map(function (t, i) { return discRow(t, i, byMint); }).join('')) : errBox('No token passes every gate right now.')) +
      (S.more && fail.length ? '<p class="radar-note">Left out this cycle, with the reason.</p>' + discTable(fail.map(function (t, i) { return discRow(t, i, byMint); }).join('')) : '') +
      moreBtn('radar-more', S.more, fail.length, 'tokens left out');
  }
  function renderRadar() {
    var rd = S.radar;
    var f = S.filter;
    var body = $('radar-body');
    var gen = rd.generatedAt ? Date.parse(rd.generatedAt) : Date.now();
    var trendAll = rd.tokens.filter(function (t) { return isNum(t.trendingRank); });
    var trendNow = trendAll.filter(function (t) { return isFresh(t, gen); }).sort(function (a, b) { return a.trendingRank - b.trendingRank; });
    var trendOld = trendAll.filter(function (t) { return !isFresh(t, gen); }).sort(function (a, b) { return Date.parse(b.ts) - Date.parse(a.ts); });
    var pairs = rd.tokens.filter(function (t) { return !isNum(t.trendingRank); }).sort(function (a, b) { return Date.parse(b.ts) - Date.parse(a.ts) || (ageNow(a) || 0) - (ageNow(b) || 0); });
    var discN = S.disc && S.disc.latest ? S.disc.latest.passed : null;
    var trendL = rd.trending && (rd.trending[S.tw] || rd.trending.h24);
    var trendN = trendL ? trendL.items.length : trendNow.length;
    var chips = [['trending', 'Trending now', trendN], ['disc', 'Guardian list', discN], ['new', 'New pairs', pairs.length], ['pass', 'Passes ' + NAMES[S.preset], null], ['danger', 'Danger', null]];
    $('radar-chips').innerHTML = chips.map(function (c) { return '<button type="button" class="chip' + (f === c[0] ? ' on' : '') + '" data-f="' + c[0] + '">' + esc(c[1]) + (c[2] !== null ? ' <small>' + c[2] + '</small>' : '') + '</button>'; }).join('');
    document.querySelectorAll('#radar-chips .chip').forEach(function (c) { c.addEventListener('click', function () { S.filter = c.getAttribute('data-f'); S.more = false; renderRadar(); }); });
    if (rd.tokens.length === 0) { body.innerHTML = errBox('No radar data yet. The next cycle writes the first snapshot.'); return; }
    var twins = lookalikeMap(rd);
    var html = '';
    if (f === 'disc') {
      html = discHtml(rd);
    } else if (f === 'new') {
      // Lifecycle chips (New / Near-bond / Migrated), counted over the same window as the list.
      var life = S.life || 'all';
      var inLife = function (t) { return life === 'all' || TXT.lifecycle(t).stage === life; };
      var recentAll = pairs.filter(function (t) { return gen - Date.parse(t.ts) <= NEW_RECENT_H * 3600000; });
      var pool = S.more ? pairs : recentAll;
      var lifeN = { all: pool.length, new: 0, nearBond: 0, migrated: 0 };
      pool.forEach(function (t) { lifeN[TXT.lifecycle(t).stage] += 1; });
      var lifeChips = [['all', 'All'], ['new', 'New launch'], ['nearBond', 'Almost listed'], ['migrated', 'Listed']].map(function (c) {
        return '<button type="button" class="chip sm' + (life === c[0] ? ' on' : '') + '" data-life="' + c[0] + '">' + esc(c[1]) + ' <small>' + lifeN[c[0]] + '</small></button>';
      }).join('');
      var recent = recentAll.filter(inLife);
      var older = pairs.filter(inLife).length - recent.length;
      var list = S.more ? pairs.filter(inLife) : recent;
      html = funnelHtml() + '<div class="chips life" role="group" aria-label="Lifecycle">' + lifeChips + '</div>' +
        '<p class="radar-note">Brand-new tokens, newest first. <b>New launch</b>: still on a launchpad. <b>Almost listed</b>: 70% of the way to a full trading pool. <b>Listed</b>: has its own trading pool. New tokens have little history, so Guardian often says <b>Not enough data</b>. Watch them here; decide on Trending.</p>' +
        (list.length ? radarTable(radarRows(list, twins, { seen: true, life: true })) : errBox(life === 'all' ? 'No new pairs in the last ' + NEW_RECENT_H + ' hours.' : 'None in this group right now.')) +
        moreBtn('radar-more', S.more, older, 'earlier today');
    } else if (f === 'pass' || f === 'danger') {
      var base = rd.tokens.filter(f === 'pass'
        ? function (t) { return t.presets && t.presets[S.preset] && t.presets[S.preset].verdict === 'pass'; }
        : function (t) { return t.dangers && t.dangers.length > 0; })
        .sort(function (a, b) { return (b.opportunity || -1) - (a.opportunity || -1); });
      var low = base.filter(function (t) { return t.lowConfidence; });
      var shown = base.filter(function (t) { return S.more || !t.lowConfidence; });
      html = (shown.length ? radarTable(radarRows(shown, twins, { rank: true })) : errBox(f === 'pass' ? 'No token passes ' + NAMES[S.preset] + ' right now.' : 'No measured danger in today\'s radar.')) +
        moreBtn('radar-more', S.more, low.length, 'low-confidence tokens');
    } else {
      var tw = S.tw || 'h1';
      var lists = rd.trending || {};
      var seg = '<div class="seg tw-seg" role="tablist" aria-label="Trending window">' + [['m5', '5m'], ['h1', '1h'], ['h6', '6h'], ['h24', '24h']].map(function (w) {
        var have = w[0] === 'h24' || lists[w[0]];
        return '<button type="button" data-tw="' + w[0] + '"' + (tw === w[0] ? ' class="on"' : '') + (have ? '' : ' disabled') + '>' + w[1] + '</button>';
      }).join('') + '</div>';
      if (lists[tw]) {
        var byMint = {};
        rd.tokens.forEach(function (t) { byMint[t.mint] = t; });
        var l = lists[tw];
        var scored = 0;
        var rowsHtml = l.items.map(function (it) {
          var t = byMint[it.mint];
          if (t) { scored++; return radarRows([t], twins, { rank: false, gtRank: it.rank }); }
          return gtRow(it);
        }).join('');
        html = seg + '<p class="radar-note">The ' + l.items.length + ' most traded Solana tokens of the last ' + esc(tw === 'm5' ? '5 minutes' : tw === 'h1' ? 'hour' : tw === 'h6' ? '6 hours' : 'day') + ' on GeckoTerminal, updated ' + esc(ago(l.fetchedAt)) + '.' + (tw === 'h24' ? ' The day list changes slowly; 1h and 5m show what is moving now.' : '') + ' Guardian has checked ' + scored + ' of them; the rest get checked in the next rounds.</p>' +
          radarTable(rowsHtml);
      } else {
        html = seg + (trendNow.length
          ? '<p class="radar-note">The most traded Solana tokens of the day on GeckoTerminal, checked by Guardian at ' + esc(fmtTime(rd.generatedAt, { timeOnly: true })) + '.</p>' + radarTable(radarRows(trendNow, twins, { rank: true }))
          : errBox('Nothing trending in the latest cycle.')) +
          (S.more && trendOld.length ? '<p class="radar-note">Trended earlier today, no longer in the list. Rank and numbers are from when it was last seen.</p>' + radarTable(radarRows(trendOld, twins, { rank: true, seen: true })) : '') +
          moreBtn('radar-more', S.more, trendOld.length, 'trended earlier today');
      }
    }
    body.innerHTML = html;
    document.querySelectorAll('[data-tw]').forEach(function (b) { b.addEventListener('click', function () { S.tw = b.getAttribute('data-tw'); store('tw2', S.tw); S.more = false; renderRadar(); }); });
    document.querySelectorAll('[data-life]').forEach(function (b) { b.addEventListener('click', function () { S.life = b.getAttribute('data-life'); renderRadar(); }); });
    var mb = $('radar-more');
    if (mb) mb.addEventListener('click', function () { S.more = !S.more; renderRadar(); });
  }

  /* ---------- token drawer ---------- */
  function sparkline(series) {
    if (!series || series.length < 2) return '<p class="muted small">Not enough price points in the last 24h for a chart.</p>';
    var w = 400, h = 64, xs = series.map(function (p) { return p[0]; }), ys = series.map(function (p) { return p[1]; });
    var x0 = xs[0], x1 = xs[xs.length - 1], y0 = Math.min.apply(null, ys), y1 = Math.max.apply(null, ys);
    var dx = x1 - x0 || 1, dy = y1 - y0 || 1;
    var pts = series.map(function (p) { return ((p[0] - x0) / dx * w).toFixed(1) + ',' + (h - 4 - (p[1] - y0) / dy * (h - 8)).toFixed(1); }).join(' ');
    var up = ys[ys.length - 1] >= ys[0];
    return '<svg class="spark" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" role="img" aria-label="Price over the logged window"><polyline fill="none" stroke="' + (up ? '#4E9A2E' : '#B4452F') + '" stroke-width="2" vector-effect="non-scaling-stroke" points="' + pts + '"/></svg>' +
      '<div class="small muted" style="display:flex;justify-content:space-between"><span>' + esc(fmtTime(new Date(x0).toISOString())) + '</span><span>' + esc(fmtTime(new Date(x1).toISOString())) + '</span></div>';
  }
  /* ---------- token page (drawer): GeckoTerminal-standard details ---------- */
  function srcLine(src, at) { return '<p class="srcline">' + esc(src) + (at ? ' · read ' + esc(ago(at)) : '') + '</p>'; }
  function pctTxt(v) { return isNum(v) ? (v > 0 ? '+' : v < 0 ? '−' : '') + n1(Math.abs(v)) + '%' : '—'; }
  function sgnPct(v) { return (v > 0 ? '+' : v < 0 ? '−' : '') + n1(Math.abs(v)) + '%'; }
  function candleChart(chart) {
    var cs = chart && chart.candles;
    if (!cs || cs.length < 3) return '';
    var W = 480, H = 150, pad = 4, lo = Infinity, hi = -Infinity;
    cs.forEach(function (c) { if (c[3] < lo) lo = c[3]; if (c[2] > hi) hi = c[2]; });
    if (!(hi > lo)) hi = lo * 1.01 + 1e-12;
    var y = function (v) { return pad + (H - 2 * pad) * (1 - (v - lo) / (hi - lo)); };
    var step = W / cs.length, bw = Math.max(1.5, step * 0.6);
    var body = cs.map(function (c, i) {
      var x = i * step + step / 2, up = c[4] >= c[1], cls = up ? 'cu' : 'cd';
      var top = y(Math.max(c[1], c[4])), bot = y(Math.min(c[1], c[4]));
      return '<line class="' + cls + '" x1="' + x.toFixed(1) + '" x2="' + x.toFixed(1) + '" y1="' + y(c[2]).toFixed(1) + '" y2="' + y(c[3]).toFixed(1) + '"/>' +
        '<rect class="' + cls + '" x="' + (x - bw / 2).toFixed(1) + '" y="' + top.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, bot - top).toFixed(1) + '"/>';
    }).join('');
    var first = cs[0][1], last = cs[cs.length - 1][4];
    return '<div class="chart"><div class="chart-hd"><span>' + cs.length + 'h price, hourly candles</span><span>' + usd(lo) + ' to ' + usd(hi) + ' · ' + pctTxt((last / first - 1) * 100) + '</span></div>' +
      '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" role="img" aria-label="Hourly price candles">' + body + '</svg>' +
      srcLine('GeckoTerminal OHLCV (CoinGecko API)', chart.fetchedAt) + '</div>';
  }
  function windowsHtml(pool) {
    var W = [['m5', '5m'], ['h1', '1h'], ['h6', '6h'], ['h24', '24h']];
    var tabs = W.map(function (w, i) { return '<button type="button" data-win="' + w[0] + '"' + (i === 3 ? ' class="on"' : '') + '>' + w[1] + '<b class="' + ((pool.windows[w[0]].priceChangePct || 0) >= 0 ? 'up' : 'down') + '">' + pctTxt(pool.windows[w[0]].priceChangePct) + '</b></button>'; }).join('');
    var panes = W.map(function (w, i) {
      var x = pool.windows[w[0]];
      var bar = function (a, b, la, lb) {
        if (!isNum(a) || !isNum(b) || a + b === 0) return '<div class="bs"><small>' + la + ' / ' + lb + '</small><b>—</b></div>';
        return '<div class="bs"><small>' + la + ' / ' + lb + '</small><b><span class="up">' + int(a) + '</span> / <span class="down">' + int(b) + '</span></b><i><em style="width:' + (100 * a / (a + b)).toFixed(1) + '%"></em></i></div>';
      };
      return '<div class="wpane" data-pane="' + w[0] + '"' + (i === 3 ? '' : ' hidden') + '>' + bar(x.buys, x.sells, 'Buys', 'Sells') + bar(x.buyers, x.sellers, 'Buyers', 'Sellers') +
        '<div class="bs"><small>Volume</small><b>' + usd(x.volumeUsd) + '</b></div></div>';
    }).join('');
    return '<h3>Trading</h3><div class="card wcard"><div class="wtabs">' + tabs + '</div>' + panes + srcLine('GeckoTerminal pool data (CoinGecko API)', pool.fetchedAt) + '</div>';
  }
  function gtHtml(i) {
    if (!i) return '';
    if (!isNum(i.gtScore)) return '<h3>GT score</h3><div class="card"><span class="muted">Not rated yet by GeckoTerminal</span>' + srcLine('CoinGecko token info', i.fetchedAt) + '</div>';
    var p = i.gtParts || {};
    var parts = [['Pool', p.pool], ['Transactions', p.transaction], ['Creation', p.creation], ['Info', p.info], ['Holders', p.holders]];
    return '<h3>GT score</h3><div class="card"><div class="gt"><b>' + Math.round(i.gtScore) + '</b><span>/ 100' + (i.gtVerified ? ' · verified' : '') + '</span></div>' +
      parts.map(function (x) { return '<div class="gtp"><span>' + x[0] + '</span><i><em style="width:' + (isNum(x[1]) ? Math.max(0, Math.min(100, x[1])) : 0) + '%"></em></i><b>' + (isNum(x[1]) ? Math.round(x[1]) : '—') + '</b></div>'; }).join('') +
      srcLine('GeckoTerminal score (CoinGecko token info)', i.fetchedAt) + '</div>';
  }
  function securityHtml(t) {
    var i = t.info, rs = t.safetyReasons || [], dg = t.dangers || [];
    var has = function (re) { return rs.some(function (r) { return re.test(r); }); };
    var row = function (label, val, bad, src) { return '<div class="kvrow"><span>' + label + '</span><b' + (bad ? ' class="down"' : '') + '>' + val + ' <small class="muted">' + esc(src) + '</small></b></div>'; };
    var out = [];
    var auth = function (key, re, cg, label) {
      if (dg.indexOf(key) >= 0) out.push(row(label, 'Active', true, 'Solana RPC'));
      else if (has(re)) out.push(row(label, 'Revoked', false, 'Solana RPC'));
      else if (i && i.mintAuthority !== undefined && cg !== null && cg !== undefined) out.push(row(label, cg ? 'Active' : 'Revoked', cg, 'CoinGecko'));
      else out.push(row(label, '<span class="muted">Not checked</span>', false, ''));
    };
    auth('mintAuthorityActive', /^Mint authority revoked/, i ? i.mintAuthority : null, 'Mint authority');
    auth('freezeAuthorityActive', /^Freeze authority revoked/, i ? i.freezeAuthority : null, 'Freeze authority');
    out.push(row('Honeypot', !i || !i.honeypot || i.honeypot === 'unknown' ? '<span class="muted">Not checked</span>' : i.honeypot === 'yes' ? 'Flagged' : 'Not flagged', i && i.honeypot === 'yes', 'CoinGecko'));
    out.push(row('LP burned', dg.indexOf('lpCreatorHeldUnlocked') >= 0 ? 'No, LP not burned' : has(/^LP burned\/locked/) ? 'Yes' : '<span class="muted">Not checked</span>', dg.indexOf('lpCreatorHeldUnlocked') >= 0, 'Solana RPC'));
    out.push(row('Dev holds', i && isNum(i.devHoldingPct) ? n1(i.devHoldingPct) + '%' : '<span class="muted">Not checked</span>', i && i.devHoldingPct > 10, 'CoinGecko'));
    return '<h3>Security</h3><div class="card" style="padding:4px 12px">' + out.join('') + (i ? srcLine('Solana RPC at ' + fmtTime(t.ts) + '; CoinGecko token info', i.fetchedAt) : srcLine('Solana RPC at ' + fmtTime(t.ts), null)) + '</div>';
  }
  function holdersHtml(t, pg) {
    var i = t.info, hd = i && i.holdersDist, list = pg && pg.holders;
    var count = i && isNum(i.holdersCount) ? i.holdersCount : t.holders;
    if (!isNum(count) && !hd && !list) return '<h3>Holders</h3><div class="card muted">Not checked yet.</div>';
    var h = pillsHtml(t) + '<div class="kvrow"><span>Holders</span><b>' + int(count) + '</b></div>';
    if (hd && isNum(hd.top10)) {
      var seg = [['Top 10', hd.top10, 's1'], ['11-20', hd.p11to20, 's2'], ['21-40', hd.p21to40, 's3'], ['Rest', hd.rest, 's4']];
      h += '<div class="dist">' + seg.map(function (x) { return isNum(x[1]) ? '<em class="' + x[2] + '" style="width:' + Math.max(0, x[1]).toFixed(1) + '%" title="' + x[0] + ' ' + n1(x[1]) + '%"></em>' : ''; }).join('') + '</div>' +
        '<div class="dist-l">' + seg.map(function (x) { return '<span><i class="' + x[2] + '"></i>' + x[0] + ' ' + (isNum(x[1]) ? n1(x[1]) + '%' : '—') + '</span>'; }).join('') + '</div>';
    }
    if (list && list.holders && list.holders.length) {
      h += '<table class="th"><thead><tr><th>#</th><th>Holder</th><th class="num">Share</th></tr></thead><tbody>' +
        list.holders.slice(0, 10).map(function (x, k) { return '<tr><td>' + (k + 1) + '</td><td><span title="' + esc(x.address) + '">' + esc(shortMint(x.address)) + '</span>' + (x.label ? ' <small class="muted">' + esc(x.label) + '</small>' : '') + '</td><td class="num">' + n1(x.pct) + '%</td></tr>'; }).join('') + '</tbody></table>';
    }
    return '<h3>Holders</h3><div class="card" style="padding:4px 12px">' + h +
      srcLine('CoinGecko token info' + (list ? ' + top holders' : ''), (list && list.fetchedAt) || (i && i.fetchedAt)) + '</div>';
  }
  function linksHtml(t) {
    var l = t.info && t.info.links, a = [];
    if (t.pool) a.push(['GeckoTerminal', 'https://www.geckoterminal.com/solana/pools/' + encodeURIComponent(t.pool)]);
    a.push(['Solscan', 'https://solscan.io/token/' + encodeURIComponent(t.mint)]);
    if (l) {
      (l.websites || []).slice(0, 2).forEach(function (u) { if (/^https:\/\//.test(u)) a.push(['Website', u]); });
      if (l.twitter) a.push(['X', 'https://x.com/' + encodeURIComponent(l.twitter)]);
      if (l.telegram) a.push(['Telegram', 'https://t.me/' + encodeURIComponent(l.telegram)]);
      if (l.discord && /^https:\/\//.test(l.discord)) a.push(['Discord', l.discord]);
    }
    return '<div class="links">' + a.map(function (x) { return '<a href="' + esc(x[1]) + '" target="_blank" rel="noopener nofollow">' + esc(x[0]) + ' ↗</a>'; }).join('') + '</div>' +
      (l ? '<p class="srcline">Project links as listed on CoinGecko; not verified by Guardian.</p>' : '');
  }
  function openDrawer(mint) {
    var t = S.radar && S.radar.tokens.filter(function (x) { return x.mint === mint; })[0];
    if (!t) { get('radar').then(function (rd) { S.radar = rd; if (rd.tokens.some(function (x) { return x.mint === mint; })) openDrawer(mint); }); return; }
    renderDrawer(t, null);
    get('pages').then(function (pp) { var pg = pp && pp.pages && pp.pages[mint]; if (pg && $('drawer-root').firstChild) renderDrawer(t, pg); }, function () {});
  }
  /** The token page's key numbers, each said as what it means for a buyer. Facts only; nothing is re-scored. */
  /* Token-2022 trap scan t22-v1 (scripts/token2022.ts): traps are a danger, a fee is flagged. */
  function t22Html(t) {
    var x = t.token2022;
    if (!x) return '';
    var li = [];
    (x.traps || []).forEach(function (tr) { li.push('<li class="down">' + esc(tr) + '</li>'); });
    if (x.fee) li.push('<li class="' + (x.fee.bps > 0 ? 'down' : '') + '">' + esc('Transfer fee ' + (x.fee.bps / 100) + '% on every transfer, including sells; ' + (x.fee.authority ? x.fee.authority.slice(0, 4) + '…' + x.fee.authority.slice(-4) + ' can change it' : 'nobody can change it')) + '</li>');
    (x.notes || []).forEach(function (n) { li.push('<li>' + esc(n) + '</li>'); });
    if (!x.unchecked && !(x.traps || []).length) li.unshift('<li>No trap extension found' + (x.extensions && x.extensions.length ? ' (has: ' + esc(x.extensions.slice(0, 4).join(', ')) + ')' : '') + '.</li>');
    return '<h3>Token-2022 check</h3><ul class="plain">' + li.join('') + '</ul><p class="srcline">Read from the token mint with Solana RPC.</p>';
  }
  /* Deployer book dv1: the creator wallet's other launches and how they ended. */
  function devBookHtml(t) {
    var d = t.devBook;
    if (!d) return '';
    return '<h3>Creator history</h3><ul class="plain"><li class="' + (d.rugs && !d.shared ? 'down' : d.runs ? 'up' : '') + '">' + esc(d.text) + '.</li></ul>' +
      '<p class="srcline">Dev wallet from CoinGecko token info, outcomes from Guardian\'s flag log (RUG: price -80% or liquidity -70% in 6h; RUN: 2x in 24h).</p>';
  }
  function plainFacts(t, pool, age) {
    var out = [];
    var liq = pool ? pool.reserveUsd : t.liquidityUsd;
    var cap = pool && isNum(pool.marketCapUsd) ? pool.marketCapUsd : isNum(t.marketCapUsd) ? t.marketCapUsd : pool ? pool.fdvUsd : null;
    if (isNum(liq) && isNum(cap) && cap > 0) {
      var r = liq / cap * 100;
      out.push(r < 5 ? 'Only ' + n1(r) + '% of the token\'s value sits in its pool, so a few sells could crash the price.'
        : r < 20 ? n1(r) + '% of the token\'s value sits in its pool: selling a big bag would still move the price.'
        : n1(r) + '% of the token\'s value sits in its pool, a healthy cushion for selling.');
    } else if (isNum(liq)) {
      out.push(usd(liq) + ' sits in the pool' + (liq < 20000 ? ': thin, so small trades move the price a lot.' : '.'));
    }
    if (pool && isNum(pool.lockedLiquidityPct)) {
      out.push(pool.lockedLiquidityPct >= 90 ? 'The pool money is locked, so the creator can\'t pull it out.' : n1(pool.lockedLiquidityPct) + '% of the pool money is locked; the rest could be pulled out.');
    }
    if (isNum(age)) out.push(age < 24 ? 'Less than a day old. Most rug pulls happen to tokens this young.' : age < 24 * 7 ? 'About ' + Math.round(age / 24) + ' days old: still young.' : 'Over a week old, so it has a track record.');
    var top10 = isNum(t.top10Pct) ? t.top10Pct : null;
    if (top10 !== null) out.push(top10 >= 50 ? 'The 10 biggest wallets hold ' + n1(top10) + '%: if they sell, the price falls hard.' : 'The 10 biggest wallets hold ' + n1(top10) + '%, so it isn\'t in a few hands.');
    if (!out.length) return '';
    return '<h3>What this means for you</h3><ul class="plain facts">' + out.slice(0, 4).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>';
  }
  function renderDrawer(t, pg) {
    var mint = t.mint, pool = pg && pg.pool && pg.pool.windows ? pg.pool : null;
    var series = S.prices ? S.prices[mint] : null;
    var danger = t.dangers && t.dangers.length > 0;
    var v = verdictLine(t, S.preset);
    var price = pool && isNum(pool.priceUsd) ? pool.priceUsd : t.priceUsd;
    var chg24 = pool ? pool.windows.h24.priceChangePct : t.market ? t.market.chg24h : null;
    var age = pool && pool.createdAt ? (Date.now() - Date.parse(pool.createdAt)) / 3600000 : t.ageHours;
    var html = '<div class="scrim" id="scrim"></div><div class="drawer" role="dialog" aria-modal="true" aria-label="Token details"><button class="close" type="button" id="close" aria-label="Close">✕</button>' +
      '<div class="rsum dhead"><h2 class="tok" style="gap:10px">' + avatar(t) + '<span>' + esc(tokName(t)) + (t.symbol && t.symbol !== tokName(t) ? ' <small class="muted">$' + esc(t.symbol) + '</small>' : '') + '</span></h2>' +
      '<div class="vside"><span class="vpill big ' + (v.cls === 'allow' ? 'good' : v.cls === 'block' ? 'bad' : 'mid') + '">' + esc(TXT.rowVerdict(t, S.preset).word) + '</span><small>Simulation only, not advice</small></div></div>' +
      '<div class="small muted">' + esc([isNum(t.trendingRank) ? 'Trending #' + t.trendingRank : null, t.phase === 'bonding-curve' ? 'Bonding' + (isNum(t.graduationPct) ? ' ' + Math.round(t.graduationPct) + '%' : '') : t.phase === 'migrated' ? 'Graduated' : null, pool && pool.dexId ? pool.dexId : null, t.nameUnverified ? 'Copycat' : null].filter(Boolean).join(' · ')) + '</div>' +
      '<div class="ca"><span title="' + esc(t.mint) + '">' + esc(shortMint(t.mint)) + '</span><button type="button" id="copy-ca">Copy CA</button></div>' +
      '<p class="verdict-line ' + v.cls + '">' + esc(v.text) + '</p>' + entrySlot(t.mint) + aiSlot(t.mint) +
      '<div class="mboxes">' + boxHtml('24h %', pctTxt(chg24), TXT.riskCue('chg24h', chg24)) +
      boxHtml('Liquidity', usd(pool ? pool.reserveUsd : t.liquidityUsd), TXT.riskCue('liquidity', pool ? pool.reserveUsd : t.liquidityUsd)) +
      boxHtml('Price', usd(price), '') + boxHtml('Age', fmtAge(age), '') + '</div>' +
      (pg && pg.chart ? candleChart(pg.chart) : sparkline(series)) +
      '<div class="kv2"><div><small>MC</small>' + usd(pool && isNum(pool.marketCapUsd) ? pool.marketCapUsd : t.marketCapUsd) + '</div>' +
      '<div><small>Value if all coins sold (FDV)</small>' + usd(pool ? pool.fdvUsd : null) + '</div>' +
      (pool && isNum(pool.lockedLiquidityPct) ? '<div><small>Liquidity locked</small>' + n1(pool.lockedLiquidityPct) + '%</div><div></div>' : '') +
      '<div><small>Safety</small>' + scoreHtml(t.safety, t.safetyConfidence, danger) + '</div><div><small>Upside</small>' + scoreHtml(t.opportunity, t.opportunityConfidence, false) + '</div></div>' + plainFacts(t, pool, age) +
      (pool ? '' : '<p class="srcline">Price, liquidity and age from the radar snapshot at ' + esc(fmtTime(t.ts)) + ' (GeckoTerminal via CoinGecko API).</p>') +
      (pool ? windowsHtml(pool) : '') +
      securityHtml(t) + t22Html(t) + devBookHtml(t) + holdersHtml(t, pg) + rvSlot(t.mint) + gtHtml(t.info) +
      '<h3>Guardian presets</h3>' +
      PRESETS.map(function (p) {
        var pv = (t.presets || {})[p] || {};
        var txt = t.lowConfidence ? 'Not enough data' : pv.verdict === 'pass' ? '<span class="pill g">Passes</span>' : pv.verdict === 'fail' ? '<span class="pill r">Fails</span> ' + esc(pv.reason) : 'Not enough data';
        return '<div class="prow"><span>' + NAMES[p] + '</span><span>' + txt + '</span></div>';
      }).join('') +
      (danger ? '<h3>Danger</h3><ul class="plain">' + t.dangers.map(function (d) { return '<li class="down">' + esc(dangerText(d)) + '</li>'; }).join('') + '</ul>' : '') +
      (t.safetyReasons && t.safetyReasons.length ? '<h3>Why</h3><ul class="plain">' + t.safetyReasons.slice(0, 6).map(function (d) { return '<li>' + esc(d) + '</li>'; }).join('') + '</ul>' : '') +
      breakdownHtml(t) +
      (t.notChecked && t.notChecked.length ? '<p class="small muted nc">Guardian couldn\'t check: ' + esc(t.notChecked.join(', ')) + '</p>' : '') +
      linksHtml(t) +
      '<p class="small muted">Scored ' + esc(fmtTime(t.ts)) + ' · Data by CoinGecko API. Safety is a screening signal, not a guarantee.</p>' +
      '<button type="button" class="btn primary" data-q="' + esc('Is ' + (t.nameUnverified ? t.mint : tokName(t)) + ' safe for the ' + NAMES[S.preset] + ' preset?') + '">Ask Guardian</button> ' + watchBtn(t.mint, true) + '</div>';
    var keepScroll = $('drawer-root').querySelector('.drawer');
    var top = keepScroll ? keepScroll.scrollTop : 0;
    $('drawer-root').innerHTML = html;
    var dr = $('drawer-root').querySelector('.drawer');
    if (dr) dr.scrollTop = top;
    fillRv($('drawer-root')); fillAi($('drawer-root')); fillInv($('drawer-root')); fillEntry($('drawer-root')); fillExit($('drawer-root'));
    $('close').addEventListener('click', closeDrawer);
    $('scrim').addEventListener('click', closeDrawer);
    document.querySelectorAll('.wtabs button').forEach(function (b) {
      b.addEventListener('click', function () {
        var w = b.getAttribute('data-win');
        document.querySelectorAll('.wtabs button').forEach(function (x) { x.classList.toggle('on', x === b); });
        document.querySelectorAll('.wpane').forEach(function (p) { p.hidden = p.getAttribute('data-pane') !== w; });
      });
    });
    $('copy-ca').addEventListener('click', function () {
      var b = this;
      var ok = function () { b.textContent = 'Copied'; setTimeout(function () { b.textContent = 'Copy CA'; }, 1500); };
      if (navigator.clipboard) navigator.clipboard.writeText(t.mint).then(ok, function () { b.textContent = t.mint; });
      else b.textContent = t.mint;
    });
  }
  function closeDrawer() { $('drawer-root').innerHTML = ''; }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeDrawer(); });

  /* ---------- strategy ---------- */
  function loadStrategy() {
    if (!S.radar) get('radar').then(function (rd) { S.radar = rd; if (S.st) renderStrategy(S.st); }, function () {});
    get('strategy').then(renderStrategy, function () {
      $('st-list').innerHTML = errBox('Could not load the entry-timing data. The collector writes it every 15 minutes.');
      $('st-detail').innerHTML = ''; $('st-test').innerHTML = '';
    });
    loadPresetBlock();
    get('portfolio').then(function (p) { renderPortfolio(p); S.pf = p; renderAgentLog(); renderAgentHead(); }, function () { $('pf-card').innerHTML = ''; renderAgentHead(); });
    get('agent').then(function (a) { S.agent = a; renderAgentLog(); }, function () {});
    get('scoreboard').then(function (d) { S.sbd = d; renderAgentHead(); }, function () {});
    if (!S.radar) get('radar').then(function (rd) { S.radar = rd; renderAgentLog(); }, function () {}); else renderAgentLog();
  }
  function loadPositions() {
    get('portfolio').then(function (p) { S.pf = p; renderPortfolio(p); }, function () { $('pf-card').innerHTML = errBox('Could not load Guardian\'s positions. The collector writes them every 15 minutes.'); });
    if (!S.radar) get('radar').then(function (rd) { S.radar = rd; if (S.pf) renderPortfolio(S.pf); }, function () {});
  }

  /* Agent front page: the results of what Guardian did, never a count of tokens scanned. Raw counts until 30. */
  function renderAgentHead() {
    var el = $('ag-head');
    if (!el) return;
    var p = S.pf, g = p && p.books ? p.books.guardian : null;
    var sb = S.sbd && S.sbd.scoreboard, hz = sb && sb.horizons ? sb.horizons['6'] : null;
    var bal = hz ? hz.presets.filter(function (x) { return x.preset === 'balanced'; })[0] : null;
    var ref = bal && bal.refused && bal.refused.rugs ? bal.refused.rugs : null;
    var ax = p && p.afterExit;
    var cell = function (label, big, sub, cls) { return '<div class="agh"><small>' + esc(label) + '</small><b class="' + (cls || '') + '">' + big + '</b><span>' + sub + '</span></div>'; };
    var balCell = g
      ? cell('Balance', '$' + Math.round(g.equityUsd).toLocaleString('en-US'), (g.changePct >= 0 ? '+' : '−') + Math.abs(g.changePct).toFixed(1) + '% from $' + p.startUsd.toLocaleString('en-US') + ' · ' + g.open.length + ' open, ' + g.closedCount + ' closed', g.changePct > 0.05 ? 'good' : g.changePct < -0.05 ? 'bad' : '')
      : cell('Balance', '$' + ((p && p.startUsd) || 1000).toLocaleString('en-US'), p && !p.books ? 'Rules being locked on devnet before the first trade' : 'Not loaded yet');
    var rugCell = ref
      ? cell('Rugs avoided', String(ref.k), ref.k + ' of ' + ref.n + ' tokens Guardian skipped rugged within 6 hours')
      : cell('Rugs avoided', '—', 'Not measured yet');
    var exitCell = ax
      ? cell('Exits before a rug', String(ax.rugged), ax.rugged + ' of ' + (ax.finished + ax.watching) + ' exits were followed by a rug within 6 hours' + (ax.watching ? ' (' + ax.watching + ' still being watched)' : ''))
      : cell('Exits before a rug', '—', g && g.closedCount ? 'Counted from the next run' : 'No exit yet');
    var closed = g ? g.closedCount : 0;
    var note = closed < 30 ? '<p class="small muted" style="margin:6px 0 0">' + closed + ' of 30 closed trades, too early to call. Raw counts only, no rates yet.</p>' : '';
    el.innerHTML = '<div class="card aghead"><div class="aghs">' + balCell + rugCell + exitCell + '</div>' + note +
      '<p class="srcline">Balance: Guardian\'s practice portfolio (paper, $' + ((p && p.stakeUsd) || 100) + ' a trade). Rugs avoided: Scoreboard, Balanced preset, tokens it refused, 6-hour RUG line. Exits: price read about every 15 minutes after each sell. Data by CoinGecko API.</p></div>';
  }

  /* Agent log: the last 24 h of what Guardian did on its own, Guardian as the one acting. */
  var ACTOR = { ai: 'AI', rules: 'Rules', guardian: 'Guardian', trade: 'Trade', skip: 'Skip', base: 'Baseline' };
  function renderAgentLog() {
    var el = $('agent-card');
    if (!el) return;
    var a = S.agent, p = S.pf, since = new Date(Date.now() - 864e5).toISOString(), items = [];
    var nm = function (sym, mint) { return '<b>' + esc(sym || String(mint || '').slice(0, 4)) + '</b>'; };
    ((a && a.steps) || []).forEach(function (x) {
      if (x.step === 'trigger') items.push({ ts: x.ts, actor: x.actor, html: 'Guardian looked into ' + nm(x.symbol, x.mint) + ': ' + esc(x.text) });
      else if (x.step === 'report') items.push({ ts: x.ts, actor: x.actor, html: 'Guardian found on ' + nm(x.symbol, x.mint) + ': ' + esc(x.text) });
      else if (S.aglAll) items.push({ ts: x.ts, actor: x.actor, html: 'Guardian checked ' + nm(x.symbol, x.mint) + ': ' + esc(x.text) });
    });
    ((p && (p.day || p.recent)) || []).forEach(function (r) {
      var pnl = r.kind === 'sell' && isNum(r.pnlUsd) ? ' (' + money(r.pnlUsd) + ')' : '';
      if (r.book === 'guardian') items.push({ ts: r.ts, actor: 'trade', html: 'Guardian ' + (r.kind === 'buy' ? 'entered ' : 'exited ') + nm(r.symbol, r.mint) + pnl + ': ' + esc(r.reason) });
      else if (S.aglAll) items.push({ ts: r.ts, actor: 'base', html: 'The trending book ' + (r.kind === 'buy' ? 'bought ' : 'sold ') + nm(r.symbol, r.mint) + pnl + ': ' + esc(r.reason) });
    });
    ((p && p.skips) || []).forEach(function (k) {
      items.push({ ts: k.ts, actor: 'skip', html: 'Guardian skipped ' + nm(k.symbol, k.mint) + ': ' + esc(k.reason) });
    });
    var rd = S.radar;
    ((rd && rd.tokens) || []).forEach(function (t) {
      if (!t.dangers || !t.dangers.length) return;
      var ts = t.firstSeenAt || rd.generatedAt;
      if (ts) items.push({ ts: ts, actor: 'skip', html: 'Guardian skipped ' + nm(t.symbol, t.mint) + ': ' + esc(t.dangers.map(TXT.dangerText).join(', ')) });
    });
    items = items.filter(function (x) { return x.ts >= since; }).sort(function (x, y) { return String(y.ts).localeCompare(String(x.ts)); });
    var head = '<h3 style="margin-top:0">What Guardian did in the last 24 hours</h3><p class="small">The locked rules make every entry, exit and skip; the AI picks extra checks and writes the findings.</p>';
    if (!items.length) { el.innerHTML = '<div class="card agl">' + head + '<p class="small muted">' + (a && !a.lockedAt ? 'Guardian is locking its rules on Solana devnet first. Its actions show here after that.' : 'Nothing in the last 24 hours yet.') + '</p></div>'; return; }
    var shown = S.aglAll ? items : items.slice(0, 15);
    var row = function (x) { return '<li><span class="agt">' + esc(fmtTime(x.ts, { timeOnly: true })) + '</span><span class="agb ' + esc(x.actor) + '">' + esc(ACTOR[x.actor] || x.actor) + '</span><span class="agx">' + x.html + '</span></li>'; };
    var anchors = [a && a.lastAnchor && a.lastAnchor.tx ? 'investigator log ' + devnetTx(a.lastAnchor.tx, 'devnet memo ↗') : '', p && p.lastAnchor && p.lastAnchor.tx ? 'trade log ' + devnetTx(p.lastAnchor.tx, 'devnet memo ↗') : ''].filter(Boolean).join(' · ');
    el.innerHTML = '<div class="card agl">' + head + '<ul class="agl-list">' + shown.map(row).join('') + '</ul>' +
      '<button type="button" class="linkbtn" id="agl-all">' + (S.aglAll ? 'Show the main steps only' : 'Show every step') + '</button>' +
      '<p class="srcline">Every step is a row in a hash-chained log' + (anchors ? '; tips anchored on devnet: ' + anchors : '') + '. Skips come from the radar snapshot and the portfolio rules. Checks use the CoinGecko API and Jupiter quotes; nothing is signed or traded.</p></div>';
    $('agl-all').addEventListener('click', function () { S.aglAll = !S.aglAll; renderAgentLog(); });
  }

  /* Practice portfolio pf1 (scripts/portfolio.ts): paper trades by locked rules. */
  function renderPortfolio(p) {
    var el = $('pf-card');
    if (!p || !p.version) { el.innerHTML = ''; return; }
    var head = '<h3 style="margin-top:0">Guardian\'s practice portfolio</h3><p class="small">$' + p.startUsd.toLocaleString('en-US') + ' of play money. Guardian buys and sells on its own by locked rules, $' + p.stakeUsd + ' a trade, next to a book that buys every CoinGecko trending token. Paper trades only: nothing is signed or sent.</p>';
    if (!p.books) {
      el.innerHTML = '<div class="card pf">' + head + '<p class="small muted">Guardian is locking the portfolio rules on Solana devnet first. The first trade comes after that, so no rule can be tuned to the results.</p></div>';
      return;
    }
    var names = { guardian: 'Guardian', trending: 'Buy every trending token' };
    var col = function (k) {
      var b = p.books[k];
      var cls = b.changePct > 0.05 ? 'good' : b.changePct < -0.05 ? 'bad' : '';
      return '<div class="pfb"><small>' + esc(names[k]) + '</small><b>$' + Math.round(b.equityUsd).toLocaleString('en-US') + '</b>' +
        '<em class="' + cls + '">' + (b.changePct >= 0 ? '+' : '−') + Math.abs(b.changePct).toFixed(1) + '%</em>' +
        '<span>' + b.open.length + ' open · ' + b.closedCount + ' closed · $' + Math.round(b.cashUsd).toLocaleString('en-US') + ' cash</span></div>';
    };
    var g = p.books.guardian, tr = p.books.trending;
    var minClosed = Math.min(g.closedCount, tr.closedCount);
    var early = minClosed < 30 ? '<p class="small muted">' + g.closedCount + ' and ' + tr.closedCount + ' of 30 closed trades, too early to call. Counts and balances only, no win rate yet.</p>' : '';
    var posLine = function (o) {
      var ch = isNum(o.pnlPct) ? ' <span class="' + (o.pnlPct >= 0 ? 'good' : 'bad') + '">' + (o.pnlPct >= 0 ? '+' : '−') + Math.abs(o.pnlPct).toFixed(0) + '%</span>' : ' <span class="muted">no price</span>';
      // P0-2: the entry was Balanced's verdict then; say today's word too, so a held token never reads against Chat.
      var rt = S.radar && S.radar.tokens ? S.radar.tokens.filter(function (x) { return x.mint === o.mint; })[0] : null;
      var now = rt ? TXT.rowVerdict(rt, 'balanced').word : '';
      var nowTxt = !now || now === 'Pass' ? '' : '. Balanced now says ' + now + '; Guardian keeps it until its Watch says get out';
      return '<li>' + esc(o.symbol || o.mint.slice(0, 4)) + ': Guardian entered ' + esc(ago(o.entryAt)) + ', worth $' + Math.round(o.valueUsd) + ch + esc(nowTxt) + '</li>';
    };
    var recent = (p.recent || []).slice(0, 6).map(function (r) {
      var what = r.book === 'guardian' ? (r.kind === 'buy' ? 'entered' : 'exited') : (r.kind === 'buy' ? 'bought' : 'sold');
      var pnl = r.kind === 'sell' && isNum(r.pnlUsd) ? ' (' + money(r.pnlUsd) + ')' : '';
      return '<li><b>' + esc(r.book === 'guardian' ? 'Guardian' : 'Trending book') + '</b> ' + what + ' ' + esc(r.symbol || r.mint.slice(0, 4)) + ' ' + esc(ago(r.ts)) + pnl + ': ' + esc(r.reason) + '</li>';
    }).join('');
    el.innerHTML = '<div class="card pf">' + head +
      '<div class="pfcols">' + col('guardian') + col('trending') + '</div>' + early +
      (g.open.length ? '<h4>Guardian holds</h4><ul class="bl">' + g.open.map(posLine).join('') + '</ul>' : '<p class="small">Guardian holds nothing right now: no token passed the Balanced preset with enough data and a working sell route.</p>') +
      (recent ? '<h4>Last trades</h4><ul class="bl">' + recent + '</ul>' : '') +
      '<p class="srcline">Every trade is a row in a hash-chained log (' + p.rows + ' rows)' + (p.lastAnchor && p.lastAnchor.tx ? '; tip anchored on devnet ' + esc(fmtTime(p.lastAnchor.at)) + ' · ' + devnetTx(p.lastAnchor.tx, 'devnet memo ↗') : '') + '. Rules ' + esc(p.version) + ' locked on devnet ' + esc(fmtTime(p.lockedAt)) + ' before the first trade. Prices from the CoinGecko API, 1.5% cost per side.</p></div>';
  }

  /* Strategy s1-v2: Entry OK, wait, or avoid (scripts/strategy.ts). */
  var ST_CLASS = { 'WAIT': 'a', 'BUY NOW': 'g', 'SKIP': 'r', 'NOT ENOUGH DATA': '', 'CHECKING': '', 'MISSED': '' };
  var ST_WORD = { 'WAIT': 'Wait', 'BUY NOW': 'Entry OK', 'SKIP': 'Avoid', 'NOT ENOUGH DATA': 'Not enough data', 'CHECKING': 'Checking', 'MISSED': 'Not re-checked' };
  function devnetTx(tx, label) { return tx ? '<a href="https://explorer.solana.com/tx/' + encodeURIComponent(tx) + '?cluster=devnet" target="_blank" rel="noopener">' + esc(label || 'devnet memo ↗') + '</a>' : ''; }
  function b58(x) { return typeof x === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,48}$/.test(x); }
  function minsLeft(iso) { return Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / 60000)); }
  function px(x) {
    if (!isNum(x) || x <= 0) return '—';
    if (x >= 1) return '$' + x.toFixed(2);
    var d = Math.max(2, -Math.floor(Math.log10(x)) + 2);
    return '$' + x.toFixed(Math.min(d, 12));
  }
  function renderStrategy(st) {
    S.st = st;
    if (!st || !st.locked) {
      $('st-list').innerHTML = '<div class="card">Guardian is locking the entry-timing rules ' + esc(st && st.rules ? st.rules.version : '') + ' on Solana devnet first. Verdicts start after that, so no rule can be tuned to the results.</div>';
      $('st-detail').innerHTML = ''; $('st-test').innerHTML = '<div class="card muted small">Nothing computed before the lock.</div>';
      return;
    }
    var toks = st.tokens || [];
    if (!toks.length) {
      $('st-list').innerHTML = '<div class="card">No token flagged since the rules were locked ' + esc(fmtTime(st.rules.lockedAt)) + '. The next flag shows here with a 30-minute wait.</div>';
      $('st-detail').innerHTML = '';
    } else {
      var pick = toks.filter(function (t) { return t.episode === S.stSel; })[0] || toks.filter(function (t) { return t.state === 'WAIT'; })[0] || toks.filter(function (t) { return t.state === 'BUY NOW' && !t.replay; })[0] || toks.filter(function (t) { return !t.lowConfidence; })[0] || toks[0];
      S.stSel = pick.episode;
      var called = toks.filter(function (t) { return !t.lowConfidence; });
      var thin = toks.length - called.length;
      var shown = S.stAll ? toks : called.length ? called.slice(0, 6) : toks.slice(0, 3);
      $('st-list').innerHTML = '<div class="st-rows">' + shown.map(function (t) {
        var when = t.state === 'WAIT' ? '<span data-until="' + esc(t.waitEndsAt) + '">re-check in ' + minsLeft(t.waitEndsAt) + ' min</span>' : 'flagged ' + esc(ago(t.flagAt)) + (t.replay ? ' · replay' : '');
        // P0-2: the timing pill is one check, the preset verdict another. Say the preset's word too, so "Entry OK" here never reads against "Wait" in Chat.
        var rt = S.radar && S.radar.tokens ? S.radar.tokens.filter(function (x) { return x.mint === t.mint; })[0] : null;
        if (rt) when += ' · ' + esc(NAMES[S.preset] || 'Balanced') + ' now: ' + esc(TXT.rowVerdict(rt, S.preset).word);
        return '<button type="button" class="st-row' + (t.episode === pick.episode ? ' on' : '') + '" data-ep="' + esc(t.episode) + '">' + avatar(t) +
          '<span class="st-name"><b>' + esc(tokName(t)) + '</b><small>' + when + '</small></span><span class="pill ' + (ST_CLASS[t.state] || '') + '">' + esc(ST_WORD[t.state] || t.state) + '</span></button>';
      }).join('') + '</div>' +
        (toks.length > shown.length || S.stAll ? '<button type="button" class="linkbtn" id="st-all">' + (S.stAll ? 'Show fewer' : 'Show all ' + toks.length + ' from the last 24 h' + (thin ? ' (' + thin + ' on thin data)' : '')) + '</button>' : '');
      document.querySelectorAll('#st-list .st-row').forEach(function (b) {
        b.addEventListener('click', function () { S.stSel = b.getAttribute('data-ep'); renderStrategy(S.st); $('st-detail').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); });
      });
      if ($('st-all')) $('st-all').addEventListener('click', function () { S.stAll = !S.stAll; renderStrategy(S.st); });
      renderStDetail(pick, st);
    }
    renderStTest(st);
    if (!S.stTimer) S.stTimer = setInterval(function () {
      document.querySelectorAll('[data-until]').forEach(function (el) {
        var m = minsLeft(el.getAttribute('data-until'));
        el.textContent = m > 0 ? 're-check in ' + m + ' min' : 're-check at the next cycle';
      });
    }, 30000);
  }
  function stChecksHtml(t) {
    if (!t.checks || !t.checks.length) return '';
    return '<ul class="st-checks">' + t.checks.map(function (c) {
      var icon = c.ok === true ? '✓' : c.ok === false ? '✗' : '?';
      return '<li class="' + (c.ok === true ? 'ok' : c.ok === false ? 'bad' : 'na') + '"><span aria-hidden="true">' + icon + '</span> ' + esc(c.text) + '</li>';
    }).join('') + '</ul>';
  }
  /** "Entry timing" is s1-v2; the preset is p2-v2. Say both, so Buy now here never reads against a preset no elsewhere. */
  function stPresetLine(t) {
    var rt = S.radar && S.radar.tokens ? S.radar.tokens.filter(function (x) { return x.mint === t.mint; })[0] : null;
    var by = (t.presets || []).map(function (p) { return NAMES[p] || p; }).join(', ');
    var P = NAMES[S.preset] || 'Balanced';
    var rv = rt ? TXT.rowVerdict(rt, S.preset) : null;
    var mine = !rv ? '' : rv.word === 'Pass' ? P + ' preset: passes.' : rv.word === 'Wait' ? P + ' preset: not yet' + (rv.gap ? ' (' + rv.gap + ')' : '') + '.' : P + ' preset: ' + rv.word + '.';
    return '<p class="small st-preset">This is entry timing' + (by ? ' after a ' + esc(by) + ' flag' : '') + '. ' + esc(mine) + '</p>';
  }
  function renderStDetail(t, st) {
    var name = esc(tokName(t));
    var cls = ST_CLASS[t.state] || '';
    var line;
    if (t.replay) {
      line = 'Guardian flagged ' + name + ' before the entry-timing rules were locked on devnet, so this is a replay on stored candles, not a live verdict. Only the price check can be replayed. ' +
        (t.state === 'BUY NOW' ? 'At the 30-minute mark the price was at or above the flag price.' : t.state === 'SKIP' ? 'It would have been an Avoid.' : 'There was no candle to replay it on.');
    } else if (t.state === 'WAIT') {
      line = 'Guardian flagged ' + name + ' at ' + esc(fmtTime(t.flagAt, { timeOnly: true })) + '. Don\'t buy yet: it checks again at the first cycle after ' + esc(fmtTime(t.waitEndsAt, { timeOnly: true })) +
        ' (<span data-until="' + esc(t.waitEndsAt) + '">re-check in ' + minsLeft(t.waitEndsAt) + ' min</span>). It will look for: price at or above the flag price, liquidity not down more than 10%, and at least as many buys as sells in the last 30 minutes.';
    } else if (t.state === 'BUY NOW') {
      var stale = t.buyValidUntil && Date.parse(t.buyValidUntil) < Date.now();
      line = 'All three checks passed at ' + esc(fmtTime(t.checkAt, { timeOnly: true })) + '. ' + (stale ? 'That was over 2 hours ago, so treat it as old: prices move fast.' : 'Good until ' + esc(fmtTime(t.buyValidUntil, { timeOnly: true })) + '.') + ' Still size small: rugs can come later.';
    } else if (t.state === 'SKIP') {
      line = 'Guardian re-checked ' + name + ' at ' + esc(fmtTime(t.checkAt, { timeOnly: true })) + ' and it failed. Avoid it.';
    } else if (t.lowConfidence) {
      line = 'Guardian flagged ' + name + ' on thin data (confidence under 50%), so it won\'t call it: no wait, no re-check, not counted in the test.';
    } else if (t.state === 'NOT ENOUGH DATA') {
      line = 'Guardian re-checked ' + name + ' but a number it needs was missing, so it won\'t call it. Missing data is never a pass.';
    } else if (t.state === 'MISSED') {
      line = 'No collector cycle ran in time to re-check ' + name + ', so there is no verdict. It is left out of the test.';
    } else {
      line = 'The 30 minutes are up. Guardian checks ' + name + ' at the next cycle (every 15 minutes).';
    }
    var r = t.read;
    var facts = r && t.replay ? '<div class="small muted">Candle close at ' + esc(fmtTime(r.at, { timeOnly: true })) + ': ' + esc(px(r.priceUsd)) + ' (flag ' + esc(px(t.flagPrice)) + '). Source: GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=5, CoinGecko API.</div>' : r ? '<div class="small muted">Read ' + esc(fmtTime(r.at, { timeOnly: true })) + ': price ' + esc(px(r.priceUsd)) + ' (flag ' + esc(px(t.flagPrice)) + '), liquidity ' + esc(usd(r.liquidityUsd)) + ' (flag ' + esc(usd(t.flagLiquidity)) + '), ' +
      (isNum(r.buys) ? esc(r.buys) + ' buys / ' + esc(r.sells) + ' sells in 30 min' : 'buys/sells n/a') + '. Source: GET /onchain/networks/solana/pools/{pool}, CoinGecko API.</div>' : '';
    var links = (b58(t.pool) ? '<a href="https://www.geckoterminal.com/solana/pools/' + encodeURIComponent(t.pool) + '" target="_blank" rel="noopener">Pool on GeckoTerminal ↗</a>' : '') +
      (S.radar && S.radar.tokens.some(function (x) { return x.mint === t.mint; }) ? ' · <button type="button" class="linkbtn" id="st-open">Token page</button>' : '');
    var receipt = t.verdictN ? 'Verdict #' + esc(t.verdictN) + ' in Guardian\'s hash-chained verdict log' + (st.chain && st.chain.anchor ? '; log anchored on devnet ' + esc(fmtTime(st.chain.anchor.at, { timeOnly: true })) + ' (' + esc(st.chain.anchor.n) + ' verdicts) · ' + devnetTx(st.chain.anchor.tx) : '; anchored on devnet within the hour') + '.' : '';
    $('st-detail').innerHTML = '<div class="card st-card">' +
      '<div class="st-head">' + avatar(t) + '<div><b>' + name + '</b><small class="muted">' + esc((t.presets || []).map(function (p) { return NAMES[p] || p; }).join(', ')) + ' flagged ' + esc(fmtTime(t.flagAt)) + '</small></div></div>' +
      '<div class="st-word ' + cls + '">' + (t.replay ? '<small class="muted">Replay: </small>' : '') + esc(ST_WORD[t.state] || t.state) + ' <small class="st-sim">Simulation only, not advice</small></div>' +
      '<p class="st-line">' + line + '</p>' + stPresetLine(t) + stChecksHtml(t) +
      (r && !t.replay && isNum(r.buys) ? bsBar(r.buys, r.sells, 'last 30 min') : '') +
      (r && !t.replay ? liqBar(t.flagLiquidity, r.liquidityUsd) : '') + facts +
      '<p class="tiny muted">' + (t.replay ? 'Replay of Guardian\'s price check' : 'Guardian\'s own call') + ' on CoinGecko data, not a CoinGecko field. Simulation only, not advice.' + (receipt ? ' ' + receipt : '') + '</p>' +
      (links ? '<div class="small">' + links + '</div>' : '') +
      '</div>' +
      '<h3>Price since the flag</h3>' + stChart(t) +
      '<h3>Who bought cheaper than you <span class="pill">context, not tested</span></h3>' + stTraders(t);
    if ($('st-open')) $('st-open').addEventListener('click', function () { openDrawer(t.mint); });
  }
  function stChart(t) {
    var c = (t.candles || []).filter(function (k) { return k[2] > 0 && k[3] > 0; });
    if (c.length < 2) return '<div class="card muted small">The 5-minute candles for this pool arrive within the hour: the collector stores them for every flag.</div>';
    var W = 600, H = 220, padL = 6, padR = 58, padT = 10, padB = 22;
    var t0 = c[0][0], t1 = Math.max(c[c.length - 1][0] + 300, Date.parse(t.waitEndsAt) / 1000 + 300);
    var lo = Infinity, hi = 0;
    c.forEach(function (k) { lo = Math.min(lo, k[3]); hi = Math.max(hi, k[2]); });
    if (isNum(t.flagPrice) && t.flagPrice > 0) { lo = Math.min(lo, t.flagPrice); hi = Math.max(hi, t.flagPrice); }
    if (hi <= lo) hi = lo * 1.01;
    var L = Math.log, ll = L(lo), lh = L(hi);
    var x = function (sec) { return padL + (sec - t0) / (t1 - t0) * (W - padL - padR); };
    var y = function (p) { return padT + (lh - L(p)) / (lh - ll) * (H - padT - padB); };
    var bw = Math.max(1.5, Math.min(8, (W - padL - padR) / ((t1 - t0) / 300) * 0.7));
    var g = c.map(function (k) {
      var up = k[4] >= k[1], col = up ? 'var(--green)' : 'var(--red)', cx = x(k[0] + 150);
      var yo = y(k[1]), yc = y(k[4]);
      return '<line x1="' + cx.toFixed(1) + '" x2="' + cx.toFixed(1) + '" y1="' + y(k[2]).toFixed(1) + '" y2="' + y(k[3]).toFixed(1) + '" stroke="' + col + '" stroke-width="1"/>' +
        '<rect x="' + (cx - bw / 2).toFixed(1) + '" y="' + Math.min(yo, yc).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, Math.abs(yc - yo)).toFixed(1) + '" fill="' + col + '"/>';
    }).join('');
    var fx = x(Date.parse(t.flagAt) / 1000), wx = x(Date.parse(t.waitEndsAt) / 1000);
    var marks = '<line x1="' + fx.toFixed(1) + '" x2="' + fx.toFixed(1) + '" y1="' + padT + '" y2="' + (H - padB) + '" stroke="var(--ink)" stroke-dasharray="3 3"/><text x="' + (fx + 3).toFixed(1) + '" y="' + (H - 8) + '" class="ct">Flagged</text>' +
      (wx < W - padR ? '<line x1="' + wx.toFixed(1) + '" x2="' + wx.toFixed(1) + '" y1="' + padT + '" y2="' + (H - padB) + '" stroke="var(--amber)" stroke-dasharray="3 3"/><text x="' + (wx + 3).toFixed(1) + '" y="' + (padT + 10) + '" class="ct">Re-check</text>' : '');
    if (isNum(t.flagPrice) && t.flagPrice > 0) {
      var fy = y(t.flagPrice);
      marks += '<line x1="' + padL + '" x2="' + (W - padR) + '" y1="' + fy.toFixed(1) + '" y2="' + fy.toFixed(1) + '" stroke="var(--ink3)" stroke-dasharray="2 4"/><text x="' + (W - padR + 4) + '" y="' + (fy + 4).toFixed(1) + '" class="ct">flag price</text>';
    }
    var tt = t.topTraders;
    if (tt && tt.traders) {
      tt.traders.filter(function (w) { return w.balance > 0 && isNum(w.avgBuyUsd) && w.avgBuyUsd > 0; }).forEach(function (w) {
        var yy = y(Math.min(hi, Math.max(lo, w.avgBuyUsd)));
        marks += '<circle cx="' + (W - padR + 8) + '" cy="' + yy.toFixed(1) + '" r="3" fill="var(--ink2)" opacity=".7"><title>A top trader\'s average buy ' + esc(px(w.avgBuyUsd)) + '</title></circle>';
      });
    }
    var axis = '<text x="' + (W - padR + 4) + '" y="' + (padT + 8) + '" class="ct">' + esc(px(hi)) + '</text><text x="' + (W - padR + 4) + '" y="' + (H - padB) + '" class="ct">' + esc(px(lo)) + '</text>';
    return '<div class="card st-chart"><svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="5-minute price candles since one hour before the flag, log scale">' + g + marks + axis + '</svg>' +
      '<p class="tiny muted">5-minute candles, log scale; dots on the right are where top traders who still hold bought on average. Source: GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=5, CoinGecko API' + (t.candlesFetchedAt ? ', read ' + esc(fmtTime(t.candlesFetchedAt, { timeOnly: true })) : '') + '.</p></div>';
  }
  function stTraders(t) {
    var s = t.topTraders;
    if (!s) return '<div class="card muted small">' + (t.state === 'SKIP' || t.state === 'MISSED' || t.lowConfidence ? 'Not read for tokens Guardian skipped or could not call.' : 'Guardian reads the top traders within the next cycle.') + '</div>';
    if (!s.counted) return '<div class="card muted small">CoinGecko returned no top traders for this token yet.</div>';
    var head = s.holdingBelowNow > 0
      ? s.holdingBelowNow + ' of the top ' + s.counted + ' wallets still hold tokens they bought cheaper than now' + (isNum(s.medianMultiple) ? ', a median ' + n1(s.medianMultiple) + '× lower' : '') + '. Together they hold about ' + usd(s.heldAtProfitUsd) + ' at today\'s price that they could sell into you.'
      : s.stillHolding + ' of the top ' + s.counted + ' wallets still hold, and none bought cheaper than now.';
    var rows = s.traders.slice(0, 5).map(function (w) {
      var addr = shortMint(w.address);
      var a = w.explorerUrl ? '<a href="' + esc(w.explorerUrl) + '" target="_blank" rel="noopener">' + esc(addr) + '</a>' : esc(addr);
      return '<div class="kvrow"><span>' + a + '</span><b>' + esc(w.balance > 0 ? 'holds, avg buy ' + px(w.avgBuyUsd) : 'sold out') + '</b></div>';
    }).join('');
    return '<div class="card"><p class="st-line" style="margin-top:0">' + esc(head) + '</p>' + rows +
      '<p class="tiny muted">Top traders by PnL from GET /onchain/networks/solana/tokens/{mint}/top_traders, CoinGecko API, read ' + esc(fmtTime(s.at, { timeOnly: true })) + (s.botsLeftOut ? '; ' + s.botsLeftOut + ' bot wallet' + (s.botsLeftOut === 1 ? '' : 's') + ' (over 1,500 trades) left out' : '') + '. No wallet is labelled smart money. This is context, not part of the verdict.</p></div>';
  }
  function stBox(b, title, note) {
    if (!b) return '';
    var early = b.tooEarly;
    var rug = b.rugsE0 ? b.rugsDodged + ' of ' + b.rugsE0 : '—';
    var run = b.runsE0 ? b.runsMissed + ' of ' + b.runsE0 : '—';
    var med = isNum(b.medianDiff) ? (b.medianDiff > 0 ? '+' : '') + n1(b.medianDiff) + ' pts' : '—';
    var ci = b.diffCi ? '95% CI ' + n1(b.diffCi[0]) + ' to ' + n1(b.diffCi[1]) : 'no interval yet';
    var status = early
      ? '<div class="banner" style="margin:0 0 10px"><b>' + esc(b.resolved) + ' of ' + MIN_N + ' resolved, too early to call.</b> ' + esc(b.open) + ' still inside their 24 hours' + (b.unscored ? ', ' + esc(b.unscored) + ' without usable candles' : '') + '.</div>'
      : '';
    return '<div class="card st-box"><b>' + esc(title) + '</b><p class="tiny muted" style="margin:2px 0 10px">' + esc(note) + '</p>' + status +
      '<div class="stats">' +
      stat('Resolved tokens', b.resolved, b.open + ' still open') +
      stat('Rugs dodged', rug, 'rugs after buying at the flag that waiting skipped' + (b.dodgeCi && b.rugsE0 ? ' · 95% CI ' + Math.round(b.dodgeCi[0]) + '–' + Math.round(b.dodgeCi[1]) + '%' : '')) +
      stat('Runs missed', run, '2× runs after the flag that waiting skipped') +
      stat('Waiting vs buying at once', med, 'median per token, after costs · ' + ci) +
      '</div></div>';
  }
  function renderStTest(st) {
    var bt = st.backtest;
    if (!bt) { $('st-test').innerHTML = ''; return; }
    var rules = 'Rules ' + esc(st.rules.version) + ' locked on Solana devnet ' + esc(fmtTime(st.rules.lockedAt)) + ' before any result was computed · ' + devnetTx(st.rules.lockTx, 'memo ↗');
    $('st-test').innerHTML = '<p class="muted small" style="margin-top:-4px">Each token is tested twice on the same 5-minute candles: buy $' + esc(bt.positionUsd) + ' at the flag, or follow Guardian\'s verdict (a skip keeps the cash at 0%). Both sell at the rug line (−80% within 6 h) or after 24 h, with ' + esc(bt.costPct) + '% round-trip costs.</p>' +
      stBox(bt.live, 'Live verdicts', 'Tokens flagged after the lock, re-checked live at 30 minutes.') +
      stBox(bt.replay, 'Replay of earlier flags (labelled)', bt.replay && bt.replay.label ? bt.replay.label + '.' : '') +
      '<p class="tiny muted">' + rules + '. Under ' + MIN_N + ' resolved tokens the numbers are shown as counts only. Candles: GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=5, CoinGecko API.</p>';
  }
  function loadPresetBlock() {
    $('preset-seg').innerHTML = PRESETS.map(function (p) { return '<button type="button" data-p="' + p + '"' + (p === S.preset ? ' class="on"' : '') + '>' + NAMES[p] + '</button>'; }).join('');
    document.querySelectorAll('#preset-seg button').forEach(function (b) {
      b.addEventListener('click', function () { S.preset = b.getAttribute('data-p'); store('preset', S.preset); loadStrategy(); if (S.radar) { renderRadar(); renderTry(S.radar); } });
    });
    Promise.all([get('config'), get('backtest'), get('flags'), get('decisions')]).then(function (p) {
      renderPreset(p[0]);
      renderMetrics(p[1]);
      renderReplay(p[2].flags || []);
      renderDecisions(p[3].decisions || []);
    }, function () { $('metrics').innerHTML = errBox('Could not load the track record.'); });
  }
  function renderPreset(cfg) {
    var p = cfg.presets[S.preset];
    var desc = { safe: 'Only tokens with high Safety and a strong run starting.', balanced: 'Young organic runners, clear scams filtered out.', degen: 'The earliest runners. Higher risk; measured dangers are still blocked.' };
    $('preset-card').innerHTML = '<b>' + NAMES[S.preset] + '</b> <span class="muted small" title="' + esc(cfg.version + ' / ' + cfg.decisionVersion) + '">rules locked on devnet</span><div class="small" style="margin-top:4px">' + desc[S.preset] + '</div>' +
      '<div class="rules"><span>Min Safety <b>' + p.safetyMin + '</b></span><span>Min Upside <b>' + p.opportunityMin + '</b></span><span>Max price impact <b>' + cfg.priceImpactLimitsPct[S.preset] + '%</b></span><span>Confidence below 50 <b>Not enough data</b></span><span>Measured danger <b>Block</b></span></div>';
  }
  /** "k of N" with honest small-sample wording; null k/N reads as Collecting data. */
  function kOfN(k, n, what) {
    if (!isNum(n) || n <= 0 || !isNum(k)) return { big: 'Collecting data', small: 'nothing resolved yet', early: true };
    var ci = wilson(k, n);
    var ciTxt = ci ? '95% CI ' + ci[0] + '–' + ci[1] + '%' : '';
    if (n < MIN_N) return { big: k + ' of ' + n, small: what + ' · too early to call · ' + ciTxt, early: true };
    return { big: n1(k / n * 100) + '%', small: k + ' of ' + n + ' ' + what + ' · ' + ciTxt, early: false };
  }
  function kFromPct(pct, n) { return isNum(pct) && isNum(n) ? Math.round(pct / 100 * n) : null; }
  function kvrow(label, val, note) {
    return '<div class="kvrow"><span>' + esc(label) + (note ? '<small class="muted" style="display:block">' + esc(note) + '</small>' : '') + '</span><b>' + esc(val) + '</b></div>';
  }
  function renderMetrics(bt) {
    if (!bt.chainOk) { $('metrics').innerHTML = errBox('The flag hash chain did not verify, so the track record is not shown.'); return; }
    var pr = bt.presets[S.preset], m = pr.full;
    var runs = isNum(m.runs) ? m.runs : kFromPct(m.precision, m.nResolved);
    var hr = kOfN(m.nResolved ? runs : null, m.nResolved, 'resolved ran 2×');
    var nOpen = isNum(m.nOpen) ? m.nOpen : m.nFlags - m.nResolved;
    var b = bt.baselines || {}, rc = bt.recall || {};
    var rnd = kOfN(kFromPct(b.randomPrecision, b.randomN), b.randomN, 'ran 2×');
    var trd = kOfN(kFromPct(b.trendingPrecision, b.trendingN), b.trendingN, 'ran 2×');
    var rec = kOfN(rc.universeRuns ? rc.flaggedFirst : null, rc.universeRuns, 'runners flagged first');
    var refused = (bt.lowConfidenceDegenRugs || []).length;
    var lead = !runs ? { big: '—', small: 'no 2× run yet to measure' } :
      { big: isNum(m.medianLeadMin) ? m.medianLeadMin + ' min' : '—', small: 'flag to first 1.5× · from ' + runs + ' run' + (runs === 1 ? '' : 's') + (runs < 5 ? ', too early to call' : '') };
    var status = '';
    if (m.nResolved < MIN_N) {
      status = '<div class="banner" style="margin-bottom:10px"><b>Collecting data.</b> ' + m.nResolved + ' of ' + m.nFlags + ' ' + NAMES[S.preset] + ' flags resolved; a hit rate is called at ' + MIN_N + ' resolved. ' +
        nOpen + ' still open' + (m.nextResolveAt ? ', the next window closes ' + esc(fmtTime(m.nextResolveAt)) : '') + '. Numbers below update every cycle with no change to the rules.</div>';
    }
    var conf = (m.byConfidence || []).filter(function (c) { return c.n > 0; }).map(function (c) {
      var label = { high: 'Safety confidence 80+', mid: 'Safety confidence 50–79', low: 'Safety confidence below 50', unknown: 'Safety confidence unknown' }[c.bucket] || c.bucket;
      var nr = isNum(c.nResolved) ? c.nResolved : null;
      var r = nr === null ? { big: isNum(c.precision) ? n1(c.precision) + '%' : 'Collecting data', small: '' } : kOfN(nr ? (isNum(c.runs) ? c.runs : kFromPct(c.precision, nr)) : null, nr, 'resolved ran 2×');
      return kvrow(label, r.big, c.n + ' flag' + (c.n === 1 ? '' : 's') + (r.small ? ' · ' + r.small : ''));
    }).join('');
    var html = status + '<div class="stats">' +
      stat('Flags', m.nFlags, m.nResolved + ' resolved · ' + nOpen + ' still open') +
      stat('Ran 2×', hr.big, hr.small) +
      stat('Median lead', lead.big, lead.small) +
      stat(S.preset === 'degen' ? 'Rugs held back' : 'Blocked, then rugged', S.preset === 'degen' ? refused : m.rugsAvoided, S.preset === 'degen' ? 'flagged under 50% confidence, later rugged; Guardian answered Not enough data' : 'tokens blocked for a measured danger that later rugged') +
      '</div>' +
      '<div class="card small">' +
      kvrow('Baseline: random pick', rnd.big, rnd.small) +
      kvrow('Baseline: CoinGecko trending', trd.big, trd.small) +
      kvrow('Recall: tracked runners Guardian flagged first', rec.big, rec.small) +
      conf +
      kvrow('Late flags (rose 50% in the hour before)', isNum(m.pctLate) ? Math.round(m.pctLate / 100 * m.nFlags) + ' of ' + m.nFlags : '—') +
      kvrow('False blocks (blocked, then ran)', m.falseBlocks) +
      kvrow('Light-scoring flags (counted separately)', pr.light.nFlags) +
      '<div class="kvrow" style="border:0"><span>Flag log</span><b>' + bt.flagRows + ' flags · hash chain verified · outcome checker ' + esc((bt.checkerVersions || []).map(function (c) { return c.version; }).filter(function (v, i, a) { return a.indexOf(v) === i; }).join(', ') || '—') + '</b></div></div>' +
      '<p class="small muted">Logged ' + esc(fmtDate(bt.windowStart)) + ' to ' + esc(fmtTime(bt.windowEnd)) + '. A flag resolves 24h after it fires, or earlier on a RUG. Below ' + MIN_N + ' resolved, results show as "k of N" with a 95% Wilson interval. Reproduce with <code>npm run backtest</code>.</p>';
    $('metrics').innerHTML = html;
  }
  function renderReplay(flags) {
    var fl = flags.filter(function (f) { return f.preset === S.preset; }).sort(function (a, b) { return Date.parse(a.ts) - Date.parse(b.ts); });
    var end = S.mode === 'snapshot' && S.meta ? Date.parse(S.meta.exportedAt) : Date.now();
    var start = end - 24 * 3600000;
    var el = $('replay');
    if (fl.length === 0) { el.innerHTML = errBox('No ' + NAMES[S.preset] + ' flags or blocks in the logged 24 hours.'); return; }
    el.innerHTML = '<div class="replay-bar"><button class="btn primary" type="button" id="play">▶ Play</button><input type="range" min="0" max="1000" value="' + S.replayT + '" id="scrub" aria-label="Replay time"><span class="replay-clock" id="clock"></span></div>' +
      '<div class="tl" id="tl">' + fl.map(function (f, i) {
        var x = Math.max(0, Math.min(100, (Date.parse(f.ts) - start) / (end - start) * 100));
        return '<i class="' + (f.kind === 'block' ? 'block' : 'flag') + '" data-i="' + i + '" style="left:' + x.toFixed(2) + '%"></i>';
      }).join('') + '<b id="head"></b></div><div id="events"></div>';
    function draw() {
      var now = start + (end - start) * S.replayT / 1000;
      $('clock').textContent = fmtTime(new Date(now).toISOString());
      $('head').style.left = (S.replayT / 10) + '%';
      var shown = fl.filter(function (f) { return Date.parse(f.ts) <= now; });
      document.querySelectorAll('#tl i').forEach(function (t) { t.classList.toggle('shown', Date.parse(fl[+t.getAttribute('data-i')].ts) <= now); });
      var rows = shown.slice().reverse().slice(0, 12).map(function (f) {
        var o = f.outcome;
        var st = o ? o.status : 'PENDING';
        var cls = st === 'RUN' ? 'g' : st === 'RUG' ? 'r' : 'a';
        var extra = o && st === 'RUN' && isNum(o.peakMultiple) ? ' · peak ' + n1(o.peakMultiple) + '×' + (isNum(o.leadTimeMin) ? ' · lead ' + o.leadTimeMin + ' min' : '') : o && o.late ? ' · late' : '';
        var anchor = f.anchor ? ' · <a href="' + esc(f.anchor.explorerUrl) + '" target="_blank" rel="noopener">anchored ↗</a>' : '';
        return '<tr class="fade-in"><td>' + esc(fmtTime(f.ts, { timeOnly: true })) + '</td><td><b>' + esc(f.symbol || shortMint(f.mint)) + '</b><br><small class="muted">' + replayLabel(f) + ' · Safety ' + n1(f.safety) + ' (conf ' + n1(f.safetyConfidence) + ')</small></td>' +
          '<td><span class="pill ' + cls + '">' + st + '</span><small class="muted">' + extra + '</small>' + anchor + '</td></tr>';
      }).join('');
      $('events').innerHTML = shown.length === 0 ? '<p class="muted small">Press play to watch the day unfold.</p>' :
        '<div class="tbl-wrap"><table><thead><tr><th>Time</th><th>Token</th><th>Outcome (checked later)</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
        '<p class="small muted">' + shown.length + ' of ' + fl.length + ' events so far.</p>';
    }
    $('scrub').addEventListener('input', function () { S.replayT = +this.value; draw(); });
    $('play').addEventListener('click', function () {
      var b = this;
      if (S.timer) { clearInterval(S.timer); S.timer = null; b.textContent = '▶ Play'; return; }
      if (S.replayT >= 1000) S.replayT = 0;
      b.textContent = '❚❚ Pause';
      S.timer = setInterval(function () {
        S.replayT = Math.min(1000, S.replayT + 8);
        var sc = $('scrub');
        if (!sc) { clearInterval(S.timer); S.timer = null; return; }
        sc.value = S.replayT;
        draw();
        if (S.replayT >= 1000) { clearInterval(S.timer); S.timer = null; b.textContent = '▶ Play'; }
      }, 100);
    });
    draw();
  }
  function renderDecisions(ds) {
    var el = $('decisions');
    if (ds.length === 0) { el.innerHTML = errBox('No decisions yet. Ask about a token in Chat to create one.'); return; }
    var groups = [];
    ds.forEach(function (d) {
      var last = groups[groups.length - 1];
      if (last && last.d.mint === d.mint && last.d.preset === d.preset && last.d.verdict === d.verdict) { last.n += 1; return; }
      groups.push({ d: d, n: 1 });
    });
    el.innerHTML = '<div class="tbl-wrap"><table><thead><tr><th>Time</th><th>Token</th><th>Preset</th><th>Decision</th><th class="num hide-m">Price impact</th><th>Receipt</th></tr></thead><tbody>' +
      groups.slice(0, 15).map(function (g) {
        var d = g.d;
        var v = d.verdict === 'allow' ? 'Allow' : d.verdict === 'block' ? 'Block' : 'Not enough data';
        var imp = d.quote && isNum(d.quote.priceImpactPct) ? n1(d.quote.priceImpactPct) + '% / ' + d.priceImpactLimitPct + '%' : '—';
        return '<tr><td>' + esc(fmtTime(d.decidedAt)) + '</td><td><b>' + esc(d.symbol || shortMint(d.mint)) + '</b>' + (g.n > 1 ? ' <small class="muted">asked ' + g.n + '×</small>' : '') + '</td><td>' + esc(NAMES[d.preset] || d.preset) + '</td>' +
          '<td><span class="verdict ' + esc(d.verdict) + '">' + v + '</span></td><td class="num hide-m">' + esc(imp) + '</td>' +
          '<td>' + (d.explorerUrl ? '<a href="' + esc(d.explorerUrl) + '" target="_blank" rel="noopener">devnet ↗</a>' : '<span class="muted">pending</span>') + '</td></tr>';
      }).join('') + '</tbody></table></div><p class="small muted">Each decision is hashed and written as a memo on Solana devnet. Repeated identical decisions are grouped.</p>';
  }

  /* ---------- settings ---------- */
  function loadSettings() {
    var el = $('settings-body');
    function row(k, v) { return '<div class="kvrow"><span>' + esc(k) + '</span><b>' + v + '</b></div>'; }
    function yn(x) { return x ? '<span class="pill g">Yes</span>' : '<span class="pill">No</span>'; }
    if (S.mode === 'snapshot') {
      var m = S.meta;
      el.innerHTML = row('Mode', 'Snapshot (read-only)') + row('Exported', esc(fmtTime(m.exportedAt))) + row('Radar scored', esc(fmtTime(m.radarAt))) +
        row('Flags in the log', esc(m.flagRows)) + row('Flag hash chain', m.chainOk ? 'verified' : 'NOT verified') +
        row('Source', S.base === RAW ? 'guardian-data branch (updated by the collector)' : 'copy bundled with this page') +
        row('Live AI chat', S.bridge && S.bridge.chat ? 'On · ' + esc(S.bridge.model || 'AI') : 'Off') +
        row('Live CoinGecko reads', S.bridge && S.bridge.coingecko ? (S.bridge.brake ? 'Paused to save quota' : 'On · cached ' + esc(S.bridge.cacheSec || 60) + ' s') : 'Off') +
        row('Your time zone', esc(TZ));
      appendPlanCard(el);
      return;
    }
    if (S.mode !== 'live') { el.innerHTML = '<p class="muted">No data source reached.</p>'; return; }
    fetchJSON('/api/status', 8000).then(function (s) {
      S.status = s;
      var w = s.devnetWallet || {};
      el.innerHTML = row('Mode', 'Live (local server)') + row('CoinGecko API key', yn(s.keys.coingecko)) + row('CoinGecko plan', esc(s.tier === 'pro' ? 'Analyst' : s.tier === 'demo' ? 'Demo (limited data)' : 'not connected')) +
        row('Gemini key (AI chat)', yn(s.keys.gemini)) + row('Chat model', esc(s.chatModel || 'none: answers come from radar data')) +
        row('Devnet receipt wallet', esc(w.address ? shortMint(w.address) : 'not set')) + row('Devnet balance', isNum(w.balanceSol) ? n1(w.balanceSol) + ' SOL' : '—') +
        row('Your time zone', esc(TZ)) + '<p class="small muted">Key values are never sent to the browser. No mainnet transactions, ever.</p>';
      appendPlanCard(el);
    }, function () { el.innerHTML = errBox('Could not load settings.'); });
  }

  // Which checks ran on which CoinGecko data, read from today's radar.
  // "Ran" means today's rows carry that data; nothing here is assumed.
  var CHECKS = [
    ['Discovery: trending and new Solana pools', 'Demo', function (t) { return true; }],
    ['Price, liquidity, volume, launchpad progress', 'Demo', function (t) { return isNum(t.priceUsd); }],
    ['Last hour buyers vs sellers, 5m / 1h / 24h change', 'Demo', function (t) { return !!t.market; }],
    ['GT score, mint / freeze authority, dev holding, socials', 'Demo', function (t) { return !!t.info; }],
    ['Holder count and top-holder concentration (Safety)', 'Analyst', function (t) { return isNum(t.holders); }],
    ['Holder growth over 7 days (Upside)', 'Analyst', function (t) { return t.scoring === 'full' && isNum(t.holders); }]
  ];
  function appendPlanCard(el) {
    var draw = function (rd) {
      var toks = (rd && rd.tokens) || [];
      var rows = CHECKS.map(function (c) {
        var n = toks.filter(c[2]).length;
        return '<div class="kvrow"><span>' + esc(c[0]) + ' <small class="muted">· ' + esc(c[1]) + (c[1] === 'Demo' ? ' (free) and up' : ' plan and up') + '</small></span><b>' + (toks.length ? n + ' of ' + toks.length : '—') + '</b></div>';
      }).join('');
      var box = document.createElement('div');
      box.innerHTML = '<h3 style="margin-top:14px">Which checks ran today</h3><div class="card" style="padding:4px 12px">' + rows +
        '<p class="small muted" style="margin:6px 0">Tokens in today\'s radar that carry each kind of data. Without the Analyst-plan holder data Guardian answers Not enough data more often; it never guesses. Data by CoinGecko API.</p></div>';
      el.appendChild(box);
    };
    if (S.radar) draw(S.radar); else get('radar').then(function (rd) { S.radar = rd; draw(rd); }, function () { draw(null); });
  }

  /* ---------- boot ---------- */
  detect().then(function () {
    showMode();
    var start = (location.hash || '').slice(1);
    start = ALIAS[start] || start;
    show(['agent', 'positions', 'chat', 'radar', 'wallet', 'docs', 'settings'].indexOf(start) >= 0 ? start : 'agent');
    if (window.GuardianWallet && typeof window.GuardianWallet.startAlerts === 'function') window.GuardianWallet.startAlerts(get);
  });
})();
