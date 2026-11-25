import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

export const OWNER_COOKIE_NAME = 'apex_v7_owner';
export const DEFAULT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12h

function sha256Buffer(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = sha256Buffer(a);
  const bufB = sha256Buffer(b);
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyPinConstantTime(inputPin: string, configuredPin: string | undefined): boolean {
  if (!configuredPin || configuredPin.trim() === '' || configuredPin === 'REPLACE_WITH_CUSTOM_PIN') {
    return false;
  }
  if (typeof inputPin !== 'string' || inputPin.length === 0) {
    return false;
  }
  return timingSafeEqualStrings(inputPin, configuredPin);
}

export function issueOwnerToken(
  vaultSecret: string,
  ttlMs = DEFAULT_TOKEN_TTL_MS,
  nowMs = Date.now()
): string {
  if (!vaultSecret || vaultSecret === 'REPLACE_WITH_STRONG_HMAC_SECRET') {
    throw new Error('APEX_VAULT_SECRET must be configured with a strong secret');
  }
  const expiresAtMs = nowMs + ttlMs;
  const payload = `v1.${expiresAtMs}`;
  const sigHex = crypto.createHmac('sha256', vaultSecret).update(payload).digest('hex');
  return `${payload}.${sigHex}`;
}

export function verifyOwnerToken(
  token: string | undefined | null,
  vaultSecret: string | undefined,
  nowMs = Date.now()
): boolean {
  if (!token || !vaultSecret || vaultSecret === 'REPLACE_WITH_STRONG_HMAC_SECRET') {
    return false;
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    return false;
  }
  const expiresAtMs = Number(parts[1]);
  const providedSig = parts[2];
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    return false;
  }
  if (!/^[0-9a-f]{64}$/i.test(providedSig)) {
    return false;
  }
  const payload = `v1.${parts[1]}`;
  const expectedSig = crypto.createHmac('sha256', vaultSecret).update(payload).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(providedSig, 'hex'), Buffer.from(expectedSig, 'hex'));
}

export interface RateLimitCheckResult {
  allowed: boolean;
  reason: 'OK' | 'IP_RATE_LIMITED' | 'GLOBAL_RATE_LIMITED';
  retryAfterMs: number;
}

export class DualPinRateLimiter {
  private readonly perIpMax: number;
  private readonly globalMax: number;
  private readonly windowMs: number;
  private readonly nowFn: () => number;
  private readonly ipBuckets = new Map<string, number[]>();
  private globalBucket: number[] = [];

  constructor(options?: {
    perIpMax?: number;
    globalMax?: number;
    windowMs?: number;
    nowFn?: () => number;
  }) {
    this.perIpMax = options?.perIpMax ?? 5;
    this.globalMax = options?.globalMax ?? 20;
    this.windowMs = options?.windowMs ?? 15 * 60 * 1000;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  private prune(timestamps: number[], cutoffMs: number): number[] {
    return timestamps.filter((ts) => ts > cutoffMs);
  }

  public checkAndConsume(clientIp: string): RateLimitCheckResult {
    const now = this.nowFn();
    const cutoff = now - this.windowMs;
    const normalizedIp = clientIp.trim() || 'unknown';

    this.globalBucket = this.prune(this.globalBucket, cutoff);
    if (this.globalBucket.length >= this.globalMax) {
      const oldest = this.globalBucket[0] ?? now;
      return {
        allowed: false,
        reason: 'GLOBAL_RATE_LIMITED',
        retryAfterMs: Math.max(0, oldest + this.windowMs - now),
      };
    }

    const existingIp = this.prune(this.ipBuckets.get(normalizedIp) ?? [], cutoff);
    if (existingIp.length >= this.perIpMax) {
      this.ipBuckets.set(normalizedIp, existingIp);
      const oldest = existingIp[0] ?? now;
      return {
        allowed: false,
        reason: 'IP_RATE_LIMITED',
        retryAfterMs: Math.max(0, oldest + this.windowMs - now),
      };
    }

    existingIp.push(now);
    this.ipBuckets.set(normalizedIp, existingIp);
    this.globalBucket.push(now);
    return { allowed: true, reason: 'OK', retryAfterMs: 0 };
  }

  public resetIp(clientIp: string): void {
    this.ipBuckets.delete(clientIp.trim() || 'unknown');
  }
}

export function buildOwnerCookieHeader(
  token: string,
  isSecure: boolean,
  ttlSeconds = Math.floor(DEFAULT_TOKEN_TTL_MS / 1000)
): string {
  const base = `${OWNER_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; Max-Age=${ttlSeconds}; SameSite=Lax`;
  return isSecure ? `${base}; Secure` : base;
}

export function parseCookieValue(cookieHeader: string | undefined, name = OWNER_COOKIE_NAME): string | null {
  if (!cookieHeader) return null;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const k = pair.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(pair.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function isSameOriginForCookieMutation(headers: {
  origin?: string;
  referer?: string;
  host?: string;
  'x-forwarded-host'?: string;
}): boolean {
  const hostHeader = (headers['x-forwarded-host'] || headers.host || '').split(',')[0]?.trim().toLowerCase();
  if (!hostHeader) return false;

  const candidate = headers.origin || headers.referer;
  if (!candidate) return false;

  try {
    const parsed = new URL(candidate);
    return parsed.host.toLowerCase() === hostHeader;
  } catch {
    return false;
  }
}

export function hasPathTraversal(urlPath: string): boolean {
  if (!urlPath) return false;
  const pathOnly = urlPath.split('?')[0] ?? urlPath;
  const lower = pathOnly.toLowerCase();
  if (
    lower.includes('..') ||
    lower.includes('\\') ||
    lower.includes('%2e') ||
    lower.includes('%5c') ||
    lower.includes('\0') ||
    urlPath.includes('\0')
  ) {
    return true;
  }
  try {
    const decoded = decodeURIComponent(pathOnly).toLowerCase();
    if (decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0')) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : null;
}

export function createOwnerAuthMiddleware(options: {
  getVaultSecret: () => string | undefined;
  nowFn?: () => number;
}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const nowMs = options.nowFn ? options.nowFn() : Date.now();
    const vaultSecret = options.getVaultSecret();

    const bearer = extractBearerToken(req.headers.authorization);
    if (bearer && verifyOwnerToken(bearer, vaultSecret, nowMs)) {
      next();
      return;
    }

    const cookieToken = parseCookieValue(req.headers.cookie);
    if (!cookieToken || !verifyOwnerToken(cookieToken, vaultSecret, nowMs)) {
      res.status(401).json({ ok: false, error: 'Owner PIN authentication required' });
      return;
    }

    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const sameOrigin = isSameOriginForCookieMutation({
        origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
        referer: typeof req.headers.referer === 'string' ? req.headers.referer : undefined,
        host: typeof req.headers.host === 'string' ? req.headers.host : undefined,
        'x-forwarded-host':
          typeof req.headers['x-forwarded-host'] === 'string'
            ? req.headers['x-forwarded-host']
            : undefined,
      });
      if (!sameOrigin) {
        res.status(403).json({ ok: false, error: 'CSRF origin check failed' });
        return;
      }
    }

    next();
  };
}
