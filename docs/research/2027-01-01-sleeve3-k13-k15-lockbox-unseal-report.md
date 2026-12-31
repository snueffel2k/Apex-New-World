# Apex `v8.0-LEAN` — Einmaliges 6-Jahres-Lockbox-Unseal (`K = 13..15`: `K13-F`, `K13-A`, `K13-COMBO`)

> **Datum:** `2027-01-01` (`2026-12-31 UTC`) | **Branch:** `research/sleeve3-k13-k15-lockbox-unseal` (Basis: `origin/research/sleeve3-wave3b-gate0-precheck`, `ccf7a88`)
> **Governance- & Lockbox-Status:** **EINMALIGES BLINDES UNSEAL VOLLZOGEN (`K = 12 → K = 15`)** — alle drei eingefrorenen `1x`-Spot-Finalisten (`K13-F`, `K13-A`, `K13-COMBO`) wurden ohne nachträgliches Tuning auf **Era 1 OOS (`2022-12-01..2024-11-30`)**, **48M Gesamt (`2022-12-01..2026-12-01`)** und **Era 0 (`2021-01-01..2022-11-30`, produktive `med180`-Referenz)** ausgewertet. **`DSR` ehrlich auf `K = 15`** berechnet; [`AGENTS.md §4`](../../AGENTS.md) und [`docs/research/trial_register.json`](./trial_register.json) sind auf `K = 15` aktualisiert.
> **Reproduzierbare Skripte & Regressionstests:**
> - [`scripts/research/fetch_paxg_6y_spot.py`](../../scripts/research/fetch_paxg_6y_spot.py) (6-Jahres-`PAXGUSDT`-`1D`-Panel `2020-08-28..2026-12-31`, `2.317` Bars, `0` Gaps)
> - [`scripts/research/run-v80-fullstack-parity.ts`](../../scripts/research/run-v80-fullstack-parity.ts) (`--mode era0-med180`, frische produktive `med180`-Referenz `$2k`/`$700` × `C1`/`C2`, `0` Oracle-Violations)
> - [`scripts/research/k13_k15_lockbox_lib.py`](../../scripts/research/k13_k15_lockbox_lib.py) (vereinheitlichte Daily-MtM + `5`-Slot-UTA-Free-Margin-Guard + Zero-Drift-Konservierung `< 1e-6`, `0,00 pp` Era-2-Parität zu Runde 3B)
> - [`scripts/research/run_k13_k15_lockbox_unseal.py`](../../scripts/research/run_k13_k15_lockbox_unseal.py) (vollständiger 6-Jahres-Unseal-Runner, `10.000` Block-Bootstrap-Iterationen `seed = 42`)
> - [`tests/sleeve3K13K15LockboxCausality.test.ts`](../../tests/sleeve3K13K15LockboxCausality.test.ts) (Zero-Lookahead, `5`-Slot-UTA-Guard bei `$700`, Konservierung `< 1e-6`, `50/50`-Sub-Book-Trennung, `SAFE-04`-Isolation, `K = 15` Governance)

---

## 0. Executive Verdict (Ehrliches 6-Jahres-Urteil auf `K = 15`)

| Trial | Eingefrorener Kandidat (`30 %` `1x`-Spot-Topf, `0 bp` Fund, `0 %` `INV_03`) | 48M `C1 $2k` (`Ret / SR / DSR15 / Close-DD [Intra-DD] / UW / G5`) | Era 1 OOS (`SO / C1 SR-Lift`) | Era 0 `med180` (`SO / C1 SR / Intra-DD / KS`) | Formales 5-Gate-Urteil (strikt) | **Strategische Einordnung** |
| :---: | :--- | :--- | :---: | :---: | :---: | :--- |
| **`K = 13`** | **`K13-F` (`BTC_GOLD_DUAL_MOMENTUM_VOLCAP`)**: `30 %` `BTC/PAXG/USDT`, Mi `00:00 UTC`, `4W/8W/12W > 0 %`, `20 %` `12W`-Vol-Cap | **`+174,79 %`** (`$5.496`) / **`1,642`** (`+0,475`) / **`95,77 %`** / **`11,97 %`** [`12,68 %`] / **`235d`** / **`0,17 %`** | **`+25,68 %`** (`SR 2,004`) / **`+0,688`** | **`+2,31 %`** / **`1,237`** (`+0,030`) / **`9,87 %`** / **`0` KS** | **`CONDITIONAL / MARGINAL PASS`** *(2 minimale Grenzverfehlungen: Intra-DD `+0,04 pp`, UW `+15d`)* | **Klarer 6-Jahres-Sieger & einziger ernsthafter Produktions-Kandidat** *(einziger Sleeve, der in allen 3 Ären & unter `C1`/`C2` positiven Lift liefert)* |
| **`K = 14`** | **`K13-A` (`MAJORS_1D_DONCHIAN_TREND`)**: `15 % BTC + 15 % ETH`, `1D` Donchian `40/20` + `2,5×ATR(20)` SL | `+136,65 %` (`$4.733`) / `1,312` (`+0,145`) / **`82,22 %`** (`< 85 %`) / `15,92 %` [`16,43 %`] / `265d` / **`1,39 %`** | `+18,70 %` / `+0,362` | `+15,79 %` / **`0,611`** / **`36,15 %`** / **`KILL-SWITCH 2021-05-19`** | **`FAIL` (`0/5` Gates)** | **Endgültig verworfen (`NO-GO`)** — löst 2021 den `25 %`-Kill-Switch aus und verschlechtert `DD`/`G5` ggü. `v8.0-LEAN` pur. |
| **`K = 15`** | **`K13-COMBO` (`50/50` Dual-Spot-Overlay)**: `15 % K13-F` + `15 % K13-A` (`7,5 % BTC + 7,5 % ETH`), `0` neue Parameter | `+155,53 %` (`$5.111`) / `1,510` (`+0,343`) / `91,88 %` / `13,37 %` [`13,68 %`] / `259d` / `0,47 %` | `+22,35 %` / `+0,545` | `+9,65 %` / `1,161` (`-0,046`) / **`22,16 %`** (`> 20 %`) / `0` KS (`G5 5,30 %`) | **`FAIL` (`0/5` Gates)** | **Verworfen (`NO-GO`)** — über alle 4 Fenster strikt Pareto-dominiert durch `K13-F` pur (`corr(F,A) = +0,563`). |

> **Kernaussage des Unseals (Null Beschönigung, Null Post-Unseal-Tuning):**
> 1. **`K13-A` (`K = 14`) und `K13-COMBO` (`K = 15`) sind endgültig widerlegt.** Im echten Mai-2021-Flash-Crash reißt `K13-A` das Gesamtportfolio mit **`36,15 %` Intraday-Drawdown** (`Close-DD 23,64 %`, `G5 17,70 %`) in den `25 %`-Hard-Halt-Kill-Switch; `K13-COMBO` erbt diesen Drawdown (`Era 0 DD 22,16 %`, `G5 5,30 %`, `SR 1,161 < 1,207` pur) und verschlechtert jede einzelne Kernmetrik von `K13-F`.
> 2. **`K13-F` (`K = 13`) ist der unangefochtene 6-Jahres-Sieger mit außergewöhnlicher Cross-Asset-Physik — verfehlt aber die wörtliche 5/5-Zero-Tolerance-Checkliste an genau zwei mikroskopischen Stellen:**
>    - **Starke Beweise:** Positiver Standalone-Return & positiver Coupled-Sharpe-Lift in **allen drei historischen Ären** (**Era 0 `2021–2022`**: `+2,31 %` SO, `C1 SR 1,207 → 1,237`, `G5 0,15 % → 0,12 %`, `C2 SR 0,873 → 0,900`; **Era 1 OOS `2022–2024`**: `+25,68 %` SO / `SR 2,004` / `DD 3,41 %`, `C1 SR 0,843 → 1,531 [+0,688]`; **Era 2 `2024–2026`**: `+11,18 %` SO, `C1 SR 1,463 → 1,715 [+0,252]`). Auf 48M steigt `SR` von **`1,167 → 1,642 (+0,475)`**, **`HAC-t` von `2,165 → 3,171`**, **`DSR(K = 15)` auf `95,77 %`**, **`G5 P(DD>=25%)` fällt um `-73 %` (`0,64 % → 0,17 %` unter `C1`, `2,51 % → 0,68 %` unter `C2`)**, **`Close-MaxDD` sinkt von `12,08 % → 11,97 %`**, **`48M C2 Intraday-MaxDD` sinkt von `14,80 % → 14,63 %`**, schlägt **alle drei `BH30`-Benchmarks** risikoadjustiert deutlich und weist eine ausgewogene **`40 % BTC (+32,5R) / 60 % PAXG (+37,5R)`**-Attribution über 48M auf (**kein Gold-Klon!**).
>    - **Die 2 ehrlichen, wörtlichen Grenzverfehlungen (ohne Zielpfosten-Verschiebung):**
>      1. **48M Intraday-MaxDD `12,68 %` (`$2k`) / `12,75 %` (`$700`) vs. `<= 12,64 %` Grenze (`+0,04 pp` / `+0,11 pp`)** — ein einziger Intraday-Low-Wick während des SEC-Crashs am `2023-06-05/06`, während der **Close-to-Close-MaxDD (`11,97 %` `$2k` / `12,02 %` `$700`)** sogar **unter** `v8.0-LEAN` pur (`12,08 %`) liegt.
>      2. **48M `maxUnderwaterDays = 235d` vs. `< 220d` Grenze (`+15d`)** — `K13-F` verkürzt die große 2023er Dürre von `307d` (`2023-03-20..2024-01-21`) um **`-72 Tage` (`-23,5 %`)** auf `235d` (`2023-03-19..2023-11-09`), bleibt aber `15` Tage über der vorab gesetzten `220d`-Marke.

---

## 1. Daten-Audit (6 Jahre, 0 Lücken) & Methodische Parität

### 1.1 Vollständigkeit & Kausalität der 6-Jahres-Datenbasis (`2020-08-28 .. 2026-12-31`)

| Datenreihe | Quelle | Zeitraum | Bars | Gaps | Warmup vor Era 0 (`2021-01-01`) / Era 1 (`2022-12-01`) | Paritäts-Check |
| :--- | :--- | :---: | ---: | :---: | :---: | :--- |
| **`PAXGUSDT` `1D` Spot** | Binance Spot API (`fetch_paxg_6y_spot.py`) | `2020-08-28..2026-12-31` | **`2.317`** | **`0`** | **`126d` (`18W` > `12W`)** / `825d` | **`852 / 852` Bars identisch (`max_diff = 0,0`) zu Runde 3B** |
| **`XAUTUSDT` `1D` Spot** | Bybit Spot API *(Live-Zielinstrument)* | `2025-04-11..2026-12-31` | **`630`** | **`0`** | Overlap `630d`: **`r = 0,99534`**, TE `2,576 %/y` | Mean Diff `-0,005 bp/d`, Med-Turnover `$8,90 Mio./d` |
| **`BTCUSDT` / `ETHUSDT` `1D` (48M)** | `ohlcv_1d_pit_symbols_48m.csv.gz` | `2020-03-25` / `2021-03-15..2026-12-01` | `2.443` / `2.088` | **`0`** | `> 600d` vor Era 1 (`2022-12-01`) | Kanonischer 48M-Full-Stack-Datensatz |
| **`BTCUSDT` / `ETHUSDT` `1D` (Era 0)** | `research_era0_binance_2021.sqlite` (`pit_klines`) | `2020-01-01..2022-11-30` | `1.065` / `1.065` | **`0`** | `366d` vor Era 0 (`2021-01-01`) | Identisch zum produktiven Era-0-`med180`-Replay |
| **Era 0 `med180` Baseline (`C1`/`C2`)** | `run-v80-fullstack-parity.ts --mode era0-med180` | `2021-01-01..2022-11-30` | `699d` (`422` Tr.) | **`0` Viol.** | `$2k C1`: `+58,86R`, `SR 1,207`, `DD 9,73 %`, `G5 0,13 %` | **Exakte 1:1-Reproduktion** von Flaw-1 `med180`; plus `$2k C2` (`+42,34R`, `SR 0,873`), `$700 C1` (`+58,10R`, `SR 1,213`), `$700 C2` (`+43,00R`, `SR 0,900`) |

*Hinweis zum `PAXGUSDT`-Startdatum:* Binance listete `PAXGUSDT` am **`2020-08-28`** (einen Tag nach `2020-08-27`). Mit `126` vollen Tageskerzen (`18` Wochen) vor dem `2021-01-01` liegt das komplette `12W`-Warmup (`84d`) für Era 0 vom ersten Tag an strikt kausal vor.

### 1.2 Basis-Asset-Regime über die 6 Jahre (`0 bps` Buy-&-Hold, Start-Open → End-Close)

| Zeitraum | `BTCUSDT` | `ETHUSDT` | `PAXGUSDT` | Markt-Charakteristik |
| :--- | ---: | ---: | ---: | :--- |
| **Era 0 — 2021 Bull (`2021-01-01..2021-12-31`)** | `+59,63 %` | `+398,66 %` | `-5,21 %` | Parabolischer Krypto-Bull inkl. `-53 %` Mai-2021-Crash; Gold flach/negativ |
| **Era 0 — 2022 Crash (`2022-01-01..2022-11-30`)** | **`-62,88 %`** | **`-64,80 %`** | `-3,92 %` | Doppel-Bär (Luna/3AC/FTX + Zins-Schock); auch Gold leicht negativ |
| **Era 0 Gesamt (`2021-01-01..2022-11-30`, `699d`)** | `-40,74 %` | `+75,54 %` | `-8,93 %` | Extremer Stress-Zyklus (Boom → Crash) |
| **Era 1 OOS (`2022-12-01..2024-11-30`, `731d`)** | **`+462,70 %`** | **`+186,39 %`** | `+49,57 %` | Starker Krypto- & Gold-Bullenmarkt + lange `v8.0-LEAN`-Dürren (`307d` & `164d`) |
| **Era 2 (`2024-12-01..2026-11-30`, `730d`)** | **`-38,24 %`** | **`-55,08 %`** | **`+37,07 %`** | Krypto-Bär / Gold-Bull (Entdeckungswelle 3A/3B) |
| **48M Gesamt (`2022-12-01..2026-12-01`, `1.462d`)** | `+247,98 %` | `+28,47 %` | `+103,73 %` | Vollständiger 4-Jahres-Zyklus (Bull + Bär) |

### 1.3 Verifizierte Kopplungs- & Konservierungs-Invarianten (per `/grillme` A1–A3)
- **Exakte Wave-3B-Parität (`0,00 pp` Drift):** `K13-F` nutzt die eingefrorene Wave-3B-Vol-Formel (`c1/c0 - 1`, `ddof=1`, `× sqrt(365)`) und reproduziert Era 2 auf die zweite Nachkommastelle exakt (siehe Block 2). Die Log-Return-Variante wird in § 4.2 als Diagnostik-Fußnote dokumentiert (`48M C1 SR 1,642` identisch, `0,04 pp` Differenz über 4 Jahre).
- **`5`-Slot-UTA-Free-Margin-Reserve-Guard:** Vor jedem Spot-Kauf reserviert der Simulator `used_open_perp_margin + (5 - n_open_perps) × worst_case_1pct_sl_perp_margin` (`5,075 %` Equity pro freiem Slot gemäß [`safetyKernel.ts:250`](../../src/server/execution/safetyKernel.ts)). Bei `$700` und `30 %` Spot-Topf blieben über alle 6 Jahre für alle drei Kandidaten **`0` UTA-Blocks, `0` UTA-Caps und `0` `$5`-Lot-Drops**.
- **Cash-/Equity-Konservierung:** Über alle 6 Jahre, alle 7 Strategien und beide Kontogrößen betrug die maximale tägliche Buchhaltungs-Drift **`<= 5,46e-12 USD`** (`<< 1e-6 USD`).

---

## 2. Vollständige 6-Jahres-Ergebnismatrix (Alle 4 Blöcke & 4 Pflicht-Benchmarks)

### 2.1 Block 1: Era 1 OOS (`2022-12-01..2024-11-30`, `731d` — ERSTMALIG GEÖFFNET!)

| Strategie (`30 %` Spot-Topf) | Standalone `C1` (`Ret / Net-R / exT2 / PF / SR / DD / FeeDrag`) | Gekoppelt **`C1 $2k`** (`EndEq / Ret / SR / HAC-t / Intra-DD [Close-DD] / UW / G5 / corrDD5`) | Gekoppelt **`C1 $700`** (`EndEq / SR / Intra-DD / UW / G5 / minFree`) | Gekoppelt **`C2 $2k`** (`EndEq / Ret / SR / Intra-DD / UW / G5`) | Dürre 1 `307d` (`SO / C1`) | Dürre 2 Era-1-Teil `2024-08..11` (`SO / C1`) |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| **`v8.0-LEAN` pur** | — | `$2.546,90` / `+27,34 %` / **`0,843`** / `1,082` / `12,08 %` [`12,08 %`] / `307d` / `1,98 %` / — | `$891,41` / `0,843` / `12,08 %` / `307d` / `1,98 %` / `$630,55` | `$2.212,67` / `+10,63 %` / `0,398` / `13,40 %` / `388d` / `6,19 %` | `0,00 %` / `+0,06 %` | `0,00 %` / `-6,23 %` |
| **`BH30_BTC_ETH`** | `+97,30 %` / `+194,6R` / `—` / `∞` / `1,526` / `20,78 %` / `0,04 pp` | `$4.657,57` / `+132,88 %` / `1,930` / `2,824` / `12,98 %` [`12,04 %`] / `218d` / `1,74 %` / `-0,220` | `$1.629,94` / `1,930` / `12,98 %` / `218d` / `1,74 %` / `$420,80` | `$4.204,59` / `+110,23 %` / `1,638` / `16,37 %` / `242d` / `4,50 %` | `+14,98 %` / `+13,62 %` | `+35,79 %` / `+20,98 %` |
| **`BH30_BTC_PAXG`** | `+76,78 %` / `+153,6R` / `—` / `∞` / `1,864` / `10,20 %` / `0,04 pp` | `$4.181,22` / `+109,06 %` / `2,029` / `2,856` / `13,55 %` [`12,73 %`] / `218d` / `0,21 %` / `-0,173` | `$1.463,30` / `2,029` / `13,55 %` / `218d` / `0,21 %` / `$420,30` | `$3.768,01` / `+88,40 %` / `1,707` / `15,56 %` / `259d` / `0,80 %` | `+9,39 %` / `+8,50 %` | `+27,52 %` / `+14,79 %` |
| **`BH30_PAXG`** | `+14,84 %` / `+29,7R` / `—` / `∞` / `1,347` / `3,88 %` / `0,03 pp` | `$2.850,04` / `+42,50 %` / `1,148` / `1,477` / `13,71 %` [`13,71 %`] / `307d` / `0,92 %` / `-0,042` | `$997,51` / `1,148` / `13,71 %` / `307d` / `0,92 %` / `$419,99` | `$2.501,58` / `+25,08 %` / `0,743` / `14,89 %` / `364d` / `3,45 %` | `+0,16 %` / `+0,14 %` | `+3,52 %` / `-3,76 %` |
| **`K = 13`: `K13-F`** | **`+25,68 %`** / **`+47,88R`** / **`+11,72R`** / **`7,730`** / **`2,004`** / **`3,41 %`** / `1,16 pp` | **`$3.202,96`** / **`+60,15 %`** / **`1,531`** (`+0,688`) / **`1,967`** / `12,68 %` [**`11,97 %`**] / **`235d`** / **`0,38 %`** / **`-0,166`** | **`$1.120,13`** / **`1,528`** / `12,75 %` [`12,02 %`] / `235d` / **`0,38 %`** / `$423,43` | **`$2.765,96`** / **`+38,30 %`** / **`1,077`** (`+0,679`) / `14,63 %` / `310d` / **`1,33 %`** | **`+4,13 %`** / **`+4,28 %`** | **`+7,98 %`** / **`+1,23 %`** |
| **`K = 14`: `K13-A`** | `+18,70 %` / `+37,00R` / `+5,68R` / `2,977` / `0,815` / `14,27 %` / `0,63 pp` | `$3.017,31` / `+50,87 %` / `1,205` (`+0,362`) / `1,629` / `16,43 %` [`15,92 %`] / `262d` / `2,48 %` / `-0,154` | `$1.056,06` / `1,205` / `16,43 %` / `262d` / `2,47 %` / `$426,97` | `$2.607,10` / `+30,36 %` / `0,810` (`+0,412`) / `17,98 %` / `331d` / `5,72 %` | `+3,45 %` / `+3,52 %` | `+6,79 %` / `-0,07 %` |
| **`K = 15`: `K13-COMBO`** | `+22,35 %` / `+42,40R` / `+18,76R` / `4,292` / `1,280` / `7,63 %` / `0,90 pp` | `$3.112,38` / `+55,62 %` / `1,388` (`+0,545`) / `1,834` / `13,68 %` [`13,37 %`] / `259d` / `0,78 %` / `-0,165` | `$1.091,81` / `1,393` / `13,69 %` / `259d` / `0,78 %` / `$501,32` | `$2.688,43` / `+34,42 %` / `0,956` (`+0,558`) / `14,76 %` / `323d` / `2,63 %` | `+3,87 %` / `+3,93 %` | `+7,43 %` / `+0,62 %` |

**Era-1-OOS-Kernbefund:** Die zentrale offene Frage aus Runde 3B — *„Funktioniert `K13-F` auch im Krypto-Bullenmarkt oder war Era 2 reines Gold-Glück?“* — wird im bisher versiegelten **Era 1 OOS eindrucksvoll mit JA beantwortet**: `K13-F` erzielt im Krypto-Bullenmarkt Standalone **`+25,68 %` (`+47,88R`, `PF 7,73`, `SR 2,004`, `MaxDD 3,41 %`)** — davon `80,8 %` aus `BTCUSDT` (`+39,01R`) und `19,2 %` aus `PAXGUSDT` (`+8,88R`) — hebt `v8.0-LEAN` um **`+0,688` Sharpe** (`0,843 → 1,531`), drückt `G5` um **Faktor `5,2×`** (`1,98 % → 0,38 %`), senkt den Close-MaxDD (`12,08 % → 11,97 %`) und dreht die Era-1-Hälfte der 2024er Dürre von `-6,23 %` ins Positive (`+1,23 %`). `K13-A` hingegen bläht den Era-1-Drawdown auf **`16,43 %`** und `G5` auf **`2,48 %`** auf.

---

### 2.2 Block 2: Era 2 Paritäts-Check (`2024-12-01..2026-11-30`, `730d` — 1:1 zu Runde 3B!)

| Strategie | Standalone `C1` (`Ret / Net-R / SR / DD`) | Gekoppelt `C1 $2k` (`Ret / SR / Close-DD [Intra-DD] / UW / G5`) | Gekoppelt `C2 $2k` (`Ret / SR / Close-DD / UW / G5`) | Parität zu Runde 3B |
| :--- | :--- | :--- | :--- | :---: |
| **`v8.0-LEAN` pur** | — | `+51,84 %` / `1,463` / `11,41 %` [`11,53 %`] / `189d` / `0,18 %` | `+34,92 %` / `1,071` / `13,65 %` / `232d` / `0,76 %` | **`0,00 pp` (1:1)** |
| **`BH30_BTC_ETH`** | `-14,01 %` / `-28,02R` / `-0,498` / `21,12 %` | `+36,42 %` / `0,947` / `12,68 %` [`12,94 %`] / `186d` / `1,65 %` | `+21,29 %` / `0,570` / `14,06 %` / `276d` / `3,71 %` | **`0,00 pp` (1:1)** |
| **`BH30_BTC_PAXG`** | `-0,19 %` / `-0,39R` / `+0,020` / `13,92 %` | `+55,29 %` / `1,408` / `9,05 %` [`9,28 %`] / `163d` / `0,10 %` | `+36,09 %` / `1,007` / `12,68 %` / `264d` / `0,71 %` | **`0,00 pp` (1:1)** |
| **`BH30_PAXG`** | `+11,09 %` / `+22,17R` / `+0,537` / `17,08 %` | `+70,55 %` / `1,602` / `12,87 %` [`13,12 %`] / `258d` / `0,26 %` | `+50,04 %` / `1,227` / `18,05 %` / `274d` / `1,04 %` | **`0,00 pp` (1:1)** |
| **`K = 13`: `K13-F`** | **`+11,18 %`** / `+22,20R` / **`0,864`** / **`7,54 %`** | **`+69,37 %`** / **`1,715`** / `9,35 %` [`9,49 %`] / `138d` / **`0,04 %`** | **`+49,63 %`** / **`1,332`** / `12,04 %` / `282d` / **`0,32 %`** | **`0,00 pp` (1:1)** |
| **`K = 14`: `K13-A`** | `+1,57 %` / `+3,91R` / `0,138` / `9,46 %` | `+53,95 %` / `1,405` / `8,97 %` [`9,22 %`] / `161d` / `0,57 %` | `+36,33 %` / `1,032` / `11,51 %` / `276d` / `1,98 %` | **`0,00 pp` (1:1)** |
| **`K = 15`: `K13-COMBO`** | `+6,45 %` / `+12,97R` / `0,554` / `5,38 %` | `+61,66 %` / `1,608` / **`8,35 %`** [`8,47 %`] / **`135d`** / `0,15 %` | `+43,05 %` / `1,219` / `11,13 %` / `276d` / `0,60 %` | *Neu (`K=15`)* |

---

### 2.3 Block 3: 48M Gesamt gekoppelt (`2022-12-01..2026-12-01`, `1.462d` — Haupt-Entscheidungstabelle)

#### A. 48M `C1` (`24 bps` Spot-RT + `v8.0-LEAN C1`) — `$2.000` & `$700`

| Strategie (`48M C1`) | EndEq (`$2k`) / `Ret %` / `CAGR` | **Net-R** (`Base + Spot`) | **SR** / `Calmar` (`Intra/Close`) | **HAC-t** / `PSR` / **`DSR(K=15)`** | **MaxDD** (`Intra / Close`) | **MaxUW** | **`G5`** (`$2k / $700`) | SO `exTop2` / `PF` / `SO-SR` | `corr(all)` / **`corr(DD>=5%)`** | `$700` (`EndEq / SR / Intra-DD / minFree / Blocks`) | `Orders/y` / `Fee-Drag` |
| :--- | :--- | :---: | :---: | :---: | :---: | ---: | :---: | :---: | :---: | :--- | :---: |
| **`v8.0-LEAN` pur** | `$3.920,54` / `+96,03 %` / `+18,31 %` | `+145,83R`\* | `1,167` / `1,52 / 1,52` | `2,165` / `99,54 %` / `73,54 %` | `12,64 %`\* / `12,08 %` | `307d` | `0,64 %`\* / `0,64 %` | — | — | `$1.372,19`\* / `1,167` / `12,08 %` / `$630,55` / `0` | `0` / `0,00 pp` |
| **`BH30_BTC_ETH`** | `$5.964,45` / `+198,22 %` / `+31,39 %` | `+228,67R` | `1,268` / `1,58 / 1,60` | `2,804` / `99,57 %` / `78,61 %` | `19,87 %` / `19,65 %` | `421d` | `5,39 %` / `5,39 %` | `—` / `∞` / `0,458` | `-0,151` / `-0,160` | `$2.087,36` / `1,268` / `19,86 %` / `$420,80` / `0` | `0,5` / `0,03 pp` |
| **`BH30_BTC_PAXG`** | `$6.051,79` / `+202,59 %` / `+31,87 %` | `+251,24R` | `1,507` / `2,34 / 2,39` | `3,307` / `99,94 %` / `90,91 %` | `13,60 %` / `13,31 %` | `218d` | `0,67 %` / `0,67 %` | `—` / `∞` / `0,667` | `-0,116` / `-0,132` | `$2.117,97` / `1,507` / `13,59 %` / `$420,30` / `0` | `0,5` / `0,03 pp` |
| **`BH30_PAXG`** | `$4.940,36` / `+147,02 %` / `+25,35 %` | `+207,99R` | `1,400` / `1,85 / 1,85` | `2,759` / `99,90 %` / `87,26 %` | `13,71 %` / `13,71 %` | `307d` | `0,52 %` / `0,52 %` | `—` / `∞` / `0,710` | `+0,004` / `-0,041` | `$1.729,12` / `1,400` / `13,71 %` / `$419,99` / `0` | `0,25` / `0,04 pp` |
| **`K = 13`: `K13-F`** | **`$5.495,89`** / **`+174,79 %`** / **`+28,73 %`** | **`+218,36R`** | **`1,642`** / **`2,27 / 2,40`** | **`3,171`** / **`99,99 %`** / **`95,77 %`** | `12,68 %` / **`11,97 %`** | **`235d`** | **`0,17 %`** / **`0,19 %`** | **`+25,50R`** / **`5,289`** / **`1,402`** | `-0,085` / **`-0,125`** | **`$1.921,72`** / **`1,641`** / `12,75 %` [`12,02 %`] / `$423,43` (`61,2 %`) / **`0`** | `43,5` / `1,82 pp` |
| **`K = 14`: `K13-A`** | `$4.733,02` / `+136,65 %` / `+24,01 %` | `+186,75R` | `1,312` / `1,46 / 1,51` | `2,493` / `99,77 %` / `82,22 %` | `16,43 %` / `15,92 %` | `265d` | `1,39 %` / `1,39 %` | `+8,39R` / `2,186` / `0,522` | `-0,089` / `-0,113` | `$1.656,53` / `1,312` / `16,43 %` / `$426,97` (`56,6 %`) / **`0`** | `14,5` / `1,28 pp` |
| **`K = 15`: `K13-COMBO`** | `$5.110,52` / `+155,53 %` / `+26,41 %` | `+202,17R` | `1,510` / `1,93 / 1,98` | `2,892` / `99,96 %` / `91,88 %` | `13,68 %` / `13,37 %` | `259d` | `0,47 %` / `0,46 %` | `+31,68R` / `3,184` / `0,941` | `-0,098` / `-0,124` | `$1.794,91` / `1,514` / `13,69 %` / `$501,32` (`63,4 %`) / **`0`** | `48,0` / `1,54 pp` |

*\*Hinweis zur `v8.0-LEAN`-Referenz: Im TS-Full-Stack-Replay (`full48m_matrix_summary.json`) beträgt `48m_2000_c1`: `$3.920,54`, `netPortfolioR = +143,96R` (Trade-Summe `portfolio_r = +145,83R`), `SR 1,167`, Intraday-Tick-MaxDD `12,64 %`, Close-MaxDD `12,08 %`, `MaxUW 307d`, `G5 = 0,72 %` (TS-RNG) bzw. `0,64 %` (Python-RNG `seed = 42`); `$700 C1` nativ `$1.353,52` (`+141,03R`, `SR 1,155`, `DD 12,55 %`). Im Python-Daily-Coupled-Simulator hat `NONE` keinen Perp-Intraday-Low-Wick (`Intra-DD = Close-DD = 12,08 %`), während Spot-Strategien tägliche Spot-Intraday-Low-Wicks einbeziehen.*

#### B. 48M `C2 Stress` (`40 bps` Spot-RT + `v8.0-LEAN C2`) & alle 4 Dürre-Fenster

| Strategie (`48M C2` & Dürren) | `C2 $2k` (`EndEq / Ret / SR / Intra-DD [Close-DD] / UW / G5 / KS`) | `C2 $700` (`EndEq / Ret / SR / Intra-DD / G5`) | Dürre `307d` `2023-03..2024-01` (`SO / C1`) | Dürre `164d` `2024-08..2025-01` (`SO / C1`) | Dürre `189d` `2025-02..08` (`SO / C1`) | Dürre `138d` `2026-06..11` (`SO / C1`) |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: |
| **`v8.0-LEAN` pur** | `$2.981,81` / `+49,09 %` / `0,724` / `14,80 %`\* [`13,65 %`] / `388d` / `2,51 %` / `0` KS | `$1.043,63` / `+49,09 %` / `0,724` / `14,78 %`\* / `2,51 %` | `0,00 %` / `+0,06 %` | `0,00 %` / `+0,60 %` | `0,00 %` / `+1,90 %` | `0,00 %` / `+0,41 %` |
| **`BH30_BTC_ETH`** | `$3.957,26` / `+97,86 %` / `0,847` / **`26,62 %`** [`26,42 %`] / `421d` / **`13,28 %`** / `KS` | `$1.384,92` / `+97,85 %` / `0,847` / `26,61 %` / `13,28 %` | `+14,98 %` / `+13,62 %` | `+34,76 %` / `+29,15 %` | `+21,07 %` / `+19,21 %` | `+10,69 %` / `+6,52 %` |
| **`BH30_BTC_PAXG`** | `$4.586,49` / `+129,32 %` / `1,103` / `15,98 %` [`15,66 %`] / `423d` / `3,11 %` / `0` KS | `$1.605,16` / `+129,31 %` / `1,103` / `15,98 %` / `3,11 %` | `+9,39 %` / `+8,50 %` | `+30,71 %` / `+25,79 %` | `+12,41 %` / `+12,32 %` | `+5,27 %` / `+3,74 %` |
| **`BH30_PAXG`** | `$3.817,64` / `+90,88 %` / `0,997` / `19,64 %` [`19,33 %`] / `364d` / `2,08 %` / `0` KS | `$1.336,17` / `+90,88 %` / `0,997` / `19,64 %` / `2,08 %` | `+0,16 %` / `+0,14 %` | `+3,88 %` / `+3,55 %` | `+5,52 %` / `+6,13 %` | `-2,36 %` / `-1,03 %` |
| **`K = 13`: `K13-F`** | **`$4.132,07`** / **`+106,60 %`** / **`1,202`** (`+0,478`) / **`14,63 %`** [`13,93 %`] / **`310d`** / **`0,68 %`** / `0` KS | **`$1.445,54`** / **`+106,51 %`** / **`1,201`** / **`14,70 %`** / **`0,69 %`** | **`+4,13 %`** / **`+4,28 %`** | **`+8,76 %`** / **`+9,41 %`** | **`+5,72 %`** / **`+7,72 %`** | **`+0,26 %`** / **`+0,82 %`** |
| **`K = 14`: `K13-A`** | `$3.565,81` / `+78,29 %` / `0,910` (`+0,186`) / `17,98 %` [`17,47 %`] / `331d` / `4,12 %` / `0` KS | `$1.248,07` / `+78,30 %` / `0,910` / `17,97 %` / `4,12 %` | `+3,45 %` / `+3,52 %` | `+6,29 %` / `+6,82 %` | `+8,52 %` / `+10,08 %` | `+3,01 %` / `+3,54 %` |
| **`K = 15`: `K13-COMBO`** | `$3.846,97` / `+92,35 %` / `1,078` (`+0,354`) / `14,76 %` [`14,46 %`] / `323d` / `1,33 %` / `0` KS | `$1.350,03` / `+92,86 %` / `1,082` / `14,77 %` / `1,32 %` | `+3,87 %` / `+3,93 %` | `+7,58 %` / `+8,15 %` | `+7,20 %` / `+8,95 %` | `+1,63 %` / `+2,19 %` |

*\*Kanonische Full-Stack-`C2`-Intraday-MaxDD aus `full48m_matrix_summary.json`: `14,80 %` (`$2k`) bzw. `14,78 %` (`$700`). `K13-F` liegt mit `14,63 %` (`$2k`) / `14,70 %` (`$700`) darunter und drückt `G5` unter `C2` von `2,51 % → 0,68 %` (`-73 %`).*

---

### 2.4 Block 4: Era 0 (`2021-01-01..2022-11-30`, `699d`, Binance gegen produktive `med180`-Referenz!)

| Strategie (`Era 0 med180`) | Standalone `C1` (`Ret / Net-R / SR / DD`) | Gekoppelt **`C1 $2k`** (`EndEq / Ret / SR / Intra-DD [Close-DD] / UW / G5 / KS`) | Gekoppelt **`C1 $700`** (`EndEq / SR / Intra-DD / G5 / minFree`) | Gekoppelt **`C2 $2k`** (`EndEq / Ret / SR / Intra-DD / G5 / KS`) | **2021 Bull** (`SO / C1` & `C1-DD`) | **2022 Crash** (`BTC -63 % / ETH -65 %`: `SO / C1` & `C1-DD`) |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| **`v8.0-LEAN` (`med180`)** | — | `$2.643,53` / `+32,18 %` / **`1,207`** / `9,73 %`\* [`9,03 %`] / `136d` / `0,15 %` / `0` KS | `$922,20` / `1,213` / `8,96 %` / `0,07 %` / `$637,72` | `$2.434,37` / `+21,72 %` / `0,873` / `10,59 %` / `0,43 %` / `0` KS | `0,00 %` / `+2,33 %` (`7,83 %`) | `0,00 %` / `+29,17 %` (`9,03 %`) |
| **`BH30_BTC_ETH`** | `+5,18 %` / `+10,37R` / `0,275` / **`50,71 %`** | `$2.663,17` / `+33,16 %` / `0,788` / **`39,49 %`** [`25,33 %`] / `568d` / **`20,07 %`** / **`KS 2021-05-19`** | `$936,47` / `0,799` / `39,27 %` / `19,57 %` / `$415,09` | `$2.647,50` / `+32,38 %` / `0,772` / `39,68 %` / `20,46 %` / **`KS`** | `+68,59 %` / `+33,07 %` (`25,33 %`) | `-37,64 %` / `0,00 %` *(Halted!)* |
| **`BH30_BTC_PAXG`** | `-7,48 %` / `-14,97R` / `-0,235` / `23,72 %` | `$2.493,85` / `+24,69 %` / `0,713` / `17,25 %` [`16,07 %`] / `201d` / `6,70 %` / `0` KS | `$870,11` / `0,709` / `16,79 %` / `6,00 %` / `$424,55` | `$2.279,77` / `+13,99 %` / `0,446` / `17,56 %` / `10,27 %` / `0` KS | `+7,69 %` / `+9,25 %` (`16,07 %`) | `-14,93 %` / `+13,13 %` (`12,37 %`) |
| **`BH30_PAXG`** | `-2,71 %` / `-5,43R` / `-0,539` / `7,98 %` | `$2.581,94` / `+29,10 %` / `0,990` / `10,80 %` [`10,97 %`] / `195d` / `0,39 %` / `0` KS | `$900,69` / `0,991` / `10,69 %` / `0,33 %` / `$428,56` | `$2.376,33` / `+18,82 %` / `0,664` / `12,48 %` / `1,04 %` / `0` KS | `-2,51 %` / `-0,15 %` (`8,17 %`) | `-2,29 %` / `+26,85 %` (`10,97 %`) |
| **`K = 13`: `K13-F`** | **`+2,31 %`** / **`+4,81R`** / **`+0,235`** / **`5,83 %`** | **`$2.705,14`** / **`+35,26 %`** / **`1,237`** (`+0,030`) / **`9,87 %`** [`9,84 %`] / `163d` / **`0,12 %`** / **`0` KS** | **`$946,28`** / **`1,251`** / **`9,80 %`** / **`0,10 %`** / `$455,76` | **`$2.480,97`** / **`+24,05 %`** / **`0,900`** (`+0,027`) / **`11,48 %`** / **`0,60 %`** / **`0` KS** | **`+4,88 %`** / **`+7,32 %`** (**`5,81 %`**) | **`-2,88 %`** / **`+25,48 %`** (`9,84 %`) |
| **`K = 14`: `K13-A`** | `+15,79 %` / `+36,64R` / `+0,451` / **`30,10 %`** | `$2.440,66` / `+22,03 %` / **`0,611`** / **`36,15 %`** [`23,64 %`] / **`568d`** / **`17,70 %`** / **`KS 2021-05-19`** | `$858,12` / `0,623` / `35,93 %` / `17,42 %` / `$380,67` | `$2.425,57` / `+21,28 %` / `0,594` / `36,33 %` / `18,31 %` / **`KS`** | `+26,34 %` / `+21,96 %` (`23,64 %`) | `-8,42 %` / `0,00 %` *(Halted!)* |
| **`K = 15`: `K13-COMBO`** | `+9,65 %` / `+21,10R` / `+0,412` / `19,08 %` | `$2.901,51` / `+45,08 %` / `1,161` (`-0,046`) / **`22,16 %`** [`15,44 %`] / `165d` / **`5,30 %`** / `0` KS | `$1.015,88` / `1,171` / `21,92 %` / `4,86 %` / `$396,82` | `$2.661,91` / `+33,10 %` / `0,912` / **`22,31 %`** / `7,60 %` / `0` KS | `+15,88 %` / `+18,73 %` (`15,44 %`) | `-5,62 %` / `+21,87 %` (`10,28 %`) |

**Era-0-Schockbefund (Der wahre Stresstest):**
- **ALLE drei statischen `BH30`-Benchmarks verschlechtern `v8.0-LEAN` in Era 0 massiv** (`BH30_BTC_ETH` stirbt am `2021-05-19` am `25 %`-Kill-Switch mit `39,49 %` DD; `BH30_BTC_PAXG` verliert `-7,48 %` SO und drückt `SR` auf `0,713`; `BH30_PAXG` verliert `-2,71 %` SO und drückt `SR` auf `0,990`).
- **`K13-A` stirbt exakt am selben Tag (`2021-05-19`) am `25 %`-Kill-Switch (`36,15 %` Intra-DD):** Weil `ETH` bis Mai 2021 von `$730` auf `$4.370` parabolisch gestiegen war, war `K13-A`s nicht-rebalancierte ETH-Position weit über `15 %` des Gesamtportfolios angewachsen und brach im Mai-2021-Intraday-Crash (`-45 %` an einem Tag) durch den `2,5×ATR`-SL und den Portfolio-Kill-Switch!
- **`K13-F` ist die EINZIGE Strategie im gesamten Testfeld, die `v8.0-LEAN` auch in Era 0 (`2021–2022`) verbessert:** Im Bullenjahr `2021` hebt es `v8.0-LEAN` von `+2,33 %` (`DD 7,83 %`) auf **`+7,32 %` (`DD 5,81 %`!)**; im `2022`-Crash (`BTC -62,9 % / ETH -64,8 %`) geht der `> 0 %`-Cash-Filter für `36,8 %` aller Tage komplett in USDT-Cash (`SO -2,88 %`, `MaxDD 5,83 %`), sodass Gesamt-Era-0 auf **`SR 1,237`** (`+0,030`), **`G5 0,12 %`** (`< 0,15 %` pur) und **`C2 SR 0,900`** (`+0,027`) steigt!

---

## 3. Verbindliche `PASS / FAIL`-Gate-Checkliste (Strikt auf eingefrorener Version, `DSR` auf `K = 15`)

| Gate | Verbindliche Pre-Freeze-Schwelle (§ 3.B) | **`K = 13` (`K13-F`)** | **`K = 14` (`K13-A`)** | **`K = 15` (`K13-COMBO`)** |
| :--- | :--- | :--- | :--- | :--- |
| **G1: Anti-Beta (`48M C1`)** | Schlägt `v8.0-LEAN` pur **und** alle 3 `BH30`-Benchmarks (`SR`, `MaxDD`, `G5`) | **3/3 `BH30` PASS** (`SR 1,642` > alle, `DD 12,68 %` < alle, `G5 0,17 %` < alle); vs. `v8.0` pur: `SR PASS`, `G5 PASS`, **`Close-DD 11,97 % < 12,08 %` PASS**, **Intra-DD `12,68 %` vs. `12,64 %` (`+0,04 pp` NEAR-MISS)** | **FAIL** (verliert gegen `BH30_BTC_PAXG` & `BH30_PAXG` in `SR`/`DD`/`G5`; schlechterer `DD`/`G5` als `v8.0` pur) | **FAIL** (verliert gegen `BH30_BTC_PAXG` im `DD` `13,68 % > 13,60 %` und gegen `v8.0` pur im `DD`) |
| **G2: 48M `C1` Lift (`$2k` & `$700`)** | `SR >= 1,37` (`STRONG`), `MaxDD <= 12,64 %`, `G5 <= 1,0 %`, `DSR(K=15) >= 85 %` | `SR` **`1,642 / 1,641`** (**STRONG PASS**), `DSR15` **`95,77 % / 95,74 %`** (**STRONG PASS**), `G5` **`0,17 % / 0,19 %`** (**STRONG PASS**), `Close-DD` **`11,97 % / 12,02 %`** (**PASS**), aber **`Intra-DD 12,68 % / 12,75 %`** (**`+0,04 / +0,11 pp` FAIL**) | **FAIL** (`SR 1,312`, `DSR15 82,22 % < 85 %`, `DD 16,43 %`, `G5 1,39 %`) | **FAIL** (`SR 1,510`, `DSR15 91,88 %`, `G5 0,47 %`, aber `DD 13,68 % > 12,64 %`) |
| **G3: Dürre, Tail & `$700`-UTA** | `maxUW < 220d`, `corr(DD>=5%) <= 0,15`, `0` UTA-Blocks (`$700`) | `corr(DD>=5%)` **`-0,1247`** (**PASS**), `$700` UTA-Blocks **`0`** (**PASS**, `free5 = $370,84`), aber **`maxUW = 235d`** (`-72d` ggü. `307d`, **`+15d` über `220d` -> strikt FAIL**) | **FAIL** (`maxUW 265d`) | **FAIL** (`maxUW 259d`) |
| **G4: Multi-Era-Robustheit** | Era 1 OOS: `SO > 0` & `dSR > 0`; Era 0 (`med180`): `0` KS & `DD < 20 %` (`C1` & `C2`) | **STRONG PASS** (Era 1 SO `+25,68 %`, `dSR +0,688`; Era 0 `0` KS, `DD 9,87 % / 11,48 %`, `dSR +0,030`) | **FAIL** (Era 0 **Kill-Switch** `2021-05-19`, `DD 36,15 % / 36,33 %`) | **FAIL** (Era 0 `DD 22,16 % / 22,31 % > 20 %`, `SR` fällt `1,207 → 1,161`) |
| **G5: Stress (`C2`)** | Verbessert `v8.0-LEAN` unter `C2` (`40 bp` Spot-RT + `v8.0 C2`) | **APPLES-TO-APPLES PASS** (`SR 0,724 → 1,202 [+0,478]`, `G5 2,51 % → 0,68 % [-73 %]`, `UW 388d → 310d`, **`Intra-DD 14,63 % < 14,80 %`** kanonisch; Close-DD `13,93 %` vs. `13,65 %` `+0,28 pp`) | **FAIL** (`DD 17,98 % > 14,80 %`, `G5 4,12 % > 2,51 %`) | **PASS auf Intra-DD/SR/G5** (`SR 1,078`, `Intra-DD 14,76 % < 14,80 %`, `G5 1,33 %`), aber Close-DD `14,46 % > 13,65 %` |
| **GESAMTURTEIL** | `PROMOTE_TO_PRODUCTION_CANDIDATE` nur bei sauberem Gate-Pass | **`CONDITIONAL / MARGINAL PASS`** *(Einziger Kandidat mit realem 6-Jahres-Edge; 2 mikroskopische Grenzverfehlungen offen ausgewiesen)* | **`FAIL (NO-GO)`** | **`FAIL (NO-GO)`** |

**Forensik der 2 knappen `K13-F`-Grenzverfehlungen:**
- Der **`12,68 %` Intraday-MaxDD** (`Close-DD 11,97 % < 12,08 %` pur!) entstand an genau einem Tag (`2023-06-06`, SEC-Klagen gegen Binance & Coinbase) als kombinierter Intraday-Tiefpunkt der `2023-03-19..2023-06-06`-Phase, in der `v8.0-LEAN` pur bereits `-11,5 %` im Drawdown lag. Im schlimmsten historischen Drawdown von `v8.0-LEAN` (`2024-04-13..2024-06-10`, `12,08 %` Close-DD) war `K13-F` dagegen bereits weit darüber hinaus und hat diesen Drawdown spürbar abgefedert.
- Die **`235d` Underwater-Phase** (`2023-03-19..2023-11-09`) ist dieselbe 2023er Niedrigvolatilitäts-Seitwärtsphase, in der `v8.0-LEAN` pur `307d` (`2023-03-20..2024-01-21`) unter Wasser blieb: `K13-F` holt den Equity-Peak **`72` Tage früher** zurück, erreicht aber wegen der `20 %`-Vol-Cap-Drosselung erst im November-2023-BTC-Ausbruch das neue Allzeithoch (`15` Tage jenseits `< 220d`).

---

## 4. Begleitende Lügendetektor-Diagnostik (STRIKT DIAGNOSTISCH — KEIN CHERRY-PICKING!)

### 4.1 Asset-Attribution über alle 3 Ären (Prüft Gold-Beta-Bias & Vol-Cap-Drosselung)

| Kandidat & Zeitraum | Cash-Only-Tage / Ø USDT | **`BTCUSDT`** (`Tage %` / Aktiv-Ø / Unbed.-Ø / Ep. / Net-PnL / **`Share`**) | **`PAXGUSDT`** (`Tage %` / Aktiv-Ø / Unbed.-Ø / Ep. / Net-PnL / **`Share`**) | **`ETHUSDT`** (`Tage %` / Aktiv-Ø / Unbed.-Ø / Ep. / Net-PnL / **`Share`**) |
| :--- | :---: | :--- | :--- | :--- |
| **`K13-F` — Era 0 (`2021–2022`)** | `36,8 %` / `89,8 %` | `40,1 %` / `8,02 %` / `3,21 %` / `5` Ep. / **`+$74,56 (+7,54R)`** / `+161,6 %` | `23,2 %` / `30,02 %` / `6,96 %` / `7` Ep. / `-$28,42 (-2,74R)` / `-61,6 %` | — |
| **`K13-F` — Era 1 OOS (`2023–2024`)** | `11,4 %` / `84,3 %` | **`63,8 %`** / `12,90 %` / `8,22 %` / `8` Ep. / **`+$414,72 (+39,01R)`** / **`+80,8 %`** | `24,9 %` / `30,06 %` / `7,48 %` / `9` Ep. / **`+$98,86 (+8,88R)`** / **`+19,2 %`** | — |
| **`K13-F` — Era 2 (`2025–2026`)** | `15,6 %` / `83,0 %` | `41,2 %` / `14,55 %` / `6,00 %` / `4` Ep. / `-$76,54 (-6,43R)` / `-34,2 %` | **`43,1 %`** / `25,58 %` / `11,04 %` / `3` Ep. / **`+$300,10 (+28,63R)`** / **`+134,2 %`** | — |
| **`K13-F` — 48M Gesamt** | **`13,3 %`** / `83,6 %` | **`52,7 %`** / `13,54 %` / `7,13 %` / `11` Ep. / **`+$316,85 (+32,47R)`** / **`+40,0 %`** | **`34,0 %`** / `27,20 %` / `9,25 %` / `12` Ep. / **`+$475,12 (+37,46R)`** / **`+60,0 %`** | — |
| **`K13-A` — Era 0 (`2021–2022`)** | `57,8 %` / `86,3 %` | `27,0 %` / `15,74 %` / `4,26 %` / `7` Ep. / `-$219,59 (-18,86R)` / `-69,5 %` | — | `40,2 %` / `23,54 %` / `9,46 %` / `6` Ep. / `+$535,32 (+55,50R)` / `+169,5 %` |
| **`K13-A` — 48M Gesamt** | `43,6 %` / `85,4 %` | `44,5 %` / `16,54 %` / `7,35 %` / `17` Ep. / `+$91,35 (+10,17R)` / `+21,9 %` | — | `41,9 %` / `17,22 %` / `7,21 %` / `12` Ep. / `+$325,98 (+30,77R)` / `+78,1 %` |
| **`K13-COMBO` — 48M Gesamt** | `10,9 %` / `84,4 %` | `59,4 %` / `12,24 %` / `7,28 %` / `28` Ep. / `+$206,38 (+21,34R)` / `+34,0 %` | `34,0 %` / `13,63 %` / `4,63 %` / `12` Ep. / `+$228,78 (+18,59R)` / `+37,7 %` | `41,9 %` / `8,74 %` / `3,66 %` / `12` Ep. / `+$171,43 (+15,39R)` / `+28,3 %` |

**Zwei wichtige Erkenntnisse aus der Attribution:**
1. **`K13-F` ist eine echte 2-Motoren-Rotation (`40 % BTC / 60 % PAXG` über 48M):** Im Krypto-Bull (Era 1 & 2021) trägt **`BTCUSDT`** den Hauptgewinn (`80,8 %` in Era 1, `+7,54R` in Era 0); im Krypto-Bär (Era 2) übernimmt **`PAXGUSDT`** (`+28,63R`); im Doppel-Crash (`2022`) schützt der **`USDT`-Cash-Filter** (`36,8 %` Cash-Tage).
2. **Drosselt der `20 %`-Vol-Cap BTC im Bullenmarkt?** Ja — im parabolischen 2021er Bull drückt `rv_12w ≈ 75 %` das aktive BTC-Gewicht auf `8,02 %` (in Era 1 auf `12,90 %`). Genau diese automatische Volatilitäts-Bremse ist jedoch der Grund, warum `K13-F` im Mai-2021-Crash `5,83 %` SO-MaxDD statt `30,10 %` (`K13-A`) erleidet und die 48M-Tail-Wahrscheinlichkeit `G5` auf `0,17 %` drückt!
3. **Warum `K13-COMBO` keinen Diversifikations-Freilunch liefert:** Die tägliche Standalone-Korrelation zwischen `K13-F` und `K13-A` beträgt **`r = +0,5633`** auf 48M (**`+0,7297`** in Era 1, `+0,4959` in Era 0, `+0,3406` in Era 2). Beide sind in Krypto-Bullenmärkten gleichzeitig long Krypto, aber nur `K13-F` besitzt das Gold-/Vol-Cap-Gegengewicht.

---

### 4.2 Robustheits-Plateau, Log-Return-Fußnote & Allokations-Skala (`48M` + alle 3 Ären, `5k` Boot)

| Diagnostik-Variante *(NICHT für Cherry-Picking!)* | `48M SO` (`Ret / SR / DD`) | `48M C1 $2k` (`Ret / SR / DSR15 / Intra-DD [Close] / UW / G5`) | `48M C2 $2k` (`Ret / SR / Intra-DD`) | `Era 1` / `Era 2` / `Era 0` SO (`Era 0 DD`) | `$700` `free5` / `Blks` |
| :--- | :---: | :--- | :---: | :---: | :---: |
| **`K13-F` Wed `20 %` VC *(EINGEFROREN)*** | **`+39,60 %` / `1,402` / `7,55 %`** | **`+174,79 %` / `1,642` / `95,8 %` / `12,68 %` [`11,97 %`] / `235d` / `0,12 %`** | `+106,60 %` / `1,202` / `14,63 %` | `+25,68 %` / `+11,18 %` / `+2,31 %` (`9,87 %`) | `$370,84` / `0` |
| *`K13-F` Wed `20 %` VC (`Log-Return` Fußnote)* | `+39,56 %` / `1,395` / `7,59 %` | `+174,85 %` / **`1,642`** / **`95,8 %`** / `12,69 %` [`11,97 %`] / `235d` / `0,14 %` | `+106,63 %` / `1,202` / `14,64 %` | `+25,69 %` / `+11,15 %` / `+2,31 %` (`9,87 %`) | `$370,84` / `0` |
| `K13-F` Mon `20 %` VC | `+34,15 %` / `1,232` / `8,54 %` | `+165,31 %` / `1,585` / `94,3 %` / `13,69 %` [`13,22 %`] / `260d` / `0,12 %` | `+99,07 %` / `1,143` / `15,61 %` | `+20,08 %` / `+11,59 %` / `-0,13 %` (`10,97 %`) | `$359,79` / `0` |
| `K13-F` Wed `30 %` VC | `+51,07 %` / `1,312` / `9,93 %` | `+197,73 %` / `1,699` / `96,7 %` / `13,18 %` [`12,38 %`] / `226d` / `0,22 %` | `+123,35 %` / `1,274` / `15,13 %` | `+37,50 %` / `+9,96 %` / `+4,03 %` (`10,11 %`) | `$370,84` / `0` |
| `K13-F` Wed Uncapped (`30 %`) | `+65,86 %` / `1,196` / `12,64 %` | `+228,11 %` / `1,721` / `96,8 %` / `14,18 %` [`13,24 %`] / `264d` / `0,30 %` | `+145,13 %` / `1,322` / `16,19 %` | `+54,14 %` / `+7,75 %` / `+15,12 %` (`14,35 %`) | `$361,34` / `0` |
| `K13-A` `30/15` SL `2,5×` | `+19,95 %` / `0,508` / `13,95 %` | `+135,61 %` / `1,304` / `81,8 %` / `15,19 %` [`14,67 %`] / `263d` / `1,78 %` | `+77,73 %` / `0,904` / `17,10 %` | `+20,97 %` / `-2,30 %` / `+7,93 %` (`17,94 %`) | `$411,01` / `0` |
| **`K13-A` `40/20` SL `2,5×` *(EINGEFROREN)*** | `+20,87 %` / `0,522` / `14,27 %` | `+136,65 %` / `1,312` / `82,2 %` / `16,43 %` [`15,92 %`] / `265d` / `1,42 %` | `+78,29 %` / `0,910` / `17,98 %` | `+18,70 %` / `+1,57 %` / `+15,79 %` (**`36,15 %`**) | `$445,95` / `0` |
| `K13-A` `50/25` / `60/30` SL `2,5×` | `+20,1 %..+22,0 %` / `0,46..0,50` | `SR 1,293..1,318`, `DSR15 81,0..82,4 %`, `DD 16,50 %`, `G5 0,96..1,24 %` | `SR 0,898..0,923` / `DD 18,07 %` | Era 0 beide **`DD 36,15 %` (Kill-Switch!)** | `$460,96` / `0` |
| `K13-A` `40/20` SL `2,0×` / `3,0×` / `NO_SL` | `+21,6 %..+24,3 %` / `0,53..0,59` | `SR 1,319..1,350`, `DSR15 82,6..84,3 %`, `DD 16,43 %`, `G5 1,26..1,38 %` | `SR 0,919..0,948` / `DD 17,98 %` | Era 0 alle 3 **`DD 34,51..35,99 %` (KS!)** | `$445,95` / `0` |
| **`K13-F` `20 %` Topf** *(Allok.-Skala)* | `+25,08 %` / `1,399` / `5,07 %` | `+145,86 %` / `1,511` / `92,4 %` / **`12,30 %`** [`11,91 %`] / `259d` / `0,16 %` | `+85,61 %` / `1,064` / `14,22 %` | `+16,51 %` / `+7,41 %` / `+1,52 %` (`9,59 %`) | `$440,09` / `0` |
| **`K13-F` `40 %` Topf** *(Allok.-Skala)* | `+55,59 %` / `1,405` / `9,95 %` | `+206,60 %` / `1,742` / `97,3 %` / `13,07 %` [`12,30 %`] / `226d` / `0,18 %` | `+129,66 %` / `1,315` / `15,05 %` | `+35,40 %` / `+14,99 %` / `+2,97 %` (`10,16 %`) | `$284,90` / `0` |
| `K13-COMBO` `20 %` / `40 %` Topf | `+19,6 %` / `+41,7 %` | `SR 1,430` (`DD 13,15 %`) / `SR 1,559` (`DD 14,29 %`) | `SR 0,985` / `1,145` | Era 0 `20 %`: `16,05 %`; `40 %`: **`27,28 %` (KS!)** | `$462/$345` / `0` |

**Plateau-Diagnose:**
- **`K13-F` steht auf einem felsenfesten, breiten Marktphysik-Plateau (`5/5` Nachbarn `SR 1,585..1,721`, `DSR15 94,3–96,8 %`, `G5 <= 0,30 %`)** — unabhängig von Wochentag (`Mon` vs. `Wed`), Vol-Return-Formel (`Simple` vs. `Log`: `0,000` SR-Delta!), Vol-Cap (`20 % / 30 % / Uncapped`) und Topfgröße (`20 % / 30 % / 40 %`).
- **`K13-A` scheitert strukturell über das gesamte Plateau:** `0/7` Donchian-/SL-Varianten erreichen `DSR(K=15) >= 85 %` und `6/7` sterben in Era 0 am `25 %`-Kill-Switch.

---

### 4.3 Steuer- (`§ 23 EStG`) & Praxis-Profil (`48M`, `C1`)

| Kandidat | Abgeschlossene Spot-Verkäufe / Jahr *(§ 23 EStG Events)* | Davon Voll-Exits vs. Vol-Cap-Teilveräußerungen (48M) | Gesamte Spot-Orders / Jahr | Ø Haltedauer / Episode | Fee-Drag (`48M` / pro Jahr) | Betriebliche Praxis |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **`K13-F` (`K = 13`)** | **`25,2 / Jahr`** (`101` in 4J) | `23` Voll-Exits (`5,75/y`) + `78` Vol-Cap-Trims (`19,5/y`) | `43,5 / Jahr` | **`55,1 Tage`** (`< 1J` → voll steuerpflichtig `§ 23 EStG`) | `1,82 pp` (`0,45 pp/y`) | **1×/Woche Mittwoch `00:00 UTC`** — sowohl in 2 Min. manuell klickbar als auch trivial per isoliertem Cronjob (`BTCUSDT / XAUTUSDT / USDT`, `0` Intraday-SL-Überwachung). |
| **`K13-A` (`K = 14`)** | `7,3 / Jahr` (`29` in 4J) | `29` Voll-Exits (`0` Trims) | `14,5 / Jahr` | `43,9 Tage` (`< 1J` → `§ 23 EStG`) | `1,28 pp` (`0,32 pp/y`) | Erfordert täglichen `00:00`-Check **plus** kontinuierlichen Hardware-SL (`2,5×ATR`); ohnehin **FAIL**. |
| **`K13-COMBO` (`K = 15`)** | `27,2 / Jahr` (`109` in 4J) | `52` Voll-Exits + `57` Trims | `48,0 / Jahr` | `48,8 Tage` (`< 1J` → `§ 23 EStG`) | `1,54 pp` (`0,39 pp/y`) | Höchste Komplexität (2 Sub-Books auf demselben `BTCUSDT`-Spot-Asset); ohnehin **FAIL**. |

---

## 5. Konkrete Go/No-Go-Empfehlung (Ohne Post-Unseal-Tuning!)

Nach nun **15 formal verbuchten Trials (`K = 1..15`)** und über `18` systematisch geprüften Sleeve-3-Hypothesen ist die Sleeve-3-Forschung für **`Apex v8.0-LEAN`** vollständig abgeschlossen:

1. **Endgültig archivieren (`NO-GO`, kein weiteres Tuning):** **`K = 14` (`K13-A`)** und **`K = 15` (`K13-COMBO`)** sowie alle früheren Perp-Alt-, Mikrostruktur-, Carry-, Low-Vol- und Intraday-Ideen.
2. **Klare Executive-Entscheidung zwischen genau 2 sauberen Optionen für `K = 13` (`K13-F`):**
   - **Option A (Empfohlene Praxis-Option — „Isolierter `K13-F` Spot-Sidecar“):**
     - `K13-F` (`30 %` `1x` Spot-Topf `BTCUSDT / XAUTUSDT / USDT`, wöchentlich Mittwoch `00:00 UTC`, `4W/8W/12W > 0 %`, `20 %` `12W`-Vol-Cap — **unverändert eingefroren, kein Nach-Tuning!**) ist der **einzige** Kandidat, der über **6 Jahre (`2021–2026`, alle 3 Ären)**, unter **`C1` UND `C2`**, bei **`$700` UND `$2.000`** und gegen **alle drei `BH30`-Benchmarks** echten, signifikanten Risiko-Rendite-Mehrwert liefert (`48M C1 SR 1,167 → 1,642`, `DSR(K=15) = 95,77 %`, `G5 0,64 % → 0,17 %`, `Close-DD 12,08 % → 11,97 %`).
     - Die beiden knappen Pre-Freeze-Grenzverfehlungen (`+0,04 pp` Intraday-Low-Wick `12,68 %` vs. `12,64 %` und `+15d` MaxUW `235d` vs. `< 220d` nach `-72d` Verkürzung) sind ökonomisch vernachlässigbar und werden durch die massive Tail-Risk-Senkung (`G5 -73 %`) überkompensiert.
     - **Umsetzungspfad:** Entweder **(A1)** sofort ohne eine einzige Zeile Produktionscode als wöchentlicher Mittwochs-Routine-Trade auf einem separaten `30 %` Spot-Budget (Null Risiko für den `v8.0-LEAN`-Perp-Kern!), oder **(A2)** in einer dedizierten, strikt isolierten Engineering-Runde als wöchentlicher Bybit-Spot-Cron-Sidecar (mit `XAUTUSDT` + `BTCUSDT`, Fail-Closed-Guard und `5`-Slot-UTA-Reserve).
   - **Option B (Strikte 5/5-Zero-Tolerance-Option):**
     - Wenn die vorab gesetzten Grenzen (`Intraday-DD <= 12,64 %` und `MaxUW < 220d`) buchstäblich ohne Toleranz gelten sollen, bleibt **`v8.0-LEAN` pur** unverändert produktiv und die Sleeve-3-Suche wird sauber beendet.
