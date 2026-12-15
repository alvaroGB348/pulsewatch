const state = {
  activeTab: 'dashboard',
  statusFilter: 'all',
  overview: null,
  feed: [],
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function fmtTime(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtDateTime(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function toast(message, isError = false) {
  const el = document.createElement('div');
  el.className = `toast ${isError ? 'error' : ''}`;
  el.textContent = message;
  $('#toast-container').appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error ?? `Request failed (${res.status})`);
  }
  return data;
}

function pushFeedItem(kind, text, detail) {
  state.feed.unshift({
    kind,
    text,
    detail,
    ts: fmtTime(new Date().toISOString()),
  });
  if (state.feed.length > 35) state.feed.pop();
  renderFeed();
}

function renderFeed() {
  const container = $('#live-feed');
  if (state.feed.length === 0) {
    container.innerHTML = '<div class="empty-inline">Waiting for live probe events...</div>';
    return;
  }
  container.innerHTML = state.feed
    .map(
      (item) => `
      <div class="feed-item ${esc(item.kind)}">
        <div>${esc(item.text)}</div>
        <div class="feed-meta">
          <span>${esc(item.detail)}</span>
          <span>${esc(item.ts)}</span>
        </div>
      </div>`
    )
    .join('');
}

function buildSparklineSvg(checks, thresholdMs) {
  if (!checks || checks.length < 2) {
    return '<svg class="sparkline-svg" viewBox="0 0 220 44"><text x="110" y="25" text-anchor="middle" fill="#64748b" font-size="10">Collecting samples...</text></svg>';
  }
  const values = checks.slice(-30).map((c) => c.latency_ms);
  const max = Math.max(...values, thresholdMs || 100, 50);
  const min = Math.min(...values, 0);
  const range = Math.max(1, max - min);
  const width = 220;
  const height = 44;
  const padY = 5;

  const points = values.map((v, idx) => {
    const x = (idx / (values.length - 1)) * width;
    const y = height - padY - ((v - min) / range) * (height - padY * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const last = checks[checks.length - 1];
  const stroke =
    last.status === 'down' ? '#ef4444' : last.status === 'degraded' ? '#f59e0b' : '#6366f1';

  const thresholdY =
    height - padY - ((Math.min(thresholdMs, max) - min) / range) * (height - padY * 2);

  return `
    <svg class="sparkline-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">
      <line x1="0" y1="${thresholdY.toFixed(1)}" x2="${width}" y2="${thresholdY.toFixed(1)}"
            stroke="rgba(245,158,11,0.35)" stroke-dasharray="3 3" stroke-width="1" />
      <polyline fill="none" stroke="${stroke}" stroke-width="2" points="${points.join(' ')}" />
    </svg>`;
}

function buildUptimeBars(checks, slots = 36) {
  const slice = (checks || []).slice(-slots);
  const missing = Math.max(0, slots - slice.length);
  const bars = [];
  for (let i = 0; i < missing; i += 1) {
    bars.push('<span class="uptime-bar" title="No sample yet"></span>');
  }
  for (const c of slice) {
    const title = `${fmtTime(c.checked_at)} • ${c.status.toUpperCase()} • ${c.latency_ms}ms${c.status_code ? ` (HTTP ${c.status_code})` : ''}`;
    bars.push(`<span class="uptime-bar ${esc(c.status)}" title="${esc(title)}"></span>`);
  }
  return bars.join('');
}

function renderAll() {
  if (!state.overview) return;
  const { summary, services, incidents, webhooks, webhook_url, chaos } = state.overview;

  // Banner
  const banner = $('#global-banner');
  banner.className = `health-banner ${summary.overall_status}`;
  $('#banner-orb').className = `status-orb ${summary.overall_status}`;

  if (summary.overall_status === 'operational') {
    $('#banner-title').textContent = 'All Systems Operational';
    $('#banner-subtitle').textContent = `All ${summary.operational_services} active services are meeting latency and SLA targets.`;
  } else if (summary.overall_status === 'degraded') {
    $('#banner-title').textContent = 'Degraded Performance Detected';
    $('#banner-subtitle').textContent = `${summary.degraded_services} degraded service(s) and ${summary.open_incidents} open incident(s) require attention.`;
  } else {
    $('#banner-title').textContent = 'Service Outage In Progress';
    $('#banner-subtitle').textContent = `${summary.down_services} service(s) unreachable — automated incidents have been opened.`;
  }

  $('#last-updated').textContent = `Last sync: ${fmtTime(state.overview.generated_at)}`;

  // KPIs
  $('#kpi-uptime').textContent = `${summary.avg_uptime_pct.toFixed(2)}%`;
  $('#kpi-services-ratio').textContent = `${summary.operational_services} / ${summary.total_services} operational`;
  $('#kpi-avg-latency').textContent = `${summary.avg_latency_ms} ms`;
  $('#kpi-p95-latency').textContent = `${summary.peak_p95_latency_ms} ms`;
  $('#kpi-incidents').textContent = String(summary.open_incidents);
  $('#kpi-incidents-sub').textContent =
    summary.open_incidents > 0 ? 'Active SRE response' : 'No active outages';

  const navBadge = $('#nav-incident-count');
  if (summary.open_incidents > 0) {
    navBadge.textContent = String(summary.open_incidents);
    navBadge.classList.remove('hidden');
  } else {
    navBadge.classList.add('hidden');
  }

  renderServices(services);
  renderQuickChaos(chaos);
  renderIncidents(incidents, services);
  renderChaosLab(chaos);
  renderWebhooks(webhooks, webhook_url);
  renderPublicStatus(summary, services, incidents);
}

function renderServices(services) {
  const filtered = services.filter((s) =>
    state.statusFilter === 'all' ? true : s.status === state.statusFilter
  );

  const list = $('#service-list');
  if (filtered.length === 0) {
    list.innerHTML = '<div class="panel empty-inline">No services match this filter.</div>';
    return;
  }

  list.innerHTML = filtered
    .map((svc) => {
      const m = svc.metrics;
      return `
      <article class="service-card ${esc(svc.status)}">
        <div class="service-top">
          <div>
            <div class="service-title-row">
              <span class="service-name">${esc(svc.name)}</span>
              <span class="status-badge ${esc(svc.status)}">${esc(svc.status)}</span>
              <span class="tag">${esc(svc.category)}</span>
              <span class="tag">${esc(svc.region)}</span>
            </div>
            <div class="service-url">${esc(svc.method)} ${esc(svc.url)}</div>
          </div>
          <div class="service-actions">
            <button class="btn btn-secondary btn-sm" data-action="probe" data-id="${esc(svc.id)}">Probe</button>
            <button class="btn btn-secondary btn-sm" data-action="toggle-pause" data-id="${esc(svc.id)}" data-paused="${svc.paused}">
              ${svc.paused ? 'Resume' : 'Pause'}
            </button>
            <button class="btn btn-danger-ghost btn-sm" data-action="delete" data-id="${esc(svc.id)}">Delete</button>
          </div>
        </div>

        <div class="service-metrics-row">
          <div class="mini-metric">
            <span>Uptime</span>
            <strong>${m.uptime_pct.toFixed(2)}%</strong>
          </div>
          <div class="mini-metric">
            <span>Latest</span>
            <strong>${svc.last_latency_ms ?? '--'} ms</strong>
          </div>
          <div class="mini-metric">
            <span>p50 / p95</span>
            <strong>${m.p50_latency_ms} / ${m.p95_latency_ms} ms</strong>
          </div>
          <div class="mini-metric">
            <span>Last HTTP</span>
            <strong>${svc.last_status_code ?? 'ERR'}</strong>
          </div>
        </div>

        <div class="telemetry-visuals">
          <div class="uptime-strip-wrap">
            <div class="uptime-strip-label">
              <span>Last 36 probes</span>
              <span>SLA threshold &lt; ${svc.degraded_threshold_ms}ms</span>
            </div>
            <div class="uptime-bars">${buildUptimeBars(svc.recent_checks, 36)}</div>
          </div>
          <div class="sparkline-box" title="Latency trend (dashed line = degraded threshold)">
            ${buildSparklineSvg(svc.recent_checks, svc.degraded_threshold_ms)}
          </div>
        </div>

        ${svc.last_error && svc.status !== 'operational' ? `<div class="error-banner">${esc(svc.last_error)}</div>` : ''}
      </article>`;
    })
    .join('');
}

function renderQuickChaos(chaos) {
  const el = $('#quick-chaos-list');
  el.innerHTML = chaos
    .map(
      (c) => `
      <div class="quick-chaos-row">
        <span>${esc(c.key)}</span>
        <div class="chaos-btn-group">
          ${['healthy', 'slow', 'down']
            .map(
              (mode) => `
              <button class="chaos-chip ${c.fault.mode === mode ? `active-${mode}` : ''}"
                      data-chaos-key="${esc(c.key)}" data-chaos-mode="${mode}">
                ${mode === 'healthy' ? 'OK' : mode === 'slow' ? 'Slow' : '503'}
              </button>`
            )
            .join('')}
        </div>
      </div>`
    )
    .join('');
}

function renderChaosLab(chaos) {
  const grid = $('#chaos-grid');
  grid.innerHTML = chaos
    .map(
      (c) => `
      <article class="chaos-card">
        <div class="service-title-row" style="justify-content: space-between;">
          <strong>${esc(c.label)}</strong>
          <span class="tag">/_sim/${esc(c.key)}/health</span>
        </div>
        <div class="section-sub">
          Baseline latency: <code>${c.baseLatencyMs}ms</code> &bull; Current mode: <strong>${esc(c.fault.mode.toUpperCase())}</strong>
        </div>
        <div class="chaos-modes">
          <button class="chaos-mode-btn ${c.fault.mode === 'healthy' ? 'active-healthy' : ''}"
                  data-chaos-key="${esc(c.key)}" data-chaos-mode="healthy">
            Healthy <small>HTTP 200 &bull; Normal</small>
          </button>
          <button class="chaos-mode-btn ${c.fault.mode === 'slow' ? 'active-slow' : ''}"
                  data-chaos-key="${esc(c.key)}" data-chaos-mode="slow">
            Latency Spike <small>+650ms &bull; Degraded</small>
          </button>
          <button class="chaos-mode-btn ${c.fault.mode === 'flaky' ? 'active-flaky' : ''}"
                  data-chaos-key="${esc(c.key)}" data-chaos-mode="flaky">
            Flaky Upstream <small>55% HTTP 502</small>
          </button>
          <button class="chaos-mode-btn ${c.fault.mode === 'down' ? 'active-down' : ''}"
                  data-chaos-key="${esc(c.key)}" data-chaos-mode="down">
            Hard Outage <small>100% HTTP 503</small>
          </button>
        </div>
      </article>`
    )
    .join('');
}

function renderIncidents(incidents, services) {
  // Populate select inside Declare Incident modal
  const select = $('#incident-service-select');
  select.innerHTML = services
    .map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`)
    .join('');

  const list = $('#incidents-list');
  if (incidents.length === 0) {
    list.innerHTML = '<div class="panel empty-inline">No incidents recorded yet.</div>';
    return;
  }

  list.innerHTML = incidents
    .map((inc) => {
      const isOpen = inc.state !== 'resolved';
      return `
      <article class="incident-card ${isOpen ? 'open' : ''}">
        <div class="incident-head">
          <div>
            <div class="service-title-row">
              <span class="incident-id">${esc(inc.id)}</span>
              <span class="severity-badge ${esc(inc.severity)}">${esc(inc.severity)}</span>
              <span class="status-badge ${isOpen ? 'down' : 'operational'}">${esc(inc.state)}</span>
            </div>
            <h3 style="margin-top: 6px;">${esc(inc.title)}</h3>
            <div class="section-sub">Service: ${esc(inc.service_name ?? inc.service_id)} &bull; Started ${fmtDateTime(inc.started_at)}${inc.resolved_at ? ` &bull; Resolved ${fmtDateTime(inc.resolved_at)}` : ''}</div>
          </div>
        </div>

        <div class="timeline">
          ${inc.updates
            .map(
              (u) => `
              <div class="timeline-item">
                <div>
                  <span class="timeline-state">${esc(u.state)}</span>
                  <span class="timeline-time">${fmtDateTime(u.created_at)}</span>
                </div>
                <div>${esc(u.message)}</div>
              </div>`
            )
            .join('')}
        </div>

        ${
          isOpen
            ? `<form class="incident-update-form" data-incident-id="${esc(inc.id)}">
                <select name="state">
                  <option value="investigating" ${inc.state === 'investigating' ? 'selected' : ''}>Investigating</option>
                  <option value="identified" ${inc.state === 'identified' ? 'selected' : ''}>Identified</option>
                  <option value="monitoring" ${inc.state === 'monitoring' ? 'selected' : ''}>Monitoring</option>
                  <option value="resolved">Resolved</option>
                </select>
                <input type="text" name="message" required placeholder="Post an SRE timeline update..." />
                <button type="submit" class="btn btn-primary btn-sm">Post Update</button>
              </form>`
            : ''
        }
      </article>`;
    })
    .join('');
}

function renderWebhooks(webhooks, webhookUrl) {
  const input = $('#webhook-url-input');
  if (document.activeElement !== input) {
    input.value = webhookUrl ?? '';
  }
  $('#webhook-count').textContent = `${webhooks.length} events`;

  const list = $('#webhook-list');
  if (webhooks.length === 0) {
    list.innerHTML =
      '<div class="empty-inline">No alerts dispatched yet. Trigger a fault in Chaos Lab or click "Send Test Alert".</div>';
    return;
  }

  list.innerHTML = webhooks
    .map(
      (ev) => `
      <div class="webhook-row">
        <div class="service-title-row" style="justify-content: space-between;">
          <div class="service-title-row">
            <span class="mono-tag">${esc(ev.event_type)}</span>
            <span class="status-badge ${ev.delivery_status === 'failed' ? 'down' : 'operational'}">${esc(ev.delivery_status)}</span>
          </div>
          <span class="timeline-time">${fmtDateTime(ev.created_at)}</span>
        </div>
        <div class="service-url" style="margin-top: 4px;">Target: ${esc(ev.target_url)}</div>
        <pre>${esc(JSON.stringify(JSON.parse(ev.payload_json), null, 2))}</pre>
      </div>`
    )
    .join('');
}

function renderPublicStatus(summary, services, incidents) {
  const publicServices = services.filter((s) => s.is_public === 1);
  const publicIds = new Set(publicServices.map((s) => s.id));
  const publicIncidents = incidents.filter((i) => publicIds.has(i.service_id));

  $('#public-orb').className = `status-orb ${summary.overall_status}`;
  $('#public-hero-title').textContent =
    summary.overall_status === 'operational'
      ? 'All Systems Operational'
      : summary.overall_status === 'degraded'
        ? 'Partial System Degradation'
        : 'Major Service Outage';
  $('#public-uptime-badge').textContent = `${summary.avg_uptime_pct.toFixed(2)}% SLA`;

  $('#public-services-list').innerHTML = publicServices
    .map(
      (svc) => `
      <div class="public-svc-row">
        <div class="public-svc-top">
          <strong>${esc(svc.name)}</strong>
          <div class="service-title-row">
            <span class="timeline-time">${svc.metrics.uptime_pct.toFixed(2)}% uptime</span>
            <span class="status-badge ${esc(svc.status)}">${esc(svc.status)}</span>
          </div>
        </div>
        <div class="uptime-bars">${buildUptimeBars(svc.recent_checks, 45)}</div>
      </div>`
    )
    .join('');

  $('#public-incidents-list').innerHTML =
    publicIncidents.length === 0
      ? '<div class="empty-inline">No recent public incidents reported.</div>'
      : publicIncidents
          .slice(0, 8)
          .map(
            (inc) => `
          <div class="public-svc-row">
            <div class="public-svc-top">
              <strong>${esc(inc.title)}</strong>
              <span class="status-badge ${inc.state === 'resolved' ? 'operational' : 'down'}">${esc(inc.state)}</span>
            </div>
            <p class="section-sub">${esc(inc.summary)}</p>
            <span class="timeline-time">${fmtDateTime(inc.started_at)}</span>
          </div>`
          )
          .join('');
}

async function refreshOverview() {
  try {
    state.overview = await api('/api/overview');
    renderAll();
  } catch (err) {
    toast(err.message, true);
  }
}

function switchTab(tab) {
  state.activeTab = tab;
  $$('.nav-tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tab));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${tab}`));
}

function setupSse() {
  const indicator = $('#sse-indicator');
  const label = $('#sse-label');
  const es = new EventSource('/api/stream');

  es.addEventListener('connected', () => {
    indicator.className = 'sse-pill connected';
    label.textContent = 'Live Stream';
  });

  es.addEventListener('check', (event) => {
    const data = JSON.parse(event.data);
    const svc = data.service;
    const chk = data.check;
    if (svc && chk) {
      pushFeedItem(
        chk.status,
        `${svc.name} — ${chk.status.toUpperCase()}`,
        `${chk.latency_ms}ms • HTTP ${chk.status_code ?? 'ERR'}`
      );
    }
    void refreshOverview();
  });

  es.addEventListener('incident', (event) => {
    const data = JSON.parse(event.data);
    const inc = data.incident;
    if (inc) {
      const kind = inc.state === 'resolved' ? 'operational' : 'down';
      pushFeedItem(kind, `Incident ${data.action}: ${inc.title}`, `${inc.id} • ${inc.state}`);
      toast(`Incident ${data.action}: ${inc.title}`, kind === 'down');
    }
    void refreshOverview();
  });

  es.addEventListener('webhook', (event) => {
    const ev = JSON.parse(event.data);
    pushFeedItem('info', `Alert dispatched: ${ev.event_type}`, ev.delivery_status);
    void refreshOverview();
  });

  es.addEventListener('service', () => void refreshOverview());
  es.addEventListener('chaos', () => void refreshOverview());

  es.onerror = () => {
    indicator.className = 'sse-pill disconnected';
    label.textContent = 'Reconnecting...';
  };
}

function bindEvents() {
  $$('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $$('[data-jump]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.jump));
  });

  $('#status-filters').addEventListener('click', (e) => {
    const pill = e.target.closest('.filter-pill');
    if (!pill) return;
    state.statusFilter = pill.dataset.filter;
    $$('.filter-pill').forEach((p) => p.classList.toggle('active', p === pill));
    if (state.overview) renderServices(state.overview.services);
  });

  $('#btn-run-all').addEventListener('click', async () => {
    try {
      const res = await api('/api/checks/run-all', { method: 'POST' });
      toast(`Executed ${res.checked} live health probes`);
      await refreshOverview();
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Modals open/close
  $('#btn-open-add').addEventListener('click', () => $('#modal-add-service').classList.remove('hidden'));
  $('#btn-open-incident').addEventListener('click', () => $('#modal-add-incident').classList.remove('hidden'));

  $$('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.close)?.classList.add('hidden');
    });
  });

  // Create Service
  $('#form-add-service').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/api/services', {
        method: 'POST',
        body: JSON.stringify({
          name: fd.get('name'),
          url: fd.get('url'),
          method: fd.get('method'),
          category: fd.get('category'),
          region: fd.get('region'),
          interval_sec: Number(fd.get('interval_sec')),
          expected_status: Number(fd.get('expected_status')),
          degraded_threshold_ms: Number(fd.get('degraded_threshold_ms')),
          is_public: fd.get('is_public') === 'on',
        }),
      });
      e.target.reset();
      $('#modal-add-service').classList.add('hidden');
      toast('Monitor added — running initial probe');
      await refreshOverview();
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Create Incident
  $('#form-add-incident').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/api/incidents', {
        method: 'POST',
        body: JSON.stringify({
          service_id: fd.get('service_id'),
          title: fd.get('title'),
          severity: fd.get('severity'),
          summary: fd.get('summary'),
        }),
      });
      e.target.reset();
      $('#modal-add-incident').classList.add('hidden');
      toast('Incident declared');
      await refreshOverview();
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Delegated actions on service cards
  $('#service-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const id = btn.dataset.id;
    const action = btn.dataset.action;

    try {
      if (action === 'probe') {
        await api(`/api/services/${id}/check`, { method: 'POST' });
        toast('Probe completed');
      } else if (action === 'toggle-pause') {
        const paused = btn.dataset.paused === '1' ? 0 : 1;
        await api(`/api/services/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({ paused }),
        });
        toast(paused ? 'Monitor paused' : 'Monitor resumed');
      } else if (action === 'delete') {
        await api(`/api/services/${id}`, { method: 'DELETE' });
        toast('Monitor deleted');
      }
      await refreshOverview();
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Delegated Chaos Lab actions (both sidebar & full tab)
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-chaos-key]');
    if (!btn) return;
    const key = btn.dataset.chaosKey;
    const mode = btn.dataset.chaosMode;
    try {
      await api(`/api/chaos/${key}`, {
        method: 'POST',
        body: JSON.stringify({ mode }),
      });
      toast(`Chaos mode for ${key} -> ${mode.toUpperCase()}`);
      await refreshOverview();
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('#btn-recover-all').addEventListener('click', async () => {
    if (!state.overview) return;
    try {
      await Promise.all(
        state.overview.chaos.map((c) =>
          api(`/api/chaos/${c.key}`, { method: 'POST', body: JSON.stringify({ mode: 'healthy' }) })
        )
      );
      toast('All simulated services restored to Healthy');
      await refreshOverview();
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Incident timeline updates
  $('#incidents-list').addEventListener('submit', async (e) => {
    const form = e.target.closest('.incident-update-form');
    if (!form) return;
    e.preventDefault();
    const id = form.dataset.incidentId;
    const fd = new FormData(form);
    try {
      await api(`/api/incidents/${id}/updates`, {
        method: 'POST',
        body: JSON.stringify({
          state: fd.get('state'),
          message: fd.get('message'),
        }),
      });
      toast(`Updated ${id}`);
      await refreshOverview();
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Webhook settings
  $('#webhook-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/settings/webhook', {
        method: 'PUT',
        body: JSON.stringify({ webhook_url: $('#webhook-url-input').value.trim() }),
      });
      toast('Webhook target saved');
      await refreshOverview();
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('#btn-test-webhook').addEventListener('click', async () => {
    try {
      await api('/api/webhooks/test', { method: 'POST' });
      toast('Test alert recorded');
      await refreshOverview();
    } catch (err) {
      toast(err.message, true);
    }
  });
}

// Init
const params = new URLSearchParams(window.location.search);
if (params.get('view') === 'status' || window.location.pathname === '/status') {
  switchTab('status');
}
bindEvents();
setupSse();
void refreshOverview();
