# Phase 0C — Kausale Universums-Zerlegung, Equity-Drag-Forensik & Mainnet-Gates (`Apex v7.1 Pure Quant`)

> **Handoff- & Audit-Briefing** (gemäß [`docs/AI_STUDIO_CONTRACT.md`](../AI_STUDIO_CONTRACT.md) und [`AGENTS.md`](../../AGENTS.md)).
> **Status:** Abgeschlossene **Null-DSR-Diagnose** (`0` Änderungen an `src/`, `0` Parameter-Tuning). Setzt das Second-Opinion-Review ([`2026-12-14-phase0b-extended-review.md`](./2026-12-14-phase0b-extended-review.md)) zu [`2026-12-14-phase0b-extended-briefing.md`](./2026-12-14-phase0b-extended-briefing.md) vollständig um (`F1`–`F5`, Overlap-Zerlegung & `G1`–`G5`-Scorecard).

---

## 1. Executive Summary & Szenario-Verdikt (`G1`–`G5`)

- **Verdikt: Szenario 3 (`SZENARIO_3_NEITHER_F1_NOR_F2_PASSES_ALL_G1_G5`) — Mainnet bleibt gesperrt!**
  Weder das kausale Reife-Universum **`F1_CAUSAL_MATURE40`** (`1 / 5` Gates) noch die Pre-2021-Major-Kontrolle **`F2_MAJ10_PURE`** (`0 / 5` Gates) noch das rohe 30d-PIT (`U1_PIT_48M`: `0 / 5` Gates) erfüllen den 5-Punkte-Mainnet-Kriterienkatalog `G1`–`G5` (`Sharpe >= 0,80`, `PSR(Lo) >= 95%`, `t >= 2,0`, beide 24M-Eras `PF >= 1,15`, beide Sleeves `PF >= 1,10`, `AvgR >= +0,12R`, 1J-MC `P(DD >= 25%) <= 15%`).
- **Haupterkenntnis 1 (`F1` vs. `U1` — Reife + Hysterese verdoppelt R auf `+107,92R`):**
  Durch den rein kausalen Wechsel von rohem 30d-Umsatz (`U1_PIT`: `303` Symbole, `10,66` Zugänge/Monat) auf `>= 180d` Listing-Reife + `180d` Median-Umsatz + `Top-40/Top-50`-Hysterese (`F1`: `93` Symbole, `1,21` Zugänge/Monat) steigt das 48M-Ergebnis von `+42,38R` (`$707,54`, CAGR `+0,27%`, Sharpe `0,14`) auf **`+107,92R` (`$1.105,05`, `+57,86%`, CAGR `+12,08%`, Sharpe `0,57`, `PSR(Lo) 87,83%`, `t = +1,88`)**. **`E1_PURE` dreht dabei von `-10,56R` (`PF 0,97`) auf `+60,04R` (`PF 1,19`, positiv in jedem der 4 Kalenderjahre 2023–2026)**, während `S4B_XSEC` `+47,88R` (`PF 1,10`) hält -> Gate **`G3` (`>= 1,10` je Sleeve) in `F1` bestanden**.
- **Haupterkenntnis 2 (`F2_MAJ10_PURE` — Pure-Majors widerlegt):**
  Ein starrer Fokus auf `10` Pre-2021-Majors (`MAJ10_SYMBOLS`, `MAJ10_50PCT`, `minQuorum = 8`) zerstört das System (`-17,14R`, `$442,57`, CAGR `-10,82%`, MaxDD `52,15%`, Sharpe `-0,32`): `E1_PURE` liegt bei `-2,91R` (`PF 0,98`), und `S4B_XSEC` verliert über nur `10` hochkorrelierte Coins `-14,24R` (`PF 0,98`, in Era 2 `-41,04R`). Cross-Sectional-Momentum benötigt breite Universums-Dispersion (`40` Coins).
- **Haupterkenntnis 3 (`F4` — `InvVol [0.60..1.30]` arbeitet anti-zyklisch gegen Trend-Alpha):**
  In **allen** 48M-Läufen korreliert `inverseVolMultiplier` negativ mit `trueR` (`U1 -0,0374`, `U3 -0,0222`, `F1 -0,0479`, `F2 -0,0587`). In `U1` verdienen Trades mit hohem Vol-Regime (`invVol < 0,85x`) `+22,97R` (`PF 1,10`, `+$45,52`), während Ruhigmarkt-Trades (`invVol > 1,15x`, im Schnitt `1,27x` Risk) **`-34,32R` (`PF 0,90`, `-$263,36`)** verlieren. In `F1` frisst `InvVol` `-27,27R` an R-Gewicht (`+107,92R` -> `+80,65R`) und drückt die compounded Equity im Wasserfall von **`$1.435,51` (ohne InvVol) auf `$1.165,06` (`-$270,45` USD)**.
- **Haupterkenntnis 4 (`F3` / `F3U` Overlap-Zerlegung `2025-01 .. 2026-11`):**
  Von den `160,62R` Differenz zwischen `O3_STATIC` (`+159,56R`) und `O1_PIT` (`-1,06R`) entfallen bei vollem ungelatchtem Vergleich (`F3U_FROZEN_2024_12_UNLATCHED`: `+110,04R`, `$1.527,99`, Sharpe `1,57`, `PSR(Lo) 99,17%`, MaxDD `26,13%`) exakt **`+49,52R` (`~31%`) auf reinen Ex-Post Coin-Selection-Bias (`O3 - F3U`)** und **`+85,07R` (`F3U - U1[overlap]`, bzw. `+111,10R` vs. gelatchtem `O1`) auf 30d-Churn & Neulisting-Toxizität**. Im gelatchten `F3` stoppte `SAFE-04 25%` 2025 nach `183` Trades bei `25,79%` DD (`-26,24R`, `$569,74`) und verpasste die komplette `+136R`-Erholung.

---

## 2. Methodik, Datenbasis & Verifikations-Gates

- **Point-in-Time-Datenabdeckung (`100%` geschlossen):** Alle `93` Symbole von `F1_CAUSAL_MATURE40` und alle `40` Symbole von `F3_FROZEN_2024_12` wurden vorab geprüft; `EGLDUSDT` (`36.553` 1h-Bars, `6.257` Funding-Sätze) sowie `215.208` 1h-Bars + `40.719` Funding-Sätze über `32` Teil-Spans wurden lückenlos nachgeladen (`gapsF1Count = 0`, `gapsF3Count = 0`, insgesamt `305` Symbole mit voller 1h-/Funding-Historie).
- **Kausale Kontroll-Definitionen (alle `BAR_1H_MARK`, `0bp` Wick, `$700` Startkapital, `CPPI=OFF`, `GUARD-2` aktiv):**
  - **`F1_CAUSAL_MATURE40` (`48M: 2022-12-01 .. 2026-12-01`):** `maxEquityDdPct = 999` (ungelatcht für 48M-Messung), `ALL40_40PCT` (`minQuorum = 32`). Kausale Monatsselektion vor jedem `01.`: `launch_time <= monthStart - 180d`, aktiv (`delivery_time = 0` oder `> monthStart`), `>= 30` geschlossene 1D-Bars in `[monthStart - 180d, monthStart)`, gerankt nach **180d-Median-USDT-Tagesumsatz**, mit **`Top-40 rein / Top-50 raus`-Hysterese** (`93` einzigartige Symbole, `9` `Closed`-Kontrakte, Ø `1,21` Zugänge/Monat; `40/40` Symbole auf jeder Scan-Stunde).
  - **`F2_MAJ10_PURE` (`48M`):** `maxEquityDdPct = 999`, starres 10-Coin-Universum (`MAJ10_SYMBOLS`), `MAJ10_50PCT` (`minQuorum = 8` für Breadth, `invVol` & `S4B_XSEC`; `invVol` aktiv auf `99,95%` aller `2.179` Scan-Stunden).
  - **`F3_FROZEN_2024_12` / `F3U` (`22,6M Overlap: 2025-01-15 .. 2026-11-22`):** Kausaler `F1`-Snapshot zum `2025-01-01T00:00:00Z` (`40` Coins, `24/40` Überschneidung mit `APEX_V7_UNIVERSE`, `0` Delistings im Fenster). `F3` mit produktivem `SAFE-04 25%` (`DD=25,79%` Trigger), ergänzt durch ungelatchtes `F3U` (`maxEquityDdPct = 999`) zur sauberen Vollzeitraum-Zerlegung.
- **Integrität:** **60d-Paritäts-Gate (`2025-01-15 .. 2025-03-16`):** `checkedBreadth = 241 (breadthDiffs = 0)`, `checkedMaj10Breadth = 241 (maj10BreadthDiffs = 0)`, `checkedXsec = 61 (xsecDiffs = 0)`. Alle vier Replays (`F1`, `F2`, `F3`, `F3U`) schlossen mit **`0` Orakel-Verstößen** (`INV_01`–`INV_10`) und **`<= $0,0012` Wallet-DB-Drift** ab.

---

## 3. `F4` — Equity-Drag- & `InvVol`-Forensik (`+42,38R -> +1,08%`)

### 3.1 Vier-Stufen-Wasserfall (`$700` Startkapital -> Actual Replay Wallet)

| Replay (48M / Overlap) | `sum(trueR)` | `sum(invVol * R)` (`Delta`) | `corr(invVol, R)` | **A:** Constant `0,75%` Simple | **B:** Constant `0,75%` Comp. *(Var-Drag)* | **C:** + `InvVol` Comp. *(`C - B`)* | **D:** Replay Wallet *(`D - C`)* |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `U1_PIT_48M` *(rohes PIT)* | `+42,38R` | `+23,07R` (`-19,31R`) | `-0,0374` | `$922,47` (`+31,78%`) | `$878,19` (`-6,33%` Drain) | `$752,62` (**`-$125,57`**) | **`$707,54`** (`-$45,08`) |
| `U3_STATIC_48M` *(Ref)* | `+202,36R` | `+186,41R` (`-15,95R`) | `-0,0222` | `$1.762,39` (`+151,77%`) | `$2.876,92` (`+310,99%`) | `$2.541,63` (**`-$335,29`**) | **`$2.381,34`** (`-$160,29`) |
| **`F1_CAUSAL_MATURE40`** | **`+107,92R`** | `+80,65R` (**`-27,27R`**) | **`-0,0479`** | `$1.266,59` | **`$1.435,51`** | `$1.165,06` (**`-$270,45`**) | **`$1.105,05`** (`-$60,01`) |
| `F2_MAJ10_PURE` | `-17,14R` | `-46,00R` (`-28,86R`) | `-0,0587` | `$610,00` | `$567,35` | `$457,34` (**`-$110,01`**) | **`$442,57`** (`-$14,77`) |
| `F3U_FROZEN_2024_12_UNLATCHED` | `+110,04R` | `+115,10R` (`+5,07R`) | `+0,0250` | `$1.277,68` | `$1.517,95` | `$1.570,90` (`+$52,95`) | **`$1.527,99`** (`-$42,91`) |

- **Sizing-Rundung & Friktion (`U1_PIT_48M`):** `actualRiskPct / targetRiskPct` liegt im Median bei `0,9978` (`P05 = 0,9301`, `P95 = 1,0163`, Mittelwert `0,9871`) — `qtyStep`-Diskretisierung kostet also praktisch **kein** systematisches Alpha. Dagegen schlagen Gebühren/Funding über `1.686` Trades mit **`41,70R` Friktion** zu Buche (`Gross +84,08R` / `$220,53` -> Fees `-$198,53`, Funding `+$14,46` -> **`Net +42,38R` / `$7,54`**).
- **`InvVol`-Regime-Buckets (`U1_PIT_48M` vs. `U3_STATIC_48M`):**

| `invVolMultiplier`-Bucket | `U1_PIT_48M` (`N` / `WR` / `Total R` / `Weighted R` / `PF` / `USD`) | `U3_STATIC_48M` (`N` / `WR` / `Total R` / `Weighted R` / `PF` / `USD`) |
| :--- | :--- | :--- |
| `LOW_MULT < 0,85x` *(hohe Vola)* | `442` / `37,8%` / `+22,97R` / `+13,73R` / `1,10` / **`+$45,52`** | `512` / `42,0%` / `+84,45R` / `+55,71R` / **`1,36`** (`t=+2,50`) / `+$437,40` |
| `MID_MULT 0,85x..1,15x` | `641` / `38,1%` / `+53,73R` / `+53,02R` / **`1,18`** / **`+$225,38`** | `603` / `38,8%` / `+77,99R` / `+80,92R` / `1,26` (`t=+2,07`) / `+$652,47` |
| `HIGH_MULT > 1,15x` *(niedrige Vola)* | `603` / `32,2%` / **`-34,32R`** / **`-43,69R`** / **`0,90`** / **`-$263,36`** | `495` / `36,0%` / `+39,92R` / `+49,79R` / `1,16` (`t=+1,15`) / `+$591,47` |

- **Jahrespfad `U1_PIT_48M` (`Actual` vs. `Const 0,75%`):** Bereits in `Y2023` drückte `InvVol` das R von `-3,76R` auf `-15,39R` gewichtete R (Equity `$596,47` statt `$661,00`). Ab diesem kleineren Basis-Equity wirkten `Y2024`–`Y2026` (`+46,13R` unskaliert, `+38,46R` gewichtet) nur noch gedämpft (`$596 -> $707,54` vs. `$661 -> $878,19`).

---

## 4. `F5` — Attribution des `-160R`-Gaps (`U3_STATIC` vs. `U1_PIT`)

- **Zeitliche & Sleeve-/Richtungs-Struktur (`U3 - U1 = +159,98R`):**
  - **Era 1 (`2022-12 .. 2024-11`):** `U1 +15,54R` (`862` Trades, `PF 1,03`) vs. `U3 +32,10R` (`843` Trades, `PF 1,08`) — Gap **`+16,56R`** (`E1 +10,99R`, `S4B +5,57R`).
  - **Era 2 (`2024-12 .. 2026-11`):** `U1 +26,84R` (`824` Trades, `PF 1,06`) vs. `U3 +170,26R` (`767` Trades, `PF 1,47`) — Gap **`+143,42R`** (`90%` des 48M-Gaps! `E1 +50,06R`, `S4B +93,38R`; `LONG +55,93R`, `SHORT +87,49R`).
- **`inApex40` vs. `nonApex264` innerhalb von `U1_PIT_48M`:**
  - `inApex40` (`812` Trades): **`+51,80R`** (`avgR +0,0638R`, `PF 1,13`, `t=+1,27`, `+$99,25`; davon Era 2: `351` Trades, `+33,78R`, `PF 1,20`).
  - `nonApex264` (`874` Trades): **`-9,42R`** (`avgR -0,0108R`, `PF 0,98`, `-$91,71`; Era 2: `-6,94R`, `PF 0,97`). Darunter auch ab 2026 in den Top-40-Umsatz gerutschte Nicht-Krypto-Perps (`SOXLUSDT -6,68R`, `CLUSDT`).
- **Listing-Alter bei Entry (`U1_PIT_48M` & `O1_PIT_OVERLAP`):**
  - `U1`: `< 90d` (`131` Trades, `+17,53R`, `PF 1,26` via `S4B +17,74R`), `90–180d` (`161` / `+5,89R` / `PF 1,07`), **`180–365d` (`220` / `-5,45R` / `PF 0,96`, `E1 -14,40R`)**, `>= 365d` (`1.174` / `+24,41R` / `PF 1,04`).
  - `O1` (`2025–2026`): **`180–365d`** brach auf **`-18,98R` (`63` Trades, `WR 23,8%`, `PF 0,50`, `t = -2,22`)** ein. Das erklärt, weshalb `F1` (`>= 180d`-Alter **und** `180d`-Median-Umsatz + Hysterese) erst durch den stabilen **180d-Median-Umsatz** und niedrigen Churn (`1,21` statt `10,66`) die kurzlebigen Hype-Eintagsfliegen sauber ausfiltert (`F1` `E1 +60,04R` vs. `U1` `-10,56R`)!
- **Tail-Konzentration & Close-Reasons:**
  - `U1_PIT_48M`: Top-5-Trades (`+42,39R`, `4,7%` von `PosR`) entsprechen `100%` des Netto-R (`+42,38R`; ex-Top-5 `-0,02R`, ex-Top-10 `-32,82R`). In `U3_STATIC` verbleiben ex-Top-10 noch `+126,95R`.
  - Close-Reason-Aufschlüsselung (`U1`): `BYBIT_HARDWARE_EXIT` (`1.602` Trades, `-126,51R`), `TIME_STOP_*` (`57` Trades, `+88,82R`, `WR 89,5%`), sowie `27` übrige Closes (`+80,06R`) — davon `26` `TRAILING_CHANDELIER_*` Forced-Exits (`BAR_1H_MARK`) und genau `1` erzwungenes Delisting-Settlement (`MATICUSDT SHORT`, `-0,2276R`). Analog in `U3`: `30` `TRAILING_CHANDELIER_*` Exits (`+132,64R`) und `0` Delistings.

---

## 5. Ergebnisse der kausalen Kontrollen (`F1`–`F3U`) & Overlap-Zerlegung

### 5.1 Überblick `F1`, `F2`, `F3`, `F3U` vs. `U1` / `U3`

| Lauf | Fenster · Universum · `SAFE-04` | Final Equity | Return / CAGR | MaxDD / Calmar | Trades (WR / Fill) | Total R / AvgR / PF (`t`) | Sharpe (`PSR Lo`) | `E1_PURE` / `S4B_XSEC` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- | :--- |
| `U1_PIT_48M` *(Ref)* | `48M` · Raw PIT · `999%` | `$707,54` | `+1,08%` / `+0,27%` | `34,65%` / `0,01` | `1.686` (`35,9%` / `86,6%`) | `+42,38R` / `+0,0251R` / `1,05` (`+0,74`) | `+0,14` (`60,76%`) | `-10,56R` (`0,97`) · `+52,94R` (`1,12`) |
| **`F1_CAUSAL_MATURE40`** | `48M` · `>=180d` + Hyst. · `999%` | **`$1.105,05`** | `+57,86%` / `+12,08%` | `32,99%` / `0,37` | `1.625` (`37,1%` / `85,9%`) | **`+107,92R`** / `+0,0664R` / **`1,13`** (`+1,88`) | `+0,57` (`87,83%`) | **`+60,04R` (`1,19`)** · **`+47,88R` (`1,10`)** |
| **`F2_MAJ10_PURE`** | `48M` · `MAJ10` (`50%`) · `999%` | **`$442,57`** | `-36,78%` / `-10,82%` | **`52,15%`** / `-0,21` | `1.365` (`34,4%` / `81,9%`) | **`-17,14R`** / `-0,0126R` / `0,98` (`-0,32`) | `-0,32` (`26,55%`) | `-2,91R` (`0,98`) · `-14,24R` (`0,98`) |
| `U3_STATIC_48M` *(Hindsight)* | `48M` · Static 40 · `999%` | `$2.381,34` | `+240,19%` / `+35,78%` | `26,02%` / `1,38` | `1.610` (`38,9%` / `83,1%`) | `+202,36R` / `+0,1257R` / `1,26` (`+3,31`) | `+1,21` (`99,50%`) | `+50,48R` (`1,15`) · `+151,88R` (`1,33`) |
| `F3_FROZEN_2024_12` | `22,6M` · Frozen `24-12` · `25%` | `$569,74` | `-18,61%` / `-10,51%` | `25,79%` *(Halted)* | `183` (`29,0%` / `86,7%`) | `-26,24R` / `-0,1434R` / `0,74` (`-1,61`) | `-0,81` (`12,87%`) | `-12,55R` (`0,70`) · `-13,69R` (`0,77`) |
| **`F3U_FROZEN_2024_12_UNLATCHED`** | `22,6M` · Frozen `24-12` · `999%` | **`$1.527,99`** | `+118,28%` / `+52,35%` | `26,13%` / `2,00` | `754` (`38,3%` / `84,7%`) | **`+110,04R`** / `+0,1459R` / **`1,29`** (`+2,56`) | **`+1,57`** (`99,17%`) | **`+47,83R` (`1,33`)** · **`+62,20R` (`1,27`)** |

- **10.000 Block-Bootstrap Monte Carlo (`3d`-Blöcke, `25%`-Kill-Switch):**
  - **`F1_CAUSAL_MATURE40`:** `1J` **`P(DD >= 25%) = 35,32%`** (`MaxDD P50 21,60% / P95 38,72%`; Unstopped CAGR `P50 +11,53%`; KS CAGR `P50 +8,50%`) | `4J` `P(DD >= 25%) = 89,38%` (`MaxDD P50 35,96%`).
  - **`F2_MAJ10_PURE`:** `1J` **`P(DD >= 25%) = 58,94%`** (`MaxDD P50 27,27% / P95 45,87%`; Unstopped CAGR `P50 -11,05%`) | `4J` `P(DD >= 25%) = 99,35%`.
- **Jahres- & Era-Konstanz `F1_CAUSAL_MATURE40`:**
  - `Era 1 (2022-12 .. 2024-11)`: `+40,19R` (`825` Trades, `PF 1,10`; `E1 +20,61R / 1,13`, `S4B +19,59R / 1,08`).
  - `Era 2 (2024-12 .. 2026-11)`: `+67,73R` (`800` Trades, `PF 1,17`, `t=+1,68`; `E1 +39,43R / 1,25`, `S4B +28,29R / 1,12`).
  - Kalenderjahre `ALL`: `2023 +21,96R` (`PF 1,09`), `2024 +21,44R` (`PF 1,12`), `2025 -6,19R` (`PF 0,97`), `2026 +70,71R` (`PF 1,40`, `t=+2,54`). **`E1_PURE` bleibt 2023 (`+2,68R`), 2024 (`+18,92R`), 2025 (`+2,66R`) und 2026 (`+35,79R`) in jedem Einzeljahr profitabel!**

### 5.2 Overlap-Zerlegung (`2025-01-15 .. 2026-11-22`, `160,62R` Total-Gap `O3 - O1`)

- `O3_STATIC_OVERLAP` (`$2.301,72`, **`+159,56R`**, `12,31%` DD, `PF 1,47`, `t=+3,69`)
- `F3U_FROZEN_2024_12_UNLATCHED` (`$1.527,99`, **`+110,04R`**, `26,13%` DD, `PF 1,29`, `t=+2,56`)
- `F1_CAUSAL_MATURE40[overlap]` (`755` Trades, **`+69,49R`**, `PF 1,19`, `t=+1,77`; `E1 +40,96R / 1,27`, `S4B +28,53R / 1,13`)
- `U1_PIT_48M[overlap]` (`777` Trades, **`+24,97R`**, `PF 1,06`, `t=+0,66`)
- `F2_MAJ10_PURE[overlap]` (`636` Trades, **`+3,12R`**, `PF 1,01`, `t=+0,08`)
- `O1_PIT_OVERLAP` *(gelatcht `25%`)* (`526` Trades, **`-1,06R`**, `25,25%` DD, `PF 1,00`)
- `F3_FROZEN_2024_12` *(gelatcht `25%`)* (`183` Trades, **`-26,24R`**, `25,79%` DD, `PF 0,74`)
- **Zerlegung:** **`O3 - F3U = +49,52R`** = reiner Ex-Post Selection-Bias; **`F3U - U1[overlap] = +85,07R`** (und `F1[overlap] - U1[overlap] = +44,52R`) = Schaden durch monatlichen 30d-Churn & unreifes `PIT`-Universum.

---

## 6. Mainnet-Go-Live-Scorecard (`G1`–`G5`)

| Gate | Zielwert | `U1_PIT_48M` *(Raw PIT)* | **`F1_CAUSAL_MATURE40`** | `F2_MAJ10_PURE` | `U3_STATIC_48M` *(Ref)* |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`G1` Signifikanz** | `Sharpe >= 0,80` & `PSR(Lo) >= 95%` & `t >= 2,0` | `❌` (`0,14` / `60,76%` / `0,74`) | `❌` (`0,57` / `87,83%` / `1,88`) | `❌` (`-0,32` / `26,55%` / `-0,32`) | `✅` (`1,21` / `99,50%` / `3,31`) |
| **`G2` Regime 24M** | Beide 24M-Eras `PF >= 1,15` | `❌` (`1,03` / `1,06`) | `❌` (`1,10` / `1,17`) | `❌` (`1,00` / `0,95`) | `❌` (`1,08` / `1,47`) |
| **`G3` Dual-Sleeve** | `E1 PF >= 1,10` & `S4B PF >= 1,10` | `❌` (`0,97` / `1,12`) | **`✅` (`1,19` / `1,10`)** | `❌` (`0,98` / `0,98`) | `✅` (`1,15` / `1,33`) |
| **`G4` Margin** | `Avg True R >= +0,12R` | `❌` (`+0,0251R`) | `❌` (`+0,0664R`) | `❌` (`-0,0126R`) | `✅` (`+0,1257R`) |
| **`G5` Tail-Risk 1J** | 1J-MC `P(DD >= 25%) <= 15%` | `❌` (`48,19%`) | `❌` (`35,32%`) | `❌` (`58,94%`) | `❌` (`20,20%`) |
| **Gesamt** | **Pflicht: `5 / 5`** | **`0 / 5`** | **`1 / 5`** | **`0 / 5`** | **`3 / 5`** |

---

## 7. Konsequenzen & Nächste Phase-1-Schritte (Null Code-Edits in Phase 0C)

1. **Mainnet Go-Live gesperrt:** Bis zum Bestehen aller 5 Gates (`G1`–`G5`) auf einem rein kausalen Universum bleibt `MAINNET` gesperrt; Demo-Betrieb und Telemetrie laufen unverändert weiter.
2. **Streng priorisiertes Phase-1-Hypothesen-Budget (max. 2–3 Tests auf kausalem `F1`-Fundament, *bevor* ein 3. Sleeve gebaut wird):**
   - **Hypothese `H1` — Kausales `F1`-Universum + Krypto-Only-Filter:** Übernahme der kausalen `>= 180d`-Reife-, `180d`-Median-Umsatz- und `Top-40/Top-50`-Hysterese-Selektion plus Ausschluss von Nicht-Krypto-/ETF-/Rohstoff-Perpetuals (`SOXL`, `CL`, `XAU`, etc.).
   - **Hypothese `H2` — `INVERSE_VOL_ENABLED = false` A/B auf `F1`:** Direkter 48M-Full-Stack-Test (`CPPI=OFF`, `InvVol=OFF` vs. `ON`), da `InvVol` in `F1` nachweislich **`-27,27R` / `-$270,45` USD** vernichtet hat (`$1.435,51` statt `$1.165,06` im Wasserfall) und `G1` (`Sharpe`/`t-Stat`) sowie `G5` (`DD`) deutlich entlasten könnte.
   - **Hypothese `H3` — Risk-/DD-Budget ggü. `SAFE-04 25%` (`0,50%` vs. `0,75%` Risk/Slot auf `F1`):** `F3` (`DD 25,79%` Stopp vs. `F3U +110,04R`) und `F1` (`1J-MC 35,32%` bei `32,99%` 48M-DD) zeigen, dass `0,75%` × `5` Slots strukturell zu eng an der `25%`-Schwelle operiert.
3. **Drittes Range-/Mean-Reversion-Sleeve zurückgestellt:** Gemäß Audit-Disziplin erst **nach** Fixierung des kausalen Universums und der `InvVol`/Risk-Bereinigung auf Basis von `F1` testen — kein drittes Sleeve als Komplexitäts-Pflaster auf ungelöste Grundursachen.
