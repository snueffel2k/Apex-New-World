import { DAY_MS, K13F_FROZEN_SPEC } from './types.ts';

const MAX_TIMER_CHUNK_MS = 6 * 3_600_000; // 6h chunks prevent 32-bit setTimeout overflow & drift

/**
 * Computes the next scheduled Wednesday `00:02:00.000 UTC` timestamp (in ms) strictly `>= nowMs`
 * (or the following Wednesday if `nowMs` is already past today's slot).
 */
export function computeNextWednesdayRunUtcMs(
  nowMs: number,
  hourUtc = K13F_FROZEN_SPEC.rebalanceUtcHour,
  minuteUtc = K13F_FROZEN_SPEC.rebalanceUtcMinute
): number {
  const now = new Date(nowMs);
  const todayMidnightMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    0,
    0,
    0,
    0
  );
  const dayOfWeek = now.getUTCDay(); // 0=Sun..3=Wed..6=Sat
  const targetDay = K13F_FROZEN_SPEC.rebalanceWeekdayUtc; // 3 = Wednesday
  let daysAhead = (targetDay - dayOfWeek + 7) % 7;
  let candidateMs = todayMidnightMs + daysAhead * DAY_MS + hourUtc * 3_600_000 + minuteUtc * 60_000;

  if (candidateMs <= nowMs) {
    candidateMs += 7 * DAY_MS;
  }
  return candidateMs;
}

/**
 * Checks whether `nowMs` falls inside the Wednesday `00:02 UTC` catch-up window
 * (e.g., if the sidecar container restarted at `00:05 UTC` on Wednesday before executing).
 */
export function isWithinWednesdayCatchUpWindow(
  nowMs: number,
  catchUpWindowMinutes = 60,
  hourUtc = K13F_FROZEN_SPEC.rebalanceUtcHour,
  minuteUtc = K13F_FROZEN_SPEC.rebalanceUtcMinute
): boolean {
  if (catchUpWindowMinutes <= 0) return false;
  const now = new Date(nowMs);
  if (now.getUTCDay() !== K13F_FROZEN_SPEC.rebalanceWeekdayUtc) return false;
  const scheduledTodayMs =
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0) +
    hourUtc * 3_600_000 +
    minuteUtc * 60_000;
  return nowMs >= scheduledTodayMs && nowMs <= scheduledTodayMs + catchUpWindowMinutes * 60_000;
}

export interface K13fSchedulerOptions {
  onTick: (nowMs: number) => Promise<void>;
  catchUpWindowMinutes?: number;
  nowFn?: () => number;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

/**
 * Lightweight Wednesday `00:02 UTC` daemon scheduler with capped sleep intervals and clean shutdown.
 */
export class K13fScheduler {
  private readonly onTick: (nowMs: number) => Promise<void>;
  private readonly catchUpWindowMinutes: number;
  private readonly nowFn: () => number;
  private readonly logger: Pick<Console, 'log' | 'warn' | 'error'>;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private inFlight = false;
  private nextRunMs = 0;

  constructor(options: K13fSchedulerOptions) {
    this.onTick = options.onTick;
    this.catchUpWindowMinutes = options.catchUpWindowMinutes ?? 60;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.logger = options.logger ?? console;
  }

  public getNextRunUtcIso(): string {
    return new Date(this.nextRunMs || computeNextWednesdayRunUtcMs(this.nowFn())).toISOString();
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    const nowMs = this.nowFn();

    if (isWithinWednesdayCatchUpWindow(nowMs, this.catchUpWindowMinutes)) {
      this.logger.log(
        `[K13-F Scheduler] Startup inside Wednesday catch-up window (${new Date(nowMs).toISOString()}) — triggering immediate idempotent check.`
      );
      void this.executeAndReschedule();
      return;
    }

    this.scheduleNext(nowMs);
  }

  public stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(fromMs: number): void {
    if (!this.running) return;
    this.nextRunMs = computeNextWednesdayRunUtcMs(fromMs);
    this.logger.log(`[K13-F Scheduler] Next Wednesday 00:02 UTC run scheduled for ${new Date(this.nextRunMs).toISOString()}`);
    this.armTimer();
  }

  private armTimer(): void {
    if (!this.running) return;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const remainingMs = this.nextRunMs - this.nowFn();
    if (remainingMs <= 0) {
      void this.executeAndReschedule();
      return;
    }
    const delayMs = Math.min(remainingMs, MAX_TIMER_CHUNK_MS);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.running) return;
      if (this.nowFn() >= this.nextRunMs) {
        void this.executeAndReschedule();
      } else {
        this.armTimer();
      }
    }, delayMs);
  }

  private async executeAndReschedule(): Promise<void> {
    if (!this.running || this.inFlight) return;
    this.inFlight = true;
    try {
      await this.onTick(this.nowFn());
    } catch (err) {
      this.logger.error(
        `[K13-F Scheduler] Run failed: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      this.inFlight = false;
      if (this.running) {
        this.scheduleNext(this.nowFn() + 1_000);
      }
    }
  }
}
