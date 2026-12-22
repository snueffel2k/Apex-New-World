# Research Trial `K = 2` — `K2_E1_TOP15_LIQUIDITY` (fallc_trial_k2)

> **SAFE-04 Kill-Switch:** **ACTIVE** (`maxEquityDdPct = 25.0%`).

- **Mode:** `full` | **Baseline:** `P1_H1_H2_H3_700` | **Deltas:** `s4bAllowLong: false, e1MaxPitRank: 15` | **K:** `2` | **SAFE-04:** `ACTIVE_25PCT` | **Concurrency:** `2` | **Elapsed:** `3777.77s`
- **Window:** `2022-12-01` -> `2026-12-01` | **Manifest:** `fallc_trial_k2_2dc32135_f3fd6455_ae6f9302` (`universe=92`, `months=49`, `schedule_hash=ae6f9302a3e8`)
- **Bit-Parity (2x `PHASE1A_0BP_PARITY`):** `PASS` (`diffs=0`, `eqDrift=$0.000000`)
- **S4B_LONG Guard:** `total S4B_LONG across all presets = 0` (`PASS`)
- **E1_PURE PIT-Rank Guard:** `trades with PIT rank > 15 across all presets = 0` (`unranked=0`, `PASS`)
- **Oracle & Conservation:** `OracleViolations=0` | `Max4WayErr=3.98e-13` | `WalletDbDrift=$0.0005`

## SAFE-04 Kill-Switch Telemetry

- `PHASE1A_0BP_PARITY`: NOT TRIGGERED (`SAFE-04` 25.0% limit remained armed throughout replay)
- `C1_VIP0_BASE`: NOT TRIGGERED (`SAFE-04` 25.0% limit remained armed throughout replay)
- `C1_VIP0_STRESS`: NOT TRIGGERED (`SAFE-04` 25.0% limit remained armed throughout replay)
- `C2_POST_CASCADE`: NOT TRIGGERED (`SAFE-04` 25.0% limit remained armed throughout replay)

## 4-Way R Decomposition & Stress Matrix (`K = 2`)

| Preset | Trades | Final Eq ($) | Max DD (%) | Gross R | Fee/Slip R | Funding R | Net True R | Avg Net R | PF | Max Err |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `PHASE1A_0BP_PARITY` | `1152` | `1878.8953` | `17.202` | `218.7071` | `-47.3089` | `-1.3918` | `170.0064` | `0.1476` | `1.3047` | `4.0e-13` |
| `C1_VIP0_BASE` | `1152` | `1387.4825` | `18.3615` | `218.3168` | `-91.1116` | `-1.3827` | `125.8225` | `0.1092` | `1.2149` | `9.9e-14` |
| `C1_VIP0_STRESS` | `1152` | `1182.9113` | `18.918` | `218.3983` | `-114.1445` | `-1.3822` | `102.8717` | `0.0893` | `1.1715` | `1.4e-14` |
| `C2_POST_CASCADE` | `1151` | `936.4147` | `21.1996` | `216.9917` | `-149.1158` | `-1.3889` | `66.487` | `0.0578` | `1.1068` | `1.4e-13` |

## Sleeve / Direction Breakdown & Era-1 vs. Era-2 (`C1_VIP0_BASE`)

| Leg | n | Win% | Gross R | Fee/Slip R | Funding R | Net R | Avg R | PF | Era 1 (n / Net R) | Era 2 (n / Net R) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `E1_LONG` | `225` | `38.6667` | `40.88` | `-14.1889` | `-2.2937` | `24.3974` | `0.1084` | `1.2341` | `122 / -2.8823` | `103 / 27.2797` |
| `E1_SHORT` | `223` | `40.3587` | `47.1298` | `-15.1779` | `1.142` | `33.094` | `0.1484` | `1.3061` | `105 / 6.1196` | `118 / 26.9744` |
| `S4B_LONG` | `0` | `0` | `0` | `0` | `0` | `0` | `0` | `0` | `0 / 0` | `0 / 0` |
| `S4B_SHORT` | `704` | `37.0739` | `130.3071` | `-61.7449` | `-0.2311` | `68.3311` | `0.0971` | `1.1832` | `343 / 39.887` | `361 / 28.4442` |

## V2 Statistics (`C1_VIP0_BASE`, `K = 2`) & Mainnet Gates

- **Era Split:** `Era1 n=570, PF=1.1461` | `Era2 n=582, PF=1.285`
- **Newey-West HAC:** `t=1.7812` (lag `7`, `T=1462` days) | **Sharpe:** `0.9552` | **PSR:** `98.04%` | **DSR (K=2):** `0.9333`
- **Block-Bootstrap (10000x, b=3):** `mean=0.1087`, `CI95=[0.0082, 0.2121]`
- **Event-Clustered (48h):** `G=409`, `N_eff=343.8093`, `t_cluster=1.9608`
- **Daily Corr vs `E1_PURE` / `S4B_SHORT`:** `0.667124` / `0.85225`
- **G1–G5:** `G1=FAIL`, `G2=FAIL`, `G3=PASS`, `G4=FAIL`, `G5=PENDING_LOCAL_MC` (`1/4`)

- Stress note: `VIP-0 post-cascade all-in round-trip cost matrix applied natively in Twin (BTC 16.0 / ETH-SOL 22.0 / Alts 40.0 bps; spread=0, slip=0)`.
