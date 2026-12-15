import type { ServerResponse } from 'node:http';

export class SseBroker {
  private clients = new Set<ServerResponse>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  start(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      for (const res of this.clients) {
        if (res.writableEnded) {
          this.clients.delete(res);
          continue;
        }
        res.write(': heartbeat\n\n');
      }
    }, 20_000);
    this.heartbeatTimer.unref();
  }

  stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const res of this.clients) {
      try {
        res.end();
      } catch {
        // Ignore already-closed responses
      }
    }
    this.clients.clear();
  }

  subscribe(res: ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
    this.clients.add(res);

    res.on('close', () => {
      this.clients.delete(res);
    });
  }

  broadcast(event: string, payload: unknown): void {
    const serialized = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.clients) {
      if (res.writableEnded) {
        this.clients.delete(res);
        continue;
      }
      try {
        res.write(serialized);
      } catch {
        this.clients.delete(res);
      }
    }
  }

  clientCount(): number {
    return this.clients.size;
  }
}
