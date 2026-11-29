/**
 * WINGO V234 ENGINE — 24/7 Test Runner (Node.js)
 * ------------------------------------------------------------
 * Pulls the live WinGo 30s feed, predicts the NEXT period,
 * auto-settles predictions, and keeps running forever.
 *
 * Run:  node wingo_engine.js
 * ------------------------------------------------------------
 */

'use strict';

/* ============================================================
   CONFIG
   ============================================================ */
const CONFIG = {
  MODE: 30, // 30 or 60
  API: {
    30: 'https://draw.ar-lottery01.com/WinGo/WinGo_30S/GetHistoryIssuePage.json?pageNo=1&pageSize=100',
    60: 'https://draw.ar-lottery01.com/WinGo/WinGo_1M/GetHistoryIssuePage.json?pageNo=1&pageSize=100'
  },
  REFRESH_MS: 8000,          // poll feed every 8s
  FETCH_TIMEOUT_MS: 12000,
  MAX_HISTORY: 100,
  STORAGE_FILE: './wingo_v234_state.json', // persistence file
  TZ: 'Asia/Kolkata'
};

/* ============================================================
   CORE HELPERS (mirrors Python V234)
   ============================================================ */
function classify(n) {
  return Number(n) <= 4 ? 'SMALL' : 'BIG';
}

function colorOf(n) {
  if (n === 0) return 'VIOLET+RED';
  if (n === 5) return 'GREEN+RED';
  if ([1, 3, 7, 9].includes(n)) return 'GREEN';
  return 'RED';
}

function normalizePeriod(value) {
  const digits = String(value == null ? '' : value).replace(/\D/g, '');
  if (!digits) return '';
  return digits.slice(-7).padStart(7, '0');
}

function nextPeriodFromFeed(latestNormalized) {
  if (!latestNormalized || !/^\d{7}$/.test(latestNormalized)) return '';
  try {
    return (BigInt(latestNormalized) + 1n).toString().padStart(7, '0');
  } catch (_) {
    return '';
  }
}

/* ============================================================
   FEED PARSER
   ============================================================ */
function extractRows(json) {
  const candidates = [];

  const walk = (obj) => {
    if (Array.isArray(obj)) {
      if (obj.length && obj.every(x => x && typeof x === 'object')) {
        candidates.push(obj);
      }
      obj.slice(0, 5).forEach(walk);
    } else if (obj && typeof obj === 'object') {
      Object.values(obj).forEach(walk);
    }
  };

  walk(json);

  for (const arr of candidates) {
    const out = [];
    const seen = new Set();

    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;

      const rawPeriod =
        item.issueNumber ?? item.issue ?? item.period ?? item.drawNumber ?? item.expect;
      let rawNum =
        item.number ?? item.openNumber ?? item.result ?? item.drawResult;

      if (typeof rawNum === 'string' && rawNum.includes(',')) {
        rawNum = rawNum.split(',')[0];
      }

      const num = parseInt(rawNum, 10);
      if (!Number.isInteger(num) || num < 0 || num > 9) continue;

      const fullPeriod = String(rawPeriod == null ? '' : rawPeriod).trim();
      const period = normalizePeriod(fullPeriod);
      if (!period || seen.has(period)) continue;

      seen.add(period);
      out.push({ period, fullPeriod, num, size: classify(num) });
    }

    if (out.length) return out;
  }

  return [];
}

/* ============================================================
   PERSISTENCE (file-based for Node)
   ============================================================ */
const fs = require('fs');

let predictionHistory = [];

function loadState() {
  try {
    if (fs.existsSync(CONFIG.STORAGE_FILE)) {
      const raw = fs.readFileSync(CONFIG.STORAGE_FILE, 'utf8');
      const saved = JSON.parse(raw);
      predictionHistory = Array.isArray(saved.predictionHistory)
        ? saved.predictionHistory.slice(0, CONFIG.MAX_HISTORY)
        : [];
    }
  } catch (e) {
    predictionHistory = [];
  }
}

function saveState() {
  try {
    fs.writeFileSync(
      CONFIG.STORAGE_FILE,
      JSON.stringify({ predictionHistory: predictionHistory.slice(0, CONFIG.MAX_HISTORY) }, null, 2)
    );
  } catch (e) {
    /* ignore write errors */
  }
}

/* ============================================================
   FETCH
   ============================================================ */
let isFetching = false;
let lastFetchAt = 0;
let lastError = '';
let draws = [];

async function fetchHistory() {
  if (isFetching) return;
  isFetching = true;

  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), CONFIG.FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(CONFIG.API[CONFIG.MODE], {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    });

    if (!res.ok) throw new Error('HTTP ' + res.status);

    const json = await res.json();
    const rows = extractRows(json);

    if (!rows.length) throw new Error('No valid draw rows in response');

    draws = rows.slice(0, 100);
    lastFetchAt = Date.now();
    lastError = '';

    settlePredictions();
    buildPrediction();

    const latest = draws[0];
    const latestPeriod = latest ? latest.period : '-';
    const latestNum = latest ? latest.num : '-';
    const latestSize = latest ? latest.size : '-';

    log(
      `LIVE  ${new Date(lastFetchAt).toLocaleTimeString()}  ` +
      `latest=${latestPeriod} (${latestNum} ${latestSize})  ` +
      `preds=${predictionHistory.length}`
    );
  } catch (err) {
    lastError = err && err.name === 'AbortError' ? 'Timeout' : err.message || 'Unknown error';
    logError(`API error: ${lastError}`);
  } finally {
    clearTimeout(t);
    isFetching = false;
  }
}

/* ============================================================
   PREDICTION
   ============================================================ */
function latestFiveChronological() {
  const unique = new Map();
  for (const d of draws) {
    if (d.period) unique.set(d.period, d.num);
  }
  const sorted = [...unique.entries()].sort((a, b) => Number(a[0]) - Number(b[0]));
  return sorted.slice(-5);
}

function buildPrediction() {
  const lastFive = latestFiveChronological();

  if (lastFive.length < 5) {
    log('WAIT  not enough draws yet (' + lastFive.length + '/5)');
    return;
  }

  const nums = lastFive.map(([, n]) => n);
  const result = (nums[0] + 8 * nums[2] + nums[4]) % 10;
  const bs = classify(result);
  const color = colorOf(result);
  const latestPeriod = lastFive[lastFive.length - 1][0];
  const nextPeriod = nextPeriodFromFeed(latestPeriod);

  log(
    `PREDICT  next=${nextPeriod}  #${result}  ${color}  ${bs}`
  );

  if (nextPeriod && !predictionHistory.some(p => p.period === nextPeriod)) {
    predictionHistory.unshift({
      period: nextPeriod,
      predicted: bs,
      predictedNum: result,
      actual: null,
      actualNum: null,
      result: 'pending',
      createdAt: Date.now()
    });
    predictionHistory = predictionHistory.slice(0, CONFIG.MAX_HISTORY);
    saveState();
  }
}

/* ============================================================
   SETTLEMENT
   ============================================================ */
function settlePredictions() {
  const byPeriod = new Map(draws.map(d => [d.period, d]));
  const oldest = draws.length ? BigInt(draws[draws.length - 1].period) : null;
  let changed = false;

  predictionHistory = predictionHistory.filter(p => {
    if (p.result !== 'pending') return true;

    const actual = byPeriod.get(p.period);

    if (actual) {
      p.actual = actual.size;
      p.actualNum = actual.num;
      p.result = p.predicted === actual.size ? 'win' : 'loss';
      changed = true;

      const emoji = p.result === 'win' ? '✅ WIN' : '❌ LOSS';
      log(
        `SETTLE  ${p.period}  pred=${p.predicted}(${p.predictedNum})  ` +
        `actual=${actual.size}(${actual.num})  ${emoji}`
      );
      return true;
    }

    if (oldest && /^\d{7}$/.test(p.period) && BigInt(p.period) < oldest) {
      changed = true;
      return false; // prune unresolvable
    }

    return true;
  });

  if (changed) saveState();
}

/* ============================================================
   LOGGING
   ============================================================ */
function ts() {
  return new Date().toLocaleString('en-IN', { timeZone: CONFIG.TZ });
}

function log(msg) {
  console.log(`[${ts()}] ${msg}`);
}

function logError(msg) {
  console.error(`[${ts()}] ${msg}`);
}

function printStats() {
  const settled = predictionHistory.filter(h => h.result !== 'pending');
  const wins = settled.filter(h => h.result === 'win').length;
  const acc = settled.length ? ((wins / settled.length) * 100).toFixed(1) + '%' : '--';

  const bigs = draws.filter(r => r.size === 'BIG').length;
  const bigRatio = draws.length ? ((bigs / draws.length) * 100).toFixed(1) + '%' : '--';

  console.log('\n────────── STATS ──────────');
  console.log(`  Draws cached : ${draws.length}`);
  console.log(`  Predictions  : ${predictionHistory.length}`);
  console.log(`  Settled      : ${settled.length}`);
  console.log(`  Wins         : ${wins}`);
  console.log(`  Accuracy     : ${acc}`);
  console.log(`  BIG ratio    : ${bigRatio}`);
  console.log(`  Last error   : ${lastError || 'none'}`);
  console.log('───────────────────────────\n');
}

/* ============================================================
   MAIN LOOP — runs 24/7
   ============================================================ */
function startTimer() {
  // Align to real draw clock
  const now = Date.now();
  const countdown = CONFIG.MODE - Math.floor((now / 1000) % CONFIG.MODE);
  const m = Math.floor(countdown / 60);
  const s = countdown % 60;
  log(`⏳ Next round in ${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`);
}

async function main() {
  log('════════════════════════════════════════════');
  log('  WINGO V234 ENGINE — 24/7 TEST RUNNER');
  log(`  Mode: ${CONFIG.MODE}s  |  Refresh: ${CONFIG.REFRESH_MS}ms`);
  log('════════════════════════════════════════════');

  loadState();

  // Initial fetch
  await fetchHistory();
  startTimer();

  // Poll feed
  setInterval(fetchHistory, CONFIG.REFRESH_MS);

  // Stats every 60s
  setInterval(() => {
    printStats();
    startTimer();
  }, 60000);

  // Graceful shutdown
  process.on('SIGINT', () => {
    log('🛑 Shutting down, saving state…');
    saveState();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    saveState();
    process.exit(0);
  });
  process.on('uncaughtException', (err) => {
    logError('Uncaught: ' + err.message);
  });
  process.on('unhandledRejection', (err) => {
    logError('Unhandled: ' + (err && err.message));
  });
}

main();