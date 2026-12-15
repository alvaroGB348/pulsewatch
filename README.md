# PulseWatch — Real-Time API Observability, Latency Telemetry & Incident Platform

![Node.js](https://img.shields.io/badge/Node.js-22%2B%20Native%20TS-339933?logo=nodedotjs)
![SQLite](https://img.shields.io/badge/SQLite-WAL%20Mode-003B57?logo=sqlite)
![Zero Dependencies](https://img.shields.io/badge/Runtime%20Dependencies-0-6366f1)
![License](https://img.shields.io/badge/License-MIT-blue)

**PulseWatch** is a self-hosted, full-stack SRE observability and incident management platform inspired by BetterStack, Datadog Synthetics, and Atlassian Statuspage.

It continuously monitors HTTP endpoints, computes real-time **SLA uptime and p50/p95 latency percentiles**, streams live telemetry over **Server-Sent Events (SSE)**, automatically opens and resolves incidents during outages, dispatches webhook alerts, and exposes a customer-facing **Public Status Page** — all with **zero third-party runtime dependencies**.

---

## Architecture

```mermaid
flowchart LR
  UI["Observability Dashboard & Public Status UI"] -->|REST API| API["Node.js HTTP Server (TypeScript)"]
  API -->|SSE /api/stream| UI
  Scheduler["Async Probe Scheduler"] -->|HTTP Fetch + AbortController| Targets["External APIs & Built-in Chaos Microservices"]
  Scheduler -->|Write checks & incidents| DB[("SQLite WAL (node:sqlite)")]
  Scheduler -->|Broadcast telemetry| SSE["SSE Broker"]
  Scheduler -->|Alert payloads| Alerts["Webhook Dispatcher"]
  API --> DB
  API --> Chaos["Chaos Fault Injector"]
```

---

## Key Engineering Highlights

- **Zero External Runtime Dependencies**: Built strictly on modern Node.js standard library APIs (`node:sqlite`, `node:http`, `node:test`, native TypeScript execution, `fetch` + `AbortController`) — zero supply-chain bloat and sub-second cold start.
- **Real-Time Telemetry via SSE**: Live probe results, incident transitions, and alert deliveries stream directly to connected dashboards without polling overhead.
- **Automated Incident Lifecycle**: Detects HTTP errors and timeouts, automatically opens an incident (`investigating`), dispatches an alert payload, and **auto-resolves** the incident when the endpoint recovers.
- **Built-in Chaos Engineering Lab**: Ships with 5 local simulated microservices (`/_sim/*/health`) supporting live injection of **latency spikes (+650ms)**, **flaky 502 responses**, and **hard 503 outages** — ideal for live demos without relying on third-party APIs.
- **SLA & Tail-Latency Metrics**: Tracks rolling uptime percentages, average latency, and **p50 / p95 response times** rendered with custom SVG sparklines and 60-probe status bars.
- **Production Practices**: WAL-mode SQLite schema with foreign keys & indexes, request validation, sliding-window rate limiting, security headers, OpenAPI 3.0 specification (`docs/openapi.yaml`), Dockerfile + Docker Compose, GitHub Actions CI, and automated integration tests.

---

## Quick Start

### Prerequisites
- **Node.js 22.13+** (or Node.js 24 / 26)

### Run Locally
```bash
npm start
```
Then open:
- **SRE Dashboard:** `http://127.0.0.1:3456`
- **Public Status Page:** `http://127.0.0.1:3456/?view=status`

### Run Automated Tests
```bash
npm test
```

### Run with Docker
```bash
docker compose up --build
```

---

## Live Demo Script (Great for a 45-Second LinkedIn Video)

1. Start PulseWatch with `npm start` and open `http://127.0.0.1:3456`.
2. Show the green **All Systems Operational** banner, SLA bars, SVG sparklines, and live SSE telemetry stream.
3. In **Quick Fault Injection** (or **Chaos Lab**), click **503** on `payments-api`.
4. Watch the live probe turn red, an **automated incident** appear in the **Incidents** tab, and a webhook alert log in **Alerts**.
5. Switch to **Public Status** to show how customers see the degraded status cleanly separated from internal controls.
6. Click **OK** on `payments-api` and watch PulseWatch automatically verify recovery and resolve the incident.

---

## Project Structure

```text
pulsewatch/
├── src/
│   ├── index.ts        # Entry point & graceful shutdown
│   ├── server.ts       # HTTP server, REST API, rate limiter, static hosting
│   ├── db.ts           # SQLite schema migrations & typed repository layer
│   ├── monitor.ts      # Probe scheduler, incident automation & webhook dispatch
│   ├── metrics.ts      # Uptime SLA & p50/p95 percentile engine
│   ├── sse.ts          # Server-Sent Events pub/sub broker
│   ├── simulator.ts    # Built-in microservices & chaos fault injector
│   ├── seed.ts         # Realistic first-run telemetry & incident history
│   └── types.ts        # Strict TypeScript domain models
├── public/             # Responsive dark-mode Observability UI & Public Status Page
├── tests/              # Unit & HTTP integration test suite (node:test)
├── docs/openapi.yaml   # OpenAPI 3.0 API contract
├── Dockerfile
├── docker-compose.yml
└── .github/workflows/ci.yml
```
