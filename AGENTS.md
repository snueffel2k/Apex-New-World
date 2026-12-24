# AGENTS.md — Apex v7.1 Pure Quant (`snueffel2k/Apex-New-World`)

> **Single Source of Truth** für Architektur, unumstößliche Sicherheits-Invarianten, Verifikations-Gates und verworfene Ideen (ADRs).
> Jede Änderung an diesem Repository muss diese Regeln einhalten.

---

## 1. System-Überblick & Modul-Landkarte

- **Strategie-Kern (Dual-Sleeve, 40 Bybit Linear Perpetuals):**
  - [`src/server/quant/pureSensorV7.ts`](src/server/quant/pureSensorV7.ts): `E1_PURE` 1h-Sensor (4h SuperTrend + ADX, London-Sweep-Filter, Swing-16-SL, `0.4R / 1.4R` Chandelier, `45m` TTL, `140h` Time-Stop).
  - [`src/server/quant/xsecLeaderSensor.ts`](src/server/quant/xsecLeaderSensor.ts): `S4B_XSEC` 00:00-UTC Cross-Sectional-Leader (`24h/72h/168h` vol-normiert, Top-2 Long / Bottom-2 Short, `0.6R / 1.6R` Chandelier, `120m` TTL, `120h` Time-Stop).
  - [`src/server/quant/breadthEngine.ts`](src/server/quant/breadthEngine.ts): 20d Market Breadth (`EMA 480`, `ALL40_40PCT`), Inverse-Vol-Skalierung (`0.60x..1.30x`).
  - [`src/server/quant/attributionEngine.ts`](src/server/quant/attributionEngine.ts): Counterfactual Phantom-Ledger & 2-Stufen Drift-Monitor.
- **Execution, Safety & Persistenz:**
  - [`src/server/execution/safetyKernel.ts`](src/server/execution/safetyKernel.ts): Zero-Liq-Leverage, 1-Shot-Sizing, `assertNeverWidenSl` (`INV-02` / Oracle `INV_04`), `SAFE-04` (`-4.0R` 24h-Cap & `25%` DD Kill-Switch), `GUARD-2` Vetos (`E1` Adverse Funding `>= +2.0bp`, `S4B` Max-SL `<= 4.5%`), Foreign-Bot-Kollisionsschutz.
  - [`src/server/execution/executionEngineV7.ts`](src/server/execution/executionEngineV7.ts) & [`src/server/execution/reconcilerWatchdog.ts`](src/server/execution/reconcilerWatchdog.ts): BBO-Maker-Clamp (`POST_ONLY`), Per-Symbol-Mutex, Hardware-SL + Chandelier-Self-Heal, `closed-pnl`-Accounting.
  - [`src/server/db/sqliteStoreV7.ts`](src/server/db/sqliteStoreV7.ts): SQLite (`node:sqlite`, WAL-Modus), strikte Modus-/Env-Isolation (`SHADOW` / `AUTO_LIVE` × `DEMO` / `TESTNET` / `MAINNET`).
  - [`src/server/verification/invariantOracle.ts`](src/server/verification/invariantOracle.ts): Formales Invarianten-Orakel (`INV_01`..`INV_10`).
- **Isoliertes Sidecar (0 % Auto-Execution):**
  - [`src/server/radar/bearPennantRadar.ts`](src/server/radar/bearPennantRadar.ts) & [`src/server/radar/geminiDevilsAdvocate.ts`](src/server/radar/geminiDevilsAdvocate.ts): Read-Only 4h Bear-Pennant Semi-Auto Radar + optionaler Gemini Vision „Devil's Advocate“. Eigene Tabelle `radar_setups`, **darf niemals Bybit-Orders platzieren, ändern oder stornieren**.
- **Frontend & API:**
  - [`server.ts`](server.ts), [`src/server/routes/apiRoutes.ts`](src/server/routes/apiRoutes.ts), [`src/App.tsx`](src/App.tsx), [`src/components/CandlestickChart.tsx`](src/components/CandlestickChart.tsx), [`src/components/TradeChartModal.tsx`](src/components/TradeChartModal.tsx), [`src/components/PennantRadarTab.tsx`](src/components/PennantRadarTab.tsx).

---

## 2. Eiserne Invarianten (Fail-Closed — niemals verletzen!)

### Formales Orakel (`src/server/verification/invariantOracle.ts`, `INV_01`..`INV_10`)
- **`INV_01_NAKED_EXCHANGE_POSITION`:** Keine offene Börsen-Position ohne verifizierten Hardware-Stop-Loss.
- **`INV_02_SELF_LOCKING_FOREIGN_BOT`:** Eigene `v7-`-Orders dürfen den Bot niemals fälschlich selbst als Fremd-Bot aussperren; fremde Orders/Positionen blockieren `AUTO_LIVE` fail-closed.
- **`INV_03_SLOT_OR_DIRECTION_OVERFLOW`:** `globalMaxSlots = 5`, `globalMaxSameDir = 3`, `E1: 3/2`, `S4B: 2/2`, Cross-Sleeve Symbol-Lock (max. 1 Position/Pending pro Symbol).
- **`INV_04_SL_WIDENED` (`safetyKernel.ts`: `INV-02` `assertNeverWidenSl`):** Hardware-SL niemals weiten; Trailing bewegt Stops strikt nur in Profit-Richtung (+ `3 * tickSize` MarkPrice-Abstand).
- **`INV_05_ORPHAN_RESTING_PARTIAL_AFTER_STOPOUT`:** Partial-Fill-Stop-Out storniert ruhende Rest-Limit-Orders sofort.
- **`INV_06_STALE_ZOMBIE_ORDER_PLACED`:** Keine veralteten Zombie-Orders außerhalb der TTL.
- **`INV_07_INVALID_FINITE_ACCOUNTING` & `INV_08_PNL_CONSERVATION_DRIFT`:** Nur endliche Werte, `risk_usd > 0`, `$0,00` Accounting-Drift.
- **`INV_09_ENV_STATE_CONTAMINATION`:** Strikte Isolation von `SHADOW`/`AUTO_LIVE` × `DEMO`/`TESTNET`/`MAINNET`; unbekannte `BYBIT_ENV`-Werte blockieren fail-closed.
- **`INV_10_ALERT_STORM`:** Cooldown verhindert Alert-Spam bei wiederholten Fehlern.

### Weitere Pflicht-Invarianten
- **Zero Lookahead:** Sensoren, Breadth, Funding-Check und Radar verarbeiten ausschließlich strikt geschlossene Kerzen (`open_time + tfMs <= nowMs`).
- **Fail-Closed Safety (`SAFE-04`):** `-4,0R` Rolling-24h-Cap & `25 %` Equity-DD-Kill-Switch; fehlende Isolated-Margin-Bestätigung blockiert `AUTO_LIVE`.
- **Sidecar-Isolation:** Der `BearPennantRadarService` ruft ausschließlich öffentliche Read-Only-Endpunkte (`getKlines`, `getTickerBbo`) auf.
- **Bug-zu-Test-Gesetz:** Jeder gefundene Bug (z. B. `LTCUSDT` Limit-Fill vor Post-Close-Invalidation) erhält sofort einen deterministischen Regressionstest in `tests/`.
- **Multi-Theme UI-Parität:** Neue UI-Elemente müssen in allen Dark-Themes und im hellen **`Paper`-Theme** (`src/styles/themes.css`) kontraststark lesbar sein; Chart-Wechsel setzen `rightPriceScale.autoScale = true` zurück.

### Betrieb, Security & Bybit-Accounting-Grenzfälle
- **Runtime & Auth:** Node `>= 22.18`, Docker-Bindung strikt `127.0.0.1:3000:3000` (`USER node`), Owner-PIN + TOTP 2FA (`ownerPinAuth.ts`, `npm run totp:setup`), CSRF/Rate-Limiter, IPv4-TLS (`family: 4`) für Bybit & `ntfy.sh`.
- **Bybit-V5-Accounting:** Bijective `claimedClosedPnlIds`, `cumExecQty <= 0` Guard, `65s` Settlement-Grace, `7d`-Chunking, Fehlercodes `110007`/`110017`/`110059`/`110072`.
- **Zusätzliche CLIs:** `npm run verify:preflight -- --require-keys` (VPS-Probe vor `AUTO_LIVE`), `npm run report:weekly`.
- **Legacy-Vorfilter gesperrt:** Keine E1-Timeframes `30m/2h/4h`, kein `S9 OI-Flush`, keine alten v2.0-Vorfilter (`RVOL > 1.65`, `ER20 > 0.45`, `WT1 < -42`, `RangePos30`).

---

## 3. Pflicht-Verifikation vor jedem Push & Deploy

```bash
npm run lint     # tsc --noEmit (0 Fehler)
npm test         # komplette Zero-Upsie & Radar Test-Suite (alle Tests grün)
npm run build    # Vite Produktions-Build (0 Fehler)
```

Für das Deployment auf dem Hetzner-VPS (`/opt/apex-v7`) das abgesicherte Skript mit WAL-sicherem SQLite-`VACUUM INTO`-Backup, Health-Check und Rollback nutzen:

```bash
./scripts/deploy.sh
```

---

## 4. ADR-Log: Verworfene Ideen & „Warum NICHT?“ (Anti-Overfitting-Gedächtnis)

Neue Strategie- oder Exit-Ideen dürfen **erst nach positivem Nachweis im echten 23-Monats-Full-Stack-Backtest (Train + Out-of-Sample, echte 15m-Kerzen & 8h-Funding, `TOUGH`-Slippage)** eingebaut werden.

| Datum | Geprüfte Idee | Empirisches Ergebnis | Entscheidung |
| :--- | :--- | :--- | :--- |
| **2026-12-01** | **Time-Decay / `STALE_36H` & passiver SL-Decay (`-1.0R → -0.5R`)** | `STALE_36H` zerstört `-16,8R` unconstrained; SL-Decay bei `48h` negativ (`-0,51R`, `t = -0,14`, OOS `-0,12R`); bei `36h` Rauschen (`t = +0,37`, 86 % Slot-Timing-Lotterie). | **Verworfen** — unverändert lassen. |
| **2026-12-01** | **E1 One-Way Pyramiding** | Erhöht Korrelations-/Drawdown-Risiko ohne stabilen OOS-Mehrwert. | **Verworfen** — 1 Position pro Symbol bleibt hart. |
| **2026-12-04** | **Bedingter Time-Stop („Gewinner nach `120h`/`140h` weiterlaufen lassen“)** | 23M Full-Stack (`$700`, `TOUGH`, `GUARD-2`): `V0_HARD` (`$2.119`, `+78,2 %/y`, DD `12,4 %`, Calmar `6,32`) schlägt alle freien Varianten (`V1_TRAIL_BE`: `$1.920`, `V3_UPNL>0`: `$1.829`, `V7_NO_TS`: `$1.728`). Nur `V5_TIGHTEN_0.8R` minimal drüber (`$2.175`, `+2,5R` auf 23M, aber in Train 2025 schwächer, kein Plateau bei `1.0R`, bricht 7d-Bybit-Fenster). | **Verworfen** — fixer `120h`/`140h` Time-Stop (`V0_HARD`) bleibt Standard. |
| **2026-12-04** | **Pre-Entry `INVALIDATED_UPPER` vor Limit-Fill-Prüfung im Radar** | Fälschliches Verwerfen bereits intrabar gefüllter Retest-Limits (z. B. `LTCUSDT` `+2,93R`). | **Gefixt (`ff6ebd3`)** — Limit-Fill-Check immer vor Post-Close-Invalidation. |
| **2026-12-13** | **`CPPI=STD` statt `CPPI=OFF` als Standard** | 22,6M Full-Stack (`\$700`, `712` Trades): `CPPI=STD` (`\$1.739`, CAGR `63,4 %`, DD `12,81 %`, Calmar `4,95`) verliert gegen `CPPI=OFF` (`\$2.119`, CAGR `81,7 %`, DD `12,96 %`, Calmar `6,31`) und erhöht im 10k-Block-Bootstrap `P(DD >= 25 %)` von `15,54 %` auf `17,28 %` (Cash-Lock bei `lag-1 = +0,0396`). | **Verworfen** — `CPPI=OFF` bleibt zwingend Standard. |
| **2026-12-13** | **`S4B_XSEC` Rank-3/4-Fallback bei `INV_03`-Kollisionen** | `D0.4c` auf `68` Kollisionstagen: `Rank 3` (`n=54`, `-4,24R`, AvgR `-0,0784R`, PF `0,83`) und `Rank 4` (`n=35`, `-3,85R`, AvgR `-0,1099R`, PF `0,80`) = kombiniert `-8,09R`. | **Verworfen** — steile Alpha-Degeneration nach Top-2; kein Fallback einführen. |
| **2026-12-13** | **`INV_03`-Aufweichung (2 Positionen pro Symbol über Sleeves)** | `67` blockierte `E1`-Signale (`+0,4268R`, PF `2,37`) haben `t ≈ 1,3–1,5`, unterliegen Trend-Survival-/Doppelzählungs-Bias und zerstören auf Bybit One-Way (`positionIdx=0`) unabhängige SL-/Chandelier-/Accounting-Parität (`INV_01`/`INV_08`). | **Verworfen** — strikt max. 1 Position/Pending pro Symbol bleibt hart. |
| **2026-12-13** | **`E1_PURE SHORT`-Abschaltung oder Short-Sonderregeln** | `Train Y1` (`-2,60R`, PF `0,93`) liegt im 1-Sigma-Stichprobenrauschen und wird im `Blind-OOS Y2` (`+13,46R`, PF `1,39`; `S4B SHORT` OOS PF `1,83`) vollständig widerlegt. | **Verworfen** — keine Short-Spezialparameter einführen. |
| **2026-12-21** | **`K=1` (`s4bAllowLong=false`)** | 48M PIT-Truth-Engine (`K=0`): `S4B_LONG` verliert in beiden Eras (`Era 1: -22,6R`, `Era 2: -20,1R`, Net `-42,73R`, PF `0,76`), während `S4B_SHORT` positiv bleibt (`+62,84R`, PF `1,19`). `K=1` entfernt das Verlust-Leg ohne neue numerische Parameter (`C1` Final `$1.184,36`, `MaxDD 20,10 %`, `HAC-t 1,41`). | **Übernommen (`H3_EQUAL_RISK`)** — `s4bAllowLong: false` als Code-Default. |
| **2026-12-22** | **`K=2` (`e1MaxPitRank=15`, kumulativ auf `K=1`)** | 48M PIT-Truth-Engine: `E1_PURE` Rank `16+` (`n=440`) erzielt `-27,67R` Net (`-30,82R` C1-Fees; Era 1 `-13,83R`, Era 2 `-13,84R`). Beschränkung auf kausale Top-15 nach Median-USDT-Turnover hebt `C1` auf `$1.387,48`, `Net Trade-R +125,82R`, `PF 1,215`, `G5 b5 6,72 %` und verhindert den `SAFE-04` Kill-Switch unter `C2`. Live zwingend fail-closed (`Quorum >= 36/40`, `row[6]` USDT-Turnover). | **Übernommen (`H3_EQUAL_RISK`)** — `e1MaxPitRank: 15` als Code-Default. |
| **2026-12-23** | **`H3_EQUAL_RISK` (`0.5% / 0.5%`, `inverseVolEnabled=false`, `BAR_1H_MARK`)** | Beseitigt stilles `S4B`-Übergewicht (`0.75%`) & `1.30x` Inverse-Vol-Inflation: `$700` `C1` (`n=1.152`, `Net Port-R +115,57R`, `HAC-t 1,851`, `MaxDD 14,05 %`, `G5 b5 0,91 %`), `$1.500` nativer `C2` (`$1.980,35`, `HAC-t 0,9958`, `G5 intrabar 4,08 %`). Reale `$700`-`G1`-Decke `~20,5 bps` Alt-RT (`<= 13,0 bps` mean Exit-Slip); 2021-Bull-Blindspot (`S4B_SHORT`) dokumentiert. | **Übernommen (`v7.2`)** — alle 6 Parameter als Code-Default. |
| **2026-12-23** | **Phase 3 (`S2A_DONCHIAN20_LONG_V1` & `S2B_NEGFUND_SQUEEZE_V1`)** | `S2-B` in Discovery (`2022-12..2024-11`) an `exTop3` gescheitert (Holdout gesperrt). `S2-A` bestand Discovery (`+51,86R`, PF `3,89`), verlor aber im Pure-OOS Holdout (`2024-12..2026-11`, `n=45`, `-6,75R` T1 / `-7,08R` T2, PF `0,636`, Sharpe-Lift `-0,262`). | **Verworfen (`NO-GO`)** — Holdout verbraucht, kein Nachtuning. |
