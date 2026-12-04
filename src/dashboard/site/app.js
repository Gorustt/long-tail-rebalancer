/* Reads state/state.json + state/decisions.jsonl (runtime state, git-ignored,
   never committed to the public repo) and renders holdings, drift, breaker
   state, decision log. Public demo data comes from state-demo/ (Token Radar
   falls back to the committed Gate 3 snapshot when runtime state is absent).
   Token Radar is read-only (state/intelligence.json snapshot); the AI Chat
   calls the Guardian Backend API (POST /api/chat, same origin) — there is
   no in-page answer router and no LLM endpoint is ever contacted from
   this page. */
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
    // P0-5: demo label for the Decision Log. The <pre> above shows the
    // last 10 lines, so the label describes exactly those displayed
    // entries. Shown only when a displayed entry carries mode 'demo'
    // or priceSource 'mock' — both are real fields on the stored
    // entries (G-E10: the current log is 10 mock cycles). A live log
    // (mode 'pro', no mock priceSource) shows no label.
    const logLabelEl = document.getElementById('log-label');
    if (logLabelEl) {
      logLabelEl.hidden = !chatData.log.slice(-10).some(e => e && (e.mode === 'demo' || e.priceSource === 'mock'));
    }
  } catch {
    document.getElementById('log').textContent = 'No decisions yet.';
    chatData.log = [];
    const logLabelEl = document.getElementById('log-label');
    if (logLabelEl) logLabelEl.hidden = true;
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
          <td><button type="button" class="actions-btn analyze-btn" data-mint="${esc(t.mint ?? '')}" aria-label="Analyze ${esc(t.symbol ?? 'token')}">Analyze</button></td>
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
// AI Chat — Guardian Backend API (Stage D3). The in-page keyword mock
// router was REMOVED: answers come only from POST /api/chat on the same
// origin. There is deliberately no in-page fallback: if the backend is
// unreachable the chat says so and the rest of the dashboard keeps
// working. The browser never contacts any LLM endpoint.
const CHAT_UNAVAILABLE = 'Guardian backend is unavailable — start the local server (npm run build && node dist/src/server/main.js) and retry.';

// P0-3: renderChatResponse takes whether the request that produced
// this response carried a mint. When a mint was requested but the
// backend found no stored record for it (recordFound: false), the
// status line says so explicitly instead of a silent '—'; the
// backend's note is shown in #chat-note as before. Without a
// requested mint, the old behavior is kept ('—', no marker).
function renderChatResponse(data, mintRequested) {
  const out = document.getElementById('chat-out');
  const statusEl = document.getElementById('chat-status');
  const engineEl = document.getElementById('chat-engine');
  const runIdEl = document.getElementById('chat-runid');
  const noteEl = document.getElementById('chat-note');
  out.textContent = data.answer;
  // Analysis status verbatim in its own element ('—' when null,
  // 'Not yet analyzed' when a mint was requested but has no record).
  if (statusEl) statusEl.textContent = data.status ?? (data.recordFound === false && mintRequested ? 'Not yet analyzed' : '—');
  if (runIdEl) runIdEl.textContent = data.runId ? `(run ${data.runId})` : '';
  // Engine identity: 'Gemini' only when the LLM answered with a model
  // name; anything else is the rules fallback.
  if (engineEl) engineEl.textContent = (data.engine === 'llm' && data.model) ? 'Gemini' : 'Rules Fallback';
  // Note shown when present. When the daily limit blocks the call, the
  // limit message is shown FIRST and the backend note (if any) after it —
  // the not-analyzed note must never hide the limit fact (P0-3 correction).
  const limitNote = data.limitReached ? 'Daily chat limit reached — the answer below is the rules fallback.' : '';
  const note = [limitNote, data.note].filter(Boolean).join(' ');
  if (noteEl) {
    noteEl.textContent = note;
    noteEl.hidden = !note;
  }
}

// P0-1: the last record rendered in #section-strategies (P0-2). The
// 503 note references its runId when it is the recorded fixture
// analysis for the mint just analyzed — never invented, only read
// from a record this page actually loaded.
let lastStrategiesRecord = null;

// G-1 (D-4 Workstream B): central in-flight guard for runAnalysis.
// ONE module-level flag is the authoritative guard — NOT the disabled
// state of any button, because renderRadar replaces the Radar rows
// on every sort/filter/search and a re-render can drop a row
// button's disabled state mid-run. Checked FIRST in runAnalysis
// (before the empty-mint check); set before the fetch; reset ONLY
// in the finally block, so no path — including a network throw —
// can leave it stuck. No queue: an ignored request is never run later.
let analysisInFlight = false;

// G-2 (D-4 Workstream C): the last Analysis record successfully
// DISPLAYED by runAnalysis (after the GET re-read). The ONLY source
// is the stored record rendered by renderAnalysisRecord — never the
// POST body. Used ONLY as the chat fallback when the question names
// no explicit mint or runId (Explicit Context Precedence rule 4).
// NEVER updated on any failure path (re-read failure, 503, 400, 429,
// network throw), so a failed analysis cannot damage the last valid
// context. Never read by the Strategies panel (that uses
// lastStrategiesRecord, a different record).
let lastAnalysisMint = null;
let lastAnalysisRunId = null;

// G-2: strict runId recognizer. runIds are generated by generateRunId
// (src/analysis/analyze.ts) as `analysis-<ISO 8601 UTC with
// millis>-<6 lowercase hex>`. Anything that does not match exactly
// is NOT a runId — a loose pattern would misread ordinary words
// (R12: the bare word "analysis" must never count as a runId).
const RUN_ID_RE = /\banalysis-\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z-[0-9a-f]{6}\b/;
function runIdFromQuestion(q) {
  const m = (q || '').match(RUN_ID_RE);
  return m ? m[0] : null;
}

// P0-2: Strategies panel — renders ONE stored AnalysisRecord verbatim.
// Data comes only from GET /api/analysis/:runId (D1, no new route).
// Render-only: the status is never recomputed in the browser, only
// displayed. All record strings go through textContent, never innerHTML,
// so they are shown word-for-word and cannot inject markup. The RO-01 /
// RO-02 line in the markup is static text reflecting the current config
// (absoluteLiquidityThresholdUsd and momentum.* are null in
// config/analysis.json); it is not derived from the record, because the
// dashboard has no config source.
function renderStrategiesRecord(record) {
  const panel = document.getElementById('section-strategies');
  if (!panel || !record || typeof record !== 'object') return;
  if (typeof record.runId === 'string' && record.runId.length > 0) lastStrategiesRecord = record;
  const setText = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
  setText('strat-status', typeof record.status === 'string' ? record.status : '—');
  setText('strat-mint', typeof record.mint === 'string' ? record.mint : '—');
  setText('strat-runid', typeof record.runId === 'string' && record.runId.length > 0 ? `(run ${record.runId})` : '');
  setText('strat-pools', typeof record.validPoolCount === 'number' ? String(record.validPoolCount) : '—');
  const prov = [record.endpoint, record.fetchedAt, record.freshness].filter(v => typeof v === 'string' && v.length > 0);
  setText('strat-provenance', prov.length ? prov.join(' · ') : '—');
  // P0-5b: the source label comes ONLY from the stored record.origin.
  // source, endpoint, URL, and server mode are NEVER read for it.
  // A legacy record without origin reads as 'Origin unknown'.
  const originLabel =
    record.origin === 'live' ? 'Live'
    : record.origin === 'fixture' ? 'Fixture'
    : 'Origin unknown';
  setText('strat-origin', originLabel);
  // Quote metadata verbatim when a quote was taken; "no quote taken"
  // (not an ambiguous "—") when the record carries none.
  setText('strat-quote', record.quote ? JSON.stringify(record.quote) : 'no quote taken');
  setText('strat-failure', typeof record.failureReason === 'string' ? record.failureReason : '');
  const failureRow = document.getElementById('strat-failure-row');
  if (failureRow) failureRow.hidden = typeof record.failureReason !== 'string' || record.failureReason.length === 0;
  const versions = [record.scorerVersion, record.analysisRuleVersion, record.policyVersion].filter(v => typeof v === 'string' && v.length > 0);
  setText('strat-versions', versions.length ? versions.join(' · ') : '—');
  const reasonsEl = document.getElementById('strat-reasons');
  if (reasonsEl) {
    reasonsEl.innerHTML = '';
    const reasons = Array.isArray(record.reasons) ? record.reasons : [];
    reasons.forEach(r => {
      const li = document.createElement('li');
      li.textContent = r;
      reasonsEl.appendChild(li);
    });
    if (reasons.length === 0) {
      const li = document.createElement('li');
      li.textContent = '—';
      reasonsEl.appendChild(li);
    }
  }
  const emptyEl = document.getElementById('strat-empty');
  if (emptyEl) emptyEl.hidden = true;
  const bodyEl = document.getElementById('strat-body');
  if (bodyEl) bodyEl.hidden = false;
}

async function fetchStrategiesRecord(runId) {
  try {
    const resp = await fetch(`/api/analysis/${encodeURIComponent(runId)}`);
    if (!resp.ok) return; // Leave the panel unchanged — never fabricate.
    renderStrategiesRecord(await resp.json());
  } catch { /* leave the panel unchanged */ }
}

// P0-1: Analysis trigger (Radar → Analyze). The dashboard POSTs the
// mint to the existing POST /api/analyze route and renders the STORED
// record (GET /api/analysis/:runId) — never the POST body alone, never
// a recomputed status. All record strings go through textContent,
// never innerHTML. Errors are shown honestly: 503 means no CoinGecko
// credentials (the recorded fixture is the fallback, never a fake
// result); 400 is a validation message; 429 is the rate limit.
function showAnalysisNote(message) {
  const noteEl = document.getElementById('analysis-note');
  if (!noteEl) return;
  noteEl.textContent = message || '';
  noteEl.hidden = !message;
}

function renderAnalysisRecord(record) {
  const panel = document.getElementById('section-analysis');
  if (!panel || !record || typeof record !== 'object') return;
  const setText = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
  setText('analysis-status', typeof record.status === 'string' ? record.status : '—');
  setText('analysis-mint-out', typeof record.mint === 'string' ? record.mint : '—');
  setText('analysis-runid', typeof record.runId === 'string' && record.runId.length > 0 ? `(run ${record.runId})` : '');
  setText('analysis-pools', typeof record.validPoolCount === 'number' ? String(record.validPoolCount) : '—');
  const prov = [record.endpoint, record.fetchedAt, record.freshness].filter(v => typeof v === 'string' && v.length > 0);
  setText('analysis-provenance', prov.length ? prov.join(' · ') : '—');
  // P0-5b: the source label comes ONLY from the stored record.origin.
  const originLabel =
    record.origin === 'live' ? 'Live'
    : record.origin === 'fixture' ? 'Fixture'
    : 'Origin unknown';
  setText('analysis-origin', originLabel);
  const reasonsEl = document.getElementById('analysis-reasons');
  if (reasonsEl) {
    reasonsEl.innerHTML = '';
    const reasons = Array.isArray(record.reasons) ? record.reasons : [];
    reasons.forEach(r => {
      const li = document.createElement('li');
      li.textContent = r;
      reasonsEl.appendChild(li);
    });
    if (reasons.length === 0) {
      const li = document.createElement('li');
      li.textContent = '—';
      reasonsEl.appendChild(li);
    }
  }
  const emptyEl = document.getElementById('analysis-empty');
  if (emptyEl) emptyEl.hidden = true;
  const bodyEl = document.getElementById('analysis-body');
  if (bodyEl) bodyEl.hidden = false;
  showAnalysisNote('');
}

async function runAnalysis(mint) {
  const input = document.getElementById('analyze-mint');
  const runBtn = document.getElementById('analyze-run');
  // G-1: central in-flight guard — checked first, before the
  // empty-mint check: "still running" is the truer fact while a run
  // is in flight. No queue: an ignored request is never executed later.
  if (analysisInFlight) {
    showAnalysisNote('An analysis is already running — please wait for it to finish.');
    return;
  }
  const m = (mint || '').trim();
  if (!m) {
    showAnalysisNote('Paste a mint address first.');
    return;
  }
  if (input) input.value = m;
  if (runBtn) runBtn.disabled = true;
  if (input) input.disabled = true;
  // G-1: row buttons are disabled for UX, but the flag above is the
  // authoritative guard — a Radar re-render can drop their disabled
  // state mid-run, the flag cannot be dropped.
  document.querySelectorAll('.analyze-btn').forEach((b) => { b.disabled = true; });
  analysisInFlight = true;
  showAnalysisNote('Analyzing…');
  try {
    const resp = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mint: m }),
    });
    let data = null;
    try { data = await resp.json(); } catch { data = null; }
    if (resp.status === 200 && data && typeof data.runId === 'string' && data.runId.length > 0) {
      // Render the STORED record, not the POST body: the panel must
      // equal the HTTP response AND the stored record. If the re-read
      // fails, fail closed — never render an unverified result.
      const storedResp = await fetch(`/api/analysis/${encodeURIComponent(data.runId)}`);
      if (!storedResp.ok) {
        showAnalysisNote('Analysis ran but the stored record could not be read back — try again.');
        return;
      }
      const stored = await storedResp.json();
      renderAnalysisRecord(stored);
      // G-2: store the chat fallback context from the DISPLAYED
      // record only — never from the POST body. The record was just
      // re-read from storage and rendered, so its runId/mint are
      // real. Also enables the "Ask AI Chat about this result"
      // button: a record is now displayed to ask about.
      if (typeof stored.mint === 'string' && stored.mint.length > 0 && typeof stored.runId === 'string' && stored.runId.length > 0) {
        lastAnalysisMint = stored.mint;
        lastAnalysisRunId = stored.runId;
        const askBtn = document.getElementById('analyze-ask-chat');
        if (askBtn) askBtn.disabled = false;
      }
      // P0-2: the run's record also feeds the Strategies panel.
      fetchStrategiesRecord(data.runId);
      return;
    }
    if (resp.status === 503) {
      // Honest 503 (plan E-P0-1 (b)): no CoinGecko credentials — the
      // demo runs on the recorded fixture. Never a fake result, never
      // a generic error. The Strategies runId is shown ONLY when the
      // Strategies record's mint equals the mint just requested
      // (checked below); otherwise the neutral fallback claims
      // nothing about a record for this mint.
      let msg = 'CoinGecko credentials are unavailable (HTTP 503 COINGECKO_UNAVAILABLE) — no CoinGecko credentials — demo runs on the recorded fixture.';
      const known = lastStrategiesRecord;
      if (known && known.mint === m && typeof known.runId === 'string' && known.runId.length > 0) {
        const kind = known.origin === 'fixture' ? 'fixture' : 'recorded';
        msg += ` The ${kind} analysis (run ${known.runId}) is shown in the Strategies panel.`;
      } else {
        // No runId here: the Strategies record (if any) is for a
        // different mint, or none is loaded. Never claim a record
        // belongs to the mint just requested.
        msg += ' No recorded analysis for this mint is shown in the Strategies panel.';
      }
      showAnalysisNote(msg);
      return;
    }
    if (resp.status === 400) {
      const detail = (data && typeof data.message === 'string' && data.message.length > 0) ? data.message : 'mint must be a base58 address (32 bytes)';
      const code = (data && typeof data.error === 'string' && data.error.length > 0) ? data.error : 'INVALID_REQUEST';
      showAnalysisNote(`Invalid mint address (HTTP 400 ${code}): ${detail}`);
      return;
    }
    if (resp.status === 429) {
      showAnalysisNote('Analysis rate limited (HTTP 429 ANALYZE_RATE_LIMITED) — at most 6 per minute. Try again shortly.');
      return;
    }
    const code = (data && typeof data.error === 'string' && data.error.length > 0) ? ` ${data.error}` : '';
    showAnalysisNote(`Analysis request failed (HTTP ${resp.status}${code}) — try again.`);
  } catch {
    showAnalysisNote('Guardian backend is unavailable — start the local server (npm run build && node dist/src/server/main.js) and retry.');
  } finally {
    // G-1: the ONLY reset of the in-flight flag — every path, success
    // or failure (including a network throw), releases the guard.
    analysisInFlight = false;
    if (runBtn) runBtn.disabled = false;
    if (input) input.disabled = false;
    document.querySelectorAll('.analyze-btn').forEach((b) => { b.disabled = false; });
  }
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The backend resolves the stored AnalysisRecord ONLY from the mint /
// runId in the request body (never from the question text), and the
// page has no mint/runId inputs — so the mint is derived from what
// the user already supplied in the question, using only data this
// page already holds. 1) a base58 mint pasted verbatim in the
// question; 2) a token symbol/name that matches exactly ONE token in
// the already-loaded radar snapshot (ambiguous matches send no mint,
// so a wrong record's status is never attached). Returns null when
// no mint can be identified.
function mintFromQuestion(q) {
  const text = q || '';
  const verbatim = text.match(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/);
  if (verbatim) return verbatim[0];
  const radar = chatData.radar;
  if (radar && Array.isArray(radar.tokens)) {
    const s = text.toLowerCase();
    const hits = radar.tokens.filter(t => {
      const sym = (t.symbol || '').toLowerCase();
      const name = (t.name || '').toLowerCase();
      if (sym && new RegExp(`\\b${escapeRegExp(sym)}\\b`).test(s)) return true;
      if (name && s.includes(name)) return true;
      return false;
    });
    if (hits.length === 1 && typeof hits[0].mint === 'string' && hits[0].mint) return hits[0].mint;
  }
  return null;
}

async function postChat(body) {
  const resp = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await resp.json(); } catch { data = null; }
  return { resp, data };
}

async function askChat() {
  const input = document.getElementById('chat-q');
  const out = document.getElementById('chat-out');
  const sendBtn = document.getElementById('chat-send');
  const question = (input.value || '').trim();
  if (!question) {
    out.textContent = 'Type a question first.';
    return;
  }
  sendBtn.disabled = true;
  out.textContent = 'Asking the Guardian backend…';
  try {
    // G-2/G-7 + Explicit Context Precedence (D-4 Workstream C).
    // Explicit context from the question text ALWAYS wins over the
    // last-displayed-Analysis fallback, and the fallback is added
    // ONLY when the question carries NEITHER an explicit mint NOR
    // an explicit runId (rule 4). The backend resolves runId first
    // (runId wins over mint there too), so sending both explicit
    // values is safe: the record used is the runId's record
    // (rule 5). No context at all sends { question } only — the
    // existing no-context behavior (rule 3 / P0-3).
    const explicitMint = mintFromQuestion(question);
    const explicitRunId = runIdFromQuestion(question);
    const body = { question };
    if (explicitRunId) body.runId = explicitRunId;
    if (explicitMint) body.mint = explicitMint;
    if (!explicitRunId && !explicitMint && lastAnalysisRunId) {
      body.runId = lastAnalysisRunId;
      if (lastAnalysisMint) body.mint = lastAnalysisMint;
    }
    // Track whether the request that produced this response carried
    // a mint: the 400 retry below re-sends question-only.
    let mintSent = Boolean(body.mint);
    let { resp, data } = await postChat(body);
    // The 400 question-only retry exists for a mint DERIVED from the
    // question that the server rejects (e.g. a word that looked
    // like a mint). It must NEVER fire when the request carried an
    // explicit runId: a 400 there is an honest error about the
    // requested record, and a retry would silently substitute the
    // fallback record (R11). It also never fires for a fallback
    // request: fallback values come from a stored record, so they
    // cannot be mis-derived — a 400 there is a real error.
    if (resp.status === 400 && explicitMint && !explicitRunId) {
      ({ resp, data } = await postChat({ question }));
      mintSent = false;
    }
    // 200 and 429 both carry the same JSON shape with a fallback
    // answer; render it whenever a usable answer is present.
    if (data && typeof data.answer === 'string') {
      renderChatResponse(data, mintSent);
      // P0-2: the chat response carries the record's runId; fetch the
      // full stored record and render it verbatim in the Strategies
      // panel. No runId (no record) leaves the panel unchanged.
      if (typeof data.runId === 'string' && data.runId.length > 0) fetchStrategiesRecord(data.runId);
      return;
    }
    // Honest error display (G-2/G-7, R11): a 404 for an explicit
    // runId — or for the fallback runId — is NOT "backend
    // unavailable" and must never be retried with the fallback.
    // Show the server's not-found message verbatim, and clear the
    // status line: no record was used, so a stale runId/status from
    // an earlier answer must not stay on show.
    if (resp.status === 404) {
      const detail = data && typeof data.message === 'string' && data.message.length > 0 ? data.message : 'no analysis record found';
      out.textContent = `No analysis record found (HTTP 404 NOT_FOUND): ${detail}`;
      clearChatRecordLine();
      return;
    }
    // A 400 that survives (or was never eligible for) the retry is
    // an honest request error, not a backend outage: show it.
    if (resp.status === 400) {
      const code = data && typeof data.error === 'string' && data.error.length > 0 ? data.error : 'INVALID_REQUEST';
      const detail = data && typeof data.message === 'string' && data.message.length > 0 ? data.message : 'invalid request';
      out.textContent = `Invalid chat request (HTTP 400 ${code}): ${detail}`;
      clearChatRecordLine();
      return;
    }
    throw new Error(`chat request failed: HTTP ${resp.status}`);
  } catch {
    out.textContent = CHAT_UNAVAILABLE;
  } finally {
    sendBtn.disabled = false;
  }
}

// G-2: no record was used for this answer, so the runId/status line
// must not keep showing a stale record from an earlier answer.
function clearChatRecordLine() {
  const statusEl = document.getElementById('chat-status');
  const runIdEl = document.getElementById('chat-runid');
  const noteEl = document.getElementById('chat-note');
  if (statusEl) statusEl.textContent = '—';
  if (runIdEl) runIdEl.textContent = '';
  if (noteEl) { noteEl.textContent = ''; noteEl.hidden = true; }
}
document.getElementById('chat-send').addEventListener('click', askChat);

// G-7 (D-4 Workstream C): "Ask AI Chat about this result" — focus
// ONLY. It never starts an analysis and sends no request of any
// kind; the chat fallback context already points at the displayed
// record (stored by runAnalysis). The button starts disabled and is
// enabled by runAnalysis when a record is displayed, so it can
// never link an empty context.
const askChatBtn = document.getElementById('analyze-ask-chat');
if (askChatBtn) askChatBtn.addEventListener('click', () => {
  const chatSection = document.getElementById('section-chat');
  if (chatSection && typeof chatSection.scrollIntoView === 'function') chatSection.scrollIntoView();
  const chatQ = document.getElementById('chat-q');
  if (chatQ) chatQ.focus();
});

// P0-1 wiring: mint input + Analyze button, and the per-row Analyze
// buttons in the Radar table. The row handler is delegated on the
// tbody: renderRadar replaces the rows on every sort/filter/search,
// so per-button listeners would die on the next render.
const analyzeRunBtn = document.getElementById('analyze-run');
if (analyzeRunBtn) analyzeRunBtn.addEventListener('click', () => {
  const input = document.getElementById('analyze-mint');
  runAnalysis(input ? input.value : '');
});
const analyzeMintInput = document.getElementById('analyze-mint');
if (analyzeMintInput) analyzeMintInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    runAnalysis(analyzeMintInput.value);
  }
});
const radarTbody = document.getElementById('radar');
if (radarTbody) radarTbody.addEventListener('click', (ev) => {
  const btn = ev.target && ev.target.closest ? ev.target.closest('.analyze-btn') : null;
  if (!btn) return;
  runAnalysis(btn.getAttribute('data-mint') || '');
});
load();

