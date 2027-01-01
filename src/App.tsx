import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Crosshair, Lock, LogOut, Palette, Radar, Shield, Terminal, Unlock } from 'lucide-react';
import { LiveCockpitTab } from './components/LiveCockpitTab.tsx';
import type {
  ApiAttributionResponse,
  ApiConfigResponse,
  ApiConfigUpdateRequest,
  ApiPositionsResponse,
  ApiRadarResponse,
  ApiScanResponse,
  ApiStateResponse,
  K13fSidecarStatusResponse,
  PureSignalV7,
} from './shared/types.ts';

const ScannerForensicsTab = lazy(() =>
  import('./components/ScannerForensicsTab.tsx').then((m) => ({ default: m.ScannerForensicsTab }))
);
const PennantRadarTab = lazy(() =>
  import('./components/PennantRadarTab.tsx').then((m) => ({ default: m.PennantRadarTab }))
);
const SafetySettingsTab = lazy(() =>
  import('./components/SafetySettingsTab.tsx').then((m) => ({ default: m.SafetySettingsTab }))
);

type TabId = 'cockpit' | 'forensics' | 'radar' | 'safety';
type UiTheme = 'quant' | 'terminal' | 'nordic' | 'monolith' | 'paper';

const UI_THEMES: Array<{ id: UiTheme; label: string }> = [
  { id: 'quant', label: 'Quant' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'nordic', label: 'Nordic' },
  { id: 'monolith', label: 'Monolith' },
  { id: 'paper', label: 'Paper (Hell)' },
];

function readInitialTheme(): UiTheme {
  try {
    const saved = window.localStorage.getItem('apex_ui_theme') as UiTheme | null;
    if (saved && UI_THEMES.some((t) => t.id === saved)) return saved;
  } catch {
    // ignore
  }
  return 'quant';
}

export async function parseResponseJsonSafe<T>(res: Response | null): Promise<T | null> {
  if (!res) return null;
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('cockpit');
  const [uiTheme, setUiTheme] = useState<UiTheme>(readInitialTheme);
  const [state, setState] = useState<ApiStateResponse | null>(null);
  const [positions, setPositions] = useState<ApiPositionsResponse | null>(null);
  const [attribution, setAttribution] = useState<ApiAttributionResponse | null>(null);
  const [radar, setRadar] = useState<ApiRadarResponse | null>(null);
  const [k13fStatus, setK13fStatus] = useState<K13fSidecarStatusResponse | null>(null);
  const [signals, setSignals] = useState<PureSignalV7[]>([]);
  const [rejectedSignals, setRejectedSignals] = useState<PureSignalV7[]>([]);
  const [authenticated, setAuthenticated] = useState(false);
  const [authConfigured, setAuthConfigured] = useState(true);
  const [totpEnabled, setTotpEnabled] = useState(false);
  const [pinModalOpen, setPinModalOpen] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [totpInput, setTotpInput] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [scanResult, setScanResult] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [backendOffline, setBackendOffline] = useState(false);
  const pinDialogRef = useRef<HTMLDialogElement | null>(null);
  const pinDialogPressedOutsideRef = useRef(false);

  const closePinModal = useCallback(() => {
    setPinModalOpen(false);
    setTotpInput('');
    setPinError(null);
  }, []);

  useEffect(() => {
    const dialog = pinDialogRef.current;
    if (!dialog) return;
    if (pinModalOpen) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [pinModalOpen]);

  useEffect(() => {
    document.documentElement.dataset.theme = uiTheme;
    try {
      window.localStorage.setItem('apex_ui_theme', uiTheme);
    } catch {
      // ignore
    }
  }, [uiTheme]);

  const activeTabRef = useRef<TabId>(activeTab);
  activeTabRef.current = activeTab;
  const refreshInFlightCountRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const initialRadarBadgeLoadedRef = useRef(false);

  const bgFetchInit: RequestInit = {
    credentials: 'include',
    ...({ priority: 'low' } as RequestInit),
  };

  const refreshRadar = useCallback(async () => {
    try {
      const radarRes = await fetch('/api/radar?limit=80&summary=1', {
        credentials: 'include',
        ...({ priority: 'low' } as RequestInit),
      });
      if (radarRes.ok) {
        const nextRadar = await parseResponseJsonSafe<ApiRadarResponse>(radarRes);
        if (nextRadar) setRadar(nextRadar);
      }
    } catch {
      // ignore non-fatal radar refresh error
    }
  }, []);

  const refreshAll = useCallback(async (opts?: { force?: boolean; tabOverride?: TabId }) => {
    if (!opts?.force && refreshInFlightCountRef.current > 0) return;
    const reqSeq = ++refreshSeqRef.current;
    refreshInFlightCountRef.current += 1;
    try {
      const tab = opts?.tabOverride ?? activeTabRef.current;
      const needForensics = tab === 'forensics';
      const needRadar = tab === 'radar' || !initialRadarBadgeLoadedRef.current;
      const needK13f = tab === 'cockpit' || tab === 'safety';

      const [stateRes, authRes, posRes, sigRes, attrRes, radarRes, k13fRes] = await Promise.all([
        fetch('/api/state', bgFetchInit),
        fetch('/api/auth/status', bgFetchInit),
        needForensics ? fetch('/api/positions', bgFetchInit) : Promise.resolve(null),
        needForensics ? fetch('/api/signals?limit=100', bgFetchInit) : Promise.resolve(null),
        needForensics ? fetch('/api/attribution', bgFetchInit) : Promise.resolve(null),
        needRadar ? fetch('/api/radar?limit=80&summary=1', bgFetchInit) : Promise.resolve(null),
        needK13f
          ? fetch('/api/sidecars/k13f/status', bgFetchInit).catch(() => null)
          : Promise.resolve(null),
      ]);

      const [nextState, nextAuth, nextPos, nextSig, nextAttr, nextRadar, nextK13f] = await Promise.all([
        stateRes.ok ? parseResponseJsonSafe<ApiStateResponse>(stateRes) : Promise.resolve(null),
        authRes.ok
          ? parseResponseJsonSafe<{
              authenticated: boolean;
              authConfigured: boolean;
              totpEnabled?: boolean;
            }>(authRes)
          : Promise.resolve(null),
        posRes?.ok ? parseResponseJsonSafe<ApiPositionsResponse>(posRes) : Promise.resolve(null),
        sigRes?.ok
          ? parseResponseJsonSafe<{
              ok: boolean;
              signals: PureSignalV7[];
              rejectedSignals?: PureSignalV7[];
            }>(sigRes)
          : Promise.resolve(null),
        attrRes?.ok ? parseResponseJsonSafe<ApiAttributionResponse>(attrRes) : Promise.resolve(null),
        radarRes?.ok ? parseResponseJsonSafe<ApiRadarResponse>(radarRes) : Promise.resolve(null),
        k13fRes?.ok
          ? parseResponseJsonSafe<K13fSidecarStatusResponse>(k13fRes)
          : Promise.resolve(null),
      ]);

      // Discard stale out-of-order responses if a newer (e.g. post-mutation) refresh was issued
      if (reqSeq !== refreshSeqRef.current) return;

      if (nextRadar) {
        initialRadarBadgeLoadedRef.current = true;
      }

      // Batch all React state updates synchronously after all JSON payloads are parsed
      const isOffline = !stateRes.ok && (!posRes || !posRes.ok);
      setBackendOffline(isOffline);
      if (nextState) setState(nextState);
      if (nextPos) setPositions(nextPos);
      if (nextAttr) setAttribution(nextAttr);
      if (nextRadar) setRadar(nextRadar);
      if (nextK13f) setK13fStatus(nextK13f);
      if (nextSig) {
        setSignals(nextSig.signals ?? []);
        setRejectedSignals(nextSig.rejectedSignals ?? []);
      }
      if (nextAuth) {
        setAuthenticated(nextAuth.authenticated);
        setAuthConfigured(nextAuth.authConfigured);
        setTotpEnabled(Boolean(nextAuth.totpEnabled));
      }
    } catch {
      if (reqSeq === refreshSeqRef.current) {
        setBackendOffline(true);
      }
    } finally {
      refreshInFlightCountRef.current = Math.max(0, refreshInFlightCountRef.current - 1);
    }
  }, []);

  useEffect(() => {
    void refreshAll({ force: true });
    const timer = setInterval(() => {
      if (document.hidden) return;
      void refreshAll();
    }, 15_000);
    const onVisibilityChange = () => {
      if (!document.hidden) {
        void refreshAll();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [refreshAll]);

  useEffect(() => {
    if (activeTab === 'forensics' || activeTab === 'radar' || activeTab === 'safety') {
      void refreshAll({ force: true, tabOverride: activeTab });
    }
  }, [activeTab, refreshAll]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setPinError(null);
    setBusyAction('login');
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          pin: pinInput,
          ...(totpEnabled ? { totpCode: totpInput.trim() } : {}),
        }),
      });
      const data = await parseResponseJsonSafe<{ ok: boolean; error?: string }>(res);
      if (!res.ok || !data?.ok) {
        setPinError(data?.error ?? `PIN oder 2FA-Code ungültig (HTTP ${res.status})`);
        return;
      }
      setAuthenticated(true);
      setPinInput('');
      setTotpInput('');
      setPinModalOpen(false);
    } catch {
      setPinError('Netzwerkfehler bei Authentifizierung');
    } finally {
      setBusyAction(null);
    }
  };

  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
    } finally {
      setAuthenticated(false);
    }
  };

  const handleToggleKillSwitch = async () => {
    setBusyAction('kill');
    setActionError(null);
    try {
      const currentlyHalted = Boolean(state?.safety.safeModeHalted);
      const res = await fetch('/api/kill-switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          halted: !currentlyHalted,
          resetCircuitBreaker: currentlyHalted,
          ...(currentlyHalted ? { scope: 'GLOBAL' } : {}),
        }),
      });
      if (res.status === 401) {
        setAuthenticated(false);
        setActionError('Owner-Sitzung abgelaufen (401) — bitte erneut per PIN/2FA entsperren.');
        return;
      }
      if (!res.ok) {
        const errData = await parseResponseJsonSafe<{ error?: string }>(res);
        setActionError(
          `Kill-Switch Update fehlgeschlagen (${res.status}): ${errData?.error ?? res.statusText}`
        );
      } else {
        await refreshAll({ force: true });
      }
    } catch (err) {
      setActionError(
        `Kill-Switch Netzwerkfehler: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleTriggerScan = async () => {
    setBusyAction('scan');
    setScanResult(null);
    try {
      const res = await fetch('/api/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({}),
      });
      if (res.status === 401) {
        setAuthenticated(false);
        setScanResult({
          type: 'err',
          text: 'Owner-Sitzung abgelaufen (401) — bitte erneut per PIN/2FA entsperren.',
        });
        return;
      }
      const data = await parseResponseJsonSafe<ApiScanResponse & { error?: string }>(res);
      if (!res.ok || !data?.ok) {
        setScanResult({
          type: 'err',
          text: `Scan fehlgeschlagen (${res.status}): ${data?.error ?? res.statusText}`,
        });
      } else {
        const warnCount = data.warnings?.length ?? 0;
        const placedCount = data.ordersPlaced?.length ?? 0;
        const warnSuffix = warnCount > 0 ? ` · ${warnCount} Warnung(en): ${data.warnings?.[0]}` : '';
        setScanResult({
          type: warnCount > 0 && data.scannedSymbols === 0 ? 'err' : 'ok',
          text: `Scan abgeschlossen: ${data.scannedSymbols} Symbole geprüft · ${data.signalsFound} frische Dual-Sleeve Signale · ${placedCount} Order(s) platziert${warnSuffix}`,
        });
        await refreshAll({ force: true });
      }
    } catch (err) {
      setScanResult({
        type: 'err',
        text: `Scan Netzwerkfehler: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveConfig = async (patch: ApiConfigUpdateRequest): Promise<string | null> => {
    setBusyAction('config');
    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(patch),
      });
      if (res.status === 401) {
        setAuthenticated(false);
        return 'Owner-Sitzung abgelaufen (401) — bitte erneut per PIN/2FA entsperren.';
      }
      const data = await parseResponseJsonSafe<ApiConfigResponse>(res);
      if (!res.ok || !data?.ok) {
        return data?.error ?? `Speichern fehlgeschlagen (HTTP ${res.status})`;
      }
      await refreshAll({ force: true });
      return null;
    } catch {
      return 'Netzwerkfehler beim Speichern';
    } finally {
      setBusyAction(null);
    }
  };

  const mode = state?.config.executionMode ?? 'SHADOW';
  const bybitEnv = state?.config.bybitEnvironment ?? 'TESTNET';
  const activeRadarCount = radar?.activeCount ?? 0;
  const tabs: Array<{ id: TabId; label: string; icon: typeof Terminal; badge?: number }> = [
    { id: 'cockpit', label: 'Cockpit', icon: Terminal },
    { id: 'forensics', label: 'Signale', icon: Radar },
    {
      id: 'radar',
      label: 'Radar',
      icon: Crosshair,
      badge: activeRadarCount > 0 ? activeRadarCount : undefined,
    },
    { id: 'safety', label: 'Konsole', icon: Shield },
  ];

  return (
    <div className="flex min-h-screen flex-col bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 min-w-9 items-center justify-center rounded-lg bg-emerald-500/15 px-2 font-mono text-xs font-bold text-emerald-400 ring-1 ring-emerald-500/30 whitespace-nowrap">
              v8.0-LEAN
            </div>
            <h1 className="text-base font-bold tracking-tight text-slate-100">Apex</h1>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-full px-2.5 py-1 font-mono text-[11px] font-bold ring-1 ${
                bybitEnv === 'MAINNET'
                  ? 'bg-amber-500/20 text-amber-200 ring-amber-500/50'
                  : bybitEnv === 'DEMO'
                    ? 'bg-sky-500/15 text-sky-300 ring-sky-500/40'
                    : 'bg-slate-800 text-slate-300 ring-slate-700'
              }`}
            >
              BYBIT {bybitEnv}
            </span>

            <span
              className={`rounded-full px-3 py-1 font-mono text-xs font-bold ring-1 ${
                mode === 'AUTO_LIVE'
                  ? 'bg-rose-500/20 text-rose-300 ring-rose-500/50'
                  : 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/40'
              }`}
            >
              {mode}
            </span>

            {authenticated ? (
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-300 hover:border-slate-600"
              >
                <Unlock className="h-3.5 w-3.5 text-emerald-400" />
                <span>Owner</span>
                <LogOut className="h-3 w-3 text-slate-500" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setPinModalOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-500/20"
              >
                <Lock className="h-3.5 w-3.5" />
                <span>PIN Login</span>
              </button>
            )}
          </div>
        </div>

        {/* 4-Tab Bar (compact single-row on mobile) */}
        <nav
          aria-label="Hauptnavigation"
          className="mx-auto flex max-w-7xl flex-nowrap items-center justify-between gap-0.5 overflow-x-auto px-2 sm:justify-start sm:gap-1 sm:px-4"
        >
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex shrink-0 items-center justify-center gap-1 border-b-2 px-2 py-2 text-[11px] font-semibold whitespace-nowrap transition sm:gap-2 sm:px-3.5 sm:py-2.5 sm:text-xs ${
                  active
                    ? 'border-emerald-400 text-emerald-300'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <Icon className="h-3 w-3 shrink-0 sm:h-3.5 sm:w-3.5" />
                <span>{tab.label}</span>
                {tab.badge !== undefined && (
                  <span className="rounded-full bg-cyan-500/20 px-1 py-0.5 font-mono text-[9px] font-bold leading-none text-cyan-300 ring-1 ring-cyan-500/40 sm:px-1.5 sm:text-[10px]">
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </header>

      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-5">
        {backendOffline && (
          <div className="mb-4 rounded-xl border border-rose-500/40 bg-rose-950/40 px-4 py-2.5 text-xs text-rose-200">
            Warnung: Backend-API aktuell nicht erreichbar (letzter bekannter Zustand wird angezeigt).
          </div>
        )}
        {actionError && (
          <div className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-950/40 px-4 py-2.5 text-xs text-rose-200">
            <span>{actionError}</span>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="rounded border border-rose-500/40 px-2 py-0.5 text-[11px] hover:bg-rose-900/40"
            >
              Schließen
            </button>
          </div>
        )}
        {!authConfigured && (
          <div className="mb-4 rounded-xl border border-amber-500/40 bg-amber-950/30 px-4 py-2.5 text-xs text-amber-200">
            Hinweis: <code className="font-mono">OWNER_PIN</code> und{' '}
            <code className="font-mono">APEX_VAULT_SECRET</code> sind noch auf Platzhalter-Werten.
          </div>
        )}

        {activeTab === 'cockpit' && (
          <LiveCockpitTab
            state={state}
            k13fStatus={k13fStatus}
            authenticated={authenticated}
            onToggleKillSwitch={handleToggleKillSwitch}
            onOpenPinModal={() => setPinModalOpen(true)}
            busyAction={busyAction}
          />
        )}
        <Suspense
          fallback={
            <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-6 text-center font-mono text-xs text-slate-400">
              Lade Ansicht...
            </div>
          }
        >
          {activeTab === 'forensics' && (
            <ScannerForensicsTab
              breadth={state?.breadth ?? null}
              e1PitTop15Symbols={state?.e1PitTop15Symbols}
              signals={signals}
              rejectedSignals={rejectedSignals}
              positions={positions}
              attribution={attribution}
              lastScanAtMs={state?.lastScanAtMs ?? null}
              authenticated={authenticated}
              onTriggerScan={handleTriggerScan}
              onOpenPinModal={() => setPinModalOpen(true)}
              busyAction={busyAction}
              scanResult={scanResult}
              defaultTrailR={state?.config.trailR}
              defaultActivationR={state?.config.activationR}
            />
          )}
          {activeTab === 'radar' && (
            <PennantRadarTab
              radar={radar}
              referenceEquityUsd={state?.safety.currentEquityUsd ?? state?.config.shadowEquityUsd ?? 1000}
              authenticated={authenticated}
              onRefreshRadar={refreshRadar}
              onOpenPinModal={() => setPinModalOpen(true)}
            />
          )}
          {activeTab === 'safety' && (
            <SafetySettingsTab
              state={state}
              k13fStatus={k13fStatus}
              authenticated={authenticated}
              authConfigured={authConfigured}
              totpEnabled={totpEnabled}
              onSaveConfig={handleSaveConfig}
              onOpenPinModal={() => setPinModalOpen(true)}
              busyAction={busyAction}
            />
          )}
        </Suspense>
      </main>

      {/* Owner PIN + 2FA Native Modal Dialog (top-layer, focus-contained, native Esc & light-dismiss) */}
      <dialog
        ref={pinDialogRef}
        aria-labelledby="owner-pin-modal-title"
        {...({ closedby: 'any' } as Record<string, unknown>)}
        onClose={closePinModal}
        onPointerDown={(e) => {
          const dialog = pinDialogRef.current;
          if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
          const r = dialog.getBoundingClientRect();
          pinDialogPressedOutsideRef.current =
            e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
        }}
        onPointerUp={(e) => {
          const dialog = pinDialogRef.current;
          if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
          const r = dialog.getBoundingClientRect();
          const releasedOutside =
            e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
          if (pinDialogPressedOutsideRef.current && releasedOutside) {
            dialog.close();
          }
          pinDialogPressedOutsideRef.current = false;
        }}
        className="m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl border border-slate-800 bg-slate-900 p-0 text-slate-100 shadow-2xl"
      >
        <form onSubmit={(e) => void handleLogin(e)} className="p-5">
          <h1
            id="owner-pin-modal-title"
            className="flex items-center gap-2 text-sm font-bold text-slate-100"
          >
            <Lock className="h-4 w-4 text-emerald-400" />
            {totpEnabled ? 'Owner PIN + 2FA Login' : 'Owner PIN Authentifizierung'}
          </h1>
          <p className="mt-1 text-xs text-slate-400">
            Erforderlich für Scan, Modus-Wechsel (SHADOW/AUTO_LIVE), Risiko-% und Kill-Switch.
          </p>
          <input
            type="password"
            autoFocus
            value={pinInput}
            onChange={(e) => setPinInput(e.target.value)}
            placeholder="Owner PIN eingeben..."
            aria-label="Owner PIN"
            className="mt-4 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 focus:border-emerald-500 focus:outline-none"
          />
          {totpEnabled && (
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={totpInput}
              onChange={(e) => setTotpInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="6-stelliger Google Authenticator Code"
              aria-label="6-stelliger 2FA Code"
              className="mt-3 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-sm tracking-widest text-slate-100 focus:border-emerald-500 focus:outline-none"
            />
          )}
          {pinError && <p className="mt-2 text-xs text-rose-400">{pinError}</p>}
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={closePinModal}
              className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
            >
              Abbrechen
            </button>
            <button
              type="submit"
              disabled={busyAction === 'login' || !pinInput || (totpEnabled && totpInput.length < 6)}
              className="rounded-lg bg-emerald-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
            >
              {busyAction === 'login' ? 'Prüfe...' : 'Entsperren'}
            </button>
          </div>
        </form>
      </dialog>
      <footer className="border-t border-slate-800/80 bg-slate-950/70">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs text-slate-400">
          <span className="font-mono text-[11px] text-slate-500">Apex v8.0-LEAN</span>
          <label
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-[11px] font-semibold text-slate-200 hover:border-slate-500"
            title="UI-Theme auswählen"
          >
            <Palette className="h-3.5 w-3.5 text-emerald-400" />
            <span className="text-slate-400">Theme:</span>
            <select
              value={uiTheme}
              onChange={(e) => setUiTheme(e.target.value as UiTheme)}
              aria-label="UI Theme"
              className="cursor-pointer bg-transparent text-slate-200 focus:outline-none"
            >
              {UI_THEMES.map((t) => (
                <option key={t.id} value={t.id} className="bg-slate-900 text-slate-100">
                  {t.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </footer>
    </div>
  );
}
