# Phase 3 Pre-Registration Specification (`S2-A` & `S2-B`)

- **Status:** `FROZEN / PRE_REGISTERED`
- **Branch:** `research/fallc-trial-k2-e1-top15`
- **Governance:** `GATE_PROD_UNTOUCHED = ACTIVE` (0 % Änderungen an Produktiv-/Live-/UI-/Server-Code)
- **Phase 3 `K_eff` Budget:** `max = 3` (`k_eff_phase3_consumed = 0` zum Zeitpunkt der Registrierung)
- **SQLite-Quelle (strikter `readOnly: true`-Zugriff):** `data/research_pit_48m.sqlite` (`pit_instruments`, `pit_klines`, `pit_funding`)

---

## 1. Gemeinsame Invarianten (Fail-Closed)

### 1.1 Zeitfenster & Hard Holdout Lock
- **Discovery-Fenster (24M):** `2022-12-01T00:00:00.000Z` (`1669852800000`) bis `2024-11-30T23:59:59.999Z` (`1733011199999`).
- **Locked Holdout (24M):** `2024-12-01T00:00:00.000Z` (`1733011200000`) bis `2026-12-01T00:00:00.000Z` (`1796083200000`).
  - Hart gesperrt, bis alle Discovery-Go-Gates bestanden sind.
  - Jede SQL-Query im Discovery-Modus erzwingt `open_time <= 1733011199999` bzw. `ts_ms <= 1733011199999` direkt in der `WHERE`-Klausel.
  - Jeder Versuch, ohne explizites `--unlock-holdout` UND verifiziertes `holdout_unlocked === true` in `docs/research/trial_register.json` über `DISCOVERY_END_MS` hinaus zu simulieren, wirft einen fatalen Fehler.

### 1.2 Warmup (Fail-Closed)
- Kein Zero-Padding, keine Teil-Lookbacks.
- **`S2-A` (`S2A_DONCHIAN20_LONG_V1`):** Frühestens ab `2022-12-22T00:00:00.000Z` (nach mindestens `21` validen, strikt geschlossenen 1D-Bars).
- **`S2-B` (`S2B_NEGFUND_SQUEEZE_V1`):** Frühestens ab `2022-12-16T00:00:00.000Z` (nach mindestens `15` validen 1D-Bars für `ATR_14D` und `72` geschlossenen 1h-Bars für `HIGH_72H`).

### 1.3 Kausale 1D-Aggregation aus 1h-Bars (UTC-Tag `D`)
Für einen UTC-Tag `D` mit `t0 = Date.UTC(Y, M, D, 0, 0, 0)` und `t_end = t0 + 86_400_000`:
- Es werden ausschließlich geschlossene 1h-Bars mit `t0 <= open_time < t_end` UND `open_time + 3_600_000 <= asOfMs` einbezogen.
- Die aggregierte 1D-Bar ist **`VALID`** genau dann, wenn **alle** folgenden Bedingungen erfüllt sind:
  1. `count >= 22` geschlossene 1h-Bars im UTC-Tag `D`,
  2. die letzte Stunden-Bar `open_time === t_end - 3_600_000` (`23:00:00Z`) ist vorhanden (kein Stale-Close),
  3. alle `open`, `high`, `low`, `close` sind endlich (`Number.isFinite`) und `> 0`, `volume >= 0`,
  4. für jede 1h-Bar gilt `high >= low` (und konsistent `high >= open`, `high >= close`, `low <= open`, `low <= close`).
- **OHLCV-Aggregation:** `open = first.open`, `high = max(high)`, `low = min(low)`, `close = last.close`, `volume = sum(volume)`, `turnover = sum(turnover)`.
- **Fail-Closed bei `INVALID`:** Kein Forward-Fill. Neue Entry-Signale für Tag `D+1` werden hart verworfen (`REJECT_INVALID_1D_BAR`).

### 1.4 PIT-Universe & PIT-Rank (Fail-Closed)
- Monatliche, streng kausale PIT-Rank-Bestimmung an jeder Monatsgrenze `YYYY-MM-01T00:00:00Z` konsistent zu `src/server/research/pitUniverse.ts`:
  - Ausschließlich `LinearPerpetual` / `USDT`, ex-ante Krypto-Taxonomie (`SPXUSDT` enthalten), nicht delisted (`delivery_time_ms IS NULL OR delivery_time_ms > asOfMs`), Maturity `>= 180` Tage ab frühester geschlossener `1D`/`1h`-Kerze, Ranking nach `180d` Median-Daily-Turnover (absteigend, Tie-Breaker `symbol.localeCompare`).
- Fehlt `pitRankBySymbol` für den jeweiligen Monat/Coin -> harter Reject (`REJECT_MISSING_PIT_RANK`).

### 1.5 Kapital, Risiko, Kill-Switch & Leverage-Cap
- **Duale Pflichtläufe:**
  - `$1.500` Startkapital (Lot-Paritäts-Referenz, maßgeblich für Discovery Go/No-Go-Gates)
  - `$700` Startkapital (Konto-Realität)
- **`SAFE-04` Kill-Switch:** Harter Stopp neuer Entries + sofortige Vermerkung bei `>= 25.0 %` Equity-Drawdown (Peak-to-Trough).
- **Brutto-Notional-Cap:** Summe aller offenen Positions-Notionals inkl. neuem Trade darf `3.0x` aktuelle Equity nicht überschreiten (sonst `REJECT_NOTIONAL_CAP`).

### 1.6 Lot-Quantisierung & Dual-R (`P4`-Guard)
Für jeden Entry-Kandidaten mit `entryRefPrice > initialStopPrice`:
- `targetRiskUsd = 0.005 * equityAtEntry`
- `rawQty = targetRiskUsd / (entryRefPrice - initialStopPrice)`
- `qty = floorToStep(rawQty, qtyStep)` (floating-point-sicher ohne IEEE-754-Artefakte)
- `actualRiskUsd = qty * (entryRefPrice - initialStopPrice)`
- **Harter Reject** (`REJECT_LOT_MIN_QTY` / `REJECT_LOT_MIN_NOTIONAL` / `REJECT_LOT_RISK_UNDERFILL`), falls:
  - `qty < minQty` ODER
  - `(qty * entryRefPrice) < minNotionalUsd` ODER
  - `(actualRiskUsd / targetRiskUsd) < 0.60`
- **Dual-R-Reporting:**
  - `Portfolio-R = netPnlUsd / targetRiskUsd` (**maßgeblich für alle Discovery-Gates**)
  - `Trade-R = netPnlUsd / actualRiskUsd`
  - Plus expliziter `lot_reject_count`.

### 1.7 Reale 4-Wege-R-Konservierung (kein Tautologie-Check)
Für jeden abgeschlossenen Trade wird gegen das echte `realisedPnlUsd` aus Entry-/Exit-Notional minus Taker-Fees minus Slippage plus Funding geprüft:
- `grossUsd = qty * (exitRefPrice - entryRefPrice)`
- `feeSlipUsd = -(entryFeeUsd + exitFeeUsd + entrySlipUsd + exitSlipUsd)`
- `fundingUsd = sum_k (-1 * qty * settlementPrice_k * fundingRate_k)`
- `realisedPnlUsd = qty * (exitFillPrice - entryFillPrice) - entryFeeUsd - exitFeeUsd + fundingUsd`
- **Harte Invariante:** `|grossUsd + feeSlipUsd + fundingUsd - realisedPnlUsd| <= 1e-6` (bei Verletzung sofortiger fataler Throw).

---

## 2. Taker-Kosten- & Execution-Modell (kein `POST_ONLY`)

| Komponente (je Seite, bps) | `T1_VIP0_BASE` (Top-15 / Rank 16–30) | `T2_STRESS_CASCADE` (Top-15 / Rank 16–30) |
| :--- | :---: | :---: |
| VIP0 Taker-Fee (Entry & Exit) | `5.5 / 5.5` | `5.5 / 5.5` |
| Entry Market-Slippage | `3.0 / 5.0` | `8.0 / 15.0` |
| Signal-/Time-Exit Market-Slippage | `3.0 / 5.0` | `8.0 / 15.0` |
| Hardware-SL Stop-Market-Slippage | `8.0 / 12.0` | `18.0 / 30.0` |

- **Entry-Fill:** `Open` der unmittelbar folgenden 1h-Bar (`t+1`) `* (1 + entrySlippage)`.
- **Funding:** Alle echten historischen Settlements aus `pit_funding` mit `entryFillTs < ts_ms <= exitFillTs`. Long-PnL: `-1 * (qty * settlementPrice * fundingRate)` (negatives Funding = Einnahme). `settlementPrice` = Open der 1h-Bar bei `ts_ms` (Fallback: letzter bekannter Close `<= ts_ms`).
- **Worst-Case-Intrabar-SL (1h):**
  - Trigger bei `bar.low <= stopPrice`.
  - **Gap-Regel:** Falls `bar.open <= stopPrice`, Fill zu `bar.open * (1 - slSlippage)`, sonst `stopPrice * (1 - slSlippage)`.
  - **Same-Bar-Kollision:** Triggert der SL bereits in derselben 1h-Bar wie der Entry, gewinnt konservativ **immer** der SL.
- **Delisting-Guard (`P5`):** Endet die 1h-Datenreihe während einer offenen Position vor dem Fensterende, deterministischer Exit mit Reason `CONTRACT_DELISTED` zum letzten validen Close `* (1 - slSlippage)`.
- **Post-Discovery-Drift-Diagnose (kein Strategie-Parameter):** Zusätzlicher Diagnose-Run mit Entry-Fill = `0.5 * (open + high) * (1 + entrySlippage)` der Entry-1h-Bar (bzw. `0.5 * (open + high)` als adverse Entry-Ref).

---

## 3. Frozen Spec `S2-A` (`S2A_DONCHIAN20_LONG_V1`)

- **Richtung & Universum:** Long-Only, dynamisches PIT `rank <= 15`.
- **Taktung:** Signal-Evaluation täglich `00:00:00Z` auf strikt geschlossenen, validen 1D-Bars (`>= 21` valide 1D-Bars Warmup; frühestens ab `2022-12-22T00:00:00Z`); SL-Monitoring auf jeder 1h-Bar.
- **Indikatoren (auf validen 1D-Bars bis inkl. Vortag `D`):**
  - `DC_HIGH_20(D) = max(High[D-20 .. D-1])` (strikt Vortage, niemals Tag `D`!)
  - `DC_LOW_10(D) = min(Low[D-10 .. D-1])` (strikt Vortage, niemals Tag `D`!)
  - `ATR_14(D) = Wilder-RMA(TrueRange, 14)`, initialisiert via `SMA(TR[1..14])`
- **Entry-Regeln (alle kumulativ):**
  1. Keine offene `S2-A`-Position auf dem Symbol,
  2. 1D-Bar `D` ist `VALID` (sonst `REJECT_INVALID_1D_BAR`),
  3. `Close[D] > DC_HIGH_20(D)`,
  4. `slDistPct = (2.5 * ATR_14(D)) / Close[D]` liegt in `[0.025, 0.180]` (sonst `REJECT_SL_BOUNDS`).
- **Slots & Tie-Breaker:** `riskPct = 0.005`, `maxConcurrent = 3`, Tie-Breaker: niedrigster PIT-Rank zuerst, finaler Tie-Breaker `symbol.localeCompare`.
- **Exits:**
  1. **Fixer 1h-Hardware-SL:** `fillPrice - 2.5 * ATR_14(D)` (unveränderlich nach Entry),
  2. **1D-Close-Exit** (ab `D+1`): Falls `Close[t] < DC_LOW_10(t)` -> Taker-Market-Exit auf `Open[t+1, 00:00 UTC] * (1 - exitSlippage)`.
  - Kein Break-Even, kein Time-Stop, kein TP-Cap.

---

## 4. Frozen Spec `S2-B` (`S2B_NEGFUND_SQUEEZE_V1`)

- **Richtung & Universum:** Long-Only, dynamisches PIT `rank <= 30`.
- **Taktung:** Evaluation & Monitoring auf jeder geschlossenen 1h-Bar `t` (frühestens ab `2022-12-16T00:00:00Z`).
- **Kausale 24h-Funding-Aggregation zum `asOfMs = t + 3_600_000`:**
  - Alle Settlements mit `(asOfMs - 86_400_000) < ts_ms <= asOfMs`.
  - **Fail-Closed:** `count >= 2` (sonst `REJECT_MISSING_FUNDING`).
  - `cumFund24h = sum(funding_rate)`, `lastFundingRate = last.funding_rate`.
- **Indikatoren (auf geschlossenen 1h-Bars bis inkl. `t` + letzter valider 1D-Bar `D_prev`):**
  - `HIGH_12H(t) = max(High_1h[t-12 .. t-1])` (strikt vorherige 12 Stunden)
  - `LOW_6H(t) = min(Low_1h[t-6 .. t-1])` (strikt vorherige 6 Stunden)
  - `HIGH_72H(t) = max(High_1h[t-72 .. t-1])` (strikt vorherige 72 Stunden)
  - `EMA_24H(t) = EMA(Close_1h, 24)`
  - `ATR_14D = Wilder-ATR(14)` auf letzter valider, geschlossener 1D-Bar `D_prev`
- **Entry-Regeln (alle 4 kumulativ):**
  1. `cumFund24h <= -0.0010` UND `lastFundingRate < 0`,
  2. `Close_1h(t) > HIGH_12H(t)` UND `Close_1h(t) > EMA_24H(t)`,
  3. **Anti-Depeg-Guard:** `Close_1h(t) / HIGH_72H(t) >= 0.60`,
  4. Keine offene `S2-B`-Position auf dem Symbol UND kein `S2-B`-Exit auf dem Symbol in den letzten `24h` (`(asOfMs - lastExitTs) >= 86_400_000`).
- **SL & Slots:**
  - `slDistPct = ATR_14D / Close_1h(t)` in `[0.025, 0.120]` (sonst `REJECT_SL_BOUNDS`),
  - `riskPct = 0.005`, `maxConcurrent = 3`,
  - Tie-Breaker: tiefstes `cumFund24h` zuerst, dann niedrigster PIT-Rank, dann `symbol.localeCompare`.
- **Exits:**
  1. **Fixer 1h-Hardware-SL:** `fillPrice * (1 - slDistPct)`,
  2. **Funding-Normalisierungs-Exit** (ab Hold `>= 12h`): `cumFund24h(t) >= 0.0` UND `Close_1h(t) < LOW_6H(t)` -> Market-Exit auf nächstem 1h-Open `* (1 - exitSlippage)`,
  3. **Time-Stop** nach `168h` Haltedauer -> Market-Exit auf nächstem 1h-Open `* (1 - exitSlippage)`.
- **Sparsity-Abbruch:** `< 40` Trades im Discovery-Fenster = harte Verwerfung ohne Threshold-Anpassung.

---

## 5. Discovery Go/No-Go-Gates (`$1.500` Lot-Parität)

Eine Strategie (`S2-A` oder `S2-B`) qualifiziert sich nur dann für die Holdout-Freischaltung (`holdout_unlocked = true`), wenn **alle** folgenden Gates auf dem `$1.500`-Pflichtlauf im Discovery-Fenster (`2022-12-01` .. `2024-11-30`) bestanden sind:

1. `n_trades >= 40`
2. **`T1_VIP0_BASE`:** `net_portfolio_r > 0` UND `pf >= 1.20`
3. **`T2_STRESS_CASCADE`:** `net_portfolio_r > 0` UND `pf >= 1.05`
4. **`exTop3` unter `T1_VIP0_BASE`:** `net_portfolio_r > 0` UND `pf >= 1.05`
5. **Tageskorrelation** zu `P0A_K2_H3_RISK_PARITY_BASELINE <= 0.25`
6. **Kombi `(P0A_H3 + S2)` in `2023-01 .. 2024-11`:** Sharpe-Lift `>= +0.20` UND MaxDD reduziert oder `<= 18.0 %`.

---

## 6. Pflicht-Metrikblock & Determinismus
- Pflichtmetriken je Lauf: `n_trades`, `final_eq_usd`, `gross_r`, `fee_slip_r`, `funding_r`, `net_portfolio_r`, `net_trade_r`, `avg_net_portfolio_r`, `pf`, `sharpe_daily`, `hac_t`, `max_dd_close_pct`, `max_dd_intrabar_pct`, `g5_mc_b5_pct`, `g5_mc_b30_pct` (10.000 Iterationen, 365d Horizont, fester deterministischer PRNG-Seed `42071`, `mulberry32`), `safe04_triggered`, `lot_reject_count`, `exTop3`, Tageskorrelation & `netted_conflict_count` gegen `P0A`-Daily-Dump (falls übergeben, sonst `null`).
- Identische Läufe müssen byte-identische JSON-Resultate liefern (abgesehen von `generated_at_utc` im Metadaten-Header).
