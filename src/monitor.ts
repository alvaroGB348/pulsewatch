import { performance } from 'node:perf_hooks';
import type { PulseDatabase } from './db.ts';
import { computeServiceMetrics } from './metrics.ts';
import type { SseBroker } from './sse.ts';
import type { HealthCheckRecord, MonitoredService } from './types.ts';

export class MonitorEngine {
  private db: PulseDatabase;
  private sse: SseBroker;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = new Set<string>();
  private lastRunAt = new Map<string, number>();
  private stopped = false;

  constructor(db: PulseDatabase, sse: SseBroker) {
    this.db = db;
    this.sse = sse;
  }

  start(tickMs = 2000): void {
    this.stopped = false;
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, tickMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    const services = this.db.listServices();
    const now = Date.now();
    for (const svc of services) {
      if (svc.paused === 1) continue;
      if (this.inFlight.has(svc.id)) continue;
      const last = this.lastRunAt.get(svc.id) ?? 0;
      if (now - last >= svc.interval_sec * 1000) {
        void this.probeService(svc);
      }
    }
  }

  async probeAllActive(): Promise<HealthCheckRecord[]> {
    const services = this.db.listServices().filter((s) => s.paused === 0);
    const results = await Promise.all(services.map((s) => this.probeService(s)));
    return results.filter((r): r is HealthCheckRecord => r !== null);
  }

  async probeServiceById(serviceId: string): Promise<HealthCheckRecord | null> {
    const svc = this.db.getServiceById(serviceId);
    if (!svc) return null;
    return this.probeService(svc);
  }

  async probeService(svc: MonitoredService): Promise<HealthCheckRecord | null> {
    if (this.inFlight.has(svc.id)) return null;
    this.inFlight.add(svc.id);
    this.lastRunAt.set(svc.id, Date.now());

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), svc.timeout_ms);
    const started = performance.now();

    let statusCode: number | null = null;
    let errorMessage: string | null = null;
    let status: 'operational' | 'degraded' | 'down' = 'operational';

    try {
      const response = await fetch(svc.url, {
        method: svc.method,
        signal: controller.signal,
        headers: {
          'User-Agent': 'PulseWatch-Probe/1.0',
          Accept: 'application/json, text/plain, */*',
        },
      });
      statusCode = response.status;
      const latencyMs = Math.max(1, Math.round(performance.now() - started));

      if (response.status !== svc.expected_status) {
        status = 'down';
        errorMessage = `Expected HTTP ${svc.expected_status}, received ${response.status}`;
      } else if (latencyMs >= svc.degraded_threshold_ms) {
        status = 'degraded';
        errorMessage = `High latency (${latencyMs}ms >= ${svc.degraded_threshold_ms}ms threshold)`;
      }

      return await this.finalizeProbe(svc, status, statusCode, latencyMs, errorMessage);
    } catch (err) {
      const latencyMs = Math.max(1, Math.round(performance.now() - started));
      const msg = err instanceof Error ? err.message : String(err);
      errorMessage = msg.includes('abort')
        ? `Request timed out after ${svc.timeout_ms}ms`
        : msg;
      return await this.finalizeProbe(svc, 'down', null, latencyMs, errorMessage);
    } finally {
      clearTimeout(timeout);
      this.inFlight.delete(svc.id);
    }
  }

  private async finalizeProbe(
    svc: MonitoredService,
    status: 'operational' | 'degraded' | 'down',
    statusCode: number | null,
    latencyMs: number,
    errorMessage: string | null
  ): Promise<HealthCheckRecord | null> {
    if (this.stopped) return null;
    const current = this.db.getServiceById(svc.id);
    if (!current) return null;

    const previousStatus = current.status;
    const consecutiveFailures = status === 'down' ? current.consecutive_failures + 1 : 0;
    const checkedAt = new Date().toISOString();

    const check = this.db.recordHealthCheck({
      service_id: svc.id,
      checked_at: checkedAt,
      status,
      status_code: statusCode,
      latency_ms: latencyMs,
      error_message: errorMessage,
      consecutive_failures: consecutiveFailures,
    });

    const updatedSvc = this.db.getServiceById(svc.id);
    const recentChecks = this.db.getRecentChecks(svc.id, 60);
    const metrics = computeServiceMetrics(recentChecks);

    this.sse.broadcast('check', {
      service: updatedSvc,
      check,
      metrics,
    });

    // Automated incident creation & auto-recovery logic
    const openIncident = this.db.getOpenIncidentForService(svc.id);

    if (status === 'down' && !openIncident) {
      const incident = this.db.createIncident({
        service_id: svc.id,
        title: `${svc.name} outage detected`,
        severity: consecutiveFailures >= 2 ? 'critical' : 'major',
        summary: errorMessage ?? `Health probe failed on ${svc.url}`,
      });
      this.sse.broadcast('incident', { action: 'created', incident });
      await this.dispatchAlert('incident.created', {
        incident_id: incident.id,
        service: svc.name,
        url: svc.url,
        severity: incident.severity,
        reason: incident.summary,
        timestamp: checkedAt,
      });
    } else if (status === 'degraded' && previousStatus === 'operational') {
      await this.dispatchAlert('service.degraded', {
        service: svc.name,
        url: svc.url,
        latency_ms: latencyMs,
        threshold_ms: svc.degraded_threshold_ms,
        timestamp: checkedAt,
      });
    } else if (status === 'operational' && openIncident) {
      const resolved = this.db.addIncidentUpdate(
        openIncident.id,
        'resolved',
        `Automated recovery verified: endpoint responded HTTP ${statusCode} in ${latencyMs}ms.`
      );
      if (resolved) {
        this.sse.broadcast('incident', { action: 'resolved', incident: resolved });
        await this.dispatchAlert('incident.resolved', {
          incident_id: resolved.id,
          service: svc.name,
          latency_ms: latencyMs,
          timestamp: checkedAt,
        });
      }
    }

    return check;
  }

  private async dispatchAlert(eventType: string, payload: Record<string, unknown>): Promise<void> {
    const webhookUrl = this.db.getSetting('webhook_url', '').trim();

    if (!webhookUrl) {
      const event = this.db.recordWebhookEvent({
        event_type: eventType,
        target_url: 'local://alert-log (configure webhook URL in Alerts tab)',
        payload,
        delivery_status: 'simulated',
        response_code: 200,
      });
      this.sse.broadcast('webhook', event);
      return;
    }

    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(webhookUrl, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-PulseWatch-Event': eventType,
        },
        body: JSON.stringify({ event: eventType, data: payload }),
      });
      clearTimeout(t);

      const event = this.db.recordWebhookEvent({
        event_type: eventType,
        target_url: webhookUrl,
        payload,
        delivery_status: res.ok ? 'delivered' : 'failed',
        response_code: res.status,
      });
      this.sse.broadcast('webhook', event);
    } catch {
      const event = this.db.recordWebhookEvent({
        event_type: eventType,
        target_url: webhookUrl,
        payload,
        delivery_status: 'failed',
        response_code: null,
      });
      this.sse.broadcast('webhook', event);
    }
  }
}
