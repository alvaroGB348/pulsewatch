import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { PulseDatabase } from '../src/db.ts';
import { computeServiceMetrics, percentile } from '../src/metrics.ts';
import { MonitorEngine } from '../src/monitor.ts';
import { createAppServer } from '../src/server.ts';
import { ChaosSimulator } from '../src/simulator.ts';
import { SseBroker } from '../src/sse.ts';

describe('Metrics calculations', () => {
  it('computes accurate percentiles and uptime percentages', () => {
    assert.equal(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 50), 50);
    assert.equal(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95), 100);

    const metrics = computeServiceMetrics([
      { id: 1, service_id: 's1', checked_at: '', status: 'operational', status_code: 200, latency_ms: 40, error_message: null },
      { id: 2, service_id: 's1', checked_at: '', status: 'operational', status_code: 200, latency_ms: 60, error_message: null },
      { id: 3, service_id: 's1', checked_at: '', status: 'degraded', status_code: 200, latency_ms: 500, error_message: 'slow' },
      { id: 4, service_id: 's1', checked_at: '', status: 'down', status_code: 503, latency_ms: 100, error_message: '503' },
    ]);

    assert.equal(metrics.total_checks, 4);
    assert.equal(metrics.failed_checks, 1);
    assert.equal(metrics.uptime_pct, 75);
    assert.equal(metrics.avg_latency_ms, 175);
    assert.equal(metrics.p95_latency_ms, 500);
  });
});

describe('PulseWatch API & Automated Incident Lifecycle', () => {
  let db: PulseDatabase;
  let sse: SseBroker;
  let simulator: ChaosSimulator;
  let monitor: MonitorEngine;
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    db = new PulseDatabase(':memory:');
    sse = new SseBroker();
    simulator = new ChaosSimulator();
    monitor = new MonitorEngine(db, sse);
    server = createAppServer({ db, monitor, sse, simulator });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    monitor.stop();
    sse.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  it('validates input and supports full service CRUD', async () => {
    // Reject invalid URL
    const badRes = await fetch(`${baseUrl}/api/services`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bad', url: 'ftp://invalid.local' }),
    });
    assert.equal(badRes.status, 400);

    // Create valid service pointing to built-in simulator
    const createRes = await fetch(`${baseUrl}/api/services`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Auth Service',
        url: `${baseUrl}/_sim/auth-api/health`,
        category: 'Core',
        degraded_threshold_ms: 400,
      }),
    });
    assert.equal(createRes.status, 201);
    const { service } = (await createRes.json()) as { service: { id: string; name: string } };
    assert.equal(service.name, 'Auth Service');

    // Pause service via PATCH
    const patchRes = await fetch(`${baseUrl}/api/services/${service.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as { service: { status: string; paused: number } };
    assert.equal(patched.service.paused, 1);
    assert.equal(patched.service.status, 'paused');

    // Delete service
    const delRes = await fetch(`${baseUrl}/api/services/${service.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
  });

  it('auto-opens an incident on outage and auto-resolves on recovery', async () => {
    const svc = db.createService({
      name: 'Payments Core',
      url: `${baseUrl}/_sim/payments-api/health`,
      degraded_threshold_ms: 400,
    });

    // 1. Healthy probe
    const okCheck = await monitor.probeService(svc);
    assert.ok(okCheck);
    assert.equal(okCheck.status, 'operational');
    assert.equal(db.listIncidents().length, 0);

    // 2. Inject 503 outage via Chaos API
    simulator.setFault('payments-api', 'down');
    const latestSvc = db.getServiceById(svc.id)!;
    const downCheck = await monitor.probeService(latestSvc);
    assert.ok(downCheck);
    assert.equal(downCheck.status, 'down');
    assert.equal(downCheck.status_code, 503);

    const openIncidents = db.listIncidents();
    assert.equal(openIncidents.length, 1);
    assert.equal(openIncidents[0].state, 'investigating');
    assert.equal(db.listWebhookEvents().length, 1);

    // 3. Recover service and probe again -> incident auto-resolves
    simulator.setFault('payments-api', 'healthy');
    const recoveredSvc = db.getServiceById(svc.id)!;
    const recoveredCheck = await monitor.probeService(recoveredSvc);
    assert.ok(recoveredCheck);
    assert.equal(recoveredCheck.status, 'operational');

    const resolvedIncidents = db.listIncidents();
    assert.equal(resolvedIncidents[0].state, 'resolved');
    assert.ok(resolvedIncidents[0].resolved_at);
  });

  it('exposes only public services on /api/public/status', async () => {
    db.createService({ name: 'Public API', url: `${baseUrl}/_sim/auth-api/health`, is_public: true });
    db.createService({ name: 'Internal Admin', url: `${baseUrl}/_sim/edge-cdn/health`, is_public: false });

    const res = await fetch(`${baseUrl}/api/public/status`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as { services: Array<{ name: string }> };
    assert.equal(data.services.length, 1);
    assert.equal(data.services[0].name, 'Public API');
  });
});
