import { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Download,
  Info,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import { InfoTip } from './InfoTip.tsx';
import { parseSafetyNumericInput } from '../shared/numericInput.ts';
import type {
  ApiConfigUpdateRequest,
  ApiStateResponse,
  ExecutionMode,
  K13fSidecarStatusResponse,
} from '../shared/types.ts';

interface SafetySettingsTabProps {
  state: ApiStateResponse | null;
  k13fStatus?: K13fSidecarStatusResponse | null;
  authenticated: boolean;
  authConfigured: boolean;
  totpEnabled: boolean;
  onSaveConfig: (patch: ApiConfigUpdateRequest) => Promise<string | null>;
  onOpenPinModal: () => void;
  busyAction: string | null;
}

type ChecklistItem = {
  label: string;
  tone: 'ok' | 'info' | 'warn';
};

export function SafetySettingsTab({
  state,
  k13fStatus,
  authenticated,
  authConfigured,
  totpEnabled,
  onSaveConfig,
  onOpenPinModal,
  busyAction,
}: SafetySettingsTabProps) {
  const [executionMode, setExecutionMode] = useState<ExecutionMode>('SHADOW');
  const [riskPct, setRiskPct] = useState<string>('0.5');
  const [s4bRiskPct, setS4bRiskPct] = useState<string>('0.5');
  const [resetPeakEquity, setResetPeakEquity] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [initialized, setInitialized] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [exportingCsv, setExportingCsv] = useState(false);
  const [exportingK13fCsv, setExportingK13fCsv] = useState(false);

  useEffect(() => {
    if (!state) return;
    if (!initialized || !isDirty) {
      setExecutionMode(state.config.executionMode);
      setRiskPct(String(state.config.riskPct));
      setS4bRiskPct(String(state.config.s4bRiskPct));
      setResetPeakEquity(false);
      setInitialized(true);
    }
  }, [
    state,
    state?.config.executionMode,
    state?.config.riskPct,
    state?.config.s4bRiskPct,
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

  const eqSource =
    safety.equitySource ??
    diagnostics?.equitySource ??
    (config.useUtaTotalEquity ? 'UTA_TOTAL_EQUITY' : 'USDT_COIN_EQUITY');
  const isUtaTotal = eqSource === 'UTA_TOTAL_EQUITY';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authenticated) {
      onOpenPinModal();
      return;
    }
    const parsedRisk = parseSafetyNumericInput(riskPct);
    const clampedRisk = Number.isFinite(parsedRisk)
      ? Math.max(0.1, Math.min(config.maxRiskPct, parsedRisk))
      : config.riskPct;

    const parsedS4bRisk = parseSafetyNumericInput(s4bRiskPct);
    const clampedS4bRisk = Number.isFinite(parsedS4bRisk)
      ? Math.max(0.1, Math.min(config.maxRiskPct, parsedS4bRisk))
      : config.s4bRiskPct;

    const err = await onSaveConfig({
      executionMode,
      riskPct: clampedRisk,
      s4bRiskPct: clampedS4bRisk,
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

  const downloadAuthenticatedCsv = async (params: {
    url: string;
    fallbackFilename: string;
    setLoading: (loading: boolean) => void;
    label: string;
  }) => {
    if (!authenticated) {
      onOpenPinModal();
      return;
    }
    params.setLoading(true);
    try {
      const res = await fetch(params.url, { credentials: 'include' });
      if (res.status === 401) {
        onOpenPinModal();
        return;
      }
      if (!res.ok) {
        setFeedback({ type: 'err', text: `${params.label} fehlgeschlagen (HTTP ${res.status})` });
        return;
      }
      const blob = await res.blob();
      const disp = res.headers.get('content-disposition') ?? '';
      const fnMatch = /filename="([^"]+)"/.exec(disp);
      const filename = fnMatch?.[1] ?? params.fallbackFilename;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setFeedback({ type: 'err', text: `Netzwerkfehler beim ${params.label}` });
    } finally {
      params.setLoading(false);
    }
  };

  const effectiveMaxDir = config.s4bEnabled ? config.maxSameDir : config.e1MaxSameDir;
  const k13fChecklistItem: ChecklistItem = (() => {
    if (!k13fStatus || !k13fStatus.available) {
      return {
        label: 'K13-F Sidecar: nicht initialisiert (Read-Only)',
        tone: 'info',
      };
    }
    const mode = k13fStatus.mode ?? 'SHADOW';
    const hasRisk = Boolean(
      k13fStatus.guards?.killSwitchActive ||
        k13fStatus.schedule?.lastStatus === 'FAILED' ||
        k13fStatus.schedule?.lastStatus === 'BLOCKED'
    );
    if (hasRisk) {
      return {
        label: `K13-F Sidecar: ${mode} (${k13fStatus.guards?.killSwitchActive ? 'DD-STOP' : k13fStatus.schedule?.lastStatus})`,
        tone: 'warn',
      };
    }
    if (k13fStatus.stale) {
      return {
        label: `K13-F Sidecar: ${mode} (STALE >8d seit letztem Lauf)`,
        tone: 'warn',
      };
    }
    return {
      label: `K13-F Sidecar: ${mode} (${k13fStatus.currentState?.targetAsset ?? 'CASH'} ${(k13fStatus.currentState?.targetWeightPct ?? 0).toFixed(1)}%)`,
      tone: 'ok',
    };
  })();

  const checklist: ChecklistItem[] = [
    {
      label: `Bybit-Zielumgebung: ${config.bybitEnvironment}`,
      tone: config.bybitEnvironment !== 'MAINNET' || config.liveExecutionPermitted ? 'ok' : 'warn',
    },
    {
      label: isUtaTotal
        ? 'equitySource: UTA_TOTAL_EQUITY (Perp + Spot parallel)'
        : 'equitySource: USDT_COIN_EQUITY (Hinweis: für K13-F Parallelbetrieb UTA_TOTAL_EQUITY aktivieren)',
      tone: isUtaTotal ? 'ok' : 'info',
    },
    k13fChecklistItem,
    {
      label: 'Owner-PIN & Vault-Secret konfiguriert',
      tone: authConfigured ? 'ok' : 'warn',
    },
    {
      label: '2FA (Google Authenticator / TOTP) aktiv',
      tone: totpEnabled ? 'ok' : 'warn',
    },
    {
      label: 'Foreign-Bot- & One-Way-Mode-Guard frei',
      tone: !safety.foreignBotDetected && (diagnostics?.oneWayModeVerified ?? true) ? 'ok' : 'warn',
    },
    {
      label: 'UTA Isolated Margin & Free-Margin-Formel verifiziert',
      tone: safety.isolatedMarginVerified && (diagnostics?.walletMarginSchemaVerified ?? true) ? 'ok' : 'warn',
    },
    {
      label: `SAFE-04 aktiv (${safety.rolling24hLossCapR.toFixed(1)}R 24h Cap / ${safety.maxEquityDdPct.toFixed(0)}% DD Kill-Switch)`,
      tone: !safety.safeModeHalted ? 'ok' : 'warn',
    },
    {
      label: 'GATE-01 US-Makro-Stand-Down (-60m/+30m CPI/FOMC/NFP) frei',
      tone: !state.macroStandDown.active && !state.macroStandDown.scheduleExpired ? 'ok' : 'warn',
    },
    {
      label: `GUARD-2 + Global Dir Cap (max ${effectiveMaxDir} dir · Fund ${config.e1AdverseFundingVetoBps > 0 ? `${config.e1AdverseFundingVetoBps}bp` : 'Aus'} / S4B-SL ${config.s4bMaxSlPct > 0 ? `${config.s4bMaxSlPct}%` : 'Aus'})`,
      tone: config.e1AdverseFundingVetoBps > 0 && (!config.s4bEnabled || config.s4bMaxSlPct > 0) ? 'ok' : 'warn',
    },
  ];

  const frozenSpecs: Array<{ label: string; value: string; note: string }> = [
    {
      label: 'Market Breadth',
      value: 'ALL40 ≥40%',
      note: '20d EMA 480 über aktives PIT-40 Universum',
    },
    {
      label: 'Entry-Physik',
      value: 'E1/S4B: POST_ONLY',
      note: 'BBO-Maker-Clamp (45m E1 / 60m S4B TTL)',
    },
    {
      label: 'Chandelier-Trail',
      value: '1h Bar MarkPrice (BAR_1H_MARK)',
      note: 'E1: 1.4R ab +0.4R · S4B: 1.6R ab +0.6R',
    },
    {
      label: 'E1 Universum',
      value: 'E1 PIT Top-15',
      note: 'Monatlich kausales PIT-40 (M-18, Quorum ≥36/40)',
    },
    {
      label: 'S4B Sleeve',
      value: '00:00 UTC · SHORT-only',
      note: 'M-11 Sign-Check · M-14 Priorität · 120h TS',
    },
    {
      label: 'GUARD-2 Vetos',
      value: 'Funding ≤2bp / S4B SL ≤4,5%',
      note: '+ ≤120m Dynamic-Funding-Squeeze-Veto (M-15)',
    },
    {
      label: 'Risk-Scaling',
      value: 'Equal-Risk (0-DoF Fix)',
      note: 'Kein dynamisches Scaling (ADR-verworfen)',
    },
    {
      label: 'K13-F Sidecar',
      value: '30% Spot · 4/8/12W · 20% Vol-Cap',
      note: 'Isolierter 1x-Spot-Sidecar (BTCUSDT / XAUTUSDT / USDT, Mi 00:02 UTC)',
    },
  ];

  const parsedRiskPreview = Number(riskPct);
  const parsedS4bRiskPreview = Number(s4bRiskPct);
  const maxRiskPreview = Math.max(
    Number.isFinite(parsedRiskPreview) ? parsedRiskPreview : 0,
    config.s4bEnabled && Number.isFinite(parsedS4bRiskPreview) ? parsedS4bRiskPreview : 0
  );
  const highRiskPreview = maxRiskPreview >= 1.8 && config.maxEquityDdPct <= 25.0;

  return (
    <div className="grid gap-5 lg:grid-cols-3">
      <div className="space-y-4 lg:col-span-2">
        {/* Schlanke Betriebs-Konsole (nur operative PIN-geschützte Controls) */}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/60 p-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              Betriebs-Konsole v8.0-LEAN (PIN-geschützt)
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
                  className={`rounded-lg border px-3 py-2.5 font-mono text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-40 ${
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

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
                <span>E1 Risiko %</span>
                <InfoTip
                  text={`v8.0-LEAN Default 0.5% pro Trade (Equal-Risk, erlaubtes Maximum: ${config.maxRiskPct.toFixed(1)}%).`}
                />
              </label>
              <input
                type="number"
                min="0.1"
                max={config.maxRiskPct}
                step="0.05"
                value={riskPct}
                onChange={(e) => {
                  setRiskPct(e.target.value);
                  setIsDirty(true);
                }}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
                <span>S4B Risiko %</span>
                <InfoTip
                  text={`v8.0-LEAN Default 0.5% pro Trade für 00:00 UTC Rebalance (Maximum: ${config.maxRiskPct.toFixed(1)}%).`}
                />
              </label>
              <input
                type="number"
                min="0.1"
                max={config.maxRiskPct}
                step="0.05"
                value={s4bRiskPct}
                onChange={(e) => {
                  setS4bRiskPct(e.target.value);
                  setIsDirty(true);
                }}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 focus:border-violet-500 focus:outline-none"
              />
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2.5 text-xs text-slate-300">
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

          {(highRiskPreview || diagnostics?.riskVsKillSwitchWarning) && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
              {diagnostics?.riskVsKillSwitchWarning ??
                `Hinweis: ${maxRiskPreview.toFixed(2)}%/Trade erzeugt historisch ~27%–35% MaxDD und kann den 25% SAFE-04 Kill-Switch auslösen (empfohlen: 0.5%–1.0%).`}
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

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={busyAction === 'config'}
              className="rounded-lg bg-emerald-700 px-4 py-2 text-xs font-semibold text-white transition hover:bg-emerald-800 disabled:opacity-50"
            >
              {busyAction === 'config' ? 'Speichere...' : 'Einstellungen übernehmen'}
            </button>
            {isDirty && (
              <button
                type="button"
                onClick={() => {
                  setExecutionMode(config.executionMode);
                  setRiskPct(String(config.riskPct));
                  setS4bRiskPct(String(config.s4bRiskPct));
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

        {/* Eingeklapptes Read-Only-Accordion: Eingefrorene v8.0-LEAN Strategie-Physik */}
        <details className="group rounded-xl border border-slate-800 bg-slate-900/50">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-5 py-3.5 text-sm font-semibold text-slate-200 hover:text-slate-100">
            <span className="flex items-center gap-2">
              <Lock className="h-3.5 w-3.5 text-slate-400" />
              <span>Eingefrorene v8.0-LEAN Strategie-Physik</span>
              <span className="rounded border border-slate-700 bg-slate-950/70 px-1.5 py-0.5 font-mono text-[10px] font-normal text-slate-400">
                READ-ONLY
              </span>
            </span>
            <ChevronDown className="h-4 w-4 text-slate-400 transition-transform duration-200 group-open:rotate-180" />
          </summary>

          <div className="border-t border-slate-800/80 px-5 py-4">
            <p className="mb-3 text-[11px] text-slate-400">
              Anti-Overfitting-Schutz: Empirisch verifizierte & eingefrorene Parameter sind nicht per Klick veränderbar.
            </p>
            <dl className="grid gap-2.5 sm:grid-cols-2">
              {frozenSpecs.map((spec) => (
                <div
                  key={spec.label}
                  className="rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2"
                >
                  <dt className="text-[10px] font-medium uppercase tracking-wide text-slate-400">
                    {spec.label}
                  </dt>
                  <dd className="mt-0.5 font-mono text-xs font-semibold text-slate-100">
                    {spec.value}
                  </dd>
                  <div className="mt-0.5 text-[10px] text-slate-400">{spec.note}</div>
                </div>
              ))}
            </dl>
          </div>
        </details>
      </div>

      {/* Pre-Flight Checklist + Runtime Self-Audit + DAC8 / § 23 Steuer-Export */}
      <div className="space-y-4">
        <aside className="rounded-xl border border-slate-800 bg-slate-900/60 p-5">
          <h3 className="mb-3 text-sm font-semibold text-slate-100">Pre-Flight Safety Checklist</h3>
          <ul className="space-y-2.5 text-xs">
            {checklist.map((item) => (
              <li key={item.label} className="flex items-start gap-2">
                {item.tone === 'ok' ? (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                ) : item.tone === 'info' ? (
                  <Info className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                )}
                <span
                  className={
                    item.tone === 'ok'
                      ? 'text-slate-200'
                      : item.tone === 'info'
                        ? 'text-sky-200'
                        : 'text-amber-200'
                  }
                >
                  {item.label}
                </span>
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
              <div className="flex justify-between gap-2">
                <dt className="text-slate-400">Fill-Rate (Filled / Expired):</dt>
                <dd className="text-slate-200 whitespace-nowrap">
                  {diagnostics.fillRatePct !== null ? `${diagnostics.fillRatePct.toFixed(1)}%` : '—'}{' '}
                  <span className="text-slate-400">
                    ({diagnostics.filledOrdersCount}/{diagnostics.expiredOrdersCount})
                  </span>
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-400">Closed-PnL Match / Fallback:</dt>
                <dd
                  className={`whitespace-nowrap ${
                    diagnostics.accountingFallbackCount === 0 ? 'text-emerald-300' : 'text-amber-300'
                  }`}
                >
                  {diagnostics.accountingMatchedCount} / {diagnostics.accountingFallbackCount}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-400">Pending Settlement Sync:</dt>
                <dd className="text-slate-200">{diagnostics.pendingExitAccountingCount}</dd>
              </div>
              <div className="flex justify-between gap-2">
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

        <aside className="rounded-xl border border-slate-800 bg-slate-900/60 p-5">
          <h3 className="text-sm font-semibold text-slate-100">DAC8 / Steuer-Export</h3>
          <p className="mt-1 text-[11px] text-slate-400">
            Read-Only CSV-Exporte (PIN-geschützt) für Perps & isolierten Spot-Sidecar.
          </p>
          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1">
            <button
              type="button"
              onClick={() =>
                void downloadAuthenticatedCsv({
                  url: '/api/export/trades.csv',
                  fallbackFilename: 'apex-v7-trades.csv',
                  setLoading: setExportingCsv,
                  label: 'Trades CSV-Export',
                })
              }
              disabled={exportingCsv}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-2 font-mono text-[11px] font-medium text-slate-200 transition hover:bg-slate-800 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5 text-sky-400" />
              {exportingCsv ? 'Exportiere...' : 'Trades CSV (Perps)'}
            </button>

            <button
              type="button"
              onClick={() =>
                void downloadAuthenticatedCsv({
                  url: '/api/sidecars/k13f/tax-csv',
                  fallbackFilename: 'apex-k13f-tax-ledger-all.csv',
                  setLoading: setExportingK13fCsv,
                  label: 'K13-F § 23 CSV-Export',
                })
              }
              disabled={exportingK13fCsv}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3 py-2 font-mono text-[11px] font-medium text-cyan-200 transition hover:bg-cyan-500/20 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5 text-cyan-400" />
              {exportingK13fCsv ? 'Exportiere...' : 'K13-F § 23 CSV (Spot)'}
            </button>
          </div>
        </aside>
      </div>
    </div>
  );
}
