# Research Trial `K = 1` — `K1_S4B_SHORT_ONLY` (fallc_trial_k1)

> **SAFE-04 Kill-Switch:** **ACTIVE** (`maxEquityDdPct = 25.0%`).

- **Mode:** `full` | **Baseline:** `P1_H1_H2_H3_700` | **Delta:** `s4bAllowLong: false` | **K:** `1` | **SAFE-04:** `ACTIVE_25PCT` | **Elapsed:** `8765s`
- **Window:** `2022-12-01` -> `2026-12-01` | **Manifest:** `fallc_trial_k1_2dc32135_f3fd6455_ae6f9302` (`universe=92`, `months=49`, `schedule_hash=ae6f9302a3e8`)
- **Bit-Parity (2x `PHASE1A_0BP_PARITY`):** `PASS` (`diffs=0`, `eqDrift=$0.000000`)
- **S4B_LONG Guard:** `total S4B_LONG across all presets = 0` (`PASS`)
- **Oracle & Conservation:** `OracleViolations=0` | `Max4WayErr=2.84e-13` | `WalletDbDrift=$0.0004`

## SAFE-04 Kill-Switch Telemetry

- `PHASE1A_0BP_PARITY`: NOT TRIGGERED (`SAFE-04` 25.0% limit remained armed throughout replay)
- `C1_VIP0_BASE`: NOT TRIGGERED (`SAFE-04` 25.0% limit remained armed throughout replay)
- `C1_VIP0_STRESS`: NOT TRIGGERED (`SAFE-04` 25.0% limit remained armed throughout replay)
- `C2_POST_CASCADE`: TRIGGERED at `2025-06-04T03:35:00.000Z` | trade=#832 | eq=`$621.28` | peak=`$828.96` | dd=`25.05%` | reason=`SAFE-04 Intrabar Watchdog: Equity drawdown 25.05% breached kill-switch 25.00% ($621.28 vs peak $828.96)`

## 4-Way R Decomposition & Stress Matrix (`K = 1`)

| Preset | Trades | Final Eq ($) | Max DD (%) | Gross R | Fee/Slip R | Funding R | Net True R | Avg Net R | PF | Max Err |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `PHASE1A_0BP_PARITY` | `1372` | `1693.8662` | `16.318` | `202.8397` | `-53.4528` | `-0.8001` | `148.5867` | `0.1083` | `1.2255` | `1.7e-13` |
| `C1_VIP0_BASE` | `1375` | `1184.3593` | `20.1015` | `198.6454` | `-105.9593` | `-0.8373` | `91.8488` | `0.0668` | `1.1325` | `2.8e-13` |
| `C1_VIP0_STRESS` | `1374` | `1010.9887` | `23.2515` | `198.3109` | `-132.5208` | `-0.8598` | `64.9303` | `0.0473` | `1.0917` | `2.1e-13` |
| `C2_POST_CASCADE` | `834` | `628.259` | `25.5628` | `91.1062` | `-106.0951` | `0.8754` | `-14.1136` | `-0.0169` | `0.9686` | `6.0e-14` |

## Sleeve / Direction Breakdown & Era-1 vs. Era-2 (`C1_VIP0_BASE`)

| Leg | n | Win% | Gross R | Fee/Slip R | Funding R | Net R | Avg R | PF | Era 1 (n / Net R) | Era 2 (n / Net R) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `E1_LONG` | `374` | `36.8984` | `43.6391` | `-24.2859` | `-2.2974` | `17.0558` | `0.0456` | `1.0918` | `200 / -9.2276` | `174 / 26.2834` |
| `E1_SHORT` | `337` | `40.0593` | `29.2973` | `-23.6172` | `1.8162` | `7.4962` | `0.0222` | `1.0473` | `159 / 1.2392` | `178 / 6.257` |
| `S4B_LONG` | `0` | `0` | `0` | `0` | `0` | `0` | `0` | `0` | `0 / 0` | `0 / 0` |
| `S4B_SHORT` | `664` | `37.5` | `125.709` | `-58.0562` | `-0.3561` | `67.2967` | `0.1014` | `1.193` | `322 / 30.863` | `342 / 36.4338` |

## V2 Statistics (`C1_VIP0_BASE`, `K = 1`) & Mainnet Gates

- **Era Split:** `Era1 n=681, PF=1.0659` | `Era2 n=694, PF=1.1993`
- **Newey-West HAC:** `t=1.4053` (lag `7`, `T=1462` days) | **Sharpe:** `0.7522` | **PSR:** `94.45%` | **DSR (K=1):** `0.9445`
- **Block-Bootstrap (10000x, b=3):** `mean=0.0671`, `CI95=[-0.0201, 0.1577]`
- **Event-Clustered (48h):** `G=451`, `N_eff=380.178`, `t_cluster=1.384`
- **Daily Corr vs `E1_PURE` / `S4B_SHORT`:** `0.710761` / `0.803343`
- **G1–G5:** `G1=FAIL`, `G2=FAIL`, `G3=FAIL`, `G4=FAIL`, `G5=PENDING_LOCAL_MC` (`0/4`)

- Stress note: `VIP-0 post-cascade all-in round-trip cost matrix applied natively in Twin (BTC 16.0 / ETH-SOL 22.0 / Alts 40.0 bps; spread=0, slip=0)`.
