# Fall-C Baseline Diagnostics (`P1_H1_H2_H3_700` / `C1_VIP0_BASE`)

- **Mode:** `full` | **Window:** `2022-12-01` → `2026-12-01` (Midpoint: `2024-11-30`)
- **SAFE-04 Kill-Switch:** `DISABLED (maxEquityDdPct=100 via --no-killswitch)`
- **Preset:** `C1_VIP0_BASE` (VIP-0 baseline all-in round-trip cost matrix applied natively in Twin (BTC 12.5 / ETH-SOL 15.0 / Alts 24.0 bps; spread=0, slip=0))
- **Manifest:** `fallc_baseline_diag_2dc32135_f3fd6455_ae6f9302` (`universe=92`, `months=49`, `schedule_hash=ae6f9302a3e8`)
- **Research Guard:** `K=0` | `GATE_PROD_UNTOUCHED=ACTIVE` | **Elapsed:** `2183.87s`
- **Summary:** `n=1626`, `Gross=166.7668 R`, `Fee/Slip=-124.2246 R`, `Funding=-2.4927 R`, `Net=40.0495 R`, `PF=1.0471`
- **Equity & Parity:** `Final=$790.4586` (Start `$700`), `Drift=$0.0000`, `OracleViolations=0`, `Max4WayErr=0.0e+0`
- **Replay 4-Way Check:** `gross=166.7668`, `feeSlip=-124.2246`, `funding=-2.4927`, `net=40.0495`

## 1. Sleeve-Zerlegung

| Sleeve | n | Winrate % | Gross R | Fee/Slip R | Funding R | Net R | Avg Net R | Avg Win R | Avg Loss R | PF |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `E1_PURE` | 693 | 38.38% | 66.8704 | -46.6977 | -0.2305 | 19.9422 | 0.0288 | 1.3342 | -0.7845 | 1.0595 |
| `S4B_SHORT` | 933 | 34.73% | 99.8964 | -77.5269 | -2.2621 | 20.1073 | 0.0216 | 1.6502 | -0.8449 | 1.0391 |
| `TOTAL` | 1626 | 36.29% | 166.7668 | -124.2246 | -2.4927 | 40.0495 | 0.0246 | 1.5078 | -0.8200 | 1.0471 |

## 2. Era-Zerlegung (Midpoint: `2024-11-30T12:00:00.000Z`)

| Era | Sleeve | n | Winrate % | Gross R | Fee/Slip R | Funding R | Net R | Avg Net R | PF |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Era 1 | `TOTAL` | 824 | 35.68% | 63.3203 | -65.8716 | -0.3775 | -2.9288 | -0.0036 | 0.9933 |
| Era 1 | `E1_PURE` | 347 | 38.04% | 21.2986 | -24.4485 | -0.1136 | -3.2634 | -0.0094 | 0.9805 |
| Era 1 | `S4B_SHORT` | 477 | 33.96% | 42.0217 | -41.4231 | -0.2640 | 0.3346 | 0.0007 | 1.0013 |
| Era 2 | `TOTAL` | 802 | 36.91% | 103.4465 | -58.3530 | -2.1151 | 42.9784 | 0.0536 | 1.1035 |
| Era 2 | `E1_PURE` | 346 | 38.73% | 45.5718 | -22.2492 | -0.1170 | 23.2056 | 0.0671 | 1.1382 |
| Era 2 | `S4B_SHORT` | 456 | 35.53% | 57.8747 | -36.1038 | -1.9981 | 19.7728 | 0.0434 | 1.0799 |

## 3. Cost-Tier-Zerlegung

| Tier | n | Gross R | Fee/Slip R | Net R | Avg Fee R / Trade |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `BTCUSDT` | 62 | 17.2880 | -3.8996 | 12.7114 | -0.0629 |
| `ETHUSDT/SOLUSDT` | 99 | 8.3961 | -5.6686 | 2.1361 | -0.0573 |
| `ALTS` | 1465 | 141.0827 | -114.6564 | 25.2020 | -0.0783 |

## 4. Exit-Reason-Zerlegung

| Exit-Reason | n | Anteil % | Gross R | Net R |
| :--- | ---: | ---: | ---: | ---: |
| `SL` | 994 | 61.13% | -770.1656 | -845.7872 |
| `Trail/Chandelier` | 564 | 34.69% | 841.3243 | 793.6384 |
| `Time-Stop` | 68 | 4.18% | 95.6080 | 92.1983 |
| `Delisting` | 0 | 0.00% | 0.0000 | 0.0000 |
| `Sonstige` | 0 | 0.00% | 0.0000 | 0.0000 |

- **Raw closeReason counts:** `BYBIT_HARDWARE_EXIT=1531`, `TIME_STOP_140H=41`, `TIME_STOP_120H=27`, `TRAILING_CHANDELIER_1_6R=17`, `TRAILING_CHANDELIER_1_4R=10`

## 5. Top-5 Gewinner & Top-5 Verlierer (nach Net R)

### Top-5 Gewinner

| # | Symbol | Sleeve | Entry | Exit | Exit-Reason | Net R |
| ---: | :--- | :--- | :--- | :--- | :--- | ---: |
| 1 | `GMTUSDT` | `S4B_SHORT` | 2022-12-16 | 2022-12-17 | `BYBIT_HARDWARE_EXIT` | 9.0945 |
| 2 | `BTCUSDT` | `S4B_SHORT` | 2023-01-12 | 2023-01-14 | `TRAILING_CHANDELIER_1_6R` | 8.8077 |
| 3 | `XRPUSDT` | `E1_PURE` | 2025-07-09 | 2025-07-11 | `BYBIT_HARDWARE_EXIT` | 7.5537 |
| 4 | `ATOMUSDT` | `S4B_SHORT` | 2023-06-08 | 2023-06-10 | `TRAILING_CHANDELIER_1_6R` | 7.2790 |
| 5 | `LDOUSDT` | `S4B_SHORT` | 2024-07-03 | 2024-07-05 | `BYBIT_HARDWARE_EXIT` | 7.0741 |

### Top-5 Verlierer

| # | Symbol | Sleeve | Entry | Exit | Exit-Reason | Net R |
| ---: | :--- | :--- | :--- | :--- | :--- | ---: |
| 1 | `WAVESUSDT` | `E1_PURE` | 2023-09-26 | 2023-09-27 | `BYBIT_HARDWARE_EXIT` | -1.2153 |
| 2 | `ETCUSDT` | `E1_PURE` | 2023-11-30 | 2023-12-01 | `BYBIT_HARDWARE_EXIT` | -1.2151 |
| 3 | `HYPEUSDT` | `E1_PURE` | 2026-05-02 | 2026-05-03 | `BYBIT_HARDWARE_EXIT` | -1.2131 |
| 4 | `BNBUSDT` | `E1_PURE` | 2023-02-10 | 2023-02-11 | `BYBIT_HARDWARE_EXIT` | -1.1957 |
| 5 | `BCHUSDT` | `E1_PURE` | 2026-03-15 | 2026-03-15 | `BYBIT_HARDWARE_EXIT` | -1.1726 |

## 6. Halbjahres-Zerlegung (`closedAtMs`, UTC)

| Halbjahr | Sleeve | n | WR % | Gross R | Fee/Slip R | Net R | PF |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2022-H2 | `TOTAL` | 42 | 38.10% | 17.4065 | -4.2921 | 13.1220 | 1.6861 |
| 2022-H2 | `E1_PURE` | 16 | 25.00% | -5.3395 | -1.6571 | -6.8109 | 0.2124 |
| 2022-H2 | `S4B_SHORT` | 26 | 46.15% | 22.7460 | -2.6350 | 19.9329 | 2.9024 |
| 2023-H1 | `TOTAL` | 210 | 29.05% | -6.2552 | -18.2672 | -24.6633 | 0.8044 |
| 2023-H1 | `E1_PURE` | 87 | 26.44% | -15.0426 | -6.5087 | -21.6887 | 0.6060 |
| 2023-H1 | `S4B_SHORT` | 123 | 30.89% | 8.7875 | -11.7586 | -2.9746 | 0.9581 |
| 2023-H2 | `TOTAL` | 210 | 40.48% | 25.4632 | -18.0617 | 7.3126 | 1.0710 |
| 2023-H2 | `E1_PURE` | 92 | 45.65% | 21.9692 | -7.1811 | 14.5910 | 1.3944 |
| 2023-H2 | `S4B_SHORT` | 118 | 36.44% | 3.4940 | -10.8806 | -7.2784 | 0.8898 |
| 2024-H1 | `TOTAL` | 197 | 36.04% | 12.3316 | -13.9214 | -1.2121 | 0.9878 |
| 2024-H1 | `E1_PURE` | 76 | 39.47% | 3.9325 | -4.4796 | -0.3217 | 0.9899 |
| 2024-H1 | `S4B_SHORT` | 121 | 33.88% | 8.3991 | -9.4418 | -0.8904 | 0.9869 |
| 2024-H2 | `TOTAL` | 187 | 37.43% | 18.5998 | -12.3785 | 5.6648 | 1.0597 |
| 2024-H2 | `E1_PURE` | 88 | 42.05% | 17.4261 | -5.0460 | 12.1958 | 1.3058 |
| 2024-H2 | `S4B_SHORT` | 99 | 33.33% | 1.1737 | -7.3325 | -6.5310 | 0.8812 |
| 2025-H1 | `TOTAL` | 190 | 29.47% | -9.5448 | -11.6760 | -21.2005 | 0.8014 |
| 2025-H1 | `E1_PURE` | 80 | 31.25% | -3.1175 | -4.0064 | -7.1751 | 0.8272 |
| 2025-H1 | `S4B_SHORT` | 110 | 28.18% | -6.4274 | -7.6696 | -14.0254 | 0.7849 |
| 2025-H2 | `TOTAL` | 209 | 34.93% | 13.1684 | -15.5825 | -3.0835 | 0.9736 |
| 2025-H2 | `E1_PURE` | 77 | 38.96% | 10.2803 | -5.0603 | 5.2211 | 1.1363 |
| 2025-H2 | `S4B_SHORT` | 132 | 32.58% | 2.8881 | -10.5221 | -8.3047 | 0.8945 |
| 2026-H1 | `TOTAL` | 205 | 45.85% | 70.1833 | -16.5374 | 52.0734 | 1.5591 |
| 2026-H1 | `E1_PURE` | 90 | 45.56% | 26.5386 | -6.8568 | 19.6393 | 1.4712 |
| 2026-H1 | `S4B_SHORT` | 115 | 46.09% | 43.6447 | -9.6806 | 32.4341 | 1.6304 |
| 2026-H2 | `TOTAL` | 176 | 36.36% | 25.4140 | -13.5077 | 12.0361 | 1.1340 |
| 2026-H2 | `E1_PURE` | 87 | 39.08% | 10.2233 | -5.9016 | 4.2913 | 1.1043 |
| 2026-H2 | `S4B_SHORT` | 89 | 33.71% | 15.1907 | -7.6061 | 7.7448 | 1.1590 |

## 7. Unconditional Forward Drift ab Entry (in R, Close-Return)

| Sleeve | Horizont | n | Mean R | Median R |
| :--- | :--- | ---: | ---: | ---: |
| `TOTAL` | `+4h` | 1625 | 0.0380 | -0.0146 |
| `TOTAL` | `+12h` | 1624 | 0.0404 | -0.0404 |
| `TOTAL` | `+24h` | 1624 | 0.0498 | -0.0394 |
| `TOTAL` | `+48h` | 1621 | 0.1115 | -0.0249 |
| `TOTAL` | `+72h` | 1621 | 0.1181 | 0.0195 |
| `E1_PURE` | `+4h` | 693 | 0.0236 | -0.0377 |
| `E1_PURE` | `+12h` | 692 | 0.0440 | -0.0238 |
| `E1_PURE` | `+24h` | 692 | 0.0102 | -0.0413 |
| `E1_PURE` | `+48h` | 690 | 0.1162 | -0.0465 |
| `E1_PURE` | `+72h` | 690 | 0.1324 | -0.0409 |
| `S4B_SHORT` | `+4h` | 932 | 0.0488 | 0.0000 |
| `S4B_SHORT` | `+12h` | 932 | 0.0377 | -0.0515 |
| `S4B_SHORT` | `+24h` | 932 | 0.0792 | -0.0344 |
| `S4B_SHORT` | `+48h` | 931 | 0.1081 | 0.0008 |
| `S4B_SHORT` | `+72h` | 931 | 0.1075 | 0.0737 |

## 8. SL-Physik & Post-SL Counterfactuals (72h-Horizont ab Entry)

> First-Passage-Auswertung konservativ (bei gleichzeitigem Treffer in derselben 1h-Bar wird SL vor TP gewertet). `shadowMaxAdverseR` ist positiv (Betrag in R).

| Metrik | `E1_PURE` | `S4B_SHORT` | `TOTAL` |
| :--- | ---: | ---: | ---: |
| SL-Trades (n) | 410 | 584 | 994 |
| Immediate Death (`holdHours <= 3h`) | 47 (11.5%) | 58 (9.9%) | 105 (10.6%) |
| Pre-SL MFE `<0.5R` | 213 (52.0%) | 266 (45.5%) | 479 (48.2%) |
| Pre-SL MFE `0.5–1.0R` | 116 (28.3%) | 165 (28.3%) | 281 (28.3%) |
| Pre-SL MFE `1.0–1.5R` | 79 (19.3%) | 128 (21.9%) | 207 (20.8%) |
| Pre-SL MFE `1.5–2.0R` | 1 (0.2%) | 24 (4.1%) | 25 (2.5%) |
| Pre-SL MFE `>=2.0R` | 1 (0.2%) | 1 (0.2%) | 2 (0.2%) |
| Shadow Rescue `+1.5R vor -1.5R` | 42 (10.2%) | 118 (20.2%) | 160 (16.1%) |
| Shadow Rescue `+2.0R vor -1.5R` | 29 (7.1%) | 82 (14.0%) | 111 (11.2%) |
| Shadow Rescue `+2.0R vor -2.0R` | 46 (11.2%) | 98 (16.8%) | 144 (14.5%) |
| Shadow Rescue `+1.5R (no SL, 72h)` | 78 (19.0%) | 170 (29.1%) | 248 (24.9%) |
| Shadow MAE (72h) `<1.0R` | 72 (17.6%) | 75 (12.8%) | 147 (14.8%) |
| Shadow MAE (72h) `1.0–1.25R` | 54 (13.2%) | 67 (11.5%) | 121 (12.2%) |
| Shadow MAE (72h) `1.25–1.5R` | 45 (11.0%) | 63 (10.8%) | 108 (10.9%) |
| Shadow MAE (72h) `1.5–2.0R` | 76 (18.5%) | 88 (15.1%) | 164 (16.5%) |
| Shadow MAE (72h) `>2.0R` | 163 (39.8%) | 291 (49.8%) | 454 (45.7%) |

## 9. Exit-Capture (Gewinner & Trail/Chandelier-Exits)

| Gruppe | Sleeve | n | Avg MFE R | Avg Realized Gross R | Capture Ratio (`Gross / MFE`) |
| :--- | :--- | ---: | ---: | ---: | ---: |
| Trail/Chandelier | `E1_PURE` | 242 | 2.7589 | 1.3345 | 48.4% |
| Trail/Chandelier | `S4B_SHORT` | 322 | 3.3294 | 1.6099 | 48.4% |
| Trail/Chandelier | `TOTAL` | 564 | 3.0847 | 1.4917 | 48.4% |
| Alle Gewinner (netR > 0) | `E1_PURE` | 266 | 2.7061 | 1.4040 | 51.9% |
| Alle Gewinner (netR > 0) | `S4B_SHORT` | 324 | 3.3892 | 1.7388 | 51.3% |
| Alle Gewinner (netR > 0) | `TOTAL` | 590 | 3.0812 | 1.5878 | 51.5% |

## 10. SL-Distanz-Buckets (`1R / entry * 100`)

| SL-Distanz | n | WR % | Gross R | Fee/Slip R | Net R | PF |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `<1.5%` | 43 | 44.19% | 18.2158 | -7.5570 | 10.6799 | 1.5630 |
| `1.5–2.5%` | 452 | 36.95% | 74.0637 | -49.2972 | 24.3420 | 1.1003 |
| `2.5–3.5%` | 417 | 35.97% | 39.5228 | -32.4513 | 6.2339 | 1.0275 |
| `>3.5%` | 714 | 35.57% | 34.9644 | -34.9190 | -1.2063 | 0.9967 |
