import type { HealthCheckRecord, ServiceMetrics } from './types.ts';

export function percentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sortedValues.length) - 1;
  const clamped = Math.max(0, Math.min(sortedValues.length - 1, idx));
  return Math.round(sortedValues[clamped]);
}

export function computeServiceMetrics(checks: HealthCheckRecord[]): ServiceMetrics {
  const total = checks.length;
  if (total === 0) {
    return {
      uptime_pct: 100,
      avg_latency_ms: 0,
      p50_latency_ms: 0,
      p95_latency_ms: 0,
      total_checks: 0,
      failed_checks: 0,
    };
  }

  let failed = 0;
  let latencySum = 0;
  const latencies: number[] = [];

  for (const check of checks) {
    if (check.status === 'down') {
      failed += 1;
    }
    latencySum += check.latency_ms;
    latencies.push(check.latency_ms);
  }

  latencies.sort((a, b) => a - b);

  const uptimePct = Number((((total - failed) / total) * 100).toFixed(2));
  return {
    uptime_pct: uptimePct,
    avg_latency_ms: Math.round(latencySum / total),
    p50_latency_ms: percentile(latencies, 50),
    p95_latency_ms: percentile(latencies, 95),
    total_checks: total,
    failed_checks: failed,
  };
}
