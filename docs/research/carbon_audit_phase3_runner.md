# Carbon Read-Only Red-Team Audit: Phase 3 Pre-Registration & Discovery-Runner (`S2-A` / `S2-B`)

- **Verdict:** **`NO-GO (Fix P0/P1 zuerst)`**
- **Audit-Datum:** `2026-12-23`
- **Geprüfter Stand:** Commit `452bd8a83aaf3da2e4e9f9e313e4760a6f106fb1` (`research/fallc-trial-k2-e1-top15`)
- **Modus:** Strikt Read-Only (`k_eff_phase3_consumed = 0`, `holdout_unlocked = false`, `--execute-discovery` nicht ausgeführt)
- **Hinweis zur Audit-Umgebung:** `data/research_pit_48m.sqlite` ist gitignored und war in der Remote-Audit-VM nicht gemountet; Schema- & Einheiten-Checks erfolgten gegen die maßgeblichen Repo-Quellen (`src/server/research/researchPitStore.ts`, `src/server/research/bybitPublicPitClient.ts`, `src/server/research/pitUniverse.ts`, `scripts/audit-fallc-k2-native.ts`, `docs/research/fallc_trial_k1_report.json`, `docs/research/fallc_k2_native_audit.json`, `artifacts/fallc_k2_daily_c1_vip0.json`).

---

## 1. Audit-Matrix (6 Pflicht-Angriffsvektoren)

| Vektor | Status | 1-Zeilen-Beleg |
| :--- | :---: | :--- |
| **1. Scope, Hygiene & Holdout-Lock (`P0`)** | **FAIL** | `GATE_PROD_UNTOUCHED` (`10/10` geänderte Dateien in `docs/research/` & `research/phase3/`), `spec_sha256` (`b632110d7e9046c9d80e12aef936d4f5955cda2237c9f43e6a9e90e263f69095`), `k_eff_phase3_consumed === 0`, `holdout_unlocked === false` und SQL-`WHERE`-Clamps `<= 1733011199999` stimmen, **aber** `assertHoldoutLock` (`research/phase3/lib/pitLoader.ts:53-55`) kehrt im Discovery-Modus sofort zurück (keine `spec_sha256`-/`k_eff`-Prüfung; `P0-04`) und `evaluateDiscoveryGates1500` (`research/phase3/run_s2_discovery.ts:81-82`) wertet fehlende/inkompatible `P0A`-Gates fail-open als `true` (`P0-01`). |
| **2. Kausalität & Look-Ahead-Lecks (`P0`)** | **FAIL** | 1D-Aggregation (`>= 22` Bars + `23:00Z`), Donchian `[D-20..D-1]`/`[D-10..D-1]`, 1h-Exklusion von Bar `t`, `(asOfMs - 86_400_000, asOfMs]`-Funding, `Open[t+1]`-Entry und Same-Bar-SL sind kausal, **aber** `S2-B` prüft `st.latest1dBar.valid` nie und forward-fillt stales `ATR_14D` nach invaliden UTC-Tagen (`research/phase3/lib/strategies.ts:427-431, 558`; `P0-02`), und aktive Kontrakte mit fehlender `23:00Z`-Schlussbar werden ohne `deliveryTimeMs`-Check als `CONTRACT_DELISTED` statt `WINDOW_END` zwangsliquidiert (`research/phase3/lib/strategies.ts:279, 310`; `P0-03`). |
| **3. SQLite-Schema, Einheiten & PIT-Fallen (`P0`/`P1`)** | **FAIL** | Schema gegen `src/server/research/researchPitStore.ts:74-117`, ms-Timestamps, Dezimal-Funding (`-0.001` -> `fundingUsd > 0` bei Long), kausale Monatsgrenze (`<= YYYY-MM-01T00:00Z`) und `REJECT_MISSING_PIT_RANK` stimmen, **aber** `pit_instruments` nutzt statische Dez-2026-Live-Specs inkl. stiller Ingestion-Fallbacks (`minQty ?? 0.1`, `qtyStep ?? 0.1`, `minNotionalUsd ?? 5` in `src/server/research/bybitPublicPitClient.ts:274-279`) und `loadInstruments` (`research/phase3/lib/pitLoader.ts:153-168`) lässt `NaN`/`<= 0` ohne Guard fail-open durch (`P1-04`). |
| **4. Lot-Quantisierung, Float & 4-Wege-R (`P1`)** | **FAIL** | `floorToStep` (`research/phase3/lib/execution.ts:52-60`: `Math.floor(raw/step + 1e-12)` + `toFixed`) und die nicht-tautologische 4-Wege-USD-Prüfung (`research/phase3/lib/execution.ts:226-288`) funktionieren, **aber** `stopDist = entryRefPrice - initialStopPrice` mit `initialStopPrice` auf `entryFillPrice`-Basis zieht Entry-Slippage von der SL-Distanz ab (bis `+6.4 %` Over-Sizing & `Trade-R`-Inflation; `P1-01`), und `peakIntrabarEquityUsd` ignoriert Unrealized-Highs/Daily-Closes (`max_dd_intrabar_pct < max_dd_close_pct` & verzögerter `SAFE-04`-Trigger; `P1-02`). |
| **5. Metrik-Parität zu `K=2` & `trial_register.json` (`P1`)** | **FAIL** | `FALLC_K1_BASELINE`- und `FALLC_K2_E1_TOP15`-Werte in `docs/research/trial_register.json:49-239` sind 100 % identisch zu `fallc_trial_k1_report.json` / `fallc_k2_native_audit.json`, ebenso `sqrt(365)`/`n-1`-Sharpe, `hac_t` und `portfolioR`-PF/`exTop3`, **aber** `P0ADailyDump` (`research/phase3/lib/types.ts:145-151`: `dayKey`/`dailyReturn`) bricht gegen das reale `K=2`-Dump-Format (`date`/`dailyRetPct` -> `overlap_days = 0`, `daily_correlation = 0` False-PASS; `P0-01`), `WINDOW_END`-Exits fehlen in `dailySeries` (`P1-03`) und `G5` fehlt `intrabarScaleFactor` (`P2-02`). |
| **6. Unit-Test-Blindspots & Dry-Run-Plausibilität (`P2`)** | **FAIL** | `research/phase3/__tests__/s2_invariants.test.ts:90-829` testet echte Libs + `:memory:`-SQLite, lässt aber `entrySlip > 0`-Sizing, `P0A`-Dump/Gates, `SAFE-04`-Intrabar-Peaks, `3.0x`-Notional-Cap, `WINDOW_END`-Daily-Drift und `S2-B` nach invalidem 1D-Tag ungetestet; `runDryRunSchema` (`research/phase3/lib/pitLoader.ts:457-471`) hat 1h-Monatsgrenzen-Drift, ignoriert `lastFundingRate < 0` und verschleiert durch 24h-Autokorrelation + Cross-Coin-Clustering akutes `S2-B`-Sparsity-Risiko (`n_trades < 40`; `P2-03`). |

---

## 2. Findings-Liste (`P0 -> P1 -> P2`)

### `P0 BLOCKER`

#### `P0-01` — `P0A`-Daily-Dump Schema-Mismatch (`dayKey`/`dailyReturn` vs. `date`/`dailyRetPct`) & Fail-Open Gate-Evaluation (`corrOk ?? true`)
- **Ort:** `research/phase3/lib/types.ts:145-151`, `research/phase3/run_s2_discovery.ts:40-55`, `research/phase3/run_s2_discovery.ts:73-83`, `research/phase3/lib/metrics.ts:197-247`
- **Bug/Risiko:**
  1. Die realen Repo-Tagesdumps aus `scripts/audit-fallc-k2-native.ts:174-183` (`artifacts/fallc_k2_daily_c1_vip0.json`) speichern `{ date: "YYYY-MM-DD", dailyRetPct: <decimal> }`. `loadP0ADailyDump` prüft nur `Array.isArray(parsed.days)`, worauf `computeP0AComparison` `d.dayKey === undefined` in `p0aMap` schreibt: `overlap_days = 0`, `daily_correlation = 0 <= 0.25` (**stiller False-PASS auf Gate 5**) und `combo_max_dd_pct = 0 <= 18.0`.
  2. Wird `--p0a-daily-c1` weggelassen (`p0a === null`), wertet `(corrOk ?? true) && (comboOk ?? true)` in `evaluateDiscoveryGates1500` die Pflicht-Gates 5 & 6 (`docs/research/phase3_preregistration.md:147-154`) fail-open als bestanden (`all_evaluated_passed: true`).
- **Minimaler Fix:** In `loadP0ADailyDump` beide Schemata (`dayKey`/`dailyReturn` und `date`/`dailyRetPct`) strikt validieren (`YYYY-MM-DD` + `Number.isFinite`, sonst Throw); in `computeP0AComparison` bei `comboS2.length < 700` (für `2023-01-01..2024-11-30`) hart werfen; in `evaluateDiscoveryGates1500` `corrOk === true && comboOk === true` erzwingen.

#### `P0-02` — `S2-B` bricht Fail-Closed `REJECT_INVALID_1D_BAR` und forward-fillt stales `ATR_14D` nach invaliden UTC-Tagen
- **Ort:** `research/phase3/lib/strategies.ts:421-432`, `research/phase3/lib/strategies.ts:526-577` (Verstoß gegen `docs/research/phase3_preregistration.md:34`)
- **Bug/Risiko:** Ist Tag `D` invalid (`< 22` geschlossene 1h-Bars oder fehlende `23:00Z`-Bar), setzt Zeile `426` zwar `st.latest1dBar = d1` (`valid: false`), lässt `st.latestAtr14d` aber unverändert auf dem Vortageswert `D-1` stehen. Während `S2-A` an Zeile `487` mit `REJECT_INVALID_1D_BAR` abbricht, prüft `S2-B` `st.latest1dBar?.valid` an keiner Stelle und handelt alle 24 Stunden von Tag `D+1` mit forward-gefilltem Stale-ATR. Zudem filtert `closed1hHistory` (`strategies.ts:134, 406`) nicht über `isValidBar1h`, sodass eine einzige korrupte 1h-Bar `st.ema24h` dauerhaft auf `NaN` vergiftet.
- **Minimaler Fix:** `S2-B`-Entries am Folgetag `D+1` analog zu `S2-A` mit `if (!st.latest1dBar || !st.latest1dBar.valid) { incrementReject(rejectCounts, 'REJECT_INVALID_1D_BAR'); continue; }` abweisen und `isValidBar1h` vor `closed1hHistory.push(bar)` erzwingen.

#### `P0-03` — Falsche `CONTRACT_DELISTED`-Zwangsliquidation aktiver Coins bei fehlender `23:00Z`-Randbar (kein `deliveryTimeMs`-Check)
- **Ort:** `research/phase3/lib/strategies.ts:278-285`, `research/phase3/lib/strategies.ts:309-314`
- **Bug/Risiko:** `strategies.ts` wertet `spec.deliveryTimeMs` / `spec.status` aus `pit_instruments` niemals aus, sondern schließt jede offene Position als `CONTRACT_DELISTED` (mit punitiver `slSlipBps` `8..30 bps`), sobald `ts === st.lastBarTsMs && ts < timeline[timeline.length - 1]`. Fehlt einem aktiv handelnden Perpetual (`deliveryTimeMs === null`) am Discovery-Ende lediglich die letzte `2024-11-30T23:00:00Z`-Bar (`lastBarTsMs = 22:00Z < BTC 23:00Z`), wird er fälschlich um `22:00Z` als `CONTRACT_DELISTED` mit `slSlipBps` statt am Fensterende als `WINDOW_END` (`exitSlipBps`) geschlossen.
- **Minimaler Fix:** `CONTRACT_DELISTED` nur auslösen, wenn `spec.deliveryTimeMs !== null && spec.deliveryTimeMs <= input.endMs + ONE_HOUR_MS` (oder die Datenreihe `> 24h` vor `timeline[last]` endet); aktive Kontrakte am Fensterrand deterministisch über `WINDOW_END` schließen.

#### `P0-04` — Ungeprüftes `spec_sha256` & `k_eff_phase3_consumed`-Accounting bei `--execute-discovery` sowie starrer Dual-Strategy-Holdout-Check
- **Ort:** `research/phase3/lib/pitLoader.ts:47-83`, `research/phase3/run_s2_discovery.ts:134-140`
- **Bug/Risiko:** `assertHoldoutLock` bricht bei `endMs <= DISCOVERY_END_MS` sofort mit `return` ab. Dadurch prüft `--execute-discovery` weder `sha256(docs/research/phase3_preregistration.md) === entry.spec_sha256` noch `k_eff_phase3_consumed < k_eff_phase3_budget_max`, noch verbucht es den verbrauchten Discovery-Trial in `trial_register.json` (beliebig viele stille Wiederholungsläufe bei `k_eff_phase3_consumed = 0` möglich). Zudem übergibt `run_s2_discovery.ts:138` stets beide `STRATEGIES` ohne `--strategy`-Filter, sodass `--unlock-holdout` scheitert, wenn nur *eine* der beiden Strategien Discovery besteht.
- **Minimaler Fix:** Vor `--execute-discovery` `spec_sha256` gegen `docs/research/phase3_preregistration.md` und `k_eff_phase3_consumed < k_eff_phase3_budget_max` fail-closed verifizieren, `k_eff_phase3_consumed` beim Discovery-Lauf fortschreiben und `--strategy` für Einzel-Holdout-Freischaltung ergänzen.

---

### `P1 HIGH`

#### `P1-01` — Risk-Drift & Over-Sizing zwischen Sizing (`entryRefPrice`) und SL-Anker (`entryFillPrice`)
- **Ort:** `research/phase3/lib/strategies.ts:338-363`, `research/phase3/lib/execution.ts:72, 91-95, 294`
- **Bug/Risiko:** `strategies.ts:344-347` berechnet `initialStopPrice` bereits aus `entryFillPrice = entryRefPrice * (1 + entrySlip)` (`entryFillPrice - slDistAbs` bzw. `entryFillPrice * (1 - slDistPct)`), übergibt an `sizeLongPosition` aber `entryRefPrice`, sodass `execution.ts:72` `stopDist = entryRefPrice - initialStopPrice = trueStopDist - entryRefPrice * entrySlip` rechnet. Beispiel (`T2_STRESS_CASCADE`, Rank 16–30, `entrySlip = 15 bps`, `slDistPct = 2.5 %`, `entryRefPrice = 100`): `entryFillPrice = 100.15`, `initialStopPrice = 97.64625`, reale SL-Distanz `2.50375`, aber `stopDist = 2.35375` (`-6.0 %`). Folgen:
  1. Kausaler Look-Ahead auf Post-Slippage-Fill beim Order-Sizing,
  2. `+6.4 %` zu große `rawQty`,
  3. `-6.0 %` zu kleines `actualRiskUsd` -> `+6.4 %` künstlich aufgeblähtes `tradeR`,
  4. verwässerter `0.60`-Underfill-Guard.
- **Minimaler Fix:** `qty` strikt ex-ante aus der ungefillten Referenz-SL-Distanz (`preFillStopDist = S2A ? slDistAbs : entryRefPrice * slDistPct`) berechnen; erst nach dem Fill `initialStopPrice` an `entryFillPrice` verankern und `actualRiskUsd = qty * (entryFillPrice - initialStopPrice)` setzen.

#### `P1-02` — `peakIntrabarEquityUsd` ignoriert Unrealized-Highs & Daily-Closes (`max_dd_intrabar_pct < max_dd_close_pct`, verspäteter `SAFE-04`-Trigger & Realized-Only `3.0x`-Cap)
- **Ort:** `research/phase3/lib/strategies.ts:235-255`, `research/phase3/lib/strategies.ts:322-396`
- **Bug/Risiko:** `updateIntrabarDrawdown` aktualisiert `peakIntrabarEquityUsd` ausschließlich mit `intrabarEq` (bewertet am `bar.low`) und realisierter `equityUsd` — niemals mit `bar.high` oder `closeEq` (`peakCloseEquityUsd` aus Zeile `608`). Steigt eine offene Position von `$1,500` auf `closeEq = $1,900` (in einer Kerze mit `low = entry`, sodass `peakIntrabarEquityUsd = $1,500` bleibt) und fällt am Folgetag auf `$1,410`, beträgt der reale Drawdown `25.79 %` (`>= 25 %` `SAFE-04`), während `updateIntrabarDrawdown` `6.00 %` meldet (`max_dd_intrabar_pct < max_dd_close_pct` und kein intrabar `SAFE-04`-Stopp). Zudem läuft `updateIntrabarDrawdown` erst nach der `toExecute`-Schleife (Same-Bar-SL von Kandidat 1 stoppt Kandidat 2/3 in derselben Stunde nicht), und `equityAtEntryUsd` für Sizing/`3.0x`-Notional-Cap (`strategies.ts:357`) ignoriert offene Unrealized-Verluste.
- **Minimaler Fix:** Vor der `bar.low`-Trough-Prüfung `peakIntrabarEquityUsd` mit der Mark-to-Market-Equity (`bar.high` bzw. mindestens `bar.open`/`bar.close`) aktualisieren, `SAFE-04` unmittelbar in `closePosition` prüfen und Mark-to-Market-Equity bei `bar.open` an `sizeLongPosition` übergeben.

#### `P1-03` — `WINDOW_END`-Schließung erfolgt erst nach Aufzeichnung der letzten `dailySeries`-Zeile (`final_eq_usd !== dailySeries[last].equityUsd`)
- **Ort:** `research/phase3/lib/strategies.ts:601-640`
- **Bug/Risiko:** Auf der letzten Discovery-Bar (`2024-11-30T23:00:00Z`, `isUtcDayClose === true`) schreibt Block 6 (`601-628`) den finalen `dailySeries`-Punkt mit ungefilltem `lastKnownClose` ohne Entry-/Exit-Fees, ohne Exit-Slippage und ohne aufgelaufenes `fundingUsd` offener Positionen. Erst *nach* Schleifenende bucht Block `631-640` (`WINDOW_END`) diese Kosten und Funding-Cashflows in `equityUsd` (`final_eq_usd`). Damit driften `dailySeries` und `final_eq_usd` auseinander, was `sharpe_daily`, `hac_t`, `max_dd_close_pct`, `g5_mc_*` sowie Gate 5/6 (`P0A`-Kombi) systematisch verzerrt.
- **Minimaler Fix:** Den `WINDOW_END`-Close-Out auf `isLastBar` *vor* Block 6 (`if (isUtcDayClose)`) ausführen, sodass `dailySeries[last].equityUsd === final_eq_usd` gilt.

#### `P1-04` — Statische Dez-2026-Instrument-Specs mit stillen Backfill-Defaults & fehlender `NaN`/`<= 0`-Validierung in `loadInstruments`
- **Ort:** `research/phase3/lib/pitLoader.ts:142-170`, `research/phase3/lib/execution.ts:97-119`, Upstream `src/server/research/bybitPublicPitClient.ts:274-279`
- **Bug/Risiko:** `pit_instruments` enthält keinen historischen PIT-Verlauf, sondern den beim Backfill gezogenen Bybit-Snapshot inkl. stiller Fallbacks in `bybitPublicPitClient.ts:274-279` (`minQty ?? 0.1`, `qtyStep ?? 0.1`, `tickSize ?? 0.0001`, `minNotionalUsd ?? 5`, `maxLeverage ?? 10`, `fundingIntervalMin ?? 480` — relevant insbesondere bei `status=Closed` Delistings). Zusätzlich prüft `loadInstruments` weder `Number.isFinite` noch `> 0`: bei `NaN` in `min_qty` oder `min_notional_usd` evaluieren `qty < NaN` und `notionalUsd < NaN` in `execution.ts:97, 109` fail-open zu `false`; `delivery_time_ms = 0` würde als `1970-01-01` (delisted) interpretiert.
- **Minimaler Fix:** In `loadInstruments` endliche Werte `> 0` für `minQty`, `qtyStep`, `tickSize`, `minNotionalUsd` hart per Throw erzwingen, `deliveryTimeMs <= 0` auf `null` normieren und Fallback-Kontrakte (`status = 'Closed'`) im Dry-Run-Report ausweisen.

---

### `P2 MEDIUM`

#### `P2-01` — `S2-B` Intrabar-`HARDWARE_SL` setzt `lastExitTsMs = ts` (Bar-Open) statt `asOfMs` (Bar-Close) und verkürzt den 24h-Cooldown um 1 Stunde
- **Ort:** `research/phase3/lib/strategies.ts:230, 304-306, 540`
- **Bug/Risiko:** Triggert der Hardware-SL intrabar innerhalb `[ts, ts + 1h)` (z. B. `12:50Z`), bucht `closePosition(pos, ts, ...)` `st.lastExitTsMs = 12:00Z`. Dadurch erlaubt `asOfMs - st.lastExitTsMs < DAY_MS` bereits am Folgetag um `12:00Z` (`23h` nach Bar-Close / `< 24h` nach realem SL-Fill) einen Re-Entry.
- **Minimaler Fix:** Für Nicht-Gap-Intrabar-SLs (`bar.open > pos.initialStopPrice`) `st.lastExitTsMs = asOfMs` setzen (Funding-Abrechnung bleibt konservativ bei `ts`).

#### `P2-02` — `G5` Block-Bootstrap ohne `intrabarScaleFactor` (`probScaledDd25Pct`) gegenüber `K=2`-Referenz
- **Ort:** `research/phase3/lib/metrics.ts:87-126` vs. `scripts/audit-fallc-k2-native.ts:435-438, 495`
- **Bug/Risiko:** Die Bootstrap-Mechanik (`mulberry32`, zirkuläre Blöcke, `365d`, `10_000` Pfade; eigener vorregistrierter Seed `42071` statt `42` in `K=2`) stimmt mit `K=2` überein, berechnet `P(MaxDD >= 25 %)` aber nur auf Daily-Close-Returns ohne den in `fallc_k2_native_audit.json` ausgewiesenen `intrabarScaleFactor = max(1, intrabarMaxDdPct / dailyCloseMaxDdPct)`. Bei mehrwöchigen `S2-A`-Positionen mit bis zu `18 %` SL-Distanz unterschätzt dies das intrabar `SAFE-04`-Tail-Risiko.
- **Minimaler Fix:** Zusätzlich `g5_mc_b5_scaled_pct` und `g5_mc_b30_scaled_pct` analog zu `probScaledDd25Pct` in `audit-fallc-k2-native.ts` ausgeben.

#### `P2-03` — `--dry-run-schema` 1h-Monatsgrenzen-Drift, fehlender `lastFundingRate < 0`-Filter & `S2-B`-Sparsity-Warnsignal
- **Ort:** `research/phase3/lib/pitLoader.ts:457-471`
- **Bug/Risiko:** `runDryRunSchema` nutzt `formatUtcMonthKey(b.open_time)` statt `formatUtcMonthKey(asOfMs)` (`strategies.ts:472`), zählt Warmup-Stunden (`2022-12-01..15`) mit und prüft nur `cumFund24h <= -0.001` ohne `lastFundingRate < 0` (`strategies.ts:551`). **Frühwarnung für `S2-B`:** Da `cumFund24h` ein rollierendes 24h-Fenster auf 1h-Takt ist, erzeugt *ein einziges* negatives 8h-Funding-Event ~16–24 aufeinanderfolgende Trefferstunden und tritt im Bullen-/Erholungsmarkt `2023–2024` auf `PIT Top-30` stark querschnittlich geclustert auf (`maxConcurrent = 3` verwirft parallele Signale > Slot 3, plus `24h`-Cooldown, `Close > HIGH_12H && Close > EMA_24H` und `ATR_14D/Close <= 12 %`). Rohe `s2b_neg_fund_hours_top30` überschätzen unabhängige Trade-Episoden um Faktor `> 20x` — akutes Sparsity-Abort-Risiko (`n_trades < 40`).
- **Minimaler Fix:** In `runDryRunSchema` `formatUtcMonthKey(asOfMs)`, `asOfMs >= S2B_MIN_ENTRY_MS` und `lastFundingRate < 0` anwenden sowie de-geclusterte Episoden (`distinct_neg_fund_days` / `distinct_symbol_episodes_24h`) ausgeben.

---

## 3. Pflicht-Testfälle vor `--execute-discovery`

1. **Ex-Ante-Sizing unter Entry-Slippage (`P1-01`):** Integrations-Test über `runStrategySimulation` mit `T2_STRESS_CASCADE` (`entrySlip = 15 bps`, `slDistPct = 2.5 %`), der beweist, dass `qty` exakt aus der Pre-Slippage-Distanz berechnet wird, `actualRiskUsd === qty * (entryFillPrice - initialStopPrice)` gilt und ein Trade mit `0.59` ex-ante Fill-Ratio nicht durch Slippage-Schrumpfung am `0.60`-Guard vorbeirutscht.
2. **Native `K=2`-Dump-Kompatibilität, Fail-Closed Gates 5/6 & `WINDOW_END`-Equity-Parität (`P0-01`, `P1-03`):** Test von `loadP0ADailyDump` + `evaluateDiscoveryGates1500` mit dem realen `{ date, dailyRetPct }`-Schema aus `artifacts/fallc_k2_daily_c1_vip0.json` (inkl. Throw bei leerem Overlap und `all_evaluated_passed === false` bei `p0a === null`) sowie Assertion `dailySeries.at(-1)!.equityUsd === metrics.final_eq_usd` bei offenen `WINDOW_END`-Positionen.
3. **`S2-B` Fail-Closed nach invalidem 1D-Tag & Intrabar-Peak-`SAFE-04` (`P0-02`, `P1-02`):** Simulationstest, in dem (a) Tag `D` nur `21` 1h-Bars hat und `S2-B` am gesamten Folgetag `D+1` `0` Entries mit `REJECT_INVALID_1D_BAR` liefert (kein `ATR_14D`-Forward-Fill), und (b) eine offene Gewinnposition nach Mark-to-Market-Peak `>= 25 %` intrabar zurückfällt, `max_dd_intrabar_pct >= max_dd_close_pct` erfüllt und `SAFE-04` sofort im selben Bar alle weiteren `pendingEntries` blockiert.

---

## Delta-Audit (Commit b5ce51b)
- **Status:** 13/14 PASS (`P0-01..P0-04`, `P1-01`, `P1-03..P1-04`, `P2-01..P2-03`, `Tests 12–14`).
- **Einziger offener Blocker (`P1-02`):** Multi-Position-MtM-Regression in `closePosition` bei `WINDOW_END` (Realized-Only-Fallback) und `asOfMs`-`CONTRACT_DELISTED` (`bar.open` statt `bar.close`).
- **Behebung:** `computeMtMEquityAtClose` + `markAt: 'close'` in `research/phase3/lib/strategies.ts` sowie Multi-Position-`WINDOW_END`- & `asOfMs`-Delist-Assertions in Test 13.
