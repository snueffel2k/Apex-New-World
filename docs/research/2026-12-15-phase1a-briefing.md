# Phase 1A — `F6`-Forensik, Bereinigtes `H1`–`H3`-Fundament & Small-Account-Audit (`Apex v7.1 Pure Quant`)

> **Handoff- & Audit-Briefing** (gemäß [`docs/AI_STUDIO_CONTRACT.md`](../AI_STUDIO_CONTRACT.md) und [`AGENTS.md`](../../AGENTS.md)).
> **Status:** Abgeschlossene **Null-DSR-Diagnose & Sanierung des kausalen Fundaments** (`0` Änderungen an `src/`, `0` Indikator-Tuning, unveränderte Gates `G1`–`G5`). Archiviert das Second-Opinion-Review ([`2026-12-14-phase0c-review.md`](./2026-12-14-phase0c-review.md)) zu [`2026-12-14-phase0c-briefing.md`](./2026-12-14-phase0c-briefing.md) und setzt Schritt 0 (`F6`) + Schritt 1 (`Phase 1A`: `P1_H1`, `P1_H1_H2`, `P1_H1_H2_H3` inkl. `$2.500`-Kontrolle) vollständig um.

---

## 1. Executive Summary & Verdikt des vorab fixierten Entscheidungsbaums

- **Verdikt: `FALL C` (`FALL_C_ORTHOGONAL_ALPHA_NEEDED`, am Rand zu `FALL B`) — `MAINNET` bleibt gesperrt!**
  Die vorab im Review formulierte Prognose (`2 / 5` bis `3 / 5` Gates, `G1` Grenzbereich, `G5` gelöst, **`G2` und `G4` scheitern weiter**) hat sich **exakt bestätigt**:
  - Die Sanierung **`P1_H1_H2_H3_700_UNLATCHED`** (`>= 180d`-Krypto-Universum + `InvVol = OFF` + `0,50 %` Risk/Slot auf `$700`) erfüllt **`2 / 5` Gates** (`G3 ✅`, `G5 ✅`): **`1Y-MC P(DD >= 25%)` stürzt von `35,99 %` (`F1`) auf `5,00 %`**, der **48M-MaxDD sinkt auf `19,92 %`** (**kein einziger `SAFE-04 25 %`-Kill-Switch-Trigger in 48 Monaten!**), **`Sharpe` steigt auf `0,82` (`PSR(Lo) 95,20 %`, `t = +1,99`)** und das Konto beendet die 48 Monate mit **`$1.167,09` (`+66,73 %`, CAGR `+13,62 %`, `+114,73R`, Calmar `0,68`)**.
  - **Warum `MAINNET` trotzdem gesperrt bleibt:** `G1` scheitert um `0,01` an `t >= 2,00` (`+1,99`), `G2` scheitert an Era 1 (`PF 1,10 < 1,15`), und **`G4` scheitert klar (`Avg True R = +0,0708R < +0,12R`)** — wobei **`E1_PURE` (`+0,0817R`, `PF 1,18`)** und **`S4B_XSEC` (`+0,0627R`, `PF 1,12`)** im Gesamtschnitt beide deutlich unter `+0,12R` bleiben (`FALL C`). Gleichzeitig liefert `F6`/`Phase 1A` einen klaren `FALL B`-Befund innerhalb von `S4B_XSEC`: **`S4B_SHORT` erzielt `+78,92R` (`avgR +0,1241R`, `PF 1,25`, `t = +2,02`)**, während **`S4B_LONG` in beiden Eras `-21,01R` (`avgR -0,0730R`, `PF 0,87`)** verliert.
- **Vier Haupterkenntnisse im Überblick:**
  1. **`F6` Teil A — Das `-40,55R`-Rätsel (`F3U +110,04R` vs. `F1[overlap] +69,49R`) ist primär Ranking-/Breadth-Displacement auf identischen Kern-Coins:** **`+41,38R` (`102,0 %` des Gaps; davon `S4B +32,69R`)** entstehen in `RETAINED_CORE_BOTH` auf denselben Coins (`F3U +101,50R` vs. `F1[overlap] +60,12R`), während aus `F1` rausrotierte Absteiger `F3U` netto nur `+8,53R` brachten und `F1`-Neueinsteiger (`+5,32R`, inkl. `180–365d` `+7,27R`) im Overlap entgegen der Vorab-Hypothese sogar leicht positiv waren.
  2. **`F6` Teil C — Das `D - C`-Residuum (`-$60,01` in `F1`) ist geklärt:** **`-$57,28` (`95,5 %`)** stammen aus dem Closed-Equity-Timing bei gleichzeitig offenen Slots (`1–4` offene Positionen auf `65 %` aller Entries -> `$1.107,78` statt `$1.165,06` sequenziell), **`-$2,73`** aus `floorToStep`/uPnL-Differenz bei Entry, und **`0` Margin-Rejects** across all runs.
  3. **`H1 + H2` Wirkung:** Der kausale Krypto-Only-Filter (`H1`: `SNDKUSDT` & `XAUUSDT` raus -> `XLMUSDT` & `LITUSDT` rein) hebt 48M-R von `+107,92R` (`$1.105,05`) auf **`+113,71R` (`$1.131,86`, `t = +1,97`)**. Das Abschalten von `InvVol` (`H2`) steigert bei `0,75 %` Risk das Endkapital um **`+$293,03` (`$1.424,89`, `+103,56 %`, CAGR `+19,43 %`, Sharpe `0,81`)**, läuft mit `MaxDD 29,12 %` im gelatchten `25 %`-Test (`P1_H1_H2_LATCHED`) aber noch in den `SAFE-04`-Stopp (`274` Trades, `25,45 %` DD, `$626,44`). Erst **`H3` (`0,50 %` Risk)** beseitigt das `SAFE-04`-Absorptionsrisiko vollständig (`19,92 %` MaxDD, `1Y-MC 5,00 %`).
  4. **Small-Account-Entwarnung (`$700` vs. `$2.500` Kontrolle):** Bei `$700` × `0,50 %` treten über `1.892` Entry-Versuche exakt **`3` `minQty`-Rejects** auf (alle auf `BTCUSDT`: `3 / 79 = 3,8 %`; `0` auf `ETH`/`BNB`/`TAO`/`BCH`/`LTC` und `0` `minNotional`-/`Margin`-Rejects). Die `$2.500`-Kontrolle (`0 / 1.891` Rejects) endet nahezu deckungsgleich (`+65,24 %` / CAGR `+13,37 %` / `+113,63R` / `avgR +0,0701R` / `2/5` Gates vs. `+66,73 %` / `+13,62 %` / `+114,73R` / `+0,0708R` / `2/5` Gates auf `$700`).

---

## 2. `F6` — Null-DSR Forensik (`F3U`-Overlap, `F1`-Matrix & `D - C`-Residuum)

### 2.1 Additive Zerlegung `F3U` (`+110,04R`) vs. `F1[overlap]` (`+69,49R`) (`2025-01-15 .. 2026-11-22`)

| Segment (`Overlap 22,6M`) | `F3U` (`N` / `Total R` / `E1 R` / `S4B R`) | `F1[overlap]` (`N` / `Total R` / `E1 R` / `S4B R`) | Beitrag zum Gap (`F3U - F1`) |
| :--- | ---: | ---: | ---: |
| **`RETAINED_CORE_BOTH`** *(in `F3` & monatlich in `F1`)* | `592` / **`+101,50R`** (`+51,63` / `+49,87`) | `550` / **`+60,12R`** (`+42,93` / `+17,18`) | **`+41,38R`** (`S4B +32,69`, `E1 +8,70`) |
| **`DROPPED_FROM_F1_STILL_IN_F3`** *(aus `F1` rotiert)* | `162` / **`+8,53R`** (`-3,80` / `+12,34`) | `—` | **`+8,53R`** (`S4B +12,34`, `E1 -3,80`) |
| **`F1_NEW_ENTRANTS_NOT_IN_F3`** *(Crypto-Aufsteiger)* | `—` | `199` / **`+5,32R`** (`-6,49` / `+11,81`) | **`-5,32R`** (`S4B -11,81`, `E1 +6,49`) |
| **`NON_CRYPTO_IN_F1`** *(`XAUUSDT`, `SNDKUSDT`)* | `—` | `6` / **`+4,05R`** (`+4,52` / `-0,47`) | **`-4,05R`** (`E1 -4,52`, `S4B +0,47`) |
| **Gesamt (Additionsprobe)** | **`754` / `+110,04R`** (`+47,83` / `+62,20`) | **`755` / `+69,49R`** (`+40,96` / `+28,53`) | **`+40,55R`** *(Summe `40,54R`)* |

- **Altersstruktur der `F1`-Neueinsteiger im Overlap:** `180–365d` (`40` Trades: `+7,27R`, `E1 +1,14R`, `S4B +6,13R`, Short `+9,73R` vs. Long `-2,47R`), `>= 365d` (`159` Trades: `-1,95R`, `E1 -7,63R`, `S4B +5,69R`). Größte Verlierer unter den `F1`-Aufsteigern waren `JUPUSDT` (`-5,91R`), `PUMPFUNUSDT` (`-5,02R`), `AAVEUSDT` (`-3,15R`) und `HYPEUSDT` (`-2,88R`); größte Gewinner `PENGUUSDT` (`+6,36R`) und `XLMUSDT` (`+5,38R`).
- **Aus `F1` rotierte `F3U`-Coins (`DROPPED`):** Größte Treiber waren `1000RATSUSDT` (`+14,03R`), `SEIUSDT` (`+7,82R`) und `INJUSDT` (`+5,95R`), gegengewichtet durch `PEOPLEUSDT` (`-8,66R`) und `POPCATUSDT` (`-5,82R`). Entgegen der Vorab-Vermutung stammte das Gros des `+40,55R`-Gaps (`+41,38R`, davon `+32,69R` in `S4B` und `+36,31R` auf der `SHORT`-Seite) **nicht** aus toxischen Neuzugängen, sondern aus **Slot- & Breadth-Verschiebungen auf den identischen Kern-Coins** (`42` zusätzliche `RETAINED_CORE`-Trades in `F3U`).

### 2.2 Vollständige `F1_CAUSAL_MATURE40`-Matrix (`Sleeve × Richtung × Era`, 48M)

| Slice (`F1_CAUSAL_MATURE40`) | `ALL` (`N` / `R` / `AvgR` / `PF`) | `E1_PURE` (`N` / `R` / `PF`) | `E1_LONG` (`R` / `PF`) | `E1_SHORT` (`R` / `PF`) | `S4B_XSEC` (`N` / `R` / `PF`) | `S4B_LONG` (`R` / `PF`) | `S4B_SHORT` (`R` / `PF`) |
| :--- | :--- | :--- | ---: | ---: | :--- | ---: | ---: |
| **Full 48M** (`2022-12..2026-11`) | `1.625` / `+107,92R` / `+0,0664R` / `1,13` | `702` / **`+60,04R`** / **`1,19`** | `+21,34R` (`1,12`) | `+38,70R` (`1,26`) | `923` / `+47,88R` / `1,10` | **`-22,02R`** (`0,87`) | **`+69,90R`** (`1,22`) |
| **`Era 1`** (`2022-12..2024-11`) | `825` / `+40,19R` / `+0,0487R` / `1,10` | `354` / `+20,61R` / `1,13` | `-2,03R` (`0,98`) | `+22,64R` (`1,33`) | `471` / `+19,59R` / `1,08` | `-6,64R` (`0,93`) | `+26,23R` (`1,16`) |
| **`Era 2`** (`2024-12..2026-11`) | `800` / `+67,73R` / `+0,0847R` / `1,17` | `348` / `+39,43R` / `1,25` | `+23,37R` (`1,29`) | `+16,06R` (`1,20`) | `452` / `+28,29R` / `1,12` | **`-15,38R`** (`0,79`) | `+43,67R` (`1,27`) |
| **`Y2023`** *(inkl. Dec22)* | `464` / `+21,96R` / `+0,0473R` / `1,09` | `203` / `+2,68R` / `1,03` | `+1,30R` (`1,02`) | `+1,37R` (`1,03`) | `261` / `+19,29R` / `1,14` | `-8,04R` (`0,85`) | `+27,33R` (`1,33`) |
| **`Y2024`** | `383` / `+21,44R` / `+0,0560R` / `1,12` | `163` / `+18,92R` / `1,28` | `-5,28R` (`0,86`) | `+24,20R` (`1,84`) | `220` / `+2,52R` / `1,02` | `-0,46R` (`0,99`) | `+2,99R` (`1,04`) |
| **`Y2025`** | `396` / `-6,19R` / `-0,0156R` / `0,97` | `154` / `+2,66R` / `1,04` | `+10,48R` (`1,32`) | `-7,82R` (`0,82`) | `242` / `-8,85R` / `0,94` | `-8,53R` (`0,79`) | `-0,31R` (`1,00`) |
| **`Y2026_11M`** | `382` / `+70,71R` / `+0,1851R` / `1,40` | `182` / `+35,79R` / `1,45` | `+14,83R` (`1,32`) | `+20,95R` (`1,63`) | `200` / `+34,92R` / `1,37` | `-4,98R` (`0,84`) | `+39,90R` (`1,63`) |

- **Listing-Alter über volle 48M `F1`:** `180–365d` (`151` Trades, `+33,13R`, `PF 1,44`, `E1 +11,82R` / `S4B +21,31R`; aber extrem asymmetrisch: `LONG -16,28R` / `PF 0,31` vs. `SHORT +49,41R` / `PF 1,97`), `>= 365d` (`1.474` Trades, `+74,79R`, `PF 1,10`, `E1 +48,22R` / `PF 1,16` vs. `S4B +26,57R` / `PF 1,06`).

### 2.3 `D - C`-Residuum (`-$60,01` in `F1`: `$1.165,06` -> `$1.105,05`)

- **`C_seqInvVolComp` (`$1.165,06`) -> `C1_concurrentClosedEqAtScan` (`$1.107,78`):** **`-$57,28` (`95,5 %` des gesamten Residuums)** resultieren daraus, dass bei Scan-Zeit auf **`1.056` von `1.625` Trades (`65,0 %`)** bereits `1–4` Positionen offen waren (`0_open: 569`, `1_open: 577`, `2_open: 439`, `3_open: 35`, `4_open: 5`), die Positionsgröße also gegen das zum Entry-Scan realisierte Kapital berechnet wurde statt sequenziell auf das spätere Close-Compounding.
- **`C1` (`$1.107,78`) -> `C2_actualRiskUsdTimesTrueR` (`$1.105,05`):** **`-$2,73`** aus `floorToStep`-Abrundung + Open-uPnL bei Entry (`actualRisk / closedEqTarget`: Median `0,9983`, `P05 = 0,9168`, Mittelwert `0,9870`). **`maxRiskPct` (`1,50 %`)-Deckelung wurde `0`-mal berührt**, **`margin`-Rejects = `0`** (auch in allen Phase-1A-Replays bestätigt).
- **`C2` -> `D_actualReplayWallet` (`$1.105,05`):** **`$0,00`** Rundungsdifferenz.

---

## 3. `H1` — Deterministische Krypto-Only-Regel & Datenintegrität

- **Regel (`NON_CRYPTO_TAXONOMY_RE`):** Schließt ausschließlich kausal vorab definierte TradFi-/Rohstoff-/FX-/ETF-/Aktien-/Edelmetall- und Stablecoin-Perpetuals aus (`USDC..USD1`, `EUR..KRW`, `PAXG/XAUT`, `XAU..XPD`, `CL/BRENT/NG/WTI/USO`, `SOXL/SOXS/QQQ/SPY/IWM/TLT/KORU/SNXX`, `SNDK/NVDA/AAPL/TSLA/.../HK50`); **`SPXUSDT` (Krypto-Memecoin) bleibt explizit enthalten**. Keine Ex-Post-Blacklist.
- **Exakter Diff zu `F1` (48 Monate):**
  - `F1`: `93` Symbole -> **`H1`: `92` Symbole** (`57` Nicht-`APEX`, `9` `Closed`-Kontrakte, Ø `1,21` Zugänge/Monat, `40/40` Symbole auf allen `3.705` Scan-Stunden).
  - **Entfernt (ab `2026-10-01` / `2026-11-01`):** **`XAUUSDT`** (`4` `F1`-Trades: `+6,15R`, `+$38,61`) und **`SNDKUSDT`** (`4` `F1`-Trades: `-3,11R`, `-$27,09`) — zusammen `8` von `1.625` `F1`-Trades (`0,49 %`, `+3,04R`). Alle anderen TradFi-Perps (`SOXL`, `CL`, `TSLA`, `NVDA`, `AAPL`, `XAG`) hatten bereits `0` Trades wegen der `>= 180d`-Reifegrenze.
  - **Nachgerückt:** **`XLMUSDT`** (`2026-10-01` & `2026-11-01`) und **`LITUSDT`** (`2026-11-01`).
- **Datenabdeckung & Paritäts-Gate:** Für `LITUSDT` wurde das verbleibende 16-Tage-Delta (`2026-11-15 .. 2026-12-03`: `457` 1h-Bars, `115` Funding-Sätze) nachgeladen -> **`gapsH1Count = 0`** über alle `92` Symbole inkl. `60d`-Warmup. **60d-Paritäts-Gate (`2025-01-15 .. 2025-03-16`):** `checkedBreadth = 241 (breadthDiffs = 0)`, `checkedXsec = 61 (xsecDiffs = 0)`. Alle `6` Phase-1A-Replays schlossen mit **`0` Orakel-Verstößen**, **`0` Margin-Rejects** und **`<= $0,0014` Wallet-DB-Drift** ab.

---

## 4. Ergebnisse Phase 1A (`P1_H1` -> `P1_H1_H2` -> `P1_H1_H2_H3` + `$2.500`-Kontrolle)

### 4.1 Replay-Vergleich (`48M: 2022-12-01 .. 2026-12-01`, `BAR_1H_MARK 0bp`, `CPPI=OFF`, `GUARD-2`)

| Lauf | Start `$` · Risk · `InvVol` · `SAFE-04` | Final Equity | Return / CAGR | MaxDD / Calmar | Trades (`WR` / Fill) | Total R / AvgR / PF (`t`) | Sharpe (`PSR Lo`) | `E1_PURE` / `S4B_XSEC` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- | :--- |
| `U1_PIT_48M` *(Ref)* | `$700` · `0,75%` · `ON` · `999%` | `$707,54` | `+1,08%` / `+0,27%` | `34,65%` / `0,01` | `1.686` (`35,9%` / `86,6%`) | `+42,38R` / `+0,0251R` / `1,05` (`+0,74`) | `+0,14` (`60,76%`) | `-10,56R` (`0,97`) · `+52,94R` (`1,12`) |
| `F1_CAUSAL_MATURE40` *(Ref)* | `$700` · `0,75%` · `ON` · `999%` | `$1.105,05` | `+57,86%` / `+12,08%` | `32,99%` / `0,37` | `1.625` (`37,1%` / `85,9%`) | `+107,92R` / `+0,0664R` / `1,13` (`+1,88`) | `+0,57` (`87,83%`) | `+60,04R` (`1,19`) · `+47,88R` (`1,10`) |
| **`P1_H1`** *(Crypto-Only)* | `$700` · `0,75%` · `ON` · `999%` | `$1.131,86` | `+61,69%` / `+12,76%` | `32,99%` / `0,39` | `1.622` (`37,1%` / `85,8%`) | `+113,71R` / `+0,0701R` / `1,14` (`+1,97`) | `+0,60` (`88,68%`) | `+56,82R` (`1,18`) · `+56,89R` (`1,12`) |
| **`P1_H1_H2_UNLATCHED`** | `$700` · `0,75%` · **`OFF`** · `999%` | **`$1.424,89`** | **`+103,56%`** / `+19,43%` | `29,12%` / `0,67` | `1.621` (`37,1%` / `85,7%`) | `+113,63R` / `+0,0701R` / `1,14` (`+1,97`) | `+0,81` (`95,01%`) | `+55,73R` (`1,17`) · `+57,91R` (`1,12`) |
| `P1_H1_H2_LATCHED` | `$700` · `0,75%` · **`OFF`** · **`25%`** | `$626,44` | `-10,51%` / `-2,74%` | `25,45%` *(Halted)* | `274` (`30,3%` / `82,5%`) | `-10,88R` / `-0,0397R` / `0,93` (`-0,43`) | `-0,19` (`36,52%`) | `-19,07R` (`0,71`) · `+8,20R` (`1,10`) |
| **`P1_H1_H2_H3_700_UNLATCHED`** | `$700` · **`0,50%`** · **`OFF`** · `999%` | **`$1.167,09`** | `+66,73%` / `+13,62%` | **`19,92%`** / `0,68` | `1.620` (`37,1%` / `85,8%`) | **`+114,73R`** / `+0,0708R` / `1,14` (`+1,99`) | **`+0,82`** (`95,20%`) | `+56,83R` (`1,18`) · `+57,91R` (`1,12`) |
| **`P1_H1_H2_H3_700_LATCHED`** | `$700` · **`0,50%`** · **`OFF`** · **`25%`** | **`$1.167,09`** | `+66,73%` / `+13,62%` | **`19,92%`** *(0 Hits!)* | `1.620` (`37,1%` / `85,8%`) | **`+114,73R`** / `+0,0708R` / `1,14` (`+1,99`) | **`+0,82`** (`95,20%`) | `+56,83R` (`1,18`) · `+57,91R` (`1,12`) |
| **`P1_H1_H2_H3_2500_CTRL`** | **`$2.500`** · **`0,50%`** · **`OFF`** · **`25%`** | **`$4.130,92`** | `+65,24%` / `+13,37%` | **`20,78%`** *(0 Hits!)* | `1.621` (`37,1%` / `85,7%`) | `+113,63R` / `+0,0701R` / `1,14` (`+1,97`) | `+0,80` (`94,82%`) | `+55,73R` (`1,17`) · `+57,91R` (`1,12`) |
| `U3_STATIC_48M` *(Hindsight)* | `$700` · `0,75%` · `ON` · `999%` | `$2.381,34` | `+240,19%` / `+35,78%` | `26,02%` / `1,38` | `1.610` (`38,9%` / `83,1%`) | `+202,36R` / `+0,1257R` / `1,26` (`+3,31`) | `+1,21` (`99,50%`) | `+50,48R` (`1,15`) · `+151,88R` (`1,33`) |

### 4.2 10.000-Pfad Block-Bootstrap Monte Carlo (`3d`-Blöcke, `25 %` Kill-Switch)

| Lauf | `1J P(DD >= 25 %)` | `1J MaxDD` (`P50` / `P95`) | `1J KS-CAGR` (`P10` / `P50` / `P90`) | `4J P(DD >= 25 %)` | `4J MaxDD` (`P50` / `P95`) | `4J KS-CAGR` (`P10` / `P50` / `P90`) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `P1_H1` | `35,09 %` | `21,65 %` / `38,05 %` | `-21,69 %` / `+9,40 %` / `+61,24 %` | `89,07 %` | `35,58 %` / `57,42 %` | `-6,05 %` / `+1,82 %` / `+26,39 %` |
| `P1_H1_H2_UNLATCHED` | `27,68 %` | `20,02 %` / `35,47 %` | `-19,75 %` / `+16,96 %` / `+70,34 %` | `80,91 %` | `32,05 %` / `52,14 %` | `-5,49 %` / `+5,73 %` / `+36,56 %` |
| **`P1_H1_H2_H3_700_UNLATCHED`** | **`5,00 %`** | **`13,67 %` / `25,01 %`** | `-10,00 %` / **`+13,58 %`** / `+44,29 %` | **`34,89 %`** | **`22,20 %` / `37,82 %`** | `-3,75 %` / **`+11,97 %`** / `+27,46 %` |
| **`P1_H1_H2_H3_2500_CTRL`** | **`5,41 %`** | **`13,85 %` / `25,33 %`** | `-10,56 %` / **`+13,23 %`** / `+44,23 %` | **`37,02 %`** | **`22,57 %` / `38,37 %`** | `-3,94 %` / **`+11,48 %`** / `+27,30 %` |

- **Wasserfall-Check (`P1_H1_H2_UNLATCHED` vs. `P1_H1_H2_H3_700`):** Bei `H2 = OFF` entfällt der `C - B`-Drag (`-$302,30` in `P1_H1` bzw. `-29,56R` bei `corr = -0,0515`) vollständig (`invVolDeltaR = 0`). Verbleibender `D - C`-Timing-Effekt: `-$72,06` (`$1.496,95 -> $1.424,89`) bei `0,75 %` Risk bzw. `-$25,18` (`$1.192,27 -> $1.167,09`) bei `0,50 %` Risk.

---

## 5. Small-Account-Audit (`$700` vs. `$2.500` Kontrolle, `minQty` & `floorToStep`)

| Kennzahl (`P1_H1_H2_H3`) | `$700` Konto (`0,50 %` = `$3,50` Risk) | `$2.500` Kontrolle (`0,50 %` = `$12,50` Risk) | Differenz (`$700 - $2.500`) |
| :--- | ---: | ---: | ---: |
| Entry-Versuche / Platziert / **`minQty`-Rejects** | `1.892` / `1.889` / **`3`** (`0,16 %`) | `1.891` / `1.891` / **`0`** (`0,00 %`) | `+1` / `-2` / **`+3`** |
| `minNotional` / `Margin` / `BBO` / `PostOnly`-Rejects | `0` / `0` / `0` / `0` | `0` / `0` / `0` / `0` | `0` |
| `actualRisk / targetRisk` (Alle Orders: `P05` / `P50` / `Mean`) | `0,9231` / `0,9969` / `0,9832` | `0,9679` / `0,9985` / `0,9935` | `-0,0448` / `-0,0016` / `-0,0103` |
| **`BTCUSDT` (`minQty 0,001`)** Attempts / Rejects / Mean-Ratio | `79` / **`3` (`3,8 %`)** / `0,8307` (`P50 0,8719`) | `79` / **`0` (`0,0 %`)** / `0,9418` (`P50 0,9601`) | `3,8 %` BTC-Rejects |
| **`BTCUSDT` Performance** (`n` / `Total R` / `PF`) | `66` / `+15,49R` / `1,52` | `68` / `+15,18R` / `1,50` | `-2` Trades / **`+0,31R`** |
| **`ETHUSDT` (`qtyStep 0,01`)** Rejects / Mean-Ratio (`P05`) | `0 / 53` / `0,9132` (`P05 0,7510`) | `0 / 52` / `0,9691` (`P05 0,9318`) | `0 %` Rejects |
| `BNBUSDT` / `BCHUSDT` / `LTCUSDT` / `TAOUSDT` Rejects | `0` (`Mean 0,9716–0,9972`) | `0` (`Mean 0,9874–0,9980`) | `0 %` Rejects |
| **Gesamt-Performance-Delta (`Return` / `CAGR` / `R` / `Gates`)** | `+66,73 %` / `+13,62 %` / `+114,73R` / **`2 / 5`** | `+65,24 %` / `+13,37 %` / `+113,63R` / **`2 / 5`** | `+1,49 %` / `+0,25 %` / `+1,10R` / `0` Gates |

- **Befund:** Das `minQty`-Risiko auf `$700` ist real messbar (`BTCUSDT`-Sägezahn `P05 = 0,5315`, `min = 0,5010`, `3 / 79` Verwerfungen, identisch wie bei `P1_H1` mit `InvVol 0,60x`), aber **systemisch unkritisch**: `ETH`, `BNB`, `BCH`, `LTC`, `TAO` und alle Altcoins haben `0 %` Rejects, und die Portfolio-Kennzahlen (`+114,73R` vs. `+113,63R`, `MaxDD 19,92 %` vs. `20,78 %`, identisches Gate-Ergebnis `2 / 5`) weichen vernachlässigbar ab.

---

## 6. Unveränderte Mainnet-Go-Live-Scorecard (`G1`–`G5`)

| Gate | Zielwert | `U1_PIT` | `F1_CAUSAL` | `P1_H1` | `P1_H1_H2` | **`P1_H1_H2_H3` (`$700`)** | `P1_H1_H2_H3` (`$2.500`) | `U3_STATIC` *(Ref)* |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`G1` Signifikanz** | `Sharpe >= 0,80` & `PSR >= 95 %` & `t >= 2,0` | `❌` (`0,14` / `60,8%` / `0,74`) | `❌` (`0,57` / `87,8%` / `1,88`) | `❌` (`0,60` / `88,7%` / `1,97`) | `❌` (`0,81` / `95,0%` / `1,97`) | `❌` (`0,82` / `95,2%` / **`1,99`**) | `❌` (`0,80` / `94,8%` / `1,97`) | `✅` (`1,21` / `99,5%` / `3,31`) |
| **`G2` Regime 24M** | Beide Eras `PF >= 1,15` | `❌` (`1,03` / `1,06`) | `❌` (`1,10` / `1,17`) | `❌` (`1,10` / `1,19`) | `❌` (`1,10` / `1,18`) | `❌` (`1,10` / `1,19`) | `❌` (`1,10` / `1,18`) | `❌` (`1,08` / `1,47`) |
| **`G3` Dual-Sleeve** | `E1 PF >= 1,10` & `S4B PF >= 1,10` | `❌` (`0,97` / `1,12`) | `✅` (`1,19` / `1,10`) | `✅` (`1,18` / `1,12`) | `✅` (`1,17` / `1,12`) | **`✅` (`1,18` / `1,12`)** | `✅` (`1,17` / `1,12`) | `✅` (`1,15` / `1,33`) |
| **`G4` Margin** | `Avg True R >= +0,12R` | `❌` (`+0,0251R`) | `❌` (`+0,0664R`) | `❌` (`+0,0701R`) | `❌` (`+0,0701R`) | **`❌` (`+0,0708R`)** | `❌` (`+0,0701R`) | `✅` (`+0,1257R`) |
| **`G5` Tail-Risk 1J** | `1J-MC P(DD >= 25 %) <= 15 %` | `❌` (`48,38 %`) | `❌` (`35,99 %`) | `❌` (`35,09 %`) | `❌` (`27,68 %`) | **`✅` (`5,00 %`)** | `✅` (`5,41 %`) | `❌` (`20,51 %`) |
| **Gesamt** | **Pflicht: `5 / 5`** | **`0 / 5`** | **`1 / 5`** | **`1 / 5`** | **`1 / 5`** | **`2 / 5`** | **`2 / 5`** | **`3 / 5`** |

---

## 7. Verbindliche Konsequenzen gemäß Entscheidungsbaum (`Fall C`)

1. **`MAINNET` bleibt gesperrt:** Mit `2 / 5` bestandenen Gates und `+0,0708R` Nettomarge bei `0bp` Slippage fehlt gegen reale Mainnet-Execution-Kosten weiterhin der notwendige Puffer (`G4 >= +0,12R`). Demo-Bot & Telemetrie (`BAR_1H_MARK`, `winner_miss_rate`, `stop_slippage_bps`) laufen weiter.
2. **Bereinigtes kausales Basis-Setup (`P1_H1_H2_H3`) für künftige Forschung eingefroren:**
   - Kausales `>= 180d`-Krypto-Only-Universum (`180d`-Median-Umsatz, `Top-40/Top-50`-Hysterese),
   - `INVERSE_VOL_ENABLED = false` (`CPPI = OFF`),
   - `0,50 %` Risk/Slot gegenüber `SAFE-04 25 %`.
   - *(Hinweis: Produktionscode `src/` ist in Phase 1A noch unverändert — vor einer etwaigen Umstellung von `src/` für den Demo-Bot wird zunächst das nächste Forschungs-Design geklärt.)*
3. **Nächste Forschungsrichtung (`Fall C` + `F6`-Diagnose, 0 Parameter-Grid-Search):**
   - **Diagnosepfad 1 (S4B-Asymmetrie verstehen):** Warum verliert `S4B_LONG` in `P1_H1_H2_H3` konstant (`-21,01R`, `PF 0,87`, Era 1 `-5,63R`, Era 2 `-15,38R`), während `S4B_SHORT` (`+78,92R`, `PF 1,25`, `t = +2,02`) und `E1_PURE` (`+56,83R`, `PF 1,18`) profitabel sind?
   - **Diagnosepfad 2 (Orthogonale Alpha-Quelle statt Pflaster):** Gemäß `Fall C` Evaluation einer **echten unkorrelierten Alpha-Quelle** auf dem bereinigten `P1_H1_H2_H3`-Fundament (z. B. Funding-/Basis-Dislokation oder 4h-Volatilitäts-Kompressions-Ausbruch — erst **danach** ggf. als Range-/3. Sleeve mit unabhängiger 48M-PIT-Falsifikation gegen `G1`–`G5`).
   - **Verworfen / verboten:** Kein Parameter-Raster auf `F1`-Reife/Turnover, kein Zurück zu `MAJ10`, kein Absenken von `G4` (`+0,12R`), kein Indikator-Tuning an `E1_PURE`.
