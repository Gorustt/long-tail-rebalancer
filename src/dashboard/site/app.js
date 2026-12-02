/* Reads state/state.json + state/decisions.jsonl from the repo (committed by
   the agent cron) and renders holdings, drift, breaker state, decision log. */
async function load() {
  try {
    const state = await (await fetch('../state/state.json')).json();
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
    const logText = await (await fetch('../state/decisions.jsonl')).text();
    document.getElementById('log').textContent = logText.split('\n').filter(Boolean).slice(-10).join('\n') || 'No decisions yet.';
  } catch (e) {
    document.getElementById('meta').textContent = 'No state yet — the agent has not run. See README for setup.';
    document.getElementById('log').textContent = String(e);
  }
}
load();
