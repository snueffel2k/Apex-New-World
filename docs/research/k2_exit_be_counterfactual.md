# K=2 Exit-BE Counterfactual & G5 Proxy Diagnostic

- **Governance:** `GATE_PROD_UNTOUCHED = ACTIVE` | `K = 2` (unverändert) | Read-Only Post-Processing
- **Quelle:** `EXPLICIT` (`artifacts/fallc_baseline_trades_48m_noks.json`)
- **PIT-DB:** `data/research_pit_48m.sqlite` | **Zeitraum:** `2022-12-01` .. `2026-12-01` | **Era-Split:** `2024-11-30`
- **Data-Status (K=2):** `PROXY_FROM_FILTERED_K0_DUMP`
- **Filter (`K=2`: kein `S4B LONG`, `E1_PURE PIT-Rank <= 15`):** input=`1626`, deduped=`1626`, droppedS4bLong=`292`, droppedE1RankGtMax=`440`, droppedE1Unranked=`0`, droppedInvalid=`0` -> **kept=`894`** (`Era1=437`, `Era2=457`, `E1=253`, `S4B=641`)
- **Kurven-Parameter:** `riskPct=0.5%`, `initialEquity=$700`, **Laufzeit:** `20.44s`

> **Kausalitäts-Regel (Zero Lookahead):** BE wird ausschließlich nach Schluss einer `1h`-Kerze scharfgeschaltet (wirksam ab der *nächsten* Kerze). Ist auf einer Kerze sowohl `SL (-1.0R)` als auch `triggerR` erreicht, gewinnt `SL` (keine Same-Bar-Rettung). Ist BE bereits scharfgeschaltet, wird der BE-Stop **vor** jedem weiteren HWM/TP geprüft. Ausstiegskosten nutzen `-Math.abs(feeSlipR)` plus zeitanteilig proratiertes `fundingR`.

## 1. Gesamt-Raster (`E1_PURE` + `S4B_SHORT`)

| Regel | BE-Exits | SavedLoss (n / ΔR) | SavedSL (n / ΔR) | ChokedWin (n / ΔR) | Net ΔR | Total R | Avg R | PF | Win% | MaxDD% (Δ) | DailyStd% | Sharpe (Δ) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `BASE_NO_BE` | 0 | 0 / 0.00 | 0 / 0.00 | 0 / 0.00 | 0.00 | 110.45 | +0.1235 | 1.25 | 38.7% | 12.35% (0.00%) | 0.685% | 1.05 (0.00) |
| `BE_0.8R_SL+0.0R` | 276 | 184 / +73.65 | 182 / +73.21 | 75 / -100.90 | -27.86 | 82.59 | +0.0924 | 1.22 | 30.3% | 12.16% (-0.19%) | 0.634% | 0.85 (-0.20) |
| `BE_0.8R_SL+0.1R` | 302 | 201 / +93.18 | 183 / +91.52 | 97 / -121.47 | -28.26 | 82.19 | +0.0919 | 1.23 | 50.8% | 10.89% (-1.46%) | 0.613% | 0.88 (-0.18) |
| `BE_1.0R_SL+0.0R` | 195 | 132 / +39.71 | 131 / +39.36 | 47 / -52.45 | -13.29 | 97.16 | +0.1087 | 1.23 | 33.5% | 13.45% (+1.10%) | 0.662% | 0.96 (-0.09) |
| `BE_1.0R_SL+0.1R` | 219 | 149 / +54.03 | 132 / +52.58 | 66 / -71.57 | -17.51 | 92.94 | +0.1040 | 1.23 | 47.4% | 12.60% (+0.25%) | 0.650% | 0.93 (-0.12) |
| `BE_1.2R_SL+0.0R` | 127 | 81 / +16.67 | 81 / +16.67 | 31 / -19.63 | -3.51 | 106.94 | +0.1196 | 1.25 | 35.2% | 11.53% (-0.82%) | 0.680% | 1.03 (-0.03) |
| `BE_1.2R_SL+0.1R` | 148 | 97 / +25.79 | 81 / +24.79 | 47 / -35.88 | -10.06 | 100.38 | +0.1123 | 1.24 | 44.3% | 10.97% (-1.38%) | 0.670% | 0.98 (-0.07) |

- **Plateau-Diagnose:** `NO_ERA_SYMMETRIC_GAIN` — `0/6` Rasterpunkte in **beiden** Eras positiv (`Era1 > 0: 0/6`, `Era2 > 0: 0/6`), Median ΔR=`-15.40`, Range=`[-28.26, -3.51]`.

## 2. Era-Split (`Era 1` vs. `Era 2`)

| Regel | Era1 Saved / Choked | Era 1 ΔR | Era 1 AvgR | Era 1 PF | Era2 Saved / Choked | Era 2 ΔR | Era 2 AvgR | Era 2 PF |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `BASE_NO_BE` | 0 / 0 | 0.00 | +0.0767 | 1.15 | 0 / 0 | 0.00 | +0.1683 | 1.34 |
| `BE_0.8R_SL+0.0R` | 88 / 40 | -14.98 | +0.0424 | 1.10 | 96 / 35 | -12.88 | +0.1401 | 1.34 |
| `BE_0.8R_SL+0.1R` | 98 / 48 | -15.70 | +0.0408 | 1.10 | 103 / 49 | -12.56 | +0.1408 | 1.36 |
| `BE_1.0R_SL+0.0R` | 62 / 23 | -6.85 | +0.0611 | 1.13 | 70 / 24 | -6.44 | +0.1542 | 1.34 |
| `BE_1.0R_SL+0.1R` | 72 / 29 | -7.86 | +0.0587 | 1.13 | 77 / 37 | -9.65 | +0.1472 | 1.34 |
| `BE_1.2R_SL+0.0R` | 36 / 17 | -1.51 | +0.0733 | 1.15 | 45 / 14 | -2.00 | +0.1639 | 1.34 |
| `BE_1.2R_SL+0.1R` | 46 / 21 | -3.11 | +0.0696 | 1.14 | 51 / 26 | -6.95 | +0.1531 | 1.33 |

## 3. Sleeve-Split (`E1_PURE` vs. `S4B_SHORT`)

| Regel | E1 Saved / Choked | E1 ΔR | E1 AvgR | E1 PF | S4B Saved / Choked | S4B ΔR | S4B AvgR | S4B PF |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `BASE_NO_BE` | 0 / 0 | 0.00 | +0.1882 | 1.43 | 0 / 0 | 0.00 | +0.0980 | 1.19 |
| `BE_0.8R_SL+0.0R` | 45 / 22 | -19.18 | +0.1124 | 1.29 | 139 / 53 | -8.68 | +0.0845 | 1.19 |
| `BE_0.8R_SL+0.1R` | 50 / 31 | -22.24 | +0.1003 | 1.27 | 151 / 66 | -6.02 | +0.0886 | 1.21 |
| `BE_1.0R_SL+0.0R` | 28 / 12 | -6.04 | +0.1643 | 1.39 | 104 / 35 | -7.25 | +0.0867 | 1.18 |
| `BE_1.0R_SL+0.1R` | 33 / 20 | -9.57 | +0.1503 | 1.37 | 116 / 46 | -7.94 | +0.0856 | 1.19 |
| `BE_1.2R_SL+0.0R` | 12 / 9 | -5.35 | +0.1670 | 1.38 | 69 / 22 | +1.84 | +0.1009 | 1.20 |
| `BE_1.2R_SL+0.1R` | 17 / 14 | -6.28 | +0.1633 | 1.38 | 80 / 33 | -3.78 | +0.0921 | 1.19 |

## 4. `G5` (1Y Block-Bootstrap Monte Carlo)

- **Hinweis:** Im Repo existiert keine eingebaute 1Y-Monte-Carlo-Funktion (`statsV2.ts` enthält `runBlockBootstrapMeanR`, und `evaluateMainnetGatesG1ToG5` erhält `mc1yProbDd25Pct: null`).
- **Wertung:** **`PROXY_FROM_FILTERED_K0_DUMP`** — bei gefiltertem `K=0`-Dump ausdrücklich **nicht** als offizielles `G5`-Ergebnis werten (Slot-/Cross-Sleeve-Interaktionen eines nativen `K=2`-Replays fehlen).
- **Methodik:** Zirkulärer Moving-Block-Bootstrap (`mulberry32`, Seed `42`, `10000` Pfade, Horizont `365d`, Block `5d`, `riskPct=0.5%`).

| Variante | P(DD >= 25%) | G5 (<= 15.0%) | P(DD >= 20%) | P(DD >= 15%) | DD Median | DD P95 | DD P99 | 1Y Ret P05 / Med / P95 |
| :--- | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `BASE_NO_BE` | 0.17% | `PASS` | 1.73% | 9.43% | 9.01% | 16.99% | 21.35% | -8.0% / +13.1% / +42.4% |
| `BE_1.2R_SL+0.0R` | 0.17% | `PASS` | 1.59% | 9.27% | 8.99% | 16.90% | 21.20% | -8.2% / +12.5% / +41.3% |

## 5. Hinweis zu offenen / nicht ausgeführten Änderungen

- Keine Strategie-, Replay-, Benchmark- oder `trial_register.json`-Änderungen durchgeführt (`GATE_PROD_UNTOUCHED = ACTIVE`, `K` bleibt `2`).
