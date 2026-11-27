import { useEffect, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, Lock, ShieldCheck } from 'lucide-react';
import type {
  ApiConfigUpdateRequest,
  ApiStateResponse,
  BreadthMode,
  ChandelierMode,
  EntryOrderType,
  ExecutionMode,
} from '../shared/types.ts';

interface SafetySettingsTabProps {
  state: ApiStateResponse | null;
  authenticated: boolean;
  authConfigured: boolean;
  totpEnabled: boolean;
  onSaveConfig: (patch: ApiConfigUpdateRequest) => Promise<string | null>;
  onOpenPinModal: () => void;
  busyAction: string | null;
}

export function SafetySettingsTab({
  state,
  authenticated,
  authConfigured,
  totpEnabled,
  onSaveConfig,
  onOpenPinModal,
  busyAction,
}: SafetySettingsTabProps) {
  const [executionMode, setExecutionMode] = useState<ExecutionMode>('SHADOW');
  const [entryOrderType, setEntryOrderType] = useState<EntryOrderType>('POST_ONLY');
  const [chandelierMode, setChandelierMode] = useState<ChandelierMode>('BYBIT_LASTPRICE_TICK');
  const [breadthMode, setBreadthMode] = useState<BreadthMode>('ALL40_40PCT');
  const [riskPct, setRiskPct] = useState<string>('1.0');
  const [resetPeakEquity, setResetPeakEquity] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [initialized, setInitialized] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    if (!state) return;
    if (!initialized || !isDirty) {
      setExecutionMode(state.config.executionMode);
      setEntryOrderType(state.config.entryOrderType);
      setChandelierMode(state.config.chandelierMode);
      setBreadthMode(state.config.breadthMode);
      setRiskPct(String(state.config.riskPct));
      setResetPeakEquity(false);
      setInitialized(true);
    }
  }, [
    state,
    state?.config.executionMode,
    state?.config.entryOrderType,
    state?.config.chandelierMode,
    state?.config.breadthMode,
    state?.config.riskPct,
    initialized,
    isDirty,
  ]);

  if (!state) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-8 text-center text-sm text-slate-400">
        Lade Sicherheits-Konfiguration...
      </div>
    );
  }

  const { config, safety, diagnostics } = state;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authenticated) {
      onOpenPinModal();
      return;
    }
    const parsedRisk = Number(riskPct);
    const clampedRisk = Number.isFinite(parsedRisk)
      ? Math.max(0.1, Math.min(config.maxRiskPct, parsedRisk))
      : config.riskPct;

    const err = await onSaveConfig({
      executionMode,
      entryOrderType,
      chandelierMode,
      breadthMode,
      riskPct: clampedRisk,
      ...(resetPeakEquity ? { resetPeakEquity: true } : {}),
    });
    if (err) {
      setFeedback({ type: 'err', text: err });
    } else {
      setIsDirty(false);
      setResetPeakEquity(false);
      setFeedback({ type: 'ok', text: 'Konfiguration gespeichert & persistiert.' });
    }
  };

  const checklist = [
    {
      label: `Bybit-Zielumgebung: ${config.bybitEnvironment}`,
      ok: config.bybitEnvironment !== 'MAINNET' || config.liveExecutionPermitted,
    },
    {
      label: 'Owner-PIN & Vault-Secret konfiguriert',
      ok: authConfigured,
    },
    {
      label: '2FA (Google Authenticator / TOTP) aktiv',
      ok: totpEnabled,
    },
    {
      label: 'Foreign-Bot- & One-Way-Mode-Guard frei',
      ok: !safety.foreignBotDetected && (diagnostics?.oneWayModeVerified ?? true),
    },
    {
      label: 'UTA Isolated Margin & Free-Margin-Formel verifiziert',
      ok: safety.isolatedMarginVerified && (diagnostics?.walletMarginSchemaVerified ?? true),
    },
    {
      label: `SAFE-04 aktiv (${safety.rolling24hLossCapR.toFixed(1)}R 24h Cap / ${safety.maxEquityDdPct.toFixed(0)}% DD Kill-Switch)`,
      ok: !safety.safeModeHalted,
    },
    {
      label: 'GATE-01 US-Makro-Stand-Down (-60m/+30m CPI/FOMC/NFP) frei',
      ok: !state.macroStandDown.active && !state.macroStandDown.scheduleExpired,
    },
  ];

  const parsedRiskPreview = Number(riskPct);
  const highRiskPreview =
    Number.isFinite(parsedRiskPreview) &&
    parsedRiskPreview >= 1.8 &&
    config.maxEquityDdPct <= 25.0;

  return (
    <div className="grid gap-5 lg:grid-cols-3">
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/60 p-5 lg:col-span-2"
      >
        <div className="flex items-center justify-between">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <ShieldCheck className="h-4 w-4 text-emerald-400" />
            Betriebsmodus, Execution-Physik & Risiko (PIN-geschützt)
          </h2>
          {!authenticated && (
            <button
              type="button"
              onClick={onOpenPinModal}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500/20 px-2.5 py-1 text-xs font-semibold text-amber-300 ring-1 ring-amber-500/40"
            >
              <Lock className="h-3.5 w-3.5" />
              PIN entsperren
            </button>
          )}
        </div>

        {!config.liveExecutionPermitted && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
            Split-Brain-Schutz: <code className="font-mono">AUTO_LIVE</code> ist in dieser Umgebung gesperrt (erfordert{' '}
            <code className="font-mono">NODE_ENV=production</code> oder{' '}
            <code className="font-mono">ALLOW_DEV_LIVE_TRADING=true</code>).
          </div>
        )}

        {safety.foreignBotDetected && (
          <div className="flex items-start gap-2.5 rounded-lg border border-rose-500/40 bg-rose-950/30 p-3 text-xs text-rose-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <div>
              <div className="font-semibold">Foreign-Bot / Hedge-Mode Kollision erkannt — AUTO_LIVE gesperrt</div>
              <div className="mt-0.5 text-rose-300/90">{safety.foreignBotDetails}</div>
            </div>
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Execution Mode
            </label>
            <div className="grid grid-cols-2 gap-2">
              {(['SHADOW', 'AUTO_LIVE'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={mode === 'AUTO_LIVE' && !config.liveExecutionPermitted}
                  onClick={() => {
                    setExecutionMode(mode);
                    setIsDirty(true);
                  }}
                  className={`rounded-lg border px-3 py-2 font-mono text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-40 ${
                    executionMode === mode
                      ? mode === 'AUTO_LIVE'
                        ? 'border-rose-500 bg-rose-500/20 text-rose-200'
                        : 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
                      : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              20d Market Breadth Profil
            </label>
            <div className="grid grid-cols-2 gap-2">
              {(['ALL40_40PCT', 'MAJ10_50PCT'] as const).map((bm) => (
                <button
                  key={bm}
                  type="button"
                  onClick={() => {
                    setBreadthMode(bm);
                    setIsDirty(true);
                  }}
                  className={`rounded-lg border px-2.5 py-2 font-mono text-xs font-semibold transition ${
                    breadthMode === bm
                      ? 'border-sky-500 bg-sky-500/20 text-sky-200'
                      : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                  }`}
                >
                  {bm === 'ALL40_40PCT' ? 'ALL40 ≥40%' : 'MAJ10 ≥50%'}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Entry-Physik (empfohlen: POST_ONLY Maker, 2 bps Fee)
            </label>
            <div className="grid grid-cols-2 gap-2">
              {(['POST_ONLY', 'IOC_LIMIT'] as const).map((et) => (
                <button
                  key={et}
                  type="button"
                  onClick={() => {
                    setEntryOrderType(et);
                    setIsDirty(true);
                  }}
                  className={`rounded-lg border px-2.5 py-2 font-mono text-xs font-semibold transition ${
                    entryOrderType === et
                      ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
                      : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                  }`}
                >
                  {et === 'POST_ONLY' ? 'POST_ONLY (Maker)' : `IOC_LIMIT (≤${config.maxEntrySlippageBps}bps)`}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              1.4R Chandelier-Physik (empfohlen: Tick Hardware-Stop)
            </label>
            <div className="grid grid-cols-2 gap-2">
              {(['BYBIT_LASTPRICE_TICK', 'BAR_1H_MARK'] as const).map((cm) => (
                <button
                  key={cm}
                  type="button"
                  onClick={() => {
                    setChandelierMode(cm);
                    setIsDirty(true);
                  }}
                  className={`rounded-lg border px-2.5 py-2 font-mono text-xs font-semibold transition ${
                    chandelierMode === cm
                      ? 'border-sky-500 bg-sky-500/20 text-sky-200'
                      : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                  }`}
                >
                  {cm === 'BYBIT_LASTPRICE_TICK' ? 'Bybit Tick-Chandelier' : '1h Bar MarkPrice'}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2 sm:items-end">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              Risiko pro Trade (% Equity, hart gedeckelt auf max {config.maxRiskPct.toFixed(1)}%)
            </label>
            <input
              type="number"
              min="0.1"
              max={config.maxRiskPct}
              step="0.1"
              value={riskPct}
              onChange={(e) => {
                setRiskPct(e.target.value);
                setIsDirty(true);
              }}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 focus:border-emerald-500 focus:outline-none sm:w-48"
            />
          </div>

          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={resetPeakEquity}
              onChange={(e) => {
                setResetPeakEquity(e.target.checked);
                setIsDirty(true);
              }}
              className="rounded border-slate-700 bg-slate-900 text-emerald-500"
            />
            <span>Peak-Equity neu kalibrieren (nach Ein-/Auszahlung)</span>
          </label>
        </div>

        {(highRiskPreview || diagnostics?.riskVsKillSwitchWarning) && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
            {diagnostics?.riskVsKillSwitchWarning ??
              `Hinweis: ${Number(riskPct).toFixed(1)}%/Trade erzeugt historisch ~27%–35% MaxDD und kann den 25% SAFE-04 Kill-Switch auslösen (empfohlen: 0.75%–1.5%).`}
          </div>
        )}

        {isDirty && (
          <div className="text-[11px] text-amber-300">
            Ungespeicherte Änderungen (Auto-Refresh pausiert, bis du speicherst oder zurücksetzt).
          </div>
        )}

        {feedback && (
          <div
            className={`rounded-lg border px-3 py-2 text-xs ${
              feedback.type === 'ok'
                ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-200'
                : 'border-rose-500/40 bg-rose-950/30 text-rose-200'
            }`}
          >
            {feedback.text}
          </div>
        )}

        <div className="flex items-center gap-2">
          <button
            type="submit"
            disabled={busyAction === 'config'}
            className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
          >
            {busyAction === 'config' ? 'Speichere...' : 'Einstellungen übernehmen'}
          </button>
          {isDirty && (
            <button
              type="button"
              onClick={() => {
                setExecutionMode(config.executionMode);
                setEntryOrderType(config.entryOrderType);
                setChandelierMode(config.chandelierMode);
                setBreadthMode(config.breadthMode);
                setRiskPct(String(config.riskPct));
                setResetPeakEquity(false);
                setIsDirty(false);
                setFeedback(null);
              }}
              className="rounded-lg border border-slate-700 px-3 py-2 text-xs text-slate-300 transition hover:bg-slate-800"
            >
              Zurücksetzen
            </button>
          )}
        </div>
      </form>

      {/* Pre-Flight Checklist + Runtime Self-Audit Diagnostics */}
      <div className="space-y-4">
        <aside className="rounded-xl border border-slate-800 bg-slate-900/60 p-5">
          <h3 className="mb-3 text-sm font-semibold text-slate-100">Pre-Flight Safety Checklist</h3>
          <ul className="space-y-2.5 text-xs">
            {checklist.map((item) => (
              <li key={item.label} className="flex items-start gap-2">
                {item.ok ? (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                )}
                <span className={item.ok ? 'text-slate-200' : 'text-amber-200'}>{item.label}</span>
              </li>
            ))}
          </ul>
        </aside>

        {diagnostics && (
          <aside className="rounded-xl border border-slate-800 bg-slate-900/60 p-5">
            <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold text-slate-100">
              <Activity className="h-4 w-4 text-sky-400" />
              Runtime Self-Audit (Zero-Upsie Gate 4)
            </h3>
            <dl className="space-y-2 font-mono text-xs">
              <div className="flex justify-between">
                <dt className="text-slate-400">Fill-Rate (Filled / Expired):</dt>
                <dd className="text-slate-200">
                  {diagnostics.fillRatePct !== null ? `${diagnostics.fillRatePct.toFixed(1)}%` : '—'}{' '}
                  <span className="text-slate-500">
                    ({diagnostics.filledOrdersCount}/{diagnostics.expiredOrdersCount})
                  </span>
                </dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-400">Closed-PnL Match / Fallback:</dt>
                <dd
                  className={
                    diagnostics.accountingFallbackCount === 0 ? 'text-emerald-300' : 'text-amber-300'
                  }
                >
                  {diagnostics.accountingMatchedCount} / {diagnostics.accountingFallbackCount}
                </dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-400">Pending Settlement Sync:</dt>
                <dd className="text-slate-200">{diagnostics.pendingExitAccountingCount}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-slate-400">Invariant-Violations:</dt>
                <dd
                  className={
                    diagnostics.invariantViolationsCount === 0
                      ? 'font-semibold text-emerald-400'
                      : 'font-semibold text-rose-400'
                  }
                >
                  {diagnostics.invariantViolationsCount}
                </dd>
              </div>
            </dl>
            {diagnostics.lastInvariantWarning && (
              <div className="mt-2.5 rounded border border-rose-500/40 bg-rose-950/30 p-2 font-mono text-[11px] text-rose-200">
                {diagnostics.lastInvariantWarning}
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
