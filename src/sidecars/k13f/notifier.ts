import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type {
  ExecutedSpotOrder,
  K13fRebalanceRecord,
  K13fStatusSnapshot,
  ReconcileResult,
} from './types.ts';

export interface NotificationMessage {
  title: string;
  body: string;
  priority: 'default' | 'high' | 'urgent';
  tags?: string[];
  payload?: Record<string, unknown>;
}

export interface NotifierHttpRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

export type NotifierTransport = (req: NotifierHttpRequest) => Promise<{ statusCode: number }>;

const ntfyHttpsAgent = new https.Agent({ keepAlive: false, family: 4 });
const ntfyHttpAgent = new http.Agent({ keepAlive: false, family: 4 });

function sanitizeHeader(val: string): string {
  const cleaned = val.replace(/[\r\n]/g, ' ').trim();
  if (/^[\x20-\x7e]*$/.test(cleaned)) return cleaned;
  return `=?UTF-8?B?${Buffer.from(cleaned, 'utf8').toString('base64')}?=`;
}

export function createIpv4NotifierTransport(): NotifierTransport {
  return (reqOpts: NotifierHttpRequest): Promise<{ statusCode: number }> =>
    new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (statusCode: number) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve({ statusCode });
      };

      try {
        const parsed = new URL(reqOpts.url);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          finish(0);
          return;
        }
        const isHttps = parsed.protocol === 'https:';
        const requestFn = isHttps ? https.request : http.request;
        const req = requestFn(
          {
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || (isHttps ? 443 : 80),
            path: `${parsed.pathname}${parsed.search}`,
            method: 'POST',
            headers: reqOpts.headers,
            family: 4,
            agent: isHttps ? ntfyHttpsAgent : ntfyHttpAgent,
            timeout: reqOpts.timeoutMs,
          },
          (res) => {
            res.resume();
            res.on('end', () => finish(res.statusCode ?? 0));
            res.on('error', () => finish(0));
          }
        );

        timer = setTimeout(() => {
          req.destroy(new Error('K13-F notifier timeout'));
          finish(0);
        }, reqOpts.timeoutMs + 1000);

        req.on('timeout', () => {
          req.destroy(new Error('K13-F notifier socket timeout'));
          finish(0);
        });
        req.on('error', () => finish(0));
        req.write(reqOpts.body);
        req.end();
      } catch {
        finish(0);
      }
    });
}

export interface K13fNotifierOptions {
  ntfyTopic?: string;
  ntfyBaseUrl?: string;
  webhookUrl?: string;
  transport?: NotifierTransport;
  timeoutMs?: number;
}

/**
 * Isolated Notification Adapter for K13-F Sidecar:
 * - Supports existing repo `ntfy.sh` channel (`K13F_NTFY_TOPIC` with fallback `NTFY_TOPIC`) over IPv4.
 * - Supports optional generic JSON POST webhook (`K13F_WEBHOOK_URL`) over IPv4.
 * - Best-effort only: NEVER throws or blocks sidecar execution.
 */
export class K13fNotifier {
  private readonly ntfyTopic: string;
  private readonly ntfyBaseUrl: string;
  private readonly webhookUrl: string;
  private readonly transport: NotifierTransport;
  private readonly timeoutMs: number;

  constructor(options: K13fNotifierOptions = {}) {
    this.ntfyTopic = (options.ntfyTopic ?? '').trim();
    this.ntfyBaseUrl = (options.ntfyBaseUrl ?? 'https://ntfy.sh').trim().replace(/\/+$/, '');
    this.webhookUrl = (options.webhookUrl ?? '').trim();
    this.transport = options.transport ?? createIpv4NotifierTransport();
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  public async send(msg: NotificationMessage): Promise<{ ntfyOk: boolean; webhookOk: boolean }> {
    let ntfyOk = false;
    let webhookOk = false;

    if (this.ntfyTopic) {
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'text/plain; charset=utf-8',
          Title: sanitizeHeader(msg.title),
          Priority: msg.priority,
        };
        if (msg.tags && msg.tags.length > 0) {
          headers.Tags = sanitizeHeader(msg.tags.join(','));
        }
        const res = await this.transport({
          url: `${this.ntfyBaseUrl}/${encodeURIComponent(this.ntfyTopic)}`,
          method: 'POST',
          headers,
          body: msg.body,
          timeoutMs: this.timeoutMs,
        });
        ntfyOk = res.statusCode >= 200 && res.statusCode < 300;
      } catch {
        ntfyOk = false;
      }
    }

    if (this.webhookUrl) {
      try {
        const body = JSON.stringify({
          source: 'apex-k13f-spot-sidecar',
          title: msg.title,
          body: msg.body,
          priority: msg.priority,
          tags: msg.tags ?? [],
          timestampUtc: new Date().toISOString(),
          ...(msg.payload ? { payload: msg.payload } : {}),
        });
        const res = await this.transport({
          url: this.webhookUrl,
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body,
          timeoutMs: this.timeoutMs,
        });
        webhookOk = res.statusCode >= 200 && res.statusCode < 300;
      } catch {
        webhookOk = false;
      }
    }

    return { ntfyOk, webhookOk };
  }
}

export function formatWednesdaySummary(params: {
  record: K13fRebalanceRecord;
  orders: readonly ExecutedSpotOrder[];
  reconcile: ReconcileResult | null;
  notes: readonly string[];
}): string {
  const { record, orders, reconcile, notes } = params;
  const pct = (v: number | null) => (v === null ? 'n/a' : `${(v * 100).toFixed(2)}%`);
  const lines: string[] = [
    `[K13-F ${record.mode}] Wednesday Rebalance ${record.rebalanceDate} — Status: ${record.status}`,
    `Signal: BTC(${record.btcSymbol}) mom=${pct(record.btcMom)} rv12w=${pct(record.btcRv12w)} | GOLD(${record.goldSymbol}) mom=${pct(record.goldMom)} rv12w=${pct(record.goldRv12w)}`,
    `Target: ${record.targetAsset} @ ${(record.targetWeight * 100).toFixed(2)}% (rv12w=${pct(record.rv12w)})`,
    `Account: UTA Equity=$${record.utaEquity.toFixed(2)} | HWM=$${record.hwmEquity.toFixed(2)} | DD=${record.drawdownPct.toFixed(2)}% | FreeUSDT=$${record.freeUsdt.toFixed(2)} (Reserve=$${record.reservedUsdt.toFixed(2)})`,
  ];
  if (record.blockReason) {
    lines.push(`Block/Cap Reason: ${record.blockReason}`);
  }
  if (orders.length > 0) {
    lines.push(`Orders (${orders.length}):`);
    for (const o of orders) {
      lines.push(
        `  - ${o.side} ${o.symbol} [${o.reason}] qty=${o.filledBaseQty.toFixed(6)} @ $${o.avgPrice.toFixed(2)} ($${o.notionalUsd.toFixed(2)}, fee=${o.fee} ${o.feeCurrency}, unit=${o.marketUnit}, lev=${o.isLeverage})`
      );
    }
  } else {
    lines.push('Orders: 0');
  }
  if (reconcile) {
    lines.push(
      `Reconciler: ${reconcile.status} (maxDrift=$${reconcile.maxDriftUsd.toFixed(2)} vs alarm=$${reconcile.alarmThresholdUsd.toFixed(2)})`
    );
  }
  if (notes.length > 0) {
    lines.push(`Notes: ${notes.join(' | ')}`);
  }
  return lines.join('\n');
}

/**
 * Atomically writes the read-only status JSON for future dashboard integration (no UI changes).
 */
export function writeStatusSnapshotAtomic(filePath: string, snapshot: K13fStatusSnapshot): void {
  if (!filePath || filePath === ':memory:') return;
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, resolved);
}
