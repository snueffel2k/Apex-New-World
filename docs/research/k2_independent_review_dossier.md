# Independent Audit Dossier — Apex v7.1 Dual-Sleeve (`K = 2`, `K2_E1_TOP15_LIQUIDITY`)

- **Repository:** `snueffel2k/Apex-New-World`
- **Branch:** `research/fallc-trial-k2-e1-top15` (Stand vor diesem Dossier: Commit `b1e05e4`)
- **Governance-Status:** `GATE_PROD_UNTOUCHED = ACTIVE` · Read-Only-Dokumentation · `0` Änderungen an Produktionscode, Strategieparametern oder `trial_register.json`
- **Datenfenster:** `2022-12-01` bis `2026-12-01` (`48` Monate / `1462` Kalendertage; Era-1/Era-2-Midpoint `2024-11-30T12:00:00.000Z`)
- **Manifest-Signatur (48M PIT):** `universe=92` Symbole, `months=49`, `schedule_hash=ae6f9302a3e8`, `specs=f3fd645527cf`
- **Zweck:** Rein faktenbasierte, neutrale Bestandsaufnahme von Architektur, Code-Verdrahtung, Trial-Register, Screening-Historie (`K_eff`), Artefakt-Inventar und offenen Prüfpunkten für ein unabhängiges externes Review.

---

## 1. System- & Code-Landkarte

### 1.1 Runtime-Konfiguration & Replay-Baseline

| Pfad | Zentrale Symbole | Funktionsbeschreibung & Defaults |
| :--- | :--- | :--- |
| `src/server/config/runtimeConfig.ts` | `DEFAULT_RUNTIME_CONFIG`, `loadRuntimeConfigFromEnv`, `clampE1MaxPitRank`, `resolveBybitEnvironment` | Zentrale Runtime-Konfiguration (fail-closed bei unbekanntem `BYBIT_ENV`). Produktions-Defaults: `executionMode: 'SHADOW'`, `entryOrderType: 'POST_ONLY'`, `chandelierMode: 'BYBIT_LASTPRICE_TICK'`, `riskPct: 0.75`, `s4bRiskPct: 0.75`, `breadthMode: 'ALL40_40PCT'`, `s4bEnabled: true`, `s4bAllowLong: true`, `e1MaxPitRank: 0`, `inverseVolEnabled: true`, `cppiMode: 'OFF'`, `e1AdverseFundingVetoBps: 2.0`, `s4bMaxSlPct: 4.5`, `rolling24hLossCapR: -4.0`, `maxEquityDdPct: 25.0`. |
| `src/shared/types.ts` | `RuntimeConfig` (Z. 251–256) | Typdefinition inkl. `s4bRiskPct`, `s4bAllowLong` und `e1MaxPitRank`. |

**Faktischer Abgleich Replay-Overrides (`P1_H1_H2_H3_700`) vs. `DEFAULT_RUNTIME_CONFIG`:**
Alle 48M-Benchmark-Skripte (`scripts/benchmark-fallc-ticket2.ts:292`, `scripts/benchmark-fallc-k1.ts:404`, `scripts/benchmark-fallc-k2.ts:430`, `scripts/audit-fallc-k2-native.ts:803`) setzen als Baseline-Overrides:
- `executionMode: 'AUTO_LIVE'`, `breadthMode: 'ALL40_40PCT'`, `entryOrderType: 'POST_ONLY'`, `chandelierMode: 'BAR_1H_MARK'`, `riskPct: 0.5`, `inverseVolEnabled: false`, `cppiMode: 'OFF'`, `maxSameDir: 3`, `maxEquityDdPct: 25.0` (bzw. `999`/`100` bei `--no-killswitch`), `e1AdverseFundingVetoBps: 2.0`, `s4bMaxSlPct: 4.5`, Start-Equity `$700`.
- **Beobachteter Parameter-Zustand bei `s4bRiskPct`:** Keines der vier Skripte überschreibt `s4bRiskPct`. Da `src/server/execution/executionEngineV7.ts:1710` `const baseRiskPct = sleeve === 'S4B_XSEC' ? config.s4bRiskPct : config.riskPct;` verwendet, läuft `E1_PURE` in allen `K=0`/`K=1`/`K=2`-Replays mit **`0.50%`** (`~$3.50` initiales Risiko bei `$700`) und `S4B_XSEC` mit dem Default **`0.75%`** (`~$5.25` initiales Risiko bei `$700`, verifiziert an den ersten Trades in `artifacts/fallc_k2_trades_c1_vip0.json`: `E1_PURE riskUsd = $3.498`, `S4B_SHORT riskUsd = $5.2586`).

### 1.2 Signal-, Execution- & Safety-Engine

| Pfad | Zentrale Symbole | Funktionsbeschreibung |
| :--- | :--- | :--- |
| `src/server/quant/pureSensorV7.ts` | `scanPureSensorV7`, `buildCausalHtfTrendLookup`, `isLondonSweepWindowUtc`, `computeSwing16Sl` | `E1_PURE` 1h-Sensor: 4h-SuperTrend (`factor=2.5`, `atrPeriod=10`) + 4h-ADX (`>= 20.0`), WT1-Schwelle (`24.0`), London-Sweep-Zeitfilter, Swing-16-SL, streng geschlossene Kerzen (Zero Lookahead). |
| `src/server/quant/xsecLeaderSensor.ts` | `scanXsecLeaderV7`, `S4B_DEFAULT_*` | `S4B_XSEC` 00:00-UTC Cross-Sectional-Leader (`24h/72h/168h` vol-normiert, `topN=2`, `minQuorum=32`, Breadth-Gates `longMin=0.45` / `shortMax=0.55`, `maxSlPct=4.5%`). Respektiert `allowLong` (`config.s4bAllowLong`). |
| `src/server/quant/breadthEngine.ts` | Market Breadth (`ALL40_40PCT`), Inverse-Vol | 20d Market Breadth (`EMA 480`), kausale Volatilitäts-Skalierung (im `P1_H1_H2_H3_700`-Replay via `inverseVolEnabled: false` deaktiviert). |
| `src/server/quant/indicators.ts` | Technische Indikatoren | ATR, EMA, SuperTrend, ADX, WaveTrend für Sensoren. |
| `src/server/execution/executionEngineV7.ts` | `runHourlyScanCycle`, `runHourlyScanCycleInner` | Orchestriert stündliche Scans (`E1_PURE` + `S4B_XSEC`), BBO-Maker-Clamp (`POST_ONLY`), Limit-TTL (`45m` E1 / `120m` S4B), Chandelier-Trail (`activationR/trailR`: `0.4R / 1.4R` E1, `0.6R / 1.6R` S4B), Time-Stop (`140h` E1 / `120h` S4B), Slot- & Direktionslimits (`maxOpenSlots=5`, `maxSameDir=3`, `E1: 3/2`, `S4B: 2/2`, Cross-Sleeve Symbol-Lock). |
| `src/server/execution/reconcilerWatchdog.ts` | Reconciler & Watchdog | Hardware-SL-Verifikation, Chandelier-Self-Heal, `closed-pnl`-Accounting, Partial-Fill-Cleanup, Intrabar-Drawdown-Überwachung. |
| `src/server/execution/safetyKernel.ts` | `computeOneShotSizing`, `floorToStep`, `computeZeroLiqLeverage`, `assertNeverWidenSl`, `evaluateSafe04`, `evaluateAdverseFundingVeto`, `checkForeignBotCollision`, `SymbolOrderMutex` | Fail-closed Sicherheitskern: 1-Shot-Sizing, Zero-Liq-Leverage (max `10x`), striktes Verbot der SL-Weitung (`INV-02` / `INV_04`), `SAFE-04` (`rolling24hLossCapR = -4.0R` & `maxEquityDdPct = 25.0%` Kill-Switch), `GUARD-2` Adverse-Funding-Veto (`>= +2.0 bps` für `E1_PURE`), Foreign-Bot-Kollisionsschutz. |
| `src/server/verification/bybitV5DigitalTwin.ts` | `BybitV5DigitalTwin`, `delistSymbol`, `setFundingRate` | Deterministischer Bybit-V5-Digital-Twin für Replay: Order-Matching, `POST_ONLY`-Queue-Cross (`2 bps`), Hardware-SL/Chandelier, dynamische Funding-Intervalle, natives Contract-Delisting (`delistingSlippageBps = 50`, `delistingFeeRate = 0.0005`), `minNotionalUsd = 5.5`. |
| `src/server/verification/fullStackReplay.ts` | `runFullStackReplay` | Verbindet `ExecutionEngineV7`, `ReconcilerWatchdog`, `BybitV5DigitalTwin`, `SqliteStoreV7` und `InvariantOracle` zu einem bit-identischen Full-Stack-Replay. |
| `src/server/verification/invariantOracle.ts` | Formales Orakel `INV_01`..`INV_10` | Prüft u. a. Naked Positions (`INV_01`), Foreign-Bot-Lock (`INV_02`), Slot-/Direction-Overflow (`INV_03`), SL-Weitung (`INV_04`), PnL-Conservation (`INV_08`), Env-Isolation (`INV_09`). |

### 1.3 PIT-Universum & Research-Datenbank

| Pfad | Zentrale Symbole | Funktionsbeschreibung |
| :--- | :--- | :--- |
| `src/server/research/researchPitStore.ts` | `ResearchPitStore`, `DEFAULT_RESEARCH_PIT_DB_PATH` (`data/research_pit_48m.sqlite`), `deriveCausalFundingIntervalMin` | SQLite-Speicher für 48M Point-in-Time-Klines (1h/4h), historische Funding-Raten, Funding-Intervalle, Instrument-Specs, Delisting-Zeitstempel (`deliveryTime`) und OI-Coverage. |
| `src/server/research/pitUniverse.ts` | `buildCausalPitUniverse`, `buildMonthlyPitUniverseSchedule`, `resolvePitUniverseForTs`, `resolvePitRankMapForTs`, `buildVersionedManifest`, `NON_CRYPTO_TAXONOMY_RE` | Kausale monatliche PIT-Universums-Konstruktion (inkl. Ausschluss von TradFi/Non-Crypto-Perps), monatlicher Liquiditäts-Rang (`1..N`) je Symbol für `e1MaxPitRank`, versionierter Manifest-Hash (`schedule_hash`, `specs`). |
| `src/server/research/bybitPublicPitClient.ts` | Public-API-Client | Read-only Downloader für historische Bybit-V5-Klines, Funding-Historie, Instrument-Specs und OI. |
| `scripts/backfill-pit-48m.ts` | 48M-Backfill-CLI | 2-stufiger kausaler Backfill in `data/research_pit_48m.sqlite`. |

### 1.4 Kosten- & Funding-Modell

| Pfad | Zentrale Symbole | Funktionsbeschreibung |
| :--- | :--- | :--- |
| `src/server/research/costModel.ts` | `COST_PRESETS`, `classifySymbolCostTier`, `getRoundTripCostBps`, `createTwinFeeRateResolver`, `decomposePosition4WayR`, `assertFourWayRConservation` | 4 Kosten-Presets (Option A: bei den VIP-0-Presets werden `50%` der symbol-tier-abhängigen Round-Trip-bps nativ pro Leg im Twin gebucht, mit `spreadBps=0`, `marketSlippageBps=0`, `exitStopSlippageBps=0`, `postOnlyQueueCrossBps=2`, kein Post-Hoc-Double-Counting) sowie 4-Wege-R-Zerlegung (`gross_price_R + fee_slippage_R + funding_R = net_true_R`, Toleranz `1e-9`). |

**Implementierte Kosten-Presets (`COST_PRESETS`):**
- `PHASE1A_0BP_PARITY`: Maker `2.0 bps`, Taker `5.5 bps`, Market-Slip `5 bps`, Stop-Slip `4 bps`, Spread `2 bps`, Post-Only-Cross `2 bps` (kein Tier-Resolver).
- `C1_VIP0_BASE`: All-in Round-Trip nativ im Twin — `BTC`: `12.5 bps`, `ETH/SOL`: `15.0 bps`, `ALT_TOP15_45`: `24.0 bps`.
- `C1_VIP0_STRESS`: All-in Round-Trip nativ im Twin — `BTC`: `15.0 bps`, `ETH/SOL`: `20.0 bps`, `ALT_TOP15_45`: `30.0 bps`.
- `C2_POST_CASCADE`: All-in Round-Trip nativ im Twin — `BTC`: `16.0 bps`, `ETH/SOL`: `22.0 bps`, `ALT_TOP15_45`: `40.0 bps`.

### 1.5 Statistik- & Gate-Engine

| Pfad | Zentrale Symbole | Funktionsbeschreibung |
| :--- | :--- | :--- |
| `src/server/research/statsV2.ts` | `buildDailyNetSeries`, `computeNeweyWestHacT`, `computePsrDsr`, `runBlockBootstrapMeanR`, `computeEventClusteredStats`, `computeDailyCorrelationMatrix`, `evaluateMainnetGatesG1ToG5` | Tägliche Net-R-Reihe, Newey-West HAC `t` (lag `7`), annualisierter Sharpe, PSR & DSR (mit `multiple_testing_K`), Block-Bootstrap für Mean-R (`10000x`, `b=3`), 48h-Event-Clustered `t` (`G`, `N_eff`), Sleeve-Korrelationen und Gate-Auswertung `G1`–`G5`. |
| `scripts/audit-fallc-k2-native.ts` | 1Y Moving-Block-Bootstrap für `G5` | Hinweis: `statsV2.ts` enthält keine eigene 1Y-Equity-Monte-Carlo-Funktion (`G5` steht dort auf `PENDING_LOCAL_MC`, wenn `mc1yProbDd25Pct: null`). Die native `G5`-Auswertung (zirkulärer Moving-Block-Bootstrap, `mulberry32`, Seed `42`, `10000` Pfade, Horizont `365` Tage, `b = 3, 5, 10`, Primärblock `b = 5`) ist in `scripts/audit-fallc-k2-native.ts` implementiert. |

**Definition der 5 Mainnet-Gates (`evaluateMainnetGatesG1ToG5`, `src/server/research/statsV2.ts:627-653`):**
- `G1_SIGNIFICANCE`: `sharpeAnnualized >= 0.80` **und** `psrVsZeroPct >= 95.0%` **und** `hacT >= 2.0`.
- `G2_REGIME_24M`: `era1Pf >= 1.15` **und** `era2Pf >= 1.15`.
- `G3_DUAL_SLEEVE`: `e1Pf >= 1.10` **und** `s4bPf >= 1.10`.
- `G4_MARGIN`: `avgNetTrueR >= 0.12`.
- `G5_TAIL_RISK_1Y`: `mc1yProbDd25Pct <= 15.0%`.

### 1.6 Live-/Paper-Scanner-Pfad & expliziter Verdrahtungs-Check (`s4bAllowLong`, `e1MaxPitRank`)

| Flag / Env-Variable | Default (`runtimeConfig.ts`) | Replay-Pfad (`fullStackReplay.ts`) | Live-/Paper-Pfad (`server.ts`, `apiRoutes.ts`, `executionEngineV7.ts`) |
| :--- | :--- | :--- | :--- |
| `s4bAllowLong` (`S4B_ALLOW_LONG`) | `true` (`Z. 23, 188`) | **Verdrahtet.** Wird über `config.s4bAllowLong` an `executionEngineV7.ts:1134` -> `scanXsecLeaderV7({ allowLong })` durchgereicht (`tests/k1S4bAllowLong.test.ts`). | **Verdrahtet.** Da `executionEngineV7.ts:1134` direkt `config.s4bAllowLong ?? true` liest, wirkt `S4B_ALLOW_LONG=false` identisch im Live-/Paper-Scanner (`server.ts:273, 283` und `apiRoutes.ts:751`). |
| `e1MaxPitRank` (`E1_MAX_PIT_RANK`) | `0` (`Z. 24, 189`) | **Verdrahtet (fail-closed).** `fullStackReplay.ts:319-321` wirft einen Fehler, wenn `e1MaxPitRank > 0` ohne `pitRankResolver` konfiguriert ist; `fullStackReplay.ts:609-621` übergibt `pitRankBySymbol` an `engine.runHourlyScanCycle(...)` (`tests/k2E1MaxPitRank.test.ts`). | **NICHT verdrahtet (stummer No-Op).** `executionEngineV7.ts:1086` filtert nur `if (e1MaxPitRank > 0 && pitRankBySymbol)`. Weder `server.ts:273, 283` (`engine.runHourlyScanCycle()`) noch `src/server/routes/apiRoutes.ts:751` (`deps.engine.runHourlyScanCycle({ executeEntries })`) übergeben `pitRankBySymbol`. Ein gesetztes `E1_MAX_PIT_RANK=15` hat im Live-/Paper-Betrieb derzeit keine Wirkung und löst dort keinen Fehler aus. |

---

## 2. Vollständige Trial- & Screening-Historie (Anti-Bias-Transparenz)

### 2.1 Referenz `docs/research/trial_register.json`

Das aktive Register liegt unter `docs/research/trial_register.json` (`schemaVersion: 1`, `K: 2`, `updated_at: "2026-12-21T13:00:00Z"`, `baseline_ref: "artifacts/trial_register.json"`):

| `k_index` | `trial_id` | `sleeve` | `created_at` | `parameter_delta` | `status` im JSON | `metrics` / `dsr` im JSON |
| ---: | :--- | :--- | :--- | :--- | :--- | :--- |
| `0` | `K0_BASELINE_P1_H1_H2_H3_700` | `PORTFOLIO_DUAL_SLEEVE` | `2026-12-18T00:00:00Z` | `{}` | `BASELINE` | Verweis auf `docs/research/fallc_ticket2_briefing.md` + `s4b_long_note` / `s4b_short_note` (`dsr: null`) |
| `1` | `K1_S4B_SHORT_ONLY` | `S4B_XSEC` | `2026-12-21T09:52:00Z` | `{ "s4bAllowLong": false }` | `REGISTERED` | `{}` / `null` *(Benchmarkergebnisse liegen in `fallc_trial_k1_report.{md,json}`, noch nicht zurückgeschrieben)* |
| `2` | `K2_E1_TOP15_LIQUIDITY` | `E1_PURE` | `2026-12-21T13:00:00Z` | `{ "s4bAllowLong": false, "e1MaxPitRank": 15 }` | `REGISTERED` | `{}` / `null` *(Benchmarkergebnisse liegen in `fallc_trial_k2_report.{md,json}` & `fallc_k2_native_audit.{md,json}`)* |

*(Hinweis: `artifacts/trial_register.json` ist der ursprüngliche leere `K=0`-Stub vom `2026-12-18T00:00:00Z` mit `trials: []`.)*

### 2.2 Kompakte Vergleichstabelle: `K = 0` (mit/ohne KS), `K = 1`, `K = 2` über alle 4 Presets

| Trial / Lauf | SAFE-04 KS | Preset | Trades (`n`) | Final Eq (`$`) | Max DD (`%`) | Gross R | Fee/Slip R | Funding R | Net True R | Avg Net R | PF | KS ausgelöst? |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `K=0` (Ticket-2 Baseline) | Aktiv (`25%`) | `PHASE1A_0BP_PARITY` | `283` | `652.9463` | n. a. | `-3.5680` | `-12.4919` | `-0.0373` | `-16.0971` | `-0.0569` | `0.8985` | Ja *(Stop in Era 1)* |
| `K=0` (Ticket-2 Baseline) | Aktiv (`25%`) | `C1_VIP0_BASE` | `225` | `627.2702` | n. a. | `-0.2835` | `-20.2392` | `-0.1404` | `-20.6631` | `-0.0918` | `0.8386` | Ja *(Era 2 `n=0`)* |
| `K=0` (48M Diag, `--no-killswitch`) | Aus (`100%`) | `C1_VIP0_BASE` | `1626` | `790.4586` | n. a. | `166.7668` | `-124.2246` | `-2.4927` | `40.0495` | `0.0246` | `1.0471` | Deaktiviert |
| `K=1` (`K1_S4B_SHORT_ONLY`) | Aktiv (`25%`) | `PHASE1A_0BP_PARITY` | `1372` | `1693.8662` | `16.3180` | `202.8397` | `-53.4528` | `-0.8001` | `148.5867` | `0.1083` | `1.2255` | Nein |
| `K=1` (`K1_S4B_SHORT_ONLY`) | Aktiv (`25%`) | `C1_VIP0_BASE` | `1375` | `1184.3593` | `20.1015` | `198.6454` | `-105.9593` | `-0.8373` | `91.8488` | `0.0668` | `1.1325` | Nein |
| `K=1` (`K1_S4B_SHORT_ONLY`) | Aktiv (`25%`) | `C1_VIP0_STRESS` | `1374` | `1010.9887` | `23.2515` | `198.3109` | `-132.5208` | `-0.8598` | `64.9303` | `0.0473` | `1.0917` | Nein |
| `K=1` (`K1_S4B_SHORT_ONLY`) | Aktiv (`25%`) | `C2_POST_CASCADE` | `834` | `628.2590` | `25.5628` | `91.1062` | `-106.0951` | `0.8754` | `-14.1136` | `-0.0169` | `0.9686` | **Ja** (`2025-06-04`, Trade `#832`, DD `25.05%`) |
| `K=2` (`K2_E1_TOP15_LIQUIDITY`) | Aktiv (`25%`) | `PHASE1A_0BP_PARITY` | `1152` | `1878.8953` | `17.2020` | `218.7071` | `-47.3089` | `-1.3918` | `170.0064` | `0.1476` | `1.3047` | Nein |
| `K=2` (`K2_E1_TOP15_LIQUIDITY`) | Aktiv (`25%`) | `C1_VIP0_BASE` | `1152` | `1387.4825` | `18.3615` | `218.3168` | `-91.1116` | `-1.3827` | `125.8225` | `0.1092` | `1.2149` | Nein |
| `K=2` (`K2_E1_TOP15_LIQUIDITY`) | Aktiv (`25%`) | `C1_VIP0_STRESS` | `1152` | `1182.9113` | `18.9180` | `218.3983` | `-114.1445` | `-1.3822` | `102.8717` | `0.0893` | `1.1715` | Nein |
| `K=2` (`K2_E1_TOP15_LIQUIDITY`) | Aktiv (`25%`) | `C2_POST_CASCADE` | `1151` | `936.4147` | `21.1996` | `216.9917` | `-149.1158` | `-1.3889` | `66.4870` | `0.0578` | `1.1068` | Nein |

*(Quellen: `docs/research/fallc_ticket2_briefing.md`, `docs/research/fallc_baseline_diag_48m_noks.md`, `docs/research/fallc_trial_k1_report.md`, `docs/research/fallc_trial_k2_report.md`, `docs/research/fallc_k2_native_audit.md`. Für `K=0` wurden im Ticket-2-Briefing nur `PHASE1A_0BP_PARITY` und `C1_VIP0_BASE` ausgewiesen.)*

### 2.3 V2-Statistik & `G1`–`G5`-Scorecard (`C1_VIP0_BASE`, plus `G5` unter `C2_POST_CASCADE`)

| Metrik / Gate | `K = 0` (mit KS, `C1`) | `K = 1` (`C1`) | `K = 2` (`C1`) | `K = 2` (`C2`, natives Audit) |
| :--- | :--- | :--- | :--- | :--- |
| Era 1 (`n` / PF) | `225` / `0.8386` | `681` / `1.0659` | `570` / `1.1461` | — |
| Era 2 (`n` / PF) | `0` / `0.0000` | `694` / `1.1993` | `582` / `1.2850` | — |
| `E1_PURE` (`n` / Net R / PF) | `93` / `-27.7399` / `0.5270` | `711` / `24.5520` / `1.070`* | `448` / `57.4914` / `1.27` | — |
| `S4B_SHORT` (`n` / Net R / PF) | `132` / `7.0768` / `1.1020` | `664` / `67.2967` / `1.1930` | `704` / `68.3311` / `1.1832` | — |
| Newey-West HAC `t` (lag `7`, `T=1462`) | `-0.4317` | `1.4053` | `1.7812` | — |
| Sharpe (ann.) | `-0.2527` | `0.7522` | `0.9552` | — |
| PSR vs. 0 | `31.67%` | `94.45%` | `98.04%` | — |
| DSR (bei nominellem `K`) | `0.3167` (`K=0`) | `0.9445` (`K=1`) | `0.9333` (`K=2`) | — |
| Block-Bootstrap Mean-R (`10000x`, `b=3`) | `-0.0904` `[-0.3113, 0.1586]` | `0.0671` `[-0.0201, 0.1577]` | `0.1087` `[0.0082, 0.2121]` | — |
| Event-Clustered 48h (`G` / `N_eff` / `t_cluster`) | `63` / `55.2072` / `-0.7307` | `451` / `380.1780` / `1.3840` | `409` / `343.8093` / `1.9608` | — |
| Daily Corr vs. `E1_PURE` / `S4B_SHORT` | `0.731829` / `0.671970` | `0.710761` / `0.803343` | `0.667124` / `0.852250` | — |
| **`G1`** (`Sharpe>=0.80`, `PSR>=95%`, `HAC t>=2.0`) | **`FAIL`** | **`FAIL`** | **`FAIL`** (`t=1.7812 < 2.0`) | — |
| **`G2`** (beide 24M-Eras `PF >= 1.15`) | **`FAIL`** | **`FAIL`** | **`FAIL`** (`Era1 PF=1.1461 < 1.15`) | — |
| **`G3`** (`E1` & `S4B` `PF >= 1.10`) | **`FAIL`** | **`FAIL`** | **`PASS`** (`E1 1.27`, `S4B 1.1832`) | — |
| **`G4`** (`Avg Net R >= 0.12`) | **`FAIL`** | **`FAIL`** | **`FAIL`** (`0.1092 < 0.12`) | — |
| **`G5`** (`1Y MC P(DD>=25%) <= 15.0%`, primär `b=5`) | `PENDING_LOCAL_MC` | `PENDING_LOCAL_MC` | **`PASS`** (`6.72%`; `b=3: 6.45%`, `b=10: 7.15%`; Intrabar-skaliert `1.0190x`: `7.56%`) | **`FAIL`** (`16.00%`; `b=3: 15.44%`, `b=10: 15.91%`; Intrabar-skaliert `1.0208x`: `17.34%`) |
| **Gesamt-Score (`G1`–`G5`)** | **`0/4`** (`G5` offen) | **`0/4`** (`G5` offen) | **`2/5 PASS`** (`G3`, `G5`) | `G5 = FAIL` |

*\*`K=1 E1_PURE`: `E1_LONG` (`n=374`, `Net R=17.0558`, `PF=1.0918`) + `E1_SHORT` (`n=337`, `Net R=7.4962`, `PF=1.0473`).*

### 2.4 Paritäts-, Guard- & Conservation-Checks

| Trial | 2x `PHASE1A` Bit-Parity | `OracleViolations` | `Max4WayErr` (`< 1e-9`) | `WalletDbDrift` | `S4B_LONG` Count | `E1` Rank `> 15` / Unranked | Natives Audit Paritäts-Delta (`C1` & `C2`) |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| `K = 0` (Ticket-2) | `PASS` (`tradeDiffs=0`, `eqDrift=$0.000000`) | `0` | `2.8e-14` | `$0.0002` / `$0.0000` | n. a. (aktiv) | n. a. | — |
| `K = 1` | `PASS` (`diffs=0`, `eqDrift=$0.000000`) | `0` | `2.84e-13` | `$0.0004` | `0` (`PASS`) | n. a. | — |
| `K = 2` | `PASS` (`diffs=0`, `eqDrift=$0.000000`) | `0` | `3.98e-13` | `$0.0005` | `0` (`PASS`) | `0` / `0` (`PASS`) | `Δn=0`, `ΔNetR=0.0000`, `ΔFinalEq=$0.0000`, `ΔMaxDD%=0.0000` |

### 2.5 Explizites Screening-Log (`K_eff`-Transparenz)

Die ausgewiesene DSR (`0.9333`) nutzt den nominellen Register-Zähler **`K = 2`**. Auf demselben 48M-Datensatz (`2022-12-01` bis `2026-12-01`) wurden jedoch folgende zusätzliche Dimensionen read-only inspiziert, ohne in `K` überführt zu werden (relevant für die Einschätzung der effektiven Versuchsanzahl `K_eff` bei der DSR-/Selection-Bias-Bewertung):

1. **5 Diagnose-Vektoren mit 12 Haupt-Sub-Tabellen (+ `3a-alt` & `3b` = 14 Sub-Sektionen, jeweils mit `Gesamt` / `E1_PURE` / `S4B_SHORT`)** — ausgeführt auf `K=0` no-KS (`n=1626`) sowie zusätzlich getrennt auf Era 1 (`n=660`) und Era 2 (`n=674`) ohne `S4B_LONG`:
   - *Vektor 1 (Pre-Entry-Extension):* `1a` 4h, `1b` 12h, `1c` 24h.
   - *Vektor 2 (BTC-Regime & Volatilität am Entry):* `2a` BTC-Trend (`EMA200` 1h), `2b` BTC 24h-Return (`Dump < -2%`, `Flat`, `Pump > +2%`), `2c` BTC-Volatilitätsregime (`ATR(14,1h)/Close`, 30d-Perzentil).
   - *Vektor 3 (Slot-Stacking & Korrelation):* `3a` Concurrent-Slot-Rank (gleiche Richtung), `3a-alt` Concurrent-Slot-Rank (alle Positionen), `3b` Cluster-Stops (`<= 60 min`).
   - *Vektor 4 (Liquidität & Coin-Volatilität):* `4a` Monatlicher PIT-Volumenrang (`Rank 1-5`, `6-10`, `11-15`, `16-25`, `26-40`, `>40` — Ursprung der `K=2`-Hypothese), `4b` Coin-`ATR(14,1h)/Close %`.
   - *Vektor 5 (Richtung, Sessions & Wochentag/Wochenende):* `5a` Richtung (`LONG`/`SHORT` — Ursprung der `K=1`-Hypothese), `5b` UTC-Session (`Asia 00–08`, `EU 08–14`, `US 14–21`, `Late 21–00`), `5c` Wochentag vs. Wochenende (`Mon–Fri` vs. `Sat–Sun`).
   - *Quellen:* `docs/research/fallc_baseline_vectors_48m_noks.md`, `docs/research/fallc_k1_vectors_era1.md`, `docs/research/fallc_k1_vectors_era2.md` (Skript: `scripts/diagnose-fallc-vectors.ts` auf Branch `origin/research/fallc-baseline-diagnostics`).
2. **Wochentags-Dimension (7 Wochentage / Wochenende):**
   - Im committeten Vektor-Report aggregiert als `5c` (`Mon–Fri` vs. `Sat–Sun`); zusätzlich wurden im Rahmen der Vor-Diagnostik einzelne Wochentags-Muster inspiziert, aber nicht in `K` aufgenommen.
3. **SL-Distanz-Buckets & SL-/Exit-Physik (Baseline & natives `K=2`):**
   - 4 SL-Distanz-Buckets (`<1.5%`, `1.5–2.5%`, `2.5–3.5%`, `>3.5%`), 5 Forward-Drift-Horizonte (`+4h`, `+12h`, `+24h`, `+48h`, `+72h`), 15 Post-SL-Counterfactual-/MAE-Metriken (`72h`), Exit-Capture (`MFE`), Cost-Tier- und Exit-Reason-Zerlegungen auf `K=0` (`docs/research/fallc_baseline_diagnostics.md`, `docs/research/fallc_baseline_diag_48m_noks.md`).
   - 4 ungedeckelte SL-Distanz-Buckets (`<=2.5%`, `2.5–3.5%`, `3.5–4.5%`, `>4.5%`), 3 PIT-Sub-Buckets (`Rank 1-5`, `6-10`, `11-15`) und 4 Coin-ATR-Buckets (`<0.8%`, `0.8-1.5%`, `1.5-2.5%`, `>2.5%`) auf nativem `K=2` `E1_PURE` (`docs/research/fallc_k2_native_audit.md`, Sektion 4).
4. **6 Breakeven-(BE)-Exit-Rasterpunkte (Counterfactual auf gefiltertem `K=0`-Proxy, `n=894`):**
   - Raster `BE_0.8R`, `BE_1.0R`, `BE_1.2R` × `SL+0.0R`, `SL+0.1R` (gesamt, Era 1 vs. Era 2, `E1_PURE` vs. `S4B_SHORT`).
   - Ergebnis: `0/6` Punkte in beiden Eras positiv (`Median ΔR = -15.40`, Range `[-28.26, -3.51]`), verworfen (`K` unverändert `2`).
   - *Quelle:* `docs/research/k2_exit_be_counterfactual.md` (Skript: `scripts/diagnose-k2-exit-and-g5.ts`).
5. **Zeitliche & Cross-Sectional-Splits (Era 1 / Era 2, Halbjahre, Symbol-Konzentration):**
   - Era-1/Era-2-Splits (`2024-11-30`) in allen Diagnostik- und Trial-Reports; 9 Halbjahre (`2022-H2` bis `2026-H2`, inkl. `ex Best-Halfyear 2026-H1`) sowie Symbol-Konzentration (`exTop1`, `exTop3`, `exTop5`, Top-10 Gewinner / Flop-5 Verlierer) in `docs/research/fallc_baseline_diag_48m_noks.md` und `docs/research/fallc_k2_native_audit.md` (Sektion 3).

---

## 3. Inventar aller vorhandenen Artefakte & Dumps

### 3.1 Research-Reports & Register in `docs/research/` (Branch `research/fallc-trial-k2-e1-top15`)

| Pfad | Größe (Bytes) | Inhalt / Rolle |
| :--- | ---: | :--- |
| `docs/research/trial_register.json` | `2672` | Offizielles Trial-Register (`K=0..2`, `schemaVersion=1`). |
| `docs/research/fallc_ticket2_briefing.md` | `1755` | `K=0` Truth-Engine-Baseline (`PHASE1A_0BP_PARITY` & `C1_VIP0_BASE`, SAFE-04 aktiv). |
| `docs/research/fallc_baseline_diagnostics.md` | `4238` | `K=0` Baseline-Diagnostik (`C1_VIP0_BASE`, SAFE-04 aktiv, `n=225`). |
| `docs/research/fallc_baseline_diag_48m_noks.md` | `9967` | `K=0` 48M-Diagnostik ohne Kill-Switch (`C1_VIP0_BASE`, `n=1626`, Halbjahre, Forward-Drift, SL-Physik, SL-Buckets). |
| `docs/research/fallc_baseline_vectors_48m_noks.md` | `17212` | 5-Vektor-Screening (14 Sub-Sektionen) auf `K=0` no-KS (`n=1626`). |
| `docs/research/fallc_k1_vectors_era1.md` | `17049` | 5-Vektor-Screening auf Era 1 (`2022-12-01`..`2024-11-28`, `n=660`, ohne `S4B_LONG`). |
| `docs/research/fallc_k1_vectors_era2.md` | `17006` | 5-Vektor-Screening auf Era 2 (`2024-11-30`..`2026-12-01`, `n=674`, ohne `S4B_LONG`). |
| `docs/research/fallc_trial_k1_report.md` | `3546` | `K=1` (`K1_S4B_SHORT_ONLY`) Vollreport über alle 4 Presets (identische Kopie in `artifacts/`). |
| `docs/research/fallc_trial_k1_report.json` | `3408` | Maschinenlesbarer `K=1`-Report (identische Kopie in `artifacts/`). |
| `docs/research/fallc_trial_k2_report.md` | `3560` | `K=2` (`K2_E1_TOP15_LIQUIDITY`) Vollreport über alle 4 Presets (identische Kopie in `artifacts/`). |
| `docs/research/fallc_trial_k2_report.json` | `3287` | Maschinenlesbarer `K=2`-Report (identische Kopie in `artifacts/`). |
| `docs/research/k2_exit_be_counterfactual.md` | `5657` | 6-Punkt-BE-Exit-Counterfactual & `G5`-Proxy auf gefiltertem `K=0`-Dump (`n=894`). |
| `docs/research/fallc_k2_native_audit.md` | `14890` | Natives `K=2`-Akzeptanz-Audit: Parität, offizielles `G5` (`b=3,5,10`, `C1` & `C2`), Halbjahre, Symbol-Konzentration, `E1` Deep-Dive (identische Kopie in `artifacts/`). |
| `docs/research/fallc_k2_native_audit.json` | `35518` | Maschinenlesbares natives `K=2`-Audit (identische Kopie in `artifacts/`). |
| `docs/research/2026-12-13-phase0a-briefing.md` | `8554` | Vorgeschichte: Phase 0A Briefing. |
| `docs/research/2026-12-13-phase0a-review.md` | `27493` | Vorgeschichte: Phase 0A Review. |
| `docs/research/2026-12-13-phase0b-briefing.md` | `14114` | Vorgeschichte: Phase 0B Briefing. |
| `docs/research/2026-12-14-phase0b-extended-briefing.md` | `16507` | Vorgeschichte: Phase 0B-Extended 48M PIT Survivorship Briefing. |
| `docs/research/2026-12-14-phase0b-extended-review.md` | `15993` | Vorgeschichte: Phase 0B-Extended Review. |
| `docs/research/2026-12-14-phase0c-briefing.md` | `17765` | Vorgeschichte: Phase 0C Null-DSR-Diagnose (`G1`–`G5`-Scorecard). |
| `docs/research/2026-12-14-phase0c-review.md` | `19115` | Vorgeschichte: Phase 0C Review (`H1`–`H3`). |
| `docs/research/2026-12-15-phase1a-briefing.md` | `21050` | Vorgeschichte: Phase 1A Briefing. |

### 3.2 Native `K = 2`-Dumps & Artefakte in `artifacts/`

| Pfad | Größe (Bytes) | Struktur / Inhalt |
| :--- | ---: | :--- |
| `artifacts/fallc_k2_trades_c1_vip0.json` | `696198` | `{ meta, trades }` — `1152` native `K=2`-Trades unter `C1_VIP0_BASE` (`225` LONG, `927` SHORT = `80.47%` Short; inkl. `pitRank`, `slDistPct`, `coinAtrPct`, 4-Wege-R, `riskUsd`, `rawCloseReason`). |
| `artifacts/fallc_k2_trades_c2_cascade.json` | `695526` | `{ meta, trades }` — `1151` native `K=2`-Trades unter `C2_POST_CASCADE` (`225` LONG, `926` SHORT = `80.45%` Short). |
| `artifacts/fallc_k2_daily_c1_vip0.json` | `220905` | `1462` Tages-Equity-Einträge (`C1_VIP0_BASE`, `intrabarMaxDdPct=18.3615%`, `dailyCloseMaxDdPct=18.0191%`, `intrabarRatio=1.0190`). |
| `artifacts/fallc_k2_daily_c2_cascade.json` | `221134` | `1462` Tages-Equity-Einträge (`C2_POST_CASCADE`, `intrabarMaxDdPct=21.1996%`, `dailyCloseMaxDdPct=20.7679%`, `intrabarRatio=1.0208`). |
| `artifacts/fallc_k2_native_audit.md` | `14890` | Identische Kopie von `docs/research/fallc_k2_native_audit.md`. |
| `artifacts/fallc_k2_native_audit.json` | `35518` | Identische Kopie von `docs/research/fallc_k2_native_audit.json`. |
| `artifacts/fallc_trial_k1_report.md` | `3546` | Identische Kopie von `docs/research/fallc_trial_k1_report.md`. |
| `artifacts/fallc_trial_k1_report.json` | `3408` | Identische Kopie von `docs/research/fallc_trial_k1_report.json`. |
| `artifacts/fallc_trial_k2_report.md` | `3560` | Identische Kopie von `docs/research/fallc_trial_k2_report.md`. |
| `artifacts/fallc_trial_k2_report.json` | `3287` | Identische Kopie von `docs/research/fallc_trial_k2_report.json`. |
| `artifacts/trial_register.json` | `242` | Ursprünglicher leerer `K=0`-Stub (referenziert von `docs/research/trial_register.json`). |
| `artifacts/fallc_ticket2_smoke.{briefing.md,pit_manifest.json,summary.json}` | `1709` / `3455` / `2271` | Ticket-2 Smoke-Verifikation. |
| `artifacts/fallc_ticket2_oi_smoke.{briefing.md,summary.json}` | `962` / `1044` | Ticket-2 OI-Smoke-Verifikation. |

### 3.3 Zugehörige Reproduktions-Skripte (`scripts/`)

- `scripts/benchmark-fallc-ticket2.ts` (`K=0` Benchmark)
- `scripts/benchmark-fallc-k1.ts` (`K=1` Benchmark)
- `scripts/benchmark-fallc-k2.ts` (`K=2` Benchmark)
- `scripts/diagnose-k2-exit-and-g5.ts` (`K=2` BE-Exit-Counterfactual & `G5`-Proxy)
- `scripts/audit-fallc-k2-native.ts` (natives `K=2`-Audit, Dump-Export & offizielles `G5`)
- `scripts/diagnose-fallc-baseline.ts` & `scripts/diagnose-fallc-vectors.ts` (auf Branch `origin/research/fallc-baseline-diagnostics`)

---

## 4. Bekannte offene Prüfpunkte (neutral formuliert)

1. **Time-Stop-Physik (`120h` / `140h`) auf nativen `K = 2`-Dumps:**
   - In `artifacts/fallc_k2_trades_c1_vip0.json` entfallen `57` von `1152` Trades (`4.95%`) auf Time-Stops (`TIME_STOP_140H = 33`, `TIME_STOP_120H = 24`; daneben `BYBIT_HARDWARE_EXIT = 1072`, `TRAILING_CHANDELIER_1_6R = 14`, `TRAILING_CHANDELIER_1_4R = 9`). Eine dedizierte R-/MFE-/Holding-Time-Zerlegung dieser `57` nativen `K=2`-Time-Stops liegt bislang nicht vor.
2. **`BTC 24h Pump (> +2%)` auf `E1 Top-15`:**
   - Auf dem ungefilterten `K=0`-no-KS-Dump zeigte `Vektor 2b` (`docs/research/fallc_baseline_vectors_48m_noks.md`) unter `BTC 24h Pump (> +2%)` für `E1_PURE` `n=137`, `Net R = -19.13`, `PF = 0.74` (und für `S4B_SHORT` `n=148`, `Net R = -23.96`, `PF = 0.74`). Ob und wie stark dieser Effekt nach Einschränkung auf `E1 Top-15` im nativen `K=2`-Dump fortbesteht, ist noch nicht ausgewertet.
3. **`S4B_SHORT`-Aufschlüsselung nach PIT-Rang, Coin-ATR und SL-Distanz auf nativem `K = 2`:**
   - Sektion 4 von `docs/research/fallc_k2_native_audit.md` schlüsselt PIT-Rang (`1-5` / `6-10` / `11-15`), Coin-`ATR%` und SL-Distanz nur für `E1_PURE` (`n=448`) auf. Für `S4B_SHORT` (`n=704`, `61.1%` aller `K=2`-Trades, weiterhin auf dem vollen PIT-Universum) fehlt diese Aufschlüsselung auf dem nativen `K=2`-Dump bislang.
4. **Cross-Sleeve-Slot-/Loss-Cap-Interferenz & Risk-Parity:**
   - Beide Sleeves teilen sich `maxOpenSlots = 5`, `maxSameDir = 3`, den Cross-Sleeve-Symbol-Lock (`INV_03`) sowie das `rolling24hLossCapR = -4.0R`. Zusätzlich besteht in den `K=0`/`K=1`/`K=2`-Replays eine faktische Risikogewichtungs-Asymmetrie: `E1_PURE` nutzt `riskPct = 0.50%`, während `S4B_SHORT` mangels Override in den Benchmark-Skripten mit dem Default `s4bRiskPct = 0.75%` (`1.5x` pro Trade) läuft (siehe Abschnitt 1.1). Die Auswirkungen auf Portfolio-Drawdown, `G5` und Slot-Verdrängung sind nicht isoliert quantifiziert.
5. **Short-Bias (`80.5%`) & Altseason-Risiko:**
   - In `K=2` sind `927 / 1152` Trades (`80.47%`, `C1_VIP0_BASE`) bzw. `926 / 1151` (`80.45%`, `C2_POST_CASCADE`) Short-Positionen (`225 E1_LONG` vs. `223 E1_SHORT + 704 S4B_SHORT`). In der Symbol-Konzentration (`fallc_k2_native_audit.md`, Sektion 3) sinkt der Portfolio-Net-R bei Ausschluss der Top-5 Symbole von `125.82R` (`PF 1.21`) auf `52.17R` (`PF 1.10`; `E1 PF 1.02`, `S4B PF 1.01`). Die Sensitivität gegenüber anhaltenden Altseason-/Short-Squeeze-Regimen außerhalb des 2022–2026-Fensters ist ein offener Prüfpunkt.
6. **Delisting- & Funding-Modellierung:**
   - `BybitV5DigitalTwin` modelliert Delistings mit fixem `delistingSlippageBps = 50` und `delistingFeeRate = 0.0005` (`bybitV5DigitalTwin.ts:247-248`). Im 48M-Universum sind `8` Delistings hinterlegt (`fallc_ticket2_briefing.md`), in der `K=0`-Diagnostik wurden `0` Delisting-Exits ausgelöst (`fallc_baseline_diag_48m_noks.md`). Ebenso ist zu prüfen, wie präzise historische `4h`/`1h`-Funding-Intervallwechsel und Extrem-Funding-Spitzen bei Short-Squeezes im 48M-Datensatz abgebildet sind.
7. **`$700` Min-Order-Rounding auf Bybit:**
   - Bei `$700` Konto-Equity und `0.50%` Risiko (`$3.50` / Trade) kann `floorToStep` (`src/server/execution/safetyKernel.ts:151`) in Kombination mit Bybit-`minOrderQty`, `qtyStep` und `minNotionalUsd` (`5.5` im Twin) bei hochpreisigen Majors (`BTCUSDT`, `ETHUSDT`) oder weiten SL-Distanzen zu spürbarem Positionsgrößen-Rounding oder Order-Ablehnungen führen. Eine systematische Auswertung der realisierten vs. nominalen `riskUsd`-Abweichung im `K=2`-Dump steht aus.
8. **`G5` bei längeren Blockgrößen (`b = 20 / 30` Tage):**
   - Das native `G5`-Audit prüft Blockgrößen `b = 3, 5, 10` Tage (`C1_VIP0_BASE`: `6.45% / 6.72% / 7.15%`; `C2_POST_CASCADE`: `15.44% / 16.00% / 15.91%`). Längere Blockgrößen (`b = 20` oder `b = 30` Tage), die mehrwöchige Regime-Drawdowns (z. B. `2025-H1`/`2025-H2` bei `S4B_SHORT`) erhalten, wurden bislang nicht berechnet.
9. **Live-/Paper-Parität von `e1MaxPitRank`:**
   - Wie in Abschnitt 1.6 dokumentiert, wird `pitRankBySymbol` derzeit ausschließlich von `fullStackReplay.ts` an `engine.runHourlyScanCycle(...)` übergeben. Im Live-/Paper-Pfad (`server.ts:273, 283`, `src/server/routes/apiRoutes.ts:751`) fehlt sowohl ein kausaler Live-PIT-Rang-Resolver als auch ein Fail-Closed-Guard bei `e1MaxPitRank > 0` ohne `pitRankBySymbol`.
