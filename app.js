// ── State ────────────────────────────────────────────────────────────────────

const STORAGE_KEY = 'portfolio-tracker-v1';

let state = {
  calibrationPoints: [],   // [{ date: 'YYYY-MM-DD', value: number }]
  goal: null,              // { targetValue: number, targetDate: 'YYYY-MM-DD' }
};

let chart = null;

// ── Persistence ──────────────────────────────────────────────────────────────

function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) state = JSON.parse(raw);
  } catch {}
}

// ── URL share encoding ────────────────────────────────────────────────────────

function encodeState() {
  return btoa(unescape(encodeURIComponent(JSON.stringify(state))));
}

function decodeState(encoded) {
  return JSON.parse(decodeURIComponent(escape(atob(encoded))));
}

function applyShareParam() {
  const hash = window.location.hash.slice(1);
  const params = new URLSearchParams(hash);
  const s = params.get('s');
  if (s) {
    try {
      state = decodeState(s);
      saveState();
      // Clean URL
      history.replaceState(null, '', window.location.pathname);
      showToast('Shared portfolio loaded.');
    } catch {
      showToast('Could not load shared data.', true);
    }
  }
}

// ── Portfolio maths ───────────────────────────────────────────────────────────

const CASH_WEIGHT = 0.9;
const EQUITY_WEIGHT = 0.1;
const CASH_ANNUAL_RATE = 0.04;
const CASH_DAILY = Math.pow(1 + CASH_ANNUAL_RATE, 1 / 365);

function projectPortfolio(startDate, startValue, marketReturns) {
  // marketReturns: [{ date: 'YYYY-MM-DD', cumulativeReturn: number }]
  // Returns: [{ date, value }] from startDate through all return dates
  if (!marketReturns.length) return [];

  const points = [];
  const base = new Date(startDate);

  marketReturns.forEach(mr => {
    const d = new Date(mr.date);
    if (d < base) return;
    const daysDiff = (d - base) / 86400000;
    const cashGrowth = Math.pow(CASH_DAILY, daysDiff);
    const equityGrowth = mr.cumulativeReturn;
    const portfolioGrowth = CASH_WEIGHT * cashGrowth + EQUITY_WEIGHT * equityGrowth;
    points.push({ date: mr.date, value: startValue * portfolioGrowth });
  });

  return points;
}

// ── Market data fetching ──────────────────────────────────────────────────────

let cachedMarketData = null;
let cachedRange = null;

// Tickers to try in order (FTSE Developed World proxies on Yahoo Finance)
const EQUITY_TICKERS = ['VEVE.L', 'IWRD.L', 'SWRD.L'];
// CORS proxies to try in order
const CORS_PROXIES = [
  url => `https://corsproxy.io/?url=${encodeURIComponent(url)}`,
  url => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
];

async function fetchWithProxy(url) {
  for (const proxy of CORS_PROXIES) {
    try {
      const resp = await fetch(proxy(url), { signal: AbortSignal.timeout(10000) });
      if (resp.ok) return resp;
    } catch {}
  }
  throw new Error('All proxies failed');
}

async function fetchMarketData(from, to) {
  const key = `${from}|${to}`;
  if (cachedRange === key && cachedMarketData) return cachedMarketData;

  const fromTs = Math.floor(new Date(from).getTime() / 1000);
  const toTs = Math.floor(new Date(to).getTime() / 1000) + 86400;

  setStatus('Fetching market data…');

  for (const ticker of EQUITY_TICKERS) {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?interval=1d&period1=${fromTs}&period2=${toTs}`;
      const resp = await fetchWithProxy(url);
      const data = await resp.json();
      const result = data?.chart?.result?.[0];
      if (!result) continue;

      const timestamps = result.timestamp || [];
      const closes = result.indicators?.adjclose?.[0]?.adjclose
                  || result.indicators?.quote?.[0]?.close || [];

      if (timestamps.length < 2) continue;

      const prices = [];
      for (let i = 0; i < timestamps.length; i++) {
        if (closes[i] != null) {
          prices.push({ date: new Date(timestamps[i] * 1000).toISOString().slice(0, 10), close: closes[i] });
        }
      }

      const base = prices[0].close;
      const returns = prices.map(p => ({ date: p.date, cumulativeReturn: p.close / base }));

      cachedMarketData = returns;
      cachedRange = key;
      setStatus('');
      return returns;
    } catch {}
  }

  throw new Error('Could not fetch market data. Check your connection and try refreshing.');
}

// ── Build portfolio series ────────────────────────────────────────────────────

async function buildSeries() {
  if (!state.calibrationPoints.length) return [];

  const sorted = [...state.calibrationPoints].sort((a, b) => a.date.localeCompare(b.date));

  // Date range: earliest calibration point → today + 30 days
  const earliest = sorted[0].date;
  const futureDate = new Date();
  futureDate.setDate(futureDate.getDate() + 30);
  const latest = futureDate.toISOString().slice(0, 10);

  let marketReturns;
  try {
    marketReturns = await fetchMarketData(earliest, latest);
  } catch (e) {
    setStatus(`Market data error: ${e.message}`, true);
    return [];
  }

  // For each segment between calibration points, project then splice at next calibration
  const allPoints = new Map(); // date → value (use Map to dedupe)

  for (let i = 0; i < sorted.length; i++) {
    const segStart = sorted[i];
    // Find market returns starting at this calibration date
    const segReturns = normaliseReturns(marketReturns, segStart.date);

    // Project to next calibration date (or end)
    const nextCalDate = sorted[i + 1]?.date ?? null;
    const projected = projectPortfolio(segStart.date, segStart.value, segReturns);

    projected.forEach(pt => {
      if (!nextCalDate || pt.date <= nextCalDate) {
        allPoints.set(pt.date, pt.value);
      }
    });
  }

  // Always include calibration points exactly (override projected)
  sorted.forEach(cp => allPoints.set(cp.date, cp.value));

  return [...allPoints.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, value]) => ({ date, value }));
}

// Re-index market returns so cumulativeReturn=1 at startDate
function normaliseReturns(returns, startDate) {
  const idx = returns.findIndex(r => r.date >= startDate);
  if (idx === -1) return [];
  const base = returns[idx].cumulativeReturn;
  return returns.slice(idx).map(r => ({
    date: r.date,
    cumulativeReturn: r.cumulativeReturn / base,
  }));
}

// ── Goal calculation ──────────────────────────────────────────────────────────

const ASSUMED_ANNUAL_RETURN = 0.07;

function calcGoal(series) {
  if (!state.goal || !series.length) return null;
  const { targetValue, targetDate } = state.goal;
  const today = new Date().toISOString().slice(0, 10);
  const todayPoints = series.filter(p => p.date <= today);
  const latest = todayPoints.length ? todayPoints[todayPoints.length - 1] : series[0];
  const current = latest.value;
  const monthsRemaining = Math.max(
    0.5,
    (new Date(targetDate) - new Date(today)) / (1000 * 60 * 60 * 24 * 30.44)
  );

  // Future value of current portfolio at 7% p.a.
  const monthlyRate = Math.pow(1 + ASSUMED_ANNUAL_RETURN, 1 / 12) - 1;
  const growthFactor = Math.pow(1 + monthlyRate, monthsRemaining);
  const valueFromReturns = current * growthFactor;
  const returnsContribution = valueFromReturns - current;

  // Remaining gap after investment returns (future value of annuity formula)
  const residualGap = targetValue - valueFromReturns;
  // Monthly contribution needed so payments compound to residualGap
  const monthlyContribution = residualGap <= 0
    ? 0
    : residualGap * monthlyRate / (growthFactor - 1);

  return {
    current, targetValue, targetDate, monthsRemaining,
    valueFromReturns, returnsContribution, residualGap, monthlyContribution,
  };
}

// ── Rendering ─────────────────────────────────────────────────────────────────

function fmt(n) {
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP', maximumFractionDigits: 0 }).format(n);
}

function fmtDate(d) {
  return new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function renderCalList() {
  const list = document.getElementById('cal-list');
  list.innerHTML = '';
  const sorted = [...state.calibrationPoints].sort((a, b) => a.date.localeCompare(b.date));
  sorted.forEach((cp, i) => {
    const li = document.createElement('li');
    li.innerHTML = `
      <span><strong>${fmt(cp.value)}</strong></span>
      <span class="entry-info">${fmtDate(cp.date)}</span>
      <button title="Remove" data-date="${cp.date}">×</button>
    `;
    li.querySelector('button').addEventListener('click', () => removeCalPoint(cp.date));
    list.appendChild(li);
  });
}

function renderGoalSummary(goalInfo) {
  const el = document.getElementById('goal-summary');
  if (!goalInfo) { el.classList.add('hidden'); return; }

  const { current, targetValue, targetDate, monthsRemaining,
          valueFromReturns, returnsContribution, residualGap, monthlyContribution } = goalInfo;
  const onTrack = residualGap <= 0;

  el.innerHTML = `
    <div class="stat"><span class="stat-label">Current value</span><span class="stat-value">${fmt(current)}</span></div>
    <div class="stat"><span class="stat-label">Target</span><span class="stat-value">${fmt(targetValue)} by ${fmtDate(targetDate)}</span></div>
    <div class="stat"><span class="stat-label">Months remaining</span><span class="stat-value">${monthsRemaining.toFixed(1)}</span></div>
    <div class="stat-divider"></div>
    <div class="stat"><span class="stat-label">Value from returns (7% p.a.)</span><span class="stat-value positive">+${fmt(returnsContribution)}</span></div>
    <div class="stat"><span class="stat-label">Projected value at target date</span><span class="stat-value">${fmt(valueFromReturns)}</span></div>
    <div class="stat"><span class="stat-label">Remaining gap</span><span class="stat-value ${onTrack ? 'positive' : ''}">${fmt(residualGap)}</span></div>
    <div class="stat-divider"></div>
    <div class="stat"><span class="stat-label">Monthly contributions needed</span>
      <span class="stat-value ${onTrack ? 'positive' : 'negative'}">
        ${onTrack ? 'None needed' : '+' + fmt(monthlyContribution)}
      </span>
    </div>
  `;
  el.classList.remove('hidden');
}

async function renderChart() {
  const series = await buildSeries();
  const today = new Date().toISOString().slice(0, 10);

  const historical = series.filter(p => p.date <= today);
  const projected = series.filter(p => p.date >= today);

  // Goal line
  const goalLine = [];
  if (state.goal && series.length) {
    const first = series[0];
    const last = { date: state.goal.targetDate, value: state.goal.targetValue };
    goalLine.push({ x: first.date, y: first.value });
    goalLine.push({ x: last.date, y: last.value });
  }

  const toXY = arr => arr.map(p => ({ x: p.date, y: Math.round(p.value) }));

  const datasets = [
    {
      label: 'Portfolio (historical)',
      data: toXY(historical),
      borderColor: '#4f8ef7',
      backgroundColor: 'rgba(79,142,247,0.12)',
      fill: true,
      tension: 0.3,
      pointRadius: 0,
      pointHoverRadius: 4,
      borderWidth: 2,
    },
    {
      label: 'Portfolio (projected)',
      data: toXY(projected),
      borderColor: '#4f8ef7',
      borderDash: [6, 4],
      backgroundColor: 'transparent',
      fill: false,
      tension: 0.3,
      pointRadius: 0,
      pointHoverRadius: 4,
      borderWidth: 1.5,
    },
  ];

  if (goalLine.length) {
    datasets.push({
      label: 'Goal',
      data: goalLine,
      borderColor: '#34d399',
      borderDash: [4, 4],
      backgroundColor: 'transparent',
      fill: false,
      pointRadius: 3,
      borderWidth: 1.5,
    });
  }

  // Calibration point markers
  if (state.calibrationPoints.length) {
    const calSeries = state.calibrationPoints.map(cp => ({ x: cp.date, y: cp.value }));
    datasets.push({
      label: 'Calibration',
      data: calSeries,
      borderColor: '#f59e0b',
      backgroundColor: '#f59e0b',
      showLine: false,
      pointRadius: 5,
      pointHoverRadius: 7,
    });
  }

  if (chart) chart.destroy();

  const ctx = document.getElementById('portfolio-chart').getContext('2d');
  chart = new Chart(ctx, {
    type: 'line',
    data: { datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: {
          labels: { color: '#94a3b8', font: { size: 12 }, boxWidth: 20 },
        },
        tooltip: {
          backgroundColor: '#1a1d27',
          borderColor: '#2e3148',
          borderWidth: 1,
          titleColor: '#e2e8f0',
          bodyColor: '#94a3b8',
          callbacks: {
            label: ctx => {
              const v = ctx.parsed.y;
              return ` ${ctx.dataset.label}: ${new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP', maximumFractionDigits: 0 }).format(v)}`;
            },
          },
        },
      },
      scales: {
        x: {
          type: 'time',
          time: { unit: 'month', tooltipFormat: 'dd MMM yyyy' },
          grid: { color: '#2e3148' },
          ticks: { color: '#94a3b8', maxRotation: 0 },
        },
        y: {
          grid: { color: '#2e3148' },
          ticks: {
            color: '#94a3b8',
            callback: v => '£' + (v >= 1000 ? (v / 1000).toFixed(0) + 'k' : v),
          },
        },
      },
    },
  });

  const goalInfo = calcGoal(series);
  renderGoalSummary(goalInfo);
}

// ── State mutations ───────────────────────────────────────────────────────────

function addCalPoint(date, value) {
  state.calibrationPoints = state.calibrationPoints.filter(p => p.date !== date);
  state.calibrationPoints.push({ date, value });
  saveState();
  renderCalList();
  cachedMarketData = null; // bust cache so new range is fetched
  renderChart();
}

function removeCalPoint(date) {
  state.calibrationPoints = state.calibrationPoints.filter(p => p.date !== date);
  saveState();
  renderCalList();
  renderChart();
}

// ── UI helpers ────────────────────────────────────────────────────────────────

function setStatus(msg, isError = false) {
  const el = document.getElementById('chart-status');
  if (!msg) { el.classList.add('hidden'); return; }
  el.textContent = msg;
  el.className = 'status-msg' + (isError ? ' error' : '');
}

function showToast(msg, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.color = isError ? '#f87171' : '#e2e8f0';
  el.classList.remove('hidden');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add('hidden'), 3000);
}

// ── Event wiring ──────────────────────────────────────────────────────────────

document.getElementById('add-cal-btn').addEventListener('click', () => {
  const date = document.getElementById('cal-date').value;
  const value = parseFloat(document.getElementById('cal-value').value);
  if (!date) return showToast('Please enter a date.', true);
  if (isNaN(value) || value <= 0) return showToast('Please enter a valid value.', true);
  addCalPoint(date, value);
  document.getElementById('cal-date').value = '';
  document.getElementById('cal-value').value = '';
  showToast('Calibration point added.');
});

document.getElementById('set-goal-btn').addEventListener('click', () => {
  const targetValue = parseFloat(document.getElementById('goal-value').value);
  const targetDate = document.getElementById('goal-date').value;
  if (isNaN(targetValue) || targetValue <= 0) return showToast('Please enter a valid target value.', true);
  if (!targetDate) return showToast('Please enter a target date.', true);
  state.goal = { targetValue, targetDate };
  saveState();
  showToast('Goal saved.');
  renderChart();
});

document.getElementById('refresh-btn').addEventListener('click', () => {
  cachedMarketData = null;
  renderChart();
  showToast('Refreshing market data…');
});

document.getElementById('share-btn').addEventListener('click', () => {
  const encoded = encodeState();
  const url = `${window.location.origin}${window.location.pathname}#s=${encoded}`;
  navigator.clipboard.writeText(url).then(() => {
    showToast('Share link copied to clipboard!');
  }).catch(() => {
    prompt('Copy this link:', url);
  });
});

// Pre-fill today's date in calibration
document.getElementById('cal-date').value = new Date().toISOString().slice(0, 10);

// ── Boot ──────────────────────────────────────────────────────────────────────

loadState();
applyShareParam();
renderCalList();

// Restore goal inputs if saved
if (state.goal) {
  document.getElementById('goal-value').value = state.goal.targetValue;
  document.getElementById('goal-date').value = state.goal.targetDate;
}

if (state.calibrationPoints.length) {
  renderChart();
}
