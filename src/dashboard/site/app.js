/* Guardian AI — P6 dashboard (single-page app, live data only).
 *
 * Every number comes from the server's read-only endpoints
 * (/api/chat, /api/radar, /api/flags, /api/backtest, /api/decisions,
 * /api/config, /api/status). Nothing here is typed by hand: when
 * there is no data yet the screen says so, never a placeholder.
 * No key or secret is ever in this file or in any response it
 * reads — the server returns yes/no for keys, never values.
 */
(function () {
  'use strict';

  var MIN_N = 30;
  var state = {
    view: 'chat',
    status: null,
    config: null,
    backtest: null,
    radar: null,
    flags: null,
    decisions: null,
    radarFilter: 'all',
    recent: [],
  };

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function num(x, d) {
    if (x === null || x === undefined || Number.isNaN(x)) return '—';
    return Number(x).toFixed(d === undefined ? 1 : d);
  }
  function fmtUsd(x) {
    if (x === null || x === undefined) return '—';
    if (x >= 1000000) return '$' + (x / 1000000).toFixed(2) + 'M';
    if (x >= 1000) return '$' + (x / 1000).toFixed(1) + 'k';
    return '$' + x.toFixed(0);
  }
  function fmtInt(x) {
    if (x === null || x === undefined) return '—';
    return Math.round(x).toLocaleString('en-US');
  }
  function fmtWib(iso) {
    if (!iso) return '—';
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Jakarta', month: 'short', day: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: false,
      }).format(new Date(iso)) + ' WIB';
    } catch (e) { return String(iso); }
  }
  function fmtWibUtc(iso) {
    if (!iso) return '—';
    try {
      var wib = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Jakarta', month: 'short', day: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: false,
      }).format(new Date(iso));
      var utc = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'UTC', month: 'short', day: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: false,
      }).format(new Date(iso));
      return wib + ' WIB · ' + utc + ' UTC';
    } catch (e) { return String(iso); }
  }
  function fmtAge(hours) {
    if (hours === null || hours === undefined) return '—';
    if (hours <= 0) return 'just now';
    if (hours < 1) {
      var m = Math.round(hours * 60);
      return m <= 0 ? 'just now' : m + ' min';
    }
    if (hours < 24) return Math.round(hours) + ' h';
    if (hours < 24 * 30) return Math.round(hours / 24) + ' days';
    return Math.round(hours / (24 * 30)) + ' mo';
  }
  function tierLabel(tier) {
    if (tier === 'demo') return 'CoinGecko: Demo (limited data)';
    if (tier === 'pro') return 'CoinGecko: Analyst';
    return 'CoinGecko: not connected';
  }
  function precisionText(p, n) {
    if (p === null || p === undefined || n < MIN_N) return 'Collecting data · N=' + n;
    return num(p, 1) + '%';
  }
  function shortHash(h) {
    if (!h) return '—';
    return h.slice(0, 6) + '…' + h.slice(-4);
  }
  function scorePill(score, conf) {
    if (score === null || score === undefined) return '<span class="pill a">n/a</span>';
    var cls = score >= 70 ? 'g' : score >= 50 ? 'a' : 'r';
    var confTxt = conf === null || conf === undefined ? 'conf ?' : 'conf ' + num(conf, 1);
    var low = conf !== null && conf !== undefined && conf < 50
      ? '<span class="lowconf">Low confidence · not enough data</span>' : '';
    return '<span class="pill ' + cls + '">' + num(score, 0) + '</span> <small class="muted conf">' + confTxt + '</small>' + low;
  }
  function verdictLabel(v) {
    if (v === 'allow') return 'Allow';
    if (v === 'block') return 'Block';
    if (v === 'not_enough_data') return 'Not enough data';
    return 'Pending';
  }
  function verdictClass(v) { return v === 'allow' ? 'allow' : v === 'block' ? 'block' : v === 'not_enough_data' ? 'not_enough_data' : 'pending'; }

  function getJSON(url) {
    return fetch(url).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }
  function errorBox(msg, retry) {
    return '<div class="errbox">' + esc(msg) + (retry ? ' <button class="btn" type="button" data-retry="' + retry + '">Retry</button>' : '') + '</div>';
  }
  function emptyBox(msg) { return '<div class="emptybox">' + esc(msg) + '</div>'; }

  /* ---------- views ---------- */
  var loaders = { chat: loadCaughtEarly, radar: loadRadar, strategy: loadStrategy, docs: null, settings: loadSettings };
  function showView(name) {
    state.view = name;
    document.querySelectorAll('.view').forEach(function (s) { s.classList.toggle('on', s.id === name); });
    document.querySelectorAll('[data-v]').forEach(function (x) { x.classList.toggle('on', x.getAttribute('data-v') === name); });
    var loader = loaders[name];
    if (loader) loader();
    window.scrollTo(0, 0);
  }
  document.querySelectorAll('[data-v]').forEach(function (el) {
    el.addEventListener('click', function () { showView(el.getAttribute('data-v')); });
  });
  $('settings-gear').addEventListener('click', function () { showView('settings'); });
  $('settings-gear').addEventListener('keydown', function (e) { if (e.key === 'Enter') showView('settings'); });
  $('new-chat').addEventListener('click', function () {
    $('thread').innerHTML = '';
    $('suggestions').style.display = '';
    showView('chat');
    $('chat-input').focus();
  });
  $('replay-btn').addEventListener('click', function () {
    showView('strategy');
    var el = $('replay-body');
    if (el) el.scrollIntoView({ behavior: 'smooth' });
  });
  document.addEventListener('click', function (e) {
    var r = e.target.closest('[data-retry]');
    if (r) {
      var v = r.getAttribute('data-retry');
      if (v === 'radar') loadRadar();
      if (v === 'strategy') loadStrategy();
      if (v === 'caught') loadCaughtEarly();
      if (v === 'settings') loadSettings();
    }
  });

  /* ---------- status (tier badge, composer, settings) ---------- */
  function loadStatus() {
    return getJSON('/api/status').then(function (s) {
      state.status = s;
      var badge = $('tier-badge');
      badge.querySelector('span').textContent = tierLabel(s.tier);
      badge.classList.toggle('demo', s.tier === 'demo');
      var meta = s.chatEngine === 'llm'
        ? (s.chatModel ? s.chatModel + ' · live CoinGecko data' : 'Gemini · live CoinGecko data')
        : 'Rules engine · live CoinGecko data (no Gemini key)';
      $('composer-meta').textContent = meta;
      return s;
    }).catch(function () {
      $('tier-badge').querySelector('span').textContent = 'CoinGecko: not connected';
      return null;
    });
  }

  /* ---------- chat ---------- */
  function toolLabel(name) {
    if (name === 'get_token') return 'CoinGecko token data';
    if (name === 'get_radar') return 'radar snapshot';
    if (name === 'get_trending') return 'CoinGecko trending';
    if (name === 'get_flag_history') return 'flag history';
    return name;
  }
  function renderMarkdown(text) {
    var lines = String(text || '').split('\n');
    var html = '';
    var inList = false;
    function flushList() { if (inList) { html += '</ul>'; inList = false; } }
    lines.forEach(function (line) {
      var t = line.trim();
      if (t === '') { flushList(); return; }
      if (t.charAt(0) === '*' || t.charAt(0) === '-') {
        if (!inList) { html += '<ul>'; inList = true; }
        var item = t.replace(/^[*-]\s*/, '');
        html += '<li>' + inlineMd(item) + '</li>';
        return;
      }
      flushList();
      html += '<p>' + inlineMd(t) + '</p>';
    });
    flushList();
    return html;
  }
  function inlineMd(s) {
    return esc(s).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  }
  function renderDecisionCard(card) {
    if (!card || card.verdict === 'pending') {
      return '<div class="decision"><div class="hd"><b>Guardian decision</b><span class="sim">Simulation</span></div>' +
        '<p class="muted" style="margin:0">No decision computed for this question yet. Ask about a token Guardian has scored.</p></div>';
    }
    var v = card.verdict;
    var q = card.quote;
    var impact = q && q.priceImpactPct !== null && q.priceImpactPct !== undefined
      ? num(q.priceImpactPct, 2) + '%' : '—';
    var limit = card.priceImpactLimitPct !== null && card.priceImpactLimitPct !== undefined
      ? num(card.priceImpactLimitPct, 0) + '%' : '—';
    var outAmt = q ? fmtInt(Number(q.outAmountRaw)) + ' <small class="muted">raw units</small>' : '—';
    var route = q ? esc((q.routeLabels || []).join(' · ') || q.router || '—') : '—';
    var inSol = q ? (q.inAmountLamports / 1e9).toFixed(2) + ' SOL' : '—';
    var proof = card.explorerUrl
      ? '<a href="' + esc(card.explorerUrl) + '" target="_blank" rel="noopener">View on Solana Explorer ↗</a>'
      : 'devnet proof pending';
    var notChecked = (card.scoring === 'light' && card.notChecked && card.notChecked.length > 0)
      ? '<div class="notchecked">Not checked: ' + esc(card.notChecked.join(', ')) + '.</div>' : '';
    var demoNote = card.note && card.note.indexOf('Demo key:') >= 0
      ? '<div class="notchecked">Demo key: holder data unavailable. Use an Analyst key for full checks.</div>' : '';
    var preset = card.preset ? card.preset.charAt(0).toUpperCase() + card.preset.slice(1) : 'Balanced';
    return '<div class="decision">' +
      '<div class="hd"><b>Guardian decision · ' + esc(preset) + ' strategy</b><span><span class="verdict ' + verdictClass(v) + '">' + esc(verdictLabel(v)) + '</span> <span class="sim">Simulation</span></span></div>' +
      '<p style="margin:0 0 12px;font-size:13px;color:var(--ink2)">' + esc(card.reason || '') + '</p>' +
      '<div class="scorecard">' +
        '<div class="sc"><small>Safety score</small><div class="n">' + (card.safetyScore === null || card.safetyScore === undefined ? '—' : num(card.safetyScore, 0)) + ' <small>conf ' + (card.safetyConfidence === null || card.safetyConfidence === undefined ? '?' : num(card.safetyConfidence, 1)) + '</small></div><div class="bar"><i style="width:' + (card.safetyScore || 0) + '%;background:var(--green)"></i></div>' +
        (card.safetyConfidence !== null && card.safetyConfidence !== undefined && card.safetyConfidence < 50 ? '<span class="lowconf">Low confidence · not enough data</span>' : '') + '</div>' +
        '<div class="sc"><small>Opportunity score</small><div class="n">' + (card.opportunityScore === null || card.opportunityScore === undefined ? '—' : num(card.opportunityScore, 1)) + ' <small>conf ' + (card.opportunityConfidence === null || card.opportunityConfidence === undefined ? '?' : num(card.opportunityConfidence, 1)) + '</small></div><div class="bar"><i style="width:' + (card.opportunityScore || 0) + '%;background:var(--green-brand)"></i></div>' +
        (card.opportunityConfidence !== null && card.opportunityConfidence !== undefined && card.opportunityConfidence < 50 ? '<span class="lowconf">Low confidence · not enough data</span>' : '') + '</div>' +
      '</div>' +
      notChecked + demoNote +
      '<div class="kv">' +
        '<div><small>Jupiter quote · in</small>' + esc(inSol) + '</div>' +
        '<div><small>Out amount</small>' + outAmt + '</div>' +
        '<div><small>Price impact (limit ' + esc(limit) + ')</small>' + esc(impact) + '</div>' +
        '<div><small>Route</small>' + route + '</div>' +
      '</div>' +
      '<div class="ft"><span>Config ' + esc(card.configVersion || '—') + ' · ' + esc(fmtWibUtc(card.decidedAt)) + '</span><span>' + proof + '</span></div>' +
      '</div>';
  }
  function addRecent(q) {
    state.recent.unshift(q);
    state.recent = state.recent.slice(0, 5);
    var list = $('recent-list');
    $('recent-label').hidden = state.recent.length === 0;
    list.innerHTML = state.recent.map(function (r) {
      return '<div class="recent" data-q="' + esc(r) + '">' + esc(r) + '</div>';
    }).join('');
    list.querySelectorAll('.recent').forEach(function (el) {
      el.addEventListener('click', function () { ask(el.getAttribute('data-q')); });
    });
  }
  function ask(question) {
    var q = (question || '').trim();
    if (!q) return;
    showView('chat');
    $('suggestions').style.display = 'none';
    addRecent(q);
    var thread = $('thread');
    var userDiv = document.createElement('div');
    userDiv.className = 'msg-user';
    userDiv.innerHTML = '<div>' + esc(q) + '</div>';
    thread.appendChild(userDiv);
    var aiDiv = document.createElement('div');
    aiDiv.className = 'msg-ai';
    aiDiv.innerHTML = '<div class="ai-head"><svg class="mark"><use href="#iconA"/></svg>Guardian</div><p class="muted">Thinking…</p>';
    thread.appendChild(aiDiv);
    aiDiv.scrollIntoView({ behavior: 'smooth', block: 'end' });
    fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: q }),
    }).then(function (res) { return res.json(); })
      .then(function (body) {
        var html = '<div class="ai-head"><svg class="mark"><use href="#iconA"/></svg>Guardian</div>';
        if (body.note) {
          html += '<div class="info-banner">' + esc(body.note) + '</div>';
        }
        if (body.toolsUsed && body.toolsUsed.length > 0) {
          html += '<div class="tool">✓ Called <b>' + esc(body.toolsUsed.map(toolLabel).join(' · ')) + '</b> · engine ' + esc(body.engine || '') + (body.model ? ' · ' + esc(body.model) : '') + '</div>';
        } else if (body.engine) {
          html += '<div class="tool">Engine: <b>' + esc(body.engine) + '</b>' + (body.model ? ' · ' + esc(body.model) : '') + '</div>';
        }
        html += renderMarkdown(body.answer || '(no answer)');
        if (body.decisionCard) html += renderDecisionCard(body.decisionCard);
        aiDiv.innerHTML = html;
        aiDiv.scrollIntoView({ behavior: 'smooth', block: 'end' });
      })
      .catch(function () {
        aiDiv.innerHTML = '<div class="ai-head"><svg class="mark"><use href="#iconA"/></svg>Guardian</div>' +
          '<div class="info-banner err">Chat is busy, try again in a minute.</div>';
      });
  }
  $('chat-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var q = $('chat-input').value;
    $('chat-input').value = '';
    ask(q);
  });
  document.querySelectorAll('.sug').forEach(function (b) {
    b.addEventListener('click', function () { ask(b.getAttribute('data-q')); });
  });

  /* ---------- caught early (chat hero) ---------- */
  function fmtDateWib(iso) {
    if (!iso) return '—';
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Jakarta', month: 'short', day: 'numeric', year: 'numeric',
      }).format(new Date(iso));
    } catch (e) { return String(iso); }
  }
  function loadCaughtEarly() {
    var body = $('caught-early-body');
    getJSON('/api/backtest').then(function (bt) {
      state.backtest = bt;
      // All-time: every caught-early row under the locked rules
      // (flagged before the 2x run, not late, full scoring), newest
      // first. No 24h window — the header says since when.
      var rows = (bt.caughtEarly || []).slice().sort(function (a, b) { return Date.parse(b.ts) - Date.parse(a.ts); });
      if (!bt.chainOk) {
        body.innerHTML = '<p class="muted">Backtest data is UNVERIFIED — the flag hash chain failed. Numbers are not shown.</p>';
        return;
      }
      if (rows.length === 0) {
        body.innerHTML = '<p class="muted">Collecting data · N=' + bt.flagRows + ' — no token has been caught early yet. A flag counts only when it fired before the 2× run, was not late, and used full scoring.</p>';
        return;
      }
      var leads = rows.map(function (r) { return r.leadTimeMin; }).filter(function (x) { return x !== null; }).sort(function (a, b) { return a - b; });
      var median = leads.length > 0 ? leads[Math.floor(leads.length / 2)] : null;
      body.innerHTML = rows.map(function (r) {
        // Display-only sanity note: an extreme peak (>100x) is shown
        // with a "verify" flag until it passes the audit. A real
        // outcome is never hidden or edited.
        var extreme = r.peakMultiple !== null && r.peakMultiple > 100;
        var peak = r.peakMultiple === null ? '—' : r.peakMultiple + 'x';
        return '<div class="erow"><div><b>' + esc(r.symbol) + '</b><small>flagged ' + esc(fmtWib(r.ts)) + ' · ' + esc(r.preset) + '</small></div>' +
          '<div><span class="lead">' + (r.leadTimeMin === null ? '—' : r.leadTimeMin + ' min') + '</span><br><small>before the run</small></div>' +
          '<div class="hide"><span class="up">' + peak + '</span><br><small>peak after flag</small>' + (extreme ? '<br><span class="lowconf">verify: extreme move</span>' : '') + '</div></div>';
      }).join('') +
        '<div class="replay"><span>' + rows.length + ' caught early since ' + esc(fmtDateWib(bt.windowStart)) + (median !== null ? ' · median lead ' + median + ' min' : '') + '</span><span>Full scoring only · late flags excluded</span></div>';
    }).catch(function () {
      body.innerHTML = errorBox('Could not load the backtest.', 'caught');
    });
  }

  /* ---------- radar ---------- */
  function presetBadges(token, cfg) {
    if (!cfg) return '';
    return ['safe', 'balanced', 'degen'].filter(function (p) {
      var pr = cfg.presets[p];
      return token.safety !== null && token.opportunity !== null &&
        token.safety >= pr.safetyMin && token.opportunity >= pr.opportunityMin;
    }).map(function (p) {
      return '<span class="pill g">' + p.charAt(0).toUpperCase() + p.slice(1) + '</span>';
    }).join(' ');
  }
  function loadRadar() {
    var body = $('radar-body');
    Promise.all([getJSON('/api/radar'), getJSON('/api/config'), getJSON('/api/backtest'), getJSON('/api/flags')])
      .then(function (parts) {
        var rd = parts[0]; state.radar = rd;
        state.config = parts[1];
        state.backtest = parts[2];
        state.flags = parts[3].flags || [];
        var flagReason = {};
        state.flags.forEach(function (f) {
          if (f.kind === 'flag' && !flagReason[f.mint]) flagReason[f.mint] = f;
        });
        $('radar-sub').textContent = rd.tokens.length > 0
          ? 'Young Solana meme tokens that are starting to run, updated ' + fmtWib(rd.generatedAt) + '.'
          : 'No radar data yet — the next cycle writes the first snapshot.';
        var bal = state.backtest.presets ? state.backtest.presets.balanced.full : null;
        $('radar-stats').innerHTML =
          '<div class="stat"><small>Tracked</small><div>' + rd.counts.tracked + '</div></div>' +
          '<div class="stat"><small>Runners detected</small><div>' + rd.counts.runners + '</div></div>' +
          '<div class="stat"><small>Scams filtered</small><div>' + rd.counts.blocks + '</div></div>' +
          '<div class="stat"><small>Balanced precision' + (bal ? ' (N=' + bal.nFlags + ')' : '') + '</small><div style="font-size:20px">' + (bal ? precisionText(bal.precision, bal.nFlags) : '—') + '</div></div>';
        var filters = [
          ['all', 'All'], ['trending', 'Trending'], ['runners', 'Runners'],
          ['danger', 'Danger'], ['bonding', 'Bonding curve'], ['light', 'Light scoring'],
        ];
        $('radar-filters').innerHTML = filters.map(function (f) {
          return '<span class="chip' + (state.radarFilter === f[0] ? ' on' : '') + '" data-f="' + f[0] + '">' + f[1] + '</span>';
        }).join('');
        document.querySelectorAll('#radar-filters .chip').forEach(function (c) {
          c.addEventListener('click', function () { state.radarFilter = c.getAttribute('data-f'); loadRadar(); });
        });
        renderRadarTable(rd, flagReason);
      })
      .catch(function () {
        body.innerHTML = errorBox('Could not load the radar.', 'radar');
      });
  }
  function renderRadarTable(rd, flagReason) {
    var body = $('radar-body');
    var tokens = rd.tokens.slice();
    var f = state.radarFilter;
    if (f === 'trending') tokens = tokens.filter(function (t) { return t.trendingRank !== null; }).sort(function (a, b) { return a.trendingRank - b.trendingRank; });
    if (f === 'runners') tokens = tokens.filter(function (t) { return t.opportunity !== null && t.opportunity >= 70; });
    if (f === 'danger') tokens = tokens.filter(function (t) { return t.safety !== null && t.safety < 50; });
    if (f === 'bonding') tokens = tokens.filter(function (t) { return t.phase === 'bonding-curve'; });
    if (f === 'light') tokens = tokens.filter(function (t) { return t.scoring === 'light'; });
    if (tokens.length === 0) {
      body.innerHTML = emptyBox(rd.tokens.length === 0 ? 'No data yet — the radar has not written a snapshot.' : 'No tokens match this filter.');
      return;
    }
    var colors = ['#6BA34A', '#C08A3E', '#7C7A73', '#B25A45', '#4E9A2E', '#8A6BA3'];
    body.innerHTML = '<table><thead><tr><th>Token</th><th>Safety</th><th>Opportunity</th><th class="hide-m">Presets</th><th>Scoring</th><th class="hide-m">Age</th><th class="hide-m">Volume 24h</th><th class="hide-m">Why</th><th></th></tr></thead><tbody>' +
      tokens.map(function (t, i) {
        var initials = (t.symbol || '?').slice(0, 2).toUpperCase();
        var phase = t.phase === 'bonding-curve' ? 'Bonding curve' : t.phase === 'migrated' ? 'Migrated' : '';
        var trend = t.trendingRank !== null ? ' · Trending #' + t.trendingRank : '';
        var flag = flagReason[t.mint];
        var why = flag ? esc(flag.reason || 'Flagged') : '—';
        // Same-pool rule: a price source mismatch is shown in Why even
        // when the token was never flagged.
        if (t.flags && t.flags.indexOf('PRICE_SOURCE_MISMATCH') !== -1) {
          why = (why === '—' ? '' : why + ' · ') + 'Price source mismatch';
        }
        var vol = t.volumeH24Usd !== null ? t.volumeH24Usd : t.tradeVolumeUsd;
        return '<tr><td><div class="tok"><i style="background:' + colors[i % colors.length] + '">' + esc(initials) + '</i><div><b>' + esc(t.symbol || t.mint.slice(0, 8)) + '</b><small>' + esc(phase) + esc(trend) + '</small></div></div></td>' +
          '<td>' + scorePill(t.safety, t.safetyConfidence) + '</td>' +
          '<td>' + scorePill(t.opportunity, t.opportunityConfidence) + '</td>' +
          '<td class="hide-m">' + (presetBadges(t, state.config) || '<span class="muted">—</span>') + '</td>' +
          '<td><span class="pill ' + (t.scoring === 'light' ? 'a' : 'g') + '">' + esc(t.scoring) + '</span></td>' +
          '<td class="hide-m">' + esc(fmtAge(t.ageHours)) + '</td>' +
          '<td class="hide-m">' + esc(fmtUsd(vol)) + '</td>' +
          '<td class="why hide-m">' + why + '</td>' +
          '<td><button class="act" type="button" data-ask="' + esc(t.symbol || t.mint) + '">Ask</button></td></tr>';
      }).join('') + '</tbody></table>';
    body.querySelectorAll('[data-ask]').forEach(function (b) {
      b.addEventListener('click', function () { ask('Is ' + b.getAttribute('data-ask') + ' safe?'); });
    });
  }

  /* ---------- strategy ---------- */
  function loadStrategy() {
    Promise.all([getJSON('/api/config'), getJSON('/api/backtest'), getJSON('/api/decisions'), getJSON('/api/flags')])
      .then(function (parts) {
        state.config = parts[0];
        state.backtest = parts[1];
        state.decisions = parts[2].decisions || [];
        state.flags = parts[3].flags || [];
        renderPresets();
        renderBacktest();
        renderTrades();
        renderReplay();
      })
      .catch(function () {
        $('backtest-tables').innerHTML = errorBox('Could not load the backtest.', 'strategy');
      });
  }
  function renderPresets() {
    var cfg = state.config;
    if (!cfg) { $('presets').innerHTML = emptyBox('No config yet.'); return; }
    var desc = { safe: 'Only clean tokens with steady growth.', balanced: 'Young organic runners, scams filtered out.', degen: 'Earliest runners, higher risk, clear scams still blocked.' };
    $('presets').innerHTML = ['safe', 'balanced', 'degen'].map(function (p) {
      var pr = cfg.presets[p];
      var lim = cfg.priceImpactLimitsPct[p];
      return '<div class="preset"><h3>' + p.charAt(0).toUpperCase() + p.slice(1) + '</h3><p>' + desc[p] + '</p>' +
        '<div class="rules"><span>Min safety <b>' + pr.safetyMin + '</b></span><span>Min opportunity <b>' + pr.opportunityMin + '</b></span>' +
        '<span>Max per trade <b>' + pr.solPerTrade + ' SOL</b></span><span>Take profit <b>+' + pr.takeProfitPct + '%</b></span>' +
        '<span>Stop loss <b>' + pr.stopLossPct + '%</b></span><span>Price-impact limit <b>' + lim + '%</b></span>' +
        '<span>Timeout <b>' + pr.timeoutHours + 'h</b></span></div></div>';
    }).join('');
  }
  function renderBacktest() {
    var bt = state.backtest;
    if (!bt) return;
    var bal = bt.presets.balanced.full;
    $('backtest-summary').innerHTML =
      '<div class="stats" style="grid-template-columns:repeat(3,1fr);margin:0">' +
      '<div class="stat"><small>Precision (N=' + bal.nFlags + ')</small><div style="font-size:20px">' + esc(precisionText(bal.precision, bal.nFlags)) + '</div></div>' +
      '<div class="stat"><small>Median lead</small><div style="font-size:20px">' + (bal.medianLeadMin === null ? '—' : bal.medianLeadMin + ' min') + '</div></div>' +
      '<div class="stat"><small>Rugs avoided</small><div style="font-size:20px">' + bal.rugsAvoided + '</div></div></div>' +
      '<div class="note" style="margin-top:10px">Outcome checker ' + esc(bt.checkerVersions.map(function (c) { return c.version + ' ×' + c.n; }).join(', ')) +
      ' · flag hash chain ' + (bt.chainOk ? 'PASS' : 'FAIL — UNVERIFIED') + ' · ' + bt.flagRows + ' flags, ' + bt.outcomeRows + ' outcome rows.</div>';
    var html = '';
    ['safe', 'balanced', 'degen'].forEach(function (p) {
      var m = bt.presets[p].full;
      var l = bt.presets[p].light;
      html += '<h3 class="sec">' + p.charAt(0).toUpperCase() + p.slice(1) + ' — full scoring</h3>' +
        '<table><thead><tr><th>N flags</th><th>N resolved</th><th>RUN</th><th>RUG</th><th>Precision</th><th>Median lead</th><th>Late</th><th>Rugs avoided</th><th>False blocks</th></tr></thead><tbody>' +
        '<tr><td>' + m.nFlags + '</td><td>' + m.nResolved + '</td><td>' + bt.presets[p].runs + '</td><td>' + bt.presets[p].rugs + '</td><td>' + esc(precisionText(m.precision, m.nFlags)) + '</td><td>' + (m.medianLeadMin === null ? '—' : m.medianLeadMin + ' min') + '</td><td>' + (m.pctLate === null ? '—' : Math.round((m.pctLate / 100) * m.nFlags) + ' of ' + m.nFlags) + '</td><td>' + m.rugsAvoided + '</td><td>' + m.falseBlocks + '</td></tr></tbody></table>' +
        '<div class="note">By confidence: ' + m.byConfidence.map(function (b) { return b.bucket + ' N=' + b.n + ' · ' + precisionText(b.precision, b.n); }).join(' · ') +
        ' · Light scoring (separate, not in main metrics): N=' + l.nFlags + ' · ' + precisionText(l.precision, l.nFlags) + '.</div>';
    });
    html += '<div class="note" style="margin-top:14px">Recall: ' + esc(precisionText(bt.recall.recall, bt.recall.universeRuns)) +
      ' (' + bt.recall.flaggedFirst + ' of ' + bt.recall.universeRuns + ' universe RUNs flagged first) · Random baseline ' +
      esc(precisionText(bt.baselines.randomPrecision, bt.baselines.randomN)) + ' · CoinGecko trending baseline ' +
      esc(precisionText(bt.baselines.trendingPrecision, bt.baselines.trendingN)) + '.</div>';
    if (!bt.chainOk) html = '<div class="errbox">Backtest data is UNVERIFIED — the flag hash chain failed. Numbers below must not be quoted.</div>' + html;
    $('backtest-tables').innerHTML = html;
  }
  function renderTrades() {
    var body = $('trades-body');
    var ds = state.decisions || [];
    if (ds.length === 0) { body.innerHTML = emptyBox('No decisions yet — ask Guardian about a token in Chat.'); return; }
    body.innerHTML = '<table><thead><tr><th>Time</th><th>Token</th><th>Preset</th><th>Verdict</th><th>Size</th><th>Price impact</th><th>Proof</th></tr></thead><tbody>' +
      ds.slice(0, 20).map(function (d) {
        var size = state.config ? state.config.presets[d.preset].solPerTrade + ' SOL' : '—';
        var impact = d.quote && d.quote.priceImpactPct !== null ? num(d.quote.priceImpactPct, 2) + '% (limit ' + d.priceImpactLimitPct + '%)' : '—';
        var proof = d.explorerUrl ? '<a href="' + esc(d.explorerUrl) + '" target="_blank" rel="noopener">' + esc(shortHash(d.memoTx)) + ' ↗</a>' : 'pending';
        return '<tr><td>' + esc(fmtWib(d.decidedAt)) + '</td><td><b>' + esc(d.symbol || d.mint.slice(0, 8)) + '</b></td><td>' + esc(d.preset) + '</td>' +
          '<td><span class="verdict ' + verdictClass(d.verdict) + '">' + esc(verdictLabel(d.verdict)) + '</span></td>' +
          '<td>' + esc(size) + '</td><td>' + esc(impact) + '</td><td>' + proof + '</td></tr>';
      }).join('') + '</tbody></table>';
  }
  function renderReplay() {
    var body = $('replay-body');
    var flags = state.flags || [];
    if (flags.length === 0) { body.innerHTML = emptyBox('No flags in the last 24h.'); return; }
    body.innerHTML = '<table><thead><tr><th>Time</th><th>Token</th><th>Preset</th><th>Kind</th><th>Outcome</th><th>Lead / peak</th><th>Anchor</th></tr></thead><tbody>' +
      flags.slice(0, 50).map(function (f) {
        var o = f.outcome;
        var outcome = o ? o.status + (o.late ? ' · late' : '') : 'PENDING';
        var lead = o && o.leadTimeMin !== null ? o.leadTimeMin + ' min' : '—';
        var peak = o && o.peakMultiple !== null ? num(o.peakMultiple, 1) + '×' : '—';
        var anchor = f.anchor ? '<a href="' + esc(f.anchor.explorerUrl) + '" target="_blank" rel="noopener">' + esc(shortHash(f.anchor.memoTx)) + ' ↗</a>' : 'pending';
        return '<tr><td>' + esc(fmtWib(f.ts)) + '</td><td><b>' + esc(f.symbol || f.mint.slice(0, 8)) + '</b></td><td>' + esc(f.preset) + '</td>' +
          '<td>' + esc(f.kind) + '</td><td><span class="pill ' + (o && o.status === 'RUN' ? 'g' : o && o.status === 'RUG' ? 'r' : 'a') + '">' + esc(outcome) + '</span></td>' +
          '<td>' + esc(lead) + ' · ' + esc(peak) + '</td><td>' + anchor + '</td></tr>';
      }).join('') + '</tbody></table>' +
      '<div class="note">Each flag links to the hourly devnet anchor covering it. “pending” means the next hourly anchor has not run yet.</div>';
  }

  /* ---------- settings ---------- */
  function loadSettings() {
    var box = $('settings-box');
    loadStatus().then(function (s) {
      if (!s) { box.innerHTML = errorBox('Could not load settings.', 'settings'); return; }
      function yn(v) { return v ? '<span class="yesno yes">Yes</span>' : '<span class="yesno no">No</span>'; }
      var w = s.devnetWallet || {};
      box.innerHTML =
        '<h4>Keys (yes/no only — values are never shown)</h4>' +
        '<div class="kvrow"><span>CoinGecko API key</span>' + yn(s.keys.coingecko) + '</div>' +
        '<div class="kvrow"><span>Gemini (chat) API key</span>' + yn(s.keys.gemini) + '</div>' +
        '<div class="kvrow"><span>Jupiter API key</span>' + yn(s.keys.jupiter) + '</div>' +
        '<div class="kvrow"><span>CoinGecko tier</span><b>' + esc(tierLabel(s.tier)) + '</b></div>' +
        '<div class="kvrow"><span>Chat model</span><b>' + esc(s.chatModel || 'none — rules engine') + '</b></div>' +
        '<div class="kvrow"><span>Chat engine</span><b>' + esc(s.chatEngine) + '</b></div>' +
        '<div class="kvrow"><span>Demo mode</span><b>' + (s.demoMode ? 'on' : 'off') + '</b></div>' +
        '<h4 style="margin-top:16px">Devnet memo wallet</h4>' +
        '<div class="kvrow"><span>Public address</span><b>' + esc(w.address || 'not configured') + '</b></div>' +
        '<div class="kvrow"><span>Balance</span><b>' + (w.balanceSol === null || w.balanceSol === undefined ? '—' : num(w.balanceSol, 4) + ' SOL') + '</b></div>' +
        '<p class="note">Keys live in <code>.env</code> only and are sent only as headers to their own service. The devnet keypair is a file outside the repo; its secret is never displayed. No mainnet transactions, ever.</p>';
    }).catch(function () {
      box.innerHTML = errorBox('Could not load settings.', 'settings');
    });
  }

  /* ---------- boot ---------- */
  loadStatus();
  loadCaughtEarly();
})();
