import { resolve } from 'node:path';
import { PulseDatabase } from './db.ts';
import { MonitorEngine } from './monitor.ts';
import { seedInitialData } from './seed.ts';
import { createAppServer } from './server.ts';
import { ChaosSimulator } from './simulator.ts';
import { SseBroker } from './sse.ts';

const PORT = Number(process.env.PORT ?? 3456);
const HOST = process.env.HOST ?? '127.0.0.1';
const DB_PATH = resolve(process.env.DB_PATH ?? './data/pulsewatch.sqlite');

const db = new PulseDatabase(DB_PATH);
const sse = new SseBroker();
const simulator = new ChaosSimulator();
const monitor = new MonitorEngine(db, sse);

const server = createAppServer({ db, monitor, sse, simulator });

server.listen(PORT, HOST, () => {
  const baseUrl = `http://${HOST}:${PORT}`;
  seedInitialData(db, baseUrl);
  sse.start();
  monitor.start(2000);

  console.log(`\n  PulseWatch Observability Platform running at ${baseUrl}`);
  console.log(`  Public Status Page: ${baseUrl}/?view=status`);
  console.log(`  SQLite Database:    ${DB_PATH}\n`);

  // Run an initial live probe wave right after startup
  setTimeout(() => {
    void monitor.probeAllActive();
  }, 600);
});

function shutdown(signal: string): void {
  console.log(`\nReceived ${signal}, shutting down PulseWatch gracefully...`);
  monitor.stop();
  sse.stop();
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
