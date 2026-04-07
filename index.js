'use strict';

const fp = require('fastify-plugin');
const os = require('node:os');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const DEFAULT_OPTIONS = {
  title: 'Fastify Status',
  path: '/status',
  dataPath: '/status/data',
  healthPath: '/status/health',
  ignoreStartsWith: '/status',
  sampleInterval: 1000,
  spans: [
    { interval: 1, retention: 60 },
    { interval: 5, retention: 60 },
    { interval: 15, retention: 60 }
  ],
  chartVisibility: {
    cpu: true,
    mem: true,
    load: true,
    heap: true,
    eventLoop: true,
    responseTime: true,
    rps: true,
    statusCodes: true
  },
  healthChecks: [],
  authToken: '',
  authFrom: 'header',
  authHeaderName: 'x-monitor-key',
  authQueryName: 'token'
};

function mergeOptions(options) {
  const merged = {
    ...DEFAULT_OPTIONS,
    ...options,
    chartVisibility: {
      ...DEFAULT_OPTIONS.chartVisibility,
      ...(options && options.chartVisibility ? options.chartVisibility : {})
    }
  };

  merged.spans = (options && Array.isArray(options.spans) && options.spans.length)
    ? options.spans
    : DEFAULT_OPTIONS.spans;
  if (merged.authFrom !== 'query') merged.authFrom = 'header';
  return merged;
}

function normalizeSpans(spans) {
  return spans
    .map((span) => ({
      interval: Number(span.interval) || 1,
      retention: Number(span.retention) || 60,
      os: [],
      responses: []
    }))
    .filter((span) => span.interval > 0 && span.retention > 0);
}

function toMB(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function makeEmptyResponse() {
  return { 2: 0, 3: 0, 4: 0, 5: 0, count: 0, mean: 0, timestamp: Date.now() };
}

function ensureCurrentBucket(span) {
  const now = Date.now();
  const last = span.responses[span.responses.length - 1];
  if (!last || last.timestamp + (span.interval * 1000) <= now) {
    span.responses.push(makeEmptyResponse());
  }
  while (span.responses.length > span.retention) span.responses.shift();
}

async function runHealthChecks(checks) {
  if (!Array.isArray(checks) || checks.length === 0) return [];
  const results = await Promise.allSettled(checks.map(async (item) => {
    const target = typeof item === 'string' ? item : item.url;
    const name = typeof item === 'string' ? item : (item.name || item.url);
    const timeoutMs = typeof item === 'object' && item.timeoutMs ? item.timeoutMs : 2000;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(target, { signal: controller.signal });
      return {
        name,
        url: target,
        status: response.ok ? 'ok' : 'failed',
        statusCode: response.status
      };
    } catch (_err) {
      return { name, url: target, status: 'failed', statusCode: null };
    } finally {
      clearTimeout(timer);
    }
  }));

  return results.map((entry, index) => {
    if (entry.status === 'fulfilled') return entry.value;
    const fallback = checks[index];
    const url = typeof fallback === 'string' ? fallback : fallback.url;
    const name = typeof fallback === 'string' ? fallback : (fallback.name || fallback.url);
    return { name, url, status: 'failed', statusCode: null };
  });
}

function buildHtml({ title, dataPath, authFrom }) {
  const dataPathJson = JSON.stringify(dataPath);
  const authFromJson = JSON.stringify(authFrom);
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    :root {
      --bg: #070b14;
      --panel: #0b0f17;
      --panel-2: #111827;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --border: #1e293b;
      --accent: #60a5fa;
      --accent-2: #22d3ee;
      --ok: #34d399;
      --bad: #f87171;
    }
    body { font-family: Inter, Segoe UI, Arial, sans-serif; margin: 0; padding: 18px; background: #10151d; color: var(--text); }
    h1 { margin: 0 0 14px; font-size: 26px; font-weight: 800; letter-spacing: 0.2px; }
    .toolbar { display: flex; gap: 8px; margin-bottom: 12px; }
    .span-btn { border: 1px solid var(--border); background: var(--panel); color: var(--text); border-radius: 999px; font-size: 12px; padding: 6px 12px; cursor: pointer; }
    .span-btn.active { background: linear-gradient(90deg, var(--accent), var(--accent-2)); color: #031027; font-weight: 700; border-color: transparent; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px; margin-bottom: 14px; }
    .card { background: #0f141c; border: 1px solid #1a2232; border-radius: 12px; padding: 12px; box-shadow: 0 10px 24px rgba(0,0,0,0.35); }
    .k { color: var(--muted); font-size: 12px; margin-bottom: 5px; font-weight: 600; }
    .v { font-size: 20px; font-weight: 700; }
    .dot { width: 9px; height: 9px; border-radius: 999px; display: inline-block; margin-right: 8px; vertical-align: middle; box-shadow: 0 0 0 3px rgba(255,255,255,0.04); }
    .dot-2xx { background: #75D701; }
    .dot-3xx { background: #47b8e0; }
    .dot-4xx { background: #ffc952; }
    .dot-5xx { background: #E53A40; }
    .charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 10px; margin-top: 12px; }
    .chart-row { display: grid; grid-template-columns: 84px 1fr; gap: 10px; align-items: stretch; }
    .chart-stats { font-size: 11px; color: var(--muted); line-height: 1.45; border-right: 1px dashed var(--border); padding-right: 8px; }
    .chart-stats div { margin-bottom: 4px; }
    canvas { width: 100%; height: 150px; background: #0f141c; border-radius: 8px; border: 1px solid var(--border); }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; background: #0f141c; border-radius: 12px; overflow: hidden; border: 1px solid #334155; box-shadow: inset 0 0 0 1px rgba(148,163,184,0.08); }
    thead { background: #141b25; }
    th { color: #cbd5e1; border-bottom: 1px solid #3b475b; font-weight: 700; }
    th, td { padding: 10px; border-bottom: 1px solid #273244; text-align: left; font-size: 12px; }
    tbody tr:nth-child(even) { background: #121925; }
    tbody tr:hover { background: #182133; }
    .ok { color: var(--ok); font-weight: 700; }
    .failed { color: var(--bad); font-weight: 700; }
  </style>
</head>
<body>
  <h1>${title}</h1>
  <div class="toolbar" id="spanToolbar"></div>
  <div class="grid">
    <div class="card"><div class="k">CPU/Load Average (%)</div><div class="v" id="cpu">-</div></div>
    <div class="card"><div class="k">Memory Usage (MB)</div><div class="v" id="rss">-</div></div>
    <div class="card"><div class="k">Heap Used MB</div><div class="v" id="heap">-</div></div>
    <div class="card"><div class="k">Event Loop Delay (ms)</div><div class="v" id="loop">-</div></div>
    <div class="card"><div class="k">Response Time (ms)</div><div class="v" id="rt">-</div></div>
    <div class="card"><div class="k">RPS</div><div class="v" id="rps">-</div></div>
  </div>
  <div class="grid">
    <div class="card"><div class="k"><span class="dot dot-2xx"></span>2xx Total</div><div class="v" id="t2">-</div></div>
    <div class="card"><div class="k"><span class="dot dot-3xx"></span>3xx Total</div><div class="v" id="t3">-</div></div>
    <div class="card"><div class="k"><span class="dot dot-4xx"></span>4xx Total</div><div class="v" id="t4">-</div></div>
    <div class="card"><div class="k"><span class="dot dot-5xx"></span>5xx Total</div><div class="v" id="t5">-</div></div>
  </div>
  <div class="charts">
    <div class="card"><div class="k">CPU %</div><div class="chart-row"><div id="cpuStats" class="chart-stats"></div><canvas id="cpuChart" width="320" height="140"></canvas></div></div>
    <div class="card"><div class="k">Memory RSS MB</div><div class="chart-row"><div id="rssStats" class="chart-stats"></div><canvas id="rssChart" width="320" height="140"></canvas></div></div>
    <div class="card"><div class="k">Response Time ms</div><div class="chart-row"><div id="rtStats" class="chart-stats"></div><canvas id="rtChart" width="320" height="140"></canvas></div></div>
    <div class="card"><div class="k">RPS</div><div class="chart-row"><div id="rpsStats" class="chart-stats"></div><canvas id="rpsChart" width="320" height="140"></canvas></div></div>
  </div>
  <table>
    <thead><tr><th>Health Check</th><th>Status</th><th>HTTP</th></tr></thead>
    <tbody id="healthBody"><tr><td colspan="3">No health checks</td></tr></tbody>
  </table>
  <script>
    const __DATA_PATH = ${dataPathJson};
    const __AUTH_FROM = ${authFromJson};
    function metricsUrl() {
      if (__AUTH_FROM === 'query') return __DATA_PATH + (window.location.search || '');
      return __DATA_PATH;
    }
    let selectedSpan = 0;
    let spanReady = false;

    function spanLabel(span) {
      const seconds = span.interval * span.retention;
      if (seconds % 60 === 0) return (seconds / 60) + 'm';
      return seconds + 's';
    }

    function renderSpanToolbar(spans) {
      if (spanReady || !Array.isArray(spans) || spans.length === 0) return;
      const toolbar = document.getElementById('spanToolbar');
      toolbar.innerHTML = spans.map((span, idx) =>
        '<button class="span-btn ' + (idx === 0 ? 'active' : '') + '" data-idx="' + idx + '">' + spanLabel(span) + '</button>'
      ).join('');
      toolbar.querySelectorAll('.span-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          selectedSpan = Number(btn.getAttribute('data-idx')) || 0;
          toolbar.querySelectorAll('.span-btn').forEach((node) => node.classList.remove('active'));
          btn.classList.add('active');
          refresh();
        });
      });
      spanReady = true;
    }

    function calcStats(values) {
      if (!values || !values.length) return { min: 0, max: 0, avg: 0, cur: 0 };
      const min = Math.min(...values);
      const max = Math.max(...values);
      const avg = values.reduce((acc, cur) => acc + cur, 0) / values.length;
      const cur = values[values.length - 1];
      return { min, max, avg, cur };
    }

    function renderStats(targetId, values) {
      const stats = calcStats(values);
      const target = document.getElementById(targetId);
      target.innerHTML = '<div>min: ' + stats.min.toFixed(2) + '</div>'
        + '<div>max: ' + stats.max.toFixed(2) + '</div>'
        + '<div>avg: ' + stats.avg.toFixed(2) + '</div>'
        + '<div>cur: ' + stats.cur.toFixed(2) + '</div>';
    }

    function fmtTime(ts) {
      if (!ts) return '-';
      const d = new Date(ts);
      const h = String(d.getHours()).padStart(2, '0');
      const m = String(d.getMinutes()).padStart(2, '0');
      const s = String(d.getSeconds()).padStart(2, '0');
      return h + ':' + m + ':' + s;
    }

    function drawChart(canvasId, values, timestamps, color) {
      const canvas = document.getElementById(canvasId);
      const ctx = canvas.getContext('2d');
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);
      if (!values || values.length < 2) return;
      const left = 44;
      const right = 10;
      const top = 10;
      const bottom = 24;
      const innerW = w - left - right;
      const innerH = h - top - bottom;

      const max = Math.max(...values, 1);
      const min = Math.min(...values, 0);
      const range = Math.max(max - min, 1);

      // Grid + Y axis labels (min/max range marks)
      const ticks = 4;
      ctx.strokeStyle = 'rgba(148,163,184,0.22)';
      ctx.fillStyle = 'rgba(148,163,184,0.9)';
      ctx.font = '10px Inter, Segoe UI, Arial, sans-serif';
      for (let i = 0; i <= ticks; i += 1) {
        const ratio = i / ticks;
        const y = top + (ratio * innerH);
        const value = max - (ratio * range);
        ctx.beginPath();
        ctx.moveTo(left, y);
        ctx.lineTo(w - right, y);
        ctx.stroke();
        ctx.fillText(value.toFixed(2), 2, y + 3);
      }

      // Axes
      ctx.strokeStyle = 'rgba(148,163,184,0.4)';
      ctx.beginPath();
      ctx.moveTo(left, top);
      ctx.lineTo(left, h - bottom);
      ctx.lineTo(w - right, h - bottom);
      ctx.stroke();

      // X axis time labels
      const startTs = timestamps && timestamps.length ? timestamps[0] : null;
      const endTs = timestamps && timestamps.length ? timestamps[timestamps.length - 1] : null;
      ctx.fillStyle = 'rgba(148,163,184,0.9)';
      ctx.fillText(fmtTime(startTs), left, h - 6);
      const endLabel = fmtTime(endTs);
      const endWidth = ctx.measureText(endLabel).width;
      ctx.fillText(endLabel, w - right - endWidth, h - 6);

      // Line
      ctx.beginPath();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      values.forEach((v, i) => {
        const x = left + ((i / (values.length - 1)) * innerW);
        const y = top + (innerH - ((v - min) / range) * innerH);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }

    async function refresh() {
      const res = await fetch(metricsUrl());
      const data = await res.json();
      renderSpanToolbar(data.spans || []);
      const span = (data.spans && data.spans[selectedSpan]) ? data.spans[selectedSpan] : (data.spans && data.spans[0]);
      const osSeries = span && span.os ? span.os : [];
      const responseSeries = span && span.responses ? span.responses : [];
      const os = osSeries[osSeries.length - 1] || {};
      const response = responseSeries[responseSeries.length - 1] || {};
      const prevResponse = responseSeries[responseSeries.length - 2] || null;
      const rpsCurrent = prevResponse ? ((response.count || 0) / Math.max((response.timestamp || 0) - prevResponse.timestamp, 1)) * 1000 : 0;

      const cpuSeries = osSeries.map((item) => item.cpu || 0);
      const rssSeries = osSeries.map((item) => item.rss || 0);
      const rtSeries = responseSeries.map((item) => Number((item.mean || 0).toFixed(2)));
      const rpsSeries = responseSeries.map((item, idx, arr) => {
        if (idx === 0) return 0;
        const prev = arr[idx - 1];
        return Number((((item.count || 0) / Math.max(item.timestamp - prev.timestamp, 1)) * 1000).toFixed(2));
      });

      const totals = responseSeries.reduce((acc, item) => {
        acc[2] += item[2] || 0;
        acc[3] += item[3] || 0;
        acc[4] += item[4] || 0;
        acc[5] += item[5] || 0;
        return acc;
      }, { 2: 0, 3: 0, 4: 0, 5: 0 });
      const timeSeries = osSeries.map((item) => item.timestamp);
      const responseTimeSeries = responseSeries.map((item) => item.timestamp);

      document.getElementById('cpu').textContent = os.cpu ?? '-';
      document.getElementById('rss').textContent = os.rss ?? '-';
      document.getElementById('heap').textContent = os.heapUsed ?? '-';
      document.getElementById('loop').textContent = os.eventLoopDelay ?? '-';
      document.getElementById('rt').textContent = response.mean ?? '-';
      document.getElementById('rps').textContent = Number(rpsCurrent.toFixed(2));
      document.getElementById('t2').textContent = totals[2];
      document.getElementById('t3').textContent = totals[3];
      document.getElementById('t4').textContent = totals[4];
      document.getElementById('t5').textContent = totals[5];
      drawChart('cpuChart', cpuSeries, timeSeries, '#34d399');
      drawChart('rssChart', rssSeries, timeSeries, '#60a5fa');
      drawChart('rtChart', rtSeries, responseTimeSeries, '#f59e0b');
      drawChart('rpsChart', rpsSeries, responseTimeSeries, '#f472b6');
      renderStats('cpuStats', cpuSeries);
      renderStats('rssStats', rssSeries);
      renderStats('rtStats', rtSeries);
      renderStats('rpsStats', rpsSeries);
      const tbody = document.getElementById('healthBody');
      if (!data.healthChecks.length) {
        tbody.innerHTML = '<tr><td colspan="3">No health checks</td></tr>';
      } else {
        tbody.innerHTML = data.healthChecks.map((h) =>
          '<tr><td>' + h.name + '</td><td class="' + h.status + '">' + h.status + '</td><td>' + (h.statusCode ?? '-') + '</td></tr>'
        ).join('');
      }
    }
    refresh();
    setInterval(refresh, 1000);
  </script>
</body>
</html>`;
}

module.exports = fp(async function fastifyMonitor(fastify, options) {
  const config = mergeOptions(options || {});
  const spans = normalizeSpans(config.spans);
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const cpuCount = Math.max(1, os.cpus().length);

  let prevCpu = process.cpuUsage();
  let lastCpuAt = Date.now();
  let healthCache = [];
  let healthCacheAt = 0;
  const healthCacheMs = 5000;

  function collectSystem() {
    const now = Date.now();
    const elapsedMicros = (now - lastCpuAt) * 1000 || 1;
    const cpuUsage = process.cpuUsage(prevCpu);
    const totalCpu = cpuUsage.user + cpuUsage.system;
    const cpuPercent = Number(((totalCpu / elapsedMicros) * 100 / cpuCount).toFixed(2));
    prevCpu = process.cpuUsage();
    lastCpuAt = now;

    const mem = process.memoryUsage();
    // Keep the sampled payload compact to reduce long-running heap growth.
    const point = {
      cpu: cpuPercent,
      rss: toMB(mem.rss),
      heapUsed: toMB(mem.heapUsed),
      eventLoopDelay: Number((histogram.mean / 1e6).toFixed(2)),
      timestamp: now
    };
    histogram.reset();

    for (const span of spans) {
      span.os.push(point);
      while (span.os.length > span.retention) span.os.shift();
      ensureCurrentBucket(span);
    }
  }

  function collectResponse(statusCode, startTime) {
    const diff = process.hrtime.bigint() - startTime;
    const responseMs = Number(diff) / 1e6;
    const category = Math.floor((statusCode || 500) / 100);
    for (const span of spans) {
      ensureCurrentBucket(span);
      const last = span.responses[span.responses.length - 1];
      if (last) {
        last[category] = (last[category] || 0) + 1;
        last.count += 1;
        last.mean += (responseMs - last.mean) / last.count;
      }
    }
  }

  const timer = setInterval(collectSystem, config.sampleInterval);
  timer.unref();

  fastify.addHook('onRequest', async (request) => {
    request.__monitorStart = process.hrtime.bigint();
  });

  fastify.addHook('onResponse', async (request, reply) => {
    const path = request.raw.url || '';
    if (path.startsWith(config.ignoreStartsWith)) return;
    if (!request.__monitorStart) return;
    collectResponse(reply.statusCode, request.__monitorStart);
  });

  function pickQueryValue(query, name) {
    if (!query || query[name] == null) return '';
    const value = query[name];
    return Array.isArray(value) ? String(value[0] ?? '') : String(value);
  }

  async function isAuthorized(request, reply) {
    if (typeof config.authorize === 'function') {
      return config.authorize(request, reply);
    }
    const token = config.authToken;
    if (token == null || token === '') return true;
    if (config.authFrom === 'query') {
      const queryKey = String(config.authQueryName || 'token');
      return pickQueryValue(request.query, queryKey) === String(token);
    }
    const headerKey = String(config.authHeaderName || 'x-monitor-key').toLowerCase();
    const fromHeader = request.headers[headerKey];
    const headerVal = fromHeader != null && fromHeader !== '' ? String(fromHeader) : '';
    return headerVal === String(token);
  }

  async function snapshot() {
    const defaultSpan = spans[0] || { os: [], responses: [] };
    const currentOs = defaultSpan.os[defaultSpan.os.length - 1] || null;
    const currentResp = defaultSpan.responses[defaultSpan.responses.length - 1] || null;
    const previousResp = defaultSpan.responses[defaultSpan.responses.length - 2] || null;
    let rps = 0;
    if (currentResp && previousResp) {
      const delta = Math.max(currentResp.timestamp - previousResp.timestamp, 1);
      rps = Number(((currentResp.count / delta) * 1000).toFixed(2));
    }
    const now = Date.now();
    if ((now - healthCacheAt) >= healthCacheMs) {
      healthCache = await runHealthChecks(config.healthChecks);
      healthCacheAt = now;
    }

    return {
      title: config.title,
      current: {
        os: currentOs,
        response: currentResp
          ? {
              ...currentResp,
              rps
            }
          : null
      },
      spans,
      healthChecks: healthCache
    };
  }

  fastify.decorate('fastifyMonitor', {
    getSnapshot: snapshot,
    getSpans: () => spans
  });

  fastify.get(config.path, async (request, reply) => {
    const ok = await isAuthorized(request, reply);
    if (!ok) return reply.code(401).send({ message: 'Unauthorized' });
    const useQueryClient = config.authToken != null && config.authToken !== '' && config.authFrom === 'query';
    reply.type('text/html').send(buildHtml({
      title: config.title,
      dataPath: config.dataPath,
      authFrom: useQueryClient ? 'query' : 'header'
    }));
  });

  fastify.get(config.dataPath, async (request, reply) => {
    const ok = await isAuthorized(request, reply);
    if (!ok) return reply.code(401).send({ message: 'Unauthorized' });
    return snapshot();
  });

  fastify.get(config.healthPath, async (request, reply) => {
    const ok = await isAuthorized(request, reply);
    if (!ok) return reply.code(401).send({ message: 'Unauthorized' });
    const checks = await runHealthChecks(config.healthChecks);
    const healthy = checks.every((check) => check.status === 'ok');
    return reply.code(healthy ? 200 : 503).send({
      status: healthy ? 'ok' : 'failed',
      checks
    });
  });

  fastify.addHook('onClose', async () => {
    clearInterval(timer);
    histogram.disable();
  });
}, {
  name: 'fastify-monitor'
});
