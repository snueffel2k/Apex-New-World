# Fall-C Ticket 2 — Truth-Engine Baseline Re-Benchmark (fallc_ticket2_smoke)

- **Mode:** `smoke` | **Baseline:** `P1_H1_H2_H3_700` | **K:** `0` | **Elapsed:** `9.75s`
- **Manifest:** `fallc_ticket2_smoke_533aadd9_66743b78` (`universe=10`, `hash=533aadd99d17`, `specs=66743b786ce8`)
- **Bit-Parity (2x `PHASE1A_0BP_PARITY`):** `PASS` (`tradeDiffs=0`, `equityDrift=$0.000000`, `oracle=0`, `delistings=1`)
- **Final Equity:** `PHASE1A=$720.1102` | `C1_VIP0_BASE (net implied)=$720.0826`

## 4-Way R Decomposition (`PHASE1A_0BP_PARITY` vs. `C1_VIP0_BASE`)

| Preset | Trades | Gross Price R | Fee/Slip R | Funding R | Net True R | Avg Net R | PF | Max Err |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `PHASE1A_0BP_PARITY` | `4` | `5.8607` | `-0.0769` | `-0.0414` | `5.7424` | `1.4356` | `INF` | `0.0e+0` |
| `C1_VIP0_BASE` | `4` | `5.9024` | `-0.1265` | `-0.0414` | `5.7345` | `1.4336` | `INF` | `0.0e+0` |

## V2 Statistics (`C1_VIP0_BASE`) & Mainnet Gates `G1`–`G5`

- **Newey-West HAC:** `t=4.5065` (lag `2`, `T=15` days) | **Sharpe:** `11.1301` | **PSR:** `99.92%` | **DSR (K=0):** `0.9992`
- **Block-Bootstrap (200x, b=3):** `mean=1.4336`, `CI95=[1.4336, 1.4336]`
- **Event-Clustered (48h):** `G=4`, `N_eff=4`, `t_cluster=58827.826`
- **Daily Corr vs `E1_PURE` / `S4B_SHORT`:** `1` / `0`
- **G1–G5:** `G1=PASS`, `G2=PASS`, `G3=FAIL`, `G4=PASS`, `G5=PENDING_LOCAL_MC` (`3/4`)

- Preset note: `VIP-0 baseline round-trip cost matrix (BTC 12.5 / ETH-SOL 15.0 / Alts 24.0 bps)`.
