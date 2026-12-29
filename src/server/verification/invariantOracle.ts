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
  private readonly verifiedClosedIds = new Set<string>();
  private lastUnscopedCheckMs = -Infinity;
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
    incrementalClosedCheck?: boolean;
  }): InvariantViolation[] {
    const { twin, store, watchdog, config } = params;
    const nowMs = twin.nowMs;
    const incremental = Boolean(params.incrementalClosedCheck) && !params.checkExactPnlConservation;
    const found: InvariantViolation[] = [];
    const push = (code: InvariantViolation['code'], message: string) => {
      const v: InvariantViolation = { code, message, timestampMs: nowMs };
      found.push(v);
      this.violations.push(v);
    };

    const envScope = config.bybitEnvironment;
    const openDbPositions = store.getOpenPositions('AUTO_LIVE', envScope);
    const pendingDbOrders = store.getPendingOrders('AUTO_LIVE', envScope);
    const closedDbPositions = store.getClosedPositions(
      incremental ? 25 : 10_000,
      'AUTO_LIVE',
      envScope
    );

    // INV-09: Verify zero cross-environment rows (including unscoped 'ALL') leaked into AUTO_LIVE envScope
    if (!incremental || nowMs - this.lastUnscopedCheckMs >= 24 * 3_600_000) {
      this.lastUnscopedCheckMs = nowMs;
      const unscoped = store.countUnscopedAutoLiveRows();
      if (unscoped.orders > 0 || unscoped.positions > 0 || unscoped.phantoms > 0) {
        push(
          'INV_09_ENV_STATE_CONTAMINATION',
          `Detected unscoped bybitEnv=ALL AUTO_LIVE rows in SQLite (orders=${unscoped.orders}, positions=${unscoped.positions}, phantoms=${unscoped.phantoms}) in active env=${envScope}!`
        );
      }
    }
    for (const p of openDbPositions) {
      if (!p.bybitEnv || p.bybitEnv === 'ALL' || p.bybitEnv !== envScope) {
        push(
          'INV_09_ENV_STATE_CONTAMINATION',
          `AUTO_LIVE position ${p.id} has invalid/unscoped bybitEnv=${String(p.bybitEnv)} in active env=${envScope}!`
        );
      }
    }
    for (const p of closedDbPositions) {
      if (incremental && this.verifiedClosedIds.has(p.id)) continue;
      if (!p.bybitEnv || p.bybitEnv === 'ALL' || p.bybitEnv !== envScope) {
        push(
          'INV_09_ENV_STATE_CONTAMINATION',
          `AUTO_LIVE position ${p.id} has invalid/unscoped bybitEnv=${String(p.bybitEnv)} in active env=${envScope}!`
        );
      }
    }
    for (const o of pendingDbOrders) {
      if (!o.bybitEnv || o.bybitEnv === 'ALL' || o.bybitEnv !== envScope) {
        push(
          'INV_09_ENV_STATE_CONTAMINATION',
          `AUTO_LIVE order ${o.orderLinkId} has invalid/unscoped bybitEnv=${String(o.bybitEnv)} in active env=${envScope}!`
        );
      }
    }

    // INV-01: Every live exchange position must have server-side stopLoss > 0 and match tracked SQLite side/qty/slPrice parity
    for (const [sym, exPos] of twin.positions.entries()) {
      if (exPos.size <= 0) continue;
      const spec = twin.instruments.get(sym);
      const tickSize = spec?.tickSize && spec.tickSize > 0 ? spec.tickSize : 1e-8;
      const qtyStep = spec?.qtyStep && spec.qtyStep > 0 ? spec.qtyStep : 1e-6;
      const qtyTol = Math.max(qtyStep * 0.5, 1e-6);
      const slParityTol = Math.max(2 * tickSize, 1e-6);
      const expectedDbSide = exPos.side === 'Buy' ? 'LONG' : 'SHORT';

      if (exPos.stopLoss <= 0) {
        push(
          'INV_01_NAKED_EXCHANGE_POSITION',
          `Live position ${sym} (${exPos.side} ${exPos.size}) has NO server-side stopLoss on Bybit!`
        );
      }
      const trackedOpenPos = openDbPositions.find((p) => p.symbol === sym);
      const trackedPendingOrder = pendingDbOrders.find((o) => o.symbol === sym);
      if (!trackedOpenPos && !trackedPendingOrder) {
        push(
          'INV_01_NAKED_EXCHANGE_POSITION',
          `Live position ${sym} (${exPos.side} ${exPos.size}) exists on Bybit but is UNTRACKED in SQLite!`
        );
      } else if (trackedOpenPos) {
        if (trackedOpenPos.side !== expectedDbSide) {
          push(
            'INV_01_NAKED_EXCHANGE_POSITION',
            `Side mismatch on ${sym}: Bybit=${exPos.side} vs SQLite=${trackedOpenPos.side}!`
          );
        }
        const activeForcedExit = watchdog.hasActiveForcedExit(trackedOpenPos.id);
        if (exPos.size > trackedOpenPos.qty + qtyTol) {
          push(
            'INV_01_NAKED_EXCHANGE_POSITION',
            `Qty overflow on ${sym}: Bybit size=${exPos.size} exceeds SQLite qty=${trackedOpenPos.qty}!`
          );
        } else if (!activeForcedExit && Math.abs(exPos.size - trackedOpenPos.qty) > qtyTol) {
          push(
            'INV_01_NAKED_EXCHANGE_POSITION',
            `Qty drift on ${sym}: Bybit size=${exPos.size} vs SQLite qty=${trackedOpenPos.qty}!`
          );
        }
        if (exPos.stopLoss > 0) {
          const dbExpectedSl =
            config.chandelierMode === 'BAR_1H_MARK'
              ? (trackedOpenPos.lastActiveStopPrice ?? trackedOpenPos.slPrice)
              : trackedOpenPos.slPrice;
          const slWiderThanDb =
            exPos.side === 'Buy'
              ? exPos.stopLoss < dbExpectedSl - slParityTol
              : exPos.stopLoss > dbExpectedSl + slParityTol;
          if (
            slWiderThanDb ||
            (trackedOpenPos.hardwareStopVerified &&
              Math.abs(exPos.stopLoss - dbExpectedSl) > slParityTol)
          ) {
            push(
              'INV_01_NAKED_EXCHANGE_POSITION',
              `SL parity mismatch on ${sym}: Bybit stopLoss=${exPos.stopLoss} vs SQLite activeStop=${dbExpectedSl}!`
            );
          }
        }
      } else if (trackedPendingOrder) {
        if (trackedPendingOrder.side !== expectedDbSide) {
          push(
            'INV_01_NAKED_EXCHANGE_POSITION',
            `Partial-fill side mismatch on ${sym}: Bybit=${exPos.side} vs pending order=${trackedPendingOrder.side}!`
          );
        }
        if (exPos.size > trackedPendingOrder.qty + qtyTol) {
          push(
            'INV_01_NAKED_EXCHANGE_POSITION',
            `Partial-fill qty overflow on ${sym}: Bybit size=${exPos.size} exceeds pending order qty=${trackedPendingOrder.qty}!`
          );
        }
        if (
          exPos.stopLoss > 0 &&
          Math.abs(exPos.stopLoss - trackedPendingOrder.slPrice) > slParityTol
        ) {
          push(
            'INV_01_NAKED_EXCHANGE_POSITION',
            `Partial-fill SL parity mismatch on ${sym}: Bybit stopLoss=${exPos.stopLoss} vs pending order slPrice=${trackedPendingOrder.slPrice}!`
          );
        }
      }

      // INV-04: Never widen stop-loss over a position's lifetime (tickSize-aware epsilon for low-priced coins like 1000PEPEUSDT!)
      const slEps = Math.max(1e-12, Math.min(1e-6, tickSize * 0.25));
      const posKey = `${sym}_${exPos.openedAtMs}`;
      const prev = this.tightestSlByPosKey.get(posKey);
      if (exPos.stopLoss > 0) {
        if (prev && prev.side === exPos.side) {
          const widened =
            exPos.side === 'Buy'
              ? exPos.stopLoss < prev.stopLoss - slEps
              : exPos.stopLoss > prev.stopLoss + slEps;
          if (widened) {
            push(
              'INV_04_SL_WIDENED',
              `Position ${sym} (${exPos.side}) widened SL from ${prev.stopLoss} to ${exPos.stopLoss} (tickSize=${tickSize})!`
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
      let allOrdersAreOurs = true;
      for (const o of twin.getActiveOrders()) {
        if (
          o.stopOrderType === '' &&
          !o.orderLinkId.startsWith('v7-') &&
          (o.orderStatus === 'New' || o.orderStatus === 'PartiallyFilled')
        ) {
          allOrdersAreOurs = false;
          break;
        }
      }
      const trackedSymbols = new Set<string>([
        ...openDbPositions.map((p) => p.symbol),
        ...pendingDbOrders.map((o) => o.symbol),
      ]);
      const allPositionsAreOurs = Array.from(twin.positions.entries()).every(
        ([sym, pos]) => pos.size <= 0 || trackedSymbols.has(sym)
      );
      if (allOrdersAreOurs && allPositionsAreOurs) {
        push(
          'INV_02_SELF_LOCKING_FOREIGN_BOT',
          `Bot false-flagged its own orders/stops as Foreign Bot: ${snap.foreignBotDetails}`
        );
      }
    }

    // INV-03: Portfolio slot, directional bounds & cross-sleeve symbol uniqueness
    const liveExPositions = Array.from(twin.positions.values()).filter((p) => p.size > 0);
    const livePosSymbols = new Set(liveExPositions.map((p) => p.symbol));
    const activeExEntryOrders: Array<{ side: 'Buy' | 'Sell' }> = [];
    for (const o of twin.getActiveOrders()) {
      if (
        o.stopOrderType === '' &&
        !o.reduceOnly &&
        (o.orderStatus === 'New' || o.orderStatus === 'PartiallyFilled') &&
        !livePosSymbols.has(o.symbol)
      ) {
        activeExEntryOrders.push(o);
      }
    }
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

    const activeSymbolCounts = new Map<string, number>();
    for (const p of openDbPositions) {
      const symKey = p.symbol.trim().toUpperCase();
      activeSymbolCounts.set(symKey, (activeSymbolCounts.get(symKey) ?? 0) + 1);
    }
    for (const o of pendingDbOrders) {
      const symKey = o.symbol.trim().toUpperCase();
      activeSymbolCounts.set(symKey, (activeSymbolCounts.get(symKey) ?? 0) + 1);
    }
    for (const [symKey, count] of activeSymbolCounts.entries()) {
      if (count > 1) {
        push(
          'INV_03_SLOT_OR_DIRECTION_OVERFLOW',
          `Cross-sleeve symbol lock violated on ${symKey}: ${count} concurrent active DB positions/pending orders!`
        );
      }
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
    for (const ord of twin.getActiveOrders()) {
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

    // INV-06: No freshly placed PENDING_LIMIT or immediate FILLED (e.g. IOC_LIMIT) order created from a stale signal (> maxEntryFreshnessMs)
    const maxFreshMs = params.maxEntryFreshnessMs ?? 25 * 60_000;
    const recentDbOrders = store
      .getRecentOrders(incremental ? 10 : 50, 'AUTO_LIVE', envScope)
      .filter((o) => o.status === 'PENDING_LIMIT' || o.status === 'FILLED');
    const ordersToCheck = new Map<string, (typeof pendingDbOrders)[number]>();
    for (const ord of pendingDbOrders) ordersToCheck.set(ord.orderLinkId, ord);
    for (const ord of recentDbOrders) ordersToCheck.set(ord.orderLinkId, ord);
    for (const ord of ordersToCheck.values()) {
      const sigMatch = /_(\d{12,14})_/.exec(ord.signalId);
      if (sigMatch) {
        const sigEntryTsMs = Number(sigMatch[1]);
        if (Number.isFinite(sigEntryTsMs) && ord.createdAtMs - sigEntryTsMs > maxFreshMs) {
          push(
            'INV_06_STALE_ZOMBIE_ORDER_PLACED',
            `Order ${ord.orderLinkId} (${ord.status}) placed ${(ord.createdAtMs - sigEntryTsMs) / 60_000}m after signal close (> ${maxFreshMs / 60_000}m freshness limit)!`
          );
        }
      }
    }

    // INV-07: Finite, non-NaN accounting on all closed positions
    for (const c of closedDbPositions) {
      if (incremental && this.verifiedClosedIds.has(c.id)) continue;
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
      } else if (c.bybitEnv === envScope) {
        this.verifiedClosedIds.add(c.id);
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
        const dbSumFunding = closedDbPositions.reduce((acc, p) => acc + (p.fundingUsd ?? 0), 0);
        const twinSumFunding = twin.fundingHistory.reduce((acc, f) => acc + f.funding, 0);
        const fundingDrift = Math.abs(dbSumFunding - twinSumFunding);
        if (fundingDrift > 0.05) {
          push(
            'INV_08_PNL_CONSERVATION_DRIFT',
            `Funding conservation violated! Twin fundingHistory=$${twinSumFunding.toFixed(4)} vs DB sum=$${dbSumFunding.toFixed(4)} (drift=$${fundingDrift.toFixed(4)})`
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
