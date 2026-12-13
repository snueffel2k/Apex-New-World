# Phase 0B Empirical Diagnostics — Research Briefing (`Apex v7.1 Pure Quant`)

> **Handoff- & Audit-Briefing** (gemäß [`docs/AI_STUDIO_CONTRACT.md`](../AI_STUDIO_CONTRACT.md) und [`AGENTS.md`](../../AGENTS.md)).
> **Status:** Null-DSR-Diagnose + Live-Härtung abgeschlossen (`0` Änderungen an Strategie-/Execution-Default-Parametern; `BAR_1H_MARK` bleibt bis zur expliziten Freigabe Opt-in). Baut direkt auf dem Second-Opinion-Review ([`2026-12-13-phase0a-review.md`](./2026-12-13-phase0a-review.md)) zu Phase 0A auf.

---

## 1. Kontext & Paritäts-Verifikation (`exitOnlyWick`)

- **Datensatz:** Identischer 22,6-Monats-Zeitraum (`2025-01-15T00:00:00Z` bis `2026-11-22T18:00:00Z`, `676.8` Tage, 40 Bybit Linear Perpetuals aus `APEX_V7_UNIVERSE`, reale Funding-Historie).
- **Train / Blind-OOS Split:** `Train Y1` (`< 2025-12-10T00:00:00Z`) vs. `Blind-OOS Y2` (`>= 2025-12-10T00:00:00Z`).
- **Baseline-Setup:** `$700` Startkapital, `CPPI=OFF`, `0.75%` E1 / `0.75%` S4B, `maxOpenSlots = 5`, `maxSameDir = 3`, `InvVol [0.60..1.30]`, `GUARD-2` (E1 Adverse Funding `>= +2.0bp`, S4B Max-SL `<= 4.5%`), `PostOnly`.
- **Behebung des Phase-0A-Wick-Artefakts:** In [`bybitV5DigitalTwin.ts`](../../src/server/verification/bybitV5DigitalTwin.ts) wurde `stepSymbolBar(..., { exitOnlyWick: true })` eingeführt, sodass synthetische LastPrice-Wicks (`±35 bps`) **ausschließlich** laufende Exits (`BYBIT_LASTPRICE_TICK`) berühren, aber keine künstlichen passiven PostOnly-Limit-Fills erzeugen.
- **Bit-Paritäts-Beweis (`R7_MARK_EXIT35BP === R5_MARK_0BP`):**
  - `R5_MARK_0BP` (`0bp` Wick): `712` Trades, Fill-Rate `82.8%` (`712` gefüllt / `148` abgelaufen), `$2287.98` Final Equity, `+161.45R`, Drift `$0.0005`, `0` Violations.
  - `R7_MARK_EXIT35BP` (`35bp`, `exitOnlyWick=true`): `712` Trades, Fill-Rate `82.8%` (`712` / `148`), `$2287.98` Final Equity, `+161.45R`, Drift `$0.0005`, `0` Violations — exakt `0` Trade- und `$0.00` Equity-Differenz.

---

## 2. Bereinigte 2×2 Chandelier × Exit-Wick-Faktormatrix

Alle Phase-0B-Replays schlossen mit `0` Orakel-Verstößen (`INV_01`–`INV_10`) und `<= $0.0005` Wallet/DB-Drift ab.

| Replay | Chandelier / Wick-Modus | Final Equity | Return / CAGR | MaxDD / Calmar | Trades (WR / Fill) | Total R / AvgR / PF | Train Y1 / Blind-OOS Y2 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| `R1_LTP_0BP` *(Phase 0A)* | `BYBIT_LASTPRICE_TICK` · `0bp` | `$2119.12` | `+202.73%` / `+81.74%` | `12.96%` / `6.31` | `712` (`40.9%` / `82.8%`) | `+151.31R` / `+0.2125R` / `1.44` | `+61.31R` (PF `1.34`) / `+90.00R` (PF `1.55`) |
| `R5_MARK_0BP` | `BAR_1H_MARK` · `0bp` (`exitOnlyWick`) | `$2287.98` | `+226.85%` / `+89.41%` | `12.86%` / `6.95` | `712` (`40.9%` / `82.8%`) | `+161.45R` / `+0.2268R` / `1.49` | `+67.37R` (PF `1.39`, `t=2.09`) / `+94.08R` (PF `1.59`, `t=3.26`) |
| `R6_LTP_EXIT35BP` | `BYBIT_LASTPRICE_TICK` · `35bp` (`exitOnlyWick`) | `$764.46` | `+9.21%` / `+4.87%` | `23.28%` / `0.21` | `816` (`36.9%` / `82.5%`) | `+14.95R` / `+0.0183R` / `1.04` | `+9.89R` (PF `1.05`, `t=0.34`) / `+5.06R` (PF `1.03`, `t=0.20`) |
| `R7_MARK_EXIT35BP` | `BAR_1H_MARK` · `35bp` (`exitOnlyWick`) | `$2287.98` | `+226.85%` / `+89.41%` | `12.86%` / `6.95` | `712` (`40.9%` / `82.8%`) | `+161.45R` / `+0.2268R` / `1.49` | `+67.37R` (PF `1.39`, `t=2.09`) / `+94.08R` (PF `1.59`, `t=3.26`) |
| *Ref `R3_LTP_35BP` (Phase 0A)* | *`BYBIT_LASTPRICE_TICK` · `35bp` sym.* | *`$1030.55`* | *`+47.22%` / `+23.20%`* | *`20.97%` / `1.11`* | *`908` (`38.4%` / `98.2%`)* | *`+59.55R` / `+0.0656R` / `1.14`* | *`+24.42R` (PF `1.12`) / `+35.14R` (PF `1.16`)* |
| *Ref `R4_MARK_35BP` (Phase 0A)* | *`BAR_1H_MARK` · `35bp` sym.* | *`$2448.20`* | *`+249.74%` / `+96.46%`* | *`13.68%` / `7.05`* | *`789` (`40.9%` / `98.4%`)* | *`+172.63R` / `+0.2188R` / `1.48`* | *`+75.81R` (PF `1.42`) / `+96.83R` (PF `1.54`)* |

### Sleeve-Aufschlüsselung (Phase 0B)

| Replay | `E1_PURE` (All / Train Y1 / OOS Y2) | `S4B_XSEC` (All / Train Y1 / OOS Y2) |
| :--- | :--- | :--- |
| `R5_MARK_0BP` / `R7_MARK_EXIT35BP` | `285` Trades, `+52.15R` (PF `1.40`, `t=2.09`) · Train `125` / `+22.00R` (PF `1.39`) · OOS `160` / `+30.14R` (PF `1.41`) | `427` Trades, `+109.30R` (PF `1.54`, `t=3.10`) · Train `231` / `+45.36R` (PF `1.39`) · OOS `196` / `+63.94R` (PF `1.75`) |
| `R6_LTP_EXIT35BP` | `328` Trades, `+8.46R` (PF `1.06`, `t=0.37`) · Train `140` / `+8.60R` (PF `1.13`) · OOS `188` / **`-0.14R`** (PF `1.00`) | `488` Trades, `+6.49R` (PF `1.03`, `t=0.21`) · Train `255` / `+1.29R` (PF `1.01`) · OOS `233` / `+5.20R` (PF `1.05`) |

**Kernaussage 2×2-Matrix:**
1. Die Eliminierung künstlicher Entry-Wick-Fills verschärft den Befund gegen `BYBIT_LASTPRICE_TICK`: `R6_LTP_EXIT35BP` bricht von `$2119.12` (`+151.31R`) auf **`$764.46` (`+14.95R`, CAGR `+4.87%`, MaxDD `23.28%`, `E1 OOS -0.14R`)** ein — die in Phase 0A scheinbar verbliebenen `+59.55R` (`R3`) waren zu rund `75%` durch überzogene Entry-Fills (`98.2%` statt `82.5%`) subventioniert.
2. **`BAR_1H_MARK` (`R5`/`R7`)** übertrifft selbst die wick-freie `BYBIT_LASTPRICE_TICK`-Baseline (`R1`: `+151.31R`, `$2119.12`) konsistent in Train (`+67.37R` vs. `+61.31R`) und OOS (`+94.08R` vs. `+90.00R`) bei `+161.45R` (`$2287.98`, Calmar `6.95`).
3. **Ehrlicher Vorbehalt für Live:** Im echten Orderbuch ist auch der Bybit-Mark-Price bei Flash-Kaskaden nicht völlig glatt (Basis-/Index-Gap-Bewegung), und `BAR_1H_MARK` ersetzt tick-basierte Hardware-Trailing-Updates durch stündliches Stop-Loss-Ratcheting.

---

## 3. `BAR_1H_MARK` `chandelierAlreadyBreached` Forced-Exit-Analyse (`R5`/`R7`)

- **Häufigkeit:** `15` von `712` Trades (`2.1%`) wurden über den Sofort-Market-Exit `v7-ch_...` (`chandelierAlreadyBreached`) geschlossen (`5` in `E1_PURE`, `10` in `S4B_XSEC`); `648` Trades schlossen über den ruhenden `MarkPrice`-Hardware-SL und `49` über Time-Stop.
- **Payoff-Profil der `15` Forced-Exits:** `15 / 15` (`100%`) waren tiefe Gewinner mit Gesamt **`+67.02R`**, Ø **`+4.4678R`** (`t = 8.00`; `E1_PURE`: `n=5`, `+16.15R`, Ø `+3.2310R`; `S4B_XSEC`: `n=10`, `+50.86R`, Ø `+5.0862R`). Es traten ausschließlich typische Blow-Off-Stunden auf, in denen der Kurs noch innerhalb derselben Stundenkerze stark anzog und unter das neu berechnete 1h-Chandelier-Stop-Niveau zurückfiel.
- **Stop-Slippage-Vergleich & Interpretations-Hinweis:**
  - Ruhende Hardware-SLs (`n=648`): Median **`+3.97 bp`**, P95 **`+5.81 bp`**, Mean `+3.62 bp`.
  - Forced `v7-ch_`-Exits (`n=15`): `stopSlippageBps` weist rechnerisch Median `-298.46 bp` (Mean `-392.72 bp`) aus. **Wichtig:** Dies ist *keine* kostenlose positive Market-Slippage — `computeStopSlippageBps` misst den Exit-Preis gegen das *vorherige* aktive Stop-Loss-Level (`lastActiveStopPrice` vor der Blow-Off-Kerze), das noch deutlich tiefer lag als `candidateChandelierSl`. Die `15` Exits tragen reell die volle Taker-Gebühr (`~5.5 bp`) + Twin-Market-Slippage.

---

## 4. `B1`: `GUARD-2` Adverse Funding `baselineBps = 1.0` vs. `0.0` (Counterfactual-Split)

Geprüft wurden alle `E1_PURE`-Signale nach `ALL40_40PCT`-Breadth-Filter mittels kausaler 1h-Phantom-Simulation (inkl. `115` historischer Signale auf `< 480m` Funding-Intervallen mit N/8-Normierung):

| Funding-Veto-Gruppe | Seite | Signale (Gefüllt / Offen-Abgel.) | ALL (`Total R` / `AvgR` / `PF` / `t`) | Train Y1 (`N` / `Total R` / `PF`) | Blind-OOS Y2 (`N` / `Total R` / `PF`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Aktuell `baseline=1.0` (`>= +3.0bp` L / `<= -1.0bp` S) | `LONG` | `0` (`0`) | `—` | `—` | `—` |
| Aktuell `baseline=1.0` | `SHORT` | `179` (`173` gefüllt) | `-3.42R` / `-0.0198R` / `0.96` (`t=-0.22`) | `59` / `-3.58R` / `0.89` | `114` / `+0.16R` / `1.00` |
| Symmetrisch `baseline=0.0` (`>= +2.0bp` L / `<= -2.0bp` S) | `LONG` | `0` (`0`) | `—` | `—` | `—` |
| Symmetrisch `baseline=0.0` | `SHORT` | `76` (`74` gefüllt) | **`-6.85R`** / `-0.0926R` / **`0.82`** (`t=-0.71`) | `27` / `-2.87R` / `0.81` | `47` / **`-3.98R`** / **`0.82`** |
| Delta-Band `LONG` (`+2.0 .. +3.0bp`, neu geblockt bei `0.0`) | `LONG` | `0` (`0`) | `—` | `—` | `—` |
| Delta-Band `SHORT` (`-2.0 .. -1.0bp`, freigegeben bei `0.0`) | `SHORT` | `103` (`99` gefüllt) | `+3.43R` / `+0.0346R` / `1.07` (`t=+0.28`) | `32` / `-0.71R` / `0.96` | `67` / `+4.14R` / `1.14` |

**Bewertung:**
- **`LONG` bleibt bei beiden Schwellen bei `0` Vetos** (E1-Pullbacks LONG treten auf, nachdem extremes positives Funding bereits unter `+2.0bp` abgekühlt ist).
- **Stark negatives Funding (`<= -2.0bp`, `baseline=0.0`)** ist in Train (`PF 0.81`) **und** OOS (`PF 0.82`, insgesamt `-6.85R`) klar schädlich — das Funding-Veto auf `SHORT` bei Extremwerten schützt messbar.
- Das Zwischenband (`-2.0bp .. -1.0bp`) liefert im Delta `+3.43R` (`PF 1.07`, `t = +0.28`) und liegt tief im statistischen Rauschen. Es besteht kein akuter Handlungsbedarf (`baselineBps = 1.0` bleibt unverändert; optionaler Clean-up-Kandidat `H-FUND-SYM` für spätere Evaluierung).

---

## 5. `B2`: `E1_PURE` `SHORT` & `LONG` nach 20d Market-Breadth-Buckets (auf `R1`)

*(Bucket-Zuordnung über den 20d `all40BullShare` zur Fill-Stunde; die `3` SHORT-Fills in `60-100%` entstehen durch Überschreiten der `60%`-Schwelle zwischen Signal- und Fill-Stunde.)*

| Market Breadth (`all40BullShare`) | `E1 SHORT` (`N` / `WR` / `Total R` / `AvgR` / `PF`) | `SHORT` Train Y1 / OOS Y2 | `E1 LONG` (`N` / `WR` / `Total R` / `AvgR` / `PF`) | `LONG` Train Y1 / OOS Y2 |
| :--- | :--- | :--- | :--- | :--- |
| `00–20%` | `93` / `43.0%` / **`+16.88R`** / `+0.1815R` / `1.41` | `+2.01R` (`n=49`) / **`+14.87R`** (`n=44`, PF `1.84`) | `0` | `—` |
| `20–35%` | `26` / `34.6%` / `-1.67R` / `-0.0643R` / `0.88` | `+0.96R` (`n=7`) / `-2.63R` (`n=19`) | `0` | `—` |
| `35–40%` | `3` / `66.7%` / `-0.45R` / `-0.1501R` / `0.58` | `-1.07R` (`n=1`) / `+0.62R` (`n=2`) | `0` | `—` |
| `40–50%` | `8` / `12.5%` / `-2.34R` / `-0.2919R` / `0.62` | `-6.17R` (`n=6`) / `+3.83R` (`n=2`) | `16` / `56.3%` / **`+10.63R`** / `+0.6645R` / `2.58` | `+5.77R` (`n=5`) / `+4.86R` (`n=11`) |
| `50–60%` | `18` / `50.0%` / `+0.40R` / `+0.0223R` / `1.06` | `+2.57R` (`n=8`) / `-2.17R` (`n=10`) | `16` / `18.8%` / `-5.24R` / `-0.3275R` / `0.46` | `-1.37R` (`n=4`) / `-3.87R` (`n=12`) |
| `60–100%` | `3` / `33.3%` / `-1.96R` / `-0.6533R` / `0.06` | `-0.90R` (`n=2`) / `-1.06R` (`n=1`) | `103` / `40.8%` / **`+28.59R`** / `+0.2776R` / `1.61` | `+14.80R` (`n=44`) / `+13.79R` (`n=59`) |

**Bewertung:** `E1_PURE SHORT` trägt seinen Alpha-Kern in tiefen Bären-Phasen (`00–20%`, `+16.88R`, OOS PF `1.84`). Die Übergangszone `20–60%` liegt bei `n=55` kumuliert leicht im Minus (`-4.06R`), weist pro Einzelsegment (`n=3..26`) aber viel zu kleine Fallzahlen für ein Out-of-Sample-sicheres Schwellen-Tuning auf -> **keine Änderung am Breadth-Threshold**.

---

## 6. `B3`: `D0.4c` Cross-Sleeve `INV_03`-Kollisions-Deep-Dive (`n = 67`)

Aufschlüsselung aller `67` `E1_PURE`-Signale aus Phase 0A, die durch eine bereits aktive `S4B_XSEC`-Position auf demselben Symbol blockiert wurden:

| Gruppe | Blockierte `E1` | `E1` Counterfactual ALL (`WR` / `Total R` / `PF` / `t`) | `E1` Train Y1 vs. OOS Y2 | Aktive `S4B`-Positionen (`Unique N` / `WR` / `Total R` / `AvgR` / `PF` / `t`) |
| :--- | ---: | :--- | :--- | :--- |
| **`SAME_DIRECTION`** | **`67` (`100%`)** | `49.3%` / `+28.60R` / `2.37` / `t=2.44` | Train `45`: `+23.88R` (PF `2.94`, `t=2.35`) · OOS `22`: `+4.72R` (AvgR `+0.2144R`, PF `1.55`, **`t=0.81`**) | `53` / **`81.1%`** / **`+99.88R`** / **`+1.8846R`** / **`20.67`** / **`t=6.17`** |
| `OPPOSITE_DIRECTION` | `0` (`0%`) | `—` | `—` | `—` |

**Empirischer Schlussstrich:** `100%` (`67/67`) aller Kollisionen waren **gleichgerichtet** (`SAME_DIRECTION`), und auf exakt diesen `53` laufenden `S4B`-Positionen lag der realisierte Gewinner-Anteil bereits bei **`81.1%` (`+99.88R`, PF `20.67`, `t=6.17`)**. Zudem schrumpft das unkorrigierte OOS-Counterfactual auf `n=22` / `+4.72R` (`t=0.81`). Das beweist den vermuteten Trend-Survival- & Doppelzählungs-Bias eindeutig — `INV_03` (`1` Position/Pending pro Symbol) bleibt unverrückbar.

---

## 7. Abgeschlossene Live-Härtung (Workstream 1) & Phase-1-Empfehlung

### Bereits umgesetzt (Null-DSR, `108/108` Tests grün)
1. **MarkPrice-Kline-Härtung für `BAR_1H_MARK`:**
   - [`BybitV5Client.getMarkPriceKlines`](../../src/server/execution/bybitV5Client.ts) ruft `/v5/market/mark-price-kline` direkt ab (unterstützt im [`BybitV5DigitalTwin`](../../src/server/verification/bybitV5DigitalTwin.ts) mit Fallback auf 1h-Klines).
   - [`ReconcilerWatchdog`](../../src/server/execution/reconcilerWatchdog.ts) prüft Stundengrenzen-Frische (`last.open_time >= expectedLatestClosedOpen`), nutzt dedizierten `markPriceBars1hCache` und fängt `retCode 10001`/MarkPrice-TOCTOU-Races beim Ratcheting unmittelbar per `executeForcedReduceOnlyExit` ab (`executionLifecycle.test.ts` + `digitalTwinContract.test.ts`).
2. **Sleeve-getrennte Execution-Telemetrie (`E1_PURE` vs. `S4B_XSEC`):**
   - `winnerMissRatePct`, `loserMissRatePct`, `missedWinsCount`, `potentialWinsCount`, `stopSlippageMedianBps`, `stopSlippageP95Bps` und `stopSlippageSampleSize` pro Sleeve in [`types.ts`](../../src/shared/types.ts), [`SqliteStoreV7.getMissedFillStatsBySleeve`](../../src/server/db/sqliteStoreV7.ts), [`evaluateLiveDrift`](../../src/server/quant/attributionEngine.ts), [`apiRoutes.ts`](../../src/server/routes/apiRoutes.ts), [`weekly-quant-report.ts`](../../scripts/weekly-quant-report.ts) und [`ScannerForensicsTab.tsx`](../../src/components/ScannerForensicsTab.tsx).

### Klare Empfehlung für Phase 1
- **Kandidat #1 (höchster erwarteter Nutzen, `0` neue Strategie-Parameter):** **`CHANDELIER_MODE=BAR_1H_MARK`** zunächst als Opt-in auf `AUTO_LIVE · DEMO` über **2–4 Wochen** aktiv beobachten (`Stop-Slippage`, `Winner-Miss` je Sleeve und `v7-ch_`-Exits in Live-Telemetrie verifizieren), bevor der System-Default von `BYBIT_LASTPRICE_TICK` umgestellt wird.
- **Unverändert belassen:** `CPPI=OFF`, `INV_03` (`1` Position/Symbol), `E1 SHORT`, `GUARD-2` Funding-`baselineBps=1.0` und fixer `120h`/`140h` Time-Stop.
