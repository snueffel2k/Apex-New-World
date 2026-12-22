# Fall-C Baseline Diagnostics (`P1_H1_H2_H3_700` / `C1_VIP0_BASE`)

- **Mode:** `full` | **Window:** `2022-12-01` → `2026-12-01` (Midpoint: `2024-11-30`)
- **Preset:** `C1_VIP0_BASE` (VIP-0 baseline all-in round-trip cost matrix applied natively in Twin (BTC 12.5 / ETH-SOL 15.0 / Alts 24.0 bps; spread=0, slip=0))
- **Manifest:** `fallc_baseline_diag_2dc32135_f3fd6455_ae6f9302` (`universe=92`, `months=49`, `schedule_hash=ae6f9302a3e8`)
- **Research Guard:** `K=0` | `GATE_PROD_UNTOUCHED=ACTIVE` | **Elapsed:** `1119.14s`
- **Summary:** `n=225`, `Gross=-0.2835 R`, `Fee/Slip=-20.2392 R`, `Funding=-0.1404 R`, `Net=-20.6631 R`, `PF=0.8386`
- **Equity & Parity:** `Final=$627.2702` (Start `$700`), `Drift=$0.0000`, `OracleViolations=0`, `Max4WayErr=0.0e+0`
- **Replay 4-Way Check:** `gross=-0.2835`, `feeSlip=-20.2392`, `funding=-0.1404`, `net=-20.6631`

## 1. Sleeve-Zerlegung

| Sleeve | n | Winrate % | Gross R | Fee/Slip R | Funding R | Net R | Avg Net R | Avg Win R | Avg Loss R | PF |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `E1_PURE` | 93 | 24.73% | -20.2333 | -7.6050 | 0.0984 | -27.7399 | -0.2983 | 1.3440 | -0.8379 | 0.5270 |
| `S4B_SHORT` | 132 | 34.09% | 19.9498 | -12.6342 | -0.2388 | 7.0768 | 0.0536 | 1.6995 | -0.7977 | 1.1020 |
| `TOTAL` | 225 | 30.22% | -0.2835 | -20.2392 | -0.1404 | -20.6631 | -0.0918 | 1.5792 | -0.8156 | 0.8386 |

## 2. Era-Zerlegung (Midpoint: `2024-11-30T12:00:00.000Z`)

| Era | Sleeve | n | Winrate % | Gross R | Fee/Slip R | Funding R | Net R | Avg Net R | PF |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Era 1 | `TOTAL` | 225 | 30.22% | -0.2835 | -20.2392 | -0.1404 | -20.6631 | -0.0918 | 0.8386 |
| Era 1 | `E1_PURE` | 93 | 24.73% | -20.2333 | -7.6050 | 0.0984 | -27.7399 | -0.2983 | 0.5270 |
| Era 1 | `S4B_SHORT` | 132 | 34.09% | 19.9498 | -12.6342 | -0.2388 | 7.0768 | 0.0536 | 1.1020 |
| Era 2 | `TOTAL` | 0 | 0.00% | 0.0000 | 0.0000 | 0.0000 | 0.0000 | 0.0000 | 0.0000 |
| Era 2 | `E1_PURE` | 0 | 0.00% | 0.0000 | 0.0000 | 0.0000 | 0.0000 | 0.0000 | 0.0000 |
| Era 2 | `S4B_SHORT` | 0 | 0.00% | 0.0000 | 0.0000 | 0.0000 | 0.0000 | 0.0000 | 0.0000 |

## 3. Cost-Tier-Zerlegung

| Tier | n | Gross R | Fee/Slip R | Net R | Avg Fee R / Trade |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `BTCUSDT` | 8 | 8.8103 | -0.4592 | 8.5034 | -0.0574 |
| `ETHUSDT/SOLUSDT` | 11 | 3.1692 | -0.7413 | 2.3827 | -0.0674 |
| `ALTS` | 206 | -12.2630 | -19.0387 | -31.5493 | -0.0924 |

## 4. Exit-Reason-Zerlegung

| Exit-Reason | n | Anteil % | Gross R | Net R |
| :--- | ---: | ---: | ---: | ---: |
| `SL` | 147 | 65.33% | -114.3505 | -127.5806 |
| `Trail/Chandelier` | 72 | 32.00% | 106.8506 | 100.0267 |
| `Time-Stop` | 6 | 2.67% | 7.2163 | 6.8908 |
| `Delisting` | 0 | 0.00% | 0.0000 | 0.0000 |
| `Sonstige` | 0 | 0.00% | 0.0000 | 0.0000 |

- **Raw closeReason counts:** `BYBIT_HARDWARE_EXIT=215`, `TIME_STOP_140H=4`, `TRAILING_CHANDELIER_1_6R=3`, `TIME_STOP_120H=2`, `TRAILING_CHANDELIER_1_4R=1`

## 5. Top-5 Gewinner & Top-5 Verlierer (nach Net R)

### Top-5 Gewinner

| # | Symbol | Sleeve | Entry | Exit | Exit-Reason | Net R |
| ---: | :--- | :--- | :--- | :--- | :--- | ---: |
| 1 | `GMTUSDT` | `S4B_SHORT` | 2022-12-16 | 2022-12-17 | `BYBIT_HARDWARE_EXIT` | 9.0945 |
| 2 | `BTCUSDT` | `S4B_SHORT` | 2023-01-12 | 2023-01-14 | `TRAILING_CHANDELIER_1_6R` | 8.8077 |
| 3 | `GALAUSDT` | `S4B_SHORT` | 2022-12-26 | 2022-12-29 | `BYBIT_HARDWARE_EXIT` | 6.5051 |
| 4 | `SOLUSDT` | `E1_PURE` | 2023-03-09 | 2023-03-09 | `BYBIT_HARDWARE_EXIT` | 5.5745 |
| 5 | `BNBUSDT` | `S4B_SHORT` | 2022-12-16 | 2022-12-16 | `BYBIT_HARDWARE_EXIT` | 5.0888 |

### Top-5 Verlierer

| # | Symbol | Sleeve | Entry | Exit | Exit-Reason | Net R |
| ---: | :--- | :--- | :--- | :--- | :--- | ---: |
| 1 | `BNBUSDT` | `E1_PURE` | 2023-02-10 | 2023-02-11 | `BYBIT_HARDWARE_EXIT` | -1.1957 |
| 2 | `APEUSDT` | `S4B_SHORT` | 2023-05-28 | 2023-05-28 | `BYBIT_HARDWARE_EXIT` | -1.1664 |
| 3 | `SANDUSDT` | `E1_PURE` | 2023-06-03 | 2023-06-03 | `BYBIT_HARDWARE_EXIT` | -1.1648 |
| 4 | `CRVUSDT` | `E1_PURE` | 2023-06-03 | 2023-06-05 | `BYBIT_HARDWARE_EXIT` | -1.1579 |
| 5 | `OPUSDT` | `E1_PURE` | 2023-01-07 | 2023-01-08 | `BYBIT_HARDWARE_EXIT` | -1.1537 |
