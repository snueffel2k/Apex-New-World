import type { RuntimeConfig, SleeveId } from '../../shared/types.ts';
import type { SqliteStoreV7 } from '../db/sqliteStoreV7.ts';
import type { ReconcilerWatchdog } from '../execution/reconcilerWatchdog.ts';
import type { BybitV5DigitalTwin } from './bybitV5DigitalTwin.ts';

export interface InvariantViolation {
  code:
    | 'INV_01_NAKED_EXCHANGE_POSITION'
    | 'INV_02_SELF_LOCKING_FOREIGN_BOT'
    | 'INV_03_SLOT_OR_DIRECTION_OVERFLOW'
    | 'INV_04_SL_WIDENED'
    | 'INV_05_ORPHAN_RESTING_PARTIAL_AFTER_STOPOUT'
    | 'INV_06_STALE_ZOMBIE_ORDER_PLACED'
    | 'INV_07_INVALID_FINITE_ACCOUNTING'
    | 'INV_08_PNL_CONSERVATION_DRIFT'
    | 'INV_09_ENV_STATE_CONTAMINATION'
    | 'INV_10_ALERT_STORM';
  message: string;
  timestampMs: number;
}

export class FormalInvariantOracle {
  private readonly tightestSlByPosKey = new Map<string, { side: 'Buy' | 'Sell'; stopLoss: number }>();
  public readonly violations: InvariantViolation[] = [];

  public recordViolation(code: InvariantViolation['code'], message: string, timestampMs: number): void {
    this.violations.push({ code, message, timestampMs });
  }

  /**
   * Evaluates hard exchange <-> SQLite <-> safety invariants after a reconcile cycle settles.
   */
  public assertPostReconcileInvariants(params: {
    twin: BybitV5DigitalTwin;
    store: SqliteStoreV7;
    watchdog: ReconcilerWatchdog;
    config: RuntimeConfig;
    initialEquityUsd: number;
    cumulativeDepositsUsd?: number;
    maxEntryFreshnessMs?: number;
    alertTimestampsByKey?: ReadonlyMap<string, number[]>;
    checkExactPnlConservation?: boolean;
  }): InvariantViolation[] {
    const { twin, store, watchdog, config } = params;
    const nowMs = twin.nowMs;
    const found: InvariantViolation[] = [];
    const push = (code: InvariantViolation['code'], message: string) => {
      const v: InvariantViolation = { code, message, timestampMs: nowMs };
      found.push(v);
      this.violations.push(v);
    };

    const envScope = config.bybitEnvironment;
    const openDbPositions = store.getOpenPositions('AUTO_LIVE', envScope);
    const pendingDbOrders = store.getPendingOrders('AUTO_LIVE', envScope);
    const closedDbPositions = store.getClosedPositions(10_000, 'AUTO_LIVE', envScope);

    // INV-09: Verify zero cross-environment rows leaked into current envScope
    for (const p of [...openDbPositions, ...closedDbPositions]) {
      if (p.bybitEnv && p.bybitEnv !== 'ALL' && p.bybitEnv !== envScope) {
        push(
          'INV_09_ENV_STATE_CONTAMINATION',
          `Position ${p.id} from env=${p.bybitEnv} leaked into active env=${envScope}!`
        );
      }
    }
    for (const o of pendingDbOrders) {
      if (o.bybitEnv && o.bybitEnv !== 'ALL' && o.bybitEnv !== envScope) {
        push(
          'INV_09_ENV_STATE_CONTAMINATION',
          `Order ${o.orderLinkId} from env=${o.bybitEnv} leaked into active env=${envScope}!`
        );
      }
    }

    // INV-01: Every live exchange position must have server-side stopLoss > 0 and be tracked in DB (OPEN pos or PENDING_LIMIT partial)
    for (const [sym, exPos] of twin.positions.entries()) {
      if (exPos.size <= 0) continue;
      if (exPos.stopLoss <= 0) {
        push(
          'INV_01_NAKED_EXCHANGE_POSITION',
          `Live position ${sym} (${exPos.side} ${exPos.size}) has NO server-side stopLoss on Bybit!`
        );
      }
      const trackedOpen = openDbPositions.some((p) => p.symbol === sym);
      const trackedPending = pendingDbOrders.some((o) => o.symbol === sym);
      if (!trackedOpen && !trackedPending) {
        push(
          'INV_01_NAKED_EXCHANGE_POSITION',
          `Live position ${sym} (${exPos.side} ${exPos.size}) exists on Bybit but is UNTRACKED in SQLite!`
        );
      }

      // INV-04: Never widen stop-loss over a position's lifetime
      const posKey = `${sym}_${exPos.openedAtMs}`;
      const prev = this.tightestSlByPosKey.get(posKey);
      if (exPos.stopLoss > 0) {
        if (prev && prev.side === exPos.side) {
          const widened =
            exPos.side === 'Buy'
              ? exPos.stopLoss < prev.stopLoss - 1e-6
              : exPos.stopLoss > prev.stopLoss + 1e-6;
          if (widened) {
            push(
              'INV_04_SL_WIDENED',
              `Position ${sym} (${exPos.side}) widened SL from ${prev.stopLoss} to ${exPos.stopLoss}!`
            );
          }
          const tighter =
            exPos.side === 'Buy'
              ? Math.max(prev.stopLoss, exPos.stopLoss)
              : Math.min(prev.stopLoss, exPos.stopLoss);
          this.tightestSlByPosKey.set(posKey, { side: exPos.side, stopLoss: tighter });
        } else {
          this.tightestSlByPosKey.set(posKey, { side: exPos.side, stopLoss: exPos.stopLoss });
        }
      }
    }

    // INV-02: Apex's own orders + internal system TP/SL orders must NEVER trigger foreignBotDetected!
    const snap = watchdog.getCachedLiveSnapshot(60_000, nowMs);
    if (snap && snap.foreignBotDetected) {
      const allOrdersAreOurs = Array.from(twin.orders.values()).every(
        (o) =>
          o.stopOrderType !== '' ||
          o.orderLinkId.startsWith('v7-') ||
          (o.orderStatus !== 'New' && o.orderStatus !== 'PartiallyFilled')
      );
      if (allOrdersAreOurs) {
        push(
          'INV_02_SELF_LOCKING_FOREIGN_BOT',
          `Bot false-flagged its own orders/stops as Foreign Bot: ${snap.foreignBotDetails}`
        );
      }
    }

    // INV-03: Portfolio slot & directional bounds (global exchange + per-sleeve DB caps)
    const liveExPositions = Array.from(twin.positions.values()).filter((p) => p.size > 0);
    const livePosSymbols = new Set(liveExPositions.map((p) => p.symbol));
    const activeExEntryOrders = Array.from(twin.orders.values()).filter(
      (o) =>
        o.stopOrderType === '' &&
        !o.reduceOnly &&
        (o.orderStatus === 'New' || o.orderStatus === 'PartiallyFilled') &&
        !livePosSymbols.has(o.symbol)
    );
    const effectiveMaxOpenSlots = config.s4bEnabled
      ? config.maxOpenSlots
      : Math.min(config.maxOpenSlots, config.e1MaxSlots);
    const effectiveMaxSameDir = config.s4bEnabled
      ? config.maxSameDir
      : Math.min(config.maxSameDir, config.e1MaxSameDir);

    const totalLiveSlots = liveExPositions.length + activeExEntryOrders.length;
    if (totalLiveSlots > effectiveMaxOpenSlots) {
      push(
        'INV_03_SLOT_OR_DIRECTION_OVERFLOW',
        `Exchange active slots (${totalLiveSlots}) exceeded effectiveMaxOpenSlots (${effectiveMaxOpenSlots})!`
      );
    }

    const liveLongSlots =
      liveExPositions.filter((p) => p.side === 'Buy').length +
      activeExEntryOrders.filter((o) => o.side === 'Buy').length;
    if (liveLongSlots > effectiveMaxSameDir) {
      push(
        'INV_03_SLOT_OR_DIRECTION_OVERFLOW',
        `Exchange active LONG slots (${liveLongSlots}) exceeded effectiveMaxSameDir (${effectiveMaxSameDir})!`
      );
    }

    const liveShortSlots =
      liveExPositions.filter((p) => p.side === 'Sell').length +
      activeExEntryOrders.filter((o) => o.side === 'Sell').length;
    if (liveShortSlots > effectiveMaxSameDir) {
      push(
        'INV_03_SLOT_OR_DIRECTION_OVERFLOW',
        `Exchange active SHORT slots (${liveShortSlots}) exceeded effectiveMaxSameDir (${effectiveMaxSameDir})!`
      );
    }

    const normalizeSleeve = (sleeve?: SleeveId): SleeveId =>
      sleeve === 'S4B_XSEC' ? 'S4B_XSEC' : 'E1_PURE';
    const dbActiveSlots: Array<{ sleeve: SleeveId; side: 'LONG' | 'SHORT' }> = [
      ...openDbPositions.map((p) => ({ sleeve: normalizeSleeve(p.sleeve), side: p.side })),
      ...pendingDbOrders.map((o) => ({ sleeve: normalizeSleeve(o.sleeve), side: o.side })),
    ];
    const sleeveCaps: Array<{ sleeve: SleeveId; maxSlots: number; maxSameDir: number }> = [
      {
        sleeve: 'E1_PURE',
        maxSlots: config.e1MaxSlots,
        maxSameDir: config.e1MaxSameDir,
      },
      {
        sleeve: 'S4B_XSEC',
        maxSlots: config.s4bEnabled ? config.s4bMaxSlots : 0,
        maxSameDir: config.s4bMaxSameDir,
      },
    ];
    for (const cap of sleeveCaps) {
      const sleeveSlots = dbActiveSlots.filter((s) => s.sleeve === cap.sleeve);
      const sleeveLongs = sleeveSlots.filter((s) => s.side === 'LONG').length;
      const sleeveShorts = sleeveSlots.filter((s) => s.side === 'SHORT').length;
      if (sleeveSlots.length > cap.maxSlots) {
        push(
          'INV_03_SLOT_OR_DIRECTION_OVERFLOW',
          `Sleeve ${cap.sleeve} DB active slots (${sleeveSlots.length}) exceeded cap (${cap.maxSlots})!`
        );
      }
      if (sleeveLongs > cap.maxSameDir) {
        push(
          'INV_03_SLOT_OR_DIRECTION_OVERFLOW',
          `Sleeve ${cap.sleeve} DB active LONG slots (${sleeveLongs}) exceeded same-direction cap (${cap.maxSameDir})!`
        );
      }
      if (sleeveShorts > cap.maxSameDir) {
        push(
          'INV_03_SLOT_OR_DIRECTION_OVERFLOW',
          `Sleeve ${cap.sleeve} DB active SHORT slots (${sleeveShorts}) exceeded same-direction cap (${cap.maxSameDir})!`
        );
      }
    }

    // INV-05: No resting PartiallyFilled entry order left open on exchange if its partial position already stopped out!
    for (const ord of twin.orders.values()) {
      if (
        ord.stopOrderType === '' &&
        !ord.reduceOnly &&
        ord.orderStatus === 'PartiallyFilled' &&
        ord.cumExecQty > 0 &&
        ord.leavesQty > 0 &&
        !twin.positions.has(ord.symbol)
      ) {
        push(
          'INV_05_ORPHAN_RESTING_PARTIAL_AFTER_STOPOUT',
          `Partially filled order ${ord.orderLinkId} (${ord.symbol}) had its partial position stop out, but leavesQty=${ord.leavesQty} is STILL resting open on exchange!`
        );
      }
    }

    // INV-06: No freshly placed PENDING_LIMIT order created from a stale signal (> maxEntryFreshnessMs)
    const maxFreshMs = params.maxEntryFreshnessMs ?? 25 * 60_000;
    for (const ord of pendingDbOrders) {
      const sigMatch = /_(\d{12,14})_/.exec(ord.signalId);
      if (sigMatch) {
        const sigEntryTsMs = Number(sigMatch[1]);
        if (Number.isFinite(sigEntryTsMs) && ord.createdAtMs - sigEntryTsMs > maxFreshMs) {
          push(
            'INV_06_STALE_ZOMBIE_ORDER_PLACED',
            `Order ${ord.orderLinkId} placed ${(ord.createdAtMs - sigEntryTsMs) / 60_000}m after signal close (> ${maxFreshMs / 60_000}m freshness limit)!`
          );
        }
      }
    }

    // INV-07: Finite, non-NaN accounting on all closed positions
    for (const c of closedDbPositions) {
      if (
        !Number.isFinite(c.riskUsd) ||
        c.riskUsd <= 0 ||
        c.realisedPnlUsd === null ||
        !Number.isFinite(c.realisedPnlUsd) ||
        c.trueR === null ||
        !Number.isFinite(c.trueR) ||
        c.exitPrice === null ||
        !Number.isFinite(c.exitPrice) ||
        c.exitPrice <= 0
      ) {
        push(
          'INV_07_INVALID_FINITE_ACCOUNTING',
          `Closed position ${c.id} (${c.symbol}) has corrupted accounting: pnl=${c.realisedPnlUsd}, risk=${c.riskUsd}, trueR=${c.trueR}, exit=${c.exitPrice}`
        );
      }
    }

    // INV-08: Exact PnL conservation when flat & all closedPnl records are settled
    if (
      params.checkExactPnlConservation &&
      twin.positions.size === 0 &&
      twin.closedPnlHistory.every((r) => r.visibleAtMs <= nowMs)
    ) {
      if (openDbPositions.length > 0 || pendingDbOrders.length > 0) {
        push(
          'INV_08_PNL_CONSERVATION_DRIFT',
          `Exchange is flat and all closed-pnl settled, but SQLite still has ${openDbPositions.length} OPEN positions and ${pendingDbOrders.length} PENDING orders!`
        );
      } else {
        const dbSumPnl = closedDbPositions.reduce((acc, p) => acc + (p.realisedPnlUsd ?? 0), 0);
        const expectedWallet =
          params.initialEquityUsd + (params.cumulativeDepositsUsd ?? 0) + dbSumPnl;
        const drift = Math.abs(twin.walletBalanceUsd - expectedWallet);
        if (drift > 0.05) {
          push(
            'INV_08_PNL_CONSERVATION_DRIFT',
            `Wallet/SQLite PnL conservation violated! Twin wallet=$${twin.walletBalanceUsd.toFixed(4)} vs Expected=$${expectedWallet.toFixed(4)} (DB sum=$${dbSumPnl.toFixed(4)}, drift=$${drift.toFixed(4)})`
          );
        }
      }
    }

    // INV-10: Alert storm bound (max 3 alerts per key in any 5-minute window)
    if (params.alertTimestampsByKey) {
      for (const [key, timestamps] of params.alertTimestampsByKey.entries()) {
        const recent = timestamps.filter((t) => nowMs - t <= 5 * 60_000);
        if (recent.length > 3) {
          push(
            'INV_10_ALERT_STORM',
            `Alert storm on "${key}": ${recent.length} alerts fired within 5 minutes!`
          );
        }
      }
    }

    return found;
  }
}
