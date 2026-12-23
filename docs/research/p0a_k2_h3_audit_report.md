# Phase 0a Audit Report — H3 Risk-Parity Fix, Isolierte P5-Guards & `P0A`-Korrelations-Baseline

- **Status:** `READY_FOR_LOCAL_MAC_RUN` (Fall B — Cloud-VM ohne lokale `data/research_pit_48m.sqlite`)
- **Branch:** `research/fallc-trial-k2-e1-top15` (Basis-Commit `452bd8a`)
- **Gate:** `GATE_PROD_UNTOUCHED = ACTIVE` (keine Änderungen an `src/`, `server.ts`, `research/phase3/**`, `docs/research/phase3_preregistration.md` oder `docs/research/trial_register.json`)
- **Preregistration SHA-256:** `b632110d7e9046c9d80e12aef936d4f5955cda2237c9f43e6a9e90e263f69095` (unverändert)

---

## 1. Forensische Fundstellen (Read-Only `file:line`-Nachweise)

### 1.1 H3 Risk-Parity-Bug in der nativen `K=2`-Referenz (`a24169d`)
- **`src/server/config/runtimeConfig.ts:18-19`:** `DEFAULT_RUNTIME_CONFIG` definiert `riskPct: 0.75` (`0,75 %`) und `s4bRiskPct: 0.75` (`0,75 %`).
- **`src/server/execution/executionEngineV7.ts:1710`:** Das Live-/Replay-Sizing liest sleeve-spezifisch:
  ```ts
  const baseRiskPct = sleeve === 'S4B_XSEC' ? config.s4bRiskPct : config.riskPct;
  ```
- **`scripts/audit-fallc-k2-native.ts:796-813` (Zeile `803`), `scripts/benchmark-fallc-k2.ts:422-438` (Zeile `430`), `scripts/benchmark-fallc-k1.ts:404`:** `buildK2Config()` setzt lediglich `riskPct: 0.5` (`0,50 %` = `0.005`), **lässt `s4bRiskPct` jedoch ungesetzt**. Beim Merge gegen `DEFAULT_RUNTIME_CONFIG` erbte `S4B_SHORT` still `s4bRiskPct: 0.75` (`0,75 %` = `0.0075`), d. h. **1,5x** des `E1_PURE`-Risikobudgets.
- **Isolierter Phase-0a-Fix:** [`resolveExplicitSleeveRiskPct`](../../research/phase0a/lib/p5Guards.ts) erzwingt explizite positive Fraktionen für `e1RiskPct` und `s4bRiskPct` ohne stillen `0.0075`-Default.

### 1.2 Phase-3-Konsumenten-Vertrag (Read-Only verifiziert)
- **`research/phase3/run_s2_discovery.ts:40-55` (`loadP0ADailyDump`):** Akzeptiert `{ days: Array<{ dayKey: string; dailyReturn: number; activeSymbols?: string[] }> }` (Typ `P0ADailyDump` in `research/phase3/lib/types.ts:145-151`).
- **`research/phase3/lib/metrics.ts:191-248` (`computeP0AComparison`):**
  - `dayKey`: UTC-Tagesdatum `YYYY-MM-DD` (identisch zu `formatUtcDayKey` in `research/phase3/lib/pitLoader.ts:34-39`).
  - `dailyReturn`: dezimale Tagesrendite (nicht in Prozentpunkten).
  - `activeSymbols`: Array der am jeweiligen UTC-Tag offenen/gehaltenen Symbole — zwingend erforderlich, damit `netted_conflict_count` (`metrics.ts:218-224`) deterministisch berechnet wird und nicht `null` bleibt.
- **Verifikation:** Unit-Test #6 in [`research/phase0a/__tests__/p0a_invariants.test.ts`](../../research/phase0a/__tests__/p0a_invariants.test.ts) validiert den von [`buildP0ADailyExport`](../../research/phase0a/lib/p0aEngine.ts) erzeugten JSON-Export 1:1 direkt gegen `computeP0AComparison` aus `research/phase3/lib/metrics.ts`.

---

## 2. Read-Only-Patch-Tickets für Phase 1 (spätere Live-/Prod-Fixes)

> **Hinweis:** Alle 4 Fixes sind für Phase 0a vollständig isoliert unter [`research/phase0a/lib/p5Guards.ts`](../../research/phase0a/lib/p5Guards.ts) umgesetzt. Die folgenden Tickets dokumentieren die exakten Stellen für den separaten Phase-1-Prod-PR (aktuell unter `GATE_PROD_UNTOUCHED` unangetastet).

### Ticket P5.1 — Echte 4-Wege-USD-Konservierung statt Tautologie
- **Fundstelle:** `src/server/research/costModel.ts:193-209` (`assertFourWayRConservation`) und `src/server/research/costModel.ts:309-319` (`decomposePosition4WayR`).
- **Ist-Bug:** `decomposePosition4WayR` setzt `net_true_R = gross_price_R + fee_slippage_R + funding_R` (Zeile `312`) und übergibt genau diese abgeleitete Summe an `assertFourWayRConservation` (Zeilen `315-319`). Dadurch wird lediglich `(a + b + c) - (a + b + c) === 0` geprüft — echte USD-Drifts gegenüber dem unabhängigen Börsen-`realisedPnlUsd` werden nicht erkannt.
- **Soll-Verhalten:** Gegen unabhängige Cashflows (`entryPrice`, `exitPrice`, `qty`, `feesUsd`, `fundingUsd`) sowie den unabhängig abgerechneten `pos.realisedPnlUsd` prüfen (`|grossUsd - feeSlipUsd + fundingUsd - realisedPnlUsd| <= 1e-6` bzw. Rundungstoleranz nach Entfernung der `toFixed(4)`-Zwischenrundung in `reconcilerWatchdog.ts:861`).
- **Testfall:** Deterministischer Trade inkl. positivem/negativem Funding besteht; künstlich injizierter Drift von `0.01 USD` auf `realisedPnlUsd` wirft fatalen Fehler (`P5_1_USD_CONSERVATION_VIOLATION`).

### Ticket P5.2 — Ungekappte Funding-Pagination mit Cursor & Dedupe
- **Fundstelle:** `src/server/verification/bybitV5DigitalTwin.ts:1967-2010` (`handleGetTransactionLog`, speziell Zeile `1972` `limit = Math.min(50, ...)` + Zeile `1997` `.slice(0, limit)` + Zeile `2009` `nextPageCursor: ''`) sowie `src/server/execution/bybitV5Client.ts:985-1042` (`getFundingSettlements`, Zeile `999` hartes `page < 5`-Limit ohne Deduplizierung/Truncation-Guard).
- **Ist-Bug:** Der Digital Twin schneidet bei `50` Einträgen hart ab und liefert immer `nextPageCursor: ''`. Der V5-Client bricht nach 5 Seiten still ab und dedupliziert überlappende Cursor-Ränder nicht.
- **Soll-Verhalten:** Echte Offset-/Cursor-Pagination im Digital Twin; fail-closed Abbruch im Client, falls eine volle Seite (`list.length >= limit`) ohne `nextPageCursor` zurückkommt, ein Cursor loopt oder ein `id`-Duplikat mit abweichendem Betrag auftritt.
- **Testfall:** `135` Funding-Settlements in `50`er-Seiten (inkl. überlappendem Rand-Duplikat) werden vollständig und duplikatfrei aufsummiert; volle `50`er-Seite ohne `nextPageCursor` wirft fail-closed (`P5_2_FUNDING_TRUNCATION_ERROR`).

### Ticket P5.3 — Exaktes Delisting-Labeling statt `BYBIT_HARDWARE_EXIT`-Maskierung
- **Fundstelle:** `src/server/verification/bybitV5DigitalTwin.ts:537` (schreibt `execType: 'Settle'`), `src/server/execution/reconcilerWatchdog.ts:821-875` (`fetchRealizedExitAccounting` ignoriert `rec.execType`), `src/server/execution/reconcilerWatchdog.ts:2104, 2230, 2323` (`reconcileAutoLive` setzt pauschal `forcedState?.reason ?? 'BYBIT_HARDWARE_EXIT'`).
- **Ist-Bug:** Zwangsabwicklungen bei Contract-Delisting (`execType === 'Settle'`) werden als normaler Hardware-Stop (`BYBIT_HARDWARE_EXIT`) gelabelt und verfälschen Stop-Slippage- sowie Exit-Attributionen.
- **Soll-Verhalten:** `fetchRealizedExitAccounting` propagiert `execType` (z. B. `hasSettleExecType: matching.some((r) => r.execType === 'Settle')`); `reconcileAutoLive` klassifiziert `execType === 'Settle'` sowie Exits am harten Kontrakt-Datenende deterministisch als `CONTRACT_DELISTED`.
- **Testfall:** `execType='Settle'` und Position am harten Datenende liefern `CONTRACT_DELISTED`; regulärer Hardware-Stop (`execType='Trade'`) liefert `BYBIT_HARDWARE_EXIT`.

### Ticket P5.4 — PIT-Recency-Guard & Stale-Candle-Freeze-Schutz
- **Fundstelle:** `src/server/research/pitUniverse.ts:246-259` (`resolvePitUniverseForTs`) & `265-280` (`resolvePitRankMapForTs`) sowie `src/server/verification/fullStackReplay.ts:592-607` (`passBarsDirectlyToScan: true`, Zeile `598` `binarySearchBarAtOrBefore(a1, prevBarOpenMs)`).
- **Ist-Bug:** Bei fehlendem Monats-Key fällt `resolvePitUniverseForTs` still beliebig weit auf den letzten älteren Monat zurück. Bei `passBarsDirectlyToScan: true` liefert `binarySearchBarAtOrBefore` still veraltete 1h-Kerzen für eingefrorene/gestoppte Symbole (`a1[idx1].open_time < prevBarOpenMs`).
- **Soll-Verhalten:** Fail-closed Fehler, wenn der PIT-Snapshot nicht zum aktiven UTC-Monat `M` passt (oder älter als `31d` ist) bzw. wenn unter `passBarsDirectlyToScan: true` die jüngste geschlossene 1h-Bar hinter `asOfMs - 3_600_000` zurückliegt.
- **Testfall:** Veraltete 1h-Bar (`1h` Rückstand) und veralteter PIT-Monats-Snapshot werfen fail-closed (`P5_4_STALE_CANDLE_FREEZE` / `P5_4_STALE_PIT_SNAPSHOT`); aktueller Stand passiert.

---

## 3. Ausführungsmatrix & Vergleichstabelle (Ausstehend: Lokaler Mac-Lauf)

> **Hinweis (Fall B):** Da `data/research_pit_48m.sqlite` auf dieser Cloud-VM nicht vorliegt, wurden **keine Platzhalter-Metriken** erzeugt und `docs/research/trial_register.json` bleibt unverändert auf `P0A_K2_H3_RISK_PARITY_BASELINE.status = "PENDING_EXECUTION"`.

| Variante | Preset | Startkapital | `e1RiskPct` | `s4bRiskPct` | Trades `n` | Final Eq (`$`) | Net Portfolio R | Net Trade R | PF | Daily Sharpe | HAC `t` | MaxDD Close / Intrabar | G5 `b=5` / `b=30` / Intrabar | Status |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `LEGACY_CONTROL` (Ref `a24169d`) | `C1_VIP0_BASE` | `$700` | `0.00500` | `0.00750` | `1.152` | `$1.387,48` | — | `+125,82` | `1,21` | `0,955` | `1,781` | `18,02 %` / `18,36 %` | `6,72 %` / — / `7,56 %` | Referenz |
| `LEGACY_CONTROL` (Ref `a24169d`) | `C2_POST_CASCADE` | `$700` | `0.00500` | `0.00750` | `1.151` | `$936,41` | — | `+66,49` | `1,11` | — | — | `20,77 %` / `21,20 %` | `16,00 %` / — / `17,34 %` | Referenz |
| `H3_EQUAL_RISK` (Primär `P0A`) | `C1_VIP0_BASE` | `$700` | `0.00500` | `0.00500` | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | Lokal ausführen |
| `H3_EQUAL_RISK` (Primär `P0A`) | `C2_POST_CASCADE` | `$700` | `0.00500` | `0.00500` | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | Lokal ausführen |
| `H3_EQUAL_RISK` (Phase-3 Ref) | `C1_VIP0_BASE` | `$1.500` | `0.00500` | `0.00500` | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | Lokal ausführen |
| `H3_EQUAL_RISK` (Phase-3 Ref) | `C2_POST_CASCADE` | `$1.500` | `0.00500` | `0.00500` | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | Lokal ausführen |
| `H3_VOL_PARITY` (Vergleich) | `C1_VIP0_BASE` | `$700` | `0.00593` | `0.00500` | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | Lokal ausführen |
| `H3_VOL_PARITY` (Vergleich) | `C2_POST_CASCADE` | `$700` | `0.00593` | `0.00500` | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | Lokal ausführen |
| `H3_VOL_PARITY` (Vergleich) | `C1_VIP0_BASE` | `$1.500` | `0.00593` | `0.00500` | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | Lokal ausführen |
| `H3_VOL_PARITY` (Vergleich) | `C2_POST_CASCADE` | `$1.500` | `0.00593` | `0.00500` | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | *PENDING* | Lokal ausführen |

---

## 4. Lokaler Mac-Ausführungsbefehl (mit echter `data/research_pit_48m.sqlite`)

```bash
git fetch origin research/fallc-trial-k2-e1-top15 && git pull --ff-only origin research/fallc-trial-k2-e1-top15
npx tsc --noEmit
node --import tsx --test research/phase0a/__tests__/p0a_invariants.test.ts
npx tsx research/phase0a/run_p0a_h3_baseline.ts --db=data/research_pit_48m.sqlite --update-register
```

Nach erfolgreichem Lauf liegen alle Exporte unter `artifacts/phase0a/` (inkl. `p0a_h3_equal_daily_1500_{c1_vip0,c2_cascade}.json` für `research/phase3/run_s2_discovery.ts --p0a-daily-c1 / --p0a-daily-c2`), und `P0A_K2_H3_RISK_PARITY_BASELINE` in `docs/research/trial_register.json` wird atomar auf `COMPLETED` gesetzt (bei unverändertem `k_eff_phase3_consumed = 0` und gesperrten `S2A_*`/`S2B_*`-Holdouts).
