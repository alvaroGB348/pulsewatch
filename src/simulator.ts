import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ChaosFaultConfig } from './types.ts';

export interface SimulatedServiceMeta {
  key: string;
  label: string;
  baseLatencyMs: number;
  jitterMs: number;
  fault: ChaosFaultConfig;
}

const DEFAULT_SIMULATED_SERVICES: Array<Omit<SimulatedServiceMeta, 'fault'>> = [
  { key: 'auth-api', label: 'Auth & OAuth2 Gateway', baseLatencyMs: 42, jitterMs: 25 },
  { key: 'payments-api', label: 'Payments & Stripe Webhook Core', baseLatencyMs: 95, jitterMs: 45 },
  { key: 'search-index', label: 'Vector & Elastic Search Engine', baseLatencyMs: 118, jitterMs: 55 },
  { key: 'realtime-ws', label: 'Realtime Notifications Broker', baseLatencyMs: 36, jitterMs: 18 },
  { key: 'edge-cdn', label: 'Global Edge Assets CDN', baseLatencyMs: 24, jitterMs: 12 },
];

export class ChaosSimulator {
  private services = new Map<string, SimulatedServiceMeta>();

  constructor() {
    for (const svc of DEFAULT_SIMULATED_SERVICES) {
      this.services.set(svc.key, {
        ...svc,
        fault: {
          mode: 'healthy',
          addedLatencyMs: 0,
          errorRate: 0,
          statusCode: 200,
        },
      });
    }
  }

  listConfigs(): SimulatedServiceMeta[] {
    return Array.from(this.services.values());
  }

  setFault(key: string, mode: ChaosFaultConfig['mode']): SimulatedServiceMeta | undefined {
    const target = this.services.get(key);
    if (!target) return undefined;

    if (mode === 'healthy') {
      target.fault = { mode: 'healthy', addedLatencyMs: 0, errorRate: 0, statusCode: 200 };
    } else if (mode === 'slow') {
      target.fault = { mode: 'slow', addedLatencyMs: 650, errorRate: 0, statusCode: 200 };
    } else if (mode === 'flaky') {
      target.fault = { mode: 'flaky', addedLatencyMs: 220, errorRate: 0.55, statusCode: 502 };
    } else if (mode === 'down') {
      target.fault = { mode: 'down', addedLatencyMs: 60, errorRate: 1, statusCode: 503 };
    }

    return target;
  }

  async handleHealthRequest(key: string, _req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const svc = this.services.get(key);
    if (!svc) return false;

    const jitter = Math.floor(Math.random() * svc.jitterMs);
    const delayMs = svc.baseLatencyMs + jitter + svc.fault.addedLatencyMs;

    await new Promise((resolve) => setTimeout(resolve, delayMs));

    const shouldFail = svc.fault.errorRate > 0 && Math.random() < svc.fault.errorRate;
    const statusCode = shouldFail ? svc.fault.statusCode : 200;

    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        service: svc.key,
        status: statusCode === 200 ? 'ok' : 'error',
        chaos_mode: svc.fault.mode,
        simulated_latency_ms: delayMs,
        timestamp: new Date().toISOString(),
      })
    );
    return true;
  }
}
