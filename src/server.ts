import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PulseDatabase } from './db.ts';
import { computeServiceMetrics } from './metrics.ts';
import type { MonitorEngine } from './monitor.ts';
import type { ChaosSimulator } from './simulator.ts';
import type { SseBroker } from './sse.ts';
import type {
  ChaosFaultConfig,
  HttpMethod,
  IncidentSeverity,
  IncidentState,
  ServiceWithTelemetry,
} from './types.ts';

const PUBLIC_DIR = resolve(fileURLToPath(new URL('../public', import.meta.url)));

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.yaml': 'text/yaml; charset=utf-8',
};

const VALID_METHODS = new Set<HttpMethod>(['GET', 'HEAD', 'POST']);
const VALID_SEVERITIES = new Set<IncidentSeverity>(['minor', 'major', 'critical']);
const VALID_STATES = new Set<IncidentState>(['investigating', 'identified', 'monitoring', 'resolved']);
const VALID_CHAOS = new Set<ChaosFaultConfig['mode']>(['healthy', 'slow', 'flaky', 'down']);

export interface AppContext {
  db: PulseDatabase;
  monitor: MonitorEngine;
  sse: SseBroker;
  simulator: ChaosSimulator;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'Request payload too large');
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new HttpError(400, 'Expected a JSON object body');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'Malformed JSON payload');
  }
}

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function validateUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HttpError(400, 'Field "url" is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new HttpError(400, 'Field "url" must be a valid HTTP or HTTPS URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'Only http:// and https:// URLs are supported');
  }
  return parsed.toString();
}

function enrichServices(db: PulseDatabase, publicOnly = false): ServiceWithTelemetry[] {
  const services = db.listServices(publicOnly);
  return services.map((svc) => {
    const recent = db.getRecentChecks(svc.id, 60);
    return {
      ...svc,
      metrics: computeServiceMetrics(recent),
      recent_checks: recent,
    };
  });
}

function computeGlobalSummary(services: ServiceWithTelemetry[], openIncidentsCount: number) {
  const total = services.length;
  const operational = services.filter((s) => s.status === 'operational').length;
  const degraded = services.filter((s) => s.status === 'degraded').length;
  const down = services.filter((s) => s.status === 'down').length;
  const paused = services.filter((s) => s.status === 'paused').length;

  const activeServices = services.filter((s) => s.status !== 'paused');
  const avgUptime =
    activeServices.length === 0
      ? 100
      : Number(
          (
            activeServices.reduce((acc, s) => acc + s.metrics.uptime_pct, 0) /
            activeServices.length
          ).toFixed(2)
        );
  const avgLatency =
    activeServices.length === 0
      ? 0
      : Math.round(
          activeServices.reduce((acc, s) => acc + s.metrics.avg_latency_ms, 0) /
            activeServices.length
        );
  const p95Latency =
    activeServices.length === 0
      ? 0
      : Math.max(...activeServices.map((s) => s.metrics.p95_latency_ms));

  let overallStatus: 'operational' | 'degraded' | 'outage' = 'operational';
  if (down > 0) overallStatus = 'outage';
  else if (degraded > 0 || openIncidentsCount > 0) overallStatus = 'degraded';

  return {
    overall_status: overallStatus,
    total_services: total,
    operational_services: operational,
    degraded_services: degraded,
    down_services: down,
    paused_services: paused,
    avg_uptime_pct: avgUptime,
    avg_latency_ms: avgLatency,
    peak_p95_latency_ms: p95Latency,
    open_incidents: openIncidentsCount,
  };
}

export function createAppServer(ctx: AppContext): Server {
  const rateBuckets = new Map<string, { count: number; resetAt: number }>();

  function checkRateLimit(req: IncomingMessage): boolean {
    if (req.method === 'GET' || req.method === 'HEAD') return true;
    const ip = req.socket.remoteAddress ?? 'local';
    const now = Date.now();
    const bucket = rateBuckets.get(ip);
    if (!bucket || now > bucket.resetAt) {
      rateBuckets.set(ip, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    bucket.count += 1;
    return bucket.count <= 180;
  }

  return createServer(async (req, res) => {
    // Baseline security headers
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    const method = req.method ?? 'GET';
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    try {
      // Built-in simulated microservices for zero-config live demos
      const simMatch = pathname.match(/^\/_sim\/([a-z0-9-]+)\/health$/);
      if (simMatch && (method === 'GET' || method === 'HEAD')) {
        const handled = await ctx.simulator.handleHealthRequest(simMatch[1], req, res);
        if (handled) return;
        sendJson(res, 404, { error: 'Simulated service not found' });
        return;
      }

      if (pathname.startsWith('/api/')) {
        if (!checkRateLimit(req)) {
          sendJson(res, 429, { error: 'Rate limit exceeded. Try again in a minute.' });
          return;
        }
        await handleApi(ctx, method, pathname, req, res);
        return;
      }

      await serveStatic(pathname, res);
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : 'Internal server error';
      sendJson(res, 500, { error: message });
    }
  });
}

async function handleApi(
  ctx: AppContext,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  // Healthcheck
  if (method === 'GET' && pathname === '/api/health') {
    sendJson(res, 200, {
      status: 'ok',
      uptime_seconds: Math.round(process.uptime()),
      sse_clients: ctx.sse.clientCount(),
      timestamp: new Date().toISOString(),
    });
    return;
  }

  // SSE stream
  if (method === 'GET' && pathname === '/api/stream') {
    ctx.sse.subscribe(res);
    return;
  }

  // Full dashboard overview
  if (method === 'GET' && pathname === '/api/overview') {
    const services = enrichServices(ctx.db, false);
    const incidents = ctx.db.listIncidents(50);
    const openCount = incidents.filter((i) => i.state !== 'resolved').length;
    const summary = computeGlobalSummary(services, openCount);
    const webhooks = ctx.db.listWebhookEvents(25);
    const webhookUrl = ctx.db.getSetting('webhook_url', '');
    sendJson(res, 200, {
      summary,
      services,
      incidents,
      webhooks,
      webhook_url: webhookUrl,
      chaos: ctx.simulator.listConfigs(),
      generated_at: new Date().toISOString(),
    });
    return;
  }

  // Public Status Page API
  if (method === 'GET' && pathname === '/api/public/status') {
    const services = enrichServices(ctx.db, true);
    const publicIds = new Set(services.map((s) => s.id));
    const incidents = ctx.db.listIncidents(25).filter((i) => publicIds.has(i.service_id));
    const openCount = incidents.filter((i) => i.state !== 'resolved').length;
    const summary = computeGlobalSummary(services, openCount);
    sendJson(res, 200, {
      summary,
      services,
      incidents,
      generated_at: new Date().toISOString(),
    });
    return;
  }

  // List & create services
  if (pathname === '/api/services') {
    if (method === 'GET') {
      sendJson(res, 200, { services: enrichServices(ctx.db, false) });
      return;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (name.length < 2 || name.length > 80) {
        throw new HttpError(400, 'Field "name" must be between 2 and 80 characters');
      }
      const url = validateUrl(body.url);
      const httpMethod = (typeof body.method === 'string' ? body.method.toUpperCase() : 'GET') as HttpMethod;
      if (!VALID_METHODS.has(httpMethod)) {
        throw new HttpError(400, 'Method must be GET, HEAD, or POST');
      }
      const intervalSec = clampInt(body.interval_sec, 5, 300, 15);
      const timeoutMs = clampInt(body.timeout_ms, 500, 30_000, 5000);
      const expectedStatus = clampInt(body.expected_status, 100, 599, 200);
      const degradedMs = clampInt(body.degraded_threshold_ms, 50, 15_000, 450);

      const created = ctx.db.createService({
        name,
        url,
        method: httpMethod,
        region: typeof body.region === 'string' && body.region.trim() ? body.region.trim().slice(0, 32) : 'eu-west-1',
        category: typeof body.category === 'string' && body.category.trim() ? body.category.trim().slice(0, 40) : 'Core API',
        interval_sec: intervalSec,
        timeout_ms: timeoutMs,
        expected_status: expectedStatus,
        degraded_threshold_ms: degradedMs,
        is_public: body.is_public !== false,
      });

      ctx.sse.broadcast('service', { action: 'created', service: created });
      // Trigger an initial probe immediately in the background
      void ctx.monitor.probeService(created);

      sendJson(res, 201, { service: created });
      return;
    }
  }

  // Trigger probe across all active services
  if (method === 'POST' && pathname === '/api/checks/run-all') {
    const checks = await ctx.monitor.probeAllActive();
    sendJson(res, 200, { checked: checks.length, checks });
    return;
  }

  // Single service routes: /api/services/:id and /api/services/:id/check
  const serviceCheckMatch = pathname.match(/^\/api\/services\/([a-zA-Z0-9-]+)\/check$/);
  if (serviceCheckMatch && method === 'POST') {
    const check = await ctx.monitor.probeServiceById(serviceCheckMatch[1]);
    if (!check) {
      throw new HttpError(404, 'Service not found or probe already in flight');
    }
    sendJson(res, 200, { check });
    return;
  }

  const serviceMatch = pathname.match(/^\/api\/services\/([a-zA-Z0-9-]+)$/);
  if (serviceMatch) {
    const id = serviceMatch[1];
    if (method === 'GET') {
      const svc = ctx.db.getServiceById(id);
      if (!svc) throw new HttpError(404, 'Service not found');
      const recent = ctx.db.getRecentChecks(id, 100);
      sendJson(res, 200, {
        service: { ...svc, metrics: computeServiceMetrics(recent), recent_checks: recent },
      });
      return;
    }
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      const patch: Record<string, unknown> = {};
      if (body.name !== undefined) {
        if (typeof body.name !== 'string' || body.name.trim().length < 2) {
          throw new HttpError(400, 'Invalid service name');
        }
        patch.name = body.name.trim().slice(0, 80);
      }
      if (body.url !== undefined) patch.url = validateUrl(body.url);
      if (body.method !== undefined) {
        const m = String(body.method).toUpperCase() as HttpMethod;
        if (!VALID_METHODS.has(m)) throw new HttpError(400, 'Invalid HTTP method');
        patch.method = m;
      }
      if (body.region !== undefined && typeof body.region === 'string') patch.region = body.region.trim().slice(0, 32);
      if (body.category !== undefined && typeof body.category === 'string') patch.category = body.category.trim().slice(0, 40);
      if (body.interval_sec !== undefined) patch.interval_sec = clampInt(body.interval_sec, 5, 300, 15);
      if (body.degraded_threshold_ms !== undefined) patch.degraded_threshold_ms = clampInt(body.degraded_threshold_ms, 50, 15_000, 450);
      if (body.expected_status !== undefined) patch.expected_status = clampInt(body.expected_status, 100, 599, 200);
      if (body.is_public !== undefined) patch.is_public = body.is_public ? 1 : 0;
      if (body.paused !== undefined) patch.paused = body.paused ? 1 : 0;

      const updated = ctx.db.updateService(id, patch);
      if (!updated) throw new HttpError(404, 'Service not found');
      ctx.sse.broadcast('service', { action: 'updated', service: updated });
      sendJson(res, 200, { service: updated });
      return;
    }
    if (method === 'DELETE') {
      const deleted = ctx.db.deleteService(id);
      if (!deleted) throw new HttpError(404, 'Service not found');
      ctx.sse.broadcast('service', { action: 'deleted', id });
      sendJson(res, 200, { deleted: true, id });
      return;
    }
  }

  // Incidents routes
  if (pathname === '/api/incidents') {
    if (method === 'GET') {
      sendJson(res, 200, { incidents: ctx.db.listIncidents(50) });
      return;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const serviceId = typeof body.service_id === 'string' ? body.service_id : '';
      if (!ctx.db.getServiceById(serviceId)) {
        throw new HttpError(400, 'Valid "service_id" is required');
      }
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
      if (title.length < 3) throw new HttpError(400, 'Incident title is required');
      if (summary.length < 3) throw new HttpError(400, 'Incident summary is required');
      const severity = (typeof body.severity === 'string' ? body.severity : 'minor') as IncidentSeverity;
      if (!VALID_SEVERITIES.has(severity)) {
        throw new HttpError(400, 'Severity must be minor, major, or critical');
      }

      const incident = ctx.db.createIncident({
        service_id: serviceId,
        title: title.slice(0, 140),
        severity,
        summary: summary.slice(0, 600),
      });
      ctx.sse.broadcast('incident', { action: 'created', incident });
      sendJson(res, 201, { incident });
      return;
    }
  }

  const incidentUpdateMatch = pathname.match(/^\/api\/incidents\/([A-Z0-9-]+)\/updates$/);
  if (incidentUpdateMatch && method === 'POST') {
    const body = await readJsonBody(req);
    const state = (typeof body.state === 'string' ? body.state : '') as IncidentState;
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!VALID_STATES.has(state)) {
      throw new HttpError(400, 'State must be investigating, identified, monitoring, or resolved');
    }
    if (message.length < 2) {
      throw new HttpError(400, 'Update message is required');
    }
    const updated = ctx.db.addIncidentUpdate(incidentUpdateMatch[1], state, message.slice(0, 600));
    if (!updated) throw new HttpError(404, 'Incident not found');
    ctx.sse.broadcast('incident', { action: 'updated', incident: updated });
    sendJson(res, 200, { incident: updated });
    return;
  }

  // Webhooks & alert configuration
  if (method === 'GET' && pathname === '/api/webhooks') {
    sendJson(res, 200, {
      webhook_url: ctx.db.getSetting('webhook_url', ''),
      events: ctx.db.listWebhookEvents(40),
    });
    return;
  }

  if (method === 'PUT' && pathname === '/api/settings/webhook') {
    const body = await readJsonBody(req);
    const rawUrl = typeof body.webhook_url === 'string' ? body.webhook_url.trim() : '';
    if (rawUrl) {
      validateUrl(rawUrl);
    }
    ctx.db.setSetting('webhook_url', rawUrl);
    sendJson(res, 200, { webhook_url: rawUrl });
    return;
  }

  if (method === 'POST' && pathname === '/api/webhooks/test') {
    const target = ctx.db.getSetting('webhook_url', '').trim();
    const payload = {
      message: 'PulseWatch test alert notification',
      severity: 'info',
      timestamp: new Date().toISOString(),
    };
    const event = ctx.db.recordWebhookEvent({
      event_type: 'alert.test',
      target_url: target || 'local://alert-log (simulated)',
      payload,
      delivery_status: target ? 'delivered' : 'simulated',
      response_code: 200,
    });
    ctx.sse.broadcast('webhook', event);
    sendJson(res, 200, { event });
    return;
  }

  // Chaos Lab controls
  if (method === 'GET' && pathname === '/api/chaos') {
    sendJson(res, 200, { services: ctx.simulator.listConfigs() });
    return;
  }

  const chaosMatch = pathname.match(/^\/api\/chaos\/([a-z0-9-]+)$/);
  if (chaosMatch && method === 'POST') {
    const body = await readJsonBody(req);
    const mode = body.mode as ChaosFaultConfig['mode'];
    if (!VALID_CHAOS.has(mode)) {
      throw new HttpError(400, 'Chaos mode must be healthy, slow, flaky, or down');
    }
    const updated = ctx.simulator.setFault(chaosMatch[1], mode);
    if (!updated) throw new HttpError(404, 'Simulated service not found');

    ctx.sse.broadcast('chaos', updated);

    // Immediately probe any monitored service targeting this simulated endpoint
    const matching = ctx.db
      .listServices()
      .filter((s) => s.url.includes(`/_sim/${chaosMatch[1]}/health`) && s.paused === 0);
    for (const svc of matching) {
      void ctx.monitor.probeService(svc);
    }

    sendJson(res, 200, { chaos: updated });
    return;
  }

  throw new HttpError(404, `Endpoint not found: ${method} ${pathname}`);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

async function serveStatic(pathname: string, res: ServerResponse): Promise<void> {
  let reqPath = pathname === '/' ? '/index.html' : pathname;
  if (reqPath === '/status') {
    reqPath = '/index.html';
  }

  const safePath = normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = resolve(join(PUBLIC_DIR, safePath));

  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  try {
    const content = await readFile(fullPath);
    const ext = extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'Content-Length': content.length,
    });
    res.end(content);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}
