# Fall-C Ticket 2 — Truth-Engine Baseline Re-Benchmark (fallc_ticket2_infra)

- **Mode:** `full` | **Baseline:** `P1_H1_H2_H3_700` | **K:** `0` | **Elapsed:** `3405.01s`
- **Manifest:** `fallc_ticket2_infra_2dc32135_f3fd6455_ae6f9302` (`universe=92`, `months=49`, `schedule_hash=ae6f9302a3e8`, `specs=f3fd645527cf`)
- **Bit-Parity (2x `PHASE1A_0BP_PARITY`):** `PASS` (`tradeDiffs=0`, `equityDrift=$0.000000`, `oracle=0`, `delistings=8`)
- **Final Equity (Real Twin Wallet):** `PHASE1A=$652.9463` (drift `$0.0002`) | `C1_VIP0_BASE=$627.2702` (drift `$0.0000`)

## 4-Way R Decomposition (`PHASE1A_0BP_PARITY` vs. Native Twin `C1_VIP0_BASE`)

| Preset | Trades | Gross Price R | Fee/Slip R | Funding R | Net True R | Avg Net R | PF | Max Err |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `PHASE1A_0BP_PARITY` | `283` | `-3.568` | `-12.4919` | `-0.0373` | `-16.0971` | `-0.0569` | `0.8985` | `2.1e-14` |
| `C1_VIP0_BASE` | `225` | `-0.2835` | `-20.2392` | `-0.1404` | `-20.6631` | `-0.0918` | `0.8386` | `2.8e-14` |

## V2 Statistics (`C1_VIP0_BASE`) & Mainnet Gates `G1`–`G5`

- **Newey-West HAC:** `t=-0.4317` (lag `7`, `T=1462` days) | **Sharpe:** `-0.2527` | **PSR:** `31.67%` | **DSR (K=0):** `0.3167`
- **Block-Bootstrap (10000x, b=3):** `mean=-0.0904`, `CI95=[-0.3113, 0.1586]`
- **Event-Clustered (48h):** `G=63`, `N_eff=55.2072`, `t_cluster=-0.7307`
- **Daily Corr vs `E1_PURE` / `S4B_SHORT`:** `0.731829` / `0.67197`
- **G1–G5:** `G1=FAIL`, `G2=FAIL`, `G3=FAIL`, `G4=FAIL`, `G5=PENDING_LOCAL_MC` (`0/4`)

- Manifest file: `artifacts/fallc_ticket2_infra.pit_manifest.json`
- Preset note: `VIP-0 baseline all-in round-trip cost matrix applied natively in Twin (BTC 12.5 / ETH-SOL 15.0 / Alts 24.0 bps; spread=0, slip=0)`.
