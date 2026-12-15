export type ServiceStatus = 'operational' | 'degraded' | 'down' | 'paused';
export type IncidentSeverity = 'minor' | 'major' | 'critical';
export type IncidentState = 'investigating' | 'identified' | 'monitoring' | 'resolved';
export type HttpMethod = 'GET' | 'HEAD' | 'POST';

export interface MonitoredService {
  id: string;
  name: string;
  slug: string;
  url: string;
  method: HttpMethod;
  region: string;
  category: string;
  interval_sec: number;
  timeout_ms: number;
  expected_status: number;
  degraded_threshold_ms: number;
  is_public: number;
  paused: number;
  status: ServiceStatus;
  last_checked_at: string | null;
  last_latency_ms: number | null;
  last_status_code: number | null;
  last_error: string | null;
  consecutive_failures: number;
  created_at: string;
}

export interface HealthCheckRecord {
  id: number;
  service_id: string;
  checked_at: string;
  status: 'operational' | 'degraded' | 'down';
  status_code: number | null;
  latency_ms: number;
  error_message: string | null;
}

export interface IncidentRecord {
  id: string;
  service_id: string;
  service_name?: string;
  title: string;
  severity: IncidentSeverity;
  state: IncidentState;
  started_at: string;
  resolved_at: string | null;
  summary: string;
}

export interface IncidentUpdateRecord {
  id: number;
  incident_id: string;
  state: IncidentState;
  message: string;
  created_at: string;
}

export interface WebhookEventRecord {
  id: number;
  event_type: string;
  target_url: string;
  payload_json: string;
  delivery_status: 'delivered' | 'simulated' | 'failed';
  response_code: number | null;
  created_at: string;
}

export interface ServiceMetrics {
  uptime_pct: number;
  avg_latency_ms: number;
  p50_latency_ms: number;
  p95_latency_ms: number;
  total_checks: number;
  failed_checks: number;
}

export interface ServiceWithTelemetry extends MonitoredService {
  metrics: ServiceMetrics;
  recent_checks: HealthCheckRecord[];
}

export interface ChaosFaultConfig {
  mode: 'healthy' | 'slow' | 'flaky' | 'down';
  addedLatencyMs: number;
  errorRate: number;
  statusCode: number;
}
