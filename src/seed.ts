import type { PulseDatabase } from './db.ts';

export function seedInitialData(db: PulseDatabase, baseUrl: string): void {
  if (db.listServices().length > 0) return;

  const definitions = [
    {
      name: 'Auth & OAuth2 Gateway',
      url: `${baseUrl}/_sim/auth-api/health`,
      category: 'Core Platform',
      region: 'eu-west-1',
      interval_sec: 10,
      degraded_threshold_ms: 300,
      baseLatency: 48,
    },
    {
      name: 'Payments & Billing API',
      url: `${baseUrl}/_sim/payments-api/health`,
      category: 'Core Platform',
      region: 'us-east-1',
      interval_sec: 10,
      degraded_threshold_ms: 350,
      baseLatency: 105,
    },
    {
      name: 'Vector & Search Engine',
      url: `${baseUrl}/_sim/search-index/health`,
      category: 'Data & AI',
      region: 'eu-central-1',
      interval_sec: 12,
      degraded_threshold_ms: 400,
      baseLatency: 132,
    },
    {
      name: 'Realtime Notifications Broker',
      url: `${baseUrl}/_sim/realtime-ws/health`,
      category: 'Messaging',
      region: 'eu-west-1',
      interval_sec: 10,
      degraded_threshold_ms: 280,
      baseLatency: 41,
    },
    {
      name: 'Global Edge Assets CDN',
      url: `${baseUrl}/_sim/edge-cdn/health`,
      category: 'Edge & Delivery',
      region: 'global-anycast',
      interval_sec: 15,
      degraded_threshold_ms: 220,
      baseLatency: 28,
    },
  ];

  const now = Date.now();
  const createdIds: string[] = [];

  for (const def of definitions) {
    const svc = db.createService({
      name: def.name,
      url: def.url,
      category: def.category,
      region: def.region,
      interval_sec: def.interval_sec,
      degraded_threshold_ms: def.degraded_threshold_ms,
      expected_status: 200,
      timeout_ms: 4000,
      is_public: true,
    });
    createdIds.push(svc.id);

    // Populate 32 historical probes for immediate sparklines & uptime history
    for (let i = 32; i >= 1; i -= 1) {
      const ts = new Date(now - i * 60_000).toISOString();
      const wave = Math.round(Math.sin(i * 0.5) * 14 + Math.random() * 18);
      let latency = Math.max(12, def.baseLatency + wave);
      let status: 'operational' | 'degraded' | 'down' = 'operational';
      let statusCode: number | null = 200;
      let errMsg: string | null = null;

      // Add one brief historical latency spike on Search Engine so charts look realistic
      if (def.name.includes('Search') && (i === 14 || i === 13)) {
        latency = 475 + Math.round(Math.random() * 60);
        status = 'degraded';
        errMsg = `High latency (${latency}ms >= ${def.degraded_threshold_ms}ms threshold)`;
      }

      db.recordHealthCheck({
        service_id: svc.id,
        checked_at: ts,
        status,
        status_code: statusCode,
        latency_ms: latency,
        error_message: errMsg,
        consecutive_failures: 0,
      });
    }
  }

  // Create one resolved historical incident so the Incident Timeline demonstrates full workflow
  const searchServiceId = createdIds[2];
  if (searchServiceId) {
    const inc = db.createIncident({
      service_id: searchServiceId,
      title: 'Elevated p95 latency on Vector & Search Engine',
      severity: 'minor',
      summary: 'Index compaction caused temporary latency spikes above 450ms in eu-central-1.',
    });
    db.addIncidentUpdate(
      inc.id,
      'identified',
      'Root cause isolated to background segment merge competing for IOPS on replica shard-02.'
    );
    db.addIncidentUpdate(
      inc.id,
      'resolved',
      'Throttled compaction I/O budget and rebalanced read traffic. Latency returned to ~130ms.'
    );
  }
}
