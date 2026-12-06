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
    return r.k + ' of ' + r.n + ' (' + r.pct + '%, real rate likely ' + Math.round(r.lo) + '–' + Math.round(r.hi) + '%)';
  }

  var LEVEL = {
    EXIT: { cls: 'gw-exit', label: 'Get out' },
    WARN: { cls: 'gw-warn', label: 'Careful' },
    HOLD: { cls: 'gw-hold', label: 'OK to hold' },
    NO_DATA: { cls: 'gw-none', label: 'No data' },
    RUGGED: { cls: 'gw-exit', label: 'Rugged' }
  };
  var RUG_DROP_PCT = -80; // the locked RUG line: price down 80% or more

  /**
   * What the demo bag shows for one target. The w1 level is kept as
   * the engine wrote it; a token already 80%+ down since its flag is
   * shown as Rugged, never as Hold, with when Watch started on it.
   */
  function bagState(t) {
    var ch = t && typeof t.changeSinceFlagPct === 'number' ? t.changeSinceFlagPct : null;
    if (ch !== null && ch <= RUG_DROP_PCT) {
      var late = t.addedAt && t.flag && t.flag.ts && String(t.addedAt) > String(t.flag.ts);
      return { level: 'RUGGED', note: 'Price is ' + Math.round(-ch) + '% down since Guardian flagged it' + (late ? '; Watch only started on it at ' + when(t.addedAt) + ', after most of the fall' : '') + '.' };
    }
    return { level: t ? t.level : 'NO_DATA', note: '' };
  }
  function badge(level) {
    var l = LEVEL[level] || LEVEL.NO_DATA;
    return '<span class="gw-badge ' + l.cls + '">' + l.label + '</span>';
  }

  function css() {
    if (typeof document === 'undefined' || document.getElementById('gw-style')) return;
    var s = document.createElement('style');
    s.id = 'gw-style';
    s.textContent = [
      '.gwr{--gw-muted:var(--muted,var(--ink3,#8A877D));--gw-red:var(--red,#B4452F);--gw-amber:var(--amber,#A8741A);font-family:var(--sans,system-ui,sans-serif);color:var(--ink,#2A2925)}',
      '.gwr .gw-card{background:var(--panel,#FBF9F4);border:1px solid var(--line,#E2DDD0);border-radius:12px;padding:16px;margin:0 0 14px}',
      '.gwr h2{font-family:var(--sans,system-ui,sans-serif);font-weight:700;font-size:20px;margin:0 0 4px}',
      '.gwr h3{font-size:15px;margin:0 0 10px}',
      '.gwr .gw-sub{color:var(--gw-muted);font-size:13px;margin:0}',
      '.gwr .gw-row{display:flex;gap:10px;align-items:flex-start;padding:10px 0;border-top:1px solid var(--line,#E2DDD0)}',
      '.gwr .gw-row:first-of-type{border-top:0}',
      '.gwr .gw-main{flex:1;min-width:0}',
      '.gwr .gw-sym{font-weight:600;overflow-wrap:anywhere}',
      '.gwr .gw-meta{color:var(--gw-muted);font-size:12px;margin-top:2px;overflow-wrap:anywhere}',
      '.gwr .gw-sig{font-size:13px;margin:4px 0 0;padding-left:16px}',
      '.gwr .gw-badge{display:inline-block;font-size:12px;font-weight:600;border-radius:999px;padding:2px 9px;white-space:nowrap}',
      '.gwr .gw-exit{background:var(--red-bg,#F6E2DC);color:var(--gw-red)}',
      '.gwr .gw-warn{background:var(--amber-bg,#F5EBD6);color:var(--gw-amber)}',
      '.gwr .gw-hold{background:var(--green-bg,#E6F0DC);color:var(--green,#4E9A2E)}',
      '.gwr .gw-none{background:var(--grey-bg,#ECE8DF);color:var(--gw-muted)}',
      '.gwr .gw-tp{background:var(--blue-bg,#E1ECF4);color:var(--blue,#2F6690)}',
      '.gwr .gw-why{font:inherit;font-size:12px;font-weight:600;border:1px solid var(--line,#E2DDD0);background:transparent;color:inherit;border-radius:999px;padding:2px 10px;cursor:pointer;margin-left:6px}',
      '.gwr .gw-plain{align-items:center}',
      '.gwr button.gw-plain{width:100%;font:inherit;color:inherit;text-align:left;background:transparent;border:0;border-bottom:1px solid var(--line,#E2DDD0);cursor:pointer;min-height:44px}',
      '.gwr .gw-av{position:relative;flex:none;width:36px;height:36px;border-radius:50%;background:var(--card2,#1C2622);display:grid;place-items:center;font-size:12px;font-weight:700;overflow:hidden}',
      '.gwr .gw-av img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}',
      '.gwr .gw-val{text-align:right;font-family:var(--mono,ui-monospace,monospace)}',
      '.gwr .gw-src{color:var(--gw-muted);font-size:11px}',
      '.gwr .gw-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:10px 0}',
      '.gwr .gw-num{background:var(--bg,#F5F2EA);border-radius:10px;padding:10px}',
      '.gwr .gw-num b{display:block;font-size:18px}',
      '.gwr .gw-num span{color:var(--gw-muted);font-size:12px}',
      '.gwr .gw-note{font-size:13px;line-height:1.45;margin:8px 0 0}',
      '.gwr .gw-tag{display:inline-block;font-size:12px;border:1px solid var(--line,#E2DDD0);border-radius:999px;padding:1px 8px;color:var(--gw-muted)}',
      '.gwr form{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}',
      '.gwr input{flex:1 1 220px;min-width:0;font:inherit;font-size:14px;padding:9px 10px;border:1px solid var(--line,#E2DDD0);border-radius:10px;background:var(--bg,#F5F2EA);color:inherit}',
      '.gwr input.gw-usd{flex:0 1 110px}',
      '.gwr .gw-btn{font:inherit;font-size:14px;font-weight:600;border:0;border-radius:10px;padding:9px 14px;background:var(--green,#4E9A2E);color:#fff;text-decoration:none;cursor:pointer}',
      '.gwr a{color:var(--green,#4E9A2E)}',
      '.gwr .mw-addr{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:4px 0 12px}',
      '.gwr .mw-addr .mono{font-size:16px;font-weight:700}',
      '.gwr .mw-by{color:var(--gw-muted);font-size:12px}',
      '.gwr .mw-addr .gw-why:last-child{margin-left:auto}',
      '.gwr .mw-cash{display:grid;grid-template-columns:1fr 1fr;gap:8px;align-items:end}',
      '.gwr .mw-cash small{display:block;color:var(--gw-muted);font-size:12px}',
      '.gwr .mw-cash b{font-size:18px}',
      '.gwr .mw-cash .gw-btn{grid-column:1/-1;min-height:44px;margin-top:6px}',
      '.gwr .mw-btns{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}',
      '.gwr .mw-btns .gw-btn{flex:1 1 140px;min-height:44px;text-align:center;display:inline-flex;align-items:center;justify-content:center;color:#0D1311}',
      '.gwr .gw-btn{color:#0D1311}',
      '.gwr .gw-why{min-height:32px}',
      '.gwr .gw-foot{color:var(--gw-muted);font-size:12px;text-align:center;margin:8px 0 20px}',
      '@media (max-width:560px){.gwr .gw-grid{grid-template-columns:1fr 1fr}}',
      '#gw-toasts{position:fixed;top:calc(8px + env(safe-area-inset-top,0px));left:50%;transform:translateX(-50%);z-index:9999;width:min(420px,calc(100vw - 32px));pointer-events:none;font-family:var(--sans,system-ui,sans-serif)}',
      '#gw-toasts .gw-toast{pointer-events:auto;display:flex;align-items:center;gap:8px;background:var(--panel,#FBF9F4);color:var(--ink,#2A2925);border:1px solid var(--line,#E2DDD0);border-left:4px solid var(--amber,#A8741A);border-radius:10px;box-shadow:0 4px 14px rgba(42,41,37,.12);padding:6px 10px;font-size:13px;line-height:1.3;cursor:pointer;animation:gw-in .2s ease-out}',
      '#gw-toasts .gw-toast.gw-t-exit{border-left-color:var(--red,#B4452F)}',
      '#gw-toasts .gw-t-sym{font-weight:600;white-space:nowrap}',
      '#gw-toasts .gw-t-why{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted,var(--ink3,#6F6C63))}',
      '#gw-toasts .gw-badge{display:inline-block;font-size:11px;font-weight:600;border-radius:999px;padding:1px 7px;white-space:nowrap}',
      '#gw-toasts .gw-exit{background:var(--red-bg,#F6E2DC);color:var(--red,#B4452F)}',
      '#gw-toasts .gw-warn{background:var(--amber-bg,#F5EBD6);color:var(--amber,#A8741A)}',
      '@keyframes gw-in{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:none}}',
      '@media (prefers-reduced-motion:reduce){#gw-toasts .gw-toast{animation:none}}'
    ].join('\n');
    document.head.appendChild(s);
  }

  function headerHtml(w) {
    var last = w.updatedAt || w.exportedAt;
    return '<div class="gw-card"><h2>Guardian Watch</h2>' +
      '<p class="gw-sub">Watches the tokens you hold and tells you to get out before the rug. It looks every 15 minutes and can send alerts to your own Telegram bot.</p>' +
      '<p class="gw-meta" title="Rules ' + esc(w.rulesVersion || '—') + '">Last check ' + esc(when(last)) +
      ' · ' + (w.chainOk ? 'every check is saved and the record is intact' : '<b>the saved record does not check out</b>') + '</p></div>';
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

  /** Guardian's exit page: Jupiter's swap box with the token preset; the user signs. */
  function sellLink(mint) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(mint || ''))) return '';
    return '<div class="gw-meta"><a href="exit.html?mint=' + encodeURIComponent(mint) + '" target="_blank" rel="noopener">Sell on Jupiter ↗</a> you connect your wallet and sign, Guardian never trades for you</div>';
  }
  function targetHtml(t) {
    var sig = (t.signals || []).map(function (s) {
      return '<li>' + esc(s.detail || s.code) + '</li>';
    }).join('');
    var meta = [];
    meta.push(pct(t.changeSinceFlagPct) + ' since Guardian flagged it');
    meta.push(usd(t.liquidityUsd) + ' in the pool');
    if (t.exitQuote && typeof t.exitQuote.receiveUsd === 'number') {
      meta.push('selling ' + usd(t.exitQuote.amountUsd) + ' now gets about ' + usd(t.exitQuote.receiveUsd) + ' (test quote, nothing traded)');
    }
    meta.push('checked ' + when(t.lastCheckAt));
    var not = (t.notChecked || []).length ? '<div class="gw-meta">Couldn\'t check: ' + esc(t.notChecked.map(plainCheck).join(', ')) + '</div>' : '';
    var st = bagState(t);
    return '<div class="gw-row">' + badge(st.level) + '<div class="gw-main">' +
      '<div class="gw-sym">' + esc(t.symbol || short(t.mint, 4)) + ' <span class="gw-tag">' + esc(t.flag && t.flag.preset ? t.flag.preset.charAt(0).toUpperCase() + t.flag.preset.slice(1) : 'Radar') + '</span></div>' +
      '<div class="gw-meta">' + esc(meta.join(' · ')) + '</div>' + not +
      (st.note ? '<div class="gw-meta">' + esc(st.note) + '</div>' : '') + (st.level === 'EXIT' ? sellLink(t.mint) : '') +
      (sig ? '<ul class="gw-sig">' + sig + '</ul>' : '') + '</div></div>';
  }

  function bagHtml(w) {
    var ts = w.targets || [];
    var body = '<div class="gw-card"><h3>Practice list</h3><p class="gw-sub">The newest tokens the Radar picked, watched as if you held them. When one turns risky, an alert pops up on any Guardian screen. <a href="#" data-gw="preview">Show an alert</a></p>';
    if (!ts.length) return body + '<p class="gw-note">Nothing here yet. Tokens appear as the Radar picks them.</p></div>';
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
      return '<div class="gw-card"><h3>Does it work?</h3><p class="gw-note">The test on past Radar picks has not run yet.</p></div>';
    }
    var c15 = r.cadences['15'];
    var c1 = r.cadences['1'];
    if (!c15) return '';
    var t = c15.rugTiming || {};
    var fast = (t.within5 || 0) + (t.within15 || 0);
    var out = '<div class="gw-card"><h3>Does it work? <span class="gw-tag">' + esc(c15.status === 'reportable' ? 'enough data' : 'too early to call') + '</span></h3>' +
      '<p class="gw-sub" title="Rules ' + esc(r.rulesVersion) + '">We replayed Watch\'s price alarm on ' + esc(c15.judged) + ' past Radar picks, as if $100 went into each, fees included.</p>' +
      '<div class="gw-grid">' +
      '<div class="gw-num"><b>' + esc(c15.priceRugs) + '</b><span>crashed (price fell 80% or more)</span></div>' +
      '<div class="gw-num"><b>' + esc(fast) + '</b><span>of those crashed within 15 min of the pick</span></div>' +
      '<div class="gw-num"><b>' + esc(t.within5 || 0) + '</b><span>within 5 min</span></div></div>';
    out += '<p class="gw-note"><b>Looking every 15 min:</b> warned in time for ' + esc(rate(c15.caught)) + ' of the crashes it could reach. False alarms: ' + esc(rate(c15.falseAlarm)) + '.</p>';
    if (c1) out += '<p class="gw-note"><b>Looking every minute:</b> warned in time for ' + esc(rate(c1.caught)) + '. False alarms: ' + esc(rate(c1.falseAlarm)) + '.</p>';
    var best = c1 || c15;
    var ret = best.returns || {};
    if (ret.watch && ret.hold) {
      var size = (ret.hold.n || 0) * 100;
      out += '<div class="gw-grid">' +
        '<div class="gw-num"><b>' + usd(ret.watch.totalUsd) + '</b><span>back if you sold when Watch said get out</span></div>' +
        '<div class="gw-num"><b>' + usd(ret.hold.totalUsd) + '</b><span>back if you held for a day</span></div>' +
        '<div class="gw-num"><b>' + usd(ret.stopLoss ? ret.stopLoss.totalUsd : null) + '</b><span>back with a simple sell-at-−30% rule</span></div></div>' +
        '<p class="gw-meta">Out of ' + usd(size) + ' put in across ' + esc(ret.hold.n) + ' tokens (Watch looking every ' + esc(best.cadenceMin) + ' min).</p>';
    }
    out += '<p class="gw-note">What this means: most crashes happen minutes after a pick, faster than any alarm, so the real protection is not buying them. Watch catches the slower ones. This test uses price only; Watch\'s pool, developer and big-holder alarms are not in it.</p>' +
      '<p class="gw-meta">The rules were locked on Solana devnet before the test (fingerprint ' + esc(short(r.rulesHash, 8)) + '). Prices: CoinGecko candles.</p></div>';
    return out;
  }

  function proofHtml(w) {
    var a = (w.anchors || [])[0];
    var tx = a && /^[1-9A-HJ-NP-Za-km-z]{60,100}$/.test(String(a.memoTx || '')) ? a.memoTx : null;
    return '<div class="gw-card"><h3>Proof</h3><p class="gw-note">Every check is saved in a log where each row seals the one before, so old rows cannot be changed quietly (' + esc(w.logRows || 0) + ' rows so far). ' +
      (tx ? 'The latest seal is stamped on Solana devnet: <a href="https://explorer.solana.com/tx/' + esc(tx) + '?cluster=devnet" target="_blank" rel="noopener">see the receipt, ' + esc(when(a.anchoredAt)) + '</a>.' : 'The latest seal is stamped on Solana devnet every hour once the log has rows.') +
      '</p></div>';
  }

  /* ---------- Pop-up alerts (in-app toast, works in Snapshot mode) ---------- */

  var LAST_KEY = 'gw-last-alert-ts';
  var DEMO_KEY = 'gw-demo-shown';
  // Browser storage, with an in-memory stand-in when it is blocked (private mode, tests).
  var memStore = {};
  function store(kind, key, val) {
    var k = kind + ':' + key;
    try {
      var st = kind === 'session' ? root.sessionStorage : root.localStorage;
      if (val === undefined) { var got = st.getItem(key); return got === null && k in memStore ? memStore[k] : got; }
      st.setItem(key, val);
      return null;
    } catch (e) {
      if (val === undefined) return k in memStore ? memStore[k] : null;
      memStore[k] = val;
    }
    return null;
  }

  function quoteLine(q) {
    if (!q || typeof q.receiveUsd !== 'number') return null;
    return 'Selling ' + usd(q.amountUsd) + ' now would get about ' + usd(q.receiveUsd) +
      (typeof q.priceImpactPct === 'number' ? ' (your sale would move the price ' + q.priceImpactPct.toFixed(1) + '%)' : '') +
      '. Test quote from Jupiter at ' + when(q.quotedAt) + '; nothing is traded.';
  }

  /** A logged alert row as a toast. */
  function toastFromAlert(a, nowMs) {
    var sig = (a.signals || []);
    var exits = sig.filter(function (x) { return x.level === 'exit'; });
    var main = (exits[0] || sig[0] || {});
    var age = nowMs - new Date(a.ts).getTime();
    return {
      key: 'a:' + a.ts + ':' + a.mint,
      level: a.level === 'EXIT' ? 'EXIT' : 'WARN',
      symbol: a.symbol || short(a.mint, 4),
      why: main.detail || main.code || 'Risk went up',
      more: sig.length > 1 ? '+' + (sig.length - 1) + ' more reason' + (sig.length > 2 ? 's' : '') : '',
      quote: quoteLine(a.exitQuote),
      label: isFinite(age) && age >= 0 && age < 30 * 60000 ? 'Live alert · ' + when(a.ts) : 'Logged alert · ' + when(a.ts)
    };
  }

  /** A real caught rug from the replay, for when no live alert exists yet. */
  function toastFromReplay(w) {
    var r = w && w.replay && w.replay.cadences;
    if (!r) return null;
    var cads = [r['15'], r['1']];
    for (var c = 0; c < cads.length; c++) {
      var rows = (cads[c] && cads[c].rows) || [];
      for (var i = 0; i < rows.length; i++) {
        var x = rows[i];
        if (x.priceRug && x.exitBeforeRug && typeof x.exitAtMin === 'number' && typeof x.rugAtMin === 'number') {
          return {
            key: 'r:' + x.mint + ':' + x.flagTs,
            level: 'EXIT',
            symbol: x.symbol || short(x.mint, 4),
            why: 'Watch said get out ' + x.exitAtMin + ' min after the Radar picked it, ' + (x.rugAtMin - x.exitAtMin) + ' min before the price fell 80%.',
            more: '',
            quote: null,
            label: 'Replay of past data (Watch looking every ' + cads[c].cadenceMin + ' min)'
          };
        }
      }
    }
    return null;
  }

  var LIVE_MS = 30 * 60000;

  /** New EXIT/WARN alerts since `lastSeen` (ISO), newest first, at most 3. */
  function newAlerts(w, lastSeen) {
    var as = (w && w.alerts) || [];
    return as.filter(function (a) {
      return (a.level === 'EXIT' || a.level === 'WARN') && (!lastSeen || String(a.ts) > String(lastSeen));
    }).slice(0, 3);
  }

  /**
   * What to pop up for one load of watch.json. Pure, for tests.
   * Only a LIVE alert (under 30 min old) that is new since `lastSeen`
   * pops up, and at most one, so a first visit never opens on a stack
   * of old alerts covering the screen. Logged alerts stay in Recent
   * alerts on the Wallet tab, and "Show an alert" previews one on demand.
   * `demoShown` is kept for callers; it no longer adds a pop-up.
   */
  function planToasts(w, lastSeen, demoShown, nowMs) {
    var live = newAlerts(w, lastSeen).filter(function (a) {
      var age = nowMs - new Date(a.ts).getTime();
      return isFinite(age) && age >= 0 && age < LIVE_MS;
    });
    return live.slice(0, 1).map(function (a) { return toastFromAlert(a, nowMs); });
  }

  /** Put a small count on the Wallet tab when alerts were logged in the last 24h. */
  function markWalletTab(n) {
    var doc = root.document;
    if (!doc || !doc.querySelectorAll) return;
    var tabs = doc.querySelectorAll('[data-v="wallet"]');
    for (var i = 0; i < tabs.length; i++) {
      var b = tabs[i].querySelector('.gw-tab-badge');
      if (!n) { if (b) b.remove(); continue; }
      if (!b) { b = doc.createElement('span'); b.className = 'gw-tab-badge'; tabs[i].appendChild(b); }
      b.textContent = n > 9 ? '9+' : String(n);
      b.setAttribute('aria-label', n + ' alert' + (n === 1 ? '' : 's') + ' in the last 24 hours');
    }
  }

  /** Alerts logged in the last 24h, for the Wallet tab's badge. Pure. */
  function recentAlertCount(w, nowMs) {
    return ((w && w.alerts) || []).filter(function (a) {
      var age = nowMs - new Date(a.ts).getTime();
      return (a.level === 'EXIT' || a.level === 'WARN') && isFinite(age) && age >= 0 && age < 24 * 3600000;
    }).length;
  }

  /** One small line: verdict word, token, short reason. Tap opens the Wallet. */
  function toastHtml(t) {
    var lvl = LEVEL[t.level] || LEVEL.WARN;
    return '<span class="gw-badge ' + lvl.cls + '">' + lvl.label + '</span>' +
      '<span class="gw-t-sym">' + esc(t.symbol) + '</span>' +
      '<span class="gw-t-why">' + esc(t.why) + '</span>';
  }

  var shownKeys = {};
  /** The one pop-up to show from a list: a Get out before a Careful. */
  function worst(list) {
    list = list || [];
    for (var i = 0; i < list.length; i++) if (list[i].level === 'EXIT') return list[i];
    return list[0] || null;
  }
  var TOAST_MS = 4000;
  /** Small, brief, one at a time, at the top edge; never covers the chat box or the bottom menu. */
  function showToast(t) {
    if (typeof document === 'undefined' || !t || shownKeys[t.key]) return;
    shownKeys[t.key] = true;
    css();
    var box = document.getElementById('gw-toasts');
    if (!box) {
      box = document.createElement('div');
      box.id = 'gw-toasts';
      box.setAttribute('role', 'status');
      box.setAttribute('aria-live', 'polite');
      document.body.appendChild(box);
    }
    while (box.firstChild) box.removeChild(box.firstChild);
    var el = document.createElement('div');
    el.className = 'gw-toast' + (t.level === 'EXIT' ? ' gw-t-exit' : '');
    el.innerHTML = toastHtml(t);
    el.title = t.label || '';
    var timer = setTimeout(close, TOAST_MS);
    function close() { clearTimeout(timer); if (el.parentNode) el.parentNode.removeChild(el); }
    el.addEventListener('click', function () { root.location.hash = '#wallet'; close(); });
    box.appendChild(el);
  }


  var poller = { get: null, timer: null, started: false, last: null };
  /* ---------- Your list: tokens added from Radar's Watch button ---------- */
  // Kept in this browser only (never sent anywhere). Checked from
  // Guardian's own radar data (refreshed every 15 min by the collector):
  // the w1 price and liquidity rules, nothing else. All seven signals,
  // around the clock, need the hand-over to your Telegram bot.

  // The list itself is shared with the Radar's Watch button:
  // localStorage 'guardian.watch.v1' = [{ mint, pool, symbol, preset,
  // entryPrice, sizeUsd, addedAt }], max 20. Price history and the last
  // level per token are this file's own ('gw-watch-hist').
  var LIST_KEY = 'guardian.watch.v1';
  var HIST_KEY = 'gw-watch-hist';
  var MAX_MINE = 20;
  var HIST_MS = 6 * 3600000;
  var DEFAULT_RULES = {
    priceCrash: { warn15mPct: -15, exit5mPct: -25, exit1hPct: -45 },
    liquidityPulled: { warnRatio: 0.85, exitRatio: 0.7, lookbackHours: 6 }
  };

  function readList() {
    var a = null;
    try { a = JSON.parse(store('local', LIST_KEY) || '[]'); } catch (e) { a = []; }
    if (!Array.isArray(a)) a = [];
    var seen = {};
    return a.filter(function (x) {
      if (!x || !MINT_RE.test(String(x.mint || '')) || seen[x.mint]) return false;
      seen[x.mint] = true;
      return true;
    }).slice(0, MAX_MINE);
  }
  function writeList(a) { store('local', LIST_KEY, JSON.stringify(a.slice(0, MAX_MINE))); }

  function mineLoad() {
    var h = null;
    try { h = JSON.parse(store('local', HIST_KEY) || 'null'); } catch (e) { h = null; }
    if (!h || typeof h !== 'object') h = {};
    var m = { hist: h.hist || {}, level: h.level || {}, first: h.first || {}, win: h.win || {} };
    m.tokens = readList().map(function (x) {
      var size = Number(x.sizeUsd);
      var entry = typeof x.entryPrice === 'number' && isFinite(x.entryPrice) && x.entryPrice > 0 ? x.entryPrice : null;
      return {
        mint: x.mint,
        symbol: x.symbol ? String(x.symbol).slice(0, 32) : null,
        preset: x.preset ? String(x.preset).slice(0, 16) : null,
        addedAt: x.addedAt || null,
        addedPrice: entry !== null ? entry : (m.first[x.mint] || null),
        sizeUsd: isFinite(size) && size > 0 && size < 1e7 ? size : 100
      };
    });
    return m;
  }
  function mineSave(m) {
    var keep = {};
    m.tokens.forEach(function (t) { keep[t.mint] = true; });
    ['hist', 'level', 'first', 'win'].forEach(function (k) { for (var x in m[k]) if (!keep[x]) delete m[k][x]; });
    store('local', HIST_KEY, JSON.stringify({ hist: m.hist, level: m.level, first: m.first, win: m.win }));
  }

  /** Radar's Watch button: item = { mint, pool, symbol, preset, entryPrice, sizeUsd, addedAt }. */
  function add(item) {
    item = item || {};
    var mint = String(item.mint || '').trim();
    if (!MINT_RE.test(mint)) return { ok: false, reason: 'not a Solana token address' };
    var list = readList();
    if (!list.some(function (x) { return x.mint === mint; })) {
      if (list.length >= MAX_MINE) return { ok: false, reason: 'Your list is full (' + MAX_MINE + ' tokens). Remove one first.' };
      var entry = typeof item.entryPrice === 'number' && isFinite(item.entryPrice) && item.entryPrice > 0 ? item.entryPrice : null;
      list.unshift({
        mint: mint,
        pool: item.pool ? String(item.pool).slice(0, 64) : null,
        symbol: item.symbol ? String(item.symbol).slice(0, 32) : null,
        preset: item.preset ? String(item.preset).slice(0, 16) : null,
        entryPrice: entry,
        sizeUsd: typeof item.sizeUsd === 'number' && item.sizeUsd > 0 ? item.sizeUsd : null,
        addedAt: item.addedAt || new Date().toISOString()
      });
      writeList(list);
      if (poller.started) setTimeout(checkAlerts, 0);
    }
    var tok = mineLoad().tokens.filter(function (t) { return t.mint === mint; })[0];
    return { ok: true, count: readList().length, telegramLink: handoffLink(poller.last && poller.last.botUsername, mint, tok ? tok.sizeUsd : null) };
  }
  function remove(mint) {
    var list = readList().filter(function (x) { return x.mint !== mint; });
    writeList(list);
    mineSave(mineLoad());
    return list.length;
  }
  function watchToken(mint, meta) {
    meta = meta || {};
    return add({ mint: mint, symbol: meta.symbol, entryPrice: meta.priceUsd, sizeUsd: meta.sizeUsd, pool: meta.pool, preset: meta.preset });
  }
  function isWatched(mint) { return readList().some(function (x) { return x.mint === mint; }); }
  function myTokens() { return readList(); }

  function num(x) { return typeof x === 'number' && isFinite(x) ? x : (typeof x === 'string' && x !== '' && isFinite(Number(x)) ? Number(x) : null); }
  /** The radar's own 5-min and 1-hour price change for a token, in %, when it has them. */
  function radarWindows(r) {
    if (!r) return null;
    var mk = r.market || {};
    var pc = r.priceChange || r.priceChangePct || r.price_change_percentage || r.changes || {};
    var m5 = num(mk.chg5m); if (m5 === null) m5 = num(pc.m5); if (m5 === null) m5 = num(r.change5mPct); if (m5 === null) m5 = num(r.priceChange5m); if (m5 === null) m5 = num(r.change5m);
    var h1 = num(mk.chg1h); if (h1 === null) h1 = num(pc.h1); if (h1 === null) h1 = num(r.change1hPct); if (h1 === null) h1 = num(r.priceChange1h); if (h1 === null) h1 = num(r.change1h);
    return m5 === null && h1 === null ? null : { m5: m5, h1: h1 };
  }

  /** Closest point at least `minAgo` and at most `maxAgo` ms before `now`. */
  function pointAgo(hist, now, minAgo, maxAgo) {
    var best = null;
    for (var i = hist.length - 1; i >= 0; i--) {
      var age = now - hist[i][0];
      if (age >= minAgo && age <= maxAgo) { best = hist[i]; break; }
    }
    return best;
  }

  /**
   * The w1 price and liquidity rules on a token's price history
   * ([[ms, priceUsd, liquidityUsd]] oldest first). Pure, for tests.
   * The 5-minute crash rule needs minute data, which the 15-min radar
   * snapshot does not have, so it is listed as not checked.
   */
  function evalMine(hist, rules, win) {
    rules = rules || DEFAULT_RULES;
    var pc = rules.priceCrash || DEFAULT_RULES.priceCrash;
    var lp = rules.liquidityPulled || DEFAULT_RULES.liquidityPulled;
    var out = { level: 'NO_DATA', signals: [], notChecked: ['5-min crash', 'developer', 'top holders', 'sell pressure', 'safety flip', 'holders'] };
    if (!hist || !hist.length) return out;
    var now = hist[hist.length - 1];
    if (!(now[1] > 0)) return out;
    var t = now[0];
    // One price signal at most, as in the collector's rules: the 1-hour EXIT first, else the 15-min WARN.
    var p15 = pointAgo(hist, t, 12 * 60000, 30 * 60000);
    var p1h = pointAgo(hist, t, 45 * 60000, 90 * 60000);
    var c1h = p1h && p1h[1] > 0 ? (now[1] / p1h[1] - 1) * 100 : null;
    var c15 = p15 && p15[1] > 0 ? (now[1] / p15[1] - 1) * 100 : null;
    // The radar's own 5-min and 1-hour windows, when the snapshot carries them, are exact; prefer them.
    var c5 = win && typeof win.m5 === 'number' ? win.m5 : null;
    if (win && typeof win.h1 === 'number') c1h = win.h1;
    if (c5 !== null) out.notChecked = out.notChecked.filter(function (x) { return x !== '5-min crash'; });
    if (c5 !== null && c5 <= pc.exit5mPct) out.signals.push({ code: 'PRICE_CRASH', level: 'exit', detail: 'Price ' + pct(c5, 0) + ' in 5 min' });
    else if (c1h !== null && c1h <= pc.exit1hPct) out.signals.push({ code: 'PRICE_CRASH', level: 'exit', detail: 'Price ' + pct(c1h, 0) + ' in about 1 hour' });
    else if (c15 !== null && c15 <= pc.warn15mPct) out.signals.push({ code: 'PRICE_CRASH', level: 'warn', detail: 'Price ' + pct(c15, 0) + ' in about 15 min' });
    if (typeof now[2] === 'number' && now[2] > 0) {
      var peak = null;
      for (var i = 0; i < hist.length; i++) {
        var h = hist[i];
        if (t - h[0] <= (lp.lookbackHours || 6) * 3600000 && typeof h[2] === 'number' && h[1] > 0 && (!peak || h[2] > peak[2])) peak = h;
      }
      if (peak && peak !== now) {
        var ratio = (now[2] / peak[2]) / Math.sqrt(now[1] / peak[1]);
        var det = 'Liquidity fell to ' + Math.round(ratio * 100) + '% of its recent high, more than the price drop explains';
        if (ratio < lp.exitRatio) out.signals.push({ code: 'LIQUIDITY_PULLED', level: 'exit', detail: det });
        else if (ratio < lp.warnRatio) out.signals.push({ code: 'LIQUIDITY_PULLED', level: 'warn', detail: det });
      }
    } else {
      out.notChecked.unshift('liquidity');
    }
    var exits = out.signals.filter(function (x) { return x.level === 'exit'; }).length;
    var warns = out.signals.length - exits;
    out.level = exits || warns >= 2 ? 'EXIT' : warns ? 'WARN' : 'HOLD';
    return out;
  }

  function ms(iso) { var t = iso ? new Date(iso).getTime() : NaN; return isFinite(t) ? t : null; }

  /**
   * Freshest numbers for one token, in this order: the token page's pool
   * (pages[mint].pool, refreshed about every 10 min), the radar row and
   * its market windows, then the trending lists. Null = not checked.
   */
  function sourceFor(mint, radar, pages) {
    var pg = pages && pages.pages && pages.pages[mint] && pages.pages[mint].pool;
    if (pg && num(pg.priceUsd) > 0 && ms(pg.fetchedAt)) {
      var w = pg.windows || {};
      return {
        at: ms(pg.fetchedAt), price: num(pg.priceUsd), liq: num(pg.reserveUsd),
        win: { m5: w.m5 ? num(w.m5.priceChangePct) : null, h1: w.h1 ? num(w.h1.priceChangePct) : null },
        from: 'token page pool data'
      };
    }
    var at = ms(radar && (radar.generatedAt || radar.exportedAt));
    var list = (radar && (radar.tokens || radar.rows || radar.items)) || [];
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (r && r.mint === mint && num(r.priceUsd) > 0 && at) {
        return { at: at, price: num(r.priceUsd), liq: num(r.liquidityUsd), win: radarWindows(r), from: 'radar snapshot', symbol: r.symbol };
      }
    }
    var tr = (radar && radar.trending) || {};
    var keys = ['m5', 'h1', 'h6'];
    for (var k = 0; k < keys.length; k++) {
      var t = tr[keys[k]];
      var items = (t && t.items) || [];
      for (var j = 0; j < items.length; j++) {
        if (items[j] && items[j].mint === mint && num(items[j].priceUsd) > 0) {
          var tat = ms(t.fetchedAt) || at;
          if (tat) return { at: tat, price: num(items[j].priceUsd), liq: num(items[j].reserveUsd), win: { m5: null, h1: num(items[j].chg1h) }, from: 'trending list' };
        }
      }
    }
    return null;
  }

  /** Add the newest price to each token's history; return the toasts to show. */
  function updateMine(radar, rules, pages) {
    var m = mineLoad();
    if (!m.tokens.length) return [];
    var rank = { NO_DATA: 0, HOLD: 1, WARN: 2, EXIT: 3 };
    var toasts = [];
    var nowAt = ms(radar && radar.generatedAt) || Date.now();
    m.tokens.forEach(function (tok) {
      var src = sourceFor(tok.mint, radar, pages);
      var h = m.hist[tok.mint] || [];
      var R = { at: src ? src.at : nowAt };
      if (src) {
        if (!h.length || src.at > h[h.length - 1][0]) h.push([src.at, src.price, src.liq]);
        if (!tok.symbol && src.symbol) tok.symbol = String(src.symbol).slice(0, 32);
        if (!m.first[tok.mint]) m.first[tok.mint] = src.price;
        if (src.win && (src.win.m5 !== null || src.win.h1 !== null)) m.win[tok.mint] = src.win; else delete m.win[tok.mint];
        if (tok.addedPrice === null) tok.addedPrice = src.price;
      }
      h = h.filter(function (x) { return R.at - x[0] <= HIST_MS; }).slice(-40);
      m.hist[tok.mint] = h;
      var ev = evalMine(h, rules, m.win[tok.mint]);
      var before = m.level[tok.mint] || 'HOLD';
      if ((ev.level === 'WARN' || ev.level === 'EXIT') && rank[ev.level] > rank[before]) {
        var main = ev.signals.filter(function (x) { return x.level === 'exit'; })[0] || ev.signals[0];
        toasts.push({
          key: 'm:' + tok.mint + ':' + ev.level + ':' + h[h.length - 1][0],
          level: ev.level,
          symbol: tok.symbol || short(tok.mint, 4),
          why: main.detail,
          more: ev.signals.length > 1 ? '+' + (ev.signals.length - 1) + ' more reason' : '',
          quote: null,
          label: 'Your list · checked from Guardian\'s latest data (every 10 to 15 min), ' + when(new Date(h[h.length - 1][0]).toISOString())
        });
      }
      if (ev.level !== 'NO_DATA') m.level[tok.mint] = ev.level;
    });
    mineSave(m);
    return toasts;
  }

  var CHECK_WORDS = { dev: 'developer', '5-min crash': 'a 5-minute crash', developer: 'developer selling', 'top holders': 'big holders selling', 'sell pressure': 'more selling than buying', 'safety flip': 'new honeypot or freeze risk', holders: 'holders leaving', liquidity: 'money in the pool' };
  function plainCheck(x) { return CHECK_WORDS[x] || x; }

  function mineHtml(w, rules) {
    var m = mineLoad();
    var bot = w && BOT_RE.test(String(w.botUsername || '')) ? w.botUsername : null;
    var body = '<div class="gw-card"><h3>Your list</h3>';
    if (!m.tokens.length) {
      return body + '<p class="gw-note">Tap <b>Watch</b> on any Radar token to add it here. It stays in this browser only.</p></div>';
    }
    body += '<p class="gw-sub">While this page is open, Guardian checks the price and the money in the pool every 10 to 15 minutes. ' +
      (bot ? 'Send a token to your Telegram bot to watch all 7 danger signs around the clock.' : 'Watching all 7 danger signs around the clock needs your own Telegram bot (see docs).') + '</p>';
    body += m.tokens.map(function (tok) {
      var h = m.hist[tok.mint] || [];
      var ev = evalMine(h, rules, m.win[tok.mint]);
      var last = h[h.length - 1];
      var meta = [];
      if (last && tok.addedPrice) meta.push('since you added ' + pct((last[1] / tok.addedPrice - 1) * 100));
      meta.push(last ? 'checked ' + when(new Date(last[0]).toISOString()) : 'not in the latest radar data, so no price yet');
      var sig = ev.signals.map(function (x) { return '<li>' + esc(x.detail) + '</li>'; }).join('');
      var tg = bot ? handoffLink(bot, tok.mint, tok.sizeUsd) : null;
      return '<div class="gw-row">' + badge(ev.level) + '<div class="gw-main">' +
        '<div class="gw-sym">' + esc(tok.symbol || short(tok.mint, 4)) + '</div>' +
        '<div class="gw-meta">' + esc(meta.join(' · ')) + '</div>' +
        '<div class="gw-meta">Not watched here: ' + esc(ev.notChecked.map(plainCheck).join(', ')) + '</div>' +
        (sig ? '<ul class="gw-sig">' + sig + '</ul>' : '') +
        '<div class="gw-meta">' + (tg ? '<a href="' + esc(tg) + '" target="_blank" rel="noopener">Send to my bot</a> · ' : '') +
        '<a href="#" data-gw-remove="' + esc(tok.mint) + '">Remove</a></div></div></div>';
    }).join('');
    return body + '</div>';
  }

  function loadMineData(g) {
    function one(name) { return Promise.resolve().then(function () { return g(name); }).then(function (x) { return x || null; }, function () { return null; }); }
    return Promise.all([one('radar'), one('pages')]).then(function (a) { return { radar: a[0], pages: a[1] }; });
  }
  function defaultGet(name) {
    var f = name === 'radar' || name === 'pages' ? name : 'watch';
    return fetch('snapshot/' + f + '.json', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; });
  }
  function checkAlerts() {
    var g = poller.get || defaultGet;
    return Promise.resolve().then(function () { return g('watch'); }).then(function (w) {
      if (!w) return;
      poller.last = w;
      var lastSeen = store('local', LAST_KEY);
      var demoShown = !!store('session', DEMO_KEY);
      // Alerts on the Practice list (Guardian's own watch) only raise
      // the Wallet badge; a pop-up is for tokens the visitor watches,
      // and never on the first load of a visit.
      var first = !poller.seenOnce;
      poller.seenOnce = true;
      void demoShown;
      markWalletTab(recentAlertCount(w, Date.now()));
      var newest = (w.alerts || [])[0];
      if (newest && newest.ts && (!lastSeen || String(newest.ts) > String(lastSeen))) store('local', LAST_KEY, String(newest.ts));
      if (!mineLoad().tokens.length) return;
      return loadMineData(g).then(function (d) {
        if (!d.radar && !d.pages) return;
        var mine = updateMine(d.radar, w.rules, d.pages);
        if (!first) showToast(worst(mine));
      });
    }, function () { /* offline: try again on the next tick */ });
  }

  /** Start pop-up alerts on every Guardian screen. Safe to call more than once. */
  function startAlerts(get, opts) {
    if (typeof get === 'function') poller.get = get;
    var every = (opts && opts.intervalMs) || 60000;
    if (poller.timer) clearInterval(poller.timer);
    poller.timer = setInterval(checkAlerts, every);
    poller.started = true;
    return checkAlerts();
  }

  /** Show one alert now (the newest logged one, else a caught rug from the replay). */
  function previewAlert() {
    var w = poller.last;
    var newest = w ? ((w.alerts || []).filter(function (a) { return a.level === 'EXIT' || a.level === 'WARN'; })[0]) : null;
    var p = newest ? [toastFromAlert(newest, Date.now())] : [];
    if (!p.length && w) { var r = toastFromReplay(w); if (r) p = [r]; }
    p.forEach(function (t) { delete shownKeys[t.key]; showToast(t); });
    return p.length;
  }

  /** part: 'wallet' (My wallet: the holdings card only), 'alerts' (Watch: every in/out call), or both when left out. */
  function render(w, part) {
    var foot = '<p class="gw-foot">A screening signal, not a guarantee · quote only, nothing is traded · Data by CoinGecko API</p>';
    if (part === 'wallet') return holdingsShell() + '<p class="gw-foot">Simulation only, not financial advice · Data by CoinGecko API</p>';
    if (!w || typeof w !== 'object') {
      return '<div class="gw-card"><h2>Guardian Watch</h2><p class="gw-note">No watch data yet. It appears after the first collector run.</p></div>';
    }
    if (part === 'alerts') return headerHtml(w) + mineHtml(w, w.rules) + handoffHtml(w) + bagHtml(w) + alertsHtml(w) + replayHtml(w) + proofHtml(w) + foot;
    return headerHtml(w) + holdingsShell() + mineHtml(w, w.rules) + handoffHtml(w) + bagHtml(w) + alertsHtml(w) + replayHtml(w) + proofHtml(w) + foot;
  }

  /* ---------- Your wallet: each token's status (holdings rule, CoinGecko API) ---------- */
  var HOLD_LEVEL = {
    EXIT: { cls: 'gw-exit', label: 'Get out' },
    TAKE_PROFIT: { cls: 'gw-tp', label: 'Take profit' },
    WARN: { cls: 'gw-warn', label: 'Careful' },
    HOLD: { cls: 'gw-hold', label: 'OK to hold' },
    NO_DATA: { cls: 'gw-none', label: 'Not enough data' }
  };
  function canReadLive() {
    return typeof location !== 'undefined' && !/\.github\.io$/.test(location.hostname) && location.protocol !== 'file:';
  }
  /* A plain row: logo, ticker, MC, value. No in/out advice here; that lives on the Alerts page.
     Tappable (a button) when the page can open the Open position sheet. */
  function holdingRow(h, i, tap) {
    var img = typeof h.imageUrl === 'string' && /^https:\/\/([a-z0-9-]+\.)*(coingecko|geckoterminal)\.com\//i.test(h.imageUrl) ? '<img alt="" src="' + esc(h.imageUrl) + '" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">' : '';
    var sub = typeof h.mc === 'number' && isFinite(h.mc) ? 'MC ' + usd(h.mc) : short(h.mint, 4);
    var inner = '<span class="gw-av">' + esc(String(h.symbol || '?').slice(0, 2).toUpperCase()) + img + '</span>' +
      '<div class="gw-main"><div class="gw-sym">' + esc(h.symbol || short(h.mint, 4)) + (h.name && h.name !== h.symbol ? ' <span class="gw-meta">' + esc(h.name) + '</span>' : '') + '</div>' +
      '<div class="gw-meta">' + esc(sub) + '</div></div><div class="gw-val"><b>' + usd(h.valueUsd) + '</b></div>';
    return tap
      ? '<button type="button" class="gw-row gw-plain" data-gwp="' + i + '">' + inner + '</button>'
      : '<div class="gw-row gw-plain" data-gwp="' + i + '">' + inner + '</div>';
  }

  /* ---------- My wallet through the public bridge (CoinGecko API, read only) ---------- */
  var STABLES = { EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 1, Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 1, '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo': 1 };
  var WALLET_MAX = 12;
  function n(x) { var v = typeof x === 'number' ? x : parseFloat(x); return isFinite(v) ? v : null; }
  /** Turn CoinGecko's balances (and tokens multi for MC and logo) into the rows My wallet shows. */
  function walletFromBridge(address, bal, multi, nowIso) {
    var a = bal && bal.data && bal.data.attributes;
    if (!a || !Array.isArray(a.balances)) return null;
    var stable = 0, dust = 0;
    var rows = a.balances.filter(function (b) {
      if (!b || b.token_type === 'native' || !MINT_RE.test(String(b.address || ''))) return false;
      if (STABLES[b.address]) { stable++; return false; }
      if (!(n(b.value_usd) >= 1)) { dust++; return false; }
      return true;
    }).sort(function (x, y) { return n(y.value_usd) - n(x.value_usd); });
    var info = {};
    ((multi && multi.data) || []).forEach(function (t) {
      var x = t && t.attributes;
      if (x && x.address) info[x.address] = { mc: n(x.market_cap_usd) || n(x.fdv_usd), img: x.image_url || null };
    });
    var net = (a.networks || [])[0] || {};
    // SOL and USDC (cash) for the Guardian wallet transfers; SOL's price comes with it.
    var cash = { SOL: 0, USDC: 0, solPrice: null };
    a.balances.forEach(function (b) {
      var q = n(b && b.balance), v = n(b && b.value_usd);
      if (q === null) return;
      if (b.token_type === 'native') { cash.SOL = q; if (q > 0 && v !== null) cash.solPrice = Math.round((v / q) * 10000) / 10000; }
      else if (b.address === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v') cash.USDC = q;
    });
    return {
      address: address, at: net.last_updated_at || nowIso, live: true, cash: cash,
      leftOut: { dust: dust, stable: stable, beyondMax: Math.max(0, rows.length - WALLET_MAX) },
      holdings: rows.slice(0, WALLET_MAX).map(function (b) {
        var i = info[b.address] || {};
        return {
          mint: b.address, symbol: b.symbol || null, name: b.name || null, imageUrl: i.img || null, mc: i.mc === undefined ? null : i.mc,
          valueUsd: n(b.value_usd), priceUsd: n(b.price_usd), balance: n(b.balance), balanceRaw: /^[0-9]{1,30}$/.test(String(b.balance_raw || '')) ? String(b.balance_raw) : null,
          decimals: Number.isInteger(b.decimals) ? b.decimals : null
        };
      })
    };
  }
  function getJ(url) {
    return fetch(url, { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)); });
  }
  function bridgeRead(apiBase, address) {
    var base = apiBase + '/api/cg/onchain';
    return getJ(base + '/wallets/' + address + '/balances?networks=solana&per_page=50&value_usd_min=1').then(function (bal) {
      var first = walletFromBridge(address, bal, null, new Date().toISOString());
      if (!first) return Promise.reject(new Error('no balances'));
      var mints = first.holdings.map(function (h) { return h.mint; });
      if (!mints.length) return first;
      return getJ(base + '/networks/solana/tokens/multi/' + mints.join(',')).then(function (m) { return walletFromBridge(address, bal, m, first.at); }, function () { return first; });
    });
  }

  function holdingsListHtml(d, sample, tap) {
    if (!d || !Array.isArray(d.holdings)) return '';
    var head = sample
      ? '<p class="gw-sub"><b>Sample wallet</b>: a real wallet Guardian read ' + esc(when(d.at)) + ', ' + esc(short(d.address, 4)) + ', a top trader of today’s #1 trending token.' + (tap ? ' Tap a token to see the position.' : '') + '</p>'
      : '<p class="gw-sub">Your tokens, read ' + esc(when(d.at)) + '.' + (tap ? ' Tap a token to see the position.' : '') + '</p>';
    var rows = d.holdings.length ? d.holdings.map(function (h, i) { return holdingRow(h, i, tap); }).join('') : '<p class="gw-note">No tokens to show here (stablecoins, SOL and tokens under $1 are left out).</p>';
    var lo = d.leftOut || {};
    var left = (lo.beyondMax || 0) > 0 ? '<p class="gw-meta">Showing the ' + d.holdings.length + ' biggest; ' + lo.beyondMax + ' smaller tokens left out.</p>' : '';
    return head + rows + left + '<p class="gw-meta">Every number from the CoinGecko API. Read only: nothing is signed or stored.</p>';
  }
  function holdingsShell() {
    return '<div class="gw-card" data-gw="holdings"><div data-gw="connect"></div><p class="gw-note" data-gw="wallet-msg"></p><div data-gw="wallet-out"></div></div>';
  }
  /**
   * The top of My wallet. V: the GuardianVault api (or null). Connected: address, Connected, Disconnect,
   * SOL and USDC with paper moves, Send to Guardian. Not connected: Connect Phantom / Solflare, or on a phone
   * without an extension, links that open Guardian inside the wallet's own browser.
   */
  function connectHtml(V, pageUrl) {
    var m = V && V.my;
    if (m && m.address) {
      var cash = m.real ? V.myAvailable(m.real, V.load(), m.address) : null;
      var state = m.live ? '<span class="gw-badge gw-hold">Connected</span>'
        : '<span class="gw-badge gw-none">Saved</span> <button type="button" class="gw-why" data-mw="connect" data-w="' + esc(m.wallet) + '">Reconnect</button>';
      return '<h3>My wallet</h3>' +
        '<div class="mw-addr"><span class="mono">' + esc(short(m.address, 4)) + '</span> ' + state + '<span class="mw-by">' + esc(m.wallet) + '</span>' +
        '<button type="button" class="gw-why" data-mw="disconnect">Disconnect</button></div>' +
        '<div class="mw-cash"><div><small>SOL</small><b class="mono">' + (cash ? esc(V.amountText(cash.SOL, 'SOL').replace(' SOL', '')) : '—') + '</b></div>' +
        '<div><small>USDC</small><b class="mono">' + (cash ? esc(V.amountText(cash.USDC, 'USDC').replace(' USDC', '')) : '—') + '</b></div>' +
        '<button type="button" class="gw-btn" data-vt="deposit">Send to Guardian</button></div>' +
        '<p class="gw-meta">' + (cash ? 'SOL and USDC include your paper moves with the Guardian wallet. ' : '') + 'Read only: Guardian has your address, never your seed phrase or private key.</p>';
    }
    var list = V ? V.wallets() : [];
    var btns = list.length
      ? '<div class="mw-btns">' + list.map(function (n) { return '<button type="button" class="gw-btn" data-mw="connect" data-w="' + esc(n) + '">Connect ' + esc(n) + '</button>'; }).join('') + '</div>'
      : '<p class="gw-note">No Solana wallet found in this browser. On a phone, open Guardian inside your wallet app:</p><div class="mw-btns">' +
        (V ? V.openInLinks(pageUrl || '').map(function (l) { return '<a class="gw-btn" href="' + esc(l.href) + '" rel="noopener">Open in ' + esc(l.name) + '</a>'; }).join('') : '') + '</div>';
    return '<h3>My wallet</h3><p class="gw-sub">Connect your Solana wallet to see your tokens and move paper money to your Guardian wallet. Guardian only reads your address, and asks for a free signature to confirm a deposit. Never your seed phrase or private key.</p>' + btns;
  }
  function showSample(card, g, o) {
    var out = card.querySelector('[data-gw="wallet-out"]');
    return Promise.resolve().then(function () { return g('holdings'); }).then(function (d) {
      if (!out || o.mine) return;
      if (d && d.waitingForLock) { out.innerHTML = '<p class="gw-meta">The sample wallet shows after the next data run.</p>'; return; }
      var snap = function () { if (d && !o.mine) { o.shown = d; out.innerHTML = holdingsListHtml(d, true, !!o.open); } };
      // With the bridge, the sample wallet is read live, so its tokens open with real balances.
      if (o.api && d && MINT_RE.test(String(d.address || ''))) {
        snap();
        return bridgeRead(o.api, d.address).then(function (live) { if (!o.mine) { o.shown = live; out.innerHTML = holdingsListHtml(live, true, !!o.open); } }, function () { /* the saved sample stays */ });
      }
      snap();
    }, function () { /* no sample yet */ });
  }
  function localRead(a) {
    return fetch('/api/holdings?address=' + encodeURIComponent(a), { cache: 'no-store' }).then(function (r) {
      return r.json().then(function (b) { if (!r.ok) throw new Error((b && b.message) || 'HTTP ' + r.status); return b; });
    });
  }
  function wireHoldings(rootEl, g, opts) {
    var card = rootEl.querySelector('[data-gw="holdings"]');
    if (!card) return;
    var V = root.GuardianVault || null;
    var o = { api: opts && typeof opts.api === 'string' && /^https:\/\//.test(opts.api) ? opts.api : '', open: opts && typeof opts.open === 'function' ? opts.open : null, shown: null, mine: false, readFor: null };
    var con = card.querySelector('[data-gw="connect"]');
    var msg = card.querySelector('[data-gw="wallet-msg"]');
    var out = card.querySelector('[data-gw="wallet-out"]');
    out.addEventListener('click', function (ev) {
      var b = ev.target.closest ? ev.target.closest('button[data-gwp]') : null;
      if (!b || !o.open || !o.shown) return;
      var h = o.shown.holdings[Number(b.getAttribute('data-gwp'))];
      if (h) o.open(h, o.shown.address);
    });
    function readMine(a) {
      o.mine = true; o.shown = null; out.innerHTML = '';
      var live = canReadLive();
      if (!live && !o.api) { msg.textContent = 'Reading a wallet needs the live bridge or Guardian running with a CoinGecko key (see the README).'; return; }
      msg.textContent = 'Reading your wallet from CoinGecko…';
      (live ? localRead(a) : bridgeRead(o.api, a)).then(function (d) {
        if (!V || V.my.address !== a) return;
        o.shown = d; msg.textContent = '';
        out.innerHTML = holdingsListHtml(d, false, !!o.open);
        if (d.cash) V.setReal(a, d.cash);
      }, function () { if (V && V.my.address === a) msg.textContent = 'Could not read your wallet just now. Try again in a minute.'; });
    }
    function draw() {
      con.innerHTML = connectHtml(V, typeof location !== 'undefined' ? location.href : '');
      var a = V && V.my.address;
      if (a) { if (o.readFor !== a) { o.readFor = a; readMine(a); } return; }
      if (o.readFor || !o.shown) { o.readFor = null; o.mine = false; msg.textContent = ''; out.innerHTML = ''; if (!canReadLive()) showSample(card, g, o); }
    }
    con.addEventListener('click', function (ev) {
      var b = ev.target.closest ? ev.target.closest('[data-mw]') : null;
      if (!b || !V) return;
      if (b.getAttribute('data-mw') === 'disconnect') { V.disconnect(); return; }
      msg.textContent = 'Waiting for ' + b.getAttribute('data-w') + '…';
      V.connect(b.getAttribute('data-w')).then(function () { msg.textContent = ''; }, function () { msg.textContent = 'The wallet did not connect. Nothing was shared.'; });
    });
    if (root.addEventListener) root.addEventListener('guardian:mywallet', draw);
    draw();
    if (V) V.trySilent();
  }

  function wire(rootEl, w, part) {
    poller.last = w;
    var prev = rootEl.querySelector('[data-gw="preview"]');
    if (prev) {
      prev.addEventListener('click', function (ev) {
        ev.preventDefault();
        if (!previewAlert()) prev.textContent = 'No alert logged yet';
      });
    }
    var rm = rootEl.querySelectorAll('[data-gw-remove]');
    for (var i = 0; i < rm.length; i++) {
      rm[i].addEventListener('click', function (ev) {
        ev.preventDefault();
        remove(this.getAttribute('data-gw-remove'));
        rootEl.innerHTML = render(w, part);
        wire(rootEl, w, part);
      });
    }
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

  function mount(rootEl, get, opts) {
    if (!rootEl) return Promise.resolve();
    css();
    var part = opts && opts.part;
    if (part === 'wallet') {
      rootEl.innerHTML = render(null, 'wallet');
      wireHoldings(rootEl, typeof get === 'function' ? get : defaultGet, opts);
      return Promise.resolve();
    }
    rootEl.innerHTML = '<div class="gw-card"><p class="gw-sub">Loading Guardian Watch…</p></div>';
    var load = typeof get === 'function'
      ? Promise.resolve().then(function () { return get('watch'); })
      : fetch('snapshot/watch.json', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; });
    var g = typeof get === 'function' ? get : defaultGet;
    return load.then(function (w) {
      if (!w || !mineLoad().tokens.length) return w;
      return loadMineData(g).then(function (d) {
        if (d.radar || d.pages) showToast(worst(updateMine(d.radar, w.rules, d.pages)));
        return w;
      }, function () { return w; });
    }).then(function (w) {
      rootEl.innerHTML = render(w, part);
      if (w) wire(rootEl, w, part);
      if (part !== 'alerts') wireHoldings(rootEl, g, opts);
    }, function () {
      rootEl.innerHTML = render(null, part);
    });
  }

  var api = {
    mount: mount, render: render, startAlerts: startAlerts, previewAlert: previewAlert,
    add: add, remove: remove, watchToken: watchToken, unwatchToken: remove, isWatched: isWatched, myTokens: myTokens,
    handoffLink: handoffLink, esc: esc, planToasts: planToasts, bagState: bagState, recentAlertCount: recentAlertCount, toastHtml: toastHtml, evalMine: evalMine, updateMine: updateMine, holdingsListHtml: holdingsListHtml, walletFromBridge: walletFromBridge, connectHtml: connectHtml,
    _reset: function () { memStore = {}; }
  };
  root.GuardianWallet = api;
  // Pop-ups start by themselves on the page; the dashboard may call
  // startAlerts(get) to switch to its own loader (live or Snapshot).
  if (typeof document !== 'undefined' && typeof setTimeout === 'function') {
    setTimeout(function () { if (!poller.started) startAlerts(); }, 1500);
    // The Radar writes the shared list itself when this file loads late; pick up its changes.
    if (root.addEventListener) root.addEventListener('guardian:watch', function () { if (poller.started) checkAlerts(); });
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
