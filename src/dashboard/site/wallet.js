/*
 * Guardian Watch — the Wallet screen (Exit step of Find -> Enter -> Exit).
 *
 * Self-contained. The dashboard calls:
 *   window.GuardianWallet.mount(rootEl, get)
 * where get('watch') resolves to snapshot/watch.json (live or bundled).
 * Without get, it reads snapshot/watch.json itself.
 *
 * Shows only the PUBLIC demo bag, its alerts, the replay with its real
 * N and 95% intervals, and the devnet proof. Private lists (tokens you
 * bought, your wallet) live in your Telegram bot and never reach this page.
 * Every string from the data is escaped: token names are untrusted.
 */
(function (root) {
  'use strict';

  var MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  var BOT_RE = /^[A-Za-z0-9_]{5,32}$/;

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function usd(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '—';
    var a = Math.abs(n);
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
    if (a >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'k';
    if (a >= 1) return '$' + n.toFixed(2);
    if (a === 0) return '$0';
    return '$' + n.toPrecision(3);
  }

  function pct(n, digits) {
    if (typeof n !== 'number' || !isFinite(n)) return '—';
    return (n > 0 ? '+' : '') + n.toFixed(digits === undefined ? 1 : digits) + '%';
  }

  function when(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    try {
      return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
    } catch (e) {
      return String(iso).slice(0, 16).replace('T', ' ');
    }
  }

  function short(s, n) {
    s = String(s || '');
    n = n || 6;
    return s.length > n * 2 + 1 ? s.slice(0, n) + '…' + s.slice(-n) : s;
  }

  /** Telegram deep link that hands a bought token to the owner's bot, or null. */
  function handoffLink(bot, mint, sizeUsd) {
    if (!BOT_RE.test(String(bot || '')) || !MINT_RE.test(String(mint || ''))) return null;
    var p = 'watch_' + mint;
    var n = Number(sizeUsd);
    if (sizeUsd !== undefined && sizeUsd !== null && sizeUsd !== '' && isFinite(n) && n > 0 && n < 1e7) {
      p += '_' + (Math.round(n * 100) / 100);
    }
    return 'https://t.me/' + bot + '?start=' + p;
  }

  function rate(r) {
    if (!r || !r.n) return '0 of 0';
    return r.k + ' of ' + r.n + ' (' + r.pct + '%, 95% CI ' + r.lo + '–' + r.hi + '%)';
  }

  var LEVEL = {
    EXIT: { cls: 'gw-exit', label: 'Exit' },
    WARN: { cls: 'gw-warn', label: 'Warn' },
    HOLD: { cls: 'gw-hold', label: 'Hold' },
    NO_DATA: { cls: 'gw-none', label: 'No data' }
  };
  function badge(level) {
    var l = LEVEL[level] || LEVEL.NO_DATA;
    return '<span class="gw-badge ' + l.cls + '">' + l.label + '</span>';
  }

  function css() {
    if (typeof document === 'undefined' || document.getElementById('gw-style')) return;
    var s = document.createElement('style');
    s.id = 'gw-style';
    s.textContent = [
      '#watch-root{--gw-muted:var(--muted,var(--ink3,#8A877D));--gw-red:var(--red,#B4452F);--gw-amber:var(--amber,#A8741A);font-family:var(--sans,system-ui,sans-serif);color:var(--ink,#2A2925)}',
      '#watch-root .gw-card{background:var(--panel,#FBF9F4);border:1px solid var(--line,#E2DDD0);border-radius:12px;padding:16px;margin:0 0 14px}',
      '#watch-root h2{font-family:var(--serif,Georgia,serif);font-weight:500;font-size:22px;margin:0 0 4px}',
      '#watch-root h3{font-size:15px;margin:0 0 10px}',
      '#watch-root .gw-sub{color:var(--gw-muted);font-size:13px;margin:0}',
      '#watch-root .gw-row{display:flex;gap:10px;align-items:flex-start;padding:10px 0;border-top:1px solid var(--line,#E2DDD0)}',
      '#watch-root .gw-row:first-of-type{border-top:0}',
      '#watch-root .gw-main{flex:1;min-width:0}',
      '#watch-root .gw-sym{font-weight:600;overflow-wrap:anywhere}',
      '#watch-root .gw-meta{color:var(--gw-muted);font-size:12px;margin-top:2px;overflow-wrap:anywhere}',
      '#watch-root .gw-sig{font-size:13px;margin:4px 0 0;padding-left:16px}',
      '#watch-root .gw-badge{display:inline-block;font-size:12px;font-weight:600;border-radius:999px;padding:2px 9px;white-space:nowrap}',
      '#watch-root .gw-exit{background:var(--red-bg,#F6E2DC);color:var(--gw-red)}',
      '#watch-root .gw-warn{background:var(--amber-bg,#F5EBD6);color:var(--gw-amber)}',
      '#watch-root .gw-hold{background:var(--green-bg,#E6F0DC);color:var(--green,#4E9A2E)}',
      '#watch-root .gw-none{background:var(--grey-bg,#ECE8DF);color:var(--gw-muted)}',
      '#watch-root .gw-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:10px 0}',
      '#watch-root .gw-num{background:var(--bg,#F5F2EA);border-radius:10px;padding:10px}',
      '#watch-root .gw-num b{display:block;font-size:18px}',
      '#watch-root .gw-num span{color:var(--gw-muted);font-size:12px}',
      '#watch-root .gw-note{font-size:13px;line-height:1.45;margin:8px 0 0}',
      '#watch-root .gw-tag{display:inline-block;font-size:12px;border:1px solid var(--line,#E2DDD0);border-radius:999px;padding:1px 8px;color:var(--gw-muted)}',
      '#watch-root form{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}',
      '#watch-root input{flex:1 1 220px;min-width:0;font:inherit;font-size:14px;padding:9px 10px;border:1px solid var(--line,#E2DDD0);border-radius:10px;background:var(--bg,#F5F2EA);color:inherit}',
      '#watch-root input.gw-usd{flex:0 1 110px}',
      '#watch-root .gw-btn{font:inherit;font-size:14px;font-weight:600;border:0;border-radius:10px;padding:9px 14px;background:var(--green,#4E9A2E);color:#fff;text-decoration:none;cursor:pointer}',
      '#watch-root a{color:var(--green,#4E9A2E)}',
      '#watch-root .gw-foot{color:var(--gw-muted);font-size:12px;text-align:center;margin:8px 0 20px}',
      '@media (max-width:560px){#watch-root .gw-grid{grid-template-columns:1fr 1fr}}'
    ].join('\n');
    document.head.appendChild(s);
  }

  function headerHtml(w) {
    var last = w.updatedAt || w.exportedAt;
    return '<div class="gw-card"><h2>Guardian Watch</h2>' +
      '<p class="gw-sub">Guards the tokens you hold and tells you to get out before the rug. Checked every 15 minutes; alerts go to your own Telegram bot.</p>' +
      '<p class="gw-meta">Rules ' + esc(w.rulesVersion || '—') + ' · last check ' + esc(when(last)) +
      ' · log ' + (w.chainOk ? 'intact' : '<b>chain broken</b>') + '</p></div>';
  }

  function handoffHtml(w) {
    var bot = BOT_RE.test(String(w.botUsername || '')) ? w.botUsername : null;
    var body = '<div class="gw-card"><h3>Watch a token you bought</h3>';
    if (!bot) {
      body += '<p class="gw-note">Connect your own Telegram bot (free, about 2 minutes: see docs/guardian-watch.md), then send it <code>/watch &lt;token&gt; [usd]</code>. Your list stays private: it never shows on this page.</p></div>';
      return body;
    }
    body += '<p class="gw-note">Paste the token you bought. The link opens your bot, which adds it to your private watch list. Only the bot owner\'s chat is obeyed.</p>' +
      '<form data-gw="handoff" autocomplete="off"><input name="mint" placeholder="Token address" spellcheck="false">' +
      '<input class="gw-usd" name="usd" inputmode="decimal" placeholder="Size $ (100)">' +
      '<button class="gw-btn" type="submit">Open in Telegram</button></form>' +
      '<p class="gw-meta" data-gw="handoff-msg"></p></div>';
    return body;
  }

  function targetHtml(t) {
    var sig = (t.signals || []).map(function (s) {
      return '<li>' + esc(s.detail || s.code) + '</li>';
    }).join('');
    var meta = [];
    meta.push('since flag ' + pct(t.changeSinceFlagPct));
    meta.push('liquidity ' + usd(t.liquidityUsd));
    if (t.exitQuote && typeof t.exitQuote.receiveUsd === 'number') {
      meta.push('exit now: ' + usd(t.exitQuote.receiveUsd) + ' for ' + usd(t.exitQuote.amountUsd) +
        (typeof t.exitQuote.priceImpactPct === 'number' ? ' (impact ' + t.exitQuote.priceImpactPct.toFixed(1) + '%)' : '') + ', Jupiter quote only');
    }
    meta.push('checked ' + when(t.lastCheckAt));
    var not = (t.notChecked || []).length ? '<div class="gw-meta">Not checked: ' + esc(t.notChecked.join(', ')) + '</div>' : '';
    return '<div class="gw-row">' + badge(t.level) + '<div class="gw-main">' +
      '<div class="gw-sym">' + esc(t.symbol || short(t.mint, 4)) + ' <span class="gw-tag">' + esc(t.flag && t.flag.preset ? t.flag.preset : 'radar') + '</span></div>' +
      '<div class="gw-meta">' + esc(meta.join(' · ')) + '</div>' + not +
      (sig ? '<ul class="gw-sig">' + sig + '</ul>' : '') + '</div></div>';
  }

  function bagHtml(w) {
    var ts = w.targets || [];
    var body = '<div class="gw-card"><h3>Demo bag</h3><p class="gw-sub">The newest tokens the radar flagged, watched as if you held them.</p>';
    if (!ts.length) return body + '<p class="gw-note">Nothing in the bag yet. The radar adds flagged tokens as they come.</p></div>';
    return body + ts.map(targetHtml).join('') + '</div>';
  }

  function alertsHtml(w) {
    var as = (w.alerts || []).slice(0, 8);
    if (!as.length) return '';
    return '<div class="gw-card"><h3>Recent alerts</h3>' + as.map(function (a) {
      var why = (a.signals || []).map(function (s) { return s.detail || s.code; }).join('; ');
      return '<div class="gw-row">' + badge(a.level) + '<div class="gw-main"><div class="gw-sym">' + esc(a.symbol || short(a.mint, 4)) + '</div>' +
        '<div class="gw-meta">' + esc(when(a.ts) + (why ? ' · ' + why : '')) + '</div></div></div>';
    }).join('') + '</div>';
  }

  function replayHtml(w) {
    var r = w.replay;
    if (!r || !r.cadences) {
      return '<div class="gw-card"><h3>Does it work?</h3><p class="gw-note">The replay on past radar flags has not run yet.</p></div>';
    }
    var c15 = r.cadences['15'];
    var c1 = r.cadences['1'];
    if (!c15) return '';
    var t = c15.rugTiming || {};
    var fast = (t.within5 || 0) + (t.within15 || 0);
    var out = '<div class="gw-card"><h3>Does it work? <span class="gw-tag">' + esc(c15.status === 'reportable' ? 'enough data' : 'too early to call') + '</span></h3>' +
      '<p class="gw-sub">Replay of the locked ' + esc(r.rulesVersion) + ' price rules on ' + esc(c15.judged) + ' tokens the radar flagged, $100 each, fees and price impact included.</p>' +
      '<div class="gw-grid">' +
      '<div class="gw-num"><b>' + esc(c15.priceRugs) + '</b><span>rugs (price fell 80%)</span></div>' +
      '<div class="gw-num"><b>' + esc(fast) + '</b><span>of them within 15 min of the flag</span></div>' +
      '<div class="gw-num"><b>' + esc(t.within5 || 0) + '</b><span>within 5 min</span></div></div>';
    out += '<p class="gw-note"><b>Every 15 min:</b> caught ' + esc(rate(c15.caught)) + ' of the rugs it could reach; false alarms ' + esc(rate(c15.falseAlarm)) + '.</p>';
    if (c1) out += '<p class="gw-note"><b>Every 1 min:</b> caught ' + esc(rate(c1.caught)) + '; false alarms ' + esc(rate(c1.falseAlarm)) + '.</p>';
    var best = c1 || c15;
    var ret = best.returns || {};
    if (ret.watch && ret.hold) {
      var size = (ret.hold.n || 0) * 100;
      out += '<div class="gw-grid">' +
        '<div class="gw-num"><b>' + usd(ret.watch.totalUsd) + '</b><span>sell on Watch EXIT (' + esc(best.cadenceMin) + ' min)</span></div>' +
        '<div class="gw-num"><b>' + usd(ret.hold.totalUsd) + '</b><span>hold 24 h</span></div>' +
        '<div class="gw-num"><b>' + usd(ret.stopLoss ? ret.stopLoss.totalUsd : null) + '</b><span>plain −30% stop</span></div></div>' +
        '<p class="gw-meta">Back from ' + usd(size) + ' put in across ' + esc(ret.hold.n) + ' tokens.</p>';
    }
    out += '<p class="gw-note">What this means: most rugs on flagged tokens happen minutes after the flag, before any watcher can react, so the first defence is the entry rule. Watch covers the slower ones, and its live liquidity, developer and whale signals are not in this price-only replay.</p>' +
      '<p class="gw-meta">Rules locked before testing: sha256 ' + esc(short(r.rulesHash, 8)) + ' (memo on Solana devnet). Source: ' + esc(r.source || 'CoinGecko onchain OHLCV') + '.</p></div>';
    return out;
  }

  function proofHtml(w) {
    var a = (w.anchors || [])[0];
    var tx = a && /^[1-9A-HJ-NP-Za-km-z]{60,100}$/.test(String(a.memoTx || '')) ? a.memoTx : null;
    return '<div class="gw-card"><h3>Proof</h3><p class="gw-note">Every check is a row in a hash-chained log (' + esc(w.logRows || 0) + ' rows, tip ' + esc(short(w.tip, 6) || '—') + '). ' +
      (tx ? 'The tip is anchored on Solana devnet: <a href="https://explorer.solana.com/tx/' + esc(tx) + '?cluster=devnet" target="_blank" rel="noopener">latest anchor, ' + esc(when(a.anchoredAt)) + '</a>.' : 'The tip is anchored on Solana devnet every hour once the log has rows.') +
      '</p></div>';
  }

  function render(w) {
    if (!w || typeof w !== 'object') {
      return '<div class="gw-card"><h2>Guardian Watch</h2><p class="gw-note">No watch data yet. It appears after the first collector run.</p></div>';
    }
    return headerHtml(w) + handoffHtml(w) + bagHtml(w) + alertsHtml(w) + replayHtml(w) + proofHtml(w) +
      '<p class="gw-foot">A screening signal, not a guarantee · quote only, nothing is traded · Data by CoinGecko API</p>';
  }

  function wire(rootEl, w) {
    var form = rootEl.querySelector('form[data-gw="handoff"]');
    if (!form) return;
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var mint = String(form.elements.mint.value || '').trim();
      var usdIn = String(form.elements.usd.value || '').trim().replace(/^\$/, '');
      var link = handoffLink(w.botUsername, mint, usdIn);
      var msg = rootEl.querySelector('[data-gw="handoff-msg"]');
      if (!link) {
        if (msg) msg.textContent = 'That does not look like a Solana token address.';
        return;
      }
      if (msg) msg.textContent = '';
      root.open(link, '_blank', 'noopener');
    });
  }

  function mount(rootEl, get) {
    if (!rootEl) return Promise.resolve();
    css();
    rootEl.innerHTML = '<div class="gw-card"><p class="gw-sub">Loading Guardian Watch…</p></div>';
    var load = typeof get === 'function'
      ? Promise.resolve().then(function () { return get('watch'); })
      : fetch('snapshot/watch.json', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; });
    return load.then(function (w) {
      rootEl.innerHTML = render(w);
      if (w) wire(rootEl, w);
    }, function () {
      rootEl.innerHTML = render(null);
    });
  }

  var api = { mount: mount, render: render, handoffLink: handoffLink, esc: esc };
  root.GuardianWallet = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
