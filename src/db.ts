import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  HealthCheckRecord,
  HttpMethod,
  IncidentRecord,
  IncidentSeverity,
  IncidentState,
  IncidentUpdateRecord,
  MonitoredService,
  ServiceStatus,
  WebhookEventRecord,
} from './types.ts';

export class PulseDatabase {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS services (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        url TEXT NOT NULL,
        method TEXT NOT NULL DEFAULT 'GET',
        region TEXT NOT NULL DEFAULT 'eu-west-1',
        category TEXT NOT NULL DEFAULT 'Core API',
        interval_sec INTEGER NOT NULL DEFAULT 15,
        timeout_ms INTEGER NOT NULL DEFAULT 5000,
        expected_status INTEGER NOT NULL DEFAULT 200,
        degraded_threshold_ms INTEGER NOT NULL DEFAULT 450,
        is_public INTEGER NOT NULL DEFAULT 1,
        paused INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'operational',
        last_checked_at TEXT,
        last_latency_ms INTEGER,
        last_status_code INTEGER,
        last_error TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS health_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        service_id TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        status TEXT NOT NULL,
        status_code INTEGER,
        latency_ms INTEGER NOT NULL,
        error_message TEXT,
        FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_checks_service_time
        ON health_checks(service_id, checked_at DESC);

      CREATE TABLE IF NOT EXISTS incidents (
        id TEXT PRIMARY KEY,
        service_id TEXT NOT NULL,
        title TEXT NOT NULL,
        severity TEXT NOT NULL,
        state TEXT NOT NULL,
        started_at TEXT NOT NULL,
        resolved_at TEXT,
        summary TEXT NOT NULL,
        FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_incidents_state
        ON incidents(state, started_at DESC);

      CREATE TABLE IF NOT EXISTS incident_updates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        incident_id TEXT NOT NULL,
        state TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS webhook_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        target_url TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        delivery_status TEXT NOT NULL,
        response_code INTEGER,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  getSetting(key: string, fallback: string): string {
    const row = this.db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row ? row.value : fallback;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value);
  }

  listServices(publicOnly = false): MonitoredService[] {
    const sql = publicOnly
      ? 'SELECT * FROM services WHERE is_public = 1 ORDER BY category ASC, name ASC'
      : 'SELECT * FROM services ORDER BY category ASC, name ASC';
    return this.db.prepare(sql).all() as unknown as MonitoredService[];
  }

  getServiceById(id: string): MonitoredService | undefined {
    return this.db
      .prepare('SELECT * FROM services WHERE id = ?')
      .get(id) as unknown as MonitoredService | undefined;
  }

  createService(input: {
    name: string;
    url: string;
    method?: HttpMethod;
    region?: string;
    category?: string;
    interval_sec?: number;
    timeout_ms?: number;
    expected_status?: number;
    degraded_threshold_ms?: number;
    is_public?: boolean;
  }): MonitoredService {
    const id = randomUUID();
    const baseSlug = input.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'service';
    const slug = `${baseSlug}-${id.slice(0, 6)}`;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO services (
          id, name, slug, url, method, region, category,
          interval_sec, timeout_ms, expected_status, degraded_threshold_ms,
          is_public, paused, status, consecutive_failures, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'operational', 0, ?)`
      )
      .run(
        id,
        input.name.trim(),
        slug,
        input.url.trim(),
        input.method ?? 'GET',
        input.region ?? 'eu-west-1',
        input.category ?? 'Core API',
        input.interval_sec ?? 15,
        input.timeout_ms ?? 5000,
        input.expected_status ?? 200,
        input.degraded_threshold_ms ?? 450,
        input.is_public === false ? 0 : 1,
        now
      );

    return this.getServiceById(id)!;
  }

  updateService(
    id: string,
    patch: Partial<{
      name: string;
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
    }>
  ): MonitoredService | undefined {
    const existing = this.getServiceById(id);
    if (!existing) return undefined;

    const nextPaused = patch.paused ?? existing.paused;
    const nextStatus: ServiceStatus =
      nextPaused === 1
        ? 'paused'
        : existing.status === 'paused'
          ? 'operational'
          : existing.status;

    this.db
      .prepare(
        `UPDATE services SET
          name = ?, url = ?, method = ?, region = ?, category = ?,
          interval_sec = ?, timeout_ms = ?, expected_status = ?,
          degraded_threshold_ms = ?, is_public = ?, paused = ?, status = ?
         WHERE id = ?`
      )
      .run(
        patch.name ?? existing.name,
        patch.url ?? existing.url,
        patch.method ?? existing.method,
        patch.region ?? existing.region,
        patch.category ?? existing.category,
        patch.interval_sec ?? existing.interval_sec,
        patch.timeout_ms ?? existing.timeout_ms,
        patch.expected_status ?? existing.expected_status,
        patch.degraded_threshold_ms ?? existing.degraded_threshold_ms,
        patch.is_public ?? existing.is_public,
        nextPaused,
        nextStatus,
        id
      );

    return this.getServiceById(id);
  }

  deleteService(id: string): boolean {
    const res = this.db.prepare('DELETE FROM services WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  recordHealthCheck(input: {
    service_id: string;
    checked_at: string;
    status: 'operational' | 'degraded' | 'down';
    status_code: number | null;
    latency_ms: number;
    error_message: string | null;
    consecutive_failures: number;
  }): HealthCheckRecord {
    const res = this.db
      .prepare(
        `INSERT INTO health_checks (
          service_id, checked_at, status, status_code, latency_ms, error_message
        ) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.service_id,
        input.checked_at,
        input.status,
        input.status_code,
        input.latency_ms,
        input.error_message
      );

    this.db
      .prepare(
        `UPDATE services SET
          status = ?, last_checked_at = ?, last_latency_ms = ?,
          last_status_code = ?, last_error = ?, consecutive_failures = ?
         WHERE id = ? AND paused = 0`
      )
      .run(
        input.status,
        input.checked_at,
        input.latency_ms,
        input.status_code,
        input.error_message,
        input.consecutive_failures,
        input.service_id
      );

    // Keep storage bounded to last 500 checks per service for crisp performance
    this.db
      .prepare(
        `DELETE FROM health_checks
         WHERE service_id = ?
           AND id NOT IN (
             SELECT id FROM health_checks
             WHERE service_id = ?
             ORDER BY id DESC
             LIMIT 500
           )`
      )
      .run(input.service_id, input.service_id);

    return {
      id: Number(res.lastInsertRowid),
      service_id: input.service_id,
      checked_at: input.checked_at,
      status: input.status,
      status_code: input.status_code,
      latency_ms: input.latency_ms,
      error_message: input.error_message,
    };
  }

  getRecentChecks(serviceId: string, limit = 60): HealthCheckRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM health_checks
         WHERE service_id = ?
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(serviceId, limit) as unknown as HealthCheckRecord[];
    return rows.reverse();
  }

  getOpenIncidentForService(serviceId: string): IncidentRecord | undefined {
    return this.db
      .prepare(
        `SELECT i.*, s.name AS service_name
         FROM incidents i
         JOIN services s ON s.id = i.service_id
         WHERE i.service_id = ? AND i.state != 'resolved'
         ORDER BY i.started_at DESC
         LIMIT 1`
      )
      .get(serviceId) as unknown as IncidentRecord | undefined;
  }

  listIncidents(limit = 50): (IncidentRecord & { updates: IncidentUpdateRecord[] })[] {
    const incidents = this.db
      .prepare(
        `SELECT i.*, s.name AS service_name
         FROM incidents i
         JOIN services s ON s.id = i.service_id
         ORDER BY CASE WHEN i.state = 'resolved' THEN 1 ELSE 0 END ASC, i.started_at DESC
         LIMIT ?`
      )
      .all(limit) as unknown as IncidentRecord[];

    const stmtUpdates = this.db.prepare(
      `SELECT * FROM incident_updates WHERE incident_id = ? ORDER BY created_at DESC, id DESC`
    );

    return incidents.map((inc) => ({
      ...inc,
      updates: stmtUpdates.all(inc.id) as unknown as IncidentUpdateRecord[],
    }));
  }

  getIncidentById(id: string): (IncidentRecord & { updates: IncidentUpdateRecord[] }) | undefined {
    const inc = this.db
      .prepare(
        `SELECT i.*, s.name AS service_name
         FROM incidents i
         JOIN services s ON s.id = i.service_id
         WHERE i.id = ?`
      )
      .get(id) as unknown as IncidentRecord | undefined;
    if (!inc) return undefined;
    const updates = this.db
      .prepare(
        `SELECT * FROM incident_updates WHERE incident_id = ? ORDER BY created_at DESC, id DESC`
      )
      .all(id) as unknown as IncidentUpdateRecord[];
    return { ...inc, updates };
  }

  createIncident(input: {
    service_id: string;
    title: string;
    severity: IncidentSeverity;
    summary: string;
    state?: IncidentState;
  }): IncidentRecord & { updates: IncidentUpdateRecord[] } {
    const id = `INC-${randomUUID().slice(0, 8).toUpperCase()}`;
    const now = new Date().toISOString();
    const state = input.state ?? 'investigating';

    this.db
      .prepare(
        `INSERT INTO incidents (id, service_id, title, severity, state, started_at, resolved_at, summary)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`
      )
      .run(id, input.service_id, input.title, input.severity, state, now, input.summary);

    this.db
      .prepare(
        `INSERT INTO incident_updates (incident_id, state, message, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(id, state, input.summary, now);

    return this.getIncidentById(id)!;
  }

  addIncidentUpdate(
    incidentId: string,
    state: IncidentState,
    message: string
  ): (IncidentRecord & { updates: IncidentUpdateRecord[] }) | undefined {
    const existing = this.getIncidentById(incidentId);
    if (!existing) return undefined;

    const now = new Date().toISOString();
    const resolvedAt = state === 'resolved' ? now : existing.resolved_at;

    this.db
      .prepare(
        `UPDATE incidents SET state = ?, resolved_at = ? WHERE id = ?`
      )
      .run(state, resolvedAt, incidentId);

    this.db
      .prepare(
        `INSERT INTO incident_updates (incident_id, state, message, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(incidentId, state, message.trim(), now);

    return this.getIncidentById(incidentId);
  }

  recordWebhookEvent(input: {
    event_type: string;
    target_url: string;
    payload: unknown;
    delivery_status: 'delivered' | 'simulated' | 'failed';
    response_code: number | null;
  }): WebhookEventRecord {
    const now = new Date().toISOString();
    const payloadJson = JSON.stringify(input.payload);
    const res = this.db
      .prepare(
        `INSERT INTO webhook_events (event_type, target_url, payload_json, delivery_status, response_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.event_type,
        input.target_url,
        payloadJson,
        input.delivery_status,
        input.response_code,
        now
      );

    return {
      id: Number(res.lastInsertRowid),
      event_type: input.event_type,
      target_url: input.target_url,
      payload_json: payloadJson,
      delivery_status: input.delivery_status,
      response_code: input.response_code,
      created_at: now,
    };
  }

  listWebhookEvents(limit = 30): WebhookEventRecord[] {
    return this.db
      .prepare('SELECT * FROM webhook_events ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as WebhookEventRecord[];
  }
}
