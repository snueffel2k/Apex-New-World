# Fall-C Ticket 2 — Truth-Engine Baseline Re-Benchmark (fallc_ticket2_smoke)

- **Mode:** `smoke` | **Baseline:** `P1_H1_H2_H3_700` | **K:** `0` | **Elapsed:** `9.55s`
- **Manifest:** `fallc_ticket2_smoke_533aadd9_66743b78_566bc609` (`universe=10`, `months=2`, `schedule_hash=566bc6090f62`, `specs=66743b786ce8`)
- **Bit-Parity (2x `PHASE1A_0BP_PARITY`):** `PASS` (`tradeDiffs=0`, `equityDrift=$0.000000`, `oracle=0`, `delistings=1`)
- **Final Equity (Real Twin Wallet):** `PHASE1A=$720.1102` (drift `$0.0000`) | `C1_VIP0_BASE=$720.0482` (drift `$0.0001`)

## 4-Way R Decomposition (`PHASE1A_0BP_PARITY` vs. Native Twin `C1_VIP0_BASE`)

| Preset | Trades | Gross Price R | Fee/Slip R | Funding R | Net True R | Avg Net R | PF | Max Err |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `PHASE1A_0BP_PARITY` | `4` | `5.9024` | `-0.1185` | `-0.0414` | `5.7424` | `1.4356` | `INF` | `8.9e-16` |
| `C1_VIP0_BASE` | `4` | `5.8782` | `-0.1262` | `-0.0413` | `5.7108` | `1.4277` | `INF` | `8.9e-16` |

## V2 Statistics (`C1_VIP0_BASE`) & Mainnet Gates `G1`–`G5`

- **Newey-West HAC:** `t=4.5065` (lag `2`, `T=15` days) | **Sharpe:** `11.1301` | **PSR:** `99.92%` | **DSR (K=0):** `0.9992`
- **Block-Bootstrap (200x, b=3):** `mean=1.4277`, `CI95=[1.4277, 1.4277]`
- **Event-Clustered (48h):** `G=4`, `N_eff=4`, `t_cluster=63710.6586`
- **Daily Corr vs `E1_PURE` / `S4B_SHORT`:** `1` / `0`
- **G1–G5:** `G1=PASS`, `G2=PASS`, `G3=FAIL`, `G4=PASS`, `G5=PENDING_LOCAL_MC` (`3/4`)

- Manifest file: `artifacts/fallc_ticket2_smoke.pit_manifest.json`
- Preset note: `VIP-0 baseline all-in round-trip cost matrix applied natively in Twin (BTC 12.5 / ETH-SOL 15.0 / Alts 24.0 bps; spread=0, slip=0)`.
