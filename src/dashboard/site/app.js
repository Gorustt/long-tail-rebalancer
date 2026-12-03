/* Reads state/state.json + state/decisions.jsonl (runtime state, git-ignored,
   never committed to the public repo) and renders holdings, drift, breaker
   state, decision log. Public demo data comes from state-demo/ (Token Radar
   falls back to the committed Gate 3 snapshot when runtime state is absent).
   Token Radar is read-only (state/intelligence.json snapshot); the AI Chat
   is a mock — keyword answers computed in-page from the already-loaded
   local data, no network, no live AI. */
const chatData = { state: null, log: [], radar: null };
async function load() {
  // Each section loads independently: a missing state.json must not block
  // the decision log or the radar snapshot (both exist locally).
  // State (holdings + breaker + meta).
  try {
    const state = await (await fetch('../state/state.json')).json();
    chatData.state = state;
    document.getElementById('meta').textContent =
      `Last cycle: ${state.lastCycle} · Total: $${state.totalUsd.toFixed(2)} · Prices: ${state.priceSource}`;
    const tbody = document.querySelector('#holdings tbody');
    tbody.innerHTML = state.holdings.map(h => `<tr>
      <td>${h.symbol}</td><td>${h.amount}</td><td>$${h.priceUsd}</td>
      <td>$${h.valueUsd.toFixed(2)}</td><td>${h.currentPct.toFixed(1)}%</td>
      <td>${h.targetPct}%</td>
      <td class="${h.driftPct >= 0 ? 'positive' : 'negative'}">${h.driftPct.toFixed(2)}pp</td>
    </tr>`).join('');
    const breaker = document.getElementById('breaker');
    breaker.innerHTML = (state.trips && state.trips.length)
      ? state.trips.map(t => `<li><b>${t.symbol} TRIPPED</b> — ${t.reasons.join(' ')}</li>`).join('')
      : '<li>All holdings armed, none tripped.</li>';
  } catch {
    document.getElementById('meta').textContent = 'No state yet — the agent has not run. See README for setup.';
    document.getElementById('breaker').innerHTML = '<li>No state yet — breaker status unknown.</li>';
  }
  // Decision log. A non-OK response (e.g. 404 when state/ is absent) must
  // fall through to the catch below ("No decisions yet.") — never render
  // the error page body as if it were log content.
  try {
    const logResp = await fetch('../state/decisions.jsonl');
    if (!logResp.ok) throw new Error(`decisions fetch failed: HTTP ${logResp.status}`);
    const logText = await logResp.text();
    document.getElementById('log').textContent = logText.split('\n').filter(Boolean).slice(-10).join('\n') || 'No decisions yet.';
    chatData.log = logText.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {
    document.getElementById('log').textContent = 'No decisions yet.';
    chatData.log = [];
  }
  // Token Radar (P0-1/P0-2): read-only snapshot with transparency meta.
  // Primary: ../state/intelligence.json (runtime state, gitignored).
  // Fallback (fresh clone): ../state-demo/intelligence.json — the
  // committed Gate 3 snapshot, labelled as a demo fixture. The fallback
  // applies ONLY when the primary is absent (404/unreachable); a
  // present-but-malformed primary never falls back (fail-closed: never
  // substitute demo data for corrupt production data).
  async function fetchRadarJson(path) {
    // { status: 'ok', data } — file present and valid JSON.
    // { status: 'absent' } — file missing (404) or unreachable.
    // Throws — file present but malformed JSON (caller must NOT fall back).
    let resp;
    try { resp = await fetch(path); } catch { return { status: 'absent', data: null }; }
    if (!resp.ok) return { status: 'absent', data: null };
    return { status: 'ok', data: await resp.json() };
  }
  // Transparency line, built ONLY from snapshot fields — nothing is
  // hardcoded and nothing is invented. Missing/null metadata is shown
  // as unknown, never fabricated.
  function radarMetaText(radar, source) {
    const tokens = Array.isArray(radar.tokens) ? radar.tokens : [];
    if (!tokens.length) return null;
    const parts = [];
    const label = source === 'demo-fixture' ? 'Demo snapshot' : 'Snapshot';
    const generatedAt = typeof radar.generatedAt === 'string' && radar.generatedAt.length > 0
      ? radar.generatedAt : null;
    parts.push(generatedAt ? `${label}: ${generatedAt}` : `${label} date unknown`);
    const statuses = [...new Set(tokens.map(t => t.scoreStatus).filter(s => typeof s === 'string' && s.length > 0))];
    if (statuses.length > 0) parts.push(`Scores ${statuses.join('/')}`);
    const coverages = [...new Set(tokens.map(t => t.coveragePct).filter(n => typeof n === 'number' && Number.isFinite(n)))];
    const comps = Array.isArray(tokens[0].components) ? tokens[0].components : [];
    const computable = comps.filter(c => c && c.status === 'COMPUTABLE').length;
    if (coverages.length === 1) {
      let cov = `Coverage ${coverages[0].toFixed(1)}%`;
      if (comps.length > 0) cov += ` (${computable} of ${comps.length} components)`;
      parts.push(cov);
    } else if (coverages.length > 1) {
      parts.push('Coverage varies by token');
    } else {
      parts.push('Coverage unknown');
    }
    parts.push('Historical snapshot — not real-time data.');
    return parts.join(' · ');
  }
  // Ranking-screen rendering (approved corrected plan, ranking screen only).
  // All values come from the already-loaded snapshot; nothing is invented.
  // Text interpolated into HTML is escaped; snapshot strings are rendered
  // verbatim (evidence rows are never rewritten).
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtUsd(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
    if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
    if (v >= 1e3) return `$${(v / 1e3).toFixed(2)}K`;
    return `$${v.toFixed(2)}`;
  }
  function fmtTrend(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
    const sign = v < 0 ? '' : '+';
    return `${sign}${v.toFixed(1)}% holders (7d)`;
  }
  function compOf(t, key) {
    const cs = Array.isArray(t.components) ? t.components : [];
    return cs.find(x => x && x.key === key) || null;
  }
  function compScore(c) {
    if (!c || c.status !== 'COMPUTABLE' || typeof c.score !== 'number' || !Number.isFinite(c.score)) return null;
    return c.score;
  }
  function fmtScore(s) {
    if (s === null || s === undefined) return '—';
    return Number.isInteger(s) ? String(s) : s.toFixed(1);
  }
  // Ranking view state: sort key, risk filter, search query.
  let radarSort = 'composite';
  let radarRisk = null; // 'low' | 'medium' | 'high' | null
  let radarQuery = '';
  function radarSortValue(t) {
    if (radarSort === 'composite') return (typeof t.composite === 'number' && Number.isFinite(t.composite)) ? t.composite : null;
    return compScore(compOf(t, radarSort));
  }
  function radarMatches(t) {
    if (radarRisk) {
      const a = t.advice;
      if (radarRisk === 'high' && !(a === 'AVOID' || a === 'HIGH_RISK')) return false;
      if (radarRisk === 'medium' && a !== 'INVESTIGATE') return false;
      if (radarRisk === 'low' && a !== 'WATCHLIST') return false;
    }
    if (radarQuery) {
      const q = radarQuery.toLowerCase();
      const hay = [t.symbol, t.name, t.mint, ...((t.components || []).flatMap(c => (c && c.evidence) || []))].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }
  function renderRadar() {
    const radar = chatData.radar;
    const tbody = document.getElementById('radar');
    const countsEl = document.getElementById('radar-counts');
    if (!radar || !tbody) return;
    const scored = [...(radar.tokens || [])].sort((a, b) => {
      const av = radarSortValue(a), bv = radarSortValue(b);
      if (av === null && bv === null) return (b.composite ?? 0) - (a.composite ?? 0);
      if (av === null) return 1;
      if (bv === null) return -1;
      if (bv !== av) return bv - av;
      return (b.composite ?? 0) - (a.composite ?? 0);
    });
    const shown = scored.filter(radarMatches);
    // Stat card: AI Confidence Avg (mean of confidencePct). OD1–OD3 stay
    // "—" (owner decision: undecided) and are not computed here.
    const confAvgEl = document.getElementById('stat-conf-avg');
    if (confAvgEl) {
      const confs = scored.map(t => t.confidencePct).filter(n => typeof n === 'number' && Number.isFinite(n));
      confAvgEl.textContent = confs.length ? `${Number((confs.reduce((s, n) => s + n, 0) / confs.length).toFixed(1))}%` : '—';
    }
    if (!shown.length) {
      const msg = scored.length === 0 ? 'No radar data yet.'
        : radarQuery ? `No tokens match '${radarQuery}' in this snapshot.`
        : radarRisk === 'low' ? 'No Low-risk tokens in this snapshot (WATCHLIST is unreachable in v0).'
        : 'No tokens match this filter in this snapshot.';
      tbody.innerHTML = `<tr class="empty-row"><td colspan="8">${esc(msg)}</td></tr>`;
    } else {
      tbody.innerHTML = shown.map(t => {
        const m = compOf(t, 'M'), l = compOf(t, 'L'), h = compOf(t, 'H');
        const ms = compScore(m), ls = compScore(l), hs = compScore(h);
        const comp = (typeof t.composite === 'number' && Number.isFinite(t.composite)) ? t.composite : null;
        const chipCls = comp === null ? 'chip chip-neutral' : (comp >= 80 ? 'chip chip-green' : 'chip chip-yellow');
        const compText = comp === null ? '—' : `${comp.toFixed(1)}/100`;
        const vol = fmtUsd(t.facts ? t.facts.volumeH24Usd : null);
        const trendV = t.facts ? t.facts.holderTrend7dPct : null;
        const trend = fmtTrend(trendV);
        const trendCls = (typeof trendV === 'number' && trendV < 0) ? 'negative' : 'positive';
        const conf = (typeof t.confidencePct === 'number' && Number.isFinite(t.confidencePct)) ? t.confidencePct : null;
        const confBarCls = conf !== null && conf >= 90 ? 'conf-green' : 'conf-blue';
        const confText = conf === null ? '—' : `${conf}%`;
        const confTitle = t.confidenceBand ? `Confidence band: ${t.confidenceBand}` : '';
        const initials = (t.symbol || '—').slice(0, 2).toUpperCase();
        const evidence = (t.components || []).flatMap(c => (c && c.evidence) || []).slice(0, 2);
        const rationale = evidence.length ? evidence.map(e => {
          const short = e.length > 90 ? `${e.slice(0, 90)}…` : e;
          return `<div class="evidence" title="${esc(e)}">${esc(short)}</div>`;
        }).join('') : '<div class="evidence">—</div>';
        return `<tr>
          <td><span class="asset-cell"><span class="avatar-initials" aria-hidden="true">${esc(initials)}</span><span class="asset-id"><b>${esc(t.symbol ?? '—')}</b><span class="asset-name">${esc(t.name ?? '—')}</span></span></span></td>
          <td><span class="${chipCls}">${compText}</span></td>
          <td><span class="mlh"><span class="mlh-item"><span class="mlh-badge" title="Momentum: ${esc(m && m.band ? m.band : '—')}">${fmtScore(ms)}</span><span class="mlh-name">Momentum</span></span><span class="mlh-item"><span class="mlh-badge" title="Liquidity: ${esc(l && l.band ? l.band : '—')}">${fmtScore(ls)}</span><span class="mlh-name">Liquidity</span></span><span class="mlh-item"><span class="mlh-badge" title="Holder: ${esc(h && h.band ? h.band : '—')}">${fmtScore(hs)}</span><span class="mlh-name">Holder</span></span></span></td>
          <td class="num">${vol}</td>
          <td><span class="${trendCls}">${trend}</span></td>
          <td><span class="conf-text">${confText}</span><span class="conf-bar" title="${esc(confTitle)}"><span class="conf-fill ${confBarCls}" style="width:${conf === null ? 0 : conf}%"></span></span></td>
          <td class="rationale">${rationale}</td>
          <td><button type="button" class="actions-btn" disabled title="Token Analysis — next phase" aria-label="Actions for ${esc(t.symbol ?? 'token')} (Token Analysis — next phase)">…</button></td>
        </tr>`;
      }).join('');
    }
    // Top / screening transparency: counts read from the snapshot fields,
    // never hardcoded. Missing/invalid counts are omitted, never invented.
    if (countsEl) {
      const scoredN = scored.length;
      const screened = Array.isArray(radar.screenedOut) ? radar.screenedOut.length : null;
      if (scoredN > 0) {
        let label = `Top ${shown.length} of ${scoredN} scored tokens`;
        if (screened !== null) label += ` · ${screened} screened out`;
        countsEl.textContent = label + '.';
      } else {
        countsEl.textContent = '';
      }
    }
  }
  const radarMetaEl = document.getElementById('radar-meta');
  try {
    let radar = null;
    let radarSource = null;
    let primaryMalformed = false;
    try {
      const primary = await fetchRadarJson('../state/intelligence.json');
      if (primary.status === 'ok') { radar = primary.data; radarSource = 'state'; }
    } catch {
      primaryMalformed = true;
    }
    if (radar === null && !primaryMalformed) {
      try {
        const demo = await fetchRadarJson('../state-demo/intelligence.json');
        if (demo.status === 'ok') { radar = demo.data; radarSource = 'demo-fixture'; }
      } catch {
        // Fixture malformed too — fall through to "no radar data".
      }
    }
    if (radar === null) throw new Error('no radar snapshot');
    chatData.radar = radar;
    renderRadar();
    const meta = radarMetaText(radar, radarSource);
    if (radarMetaEl) radarMetaEl.textContent = `Continuous Solana token analysis powered by Guardian AI. ${meta ?? 'Radar snapshot metadata unavailable.'}`;
    const pillEl = document.getElementById('radar-pill');
    if (pillEl) pillEl.textContent = radarSource === 'demo-fixture' ? 'ILLUSTRATIVE SNAPSHOT — NOT LIVE FEED' : 'SNAPSHOT — NOT LIVE FEED';
    // Filter controls (ranking view only). Signal Tier "All" is the default
    // and needs no handler; High-Yield / Guardian Protected are disabled
    // in the markup. Risk buttons toggle; Score Filter re-sorts.
    const scoreSel = document.getElementById('score-filter');
    if (scoreSel) scoreSel.addEventListener('change', () => { radarSort = scoreSel.value; renderRadar(); });
    document.querySelectorAll('.risk-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const r = btn.getAttribute('data-risk');
        radarRisk = radarRisk === r ? null : r;
        document.querySelectorAll('.risk-btn').forEach(b => b.setAttribute('aria-pressed', String(b.getAttribute('data-risk') === radarRisk)));
        renderRadar();
      });
    });
    const searchInput = document.getElementById('radar-search');
    if (searchInput) searchInput.addEventListener('input', () => { radarQuery = searchInput.value.trim(); renderRadar(); });
  } catch {
    document.getElementById('radar').innerHTML = '<tr class="empty-row"><td colspan="8">No radar data yet.</td></tr>';
    if (radarMetaEl) radarMetaEl.textContent = 'Continuous Solana token analysis powered by Guardian AI. No radar data yet.';
    const radarCountsEl = document.getElementById('radar-counts');
    if (radarCountsEl) radarCountsEl.textContent = '';
    // F-A1: the pill must not keep its static "ILLUSTRATIVE SNAPSHOT"
    // default when no valid snapshot loaded — fail-closed means no data.
    const pillEl = document.getElementById('radar-pill');
    if (pillEl) pillEl.textContent = 'NO RADAR DATA';
  }
  // Recommended exits from the last decision — append to the breaker list.
  try {
    const last = chatData.log[chatData.log.length - 1];
    const exits = last && last.recommendedExit ? (Array.isArray(last.recommendedExit) ? last.recommendedExit : [last.recommendedExit]) : [];
    const breaker = document.getElementById('breaker');
    for (const e of exits) if (e && e.asset && typeof e.amountUsd === 'number') {
      const li = document.createElement('li');
      li.textContent = `Recommended exit (needs owner approval): ${e.asset} $${e.amountUsd}`;
      breaker.appendChild(li);
    }
  } catch { /* keep the breaker list as rendered */ }
}
const FALLBACK = "I'm a mock demo assistant (no live AI connected). I can answer about your portfolio, last decision, radar top tokens, breaker status, or safeguards — all from local files.";
const SAFEGUARDS = 'Safeguards (dry-run only): LIVE_MAINNET is OFF and no real funds are used — trades are planned, never sent. There is no auto-exit: a tripped breaker only produces a recommendedExit, and execution needs an explicit owner EXIT_APPROVED. There is no automatic retry of a failed or unknown transaction, and an UNKNOWN outcome is fail-closed (it blocks new orders that could duplicate it). Full P-5 risk score is Stage 2 — not enforced yet. MVP trades are gated by basic size, slippage, and balance checks only.';
function chatAnswer(q) {
  const s = (q || '').toLowerCase();
  const st = chatData.state, log = chatData.log, radar = chatData.radar;
  if (/portfolio|holdings|balance/.test(s)) {
    if (!st) return 'Portfolio data is not available yet — no state file has been written.';
    return `Total: $${st.totalUsd}` + (st.holdings || []).map(h => `\n${h.symbol}: ${h.amount} @ $${h.priceUsd} = $${h.valueUsd}`).join('');
  }
  if (/last decision|what did you do|trade/.test(s)) {
    const last = log[log.length - 1];
    if (!last) return 'Last-decision data is not available yet — no decision has been logged.';
    const trades = (last.trades || []).map(t => `- ${t.trade ? `${t.trade.from} → ${t.trade.to} $${t.trade.amountUsd}` : JSON.stringify(t)} (${t.status})`).join('\n');
    return `Last decision (${last.timestamp}): ${last.decision} — ${last.reason}` + (trades ? `\nTrades:\n${trades}` : '\nNo trades in this decision.');
  }
  if (/radar|top token|best token/.test(s)) {
    if (!radar) return 'No radar data yet — no radar snapshot has been written.';
    const top = [...(radar.tokens || [])].sort((a, b) => (b.composite ?? 0) - (a.composite ?? 0)).slice(0, 3);
    return top.length ? `Top radar tokens (snapshot ${radar.generatedAt}):\n` + top.map(t => `${t.symbol ?? '—'} — score ${t.composite ?? 0} — ${t.advice} — ${t.lifecycle}`).join('\n') : 'Radar data is available, but the latest snapshot has no scored tokens.';
  }
  if (/breaker|risk|exit/.test(s)) {
    const trips = (st && st.trips) || [];
    const tripText = trips.length ? trips.map(t => `${t.symbol} TRIPPED — ${t.reasons.join(' ')}`).join('\n') : 'No breaker trip recorded in the current state.';
    const last = log[log.length - 1];
    const exits = last && last.recommendedExit ? (Array.isArray(last.recommendedExit) ? last.recommendedExit : [last.recommendedExit]) : [];
    const exitText = exits.length ? exits.map(e => `Recommended exit (needs owner approval): ${e.asset} $${e.amountUsd}`).join('\n') : 'No recommended exit is awaiting owner approval.';
    return `Circuit breaker:\n${tripText}\n${exitText}`;
  }
  if (/dry-run|dry run|real money|safe|safeguard/.test(s)) return SAFEGUARDS;
  return FALLBACK;
}
document.getElementById('chat-send').addEventListener('click', () => {
  document.getElementById('chat-out').textContent = chatAnswer(document.getElementById('chat-q').value);
});
load();
