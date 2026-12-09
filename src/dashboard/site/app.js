/* Guardian AI dashboard (final design, Draft D). One page, no framework.
 *
 * Data: the JSON the collector exports to the guardian-data branch every
 * 15 minutes (else the copy bundled with the page, else the local
 * server's read-only API). Every number on screen comes from those files;
 * no verdict is re-derived here (preset verdicts come from the engine).
 * Live answers (AI chat, a live read of an unscored token) go through
 * the public bridge, a small server that keeps the CoinGecko and AI keys.
 * No key or secret is ever in this file.
 */
(function () {
  'use strict';

  var RAW = 'https://raw.githubusercontent.com/gorustt/long-tail-rebalancer/guardian-data/snapshot/';
  // The local server (README) serves these itself; the rest come from the export.
  var LIVE = { radar: '/api/radar', watch: '/api/watch', pages: '/api/pages', scoreboard: '/api/scoreboard', config: '/api/config' };
  var FILES = ['radar', 'activity', 'portfolio', 'watch', 'exitcheck', 'agent', 'pages', 'scoreboard', 'config'];
  var PRESETS = ['safe', 'balanced', 'degen'];
  var NAMES = { safe: 'Safe', balanced: 'Balanced', degen: 'Degen' };
  // The locked preset thresholds (config p3-v1); config.json, when read, wins.
  var CFG = { safe: { safetyMin: 85, opportunityMin: 70 }, balanced: { safetyMin: 70, opportunityMin: 60 }, degen: { safetyMin: 50, opportunityMin: 50 } };
  var MIN_N = 30;
  var ATT = '<span class="att">On-chain data provided by <a href="https://www.geckoterminal.com" target="_blank" rel="noopener">GeckoTerminal</a> · Powered by <a href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener">CoinGecko API</a></span>';
  /* Public bridge (P0-8): its address comes from the page's guardian-api meta tag, set at deploy time. */
  var API = (function () {
    var m = document.querySelector('meta[name="guardian-api"]');
    var u = m ? String(m.getAttribute('content') || '').trim().replace(/\/+$/, '') : '';
    return /^https:\/\/[a-z0-9.-]+(\/[A-Za-z0-9._-]+)*$/i.test(u) ? u : '';
  })();
  var TZ = 'UTC';
  try { TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { TZ = 'UTC'; }
  var TXT = window.GuardianText;

  var S = { mode: null, base: null, meta: null, bridge: null, cache: {}, preset: store('preset') || 'balanced', view: 'home', rf: 'trend', rs: 'trend', tw: 'h24' };
  if (PRESETS.indexOf(S.preset) < 0) S.preset = 'balanced';
  /* The model every view draws from, built once per load from the real files. */
  var D = { T: [], by: {}, feed: [], alerts: [], pf: null, act: null, raw: {} };

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id); }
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
  function usd(v) {
    if (!isNum(v)) return '—';
    var a = Math.abs(v), s = v < 0 ? '−$' : '$';
    if (a >= 1e9) return s + (a / 1e9).toFixed(1) + 'B';
    if (a >= 1e6) return s + (a / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return s + (a / 1e3).toFixed(1) + 'K';
    if (a >= 1) return s + a.toFixed(2);
    if (a === 0) return '$0';
    return s + a.toPrecision(3);
  }
  function dollars(v) { return isNum(v) ? '$' + Math.round(v).toLocaleString('en-US') : '—'; }
  function money(v) { return isNum(v) ? (v < 0 ? '−$' : '+$') + Math.abs(Math.round(v)).toLocaleString('en-US') : '—'; }
  function pct(n) {
    if (!isNum(n)) return '—';
    var a = Math.abs(n);
    return (n > 0 ? '+' : n < 0 ? '−' : '') + (a >= 100 ? Math.round(a).toLocaleString('en-US') : a.toFixed(1)) + '%';
  }
  function minus(s) { return String(s == null ? '' : s).replace(/(^|[\s(])-(?=\$?\d)/g, '$1−'); }
  function age(h) {
    if (!isNum(h)) return '—';
    var d = h / 24;
    return h < 1 ? Math.max(1, Math.round(h * 60)) + 'm' : h < 24 ? Math.round(h) + 'h' : d < 30 ? Math.round(d) + 'd' : d < 365 ? Math.round(d / 30) + 'mo' : Math.round(d / 365) + 'y';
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
  function hhmm(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    try { return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(d); } catch (e) { return d.toISOString().slice(11, 16); }
  }
  function when(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    var s;
    try { s = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(d); } catch (e) { s = d.toISOString().slice(0, 16).replace('T', ' '); }
    return s.replace(',', '') + ' ' + zoneName(d);
  }
  function ago(iso) {
    var ms = Date.now() - Date.parse(iso);
    if (!isFinite(ms)) return '';
    var m = Math.max(0, Math.round(ms / 60000));
    if (m < 60) return m + ' min ago';
    var h = Math.round(m / 60);
    return h < 48 ? h + 'h ago' : Math.round(h / 24) + ' days ago';
  }
  function short(m) { return m && m.length > 10 ? m.slice(0, 4) + '…' + m.slice(-4) : (m || ''); }
  function masked(sym) { return String(sym || '').indexOf('*') >= 0; }
  /** A masked name keeps a short mint beside it; a name never shows alone as stars. */
  function nameOf(t) { return masked(t.sym) ? (t.sym.indexOf('·') > 0 ? t.sym : String(t.sym).split(' ')[0] + ' · ' + short(t.mint)) : (t.sym || short(t.mint)); }
  function cap(s) { s = String(s || ''); return s.charAt(0).toUpperCase() + s.slice(1); }
  function logoUrl(u) { return typeof u === 'string' && /^https:\/\/([a-z0-9-]+\.)*(coingecko|geckoterminal)\.com\//i.test(u) ? u : null; }
  function initials(t) { return nameOf(t).replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?'; }
  function avatar(t, cls) {
    var u = !masked(t.sym) && logoUrl(t.img);
    return '<span class="' + (cls || 'av') + '">' + esc(initials(t)) + (u ? '<img alt="" src="' + esc(u) + '" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">' : '') + '</span>';
  }
  function explorer(tx) { return /^[1-9A-HJ-NP-Za-km-z]{60,100}$/.test(String(tx || '')) ? 'https://explorer.solana.com/tx/' + tx + '?cluster=devnet' : null; }
  function txLink(tx, label) { var u = explorer(tx); return u ? '<a href="' + u + '" target="_blank" rel="noopener">' + esc(label || 'View on Solana Explorer') + '</a>' : ''; }
  function reduceMotion() { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
  function inline(s) { return esc(s).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>'); }
  function md(text) {
    var lines = String(text || '').split('\n'), out = '', list = false;
    for (var i = 0; i < lines.length; i++) {
      var t = lines[i].trim();
      if (/^[-*•]\s+/.test(t)) { if (!list) { out += '<ul>'; list = true; } out += '<li>' + inline(t.replace(/^[-*•]\s+/, '')) + '</li>'; continue; }
      if (list) { out += '</ul>'; list = false; }
      if (t) out += '<p>' + inline(t.replace(/^#+\s*/, '')) + '</p>';
    }
    return out + (list ? '</ul>' : '');
  }
  function toast(msg) {
    var el = $('toast');
    el.textContent = msg; el.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(function () { el.hidden = true; }, 4000);
  }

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
    if (hit && Date.now() - hit.at < 60000) return hit.p;
    var url = S.mode === 'live' ? (LIVE[name] || RAW + name + '.json') : S.base + name + '.json';
    var p = fetchJSON(url, 15000).catch(function (e) { delete S.cache[name]; throw e; });
    S.cache[name] = { at: Date.now(), p: p };
    return p;
  }
  // Only the loopback staging server injects this marker. Production is unchanged.
  var LOCAL_V3_STAGING=!!document.querySelector('meta[name="guardian-local-staging"][content="1"]');
  function detect() {
    if(LOCAL_V3_STAGING){
      S.mode='snapshot';S.base='snapshot/';
      return fetchJSON('snapshot/meta.json',6000).then(function(m){S.meta=m;},function(){S.mode='offline';});
    }
    var pages = /\.github\.io$/.test(location.hostname) || location.protocol === 'file:';
    var live = pages ? Promise.reject(new Error('pages')) : fetchJSON('/api/status', 5000);
    return live.then(function () { S.mode = 'live'; return fetchJSON(RAW + 'meta.json', 6000).then(function (m) { S.meta = m; }, function () { /* optional */ }); }, function () {
      return fetchJSON(RAW + 'meta.json', 6000).then(function (m) { S.base = RAW; return m; }, function () {
        return fetchJSON('snapshot/meta.json', 6000).then(function (m) { S.base = 'snapshot/'; return m; });
      }).then(function (m) { S.mode = 'snapshot'; S.meta = m; }, function () { S.mode = 'offline'; });
    });
  }
  function bridgeHealth() {
    if(LOCAL_V3_STAGING)return fetchJSON('/api/health',5000).then(function(h){
      S.bridge=h&&h.ok?{ok:true,chat:h.chat===true,coingecko:h.coingecko===true,local:true}:null;
    },function(){S.bridge=null;});
    if (S.mode === 'live') { S.bridge = { ok: true, chat: true, coingecko: false, local: true }; return Promise.resolve(); }
    if (!API) return Promise.resolve();
    return fetchJSON(API + '/api/health', 5000).then(function (h) { S.bridge = h && h.ok ? h : null; }, function () { S.bridge = null; });
  }
  /** Live AI chat (the bridge, or the local server); rejects when off, busy or out of quota. */
  function chatRequest(q, deepMint) {
    var body = { question: q, timeZone: TZ, preset: S.preset, mint: deepMint || LAST || undefined };
    if (deepMint) body.deep = true;
    else if (typeof LAST_POOL_HOURS !== 'undefined' && LAST_POOL_HOURS) body.poolContext = LAST_POOL_HOURS;
    else if (typeof LAST_EXIT !== 'undefined' && LAST_EXIT && LAST === LAST_EXIT.mint) body.exitContext = LAST_EXIT;
    else if (LAST && LAST_MOVE && LAST_MOVE.mint === LAST) body.movementContext = LAST_MOVE;
    else if (!LAST && LAST_MARKET) {
      body.marketContext = LAST_MARKET;
      if (typeof LAST_MARKET_DAYS !== 'undefined' && LAST_MARKET_DAYS) body.marketDays = LAST_MARKET_DAYS;
    } else if (!LAST && typeof LAST_MARKET_PAIR !== 'undefined' && LAST_MARKET_PAIR) {
      body.marketPairContext = LAST_MARKET_PAIR;
    }
    if (!deepMint && typeof LAST_CANDS !== 'undefined' && LAST_CANDS && Date.now() - LAST_CANDS.at < 15 * 60000) body.candidates = LAST_CANDS.mints;
    return body;
  }
  function bridgeChat(q, deepMint) {
    if (!S.bridge || !S.bridge.chat) return Promise.reject(new Error('off'));
    var url = S.bridge.local ? '/api/chat' : API + '/api/chat';
    var ctl = window.AbortController ? new AbortController() : null;
    // Deep Research reads 30 days of candles, the latest trades and the coin page too, so it gets longer.
    var deep = !!deepMint || DEEP_RE.test(q);
    var t = ctl ? setTimeout(function () { ctl.abort(); }, deep ? 45000 : 25000) : null;
    var body = chatRequest(q, deepMint);
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl ? ctl.signal : undefined })
      .then(function (r) { if (t) clearTimeout(t); return r.json().then(function (b) { if (!r.ok || !b.answer || b.limitReached) throw new Error(b.error || ('HTTP ' + r.status)); return b; }); });
  }
  var DEEP_RE = /\b(deep|riset|mendalam|dive|still early|too late|late to|telat|peluang|masih ada)\b/i;
  /* ---------- model: real files -> what the screens show ---------- */
  function goneText(reason) {
    var r = String(reason || ''), m;
    if ((m = r.match(/stop loss[^-\d]*(-?\d+(?:\.\d+)?)%/i))) return 'Sold at the stop loss (' + minus(m[1]) + '%)';
    if (/watch/i.test(r)) return 'Sold when Watch said get out';
    if ((m = r.match(/take profit[^+\d]*\+?(\d+(?:\.\d+)?)%/i))) return 'Sold to take profit (+' + m[1] + '%)';
    if (/time|timeout|24h|hours/i.test(r)) return 'Sold at the time limit';
    return r ? 'Sold: ' + minus(r) : 'Sold';
  }
  function sellLine(reason, pnl) {
    var r = String(reason || '');
    var head = /stop loss/i.test(r) ? 'Sold at the stop loss' : /watch/i.test(r) ? 'Sold on a Watch alert' : /take profit/i.test(r) ? 'Took profit' : /time/i.test(r) ? 'Sold at the time limit' : 'Sold';
    return head + (isNum(pnl) ? ', ' + money(pnl) : '');
  }
  function exitInfo(x) {
    if (!x || !x.sizes || !x.sizes.length) return null;
    var ok = x.sizes.filter(function (q) { return q && q.route && isNum(q.lossPct) && isNum(q.usd); });
    if (!ok.length) return { max: 0, sizes: [], none: true };
    var under = ok.filter(function (q) { return q.lossPct < 5; }).sort(function (a, b) { return b.usd - a.usd; })[0];
    return { max: under ? under.usd : 0, sizes: ok.map(function (q) { return [q.usd, q.receiveUsd]; }), at: x.at };
  }
  function whyOf(t, p) {
    var r = TXT.rowVerdict(t.raw, p), c = CFG[p], N = NAMES[p];
    var s = t.safety, u = t.up;
    if (r.word === 'Avoid') return { v: 'Avoid', why: cap(r.reason), long: r.reason };
    if (r.word === 'Not enough data') return { v: 'Not enough data', why: 'Not enough data, so no call', long: r.reason };
    if (r.word === 'Wait') {
      if (isNum(s) && s < c.safetyMin) return { v: 'Wait', why: 'No danger sign, but Safety ' + Math.floor(s) + ' is below ' + N + '\'s ' + c.safetyMin, long: r.reason };
      if (isNum(u) && u < c.opportunityMin) return { v: 'Wait', why: 'No danger sign, but Upside ' + Math.floor(u) + ' is below ' + N + '\'s ' + c.opportunityMin, long: r.reason };
      return { v: 'Wait', why: cap(r.reason), long: r.reason };
    }
    return { v: 'Pass', why: 'Passes ' + N + ': Safety ' + Math.round(s) + ', Upside ' + Math.round(u), long: r.reason };
  }
  function build() {
    var R = D.raw, rd = R.radar || { tokens: [] }, pg = (R.pages && R.pages.pages) || {}, ex = (R.exitcheck && R.exitcheck.tokens) || {};
    var pf = R.portfolio && R.portfolio.books ? R.portfolio : null, w = R.watch || {};
    if (R.config && R.config.presets) PRESETS.forEach(function (p) { var c = R.config.presets[p]; if (c && isNum(c.safetyMin) && isNum(c.opportunityMin)) CFG[p] = { safetyMin: c.safetyMin, opportunityMin: c.opportunityMin }; });
    var g = pf ? pf.books.guardian : null;
    var open = {}, gone = {};
    if (g) {
      g.open.forEach(function (o) { open[o.mint] = o; });
      g.closed.slice().sort(function (a, b) { return Date.parse(a.at) - Date.parse(b.at); }).forEach(function (c) { if (!open[c.mint]) gone[c.mint] = goneText(c.reason); });
    }
    var tg = {};
    (w.targets || []).forEach(function (x) { tg[x.mint] = x; });
    var genMs = Date.parse(rd.generatedAt) || Date.now();
    D.T = (rd.tokens || []).map(function (x) {
      var pool = pg[x.mint] && pg[x.mint].pool, i = x.info || {}, m = x.market || {};
      var mc = isNum(x.marketCapUsd) ? x.marketCapUsd : pool && isNum(pool.marketCapUsd) ? pool.marketCapUsd : null;
      var fdv = !isNum(mc) && pool && isNum(pool.fdvUsd) ? pool.fdvUsd : null;
      var ageH = isNum(x.ageHours) ? x.ageHours + Math.max(0, (Date.now() - Date.parse(x.ts || rd.generatedAt)) / 3600000) : null;
      var t = {
        raw: x, mint: x.mint, sym: x.symbol || x.name, img: x.imageUrl, rank: isNum(x.trendingRank) && genMs - Date.parse(x.ts) <= 20 * 60000 ? x.trendingRank : null,
        mc: isNum(mc) ? mc : fdv, fdv: isNum(fdv), liq: x.liquidityUsd, chg: m.chg24h, vol: isNum(x.volumeH24Usd) ? x.volumeH24Usd : null, age: ageH,
        holders: isNum(i.holdersCount) ? i.holdersCount : x.holders, top10: isNum(x.top10Pct) ? x.top10Pct : i.top10Pct,
        dev: i.devHoldingPct, devAddr: i.devAddress, insiders: x.insidersPct, snipers: x.holderPills ? x.holderPills.snipersPct : null, snipersFloor: !!(x.holderPills && x.holderPills.snipersFloor), mintAuth: i.mintAuthority, freezeAuth: i.freezeAuthority,
        buys: m.buysH1, sells: m.sellsH1, safety: x.safety, up: x.opportunity,
        exit: exitInfo(ex[x.mint]), exitText: ex[x.mint] && ex[x.mint].text, watch: tg[x.mint] || null, gone: gone[x.mint] || null, held: open[x.mint] || null, brief: x.brief || null, at: x.ts
      };
      return t;
    }).sort(function (a, b) { return (isNum(a.rank) ? a.rank : 999) - (isNum(b.rank) ? b.rank : 999); });
    D.by = {};
    D.T.forEach(function (t) { D.by[t.mint] = t; });
    verdicts();
    D.act = R.activity || null;
    D.pf = pf;
    D.alerts = (w.alerts || []).slice().sort(function (a, b) { return Date.parse(b.ts) - Date.parse(a.ts); }).map(function (a) {
      var s = (a.signals && a.signals[0]) || {};
      return { ts: a.ts, mint: a.mint, sym: a.symbol, lvl: a.level, d: minus(s.detail || ''), sold: !!gone[a.mint] };
    });
    D.feed = feed(pf, R.agent, w, rd);
  }
  function verdicts() {
    D.T.forEach(function (t) { var r = whyOf(t, S.preset); t.v = r.v; t.why = r.why; t.whyLong = r.long; });
  }
  function bestPreset(text) {
    var s = String(text || '').toLowerCase();
    for (var i = 0; i < PRESETS.length; i++) if (s.indexOf('passes') >= 0 && s.indexOf(PRESETS[i]) > s.indexOf('passes')) return NAMES[PRESETS[i]];
    return null;
  }
  function feed(pf, ag, w, rd) {
    var f = [];
    if (pf) (pf.day || []).filter(function (r) { return r.book === 'guardian'; }).forEach(function (r) {
      if (r.kind === 'buy') f.push({ ts: r.ts, kind: 'Enter', sym: r.symbol, mint: r.mint, text: 'Bought ' + dollars(pf.stakeUsd) + ' of practice money. ' + minus(r.reason || '') });
      else if (r.kind === 'sell') f.push({ ts: r.ts, kind: 'Exit', sym: r.symbol, mint: r.mint, text: sellLine(r.reason, r.pnlUsd) });
    });
    if (ag && ag.reports) Object.keys(ag.reports).forEach(function (k) {
      var r = ag.reports[k], b = bestPreset(r.verdict);
      f.push({ ts: r.at, kind: 'Checked', sym: r.symbol, mint: r.mint, text: b ? 'Passed ' + b + ' after a deeper check' : 'Checked deeper, no preset passes', more: { trigger: minus(r.trigger), checks: (r.checks || []).map(function (c) { return { text: minus(c.text), source: c.source }; }), by: r.reportBy } });
    });
    (w.alerts || []).filter(function (a) { return a.level === 'EXIT'; }).forEach(function (a) {
      var s = (a.signals && a.signals[0]) || {};
      f.push({ ts: a.ts, kind: 'Alert', sym: a.symbol, mint: a.mint, text: minus(s.detail || 'Watch alert') + ', get out' });
    });
    (rd.tokens || []).filter(function (t) { return t.dangers && t.dangers.length; }).forEach(function (t) {
      f.push({ ts: t.firstSeenAt || t.ts, kind: 'Block', sym: t.symbol, mint: t.mint, text: cap(TXT.dangerText(t.dangers[0])) });
    });
    return f.filter(function (e) { return isFinite(Date.parse(e.ts)); }).sort(function (a, b) { return Date.parse(b.ts) - Date.parse(a.ts); });
  }
  function symOf(sym, mint) { return masked(sym) ? (sym.indexOf('·') > 0 ? sym : String(sym).split(' ')[0] + ' · ' + short(mint)) : (sym || short(mint)); }

  /* ---------- token card (chat, carousel, detail) ---------- */
  function shown(t) {
    if (t.gone) return { v: 'Sold', cls: 'Sold' };
    if (t.watch && t.watch.level === 'EXIT') return { v: 'Get out', cls: 'Getout' };
    if (t.held) return { v: 'Holding', cls: 'Enter' };
    return { v: t.v === 'Pass' ? 'Entry OK' : t.v, cls: t.v === 'Not enough data' ? 'Nod' : t.v };
  }
  function tile(label, val, cls) { return '<div class="tile"><small>' + label + '</small><b class="mono' + (cls ? ' ' + cls : '') + '">' + val + '</b></div>'; }
  function hpills(t) {
    var p = function (x) { return isNum(x) ? (Math.round(x * 10) / 10) + '%' : '—'; };
    var lvl = function (x, lim) { return !isNum(x) ? '' : x > lim ? ' bad' : x > lim * 0.8 ? ' warn' : ' ok'; };
    var ds = isNum(t.dev) && t.dev === 0 && t.devAddr ? ' DS' : '';
    return '<div class="hpills"><span class="hp' + lvl(t.top10, 30) + '">Top 10 <b>' + p(t.top10) + '</b></span><span class="hp' + lvl(t.dev, 5) + '">Dev <b>' + p(t.dev) + ds + '</b></span>' +
      '<span class="hp" title="Supply that wallets which bought in the launch\'s first 15 seconds still hold (top 40 holders, so at least this much)">Snipers <b>' + (isNum(t.snipers) && t.snipersFloor ? '≥ ' : '') + p(t.snipers) + '</b></span>' +
      '<span class="hp">Insiders <b>' + p(t.insiders) + '</b></span><span class="hp">Mint <b>' + (t.mintAuth === false ? 'revoked' : t.mintAuth === true ? 'not revoked' : '—') + '</b></span></div>';
  }
  function tokenCard(t, opt) {
    opt = opt || {};
    var sv = shown(t);
    var head = '<div class="row">' + avatar(t) + '<div class="grow"><div class="big">' + esc(nameOf(t)) + (masked(t.sym) ? ' <span class="foot">name hidden</span>' : '') + '</div><div class="foot mono">' + esc(short(t.mint)) + ' · ' + age(t.age) + (isNum(t.rank) ? ' · #' + t.rank + ' trending' : '') + '</div></div><span class="pill ' + sv.cls + '">' + esc(sv.v) + '</span></div>';
    var top = '';
    if (t.gone) top = '<div class="gone">' + esc(t.gone) + '. I no longer hold it.</div>';
    else if (t.watch && t.watch.level === 'EXIT') top = '<div class="gone">Saved practice Watch alert: ' + esc(minus(((t.watch.signals || [])[0] || {}).detail || '')) + '</div>';
    var ex = '';
    if (!top) {
      if (t.held) ex = '<div class="exit"><b>My position:</b> worth <b class="mono">' + dollars(t.held.valueUsd) + '</b> (<span class="' + (t.held.pnlPct < 0 ? 'dn' : 'up') + '">' + pct(t.held.pnlPct) + '</span>). I sell at the stop loss or when Watch says get out.</div>';
      else if (t.exit && t.exit.max > 0) ex = '<div class="exit"><b class="up">You can get out.</b> Sell up to about <b class="mono">' + dollars(t.exit.max) + '</b> with under 5% loss.</div>';
      else if (t.exit) ex = '<div class="exit bad"><b>Hard to get out:</b> every tested sell loses 5% or more.</div>';
    }
    var tiles = '<div class="tiles">' + tile(t.fdv ? 'FDV' : 'MC', usd(t.mc)) + tile('Liquidity', usd(t.liq)) + tile('24h %', pct(t.chg), t.chg > 0 ? 'up' : t.chg < 0 ? 'dn' : '') + tile('Holders', isNum(t.holders) ? Math.round(t.holders).toLocaleString('en-US') : '—') + '</div>';
    var bs = '';
    if (isNum(t.buys) && isNum(t.sells) && t.buys + t.sells > 0) {
      var p = Math.round(100 * t.buys / (t.buys + t.sells));
      bs = '<div><div class="bs mono"><span>' + t.buys.toLocaleString('en-US') + ' buys</span><span>last hour</span><span>' + t.sells.toLocaleString('en-US') + ' sells</span></div><div class="bar"><i style="width:' + p + '%"></i></div></div>';
    }
    return '<div class="ans' + (opt.flat ? ' flat' : '') + '">' + head + top + (t.held && !top ? '<div class="big">I hold this now and no Watch alert says get out.</div>' + ex + '<div class="foot">As a new entry today: ' + esc(t.v === 'Pass' ? 'Entry OK' : t.v) + '. ' + esc(t.why) + '.</div>' : '<div class="big">' + esc(t.why) + '.</div>' + ex) + tiles + hpills(t) + bs + ATT +
      (opt.noMore ? '' : '<button type="button" class="lnk" data-tok="' + esc(t.mint) + '">Full check, sources and receipt →</button>') + '</div>';
  }

  /* ---------- chat ---------- */
  // The candidate list on screen, so "yang kedua gimana?" / "the second one" can pick from it (15 min).
  var LAST_CANDS = null;
  var LAST = null, LAST_MOVE = null, LAST_MARKET = null, LAST_MARKET_DAYS = null, LAST_MARKET_PAIR = null, LAST_POOL_HOURS = null, LAST_EXIT = null, ASK_PENDING = false;
  function exactAskMints(q) {
    return Array.from(new Set(Array.from(q.matchAll(/(?:^|[^A-Za-z0-9])([1-9A-HJ-NP-Za-km-z]{32,44})(?![A-Za-z0-9])/g), function (m) { return m[1]; })));
  }
  /** A request plan is not a receipt. Actual check outcomes live in the result card. */
  function say(checks, work, fu, id) {
    var th = $('thread'), b = document.createElement('div');
    ASK_PENDING = true;
    b.className = 'bot';
    var t0 = Date.now();
    b.innerHTML = '<details class="steps"><summary>Planned checks</summary><div class="in">' + checks.map(function (c) { return '<span>' + esc(c) + '</span>'; }).join('') + '</div></details><div class="typing">Guardian is checking…</div>';
    th.appendChild(b);
    th.scrollTop = th.scrollHeight;
    function finish(html) {
      ASK_PENDING = false;
      var st = b.querySelector('.steps');
      st.open = false;
      st.querySelector('summary').textContent = 'Request finished in ' + Math.max(0.1, (Date.now() - t0) / 1000).toFixed(1) + 's · planned checks';
      b.querySelector('.typing').outerHTML = '<div class="ansbody">' + html + '</div>';
      th.scrollTop = Math.max(0, b.offsetTop - th.offsetTop - 8);
    }
    Promise.resolve(work).then(finish, function () { finish('<p>' + (id ? 'Datanya belum bisa dibaca sekarang. Coba lagi sebentar lagi.' : 'I couldn\'t read the data just now. Try again in a minute.') + '</p>'); });
  }
  function aiFold(q, id) {
    if (!S.bridge || !S.bridge.chat) return '';
    return '<details class="aiw" data-aiq="' + esc(q) + '"><summary>' + (id ? 'Kenapa? Penjelasan AI' : 'Why? Ask the AI') + '</summary><div class="in"><span class="typing">…</span></div></details>';
  }
  function aiNote(b) { return '<p class="foot">Written by ' + esc(b.model || 'AI') + ' from Guardian\'s data. Guardian\'s rules make the call, not the AI. Simulation only, not financial advice.</p>'; }
  function tokenAnswer(t, q, id, wantExit) {
    var L = function (en, idn) { return id ? idn : en; }, nm = nameOf(t), lead;
    LAST = t.mint; LAST_MOVE = null; LAST_MARKET = null; LAST_MARKET_PAIR = null; LAST_POOL_HOURS = null; LAST_EXIT = null;
    if (t.gone) lead = L('I already sold ' + nm + ': ' + t.gone.replace(/^Sold /, '').toLowerCase() + '.', 'Aku sudah menjual ' + nm + ' (' + t.gone.replace(/^Sold /, '').toLowerCase() + ').');
    else if (t.watch && t.watch.level === 'EXIT') lead = L('Get out: Watch says ' + minus(((t.watch.signals || [])[0] || {}).detail || 'it turned risky') + '.', 'Keluar: Watch bilang ' + minus(((t.watch.signals || [])[0] || {}).detail || 'token ini berisiko') + '.');
    else if (wantExit) {
      var cap0 = t.exit && t.exit.max > 0 ? dollars(t.exit.max) : null;
      lead = t.held ? L('I still hold ' + nm + ': no Watch alert says get out' + (cap0 ? ', and up to ' + cap0 + ' sells with under 5% loss.' : '.'), 'Aku masih pegang ' + nm + ': belum ada alert Watch untuk keluar' + (cap0 ? ', dan sampai ' + cap0 + ' bisa dijual dengan rugi di bawah 5%.' : '.'))
        : cap0 ? L('No Watch alert on ' + nm + '. You can get out: up to ' + cap0 + ' sells with under 5% loss.', 'Belum ada alert Watch untuk ' + nm + '. Kamu bisa keluar: sampai ' + cap0 + ' bisa dijual dengan rugi di bawah 5%.')
          : L('No Watch alert on ' + nm + ', but I have no sell test for it yet.', 'Belum ada alert Watch untuk ' + nm + ', tapi aku belum punya tes jual untuknya.');
    } else if (t.v === 'Avoid') lead = L('Avoid it: ' + t.why.charAt(0).toLowerCase() + t.why.slice(1) + '.', 'Hindari: ' + t.why.charAt(0).toLowerCase() + t.why.slice(1) + '.');
    else if (t.v === 'Pass') lead = L(nm + ' passes my ' + NAMES[S.preset] + ' rules.', nm + ' lolos aturan ' + NAMES[S.preset] + '-ku.');
    else if (t.v === 'Wait') lead = L('Not yet, wait: ' + t.why.replace(/^No danger sign, but /, 'no danger sign, but ') + '.', 'Belum, tunggu dulu: tidak ada tanda bahaya, tapi skornya belum cukup.');
    else lead = L('Not enough data, so no call.', 'Datanya belum cukup, jadi aku belum memutuskan.');
    return '<p class="lead">' + esc(lead) + '</p>' + tokenCard(t) + aiFold(q, id);
  }
  function activityAnswer(id) {
    var a = D.act, L = function (en, idn) { return id ? idn : en; };
    var rows = D.feed.slice(0, 4).map(feedRow).join('');
    var lead = a ? L('In the last 24 hours I read ' + a.pools.toLocaleString('en-US') + ' pools, scored ' + a.tokens + ' tokens and blocked ' + a.blocked + '.', 'Dalam 24 jam terakhir aku membaca ' + a.pools.toLocaleString('id-ID') + ' pool, menilai ' + a.tokens + ' token, dan memblokir ' + a.blocked + '.') : L('Here is what I did most recently.', 'Ini yang terakhir aku lakukan.');
    return '<p class="lead">' + esc(lead) + '</p>' + (rows ? '<div class="ans" style="padding:0">' + rows + '</div>' : '') + '<button type="button" class="lnk" data-go="agent">' + L('See everything I did →', 'Lihat semua yang aku lakukan →') + '</button>';
  }
  function portfolioAnswer(id) {
    var g = D.pf && D.pf.books.guardian, L = function (en, idn) { return id ? idn : en; };
    if (!g) return '<p>' + L('My practice book isn\'t readable right now.', 'Buku latihanku belum bisa dibaca sekarang.') + '</p>';
    var n = g.closedCount || g.closed.length;
    return '<p class="lead">' + esc(L('My practice money is at ' + dollars(g.equityUsd) + ' (' + pct(g.changePct) + ' from ' + dollars(D.pf.startUsd) + ').', 'Uang latihanku sekarang ' + dollars(g.equityUsd) + ' (' + pct(g.changePct) + ' dari ' + dollars(D.pf.startUsd) + ').')) + '</p>' +
      '<p>' + esc(L(n + ' of ' + MIN_N + ' closed trades so far, too early to call.', n + ' dari ' + MIN_N + ' trade selesai, masih terlalu awal untuk menilai.')) + '</p><button type="button" class="lnk" data-go="watch">' + L('Open Wallet →', 'Buka Wallet →') + '</button>';
  }
  function trendAnswer(id) {
    var L = function (en, idn) { return id ? idn : en; };
    var top = D.T.filter(function (x) { return isNum(x.rank); }).slice(0, 5);
    if (!top.length) return '<p>' + L('The trending list isn\'t in my latest check.', 'Daftar trending belum ada di cek terakhirku.') + '</p>';
    return '<p class="lead">' + esc(L('Today\'s trending top ' + top.length + ', as I checked them:', top.length + ' trending teratas hari ini, sesuai cek-ku:')) + '</p><div class="ans" style="padding:0">' + top.map(trow).join('') + '</div>' + ATT;
  }
  /* ---------- research answer (Minara-style): verdict first, then the numbers, the checks and the sources ---------- */
  function spark(c) {
    if (!c || !c.closes || c.closes.length < 2) return '';
    var v = c.closes, lo = Math.min.apply(null, v), hi = Math.max.apply(null, v), w = 300, h = 44, d = hi - lo || 1;
    var pts = v.map(function (x, i) { return (i * w / (v.length - 1)).toFixed(1) + ',' + (h - 3 - (x - lo) / d * (h - 6)).toFixed(1); }).join(' ');
    return '<svg class="spark" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" role="img" aria-label="Hourly price, last ' + v.length + ' hours"><polyline points="' + pts + '" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>';
  }
  function rsec(title, body) { return body ? '<div class="rsec"><h4>' + esc(title) + '</h4>' + body + '</div>' : ''; }
  function flowRow(label, f) {
    if (!f || !isNum(f.buys) || !isNum(f.sells) || f.buys + f.sells === 0) return '';
    var p = Math.round(100 * f.buys / (f.buys + f.sells));
    return '<div class="bs mono"><span>' + f.buys.toLocaleString('en-US') + ' buys</span><span>' + label + (isNum(f.buyers) && isNum(f.sellers) ? ' · ' + f.buyers + ' buyers / ' + f.sellers + ' sellers' : '') + '</span><span>' + f.sells.toLocaleString('en-US') + ' sells</span></div><div class="bar"><i style="width:' + p + '%"></i></div>';
  }
  var DANGER_WORDS = { mintAuthorityActive: 'Mint not revoked', freezeAuthorityActive: 'Freeze not revoked', lpCreatorHeldUnlocked: 'LP not burned', topHolderPctOver30: 'Top holder over 30%', honeypotFlagged: 'Honeypot flagged' };
  function dangerWord(k) { return DANGER_WORDS[k] || k; }
  var KEY_WORDS = { volumeTrend: 'volume trend', txTrend: 'tx trend', liquidityTrend: 'liquidity trend', uniqueBuyers: 'buyer wallets', buySellRatio: 'buy/sell ratio', holderGrowth: 'holder growth', age: 'age', trending: 'trending', 'top-10 holder share': 'Top 10', 'top holder share': 'Top holder', 'LP lock/burn state': 'LP lock', 'liquidity reserve': 'liquidity', 'mint authority': 'Mint', 'freeze authority': 'Freeze', 'early buyer concentration': 'early buyers', 'developer holding': 'Dev holds', 'honeypot flag': 'honeypot flag', 'holder count': 'holder count' };
  function plainKey(k) { return KEY_WORDS[k] || k; }
  /** Deep research on a token card: the same card, with 30 days of candles, the coin page and the latest trades added. */
  function askDeep(mint, sym) {
    if (ASK_PENDING) return;
    if (S.view !== 'home') go('home');
    var th = $('thread'), u = document.createElement('div');
    u.className = 'me'; u.textContent = 'Deep research' + (sym ? ' on ' + sym : ''); th.appendChild(u);
    th.scrollTop = th.scrollHeight;
    var DK = ['Token, pools and holders, CoinGecko API (live)', 'Daily chart, 30 days', 'Coin page: all-time high', 'Latest trades', 'Cross-checks between sources', 'Guardian\'s own Safety and Upside checks'];
    say(DK, bridgeChat('Deep research on ' + (sym || 'this token'), mint).then(function (b) { return renderAsk(b); }, function () {
      return '<p>Deep research didn\'t answer just now. Try again in a minute.</p>';
    }), null, false);
  }
  /** Keep the first read grounded in the displayed rules and evidence, never in model prose. */
  function researchBrief(r, t, ck, v, preset) {
    var label = NAMES[preset], why = '', presetResult = ck && ck.presets && ck.presets[preset];
    var dangers = ck ? ck.dangers : t && t.raw && t.raw.dangers;
    if (v === 'Get out') why = 'Guardian’s Watch flagged this token in its practice wallet.';
    else if (v === 'Sold') why = 'Guardian already sold this token in its practice wallet.';
    else if (v === 'Holding') why = 'Guardian holds this in its practice wallet. This is not a new entry verdict.';
    else if (v === 'Not enough data') why = 'The available data does not support an entry verdict.';
    else if (v === 'Avoid') why = dangers && dangers.length ? 'Risk flagged: ' + dangerWord(dangers[0]) + '.' : 'Guardian’s check flagged a risk.';
    else if (v === 'Entry OK') why = 'It met Guardian’s ' + label + ' rules for a simulated entry.';
    else if (v === 'Wait') {
      var key = presetResult && presetResult.failedOn;
      var cfg = CFG[preset];
      if (key === 'safety' || (!ck && t && isNum(t.safety) && t.safety < cfg.safetyMin)) why = 'The Safety score is below the ' + label + ' minimum.';
      else if (key === 'opportunity' || (!ck && t && isNum(t.up) && t.up < cfg.opportunityMin)) why = 'The Upside score is below the ' + label + ' minimum.';
      else why = 'It did not meet all of the ' + label + ' rules.';
    }
    var sell = (r.checks || []).find(function (k) { return k.k === 'Honeypot check'; });
    var caveat = '';
    if (sell && sell.s === 'na') caveat = 'Live sellability was not verified.';
    else if (sell && sell.s === 'fail') caveat = 'The live sellability check flagged a risk.';
    var missing = ck && Array.isArray(ck.notChecked) ? ck.notChecked : [];
    if (!caveat && missing.length) caveat = 'Not checked: ' + plainKey(missing[0]) + '.';
    return { why: why, caveat: caveat };
  }
  function researchAnswer(b, t) {
    var r = b.research, f = r.flow || {}, hd = r.holders || {}, c = r.chart, tr = r.traders;
    var tok = { sym: r.sym, img: r.img, mint: r.mint };
    // An overview answer ("cek X", a bare address) carries no entry call: no pill, no Safety/Upside verdict.
    var ov = b.overview === true;
    var ck = !t && !ov && r.check ? r.check : null;
    var VC = { 'Entry OK': 'Pass', 'Wait': 'Wait', 'Avoid': 'Avoid', 'Not enough data': 'Nod' };
    var sv = VC[b.verdict] ? { v: b.verdict, cls: VC[b.verdict] } : { v: 'Not enough data', cls: 'Nod' };
    var head = '<div class="row">' + avatar(tok) + '<div class="grow"><div class="big">' + esc(nameOf(tok)) + (masked(r.sym) ? ' <span class="foot">name hidden</span>' : '') + '</div><div class="foot mono">' + esc(short(r.mint)) + ' · ' + age(r.ageH) + (r.dex ? ' · ' + esc(r.dex) : '') + (t && isNum(t.rank) ? ' · #' + t.rank + ' trending' : '') + '</div></div>' + (ov ? '' : '<span class="pill ' + sv.cls + '">' + esc(sv.v) + '</span>') + '</div>';
    var top = '';
    if (r.practicePosition && t && t.gone) top = '<div class="gone">' + esc(t.gone) + '. I no longer hold it.</div>';
    else if (r.practicePosition && t && t.watch && t.watch.level === 'EXIT') top = '<div class="gone">Saved practice Watch alert: ' + esc(minus(((t.watch.signals || [])[0] || {}).detail || '')) + '</div>';
    var tiles = '<div class="tiles t3">' + tile('Price', usd(r.price)) + tile(r.mcIsFdv ? 'FDV' : 'MC', usd(r.mc)) + tile(r.liquidityBasis === 'pool' ? 'Pool liquidity' : 'Token liquidity', usd(r.liq)) +
      tile('24h %', pct(r.chg && r.chg.h24), r.chg && r.chg.h24 > 0 ? 'up' : r.chg && r.chg.h24 < 0 ? 'dn' : '') + tile('1h %', pct(r.chg && r.chg.h1), r.chg && r.chg.h1 > 0 ? 'up' : r.chg && r.chg.h1 < 0 ? 'dn' : '') +
      tile('Holders', isNum(hd.count) ? Math.round(hd.count).toLocaleString('en-US') : '—') + '</div>';
    var flow = flowRow('last hour', f.h1) + flowRow('24h', f.h24) +
      ((isNum(f.volH24) || tr) ? '<p class="foot mono">' + (isNum(f.volH24) ? 'Volume 24h ' + usd(f.volH24) : '') + (tr ? (isNum(f.volH24) ? ' · ' : '') + 'Top ' + tr.n + ' traders bought ' + usd(tr.buyUsd) + ', sold ' + usd(tr.sellUsd) : '') + '</p>' : '');
    var mintCheck = (r.checks || []).filter(function (k) { return k.k === 'Mint'; })[0];
    var hp = { top10: t && isNum(t.top10) ? t.top10 : hd.top10, dev: t ? t.dev : null, devAddr: t ? t.devAddr : null, snipers: t ? t.snipers : null, snipersFloor: t ? t.snipersFloor : null, insiders: t ? t.insiders : null, mintAuth: mintCheck ? (mintCheck.s === 'pass' ? false : mintCheck.s === 'fail' ? true : null) : null };
    var holders = hpills(hp) + '<p class="foot mono">' + (isNum(hd.count) ? Math.round(hd.count).toLocaleString('en-US') + ' holders' : 'Holders —') + ' · 24h ' + pct(hd.chg24) + ' · 7d ' + pct(hd.chg7d) + (hd.bonding ? ' · Top 10 not checked: still on the pump.fun bonding curve' : '') + '</p>';
    var chart = c ? spark(c) + '<p class="foot mono">' + pct(c.fromPeakPct) + ' from the ' + c.hours + 'h peak (' + c.peakAgoH + 'h ago) · ' + pct(c.fromHi24Pct) + ' from the 24h high · 24h range ' + usd(c.lo24) + ' to ' + usd(c.hi24) + '</p>' : '<p class="foot">No hourly chart read.</p>';
    var checks = (r.checks || []).map(function (k) {
      var s = k.s, v = k.v;
      var w = s === 'pass' ? ['Pass', 'Pass'] : s === 'fail' ? ['Fail', 'Avoid'] : ['Not checked', 'Nod'];
      return '<div class="ck"><span class="grow"><b>' + esc(k.k) + '</b>' + (v ? ' <span class="foot">' + esc(v) + '</span>' : '') + '</span><span class="pill ' + w[1] + '">' + w[0] + '</span></div>';
    }).join('');
    var verdictSec = '';
    if (ck) {
      var cf = function (x) { return isNum(x) ? Math.round(x) + '% of checks ran' : ''; };
      var need = ck.dangers && ck.dangers.length ? 'Danger: ' + ck.dangers.map(dangerWord).join(', ') + '.'
        : b.verdict === 'Not enough data' ? 'Under half of the checks could run on CoinGecko\'s live data, so Guardian makes no call.'
        : b.verdict === 'Wait' ? String((ck.presets[S.preset] || {}).reason || '').replace(/Opportunity/g, 'Upside').replace(/\(confidence [^)]*\) /g, '').replace(/\d+\.\d+/g, function (m) { return String(Math.round(Number(m))); }).replace(/ < /, ', needs ') + '.' : 'Passes ' + NAMES[S.preset] + '.';
      verdictSec = '<div class="tiles t2">' + tile('Safety', Math.round(ck.safety) + '<small class="cf">' + cf(ck.safetyConfidence) + '</small>', ck.safety >= 70 ? 'up' : ck.safety < 50 ? 'dn' : '') +
        tile('Upside', Math.round(ck.opportunity) + '<small class="cf">' + cf(ck.opportunityConfidence) + '</small>') + '</div>' +
        '<p>' + esc(need) + '</p>' +
        '<p class="foot">Guardian ran its own radar rules (' + esc(ck.version) + ') on CoinGecko\'s live data just now. Read only: not logged, no trade.' + (ck.notChecked && ck.notChecked.length ? ' Not checked: ' + esc(ck.notChecked.map(plainKey).join(', ')) + '.' : '') + '</p>';
    } else if (!ov && t && isNum(t.safety)) {
      verdictSec = '<div class="tiles t2">' + tile('Safety', Math.round(t.safety)) + tile('Upside', isNum(t.up) ? Math.round(t.up) : '—') + '</div><p class="foot">From Guardian\'s radar check ' + esc(D.raw.radar ? ago(D.raw.radar.generatedAt) : '') + '.</p>';
    }
    var dp = r.deep || {}, fd = dp.findings || [];
    var fl = function (side) { return fd.filter(function (x) { return x.side === side; }).map(function (x) { return '<li>' + esc(minus(x.text)) + ' <span class="foot">' + esc(x.src) + (x.conf !== 'High' ? ' · ' + x.conf + ' confidence' : '') + '</span></li>'; }).join(''); };
    var bull = fl('bull'), bear = fl('bear');
    var finds = (bull ? '<p class="fh up">Bullish</p><ul class="why">' + bull + '</ul>' : '') + (bear ? '<p class="fh dn">Bearish</p><ul class="why">' + bear + '</ul>' : '');
    var e = dp.early || {};
    var early = dp.on ? '<div class="tiles t3">' + tile('From 30d high', pct(e.fromHi30Pct), e.fromHi30Pct < 0 ? 'dn' : '') + tile('7d %', pct(e.chg7d), e.chg7d > 0 ? 'up' : e.chg7d < 0 ? 'dn' : '') + tile('30d %', pct(e.chg30d), e.chg30d > 0 ? 'up' : e.chg30d < 0 ? 'dn' : '') +
      tile('From ATH', pct(e.fromAthPct), e.fromAthPct < 0 ? 'dn' : '') + tile('Holders 7d', pct(e.holders7d)) + tile('Vol vs 7d avg', isNum(e.volTrend) ? e.volTrend + 'x' : '—') + '</div>' +
      (e.athDate ? '<p class="foot mono">All-time high set ' + esc(e.athDate) + '</p>' : '') : '';
    var dtr = dp.trades;
    var trades = dtr ? '<p class="foot mono">Latest ' + dtr.n + ' sampled swaps with verified direction: ' + dtr.buys + ' buys ' + usd(dtr.buyUsd) + ' · ' + dtr.sells + ' sells ' + usd(dtr.sellUsd) + ' · ' + dtr.wallets + ' wallets · biggest ' + usd(dtr.biggestUsd) + '</p>' : '';
    var xcs = (dp.crossChecks || []).map(function (x) { return '<div class="ck"><span class="grow">' + esc(minus(x.text)) + '</span><span class="pill Wait">Check</span></div>'; }).join('');
    var deepBtn = !dp.on && b.research ? '<button type="button" class="lnk" data-deep="' + esc(r.mint) + '" data-sym="' + esc(nameOf(tok)) + '">Deep research →</button>' : '';
    var deepNote = dp.skipped ? '<p class="foot">' + esc(dp.skipped) + '</p>' : dp.on && dp.missing && dp.missing.length ? '<p class="foot">Not read: ' + esc(dp.missing.join(', ')) + '.</p>' : '';
    var ru = r.rules || {};
    var plan = r.practicePosition && t && t.held ? '<p>Guardian holds this now: worth <b class="mono">' + dollars(t.held.valueUsd) + '</b> (<span class="' + (t.held.pnlPct < 0 ? 'dn' : 'up') + '">' + pct(t.held.pnlPct) + '</span>).</p>' : '';
    plan += '<p class="foot">Guardian\'s locked paper rules (' + esc(ru.version || 'pf3') + '): stop loss ' + pct(ru.stopLossPct) + (isNum(ru.stopAt) ? ' (about ' + usd(ru.stopAt) + ')' : '') + ' · sell half at ' + pct(ru.takeHalfPct) + (isNum(ru.halfAt) ? ' (about ' + usd(ru.halfAt) + ')' : '') + ' · trailing stop ' + ru.trailingPct + '% on the rest · sold after ' + ru.maxHoldHours + 'h. What its rules would do, not advice.</p>';
    var calls = r.calls || [], ncg = calls.filter(function (x) { return !x.jupiter; }).length;
    var how = '<details class="aiw"><summary>How Guardian checked (' + ncg + ' CoinGecko call' + (ncg === 1 ? '' : 's') + ')</summary><div class="in">' + calls.map(function (x) {
      return '<div class="bs mono"><span>' + esc(x.name) + '</span><span>' + (x.ok ? (x.cached ? 'cached' : 'ok') : 'no answer') + ' · ' + (x.ms | 0) + ' ms</span></div>';
    }).join('') + '<p class="foot">Numbers come from the checks shown here.' + '</p></div></details>';
    var brief = ov ? { why: 'Live CoinGecko numbers for this token. Guardian gives an entry call only when you ask for one.', caveat: '' } : researchBrief(r, t, ck, sv.v, S.preset);
    var entryBtn = ov && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(r.mint || '')) ? '<button type="button" class="lnk" data-q="' + esc('Is ' + r.mint + ' a good entry right now?') + '">Is it a good entry?</button>' : '';
    var reportTime = isFinite(Date.parse(r.at)) ? ' · Report ' + esc(when(r.at)) : '';
    var tokenSource = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(r.mint || ''))
      ? '<a href="https://www.geckoterminal.com/solana/tokens/' + esc(r.mint) + '" target="_blank" rel="noopener">GeckoTerminal</a>' : 'GeckoTerminal';
    var poolSource = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(r.poolAddress || ''))
      ? ' · <a href="https://www.geckoterminal.com/solana/pools/' + esc(r.poolAddress) + '" target="_blank" rel="noopener">Checked pool</a>' : '';
    var context = t ? '<p class="foot">Radar snapshot' + (t.at && isFinite(Date.parse(t.at)) ? ' · ' + esc(when(t.at)) : '') + '.</p>' : '';
    var selected = (Array.isArray(r.selectedEvidence) ? r.selectedEvidence : []).map(function (x) {
      var link = x.source === 'pool' && poolSource ? poolSource : x.source === 'token' ? ' · ' + tokenSource : '';
      return '<li>' + esc(x.text) + (link ? '<span class="foot">' + link + '</span>' : '') + '</li>';
    }).join('');
    var evidence = (selected ? rsec('Evidence selected for your question', '<ul class="why">' + selected + '</ul>') : '') +
      (ov ? '' : rsec(ck ? 'Guardian’s check' : 'Radar check', verdictSec)) + tiles +
      (dp.on ? rsec('Early or late', early) : '') +
      rsec('What stands out', finds) + (xcs ? rsec('Data that disagrees', xcs) : '') +
      rsec('Flow', flow + trades) + rsec('Holders', holders) + rsec('Chart, last ' + (c ? c.hours : 48) + 'h', chart) + rsec('Risk checks', checks) + rsec('If Guardian held it', plan) + how + ATT +
      (t ? '<button type="button" class="lnk" data-tok="' + esc(t.mint) + '">Full check, sources and receipt →</button>' : '');
    return '<div class="ans ask-brief">' + head +
      (b.focus || brief.why ? '<p class="brief-main">' + esc(b.focus || brief.why) + '</p>' : '') +
      (!b.focus && brief.caveat ? '<p class="brief-limit">' + esc(brief.caveat) + '</p>' : '') +
      '<p class="foot">CoinGecko API · ' + tokenSource + poolSource + reportTime + '</p>' + context + top +
      (r.practicePosition ? '<p class="foot">' + esc(r.practicePosition) + '</p>' : '') + entryBtn + deepNote + deepBtn +
      (!b.focus && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(r.mint || ''))
        ? '<button type="button" class="lnk" data-q="' + esc('Check 1h price move for ' + r.mint) + '">Check price across pools</button>' +
          '<button type="button" class="lnk" data-q="Contract price ' + esc(r.mint) + '">Quick contract price</button>' +
          '<button type="button" class="lnk" data-q="' + esc('Exit check for ' + r.mint) + '">Check exit risk</button>' : '') +
      (!b.focus && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(r.mint || ''))
        ? '<button type="button" class="lnk" data-q="' + esc('What wasn’t checked for ' + r.mint + '?') + '">What wasn’t checked?</button><button type="button" class="lnk" data-q="' +
          esc('What changed since I last checked ' + r.mint + '?') + '">What changed?</button>' : '') +
      '<details class="brief-evidence"' + (dp.on ? ' open' : '') + '><summary>Evidence and details</summary><div class="brief-detail">' + evidence + '</div></details></div>' +
      '<p class="foot">Simulation only · not financial advice · Data by CoinGecko API</p>';
  }
  var ASK_OBSERVATIONS = new Map();
  function observeAsk(research, compare) {
    var r = research, prev = ASK_OBSERVATIONS.get(r.mint), at = Date.parse(r.at || '');
    var endpointName = r.priceBasis === 'pool-usd' ? /^Pool, liquidity lock$/ : /^Token and top pools(?:, second try)?$/;
    var read = (r.calls || []).filter(function (x) { return x.ok && endpointName.test(x.name); }).pop();
    var ready = read && read.cached === false && r.poolAddress && r.priceBasis && isNum(r.price) && r.price > 0 && isFinite(at);
    var newer = ready && (!prev || at > prev.at);
    var sameRead = newer && prev && r.poolAddress === prev.pool && r.priceBasis === prev.basis && r.price === prev.price;
    var answer = null;
    if (compare) {
      if (!ready) answer = 'No new comparable price read. The source may be cached or unavailable; I kept the previous check.';
      else if (!prev) answer = 'No earlier comparable check in this chat. I saved this result as the starting point.';
      else if (!newer) answer = 'This report is not newer than the previous check. I kept the earlier result.';
      else if (r.poolAddress !== prev.pool || r.priceBasis !== prev.basis) answer = 'The pool or price source changed. I can’t compare these as the same market; this starts a new baseline.';
      else if (sameRead) answer = 'CoinGecko reported the same price. The data may not have refreshed; I kept the previous check.';
      else {
        var delta = (r.price / prev.price - 1) * 100;
        answer = isNum(delta) ? 'CoinGecko’s reported USD price is ' + pct(delta) +
          ' versus the ' + when(prev.at) + ' report. Same mint and pool; the reports don’t show when or why it moved.' : 'The two reported prices could not be compared.';
      }
    }
    if (newer && !sameRead) {
      ASK_OBSERVATIONS.delete(r.mint);
      ASK_OBSERVATIONS.set(r.mint, { at: at, pool: r.poolAddress, basis: r.priceBasis, price: r.price });
      if (ASK_OBSERVATIONS.size > 24) ASK_OBSERVATIONS.delete(ASK_OBSERVATIONS.keys().next().value);
    }
    return answer;
  }
  function compareAnswer(c) {
    var rows = Array.isArray(c.rows) ? c.rows : [];
    if (rows.length !== 2 || !rows.every(function (r) { return r && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(r.mint); }) || rows[0].mint === rows[1].mint) {
      return '<p>I couldn’t verify both token references. Try their exact Solana addresses.</p>';
    }
    var values = function (r) {
      var verified = r.status === 'ok' || r.status === 'cached';
      var val = function (v) { return verified && isNum(v) && v >= 0 ? usd(v) : 'Not available'; };
      var addr = esc(r.mint);
      return '<section class="compare-token"><h4>' + esc(verified && r.symbol || short(r.mint)) + '</h4>' +
        '<p class="foot mono"><a href="https://www.geckoterminal.com/solana/tokens/' + addr + '" target="_blank" rel="noopener">' +
        esc(short(r.mint)) + ' · Source</a>' + (r.status === 'cached' ? ' · Cached' : !verified ? ' · Data unavailable' : '') + '</p>' +
        '<dl><div><dt>Total liquidity</dt><dd>' + val(r.liquidity) + '</dd></div><div><dt>24h volume</dt><dd>' + val(r.volume24h) +
        '</dd></div><div><dt>Market cap</dt><dd>' + val(r.marketCap) + '</dd></div></dl>' +
        '<button type="button" class="lnk" data-q="Check ' + addr + '">Check this token</button></section>';
    };
    return '<div class="ans ask-brief"><p class="brief-main">' + esc(c.lead || 'Market comparison') + '</p>' +
      '<div class="compare-grid">' + rows.map(values).join('') + '</div>' +
      '<p class="foot">CoinGecko API' + (isFinite(Date.parse(c.at)) ? ' · Report ' + esc(when(c.at)) : '') +
      ' · Market comparison only. Higher liquidity or volume does not make a token safer.</p></div>';
  }
  // Attributed derived figures from the real CoinGecko response captured 2026-12-08 12:02 UTC.
  // This is not raw API data or a live fallback. Re-run with the separate current-data button.
  function recordedTripleT() {
    var pool = '3KFCgJ5R3zshW8hTDbzjSrrKSRYmKvsMfhc4Vo4iddxD';
    return {
      mint: 'J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump', symbol: 'TripleT',
      window: '1h', at: '2026-12-08T12:02:49.568Z', recorded: true, quoteSymbol: 'SOL',
      rows: [{ address: pool, label: 'PumpSwap', status: 'ok', change: -0.3, liquidity: 235286.27 },
        { address: '3WY9N19nTtPSqrbWTeaFn2HfJ9MfdyLRSrRvy97GnDgY', label: 'Meteora', status: 'ok', change: 0.4, liquidity: 33358.71 }],
      lead: 'The two checked pools did not move together.',
      gap: 'These observations do not prove why the price changed.',
      hypothesis: { text: 'Price fell in the checked PumpSwap pool, but both sell value and its share of sampled swaps fell. This sample doesn’t support the idea that selling picked up.', note: 'This doesn’t establish what caused the drop or what happened in other pools.' },
      activity: { address: pool, status: 'sample', count: 15, buyUsd: 326.78, sellUsd: 11.78, capped: true,
        firstAt: 1796727994000, lastAt: 1796730670000,
        lead: 'More value was observed on the buy side of this sample.',
        scope: 'One pool’s sample, not the whole market.',
        trend: { prior: { count: 25, sellUsd: 2069.48, sellShare: 65.7, start: 1796724169568, end: 1796727769568 },
          recent: { count: 15, sellUsd: 11.78, sellShare: 3.5, start: 1796727769568, end: 1796731369568 } } },
    };
  }
  function movementAnswer(m) {
    var addr = esc(m.mint), window = m.window === '24h' ? '24h' : '1h';
    var other = window === '1h' ? '24h' : '1h';
    var header = esc(m.symbol || short(m.mint)) + ' · ' + window + ' price move';
    var rows = (Array.isArray(m.rows) ? m.rows : []).slice(0,3).filter(function (r) {
      return r && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(r.address || ''));
    }).map(function (r) {
      var valid = r.status === 'ok' && isNum(r.change);
      var label = valid ? pct(r.change) : r.status === 'short-history' ? 'Not enough history' : r.status === 'no-activity-data' ? 'No verified volume' : 'No price data';
      return '<div class="move-pool"><div><a href="https://www.geckoterminal.com/solana/pools/' + esc(r.address) +
        '" target="_blank" rel="noopener">' + esc(r.label || 'Pool') + ' · ' + esc(short(r.address)) + '</a>' +
        '<small>Liquidity ' + usd(r.liquidity) + (isNum(r.volume) ? ' · ' + window + ' volume ' + usd(r.volume) : '') + '</small></div>' +
        '<strong class="' + (valid && r.change > 0 ? 'up' : valid && r.change < 0 ? 'dn' : '') + '">' + esc(label) + '</strong></div>';
    }).join('');
    var quote = m.quoteSymbol || (m.quoteMint ? short(m.quoteMint) : '');
    var c = m.crossCheck, details = '';
    if (c) {
      var evidence = (Array.isArray(c.rows) ? c.rows : []).slice(0,2).filter(function (r) {
        return r && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(r.address || ''));
      }).map(function (r) {
        return '<li><a href="https://www.geckoterminal.com/solana/pools/' + esc(r.address) + '" target="_blank" rel="noopener">' +
          esc(short(r.address)) + '</a>: ' + esc(isNum(r.change) ? pct(r.change) : 'Not verified') + '</li>';
      }).join('');
      var start = Number(c.start), end = Number(c.end);
      details = '<div class="rsec"><h4>Price history cross-check</h4><p>' + esc(c.lead || '') + '</p>' +
        (isNum(start) && isNum(end) && start > 0 && end > start ? '<p class="foot">Closed USD price window · ' + esc(when(start * 1000)) +
          ' to ' + esc(when(end * 1000)) + '</p>' : '') + (evidence ? '<ul class="why">' + evidence + '</ul>' : '') + '</div>';
    }
    var flow = m.activity, activity = '';
    var verifiedPool = flow && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(flow.address || '')) &&
      Array.isArray(m.rows) && m.rows.some(function (r) { return r && r.address === flow.address; });
    if (flow) {
      var amounts = flow.status === 'sample' && isNum(flow.buyUsd) && isNum(flow.sellUsd) && flow.count > 0;
      var trend = verifiedPool && flow.trend;
      function sellWindow(period, label) {
        if (!period || !isNum(period.sellUsd) || !isNum(period.sellShare) || period.sellShare < 0 || period.sellShare > 100) return '';
        return '<li>' + esc(label) + ': ' + esc(usd(period.sellUsd)) + ' sold · ' + esc(period.sellShare.toFixed(1)) +
          '% of sampled swap value' + (isNum(period.count) ? ' · ' + esc(String(period.count)) + ' swaps' : '') +
          (isNum(period.start) && isNum(period.end) ? ' · ' + esc(when(period.start)) + ' to ' + esc(when(period.end)) : '') + '</li>';
      }
      var comparison = trend ? '<p><strong>Compared with the prior hour</strong></p><p>' + esc(trend.lead || '') + '</p>' +
        (trend.prior && trend.recent ? '<ul>' + sellWindow(trend.prior, 'Prior hour') + sellWindow(trend.recent, 'Latest hour') + '</ul>' : '') : '';
      var hourButton = verifiedPool && window === '24h' ? '<button type="button" class="lnk" data-q="Compare trade activity over the last two hours for ' +
        addr + '">Compare the last two hours</button>' : '';
      activity = '<div class="rsec"><h4>Sampled buy/sell activity</h4><p>' + esc(flow.lead || '') + '</p>' +
        (verifiedPool && amounts ? '<p>' + esc(usd(flow.buyUsd)) + ' buys · ' + esc(usd(flow.sellUsd)) + ' sells</p><p class="foot">' +
          esc(String(flow.count)) + ' verified swap rows' + (isNum(flow.firstAt) && isNum(flow.lastAt) ? ' · ' + esc(when(flow.firstAt)) +
          ' to ' + esc(when(flow.lastAt)) : '') + '</p>' : '') +
        (verifiedPool ? '<p class="foot"><a href="https://www.geckoterminal.com/solana/pools/' + esc(flow.address) +
          '" target="_blank" rel="noopener">Pool checked for swaps</a>' + (flow.cached ? ' · Cached trades' : '') +
          (flow.capped ? ' · Latest 300 provider rows only' : '') + '</p>' : '') +
        comparison + '<p class="brief-limit">' + esc(flow.scope || '') + '</p>' + hourButton + '</div>';
    }
    var flowButton = !flow && rows ? '<button type="button" class="lnk" data-q="Check ' + window +
      ' trade activity for ' + addr + '">Check buy/sell activity</button>' : '';
    var hypothesis = verifiedPool && m.hypothesis && m.hypothesis.text ? '<p class="brief-main">' + esc(m.hypothesis.text) +
      '</p><p class="brief-limit">' + esc(m.hypothesis.note || '') + '</p>' : '';
    var receipt = !m.recorded && TXT && TXT.movementReceipt ? TXT.movementReceipt(m) : null;
    var note = receipt ? '<details class="brief-evidence"><summary>Evidence note</summary>' +
      '<div class="brief-detail"><textarea class="proof-note" aria-label="Evidence note text" readonly rows="6">' + esc(receipt.markdown) +
      '</textarea><button type="button" class="lnk" data-copy-proof>Copy evidence note</button><span class="foot" role="status"></span></div></details>' : '';
    var recorded = m.recorded ? '<p class="foot"><strong>Recorded case · Not live</strong> · CoinGecko data captured 8 Dec 2026, 12:02 UTC.</p>' : '';
    var current = m.recorded ? '<button type="button" class="lnk" data-q="Check 1h trade activity for ' + addr +
      '" data-ask-label="Check current TripleT activity">Check current data</button>' : '';
    var evidence = (rows ? '<div class="move-pools">' + rows + '</div><p class="foot">CoinGecko API · Up to 3 pools ranked by liquidity from the first page' +
      (quote ? ' · Same quote: ' + esc(quote) : '') + (m.otherQuote > 0 ? ' · Other quote tokens excluded' : '') +
      (isFinite(Date.parse(m.at)) ? ' · Report ' + esc(when(m.at)) : '') + '.</p>' : '') + details + activity;
    return '<div class="ans ask-brief">' + recorded + '<p class="foot"><a href="https://www.geckoterminal.com/solana/tokens/' + addr +
      '" target="_blank" rel="noopener">' + header + '</a>' + (m.windowFromContext ? ' · Same window as last check' : '') +
      '</p>' + hypothesis + '<p class="' + (hypothesis ? 'foot' : 'brief-main') + '">' + esc(m.lead || 'No comparable result.') + '</p>' +
      '<p class="brief-limit">' + esc(m.gap || '') + '</p>' +
      (evidence ? '<details class="brief-evidence"><summary>See the evidence</summary><div class="brief-detail">' + evidence + '</div></details>' : '') +
      (m.recorded ? current : '<button type="button" class="lnk" data-q="Check ' + other + ' price move for ' +
        addr + '">Check ' + other + ' instead</button>' + flowButton + note) + '</div>';
  }
  function listedPairAnswer(m) {
    var labels = { cap:'Market cap', vol:'24h trading volume', change:'24h price change', price:'Price per token' };
    var lower = { cap:'market cap', vol:'24h trading volume', change:'24h price change', price:'price per token' };
    var assets = m && m.assets, key = m && m.metric;
    if (!Array.isArray(assets) || assets.length !== 2 || !Object.prototype.hasOwnProperty.call(labels,key) ||
        assets.some(function (a) { return !a || !/^[a-z0-9][a-z0-9-]{0,95}$/.test(a.id || ''); }) || assets[0].id === assets[1].id) {
      return '<p>I couldn’t verify this listing comparison.</p>';
    }
    var time = assets.map(function(a){ return Date.parse(a.updatedAt || ''); });
    var fresh = time.every(isFinite) && !assets.some(function(a){return a.old;}) && Math.abs(time[0]-time[1]) <= 300000;
    var valid = assets.every(function(a){return isNum(a[key]);});
    var name = function(a) { return a.name || a.id; };
    var lead = !valid ? 'CoinGecko didn’t report ' + lower[key] + ' for both listings.'
      : !fresh || m.reason ? 'The readings are too old, undated, or too far apart to rank.'
      : m.order === -1 ? 'Both listings report the same ' + lower[key] + '.'
      : [0,1].indexOf(m.order) !== -1 ? name(assets[m.order]) + ' reports the higher ' + lower[key] + '.'
      : 'I couldn’t verify the order of these readings.';
    var show = function(n){return !isNum(n) ? 'Not available' : key === 'change' ? pct(n) : usd(n);};
    var rows = assets.map(function(a) {
      return '<div class="move-pool"><div><a href="https://www.coingecko.com/en/coins/' + esc(a.id) + '" target="_blank" rel="noopener">' + esc(name(a)) +
        '</a><small>' + (isFinite(Date.parse(a.updatedAt || '')) ? 'Updated ' + esc(when(a.updatedAt)) + (a.old ? ' · older read' : '') : 'Update time unavailable') +
        '</small></div><strong>' + esc(show(a[key])) + '</strong></div>';
    }).join('');
    return '<div class="ans ask-brief"><p class="foot">' + labels[key] + ' · CoinGecko listed assets' + (m.fromContext ? ' · Same two listings' : '') + '</p><p class="brief-main">' + esc(lead) +
      '</p><div class="move-pools">' + rows + '</div><p class="brief-limit">' +
      (key === 'price' ? 'Unit price does not say which asset is larger or better value.' : 'Market figures only. This doesn’t measure safety or tell you which asset to buy.') + '</p></div>';
  }
  function listedMarketAnswer(m) {
    if (!m || !/^[a-z0-9][a-z0-9-]{0,95}$/.test(String(m.id || ''))) return '<p>I couldn’t verify this CoinGecko listing.</p>';
    var label = esc(m.name || m.id) + (m.symbol ? ' (' + esc(m.symbol) + ')' : '');
    var source = '<a href="https://www.coingecko.com/en/coins/' + esc(m.id) + '" target="_blank" rel="noopener">CoinGecko listing</a>';
    var updated = m.updatedAt && isFinite(Date.parse(m.updatedAt)) ? ' · Updated ' + esc(when(m.updatedAt)) + (m.old ? ' · More than 15 min old' : '')
      : ' · Update time unavailable';
    var val = function (n) { return isNum(n) ? usd(n) : 'Not available'; };
    return '<div class="ans ask-brief"><div><b>' + label + '</b><p class="foot mono">' + esc(m.id) + ' · USD market snapshot</p></div>' +
      '<p class="brief-main">Price: ' + val(m.price) + '</p>' +
      '<div class="tiles t3">' + tile('24h change', isNum(m.change) ? pct(m.change) : 'Not available', isNum(m.change) && m.change < 0 ? 'dn' : isNum(m.change) && m.change > 0 ? 'up' : '') +
      tile('24h volume', val(m.vol)) + tile('Market cap', val(m.cap)) + '</div><p class="foot">' + source + updated +
      '</p><p class="brief-limit">Market data only. Contract safety, pools and trading on a specific chain were not checked.</p>' +
      '<button type="button" class="lnk" data-q="History cg:' + esc(m.id) + ' 7d">7-day price history</button>' +
      '<button type="button" class="lnk" data-q="ATH cg:' + esc(m.id) + '">All-time high</button></div>';
  }
  function listedHistoryAnswer(m) {
    if (!m || !/^[a-z0-9][a-z0-9-]{0,95}$/.test(String(m.id || ''))) return '<p>I couldn’t verify this CoinGecko listing.</p>';
    var title = '<p class="foot mono">' + esc(m.name || m.id) + ' · USD</p>';
    var source = '<p class="foot"><a href="https://www.coingecko.com/en/coins/' + esc(m.id) + '" target="_blank" rel="noopener">CoinGecko listing</a> · Listed asset, not an individual pool.</p>';
    if (m.mode === 'ath-gap' && isNum(m.high) && m.high > 0) {
      var current = isNum(m.latest) && m.latest > 0 ? usd(m.latest) : 'Not available';
      var date = function (at) { return at && isFinite(Date.parse(at)) ? esc(when(at)) : 'Time unavailable'; };
      var comparable = isNum(m.belowAthPct) && m.belowAthPct >= 0 && m.belowAthPct <= 100 && !m.old;
      return '<div class="ans ask-brief">' + title + '<p class="brief-main">' +
        (comparable ? (m.belowAthPct < 0.05 && m.belowAthPct > 0 ? 'Less than 0.1%' : m.belowAthPct.toFixed(1) + '%') +
          ' below the reported all-time high' : 'Couldn’t verify the distance from the all-time high') + '</p>' +
        '<p>Latest reported: ' + current + ' <span class="foot">(' + date(m.latestAt) + (m.old ? ' · more than 15 min old' : '') + ')</span><br>' +
        'All-time high: ' + usd(m.high) + ' <span class="foot">(' + date(m.highAt) + ')</span></p>' +
        (comparable ? '' : '<p class="brief-limit">The latest price was missing, too old, or inconsistent with the reported high. No percentage was estimated.</p>') +
        source + '</div>';
    }
    if (m.mode === 'ath' && isNum(m.high) && m.high > 0) {
      return '<div class="ans ask-brief">' + title + '<p class="brief-main">CoinGecko all-time high: ' + usd(m.high) + '</p>' +
        '<p class="foot">' + (m.highAt && isFinite(Date.parse(m.highAt)) ? 'Recorded ' + esc(when(m.highAt)) : 'Date unavailable') + '.</p>' + source + '</div>';
    }
    var data = (Array.isArray(m.points) ? m.points : []).slice(0,60).filter(function (p) {
      return Array.isArray(p) && Number.isSafeInteger(p[0]) && p[0] > 0 && p[0] < 8640000000000000 && isNum(p[1]) && p[1] > 0;
    }).sort(function (a,b) { return a[0] - b[0]; });
    if (m.mode !== 'history' || [7,30].indexOf(m.days) < 0 || data.length < 2 || data[0][0] === data[data.length-1][0]) {
      return '<p>Not enough verified price history for this listing.</p>';
    }
    var start = data[0], end = data[data.length - 1], span = end[0] - start[0], delta = (end[1] / start[1] - 1) * 100;
    var nums = data.map(function (p) { return p[1]; }), lo = Math.min.apply(null,nums), range = Math.max.apply(null,nums) - lo;
    var prev = start[0], line = data.map(function (p, i) {
      var cmd = !i || p[0] - prev > m.days * 86400000 / 8 ? 'M' : 'L';
      prev = p[0];
      return cmd + (5 + (p[0] - start[0]) / span * 290).toFixed(1) + ' ' +
        (range ? (47 - (p[1] - lo) / range * 42) : 26).toFixed(1);
    }).join(' ');
    return '<div class="ans ask-brief">' + title + '<p class="brief-main">' + m.days + '-day request' +
      (isNum(delta) ? ' · ' + pct(delta) + ' between available samples' : '') + '</p>' +
      '<svg class="spark" viewBox="0 0 300 52" role="img" preserveAspectRatio="none" aria-label="CoinGecko USD price over the returned dates">' +
      '<path d="' + line + '" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>' +
      '<p class="foot">' + usd(start[1]) + ' on ' + esc(when(start[0])) + ' → ' + usd(end[1]) + ' on ' + esc(when(end[0])) + '.</p>' +
      source + '<button type="button" class="lnk" data-q="History cg:' + esc(m.id) + ' ' + (m.days === 7 ? '30d">Check 30 days' : '7d">Check 7 days') + '</button></div>';
  }
  function contractPriceAnswer(c) {
    if (!c || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(c.mint || '')) || !isNum(c.price) || c.price <= 0) return '<p>No verified on-chain quote.</p>';
    var addr = esc(c.mint);
    return '<div class="ans ask-brief">' + (c.label ? '<h4>' + esc(c.label) + '</h4>' : '') + '<p class="foot mono">Solana contract · ' + addr + '</p>' +
      '<p class="brief-main">On-chain price: ' + usd(c.price) + '</p>' +
      '<p>24h change: ' + (isNum(c.change) ? pct(c.change) : 'Not available') + '</p>' +
      (c.listing && isNum(c.volume24h) ? '<p>24h on-chain volume: ' + usd(c.volume24h) + '</p>' : '') +
      (c.listing && isNum(c.liquidity) ? '<p>On-chain liquidity: ' + usd(c.liquidity) + '</p>' : '') +
      '<p class="foot"><a href="https://www.geckoterminal.com/solana/tokens/' + addr + '" target="_blank" rel="noopener">CoinGecko API · GeckoTerminal</a>' +
      (c.cached ? ' · Cached' : '') + (c.lastTradeAt && isFinite(Date.parse(c.lastTradeAt)) ? ' · Last trade ' + esc(when(c.lastTradeAt)) : ' · Last trade time unavailable') + '</p>' +
      '<p class="brief-limit">GeckoTerminal picks the pricing pool. This is not a global listing price, a sell quote, or a safety check.</p>' +
      '<button type="button" class="lnk" data-q="Check 1h price move for ' + addr + '">Check price across pools</button></div>';
  }
  function marketPulseAnswer(p) {
    var g = p.stats, title = p.mode === 'attention' ? 'CoinGecko search trends' : 'Global crypto market';
    var moneyText = function (v) { return !isNum(v) ? 'Not available' : v >= 1e12 ? '$' + (v / 1e12).toFixed(2) + 'T' : usd(v); };
    var caption = g && g.updatedAt && isFinite(Date.parse(g.updatedAt)) ? ' · Updated ' + esc(when(g.updatedAt)) : ' · Update time unavailable';
    var stats = p.mode !== 'attention' ? '<div class="rsec"><h4>Market snapshot</h4>' + (g ?
      '<div class="tiles t3">' + tile('Market cap', moneyText(g.cap)) + tile('24h cap change', isNum(g.change) ? pct(g.change) : 'Not available',
        isNum(g.change) && g.change < 0 ? 'dn' : isNum(g.change) && g.change > 0 ? 'up' : '') + tile('24h volume', moneyText(g.vol)) + '</div>' +
      '<p class="foot">Bitcoin share: ' + (isNum(g.btcShare) ? g.btcShare.toFixed(1) + '%' : 'Not available') +
      ' · Ethereum share: ' + (isNum(g.ethShare) ? g.ethShare.toFixed(1) + '%' : 'Not available') + caption + (p.statsCached ? ' · Cached' : '') + '</p>'
      : '<p>Global market totals are not available right now.</p>') + '</div>' : '';
    var rows = (Array.isArray(p.attention) ? p.attention : []).slice(0,5).filter(function (r) {
      return r && /^[a-z0-9][a-z0-9-]{0,95}$/.test(String(r.id || ''));
    }).map(function (r) {
      var id = esc(r.id), label = esc(r.name || r.id) + (r.symbol ? ' (' + esc(r.symbol) + ')' : '');
      return '<div class="ck"><a class="grow" href="https://www.coingecko.com/en/coins/' + id + '" target="_blank" rel="noopener">' + label +
        '</a><button type="button" class="lnk" data-q="Market cg:' + id + '">Market snapshot</button></div>';
    }).join('');
    var source = '<a href="https://www.coingecko.com/en/highlights/trending-crypto" target="_blank" rel="noopener">CoinGecko trending</a>';
    var attention = p.mode !== 'global' ? '<div class="rsec"><h4>Trending searches · last 24h</h4>' + (rows ||
      '<p>' + (p.attention === null ? 'Search trends are unavailable right now.' : 'No usable listings returned.') + '</p>') +
      '<p class="foot">' + source + (p.attentionCached ? ' · Cached' : '') +
      (p.checkedAt && isFinite(Date.parse(p.checkedAt)) ? ' · Checked ' + esc(when(p.checkedAt)) : '') +
      '. Being searched is not the same as gaining price or trading volume.</p></div>' : '';
    return '<div class="ans ask-brief"><p class="brief-main">' + title + '</p>' + stats + attention +
      '<p class="foot">Data provided by <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">CoinGecko API</a>.</p></div>';
  }
  // Verified CoinGecko GETs captured 8 December 2026; these are not current reads.
  // Fixed demo choices preserve the true coverage and one traceable receipt per size.
  function recordedExitCase(key) {
    var cases = {
      "bonk": [
        {
          "mint": "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
          "exitCheck": {
            "address": "31p1hptjhFo6ZD8oBqkfutNXQKGGPyi7YcEAfsyKW777",
            "quoteMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            "liquidity": 185982.2829,
            "size": 500,
            "cached": false,
            "at": "2026-12-08T16:49:25.020Z",
            "symbol": "BONK",
            "examples": [
              {
                "signature": "4txeN6L3HsmqTT1EFJPr6JLRJ3vNtjb5VoRKXUJmXSai6HHbJKodiz4kxiXUy6LnLgUXJiJBdyKTKVDVg2ss6rAj",
                "usd": 511.51486725114296,
                "at": "2026-12-08T15:02:01.000Z"
              }
            ],
            "observed": 300,
            "verified": 300,
            "rejected": 0,
            "sampleWindow": {
              "firstAt": "2026-12-08T11:33:51.000Z",
              "lastAt": "2026-12-08T16:44:37.000Z"
            },
            "lead": "Sales near $500 were observed in the checked pool.",
            "gap": "Past swaps do not show what your order would receive now. Pool liquidity is not the amount you can sell. Only one pool and up to 300 recent swap rows were checked; the sample is not the full market.",
            "samePool": false,
            "recorded": true
          }
        },
        {
          "mint": "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
          "exitCheck": {
            "address": "31p1hptjhFo6ZD8oBqkfutNXQKGGPyi7YcEAfsyKW777",
            "quoteMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            "liquidity": 185982.2829,
            "size": 1000,
            "cached": false,
            "at": "2026-12-08T16:49:25.204Z",
            "symbol": "BONK",
            "examples": [
              {
                "signature": "5tfTYNys8iVEzVfaN416nR1XNhUNYTMPU8JCAhpgZmqFH74DhJ8Jcxkv2JyiyYimg59EY6jernhnV6xtxD3DonP3",
                "usd": 942.0053691306261,
                "at": "2026-12-08T11:59:28.000Z"
              }
            ],
            "observed": 300,
            "verified": 300,
            "rejected": 0,
            "sampleWindow": {
              "firstAt": "2026-12-08T11:33:51.000Z",
              "lastAt": "2026-12-08T16:44:37.000Z"
            },
            "lead": "Sales near $1,000 were observed in the checked pool.",
            "gap": "Past swaps do not show what your order would receive now. Pool liquidity is not the amount you can sell. Only one pool and up to 300 recent swap rows were checked; the sample is not the full market.",
            "samePool": true,
            "recorded": true
          }
        }
      ],
      "wif": [
        {
          "mint": "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
          "exitCheck": {
            "address": "EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx",
            "quoteMint": "So11111111111111111111111111111111111111112",
            "liquidity": 3379924.6743,
            "size": 500,
            "cached": false,
            "at": "2026-12-08T16:49:30.392Z",
            "symbol": "WIF",
            "examples": [
              {
                "signature": "6itfpDvhMzR96R8PRQrHTYcHw3nzYhSYnvnGNq7XtPp54GHuwmT7LHKNrNdCrWn8zzKMRfxbPxtSpP1mK4ggJD7",
                "usd": 497.7671258983469,
                "at": "2026-12-08T16:30:12.000Z"
              }
            ],
            "observed": 300,
            "verified": 300,
            "rejected": 0,
            "sampleWindow": {
              "firstAt": "2026-12-08T13:32:14.000Z",
              "lastAt": "2026-12-08T16:47:36.000Z"
            },
            "lead": "Sales near $500 were observed in the checked pool.",
            "gap": "Past swaps do not show what your order would receive now. Pool liquidity is not the amount you can sell. Only one pool and up to 300 recent swap rows were checked; the sample is not the full market.",
            "samePool": false,
            "recorded": true
          }
        },
        {
          "mint": "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
          "exitCheck": {
            "address": "EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx",
            "quoteMint": "So11111111111111111111111111111111111111112",
            "liquidity": 3379924.6743,
            "size": 1000,
            "cached": false,
            "at": "2026-12-08T16:49:30.533Z",
            "symbol": "WIF",
            "examples": [],
            "observed": 300,
            "verified": 300,
            "rejected": 0,
            "sampleWindow": {
              "firstAt": "2026-12-08T13:32:14.000Z",
              "lastAt": "2026-12-08T16:47:36.000Z"
            },
            "lead": "No comparable sale near $1,000 was verified in the checked sample.",
            "gap": "Past swaps do not show what your order would receive now. Pool liquidity is not the amount you can sell. Only one pool and up to 300 recent swap rows were checked; the sample is not the full market.",
            "samePool": true,
            "recorded": true
          }
        }
      ]
    };
    var m = /^(wif|bonk)-(500|1000)$/.exec(key || '');
    return m ? cases[m[1]][m[2] === '500' ? 0 : 1] : null;
  }
  function exitEvidenceAnswer(b) {
    var x = b.exitCheck;
    var addr = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
    var signature = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
    var checkedAt = Date.parse(x.at);
    var reportAt = Number.isFinite(checkedAt) ? (x.recorded ? ' · Captured ' + esc(utc(checkedAt)) : ' · Checked ' + esc(when(x.at))) : '';
    function utc(v) { return new Date(v).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'; }
    function ageAtCheck(v) {
      var delta = checkedAt - v;
      if (!Number.isFinite(delta) || delta < 0) return '';
      var m = Math.floor(delta / 60000);
      if (m < 1) return 'less than a minute before this check';
      if (m < 60) return m + ' min before this check';
      return Math.floor(m / 60) + 'h ' + (m % 60) + 'm before this check';
    }
    var other = x.comparison;
    var canCompare = other && addr.test(String(other.address || '')) && addr.test(String(x.address || '')) &&
      other.address !== x.address && addr.test(String(x.quoteMint || '')) && other.quoteMint === x.quoteMint;
    function poolSection(report, title, lead) {
      var label = title ? '<p><strong>' + esc(title) + '</strong></p>' : '';
      var info = isNum(report.liquidity) ? '<p>Pool liquidity reported: ' + esc(usd(report.liquidity)) + '</p>' : '';
      var proof = addr.test(String(report.address || '')) ? '<p class="foot"><a href="https://www.geckoterminal.com/solana/pools/' +
        esc(report.address) + '" target="_blank" rel="noopener">View checked pool</a>' +
        (addr.test(String(report.quoteMint || '')) ? ' · paired with ' + esc(report.quoteMint.slice(0, 4) + '…' + report.quoteMint.slice(-4)) : '') +
        (report.cached ? ' · cached data' : '') + '</p>' : '';
      var samples = (Array.isArray(report.examples) ? report.examples : []).filter(function (row) {
        return row && signature.test(String(row.signature || '')) && isNum(row.usd) && row.usd > 0 && Number.isFinite(Date.parse(row.at));
      }).slice(0, 3);
      var list = samples.length ? '<ul>' + samples.map(function (row) {
        var t = Date.parse(row.at), age = ageAtCheck(t);
        return '<li><a href="https://explorer.solana.com/tx/' + esc(row.signature) + '" target="_blank" rel="noopener">' +
          esc(row.usd >= 1000 ? '$' + row.usd.toLocaleString('en-US',{maximumFractionDigits:2}) : usd(row.usd)) + ' historical swap</a> · ' + esc(age ? age + ' (' + utc(t) + ')' : utc(t)) + '</li>';
      }).join('') + '</ul>' : '';
      var scope = isNum(report.observed) && isNum(report.verified) ? '<p class="foot">' + report.verified + ' of ' + report.observed +
        ' returned swap rows had verifiable direction and size.' + (!canCompare && isNum(report.size) ? ' Similar size means within 25%.' : '') + '</p>' : '';
      var earliest = Date.parse(report.sampleWindow && report.sampleWindow.firstAt);
      var latest = Date.parse(report.sampleWindow && report.sampleWindow.lastAt);
      var range = Number.isFinite(earliest) && Number.isFinite(latest) && latest >= earliest &&
        (!Number.isFinite(checkedAt) || latest <= checkedAt)
        ? '<p class="foot">Verified swaps in this sample: ' + esc(earliest === latest ? utc(latest) :
          utc(earliest) + ' to ' + utc(latest)) + '. Not a complete trade history.</p>' : '';
      return label + (lead ? '<p>' + esc(lead) + '</p>' : '') + info + list + proof + scope + range;
    }
    var lead = x.comparison && !canCompare ? x.firstLead : x.lead;
    var evidence = canCompare ? poolSection(x, 'First pool', x.firstLead) + poolSection(other, 'Second pool', other.lead) +
      (isNum(x.size) ? '<p class="foot">Similar size means within 25%.</p>' : '') : poolSection(x, null, '');
    var samePool = x.samePool === true ? '<p class="foot">' + (x.recorded ? 'Same pool and recorded sample.' :
      'Same pool as the previous check. Trade samples were requested again.') + '</p>' : '';
    var actions = '';
    if (x.recorded && (x.symbol === 'WIF' || x.symbol === 'BONK')) {
      actions = '<div class="exit-actions">' + (x.size === 500 ? '<button type="button" class="exit-next" data-exit-replay="' +
        x.symbol.toLowerCase() + '-1000">What about $1,000?</button>' : '') +
        '<button type="button" class="lnk" data-q="Exit check for ' + esc(b.mint) + ' $' + esc(x.size) +
        '" data-ask-label="Check current ' + esc(x.symbol) + ' swaps near $' + esc(x.size) + '">Check current swaps</button></div>';
    }
    return '<div class="ans ask-brief exit-brief"><p class="foot"><strong>Exit Check</strong> · ' + esc(x.symbol || b.mint.slice(0, 4) + '…' + b.mint.slice(-4)) +
      (!canCompare && x.cached ? ' · cached data' : '') + (x.recorded ? ' · Recorded case, not live' : '') + reportAt + '</p>' +
      '<p class="brief-main">' + esc(lead || '') + '</p>' + samePool +
      '<p class="brief-limit">Historical swaps, not a quote for your order.</p>' + actions +
      '<details class="brief-evidence exit-proof"><summary>See the evidence</summary>' + evidence +
      '<p class="foot">' + esc(x.comparison && !canCompare ? 'An additional pool could not be verified. This is historical evidence, not a quote.' : x.gap || '') +
      '</p><p class="foot">Data provided by <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">CoinGecko API</a>.</p></details></div>';
  }
  function buyRiskAnswer(b) {
    var x = b.buyRisk, mint = esc(x.mint);
    var order = { flag: 0, reported: 1, unknown: 2 };
    var list = (Array.isArray(x.checks) ? x.checks : []).filter(function (c) { return c && Object.prototype.hasOwnProperty.call(order, c.state); })
      .sort(function (a, b) { return order[a.state] - order[b.state]; }).map(function (c) {
        var label = c.state === 'flag' ? 'Risk flag' : c.state === 'reported' ? 'Reported by CoinGecko' : 'Not verified';
        return '<li><strong>' + esc(c.name) + '</strong> <span class="foot">' + label + '</span><br>' + esc(c.text) + '</li>';
      }).join('');
    var pool = x.pool && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(x.pool.address || '')) && isNum(x.pool.liquidity) && x.pool.liquidity > 0
      ? '<p><a href="https://www.geckoterminal.com/solana/pools/' + esc(x.pool.address) + '" target="_blank" rel="noopener">Checked pool</a> · ' +
      esc(usd(x.pool.liquidity)) + ' reported liquidity</p>' : '';
    return '<div class="ans ask-brief"><p class="foot"><a href="https://www.geckoterminal.com/solana/tokens/' + mint +
      '" target="_blank" rel="noopener">Buy Risk Check · ' + esc(x.symbol || short(x.mint)) + '</a>' +
      (x.cached ? ' · Cached data' : '') + (Number.isFinite(Date.parse(x.at)) ? ' · Checked ' + esc(when(x.at)) : '') +
      '</p><p class="brief-main">' + esc(x.lead || '') + '</p>' +
      (x.meaning ? '<p>' + esc(x.meaning) + '</p>' : '') +
      '<p class="brief-limit">' + esc(x.limit || '') + '</p>' +
      '<details class="brief-evidence"><summary>See the evidence</summary><div class="brief-detail"><ul class="why">' + list + '</ul>' + pool +
      '<p class="foot">' + esc(x.poolNote || '') + '</p></div></details>' +
      (x.next ? '<p class="foot">' + esc(x.next) + '</p>' : '') +
      '<button type="button" class="lnk" data-q="Exit check for ' + mint + '">Check exit evidence</button>' +
      '<button type="button" class="lnk" data-q="Check holder concentration for ' + mint + '">Check holder concentration</button>' +
      '<p class="foot">Data provided by <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">CoinGecko API</a> · Not financial advice.</p></div>';
  }
  function holderConcentrationAnswer(b) {
    var history = !!b.holderHistory, x = b.holderHistory || b.holderCheck, mint = esc(x.mint);
    var time = Number.isFinite(Date.parse(x.sourceAt)) ? 'Holder data updated ' + esc(when(x.sourceAt)) +
      (x.older ? ' · Snapshot more than 24 hours old' : '') : esc(x.dataNote || '');
    if (history && x.latest && Number.isFinite(Date.parse(x.latest.at))) {
      time = 'Latest observation: ' + esc(when(x.latest.at)) + (x.older ? ' · More than 24 hours old' : '') +
        (x.earlier && Number.isFinite(Date.parse(x.earlier.at)) ? ' · Earlier: ' + esc(when(x.earlier.at)) : '');
    }
    return '<div class="ans ask-brief"><p class="foot"><a href="https://www.geckoterminal.com/solana/tokens/' + mint +
      '" target="_blank" rel="noopener">' + (history ? 'Holder count' : 'Holder concentration') + ' · ' + esc(x.symbol || short(x.mint)) + '</a>' +
      (x.cached ? ' · Cached response' : '') + '</p><p class="brief-main">' + esc(x.lead || '') + '</p>' +
      (x.meaning ? '<p>' + esc(x.meaning) + '</p>' : '') + (time ? '<p class="foot">' + time + '</p>' : '') +
      '<p class="brief-limit">' + esc(x.limit || '') + '</p>' +
      (history ? '' : '<button type="button" class="lnk" data-q="Check holder count for ' + mint + '">Check holder count change</button>') +
      '<p class="foot">Data provided by <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">CoinGecko API</a>.</p></div>';
  }
  function poolHoursAnswer(x) {
    var address = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
    if (!x || !address.test(x.address || '') || !address.test(x.mint || '') || !address.test(x.other || '') ||
        !x.trend || !Number.isSafeInteger(x.end) || x.end - x.start !== 7200000 || x.end % 3600000 !== 0 ||
        x.start <= 0 || x.end > Date.now()) return '<p>I couldn’t verify this pool comparison.</p>';
    function row(v, label, start, end) {
      if (!v || v.start !== start || v.end !== end || !isNum(v.sellUsd) || v.sellUsd < 0 ||
          !isNum(v.sellShare) || v.sellShare < 0 || v.sellShare > 100 || !Number.isSafeInteger(v.count) || v.count < 3) return '';
      return '<li><strong>' + label + '</strong> (' + esc(when(start)) + '–' + esc(when(end)) + '): ' + esc(usd(v.sellUsd)) +
        ' sold · ' + esc(v.sellShare.toFixed(1)) + '% of sampled swap value · ' + esc(v.count) + ' swaps</li>';
    }
    var middle = x.end - 3600000;
    var a = row(x.trend.prior, 'Prior completed hour', x.start, middle);
    var b = row(x.trend.recent, 'Latest completed hour', middle, x.end);
    return '<div class="ans ask-brief"><p class="brief-main">' + esc(x.trend.lead || '') + '</p>' +
      '<p class="brief-limit">' + esc(x.limit || '') + '</p><details class="brief-evidence"><summary>See the evidence</summary>' +
      '<p class="foot">Completed window: ' + esc(when(x.start)) + '–' + esc(when(x.end)) + '.</p>' +
      (a && b ? '<ul>' + a + b + '</ul>' : '') +
      '<p><a href="https://www.geckoterminal.com/solana/pools/' + esc(x.address) + '" target="_blank" rel="noopener">CoinGecko’s linked pool</a> · Base token ' +
      esc(short(x.mint)) + ' · Quote token ' + esc(short(x.other)) + (x.capped ? ' · Latest 300 provider rows only' : '') + '</p>' +
      '<p class="foot">The linked pool page shows current information, not a receipt for these historical samples.</p></details></div>';
  }
  function poolRangeAnswer(x) {
    var rangeEnd = x && x.end;
    if (!x || !Array.isArray(x.windows) || x.windows.length !== 2) return '<p>I couldn’t verify this time range.</p>';
    function utc(n) { return new Date(n).toISOString().slice(0,-1).replace(/\.000$/,'').replace('T',' ') + ' UTC'; }
    var card = function (w,i) {
      if (!w || w.start !== (i ? rangeEnd-3600000 : x.start) || w.end !== (i ? rangeEnd : rangeEnd-3600000)) return '';
      var show = Number.isSafeInteger(w.count) && w.count > 0 && isNum(w.sellUsd) && w.sellUsd >= 0;
      return '<div class="pool-hour"><strong>' + (i ? 'Second hour' : 'First hour') + '</strong><br><span class="foot">' +
        esc(utc(w.start)) + '<br>to ' + esc(utc(w.end)) + '</span><br>' +
        (show ? esc(usd(w.sellUsd)) + (x.complete ? ' sold in CoinGecko’s record' : ' sold in verified sample only') : 'No verified sell amount to show') +
        (show && x.complete && isNum(w.sellShare) && w.sellShare >= 0 && w.sellShare <= 100 ? ' · ' + w.sellShare.toFixed(1) + '% sell share' : '') +
        (show ? '<br><span class="foot">' + esc(w.count) + ' swap rows · ' + esc(w.transactions) + ' transaction hashes</span>' : '') + '</div>';
    };
    return '<div class="ans ask-brief"><p class="brief-main">' + esc(x.lead || '') + '</p>' +
      (x.reason ? '<p class="brief-limit">' + esc(x.reason) + '</p>' : '') +
      x.windows.map(card).join('') +
      '<p class="foot"><a href="https://www.geckoterminal.com/solana/pools/' + esc(x.address) +
      '" target="_blank" rel="noopener">View the exact pool</a> · CoinGecko range data' + (x.cached ? ' · Includes cached pages' : '') +
      '. ' + esc(x.limit || '') + '</p></div>';
  }
  function pinPoolHours(x) {
    var addr = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
    if (!x || ![x.address,x.mint,x.other].every(function(v){return typeof v === 'string' && addr.test(v);}) ||
        x.mint === x.other || !Number.isSafeInteger(x.start) || !Number.isSafeInteger(x.end) ||
        x.start <= 0 || x.end - x.start !== 7200000 || x.end > Date.now()) return null;
    return {address:x.address,mint:x.mint,other:x.other,start:x.start,end:x.end};
  }
  function establishedMarketAnswer(m) {
    var addr = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
    if (!addr.test(m.mint || '') || !addr.test(m.address || '')) return '<p>I couldn’t verify this exact market.</p>';
    var listed = typeof m.listing === 'string' && /^[a-z0-9][a-z0-9-]{0,95}$/.test(m.listing);
    var alt = (Array.isArray(m.alternatives) ? m.alternatives : []).slice(0,3).filter(function(o){
      return o && o.mint !== m.mint && addr.test(o.mint || '');
    }).map(function(o) {
      return '<button type="button" class="lnk ask-mint-option" data-q="Check ' + esc(o.mint) + '"><strong>' +
        esc(o.name || o.sym || 'Solana token') + '</strong><span class="foot">' + esc(o.mint) + '</span></button>';
    }).join('');
    var numbers = [['Price',m.price,usd],['24h change',m.change24h,pct],['Pool liquidity',m.liquidity,usd],['24h pool volume',m.volume24h,usd]];
    return '<div class="ans ask-brief"><p class="brief-main">' + esc(m.name || m.ticker || 'Token') + ' · Solana · ' + esc(short(m.mint)) + '</p>' +
      '<p class="brief-limit">' + (listed ? 'CoinGecko’s listing matches this contract.' :
        'Most likely match: this established token leads the same-ticker results in liquidity and activity. Not proof of originality.') + '</p>' +
      '<div class="tiles t2">' + numbers.map(function(a){return tile(a[0],isNum(a[1]) ? a[2](a[1]) : 'Not available')}).join('') + '</div>' +
      '<p class="foot">One pool, not the whole market. Not a safety rating.' +
        (Number.isFinite(Date.parse(m.checkedAt)) ? ' · Checked ' + esc(when(m.checkedAt)) : '') + (m.cached ? ' · Cached' : '') + '</p>' +
      '<details class="brief-evidence"><summary>See the evidence</summary><p class="foot">Token contract: ' + esc(m.mint) + '</p>' +
      '<p><a href="https://www.geckoterminal.com/solana/pools/' + esc(m.address) + '" target="_blank" rel="noopener">CoinGecko pool source</a>' +
      (listed ? ' · <a href="https://www.coingecko.com/en/coins/' + esc(m.listing) + '" target="_blank" rel="noopener">CoinGecko listing</a>' : '') + '</p></details>' +
      (alt ? '<details class="brief-evidence"><summary>Different token?</summary>' + alt + '</details>' : '') + '</div>';
  }
  function renderAsk(b) {
    var poolBefore = typeof LAST_POOL_HOURS !== 'undefined' ? LAST_POOL_HOURS : null;
    LAST_POOL_HOURS = null; LAST_EXIT = null;
    LAST_MOVE = null; LAST_MARKET = null; LAST_MARKET_PAIR = null; LAST_MARKET_DAYS = null;
    if (b.establishedMarket) {
      var match = b.establishedMarket;
      LAST = b.source === 'coingecko-established-solana-match' && match.mint === b.mint && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(b.mint || '') ? b.mint : null;
      return LAST ? establishedMarketAnswer(match) : '<p>I couldn’t verify this exact token.</p>';
    }
    if (b.marketPair) {
      LAST = null;
      var pair = b.marketPair.assets;
      if (!b.mint && !b.resolution && b.source === 'coingecko-listed-comparison' && Array.isArray(pair) &&
          pair.length === 2 && pair.every(function(a) { return a && typeof a.id === 'string' && /^[a-z0-9][a-z0-9-]{0,95}$/.test(a.id); }) &&
          pair[0].id !== pair[1].id) LAST_MARKET_PAIR = pair.map(function(a) {return a.id;});
      return listedPairAnswer(b.marketPair);
    }
    if (b.poolHours || b.poolRange) {
      LAST = null;
      LAST_POOL_HOURS = pinPoolHours(b.poolHours || b.poolRange);
      return b.poolRange && LAST_POOL_HOURS ? poolRangeAnswer(b.poolRange) :
        b.poolHours ? poolHoursAnswer(b.poolHours) : '<p>I couldn’t verify this pool comparison.</p>';
    }
    if (b.resolution && ['need-exact-comparison-pool','comparison-pool-mismatch'].includes(b.resolution.code)) LAST_POOL_HOURS = poolBefore;
    var holderResult = b.holderHistory || b.holderCheck;
    if (holderResult) {
      LAST = holderResult.mint === b.mint && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(b.mint || '')) ? b.mint : null;
      return LAST ? holderConcentrationAnswer(b) : '<p>I couldn’t verify the token in this holder check.</p>';
    }
    if (b.buyRisk) {
      LAST = b.buyRisk.mint === b.mint && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(b.mint || '')) ? b.mint : null;
      return LAST ? buyRiskAnswer(b) : '<p>I couldn’t verify the token in this risk check.</p>';
    }
    if (b.exitCheck) {
      LAST = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(b.mint || '')) ? b.mint : null;
      var ex = b.exitCheck;
      var addr = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
      if (LAST && b.source === 'coingecko-exit-evidence') {
        var fallback = ex.comparison && Array.isArray(ex.comparison.examples) && ex.comparison.examples.length ? ex.comparison : ex;
        if (addr.test(fallback.address || '') && addr.test(fallback.quoteMint || '') && fallback.quoteMint !== LAST &&
            fallback.quoteMint === ex.quoteMint) LAST_EXIT = {mint:LAST,address:fallback.address,other:fallback.quoteMint};
      }
      return LAST ? exitEvidenceAnswer(b) : '<p>I couldn’t verify the token in this exit check.</p>';
    }
    if (b.pulse) { LAST = null; return marketPulseAnswer(b.pulse); }
    if (b.contractPrice) {
      LAST = b.contractPrice.mint === b.mint && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(b.mint || '')) ? b.mint : null;
      return contractPriceAnswer(LAST ? b.contractPrice : null);
    }
    if (b.marketHistory || b.market) {
      LAST = null;
      var market = b.marketHistory || b.market;
      if (!b.mint && !b.resolution && /^[a-z0-9][a-z0-9-]{0,95}$/.test(String(market.id || '')) &&
          b.source === (b.marketHistory ? 'coingecko-market-history' : 'coingecko-market')) {
        LAST_MARKET = market.id;
        if (market.mode === 'history' && (market.days === 7 || market.days === 30)) LAST_MARKET_DAYS = market.days;
      }
      return b.marketHistory ? listedHistoryAnswer(market) : listedMarketAnswer(market);
    }
    if (b.movement) {
      var m = b.movement;
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(m.mint || '')) || m.mint !== b.mint) {
        LAST = null;
        return '<p>I couldn’t verify the token in this pool report.</p>';
      }
      LAST = m.mint;
      if (m.window === '1h' || m.window === '24h') LAST_MOVE = { mint: LAST, window: m.window };
      return movementAnswer(m);
    }
    if (b.comparison) {
      LAST = null;
      return compareAnswer(b.comparison);
    }
    var code = b.resolution && b.resolution.code;
    var resultMint = b.research ? b.research.mint : b.mint;
    if (b.research && b.mint && resultMint !== b.mint) {
      LAST = null;
      return '<p>I couldn’t verify which token this result belongs to. Paste the exact address and try again.</p>';
    }
    LAST = !code && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(resultMint || '')) ? resultMint : null;
    if (code) {
      var options = b.resolution.options || [];
      var marketOptions = Array.isArray(b.resolution.marketOptions) ? b.resolution.marketOptions : [];
      var shownMarkets = marketOptions.slice(0,5).filter(function (m) {
        return m && /^[a-z0-9][a-z0-9-]{0,95}$/.test(String(m.id || ''));
      });
      if (shownMarkets.length > 1) LAST_CANDS = { mints: shownMarkets.map(function (m) { return m.question || ('Market cg:' + m.id); }), at: Date.now() };
      if (marketOptions.length) return md(b.answer) + shownMarkets.map(function (m) {
        return '<button type="button" class="lnk ask-mint-option" data-q="' + esc(m.question || ('Market cg:' + m.id)) + '">' +
          esc(m.name || m.id) + (m.symbol ? ' (' + esc(m.symbol) + ')' : '') + ' · ' + esc(m.id) + '</button>';
      }).join('');
      var validOptions = options.slice(0, 5).filter(function (c) { return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(c.mint || '')); });
      if (validOptions.length > 1) LAST_CANDS = { mints: validOptions.map(function (c) { return c.question || c.mint; }), at: Date.now() };
      var total = b.resolution.total, ambiguity = code === 'ambiguous';
      var note = ambiguity && Number.isSafeInteger(total) && total >= validOptions.length && validOptions.length
        ? '<p class="foot">Showing ' + Math.min(2, validOptions.length) + ' of ' + total +
          ' matches found. Match the contract address. Pool volume is not a recommendation.</p>' : '';
      var cards = validOptions.map(function (c) {
        var name = c.name || c.sym || 'Solana token';
        var ticker = c.sym && c.sym.toLowerCase() !== String(name).toLowerCase() ? ' (' + c.sym + ')' : '';
        var pool = ambiguity && c.pool && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(c.pool.address || '')) ? c.pool : null;
        var context = pool ? [
          pool.quote ? 'Paired with ' + pool.quote : '',
          pool.dex || '',
          isNum(pool.volume24h) && pool.volume24h >= 0 ? '24h volume in this pool: ' + usd(pool.volume24h) : '',
        ].filter(Boolean).join(' · ') : '';
        return '<button type="button" class="lnk ask-mint-option" data-q="' + esc(c.question || ('Check ' + c.mint)) + '">' +
          '<strong>' + esc(name + ticker) + '</strong><span class="foot">' + esc(c.mint) + '</span>' +
          (context ? '<span class="foot">' + esc(context) + '</span>' : '') + '</button>';
      });
      var rest = ambiguity && cards.length > 2
        ? '<details class="brief-evidence"><summary>Show ' + (cards.length - 2) + (cards.length === 3 ? ' more match' : ' more matches') + '</summary>' +
          cards.slice(2).join('') + '</details>' : '';
      return md(b.answer) + note + (ambiguity ? cards.slice(0,2).join('') + rest : cards.join(''));
    }
    if (b.research) {
      var change = observeAsk(b.research, b.focusMode === 'compare');
      return researchAnswer(change ? Object.assign({}, b, { focus: change }) : b, D.by[b.research.mint]);
    }
    return md(b.answer) + aiNote(b);
  }
  var ASK_V2_CONTEXT = null;
  var ASK_V2_TTL = 10 * 60 * 1000;
  function askReference(row) {
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(row && row.mint || '')) return row.mint;
    if (/^[a-z0-9][a-z0-9-]{0,95}$/.test(row && row.id || '')) return 'cg:' + row.id;
    return null;
  }
  function askCandidates(b, question) {
    var subject = b.plan && b.plan.subjects && b.plan.subjects[b.candidateIndex];
    if (typeof subject !== 'string' || !subject.trim() || subject.length > 100) return [];
    var escaped = subject.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&');
    var m = new RegExp('(?:^|[^\\p{L}\\p{N}_])(' + escaped + ')(?![\\p{L}\\p{N}_])', 'iu').exec(question);
    if (!m) return [];
    var index = m.index + m[0].length - m[1].length;
    if (question.charAt(index-1) === '$') index--;
    var end = m.index + m[0].length;
    var seen = new Set();
    return (Array.isArray(b.candidates) ? b.candidates : []).slice(0, 5).flatMap(function (row) {
      var ref = askReference(row);
      if (!ref || seen.has(ref)) return [];
      var next = question.slice(0,index) + ref + question.slice(end);
      if (next.length > 500) return [];
      seen.add(ref);
      var network = row.mint ? 'Solana' : (Array.isArray(row.chains) ? row.chains.slice(0,2).join(', ') : '') || 'CoinGecko listing';
      return [{label:row.name || row.symbol || row.sym || ref,ref:ref,network:network,question:next}];
    });
  }
  function askPreviewContext(b, question, choices, now) {
    if (b.status === 'ambiguous' && choices.length) return {at:now, choices:choices};
    if (b.status !== 'ok' && b.status !== 'partial') return null;
    var assets = (Array.isArray(b.receipt && b.receipt.entities) ? b.receipt.entities : []).slice(0,2).map(askReference);
    return assets.length && assets.every(Boolean) && new Set(assets).size === assets.length ? {at:now,assets:assets} : null;
  }
  function askPreviewRequest(question, state, now) {
    var q = question.trim().replace(/[?!.,]+$/,'').trim();
    var active = state && Number.isFinite(state.at) && now >= state.at && now - state.at <= ASK_V2_TTL ? state : null;
    var ord = /^(?:(?:yang\s+)?(pertama|kedua|ketiga|keempat|kelima|ke\s*-?\s*[1-5]|[1-5])(?:\s+(?:gimana|bagaimana|dong))?|(?:what about\s+)?(?:the\s+)?(first|second|third|fourth|fifth)(?:\s+one)?)$/i.exec(q);
    if (ord) {
      var rank = {pertama:1,kedua:2,ketiga:3,keempat:4,kelima:5,first:1,second:2,third:3,fourth:4,fifth:5};
      var n = rank[(ord[1]||ord[2]).toLowerCase()] || Number((ord[1]||'').replace(/\D/g,''));
      var choice = active && active.choices && active.choices[n-1];
      var compared = active && active.assets && active.assets.length > 1 && active.assets[n-1];
      return choice ? {q:choice.question} : compared ? {q:compared} : {error:'Pilihan itu nggak ada di daftar terakhir. Sebutkan nama token atau alamatnya.'};
    }
    var focus = active && active.assets && active.assets.length === 1 ? active.assets[0] : null;
    var compare = /^(?:(?:kalau\s+)?dibanding(?:kan)?(?:\s+(?:sama|dengan))?|compare\s+(?:it\s+)?(?:to|with)|versus|vs)\s+(\$?[\p{L}\p{N}][\p{L}\p{N} ._-]{0,47})$/iu.exec(q);
    if (compare) return focus ? {q:'Bandingkan '+focus+' vs '+compare[1], bound:true} : {error:'Mau dibandingkan dengan token apa? Sebutkan kedua nama atau alamatnya.'};
    // Match subject-free follow-ups only. "BONK layak dibeli?" must resolve BONK, not the old focus.
    var entry = /^(?:(?:jadi|kalau gitu|terus)[, ]+)?(?:(?:apa|apakah|menurut lo|menurutmu) +)?(?:(?:token ini|token itu|ini|itu|dia) +)?(?:layak|pantas|worth|bagus|oke|ok|cocok) +(?:di *beli|buat (?:di *beli|beli)|untuk (?:di *beli|beli)|beli|buat entry|untuk entry)(?: +(?:sekarang|hari ini))?(?: +(?:nggak|ngga|ngak|gak|ga|enggak|engga|engak|tidak|atau tidak|atau nggak))?(?: +(?:menurut lo|bro|ya|nih))?$/iu.test(q)
       || /^(?:so[, ]+)?(?:should i (?:buy|enter)(?: it| this token| this)?|is (?:it|this|this token) worth buying|is this a good entry)(?: now| right now)?$/iu.test(q);
    if (entry) return focus ? {q:focus+' layak dibeli?',bound:true} :
      {error:'Belum ada satu token yang aktif. Sebutkan nama atau pilih token dulu supaya gue nggak salah cek.'};
    var safety = /^(?:(?:apa|apakah|jadi) +)?(?:(?:token ini|token itu|ini|itu) +)?aman(?: +(?:di *beli|buat beli|untuk dibeli))?(?: +(?:nggak|ngga|gak|ga|enggak|engga|tidak))?$/iu.test(q)
      || /^is (?:it|this token) safe(?: to buy)?$/iu.test(q);
    if (safety) return focus ? {q:'Cek risiko '+focus,bound:true} :
      {error:'Token mana yang lo maksud? Sebutkan nama atau alamatnya dulu.'};
    var turns = [
      [/^(?:apa\s+)?risikonya(?:\s+apa)?$|^(?:what about|what are) (?:its|the) risks?$/i,'Cek risiko '],
      [/^(?:berapa\s+)?harganya(?:\s+(?:sekarang|berapa))?$|^(?:what(?:’s|'s| is) )?its price(?: now)?$/i,'Berapa harga '],
      [/^(?:gimana|bagaimana)\s+kondisinya$|^how is it doing$/i,'Cek '],
      [/^(?:kenapa|mengapa) (?:harganya |dia )?(?:naik|turun)$|^why did it (?:rise|fall|drop)$/i,'Kenapa harga '],
    ];
    for (var i=0;i<turns.length;i++) {
      if (!turns[i][0].test(q)) continue;
      if (!focus) return {error:'Token mana yang lo maksud? Sebutkan nama atau alamatnya dulu.'};
      var suffix = i===3 ? (/\b(?:naik|rise)\b/i.test(q)?' naik':' turun') : '';
      return {q:turns[i][1]+focus+suffix,bound:true};
    }
    return {q:question};
  }
  function renderAskPreview(b, choices, skipSources) {
    var lines = String(b.answer || '').split('\n');
    var result = '<p class="lead">' + esc(lines.shift()) + '</p>' + lines.filter(Boolean).map(function (x) {
      return '<p>' + esc(x) + '</p>';
    }).join('');
    choices.forEach(function (choice, n) {
      result += '<button type="button" class="lnk ask-mint-option" data-q="' + esc(choice.question) +
        '" data-ask-label="' + esc('Pilih ' + (n+1) + ': ' + choice.label) + '"><strong>' +
        esc((n+1) + '. ' + choice.label + ' · ' + choice.network) + '</strong><span class="foot">' +
        esc(choice.ref) + '</span></button>';
    });
    if (Array.isArray(b.followups)) {
      result += '<div class="chips">' + b.followups.slice(0, 3).map(function (item) {
        return '<button type="button" class="lnk" data-q="' + esc(item.question) + '">' + esc(item.label) + '</button>';
      }).join('') + '</div>';
    }
    if (!skipSources && Array.isArray(b.evidence) && b.evidence.length) {
      var src = [...new Map(b.evidence.map(function (f) { return [f.source.endpoint, f.source]; })).values()];
      result += '<details class="brief-evidence"><summary>CoinGecko sources</summary><ul>' + src.map(function (f) {
        var href = /^https:\/\/www\.(coingecko\.com|geckoterminal\.com)\//.test(f.url) ? f.url : 'https://www.coingecko.com/en/api';
        return '<li><a target="_blank" rel="noopener noreferrer" href="' + esc(href) + '">' + esc(f.endpoint) +
          '</a> · ' + (f.cached ? 'Cache read ' : 'Retrieved ') + esc(f.retrievedAt) + '</li>';
      }).join('') + '</ul></details>';
    }
    return result;
  }
  async function askAiPreview(q) {
    var previous = ASK_V2_CONTEXT;
    var next = askPreviewRequest(q,previous,Date.now());
    if (next.error) return '<p>' + esc(next.error) + '</p>';
    ASK_V2_CONTEXT = next.bound ? previous : null;
    try {
      var r = await fetch((S.bridge.local ? '' : API) + '/api/ask-v2', {method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({question:next.q}),signal:AbortSignal.timeout(25000)});
      var b = await r.json();
      if (r.status === 429) return '<p>Too many requests. Try again in a minute.</p>';
      if (!r.ok || !b.answer) throw new Error('Ask unavailable');
      var choices=askCandidates(b,next.q);
      ASK_V2_CONTEXT=askPreviewContext(b,next.q,choices,Date.now()) ||
        (next.bound && ['unavailable','no_data'].includes(b.status) ? previous : null);
      return renderAskPreview(b,choices);
    } catch (e) { return '<p>Ask could not fetch an answer. No conclusion was made.</p>'; }
  }
  // V3 keeps context in this tab. The Worker re-verifies every selected asset.
  var ASK_V3_STATE = {assets:[],history:[],at:0,pending:null};
  var ASK_V3_MODE='quick';
  function bindResearchMode(){
    if(new URLSearchParams(location.search).get('ask')!=='v3')return;
    var form=$('ask');
    if(!form||$('research-mode'))return;
    var panel=document.createElement('div');
    panel.id='research-mode';panel.className='research-mode';
    panel.setAttribute('role','group');panel.setAttribute('aria-label','Research mode');
    panel.innerHTML='<button type="button" data-research-mode="quick" aria-pressed="true">Quick</button><button type="button" data-research-mode="deep" aria-pressed="false">Deep Research</button><span class="foot" aria-live="polite">Fast evidence-based answers</span>';
    form.insertAdjacentElement('afterend',panel);
    panel.addEventListener('click',function(e){
      var button=e.target.closest('[data-research-mode]');
      if(!button||ASK_PENDING)return;
      ASK_V3_MODE=button.getAttribute('data-research-mode')==='deep'?'deep':'quick';
      panel.querySelectorAll('[data-research-mode]').forEach(function(b){b.setAttribute('aria-pressed',String(b===button));});
      panel.querySelector('.foot').textContent=ASK_V3_MODE==='deep'?'Up to two evidence-driven research rounds':'Fast evidence-based answers';
    });
  }
  // V3 citations map to individual facts, not deduplicated endpoint rows.
  // All model/provider strings remain escaped, and links are allowlisted.
  function renderV3Evidence(b) {
    var facts=Array.isArray(b.evidence)?b.evidence:[];
    if(!facts.length)return '';
    var html='<details class="brief-evidence"><summary>Verified facts &amp; sources</summary><ol>';
    html+=facts.map(function(f,i){
      f=f||{};
      var source=f.source||{}, href=String(source.url||'');
      var endpoint=esc(source.endpoint||'CoinGecko source');
      var link=/^https:\/\/www\.(coingecko\.com|geckoterminal\.com)\//.test(href)?
        '<a target="_blank" rel="noopener noreferrer" href="'+esc(href)+'">'+endpoint+'</a>':endpoint;
      return '<li><strong>F'+(i+1)+'</strong> '+esc(f.text||'')+
        '<div class="foot">'+link+' · '+(source.cached?'Cache read ':'Retrieved ')+esc(source.retrievedAt||'time unavailable')+'</div></li>';
    }).join('');
    return html+'</ol></details>';
  }
  async function askAiConversation(q) {
    var state=ASK_V3_STATE, now=Date.now();
    if(now-state.at>30*60*1000) state=ASK_V3_STATE={assets:[],history:[],at:0,pending:null};
    var history=state.history.slice(-6), assets=state.assets.slice(0,2), question=q, researchMode=ASK_V3_MODE;
    if(state.pending) {
      var rank=/^(?:pilih\s+|select\s+)?([1-5])(?:[.:]\s*.*)?$/i.exec(q.trim());
      var chosen=rank?state.pending.choices[Number(rank[1])-1]:state.pending.choices.find(function(c){return c.question===q;});
      if(chosen) { question=chosen.question; assets=state.pending.assets; }
    }
    try {
      var response=await fetch((S.bridge.local ? '' : API)+'/api/ask-v3',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({question:question,context:{assets:assets,history:history},researchMode:researchMode}),signal:AbortSignal.timeout(45000)});
      var b=await response.json();
      if(response.status===429) return '<p>Too many requests. Try again in a minute.</p>';
      if(!response.ok||typeof b.answer!=='string') throw Error('Ask V3 unavailable');
      var choices=askCandidates(b,question);
      var nextAssets=b.contextAction==='retain'?assets:[];
      if(b.contextAction==='set') nextAssets=(b.receipt.entities||[]).slice(0,2).map(askReference).filter(Boolean);
      ASK_V3_STATE={assets:nextAssets,at:Date.now(),pending:choices.length?{choices:choices,assets:assets}:null,
        history:history.concat([{role:'user',content:question.slice(0,500)},{role:'assistant',content:b.answer.slice(0,900)}]).slice(-6)};
      var html=renderAskPreview(b,choices,true)+renderV3Evidence(b);
      if(Array.isArray(b.gaps)&&b.gaps.length) html+='<p class="foot">Data gaps: '+esc(b.gaps.join('; '))+'</p>';
      if(b.answerMode==='evidence-fallback') html+='<p class="foot">AI synthesis unavailable · verified evidence only</p>';
      if(researchMode==='deep'&&b.researchTrace&&Array.isArray(b.researchTrace.rounds)){
        var trace=b.researchTrace;
        var statuses={additional_evidence_collected:'Additional evidence collected',initial_evidence_sufficient:'Initial evidence sufficient',additional_plan_unavailable:'Additional planner unavailable',additional_data_unavailable:'Additional data unavailable',deadline_skipped:'Additional round skipped due to time limit',no_additional_options:'No additional eligible research',not_started:'No asset research required or started'};
        html+='<details class="brief-evidence"><summary>Deep Research · '+esc(String(trace.rounds.length))+' research round(s)</summary><p class="foot">'+esc(statuses[trace.status]||'Research status unavailable')+'</p>'+trace.rounds.slice(0,2).map(function(round,i){
          return '<p>Round '+(i+1)+': '+esc((Array.isArray(round.requests)?round.requests:[]).map(function(r){return String(r.kind)+(r.window==='none'?'':' · '+String(r.window));}).join(', '))+' · '+esc(String(round.factCount))+' facts · '+esc(String(round.gapCount))+' gaps</p>';
        }).join('')+'</details>';
      }
      return html;
    } catch(e) { return '<p>Ask V3 could not fetch an answer. No conclusion was made; your previous context is retained.</p>'; }
  }
  function askAi(q) {
    return bridgeChat(q).then(renderAsk, function () {
      LAST = null; LAST_MOVE = null; LAST_MARKET = null; LAST_MARKET_PAIR = null; LAST_POOL_HOURS = null; LAST_EXIT = null;
      return '<p>I couldn’t verify an answer just now. Try again or paste the exact Solana token address.</p>';
    });
  }
  function ask(question, displayQuestion, recordedCase) {
    var q = String(question || '').trim().slice(0, 300);
    if (!q || ASK_PENDING) return;
    if (S.view !== 'home') go('home');
    var h = $('hello'); if (h) h.remove();
    var cs = $('cats'); if (cs) cs.remove();
    var ch = $('chat'); if (ch) ch.classList.remove('fresh');
    var feed = $('ask-activity'); if (feed) { feed.open = false; feed.hidden = true; }
    var th = $('thread'), u = document.createElement('div');
    u.className = 'me'; u.textContent = displayQuestion || q; th.appendChild(u);
    th.scrollTop = th.scrollHeight;
    if (recordedCase === 'triplet') {
      LAST = null; LAST_MOVE = null; LAST_MARKET = null; LAST_MARKET_PAIR = null; LAST_EXIT = null; // The replay never sets a live token context.
      var recorded = recordedTripleT();
      LAST_POOL_HOURS = pinPoolHours({address:recorded.activity.address,mint:recorded.mint,
        other:'So11111111111111111111111111111111111111112',
        start:recorded.activity.trend.prior.start,end:recorded.activity.trend.recent.end});
      var otherPool = recorded.rows[1].address;
      say([], movementAnswer(recorded) + '<button type="button" class="lnk" data-q="Compare the same hours in pool ' +
        esc(otherPool) + '">Check the same hours in Meteora</button>', null, false);
      return;
    }
    if (/^(wif|bonk)-(500|1000)$/.test(recordedCase || '')) {
      LAST = null; LAST_MOVE = null; LAST_MARKET = null; LAST_MARKET_PAIR = null; LAST_POOL_HOURS = null; LAST_EXIT = null;
      say([], exitEvidenceAnswer(recordedExitCase(recordedCase)), null, false);
      return;
    }
    var mints = exactAskMints(q);
    var trendShortcut = /^(?:what(?:'s| is) trending(?: today)?|trending)[?.!]*$/i.test(q);
    var activityShortcut = /^(?:what did you buy today|what did you do today)[?.!]*$/i.test(q);
    if (trendShortcut) { LAST = null; LAST_MOVE = null; LAST_MARKET = null; LAST_MARKET_PAIR = null; LAST_POOL_HOURS = null; LAST_EXIT = null; say(['Saved CoinGecko trends'], trendAnswer(false), 'gen', false); return; }
    if (activityShortcut) { LAST = null; LAST_MOVE = null; LAST_MARKET = null; LAST_MARKET_PAIR = null; LAST_POOL_HOURS = null; LAST_EXIT = null; say(['Guardian practice activity'], activityAnswer(false), 'agent', false); return; }
    if (S.bridge && S.bridge.chat && new URLSearchParams(location.search).get('ask') === 'v3') {
      say(ASK_V3_MODE==='deep'?['Understand conversation','Verify assets','Initial research','Evaluate further evidence','Synthesize']:['Understand conversation','Verify assets','Research and synthesize'], askAiConversation(q), null, false);
      return;
    }
    if (S.bridge && S.bridge.chat && new URLSearchParams(location.search).get('ask') === 'v2') {
      say(['Understand the question', 'Verify the asset', 'Check evidence'], askAiPreview(q), null, false);
      return;
    }
    if (S.bridge && S.bridge.chat) {
      // The Worker resolves names and intent before the wallet or any generic answer.
      say(['Resolve the question and check available evidence'], askAi(q), null, false);
      return;
    }
    LAST = null; LAST_MOVE = null; LAST_MARKET = null; LAST_MARKET_PAIR = null; LAST_POOL_HOURS = null; LAST_EXIT = null;
    if (displayQuestion) { say([], '<p>The live evidence check is unavailable right now. No conclusion was made.</p>', null, false); return; }
    var t = mints.length === 1 && D.by[mints[0]];
    if (t) { say(['Saved Radar snapshot'], tokenAnswer(t, q, false, false), 'tok', false); return; }
    say([], '<p>Live Ask is unavailable. Use Radar to check the saved results. I won’t guess a token from its name.</p>', null, false);
  }

  /* ---------- carousel (never touched by the chat) ---------- */
  function feedRow(e) {
    var more = e.more ? '<details><summary>Details</summary><div class="in">' + (e.more.trigger ? esc(e.more.trigger) + '<br>' : '') + e.more.checks.map(function (c) { return '· ' + esc(c.text); }).join('<br>') + '</div></details>' : '';
    return '<div class="li k-' + e.kind + '"><span class="pill ' + e.kind + '">' + e.kind + '</span><div class="t"><b>' + esc(symOf(e.sym, e.mint)) + '</b> ' + esc(e.text) + more + '</div><span class="time mono">' + hhmm(e.ts) + '</span></div>';
  }
  function alertRow(a) {
    var x = a.lvl === 'EXIT';
    return '<div class="li"><span class="pill ' + (x ? 'Getout' : 'Careful') + '">' + (x ? 'Get out' : 'Careful') + '</span><div class="t"><b>' + esc(a.sym) + '</b> ' + esc(a.d) + (a.sold ? ' <span class="foot">· I sold it</span>' : '') + '</div><span class="time mono">' + hhmm(a.ts) + '</span></div>';
  }
  function carousel() {
    var t1 = D.T.filter(function (t) { return t.rank === 1; })[0];
    // Under the #1 card, the next trending tokens (same verdicts as Radar) fill the card, then a link to the full list.
    var more = D.T.filter(function (t) { return isNum(t.rank) && t.rank > 1; }).sort(function (a, b) { return a.rank - b.rank; }).slice(0, 9).map(function (t) {
      var sv = shown(t);
      return '<button type="button" class="mrow" data-tok="' + esc(t.mint) + '">' + avatar(t, 'timg ' + sv.cls) + '<span class="mnm">' + esc(nameOf(t)) + '<small>#' + t.rank + '</small></span>' +
        '<span class="pill ' + sv.cls + '">' + esc(sv.v) + '</span><span class="mono mchg ' + (isNum(t.chg) ? (t.chg >= 0 ? 'up' : 'dn') : '') + '">' + (isNum(t.chg) ? pct(t.chg) : '—') + '</span></button>';
    }).join('');
    var tail = more ? '<div class="mt"><p class="mt-h">More trending · 24h %</p>' + more + '<button type="button" class="lnk" data-go="radar">See all on Radar →</button></div>' : '';
    $('c1').innerHTML = t1 ? '<div class="pad">' + tokenCard(t1, { flat: true }) + '</div>' + tail : '<div class="empty">No trending token in my latest check.</div>';
    $('c1t').textContent = D.raw.radar ? 'checked ' + ago(D.raw.radar.generatedAt) : '';
    $('c2').innerHTML = D.feed.slice(0, 6).map(feedRow).join('') || '<div class="empty">Nothing yet.</div>';
    $('c3').innerHTML = D.alerts.slice(0, 6).map(alertRow).join('') || '<div class="empty">No Watch alert right now.</div>';
    if (carousel.on) return;
    carousel.on = true;
    var c = $('car');
    var idx = function () { var w = c.firstElementChild.offsetWidth + 10; return w ? Math.round(c.scrollLeft / w) : 0; };
    var toCard = function (i) { var n = c.children.length; i = (i + n) % n; c.scrollTo({ left: c.children[i].offsetLeft - c.offsetLeft, behavior: reduceMotion() ? 'auto' : 'smooth' }); };
    c.addEventListener('scroll', function () { var i = idx(); [].forEach.call($('dots').querySelectorAll('i'), function (d, j) { d.className = j === i ? 'on' : ''; }); }, { passive: true });
    // Only move the optional activity cards when the user asks.
    $('dots').addEventListener('click', function (e) {
      var b = e.target.closest('[data-step],[data-i]'); if (!b) return;
      toCard(b.hasAttribute('data-step') ? idx() + Number(b.getAttribute('data-step')) : Number(b.getAttribute('data-i')));
    });
  }

  /* ---------- radar ---------- */
  function verdictColor(c) { return c === 'Pass' || c === 'Enter' ? 'var(--g)' : c === 'Wait' ? 'var(--a)' : c === 'Nod' ? 'var(--s)' : 'var(--r)'; }
  /* One radar row. Phone: logo, symbol and 24h %, then verdict, Safety (coloured by the verdict) and age; MC and Liq on the right.
     Desktop (Ringkas): the same row becomes table cells, Token · Verdict · Safety · Age · MC · Liq · 24h · Vol 24h. */
  function trow(t, rank) {
    var sv = shown(t), rk = isNum(rank) ? rank : S.rf === 'trend' ? t.rank : null;
    var sf = isNum(t.safety) ? Math.round(t.safety) : '—', col = verdictColor(sv.cls), pill = '<span class="pill ' + sv.cls + '">' + esc(sv.v) + '</span>';
    var chg = isNum(t.chg) ? '<span class="tchg ' + (t.chg >= 0 ? 'up' : 'dn') + '">' + pct(t.chg) + '</span>' : '';
    var nm = t.raw && t.raw.name && !masked(t.sym) && t.raw.name !== t.sym ? '<span class="tnm">' + esc(t.raw.name) + '</span>' : '';
    return '<button type="button" class="trow" data-tok="' + esc(t.mint) + '">' + avatar(t, 'timg ' + sv.cls) + '<div class="tmid"><div class="tsym">' + esc(nameOf(t)) + '<span>' + (isNum(rk) ? '#' + rk : '') + '</span>' + chg + nm + '</div>' +
      '<div class="tsub">' + pill + '<b class="mono" style="color:' + col + '">Safety ' + sf + '</b><span>' + age(t.age) + '</span></div></div>' +
      '<span class="dk">' + pill + '</span><b class="dk mono" style="color:' + col + '">' + sf + '</b><span class="dk">' + age(t.age) + '</span>' +
      '<div class="tr"><b class="mono">' + usd(t.mc) + '</b><small>' + (t.fdv ? 'FDV · ' : '') + 'Liq ' + usd(t.liq) + '</small></div>' +
      '<span class="dk mono">' + usd(t.liq) + '</span><span class="dk mono ' + (isNum(t.chg) ? (t.chg >= 0 ? 'up' : 'dn') : '') + '">' + (isNum(t.chg) ? pct(t.chg) : '—') + '</span><span class="dk mono">' + (isNum(t.vol) ? usd(t.vol) : '—') + '</span></button>';
  }
  /* CoinGecko trending for one window (5m, 1h, 6h, 24h), as the collector last read it. */
  function trendItems(w) {
    var tr = D.raw.radar && D.raw.radar.trending, x = tr && tr[w];
    return x && Array.isArray(x.items) ? x : null;
  }
  /* A trending token Guardian has not scored yet: CoinGecko's own numbers only, no verdict. */
  function liteTok(it) {
    var ageH = it.createdAt ? (Date.now() - Date.parse(it.createdAt)) / 3600000 : null;
    return { mint: it.mint, sym: it.symbol || it.name, img: it.imageUrl, liq: it.reserveUsd, vol: it.volumeH24Usd, chg1h: it.chg1h, chg24h: it.chg24h, price: it.priceUsd, age: isNum(ageH) && ageH >= 0 ? ageH : null, rank: it.rank, lite: true };
  }
  function lrow(it, w) {
    var t = liteTok(it), c = w === 'm5' || w === 'h1' ? t.chg1h : t.chg24h, cl = w === 'm5' || w === 'h1' ? '1h' : '24h', pill = '<span class="pill Nod">Not scored yet</span>';
    return '<button type="button" class="trow" data-lite="' + esc(t.mint) + '">' + avatar(t, 'timg Nod') + '<div class="tmid"><div class="tsym">' + esc(nameOf(t)) + '<span>#' + t.rank + '</span>' + (isNum(c) ? '<span class="tchg ' + (c >= 0 ? 'up' : 'dn') + '">' + pct(c) + ' ' + cl + '</span>' : '') + '</div>' +
      '<div class="tsub">' + pill + '<span>' + age(t.age) + '</span></div></div>' +
      '<span class="dk">' + pill + '</span><b class="dk mono">—</b><span class="dk">' + age(t.age) + '</span>' +
      '<div class="tr"><b class="mono">—</b><small>Liq ' + usd(t.liq) + '</small></div>' +
      '<span class="dk mono">' + usd(t.liq) + '</span><span class="dk mono ' + (isNum(t.chg24h) ? (t.chg24h >= 0 ? 'up' : 'dn') : '') + '">' + (isNum(t.chg24h) ? pct(t.chg24h) : '—') + '</span><span class="dk mono">' + usd(t.vol) + '</span></button>';
  }
  function radar() {
    var f = S.rf;
    $('twin').hidden = f !== 'trend';
    [].forEach.call($('twin').querySelectorAll('[data-w]'), function (b) { b.className = b.getAttribute('data-w') === S.tw ? 'on' : ''; });
    if ($('twsel')) $('twsel').value = S.tw;
    if (f === 'trend') {
      var tw = trendItems(S.tw);
      if (!tw) { $('rlist').innerHTML = '<div class="empty">No data yet.</div>'; return; }
      $('rlist').innerHTML = tw.items.length ? tw.items.slice().sort(function (a, b) { return a.rank - b.rank; }).map(function (it) { var t = D.by[it.mint]; return t ? trow(t, it.rank) : lrow(it, S.tw); }).join('') +
        '<p class="foot rlist-n">CoinGecko trending, ' + ({ m5: '5m', h1: '1h', h6: '6h', h24: '24h' })[S.tw] + ' window, read ' + esc(ago(tw.fetchedAt)) + '.</p>' : '<div class="empty">No data yet.</div>';
      return;
    }
    var list = D.T.filter(function (t) { return f === 'checked' ? true : shown(t).v === f || (f === 'Avoid' && (t.v === 'Avoid' || shown(t).cls === 'Getout')); });
    list = list.slice().sort(function (a, b) { return (b.mc || 0) - (a.mc || 0); });
    $('rlist').innerHTML = list.length ? list.map(function (t) { return trow(t); }).join('') : '<div class="empty">No token here right now.</div>';
  }
  function liteItem(m) {
    var ws = ['h24', 'h6', 'h1', 'm5'];
    for (var i = 0; i < ws.length; i++) { var x = trendItems(ws[i]); var it = x && x.items.filter(function (y) { return y.mint === m; })[0]; if (it) return it; }
    return null;
  }
  function openLite(m, extra) {
    var it = liteItem(m), t = it ? liteTok(it) : { mint: m, sym: extra && extra.symbol, lite: true };
    sheet('<div class="row">' + avatar(t) + '<div class="grow"><div class="big">' + esc(nameOf(t)) + '</div><div class="foot mono">' + esc(short(m)) + (isNum(t.age) ? ' · ' + age(t.age) : '') + '</div></div><span class="pill Nod">Not scored yet</span></div>' +
      (it ? '<div class="tiles">' + tile('Liquidity', usd(t.liq)) + tile('Vol 24h', usd(t.vol)) + tile('1h %', pct(t.chg1h), isNum(t.chg1h) ? (t.chg1h < 0 ? 'dn' : 'up') : '') + tile('24h %', pct(t.chg24h), isNum(t.chg24h) ? (t.chg24h < 0 ? 'dn' : 'up') : '') + '</div>' : '') +
      (extra && extra.reason ? '<div class="card pad"><b>' + esc(extra.title || 'Why Scout flagged it') + '</b><p class="foot" style="margin:4px 0 0">' + esc(extra.reason) + '</p></div>' : '') +
      '<div class="card pad"><p style="margin:0">Guardian hasn\'t scored this token yet, so there is no verdict and no honeypot check. It scores trending tokens on its radar, usually within 15 minutes.</p></div>' +
      paperHtml(null) +
      '<p class="foot" style="margin-top:10px">Data by CoinGecko API. Simulation only, not financial advice.</p>');
  }

  /* ---------- Paper buy (token sheet): Guardian wallet only, quote only, nothing signed ---------- */
  var PB = { mint: null, amt: null, busy: false, done: null, err: '' };
  var PB_SIZES = [25, 50, 100, 250, 500], PB_MAX_LOSS = 5;
  function pbPlan(entry) {
    var X = PS ? PS.EXIT : { takeHalfPct: 50, trailingPct: 25, stopLossPct: -40, maxHoldHours: 24 };
    var line = 'Sell half at +' + X.takeHalfPct + '%, trail the rest ' + X.trailingPct + '% from its top, stop at ' + String(X.stopLossPct).replace('-', '−') + '%, out after ' + X.maxHoldHours + 'h.';
    return isNum(entry) ? line + ' From your fill: half at ' + usd(entry * (1 + X.takeHalfPct / 100)) + ', stop at ' + usd(entry * (1 + X.stopLossPct / 100)) + '.' : line;
  }
  function paperHtml(t) {
    var head = '<div class="card pad pb"><div class="pb-h"><b>Paper buy</b><small>Guardian wallet · practice money</small></div>';
    var shut = function (why) { return head + '<p class="pb-why">' + esc(why) + '</p><button type="button" class="pbtn pri" disabled>Paper buy</button></div>'; };
    if (!t) return shut('No honeypot check yet, so Guardian can\'t size a paper buy. Sizes come from its sell test.');
    if (t.v === 'Avoid') return shut('Guardian blocks this token: ' + t.why + '. No paper buy.');
    if (!t.exit) return shut('No honeypot check yet, so Guardian can\'t size a paper buy. Sizes come from its sell test.');
    if (t.exit.none) return shut('The honeypot check found no route to sell it back. No paper buy.');
    if (!V) return shut('The Guardian wallet isn\'t available on this page.');
    var acct = V.load(), cash = acct.cash.USDC;
    if (PB.mint !== t.mint) { PB.mint = t.mint; PB.done = null; PB.err = ''; PB.amt = V.sizeFromSellTest(t.exit.sizes, PB_SIZES, PB_MAX_LOSS) || PB_SIZES[0]; }
    if (PB.done) {
      var d = PB.done;
      return '<div class="card pad pb pb-ok"><div class="pb-h"><b>Bought ' + dollars(d.usd) + ' of ' + esc(nameOf(t)) + '</b><small>paper</small></div>' +
        '<div class="kv"><span>Tokens</span><b class="mono">' + esc(Number(d.tokens).toLocaleString('en-US', { maximumFractionDigits: 2 })) + '</b><span>Fill price</span><b class="mono">' + usd(d.fill) + '</b><span>Price impact</span><b class="mono">' + (isNum(d.impactPct) ? d.impactPct.toFixed(2) + '%' : '—') + '</b><span>Cost (1.5%)</span><b class="mono">' + usd(d.feeUsd) + '</b></div>' +
        '<p class="pb-plan"><b>Exit plan (pf3).</b> ' + esc(pbPlan(d.fill)) + '</p>' +
        '<button type="button" class="pbtn pri" data-go="watch" data-seg="g">See it in Wallet → Guardian</button><p class="foot pb-note">A live Jupiter quote, nothing signed or sent. Not counted in Guardian\'s own books.</p></div>';
    }
    var loss = V.lossAt(t.exit.sizes, PB.amt), ok = isNum(loss) && loss < PB_MAX_LOSS, rich = cash + 1e-9 >= PB.amt;
    var best = V.sizeFromSellTest(t.exit.sizes, PB_SIZES, PB_MAX_LOSS);
    var tested = t.exit.sizes.map(function (x) { return dollars(x[0]); }).join(' · ');
    return head + '<div class="pb-bal">USDC balance <b class="mono">' + usd(cash) + '</b></div>' +
      '<div class="pb-amts">' + PB_SIZES.map(function (a) { return '<button type="button" data-pb="amt" data-a="' + a + '" class="' + (a === PB.amt ? 'on' : '') + '"' + (PB.busy ? ' disabled' : '') + '>$' + a + '</button>'; }).join('') + '</div>' +
      '<div class="kv"><span>Sell back now (est.)</span><b class="mono ' + (ok ? '' : 'dn') + '">' + (isNum(loss) ? '−' + loss.toFixed(1) + '%' : '—') + '</b><span>Size from the sell test</span><b class="mono">' + (best ? 'up to ' + dollars(best) : 'none under 5%') + '</b></div>' +
      '<p class="pb-note2 ' + (ok ? 'good' : 'warn') + '">' + (ok ? 'You can get out: under ' + PB_MAX_LOSS + '% loss at this size.' : 'Too big to exit safely at this size. Pick a smaller amount.') + '</p>' +
      '<p class="pb-plan"><b>Exit plan (pf3).</b> ' + esc(pbPlan(null)) + '</p>' +
      (PB.err ? '<p class="vw-err" role="alert">' + esc(PB.err) + '</p>' : '') +
      '<button type="button" class="pbtn pri" data-pb="go"' + (ok && rich && !PB.busy ? '' : ' disabled') + '>' + (PB.busy ? 'Getting a quote…' : !rich ? 'Not enough USDC' : 'Paper buy ' + dollars(PB.amt)) + '</button>' +
      '<p class="foot pb-note">Loss estimated from the honeypot check at ' + esc(tested) + (t.exit.at ? ', ' + esc(ago(t.exit.at)) : '') + '. Fills at a live Jupiter quote with 1.5% cost; nothing signed or sent. Lands in Wallet → Guardian, never in Guardian\'s own books.</p></div>';
  }
  function pbClick(el) {
    var k = el.getAttribute('data-pb');
    if (k === 'amt') { PB.amt = Number(el.getAttribute('data-a')); PB.err = ''; openToken(PB.mint); return; }
    if (k !== 'go' || PB.busy) return;
    var t = D.by[PB.mint];
    if (!t || !V) return;
    if (!API) { PB.err = 'Paper buys need the live bridge, which is not set up on this page.'; openToken(t.mint); return; }
    PB.busy = true; PB.err = ''; openToken(t.mint);
    var mint = t.mint, amt = PB.amt;
    fetch(API + '/api/quote?side=buy&mint=' + encodeURIComponent(mint) + '&usd=' + amt, { cache: 'no-store' }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j || {} }; }); }).then(function (res) {
      PB.busy = false;
      if (!res.ok) { PB.err = quoteErr(res.j.error, nameOf(t), 'buy'); return; }
      var out = V.applyPaperBuy(V.load(), res.j, nameOf(t), new Date().toISOString());
      if (!out.ok) { PB.err = out.error; return; }
      V.save(out.acct); vaultDraw();
      var tok = Number(res.j.outRaw) * (1 - V.FEE_BPS / 10000) / Math.pow(10, res.j.decimals);
      PB.done = { usd: amt, tokens: tok, fill: tok > 0 ? amt / tok : null, impactPct: out.trade.impactPct, feeUsd: out.trade.feeUsd };
      toast('Paper buy: ' + dollars(amt) + ' of ' + nameOf(t) + '. In Wallet → Guardian.');
    }, function () { PB.busy = false; PB.err = quoteErr('', nameOf(t), 'buy'); }).then(function () { if (PB.mint === mint && $('sheet').className.indexOf('on') >= 0) openToken(mint); });
  }

  /* ---------- token detail ---------- */
  function openToken(m) {
    var t = D.by[m];
    if (!t) return;
    var b = t.brief || {};
    var line = function (x) { return '<li>' + esc(minus(x.text || x)) + (x.source ? ' <span class="foot">' + esc(x.source) + '</span>' : '') + '</li>'; };
    var ex = t.exit && t.exit.sizes.length ? '<details><summary>Honeypot check</summary><div class="in mono">' + t.exit.sizes.map(function (s) { return dollars(s[0]) + ' → ' + dollars(s[1]); }).join(' · ') + '<div class="foot">Jupiter sell quotes, quote only, nothing signed' + (t.exit.at ? ', ' + ago(t.exit.at) : '') + '.</div></div></details>' : '';
    sheet(tokenCard(t, { noMore: true }) + paperHtml(t) +
      '<div class="card"><details><summary>Why ' + esc(shown(t).v) + '?</summary><div class="in">' + esc(t.why) + '. ' + (t.whyLong && t.whyLong !== t.why ? esc(cap(t.whyLong)) + '. ' : '') + 'Safety ' + (isNum(t.safety) ? Math.round(t.safety) : '—') + ' · Upside ' + (isNum(t.up) ? Math.round(t.up) : '—') + ' (' + NAMES[S.preset] + ' needs ' + CFG[S.preset].safetyMin + ' and ' + CFG[S.preset].opportunityMin + ').' +
      ((b.reds || []).length ? '<p><b>Red flags</b></p><ul>' + b.reds.map(line).join('') + '</ul>' : '') + ((b.greens || []).length ? '<p><b>Good signs</b></p><ul>' + b.greens.map(line).join('') + '</ul>' : '') + '</div></details>' + ex +
      ((b.watch || []).length ? '<details><summary>What Watch looks for</summary><div class="in"><ul>' + b.watch.map(line).join('') + '</ul></div></details>' : '') +
      '<details><summary>Every number and its source</summary><div class="in foot">Market numbers: CoinGecko API (onchain), read ' + esc(ago(t.at)) + '. Mint and freeze: CoinGecko token info and Solana RPC. Sell test: Jupiter quotes. Verdict: Guardian\'s locked rules. Contract: <span class="mono">' + esc(t.mint) + '</span></div></details></div>' +
      '<p class="foot" style="margin-top:10px">A screening signal, not a guarantee. Simulation only, not financial advice.</p>');
  }

  /* ---------- agent ---------- */
  function presets() {
    var info = { safe: 'Only very safe tokens with strong data. Fewest trades.', balanced: 'The default I trade with: no danger sign and enough upside.', degen: 'More risk for more upside. Still blocks every danger sign.' };
    if (!$('presets')) return;
    $('presets').innerHTML = PRESETS.map(function (p) {
      return '<button type="button" class="preset' + (p === S.preset ? ' on' : '') + '" data-preset="' + p + '" aria-pressed="' + (p === S.preset) + '"><b>' + NAMES[p] + (p === 'balanced' ? ' · default' : '') + '</b><div class="foot">' + info[p] + '</div><div class="foot mono">Safety ≥ ' + CFG[p].safetyMin + ' · Upside ≥ ' + CFG[p].opportunityMin + '</div></button>';
    }).join('') + '<p class="foot" style="margin:0">My paper trades follow Balanced. Your pick changes the verdicts you see, on this device only.</p>';
  }
  function proofHtml() {
    var R = D.raw, rows = [];
    if (R.agent && R.agent.lastAnchor) rows.push(['Agent log', R.agent.rows + ' rows, chain ' + (R.agent.chainOk ? 'intact' : 'broken') + ', last receipt ' + ago(R.agent.lastAnchor.at), R.agent.lastAnchor.tx]);
    if (R.portfolio && R.portfolio.lastAnchor) rows.push(['Practice trades', R.portfolio.rows + ' rows, chain ' + (R.portfolio.chainOk ? 'intact' : 'broken') + ', last receipt ' + ago(R.portfolio.lastAnchor.at), R.portfolio.lastAnchor.tx]);
    var wa = R.watch && R.watch.anchors && R.watch.anchors[0];
    if (wa) rows.push(['Watch log', wa.rows + ' rows, last receipt ' + ago(wa.anchoredAt), wa.memoTx]);
    var sb = R.scoreboard && R.scoreboard.scoreboard;
    if (sb && sb.lockTx) rows.push(['Scoreboard rules', 'locked ' + when(sb.lockedAt) + ' before results were counted', sb.lockTx]);
    return '<p style="margin-top:0">Every entry, exit and block is a row in a hash-chained log, anchored on Solana devnet every hour. Rules are locked on devnet before any result is counted.</p>' +
      (rows.length ? rows.map(function (r) { return '<p><b>' + esc(r[0]) + ':</b> ' + esc(r[1]) + '. ' + txLink(r[2]) + '</p>'; }).join('') : '<p class="foot">The receipts aren\'t readable right now.</p>');
  }
  function agent() {
    // The Agent menu (Running · Strategies · History) lives in agent.js and reads snapshot/agent-pages.json.
    if (window.GuardianAgent) window.GuardianAgent.render(get, $('agent-root'));
    // Guardian Scout under the Token Radar (scout.js), from the same file.
    if (window.GuardianScout) window.GuardianScout.render(get, $('scout-root'), { open: function (m, sig) {
      if (D.by[m]) { PB.mint = null; openToken(m); return; }
      openLite(m, sig ? { reason: sig.reason, title: sig.detector === 'smartMoney' ? 'Why Smart Money flagged it' : 'Why Scout flagged it (' + sig.detectorName + ')', symbol: sig.symbol } : null);
    } });
  }
  function vsHtml() {
    if (!D.pf) return '<p class="foot">Not readable right now.</p>';
    var g = D.pf.books.guardian, t = D.pf.books.trending, n = g.closedCount || g.closed.length;
    return '<div class="row" style="justify-content:space-between"><span>Guardian</span><b class="mono ' + (g.changePct < 0 ? 'dn' : 'up') + '">' + dollars(g.equityUsd) + ' · ' + pct(g.changePct) + '</b></div>' +
      '<div class="row" style="justify-content:space-between;margin-top:8px"><span>Buy every trending token</span><b class="mono ' + (t.changePct < 0 ? 'dn' : 'up') + '">' + dollars(t.equityUsd) + ' · ' + pct(t.changePct) + '</b></div>' +
      '<p class="foot">Both started with ' + dollars(D.pf.startUsd) + ' and buy ' + dollars(D.pf.stakeUsd) + ' a trade. ' + n + ' of ' + MIN_N + ' closed trades so far, too early to call.</p>';
  }

  /* ---------- portfolio ---------- */
  function rugsAvoided() {
    var sb = D.raw.scoreboard && D.raw.scoreboard.scoreboard, h = sb && sb.horizons && sb.horizons['6'];
    var bal = h && (h.presets || []).filter(function (p) { return p.preset === 'balanced'; })[0];
    var k = bal && bal.refused && bal.refused.rugs ? bal.refused.rugs.k : null;
    var after = D.pf && D.pf.afterExit && isNum(D.pf.afterExit.rugged) ? D.pf.afterExit.rugged : 0;
    return isNum(k) ? k + after : null;
  }
  function portfolio() {
    if (!D.pf) { $('tv').textContent = '—'; $('plist').innerHTML = '<div class="empty">My practice book isn\'t readable right now.</div>'; return; }
    var g = D.pf.books.guardian, start = D.pf.startUsd;
    $('tv').textContent = dollars(g.equityUsd);
    $('tchg').innerHTML = '<span class="mono ' + (g.changePct < 0 ? 'dn' : 'up') + '">' + money(g.equityUsd - start) + '</span> <span class="chg ' + (g.changePct < 0 ? 'dn' : 'up') + '">' + pct(g.changePct) + '</span> <span class="foot">since the ' + dollars(start) + ' start · cash ' + dollars(g.cashUsd) + '</span>';
    var ra = rugsAvoided();
    $('ps1').textContent = 'Rugs avoided ' + (isNum(ra) ? ra : '—');
    $('ps1').title = 'Tokens I refused that rugged within 6 hours, plus tokens I sold before they rugged';
    $('ps2').textContent = 'Blocked today ' + (D.act ? D.act.blocked : '—');
    // Home: the same three numbers, big.
    $('kp1').textContent = dollars(g.equityUsd);
    $('kp1c').textContent = pct(g.changePct);
    $('kp1c').className = 'mono ' + (g.changePct < 0 ? 'dn' : 'up');
    $('kp2').textContent = isNum(ra) ? ra : '—';
    $('kp3').textContent = D.act ? D.act.blocked : '—';
    var cl = g.closed.slice().sort(function (a, b) { return Date.parse(a.at) - Date.parse(b.at); }), pts = [start], acc = start;
    cl.forEach(function (c) { acc += c.pnlUsd; pts.push(acc); });
    pts.push(g.equityUsd);
    var mn = Math.min.apply(null, pts) - 10, mx = Math.max.apply(null, pts) + 10, W = 360, H = 110;
    var xs = function (i) { return 6 + i * (W - 12) / (pts.length - 1); }, ys = function (v) { return 6 + (mx - v) / (mx - mn) * (H - 12); };
    var d = pts.map(function (v, i) { return (i ? 'L' : 'M') + xs(i).toFixed(1) + ' ' + ys(v).toFixed(1); }).join(' ');
    var neg = g.changePct < 0;
    $('eq').innerHTML = '<path d="' + d + ' L' + xs(pts.length - 1).toFixed(1) + ' ' + H + ' L6 ' + H + 'Z" fill="' + (neg ? 'rgba(240,96,93,.12)' : 'rgba(79,212,92,.12)') + '"/><path d="' + d + '" fill="none" stroke="' + (neg ? '#F0605D' : '#4FD45C') + '" stroke-width="2"/>' + pts.map(function (v, i) { return '<circle cx="' + xs(i).toFixed(1) + '" cy="' + ys(v).toFixed(1) + '" r="3" fill="#F4F5F6"/>'; }).join('');
    $('eqx').innerHTML = '<span>Start</span>' + cl.map(function (c) { return '<span>' + esc(symOf(c.symbol, c.mint)) + ' sold</span>'; }).join('') + '<span>Now</span>';
    $('npos').textContent = g.open.length;
    var lists = {
      pos: g.open.map(function (o) {
        var tk = D.by[o.mint] || { mint: o.mint, sym: o.symbol };
        return '<button type="button" class="trow" data-gp="' + esc(o.mint) + '">' + avatar(tk, 'timg') + '<div class="tmid"><div class="tsym">' + esc(D.by[o.mint] ? nameOf(tk) : symOf(o.symbol, o.mint)) + '</div><div class="tsub">MC ' + (isNum(tk.mc) ? usd(tk.mc) : '—') + '</div></div><div class="tr"><b class="mono">' + dollars(o.valueUsd) + '</b><small class="' + (o.pnlPct < 0 ? 'dn' : 'up') + '">' + pct(o.pnlPct) + '</small></div></button>';
      }).join('') || '<div class="empty">Nothing open.</div>',
      his: g.closed.map(function (c) {
        return '<div class="trow"><div class="tmid"><div class="tsym">' + esc(symOf(c.symbol, c.mint)) + '</div><div class="tsub">' + esc(goneText(c.reason)) + '</div></div><div class="tr"><b class="mono ' + (c.pnlUsd < 0 ? 'dn' : 'up') + '">' + money(c.pnlUsd) + '</b><small>' + hhmm(c.at) + '</small></div></div>';
      }).join('') || '<div class="empty">No closed trade yet.</div>',
      vs: '<div class="pad">' + vsHtml() + '</div>'
    };
    var showP = function (k) { [].forEach.call($('ptabs').children, function (b) { b.className = b.getAttribute('data-p') === k ? 'on' : ''; }); $('plist').innerHTML = lists[k]; };
    $('ptabs').onclick = function (e) { var b = e.target.closest('[data-p]'); if (b) showP(b.getAttribute('data-p')); };
    showP('pos');
    $('glim').textContent = 'Guardian\'s limits: ' + dollars(D.pf.stakeUsd) + ' a trade, up to ' + (PS ? PS.MAX_OPEN : 8) + ' open, one buy per token. Tap a token to see the position.';
    $('alerts').innerHTML = D.alerts.map(alertRow).join('') || '<div class="empty">No Watch alert right now.</div>';
  }
  function seg(k) {
    [].forEach.call($('pseg').children, function (x) { x.className = x.getAttribute('data-s') === k ? 'on' : ''; });
    ['g', 'me', 'al'].forEach(function (z) { $('ps-' + z).hidden = z !== k; });
    var GW = window.GuardianWallet;
    if (!GW || typeof GW.mount !== 'function') return;
    seg.on = seg.on || {};
    if (k === 'me' && !seg.on.me) { seg.on.me = true; GW.mount($('wallet-root'), get, { part: 'wallet', api: API, open: PS ? openWalletPos : null }); }
    if (k === 'al' && !seg.on.al) { seg.on.al = true; GW.mount($('watch-root'), get, { part: 'alerts' }); }
  }

  /* ---------- Open position sheet (position.js): every sell here is simulated ---------- */
  var PS = window.GuardianPosition;
  var OP = { p: null, open: false, busy: null };
  function quoteErr(code, sym, side) {
    var act = side === 'buy' ? 'buy' : 'sell';
    if (code === 'NO_ROUTE') return 'No paper ' + act + ': Jupiter found no route to ' + act + ' ' + sym + ' right now.';
    if (code === 'RATE_LIMITED' || code === 'QUOTA_BRAKE') return 'No paper ' + act + ': too many quotes this minute. Try again shortly.';
    if (code === 'BAD_AMOUNT') return 'No paper ' + act + ': the amount is outside $1 to $1,000.';
    if (code === 'BAD_MINT') return 'No paper ' + act + ': the token address was not readable.';
    if (code === 'QUOTE_UNAVAILABLE' || code === 'UPSTREAM_UNAVAILABLE') return 'No paper ' + act + ': Jupiter did not answer. Try again shortly.';
    if (code === 'ORIGIN_NOT_ALLOWED' || code === 'NOT_CONFIGURED') return 'No paper ' + act + ': the live bridge is not set up for this page.';
    return 'No paper ' + act + ': no Jupiter quote right now' + (code ? ' (' + code + ')' : '') + '. Try again shortly.';
  }
  function opDraw() {
    if (!OP.p) return;
    var t = D.by[OP.p.mint] || { mint: OP.p.mint, sym: OP.p.sym, img: OP.p.img };
    sheet(PS.sheetHtml(OP.p, { avatar: avatar(t, 'av'), open: OP.open, busy: OP.busy }) +
      '<p class="foot" style="margin-top:10px">Data by CoinGecko API · quotes by Jupiter. Simulation only, not financial advice.</p>');
  }
  function openPos(p) {
    if (!PS || !p) return;
    OP.p = p; OP.open = false; OP.busy = null;
    opDraw();
  }
  function openGuardianPos(mint) {
    var g = D.pf && D.pf.books.guardian, o = g && g.open.filter(function (x) { return x.mint === mint; })[0];
    if (!o) return;
    var t = D.by[mint] || {};
    openPos(PS.fromGuardian(o, D.pf.stakeUsd, { sym: t.sym ? nameOf(t) : symOf(o.symbol, o.mint), name: t.raw && t.raw.name, img: t.img, mc: t.mc }));
  }
  /* A token in the real wallet (read only): the sheet opens at once, then the wallet's trades in it fill PNL, Invested / Sold and Buys / Sells. */
  function openWalletPos(h, address) {
    if (!PS || !h) return;
    openPos(PS.fromWallet(h, null));
    if (!API || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(address || ''))) { OP.p = PS.fromWallet(h, false); opDraw(); return; }
    fetchJSON(API + '/api/cg/onchain/networks/solana/wallets/' + address + '/trades?token=' + encodeURIComponent(h.mint) + '&per_page=300', 10000).then(function (j) {
      if (!OP.p || OP.p.mint !== h.mint || OP.p.book !== 'wallet') return;
      var open = OP.open;
      OP.p = PS.fromWallet(h, j && Array.isArray(j.data) ? j.data : false, !!(j && j.meta && j.meta.next_cursor));
      OP.open = open; opDraw();
    }, function () {
      if (!OP.p || OP.p.mint !== h.mint || OP.p.book !== 'wallet') return;
      var open = OP.open;
      OP.p = PS.fromWallet(h, false); OP.open = open; opDraw();
    });
  }
  /* Share PNL: the PnL card (pnlcard.js), drawn here, then Save image or Share to X. */
  var PC = window.GuardianPnl;
  function opShare() {
    var m = PC && OP.p ? PC.model(OP.p, Date.now()) : null;
    if (!m) { toast(OP.p && OP.p.loading ? 'PNL is still loading. Try again in a moment.' : 'No PNL to show for this token yet.'); return; }
    var cv = document.createElement('canvas');
    var show = function () { PC.draw(cv, m); OP.card = { m: m, cv: cv }; sheet(PC.viewHtml(m, cv.toDataURL('image/png'))); };
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(show, show); else show();
  }
  function cardSave() {
    var c = OP.card;
    if (!c || !c.cv.toBlob) return;
    c.cv.toBlob(function (b) {
      if (!b) { toast('Could not make the image on this browser.'); return; }
      var name = 'guardian-pnl-' + (String(c.m.sym).replace(/[^A-Za-z0-9]+/g, '').slice(0, 16) || 'token') + '.png';
      var file = typeof File === 'function' ? new File([b], name, { type: 'image/png' }) : null;
      // iPhone and iPad save pictures from the share sheet; elsewhere the image downloads.
      if (file && /iPhone|iPad|iPod/.test(navigator.userAgent) && navigator.canShare && navigator.canShare({ files: [file] })) {
        navigator.share({ files: [file] }).catch(function () { /* closed */ });
        return;
      }
      var u = URL.createObjectURL(b), a = document.createElement('a');
      a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(u); }, 4000);
      toast('PnL card saved.');
    }, 'image/png');
  }

  /* ---------- Guardian wallet and transfers (vault.js): paper money only ---------- */
  var V = window.GuardianVault;
  var WSOL = 'So11111111111111111111111111111111111111112';
  var VT = { kind: null, asset: 'USDC', text: '', error: '', busy: false, sol: null, asked: false };
  function solPrice() { return V && isNum(V.my.solPrice) ? V.my.solPrice : VT.sol; }
  function vaultDraw() {
    if (!V || !$('vault')) return;
    $('vault').innerHTML = V.cardHtml(V.load(), solPrice(), paperPrices(), function (r) { var t = D.by && D.by[r.mint]; return t ? nameOf(t) : symOf(r.sym, r.mint); }, planNow);
    if (!VT.asked && API && !isNum(solPrice())) {
      VT.asked = true;
      fetchJSON(API + '/api/cg/onchain/simple/networks/solana/token_price/' + WSOL, 8000).then(function (j) {
        var tp = j && j.data && j.data.attributes && j.data.attributes.token_prices, v = tp ? parseFloat(tp[WSOL]) : NaN;
        if (isFinite(v) && v > 0) { VT.sol = v; vaultDraw(); }
      }, function () { /* the USD line waits */ });
    }
  }
  function vtAvail() {
    var a = V.load();
    if (VT.kind === 'withdraw') return a.cash;
    return V.my.address ? V.myAvailable(V.my.real, a, V.my.address) : { SOL: 0, USDC: 0 };
  }
  function vtDraw() {
    if (!V || !VT.kind) return;
    var a = V.load();
    sheet(VT.kind === 'history' ? V.historyHtml(a, when) : V.transferHtml({ kind: VT.kind, asset: VT.asset, text: VT.text, error: VT.error, busy: VT.busy, my: V.my.address, live: V.my.live, walletName: V.my.wallet, avail: vtAvail(), guardian: a.address }));
    var inp = $('vw-amt');
    if (inp && VT.focus) { inp.focus(); VT.focus = false; }
  }
  /* My wallet's real SOL and USDC, read once through the bridge, so a deposit knows what is there. */
  function vtReadMy() {
    var a = V.my.address, GW = window.GuardianWallet;
    if (!API || !a || V.my.real || VT.reading === a || !GW) return;
    VT.reading = a;
    fetchJSON(API + '/api/cg/onchain/wallets/' + a + '/balances?networks=solana&per_page=50&value_usd_min=1', 10000).then(function (j) {
      var d = GW.walletFromBridge(a, j, null, new Date().toISOString());
      if (d && d.cash) V.setReal(a, d.cash);
    }, function () { VT.reading = null; });
  }
  function vtOpen(kind) {
    if (!V) return;
    VT.kind = kind; VT.text = ''; VT.error = ''; VT.busy = false;
    if (kind === 'deposit') vtReadMy();
    vtDraw();
  }
  function vtDone(t) {
    VT.kind = null; closeSheet(); vaultDraw();
    toast(V.transferLine(t) + '. Paper money.');
    window.dispatchEvent(new CustomEvent('guardian:mywallet'));
  }
  function vtSubmit() {
    var a = V.load();
    var c = V.checkAmount(VT.text, VT.asset, vtAvail()[VT.asset]);
    if (c.error) { VT.error = c.error; vtDraw(); return; }
    var at = new Date().toISOString();
    if (VT.kind === 'withdraw') {
      var r = V.applyTransfer(a, 'withdraw', VT.asset, c.amount, { at: at, my: V.my.address });
      if (!r.ok) { VT.error = r.error; vtDraw(); return; }
      V.save(r.acct); vtDone(r.transfer); return;
    }
    var name = V.my.wallet && V.wallets().indexOf(V.my.wallet) >= 0 ? V.my.wallet : V.wallets()[0];
    if (!V.my.live && !name) { VT.error = 'No wallet in this browser to confirm with. Open Guardian in your wallet app.'; vtDraw(); return; }
    var asset = VT.asset, amt = c.amount;
    VT.busy = true; VT.error = ''; vtDraw();
    (V.my.live ? Promise.resolve() : V.connect(name)).then(function () {
      return V.signDeposit(V.depositMessage(a.address, V.my.address, asset, amt, at));
    }).then(function (sig) {
      VT.busy = false;
      var r2 = V.applyTransfer(V.load(), 'deposit', asset, amt, { at: at, my: V.my.address, avail: vtAvail()[asset], wallet: V.my.wallet, sig: sig });
      if (!r2.ok) { VT.error = r2.error; vtDraw(); return; }
      V.save(r2.acct); vtDone(r2.transfer);
    }, function () {
      VT.busy = false; VT.error = 'Not confirmed in your wallet. Nothing moved.'; vtDraw();
    });
  }
  /* Latest snapshot price per mint: the radar row, else the honeypot check, else the trending list. */
  function paperPrices() {
    var out = {}, R = D.raw || {};
    ['m5', 'h1', 'h6', 'h24'].forEach(function (w) { var x = R.radar && R.radar.trending && R.radar.trending[w]; ((x && x.items) || []).forEach(function (it) { if (isNum(it.priceUsd)) out[it.mint] = it.priceUsd; }); });
    var ex = (R.exitcheck && R.exitcheck.tokens) || {};
    Object.keys(ex).forEach(function (m) { if (isNum(ex[m].priceUsd)) out[m] = ex[m].priceUsd; });
    ((R.radar && R.radar.tokens) || []).forEach(function (t) { if (isNum(t.priceUsd)) out[t.mint] = t.priceUsd; });
    var at = Date.parse((R.radar && R.radar.generatedAt) || '');
    if (isNum(at)) out._at = at;
    return out;
  }
  /* What the pf3 plan says now about a paper position, from the snapshot price. Guardian doesn't sell it for you. */
  function planNow(r) {
    var X = PS ? PS.EXIT : { takeHalfPct: 50, stopLossPct: -40, maxHoldHours: 24 };
    if (!isNum(r.pnlPct) || !r.live) return null;
    if (r.pnlPct <= X.stopLossPct) return 'Plan says sell all: stop loss hit (' + pct(r.pnlPct) + ').';
    if (r.pnlPct >= X.takeHalfPct) return 'Plan says sell half: up ' + pct(r.pnlPct) + '.';
    if (Date.now() - Date.parse(r.at) > X.maxHoldHours * 3600000) return 'Plan says sell: held over ' + X.maxHoldHours + 'h.';
    return null;
  }
  var PP = { mint: null, busy: false, err: '' };
  function ppDraw() {
    var r = V.paperRows(V.load(), paperPrices()).filter(function (x) { return x.mint === PP.mint; })[0];
    if (!r) { closeSheet(); return; }
    var t = D.by[r.mint] || { mint: r.mint, sym: r.sym }, now = planNow(r);
    sheet('<div class="row">' + avatar(t) + '<div class="grow"><div class="big">' + esc(nameOf(t)) + '</div><div class="foot">Paper buy · ' + esc(ago(r.at)) + '</div></div><span class="pill Enter">Holding</span></div>' +
      '<div class="tiles">' + tile('Value', usd(r.valueUsd)) + tile('Cost', usd(r.costUsd)) + tile('PNL', pct(r.pnlPct), isNum(r.pnlPct) ? (r.pnlPct < 0 ? 'dn' : r.pnlPct > 0 ? 'up' : '') : '') + tile('Price', usd(r.priceUsd)) + '</div>' +
      '<div class="card pad"><p class="pb-plan" style="margin:0"><b>Exit plan (pf3).</b> ' + esc(pbPlan(r.entryPrice)) + '</p>' + (now ? '<p class="pb-note2 warn">' + esc(now) + '</p>' : '') +
      (PP.err ? '<p class="vw-err" role="alert">' + esc(PP.err) + '</p>' : '') +
      '<button type="button" class="pbtn pri" data-vt="ppsell"' + (PP.busy ? ' disabled' : '') + '>' + (PP.busy ? 'Getting a quote…' : 'Sell all (paper)') + '</button></div>' +
      '<p class="foot" style="margin-top:10px">' + (r.live ? 'Value at the latest price Guardian read.' : 'No fresh price yet, so valued at your fill.') + ' Sells fill at a live Jupiter quote with 1.5% cost; nothing signed or sent. Guardian doesn\'t sell paper buys for you.</p>');
  }
  function ppSell() {
    var r = V.load().paper.pos[PP.mint];
    if (!r || PP.busy) return;
    if (!API) { PP.err = 'Paper sells need the live bridge, which is not set up on this page.'; ppDraw(); return; }
    PP.busy = true; PP.err = ''; ppDraw();
    fetch(API + '/api/quote?side=sell&mint=' + encodeURIComponent(r.mint) + '&raw=' + r.raw, { cache: 'no-store' }).then(function (x) { return x.json().then(function (j) { return { ok: x.ok, j: j || {} }; }); }).then(function (res) {
      PP.busy = false;
      if (!res.ok) { PP.err = quoteErr(res.j.error, r.sym); ppDraw(); return; }
      var out = V.applyPaperSell(V.load(), res.j, new Date().toISOString());
      if (!out.ok) { PP.err = out.error; ppDraw(); return; }
      V.save(out.acct); vaultDraw(); closeSheet();
      toast('Paper sell: ' + usd(out.trade.usd) + ' back, ' + (out.trade.pnlUsd < 0 ? '−' : '+') + usd(Math.abs(out.trade.pnlUsd)) + '.');
    }, function () { PP.busy = false; PP.err = quoteErr('', r.sym); ppDraw(); });
  }
  function vtClick(el) {
    var k = el.getAttribute('data-vt');
    if (k === 'pos') { PP.mint = el.getAttribute('data-mint'); PP.err = ''; ppDraw(); return; }
    if (k === 'ppsell') { ppSell(); return; }
    if (k === 'copy') {
      var addr = V.load().address, ok = function () { toast('Guardian wallet address copied. Paper only: never send real funds to it.'); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(addr).then(ok, function () { toast(addr); }); else toast(addr);
      return;
    }
    if (k === 'deposit' || k === 'withdraw' || k === 'history') { vtOpen(k); return; }
    if (!VT.kind || VT.busy) return;
    if (k === 'asset') { VT.asset = el.getAttribute('data-asset') === 'SOL' ? 'SOL' : 'USDC'; VT.text = ''; VT.error = ''; vtDraw(); return; }
    if (k === 'quick') { var q = V.quick(vtAvail()[VT.asset], Number(el.getAttribute('data-q')), VT.asset); VT.text = q > 0 ? String(q) : ''; VT.error = q > 0 ? '' : 'Nothing available in ' + VT.asset + '.'; vtDraw(); return; }
    if (k === 'submit') vtSubmit();
  }
  /* Decimals from CoinGecko through the bridge, then a Jupiter sell quote: nothing is signed or sent. */
  function opSell(pct) {
    var p = OP.p;
    if (!p || OP.busy) return;
    if (!API) { toast('Simulated sells need the live bridge, which is not set up here.'); return; }
    OP.busy = 'sell:' + pct; opDraw();
    var stop = function (msg) { OP.busy = null; opDraw(); toast(msg); };
    var dec = p.raw || isNum(p.decimals) ? Promise.resolve(p.decimals) : fetchJSON(API + '/api/cg/onchain/networks/solana/tokens/' + p.mint, 8000).then(function (j) {
      var d = j && j.data && j.data.attributes && j.data.attributes.decimals;
      return Number.isInteger(d) ? d : null;
    });
    dec.then(function (d) {
      var raw = p.raw ? PS.sellRawOf(p.raw, pct) : PS.sellRaw(p.qty, d, pct);
      if (!raw) return stop('Could not size this sell right now. Try again shortly.');
      p.decimals = d;
      return fetch(API + '/api/quote?side=sell&mint=' + encodeURIComponent(p.mint) + '&raw=' + raw, { cache: 'no-store' }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j || {} }; }); }).then(function (res) {
        if (!res.ok) return stop(quoteErr(res.j.error, p.sym));
        stop(PS.sellText(res.j, pct, p.sym) || quoteErr('', p.sym));
      });
    }).catch(function () { stop(quoteErr('', p.sym)); });
  }

  /* ---------- header: status, more ---------- */
  function sheet(h) { $('sheetbody').innerHTML = h; $('scrim').className = 'scrim on'; $('sheet').className = 'sheet on'; $('sheet').scrollTop = 0; }
  function closeSheet() { $('scrim').className = 'scrim'; $('sheet').className = 'sheet'; if (typeof VT !== 'undefined' && !VT.busy) VT.kind = null; }
  function lastCheck() { return (S.meta && S.meta.exportedAt) || (D.raw.radar && D.raw.radar.generatedAt) || null; }
  function nextCheckMin() {
    // The collector runs at :03, :18, :33 and :48 past each hour (UTC).
    var d = new Date(), m = d.getUTCMinutes(), s = d.getUTCSeconds();
    var slots = [3, 18, 33, 48, 63], nx = slots.filter(function (x) { return x * 60 > m * 60 + s; })[0];
    return Math.max(1, Math.ceil((nx * 60 - (m * 60 + s)) / 60));
  }
  function agentLive() { var lc = lastCheck(); return lc && Date.now() - Date.parse(lc) < 45 * 60000; }
  function header() {
    var on = agentLive();
    $('agentpill').className = 'agentpill' + (on ? '' : ' off');
    $('ptxt').textContent = on ? 'Agent active' : S.mode === 'offline' ? 'Offline' : 'Agent delayed';
  }
  function openStatus() {
    var a = D.act, lc = lastCheck(), on = agentLive(), n = store('notify') === '1';
    var row = function (l, sub, v) { return '<div class="mrow"><div>' + l + (sub ? '<small>' + sub + '</small>' : '') + '</div><span class="v mono">' + v + '</span></div>'; };
    sheet('<h2 class="row"><span class="pdot"></span>' + (on ? 'Agent active' : 'Agent delayed') + '</h2><p class="sub">Guardian runs on its own server every 15 minutes. Visitors can\'t switch the agent off, so nobody can stop it for everyone.</p>' +
      '<div class="card">' + row('Last check', 'radar, Watch and trades', lc ? hhmm(lc) + ' · ' + ago(lc) : '—') + row('Next check', 'runs every 15 minutes', '~' + nextCheckMin() + ' min') + '</div>' +
      '<div class="card"><div class="hd"><b>What I did in 24 hours</b></div>' + (a ? row('Pools read', '', a.pools.toLocaleString('en-US')) + row('Tokens scored', '', a.tokens) + row('Blocked', 'danger signs', a.blocked) + row('Watch alerts', '', a.alerts) + row('Receipts on devnet', '', a.anchors) + row('Checks run', a.failedCycles ? a.failedCycles + ' did not finish' : '', a.cycles) : '<div class="empty">Not readable right now.</div>') + '</div>' +
      '<div class="card"><div class="mrow"><div>Notify me when the agent acts<small>this device only, while Guardian is open</small></div><button type="button" class="sw' + (n ? ' on' : '') + '" id="notify-sw" role="switch" aria-checked="' + n + '" aria-label="Notify me when the agent acts"></button></div></div>');
  }
  function openMore() {
    var ic = function (p) { return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#8E949C" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + '</svg>'; };
    sheet('<div class="card">' +
      '<button type="button" class="mrow" data-info="docs">' + ic('<path d="M6 3h9l4 4v14H6z"/><path d="M9 12h7M9 16h7"/>') + '<div>Docs<small>how Guardian works, strategies, risks</small></div></button>' +
      '<button type="button" class="mrow" data-info="settings">' + ic('<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/>') + '<div>Settings<small>data source, AI, this device</small></div></button>' +
      '<button type="button" class="mrow" data-info="proof">' + ic('<path d="M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6z"/><path d="M9 12l2 2 4-4"/>') + '<div>Proof on Solana devnet<small>rules and receipts, hash-chained</small></div></button></div>');
  }
  function openInfo(k) {
    if (k === 'proof') { sheet('<h2>Proof on Solana devnet</h2><div class="card pad">' + proofHtml() + '</div>'); return; }
    if (k === 'docs') {
      sheet('<h2>Docs</h2><div class="card pad"><p style="margin-top:0"><b>What Guardian does.</b> Every 15 minutes it reads CoinGecko\'s trending and new Solana pools, scores each token for Safety and Upside, blocks danger signs, and trades $' + (D.pf ? D.pf.stakeUsd : 100) + ' of practice money per pick. Watch guards each position and says get out when price crashes or liquidity is pulled.</p>' +
        '<p><b>Strategies.</b> Safe needs Safety ' + CFG.safe.safetyMin + ' and Upside ' + CFG.safe.opportunityMin + '. Balanced needs ' + CFG.balanced.safetyMin + ' and ' + CFG.balanced.opportunityMin + '. Degen needs ' + CFG.degen.safetyMin + ' and ' + CFG.degen.opportunityMin + '. Every strategy blocks every danger sign. Under 50% of the data checked, the answer is Not enough data.</p>' +
        '<p><b>Proof.</b> Rules are locked on Solana devnet before results count, and every entry, exit and block is a row in a hash-chained log anchored hourly.</p>' +
        '<p><b>Limits.</b> A screening signal, not a guarantee. Fewer than ' + MIN_N + ' closed trades is too early to call. Simulation only: Guardian never signs a mainnet transaction. Not financial advice.</p>' +
        '<p><a href="https://github.com/gorustt/long-tail-rebalancer#readme" target="_blank" rel="noopener">Full docs and how to run it →</a></p></div>');
      return;
    }
    var br = S.bridge, lc = lastCheck();
    var row = function (l, v) { return '<div class="mrow"><div>' + l + '</div><span class="v">' + v + '</span></div>'; };
    sheet('<h2>Settings</h2><div class="card">' + row('Market data', 'CoinGecko API (Analyst plan), key kept on the server') + row('Data as of', lc ? esc(when(lc)) : '—') + row('Live AI chat', br && br.chat ? 'On' : 'Off, answers use saved data') +
      row('Chat limit', '300 questions a day for everyone, 6 a minute') + row('Time zone', esc(TZ)) + '</div>' +
      '<div class="card"><div class="mrow"><div>My strategy<small>changes the verdicts you see</small></div><span class="v">' + NAMES[S.preset] + '</span></div><button type="button" class="mrow" id="reset-local"><div>Clear this device\'s saved choices<small>strategy, notifications, watched tokens</small></div></button></div>' +
      '<p class="foot" style="margin-top:10px">Data by CoinGecko API. Simulation only, not financial advice.</p>');
  }
  function notifyTick() {
    if (store('notify') !== '1') return;
    var seen = Number(store('notifySeen') || 0), news = D.feed.filter(function (e) { return Date.parse(e.ts) > seen; });
    store('notifySeen', String(D.feed.length ? Date.parse(D.feed[0].ts) : Date.now()));
    if (!seen || !news.length) return;
    var e = news[0], msg = 'Guardian: ' + symOf(e.sym, e.mint) + ' · ' + e.text;
    try { if (window.Notification && Notification.permission === 'granted') { new Notification('Guardian', { body: msg }); return; } } catch (er) { /* fall back */ }
    toast(msg);
  }

  /* ---------- nav ---------- */
  function go(v) {
    S.view = v;
    [].forEach.call($('tabs').children, function (b) { var on = b.getAttribute('data-v') === v; b.className = on ? 'on' : ''; b.setAttribute('aria-current', on ? 'page' : 'false'); });
    ['home', 'radar', 'agent', 'watch'].forEach(function (x) { $('v-' + x).className = 'view' + (x === v ? ' on' : ''); });
    window.scrollTo(0, 0);
  }
  // Radar: Trending and Scout picks are two lists, one shown at a time.
  function rlist(k) {
    S.rs = k;
    [].forEach.call($('rseg').children, function (b) { var on = b.getAttribute('data-r') === k; b.className = on ? 'on' : ''; b.setAttribute('aria-selected', String(on)); });
    $('filters').hidden = k !== 'trend'; $('rtop').hidden = k !== 'trend';
    $('rcard').hidden = k !== 'trend';
    $('scout-root').hidden = k !== 'scout';
    window.scrollTo(0, 0);
  }
  function fit() {
    // Desktop (>= 960px): the menu is a side column, so only the header and main's padding take height.
    var side = window.matchMedia && window.matchMedia('(min-width:960px)').matches;
    var h = document.querySelector('header').offsetHeight + (side ? 16 + 24 : $('tabs').offsetHeight + 12 + 20);
    document.documentElement.style.setProperty('--chrome', h + 'px');
  }
  function bind() {
    bindResearchMode();
    $('tabs').addEventListener('click', function (e) { var b = e.target.closest('[data-v]'); if (b) go(b.getAttribute('data-v')); });
    $('ask').addEventListener('submit', function (e) { e.preventDefault(); if (ASK_PENDING) return; var v = $('q').value; $('q').value = ''; ask(v); });
    $('twin').addEventListener('click', function (e) {
      var b = e.target.closest('[data-w]'); if (!b) return;
      S.tw = b.getAttribute('data-w'); radar(); $('rlist').scrollTop = 0;
    });
    $('twin').addEventListener('change', function (e) {
      if (e.target.id !== 'twsel') return;
      S.tw = e.target.value; radar(); $('rlist').scrollTop = 0;
    });
    $('filters').addEventListener('click', function (e) {
      var b = e.target.closest('[data-f]'); if (!b) return;
      S.rf = b.getAttribute('data-f');
      [].forEach.call(this.children, function (x) { x.className = x === b ? 'on' : ''; });
      radar(); $('rlist').scrollTop = 0;
    });
    $('pseg').addEventListener('click', function (e) { var b = e.target.closest('[data-s]'); if (b) seg(b.getAttribute('data-s')); });
    $('rseg').addEventListener('click', function (e) { var b = e.target.closest('[data-r]'); if (b) rlist(b.getAttribute('data-r')); });
    document.addEventListener('input', function (e) {
      if (!e.target || e.target.id !== 'vw-amt') return;
      VT.text = e.target.value;
      if (VT.error) { VT.error = ''; var er = document.querySelector('.vw-err'); if (er) er.textContent = ''; }
    });
    window.addEventListener('guardian:mywallet', function () { vaultDraw(); if (VT.kind && VT.kind !== 'history' && !VT.busy) vtDraw(); });
    if (V) { vaultDraw(); V.trySilent(); }
    $('agentpill').addEventListener('click', openStatus);
    $('morebtn').addEventListener('click', openMore);
    $('scrim').addEventListener('click', closeSheet);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeSheet(); });
    document.addEventListener('click', function (e) {
      var proof = e.target.closest('[data-copy-proof]');
      if (proof) {
        var panel = proof.closest('details'), note = panel && panel.querySelector('textarea'), status = panel && panel.querySelector('[role="status"]');
        if (!note || !status) return;
        var selectProof = function () { note.focus(); note.select(); status.textContent = 'Text selected. Use your device’s Copy command.'; };
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') { selectProof(); return; }
        try { navigator.clipboard.writeText(note.value).then(function () { status.textContent = 'Evidence note copied.'; }, selectProof); }
        catch (_) { selectProof(); }
        return;
      }
      var ps = e.target.closest('[data-ps]');
      if (ps) {
        e.preventDefault();
        if (ps.disabled) return;
        var k = ps.getAttribute('data-ps');
        if (k === 'open') { OP.open = !OP.open; opDraw(); } else if (k === 'share') opShare(); else if (k === 'sell') opSell(Number(ps.getAttribute('data-pct')));
        else if (k === 'save') cardSave(); else if (k === 'x') window.open(PC.shareUrl(PS.shareText(OP.p)), '_blank', 'noopener'); else if (k === 'back') opDraw();
        return;
      }
      var vt = e.target.closest('[data-vt]');
      if (vt) { e.preventDefault(); if (!vt.disabled) vtClick(vt); return; }
      var gp = e.target.closest('[data-gp]');
      if (gp) { openGuardianPos(gp.getAttribute('data-gp')); return; }
      var dpb = e.target.closest('[data-deep]');
      if (dpb) { e.preventDefault(); askDeep(dpb.getAttribute('data-deep'), dpb.getAttribute('data-sym') || ''); return; }
      var exitReplay = e.target.closest('[data-exit-replay]');
      if (exitReplay) {
        e.preventDefault();
        var key = exitReplay.getAttribute('data-exit-replay');
        var rec = recordedExitCase(key);
        if (rec) ask('Show recorded ' + rec.exitCheck.symbol + ' exit evidence near $' + rec.exitCheck.size + '.', null, key);
        return;
      }
      var example = e.target.closest('[data-case="triplet"]');
      if (example) {
        e.preventDefault();
        ask('Did sell pressure pick up for TripleT in the recorded case?', null, 'triplet');
        return;
      }
      var q = e.target.closest('[data-q]');
      if (q) { e.preventDefault(); ask(q.getAttribute('data-q'), q.getAttribute('data-ask-label')); return; }
      var pb = e.target.closest('[data-pb]');
      if (pb) { e.preventDefault(); if (!pb.disabled) pbClick(pb); return; }
      var tk = e.target.closest('[data-tok]');
      if (tk) { PB.mint = null; openToken(tk.getAttribute('data-tok')); return; }
      var lt = e.target.closest('[data-lite]');
      if (lt) { openLite(lt.getAttribute('data-lite')); return; }
      var g2 = e.target.closest('[data-go]');
      if (g2) { if (g2.closest('#sheet')) closeSheet(); go(g2.getAttribute('data-go')); if (g2.getAttribute('data-seg')) seg(g2.getAttribute('data-seg')); return; }
      var inf = e.target.closest('[data-info]');
      if (inf) { openInfo(inf.getAttribute('data-info')); return; }
      var pr = e.target.closest('[data-preset]');
      if (pr) { S.preset = pr.getAttribute('data-preset'); store('preset', S.preset); verdicts(); presets(); radar(); carousel(); return; }
      if (e.target.id === 'notify-sw') {
        var on = store('notify') !== '1';
        store('notify', on ? '1' : '0');
        e.target.className = 'sw' + (on ? ' on' : ''); e.target.setAttribute('aria-checked', String(on));
        if (on) { store('notifySeen', String(D.feed.length ? Date.parse(D.feed[0].ts) : Date.now())); try { if (window.Notification && Notification.permission === 'default') Notification.requestPermission(); } catch (er) { /* ignore */ } }
        return;
      }
      if (e.target.closest('#reset-local')) {
        try { Object.keys(localStorage).filter(function (k) { return k.indexOf('guardian') === 0; }).forEach(function (k) { localStorage.removeItem(k); }); } catch (er) { /* ignore */ }
        toast('Cleared. Reloading…'); setTimeout(function () { location.reload(); }, 800);
      }
    });
    document.addEventListener('toggle', function (e) {
      var d = e.target;
      if (!d.classList || !d.classList.contains('aiw') || !d.open || d.getAttribute('data-done')) return;
      d.setAttribute('data-done', '1');
      var box = d.querySelector('.in'), q = d.getAttribute('data-aiq');
      bridgeChat(q).then(function (b) { box.innerHTML = md(b.answer) + aiNote(b); }, function () { box.innerHTML = '<p class="foot">Live AI is busy right now. The card above is Guardian\'s own answer.</p>'; });
    }, true);
    addEventListener('resize', fit);
  }
  function render() {
    build(); header(); carousel(); radar(); agent(); portfolio(); vaultDraw(); notifyTick();
  }
  function load() {
    return Promise.all(FILES.map(function (f) { return get(f).then(function (j) { D.raw[f] = j; }, function () { D.raw[f] = null; }); })).then(render);
  }
  function start() {
    bind(); fit();
    detect().then(function () {
      if(LOCAL_V3_STAGING)return bridgeHealth().then(function(){return load();});
      bridgeHealth();
      if (S.mode === 'offline') { header(); $('thread').insertAdjacentHTML('beforeend', '<p class="foot">No data source reached. Run the server locally (README) or try again later.</p>'); return; }
      return load();
    });
    // Fresh data every 5 minutes while the page is open; the collector runs every 15.
    setInterval(function () { if (document.hidden || S.mode === 'offline') return; S.cache = {}; fetchJSON((S.base || RAW) + 'meta.json', 6000).then(function (m) { S.meta = m; }, function () { /* keep */ }).then(load); }, 5 * 60000);
    if (window.GuardianWallet && typeof window.GuardianWallet.startAlerts === 'function') window.GuardianWallet.startAlerts(get);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
