import { useEffect, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, Download, Lock, ShieldCheck } from 'lucide-react';
import { InfoTip } from './InfoTip.tsx';
import { parseSafetyNumericInput } from '../shared/numericInput.ts';
import type {
  ApiConfigUpdateRequest,
  ApiStateResponse,
  BreadthMode,
  ChandelierMode,
  CppiMode,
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
  const [e1EntryOrderType, setE1EntryOrderType] = useState<EntryOrderType>('POST_ONLY');
  const [s4bEntryOrderType, setS4bEntryOrderType] = useState<EntryOrderType>('POST_ONLY');
  const [chandelierMode, setChandelierMode] = useState<ChandelierMode>('BAR_1H_MARK');
  const [breadthMode, setBreadthMode] = useState<BreadthMode>('ALL40_40PCT');
  const [riskPct, setRiskPct] = useState<string>('0.5');
  const [s4bEnabled, setS4bEnabled] = useState<boolean>(true);
  const [s4bAllowLong, setS4bAllowLong] = useState<boolean>(false);
  const [e1MaxPitRank, setE1MaxPitRank] = useState<string>('15');
  const [s4bRiskPct, setS4bRiskPct] = useState<string>('0.5');
  const [inverseVolEnabled, setInverseVolEnabled] = useState<boolean>(false);
  const [cppiMode, setCppiMode] = useState<CppiMode>('OFF');
  const [e1AdverseFundingVetoBps, setE1AdverseFundingVetoBps] = useState<string>('2.0');
  const [s4bMaxSlPct, setS4bMaxSlPct] = useState<string>('4.5');
  const [resetPeakEquity, setResetPeakEquity] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [initialized, setInitialized] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [exportingCsv, setExportingCsv] = useState(false);

  useEffect(() => {
    if (!state) return;
    if (!initialized || !isDirty) {
      setExecutionMode(state.config.executionMode);
      setEntryOrderType(state.config.entryOrderType);
      setE1EntryOrderType(state.config.e1EntryOrderType ?? state.config.entryOrderType);
      setS4bEntryOrderType(state.config.s4bEntryOrderType ?? state.config.entryOrderType);
      setChandelierMode(state.config.chandelierMode);
      setBreadthMode(state.config.breadthMode);
      setRiskPct(String(state.config.riskPct));
      setS4bEnabled(state.config.s4bEnabled);
      setS4bAllowLong(state.config.s4bAllowLong);
      setE1MaxPitRank(String(state.config.e1MaxPitRank));
      setS4bRiskPct(String(state.config.s4bRiskPct));
      setInverseVolEnabled(state.config.inverseVolEnabled);
      setCppiMode(state.config.cppiMode);
      setE1AdverseFundingVetoBps(String(state.config.e1AdverseFundingVetoBps));
      setS4bMaxSlPct(String(state.config.s4bMaxSlPct));
      setResetPeakEquity(false);
      setInitialized(true);
    }
  }, [
    state,
    state?.config.executionMode,
    state?.config.entryOrderType,
    state?.config.e1EntryOrderType,
    state?.config.s4bEntryOrderType,
    state?.config.chandelierMode,
    state?.config.breadthMode,
    state?.config.riskPct,
    state?.config.s4bEnabled,
    state?.config.s4bAllowLong,
    state?.config.e1MaxPitRank,
    state?.config.s4bRiskPct,
    state?.config.inverseVolEnabled,
    state?.config.cppiMode,
    state?.config.e1AdverseFundingVetoBps,
    state?.config.s4bMaxSlPct,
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
    const parsedRisk = parseSafetyNumericInput(riskPct);
    const clampedRisk = Number.isFinite(parsedRisk)
      ? Math.max(0.1, Math.min(config.maxRiskPct, parsedRisk))
      : config.riskPct;

    const parsedS4bRisk = parseSafetyNumericInput(s4bRiskPct);
    const clampedS4bRisk = Number.isFinite(parsedS4bRisk)
      ? Math.max(0.1, Math.min(config.maxRiskPct, parsedS4bRisk))
      : config.s4bRiskPct;

    const parsedPitRank = parseSafetyNumericInput(e1MaxPitRank);
    const clampedPitRank = Number.isFinite(parsedPitRank)
      ? parsedPitRank <= 0
        ? 0
        : Math.max(1, Math.min(40, Math.floor(parsedPitRank)))
      : config.e1MaxPitRank;

    const parsedFundingVeto = parseSafetyNumericInput(e1AdverseFundingVetoBps);
    const clampedFundingVeto = Number.isFinite(parsedFundingVeto)
      ? parsedFundingVeto <= 0
        ? 0
        : Math.max(0.5, Math.min(25.0, Number(parsedFundingVeto.toFixed(2))))
      : config.e1AdverseFundingVetoBps;

    const parsedS4bMaxSl = parseSafetyNumericInput(s4bMaxSlPct);
    const clampedS4bMaxSl = Number.isFinite(parsedS4bMaxSl)
      ? parsedS4bMaxSl <= 0
        ? 0
        : Math.max(2.0, Math.min(8.0, Number(parsedS4bMaxSl.toFixed(2))))
      : config.s4bMaxSlPct;

    const err = await onSaveConfig({
      executionMode,
      entryOrderType,
      e1EntryOrderType,
      s4bEntryOrderType,
      chandelierMode,
      breadthMode,
      riskPct: clampedRisk,
      s4bEnabled,
      s4bAllowLong,
      e1MaxPitRank: clampedPitRank,
      s4bRiskPct: clampedS4bRisk,
      inverseVolEnabled,
      cppiMode,
      e1AdverseFundingVetoBps: clampedFundingVeto,
      s4bMaxSlPct: clampedS4bMaxSl,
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

  const handleExportCsv = async () => {
    if (!authenticated) {
      onOpenPinModal();
      return;
    }
    setExportingCsv(true);
    try {
      const res = await fetch('/api/export/trades.csv', { credentials: 'include' });
      if (res.status === 401) {
        onOpenPinModal();
        return;
      }
      if (!res.ok) {
        setFeedback({ type: 'err', text: `CSV-Export fehlgeschlagen (HTTP ${res.status})` });
        return;
      }
      const blob = await res.blob();
      const disp = res.headers.get('content-disposition') ?? '';
      const fnMatch = /filename="([^"]+)"/.exec(disp);
      const filename = fnMatch?.[1] ?? 'apex-v7-trades.csv';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setFeedback({ type: 'err', text: 'Netzwerkfehler beim CSV-Export' });
    } finally {
      setExportingCsv(false);
    }
  };

  const effectiveMaxDir = config.s4bEnabled ? config.maxSameDir : config.e1MaxSameDir;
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
    {
      label: `GUARD-2 + Global Dir Cap (max ${effectiveMaxDir} dir · Fund ${config.e1AdverseFundingVetoBps > 0 ? `${config.e1AdverseFundingVetoBps}bp` : 'Aus'} / S4B-SL ${config.s4bMaxSlPct > 0 ? `${config.s4bMaxSlPct}%` : 'Aus'})`,
      ok: config.e1AdverseFundingVetoBps > 0 && (!config.s4bEnabled || config.s4bMaxSlPct > 0),
    },
  ];

  const parsedRiskPreview = Number(riskPct);
  const parsedS4bRiskPreview = Number(s4bRiskPct);
  const maxRiskPreview = Math.max(
    Number.isFinite(parsedRiskPreview) ? parsedRiskPreview : 0,
    s4bEnabled && Number.isFinite(parsedS4bRiskPreview) ? parsedS4bRiskPreview : 0
  );
  const highRiskPreview = maxRiskPreview >= 1.8 && config.maxEquityDdPct <= 25.0;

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
            <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
              <span>Entry-Physik (Default / je Sleeve)</span>
              <InfoTip text="Empfohlen: POST_ONLY (Maker, 2 bps Gebühr) mit BBO-Clamp. Per-Sleeve-Toggles erlauben getrennte Tests für E1_PURE und S4B_XSEC." />
            </label>
            <div className="space-y-1.5">
              <div className="grid grid-cols-2 gap-2">
                {(['POST_ONLY', 'IOC_LIMIT'] as const).map((et) => (
                  <button
                    key={`e1-${et}`}
                    type="button"
                    onClick={() => {
                      setE1EntryOrderType(et);
                      setEntryOrderType(et);
                      setIsDirty(true);
                    }}
                    className={`rounded-lg border px-2 py-1.5 font-mono text-[11px] font-semibold transition ${
                      e1EntryOrderType === et
                        ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
                        : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                    }`}
                  >
                    {et === 'POST_ONLY' ? 'E1: POST_ONLY' : 'E1: IOC_LIMIT'}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-2">
                {(['POST_ONLY', 'IOC_LIMIT'] as const).map((et) => (
                  <button
                    key={`s4b-${et}`}
                    type="button"
                    onClick={() => {
                      setS4bEntryOrderType(et);
                      setIsDirty(true);
                    }}
                    className={`rounded-lg border px-2 py-1.5 font-mono text-[11px] font-semibold transition ${
                      s4bEntryOrderType === et
                        ? 'border-violet-500 bg-violet-500/20 text-violet-200'
                        : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                    }`}
                  >
                    {et === 'POST_ONLY' ? 'S4B: POST_ONLY' : `S4B: IOC (≤${config.maxEntrySlippageBps}bp)`}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div>
            <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
              <span>Chandelier-Physik</span>
              <InfoTip text="v7.2 H3-Default: BAR_1H_MARK (geschlossene 1h-MarkPrice-Kerzen, E1 1.4R ab +0.4R, S4B 1.6R ab +0.6R). Alternativ: Bybit Tick-Trail." />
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

        {/* v7.2 H3 Dual-Sleeve & Risk-Scaling Controls */}
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
              <span>Dual-Sleeve (S4B_XSEC)</span>
              <InfoTip text="Rebalanciert zusätzlich täglich um 00:00 UTC die Top-2 Leader / Bottom-2 Laggards (max. 5 Slots gesamt, max. 3 je Richtung)." />
            </label>
            <div className="grid grid-cols-2 gap-2">
              {([true, false] as const).map((enabled) => (
                <button
                  key={String(enabled)}
                  type="button"
                  onClick={() => {
                    setS4bEnabled(enabled);
                    setIsDirty(true);
                  }}
                  className={`rounded-lg border px-2.5 py-2 font-mono text-[11px] font-semibold transition ${
                    s4bEnabled === enabled
                      ? enabled
                        ? 'border-violet-500 bg-violet-500/20 text-violet-200'
                        : 'border-slate-500 bg-slate-800 text-slate-200'
                      : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                  }`}
                >
                  {enabled ? 'Aktiv (5 Slots / 3 Dir)' : 'Nur E1 (3 Slots / 2 Dir)'}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
              <span>Inverse-Vol Scaling</span>
              <InfoTip text="Skaliert das Risiko je Trade dynamisch zwischen 0.60× und 1.30× anhand des 24h/30d-Marktvolatilitäts-Verhältnisses." />
            </label>
            <div className="grid grid-cols-2 gap-2">
              {([true, false] as const).map((enabled) => (
                <button
                  key={String(enabled)}
                  type="button"
                  onClick={() => {
                    setInverseVolEnabled(enabled);
                    setIsDirty(true);
                  }}
                  className={`rounded-lg border px-2.5 py-2 font-mono text-[11px] font-semibold transition ${
                    inverseVolEnabled === enabled
                      ? enabled
                        ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
                        : 'border-slate-500 bg-slate-800 text-slate-200'
                      : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                  }`}
                >
                  {enabled ? 'Aktiv (0.60x–1.30x)' : 'Aus (1.00x fix)'}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div>
          <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
            <span>CPPI Drawdown-Bremse</span>
            <InfoTip text="OFF = v7.2 H3-Standard (konstantes Risiko; STD wurde im 22,6M Full-Stack ADR verworfen). STD drosselt optional bei 10% DD auf 0.60× und ab 15% DD auf 0.35×." />
          </label>
          <div className="grid gap-2 sm:grid-cols-2">
            {(['OFF', 'STD'] as const).map((cm) => (
              <button
                key={cm}
                type="button"
                onClick={() => {
                  setCppiMode(cm);
                  setIsDirty(true);
                }}
                className={`rounded-lg border px-3 py-2 font-mono text-xs font-semibold transition ${
                  cppiMode === cm
                    ? cm === 'STD'
                      ? 'border-amber-500 bg-amber-500/20 text-amber-200'
                      : 'border-sky-500 bg-sky-500/20 text-sky-200'
                    : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                }`}
              >
                {cm === 'OFF' ? 'OFF (Balanced)' : 'STD (Fortress 10%→0.6x)'}
              </button>
            ))}
          </div>
        </div>

        {/* Per-Sleeve Risk % */}
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
              <span>E1 Risiko %</span>
              <InfoTip text={`Default 0.5% pro Trade (H3_EQUAL_RISK, erlaubtes Maximum: ${config.maxRiskPct.toFixed(1)}%).`} />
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

          <div className={!s4bEnabled ? 'opacity-60' : ''}>
            <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
              <span>S4B Risiko %</span>
              <InfoTip text={`Default 0.5% pro Trade für 00:00 UTC Rebalance (H3_EQUAL_RISK, Maximum: ${config.maxRiskPct.toFixed(1)}%).`} />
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

        {/* H3_EQUAL_RISK Universe & Direction Controls */}
        <div className="grid gap-4 sm:grid-cols-2">
          <div className={!s4bEnabled ? 'opacity-60' : ''}>
            <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
              <span>S4B Long-Richtung</span>
              <InfoTip text="Default: Aus (SHORT-only gemäß K=1/H3). Long-Leg war in beiden 48M-Eras negativ." />
            </label>
            <div className="grid grid-cols-2 gap-2">
              {([false, true] as const).map((allowed) => (
                <button
                  key={String(allowed)}
                  type="button"
                  onClick={() => {
                    setS4bAllowLong(allowed);
                    setIsDirty(true);
                  }}
                  className={`rounded-lg border px-2.5 py-2 font-mono text-[11px] font-semibold transition ${
                    s4bAllowLong === allowed
                      ? !allowed
                        ? 'border-sky-500 bg-sky-500/20 text-sky-200'
                        : 'border-amber-500 bg-amber-500/20 text-amber-200'
                      : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                  }`}
                >
                  {allowed ? 'LONG + SHORT' : 'SHORT-only (H3)'}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
              <span>E1 PIT-Liquidity Top-N</span>
              <InfoTip text="Default: 15 (nur Top-15 nach kausalem 30d-Median-USDT-Turnover; 0 = alle 40 Coins). Fail-Closed bei <36/40 validen 1D-Serien." />
            </label>
            <input
              type="number"
              min="0"
              max="40"
              step="1"
              value={e1MaxPitRank}
              onChange={(e) => {
                setE1MaxPitRank(e.target.value);
                setIsDirty(true);
              }}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
            />
          </div>
        </div>

        {/* GUARD-2 Physik-Vetos */}
        <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-3.5">
          <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold text-slate-200">
            <span>GUARD-2 Physik-Vetos</span>
            <InfoTip text="Empirische Schutzfilter: 0 deaktiviert den jeweiligen Guard." />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
                <span>E1 Crowded Funding (bp)</span>
                <InfoTip text="Default 2.0 bp (0 = Aus). Blockiert E1-Signale bei überfülltem Gegen-Funding." />
              </label>
              <input
                type="number"
                min="0"
                max="25"
                step="0.5"
                value={e1AdverseFundingVetoBps}
                onChange={(e) => {
                  setE1AdverseFundingVetoBps(e.target.value);
                  setIsDirty(true);
                }}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 focus:border-amber-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-300">
                <span>S4B Max SL (%)</span>
                <InfoTip text="Default 4.5% (0 = Aus). Blockiert überdehnte S4B-Setups mit zu weitem Stop-Loss." />
              </label>
              <input
                type="number"
                min="0"
                max="8"
                step="0.1"
                value={s4bMaxSlPct}
                onChange={(e) => {
                  setS4bMaxSlPct(e.target.value);
                  setIsDirty(true);
                }}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 focus:border-amber-500 focus:outline-none"
              />
            </div>
          </div>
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

        {(highRiskPreview || diagnostics?.riskVsKillSwitchWarning) && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
            {diagnostics?.riskVsKillSwitchWarning ??
              `Hinweis: ${maxRiskPreview.toFixed(2)}%/Trade erzeugt historisch ~27%–35% MaxDD und kann den 25% SAFE-04 Kill-Switch auslösen (empfohlen: 0.75%–1.5%).`}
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
            className="rounded-lg bg-emerald-700 px-4 py-2 text-xs font-semibold text-white transition hover:bg-emerald-800 disabled:opacity-50"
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
                setS4bEnabled(config.s4bEnabled);
                setS4bRiskPct(String(config.s4bRiskPct));
                setInverseVolEnabled(config.inverseVolEnabled);
                setCppiMode(config.cppiMode);
                setE1AdverseFundingVetoBps(String(config.e1AdverseFundingVetoBps));
                setS4bMaxSlPct(String(config.s4bMaxSlPct));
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
            <div className="mt-3 flex items-center justify-between gap-2 border-t border-slate-800/80 pt-3">
              <span className="text-[11px] text-slate-400">DAC8 / Steuer-Export (CSV)</span>
              <button
                type="button"
                onClick={() => void handleExportCsv()}
                disabled={exportingCsv}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 font-mono text-[11px] font-medium text-slate-200 transition hover:bg-slate-800 disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5 text-sky-400" />
                {exportingCsv ? 'Exportiere...' : 'Trades CSV'}
              </button>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
