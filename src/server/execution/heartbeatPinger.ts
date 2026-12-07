import http from 'node:http';
import https from 'node:https';

const heartbeatHttpsAgent = new https.Agent({
  keepAlive: false,
  family: 4,
});

const heartbeatHttpAgent = new http.Agent({
  keepAlive: false,
  family: 4,
});

export const DEFAULT_HEARTBEAT_INTERVAL_SEC = 60;
export const MIN_HEARTBEAT_INTERVAL_SEC = 15;
export const MAX_HEARTBEAT_INTERVAL_SEC = 3600;

export function clampHeartbeatIntervalSec(raw: unknown): number {
  const parsed = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_HEARTBEAT_INTERVAL_SEC;
  }
  return Math.max(
    MIN_HEARTBEAT_INTERVAL_SEC,
    Math.min(MAX_HEARTBEAT_INTERVAL_SEC, Math.round(parsed))
  );
}

export function parseHeartbeatUrl(raw: string | undefined): URL | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function sendHeartbeatPing(
  targetUrl: string | URL,
  timeoutMs = 5_000
): Promise<boolean> {
  const parsed = typeof targetUrl === 'string' ? parseHeartbeatUrl(targetUrl) : targetUrl;
  if (!parsed) return false;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(ok);
    };

    try {
      const isHttps = parsed.protocol === 'https:';
      const requestFn = isHttps ? https.request : http.request;
      const req = requestFn(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          method: 'GET',
          headers: {
            'User-Agent': 'apex-v7-heartbeat/1.0',
          },
          family: 4,
          agent: isHttps ? heartbeatHttpsAgent : heartbeatHttpAgent,
          timeout: timeoutMs,
        },
        (res) => {
          res.resume();
          res.on('end', () => finish((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300));
          res.on('error', () => finish(false));
        }
      );

      timer = setTimeout(() => {
        req.destroy(new Error('heartbeat request timeout'));
        finish(false);
      }, timeoutMs + 1_000);

      req.on('timeout', () => {
        req.destroy(new Error('heartbeat socket timeout'));
        finish(false);
      });
      req.on('error', () => finish(false));
      req.end();
    } catch {
      finish(false);
    }
  });
}

export interface HeartbeatPingerOptions {
  url?: string;
  intervalSec?: number | string;
  intervalMsOverride?: number;
  timeoutMs?: number;
  pingFn?: (url: URL, timeoutMs: number) => Promise<boolean>;
  /** Optional health gate; if it returns false (or throws), the dead-man's-switch ping is withheld. */
  healthCheck?: () => boolean | Promise<boolean>;
  logger?: Pick<Console, 'log' | 'warn'>;
}

export class HeartbeatPinger {
  private readonly parsedUrl: URL | null;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly pingFn: (url: URL, timeoutMs: number) => Promise<boolean>;
  private readonly healthCheck?: () => boolean | Promise<boolean>;
  private readonly logger: Pick<Console, 'log' | 'warn'>;

  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private lastOk: boolean | null = null;

  constructor(options: HeartbeatPingerOptions = {}) {
    this.parsedUrl = parseHeartbeatUrl(options.url);
    const intervalSec = clampHeartbeatIntervalSec(options.intervalSec);
    this.intervalMs =
      typeof options.intervalMsOverride === 'number' && options.intervalMsOverride > 0
        ? options.intervalMsOverride
        : intervalSec * 1_000;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.pingFn = options.pingFn ?? sendHeartbeatPing;
    this.healthCheck = options.healthCheck;
    this.logger = options.logger ?? console;
  }

  public isEnabled(): boolean {
    return this.parsedUrl !== null;
  }

  public async pingOnce(): Promise<boolean> {
    if (!this.parsedUrl || this.inFlight) {
      return false;
    }
    this.inFlight = true;
    try {
      if (this.healthCheck) {
        let healthy = false;
        try {
          healthy = Boolean(await this.healthCheck());
        } catch {
          healthy = false;
        }
        if (!healthy) {
          if (this.lastOk !== false) {
            this.logger.warn(
              `[Apex v7] Heartbeat ping withheld: local health check failed (host=${this.parsedUrl.hostname})`
            );
          }
          this.lastOk = false;
          return false;
        }
      }

      const ok = await this.pingFn(this.parsedUrl, this.timeoutMs);
      if (!ok && this.lastOk !== false) {
        this.logger.warn(
          `[Apex v7] Heartbeat ping failed (host=${this.parsedUrl.hostname})`
        );
      } else if (ok && this.lastOk === false) {
        this.logger.log(
          `[Apex v7] Heartbeat ping recovered (host=${this.parsedUrl.hostname})`
        );
      }
      this.lastOk = ok;
      return ok;
    } catch {
      if (this.lastOk !== false) {
        this.logger.warn(
          `[Apex v7] Heartbeat ping threw unexpected error (host=${this.parsedUrl.hostname})`
        );
      }
      this.lastOk = false;
      return false;
    } finally {
      this.inFlight = false;
    }
  }

  public start(): void {
    if (!this.parsedUrl || this.timer !== null) {
      return;
    }
    this.logger.log(
      `[Apex v7] Heartbeat pinger enabled (host=${this.parsedUrl.hostname}, interval=${Math.round(this.intervalMs / 1000)}s)`
    );
    void this.pingOnce();
    this.timer = setInterval(() => {
      void this.pingOnce();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
