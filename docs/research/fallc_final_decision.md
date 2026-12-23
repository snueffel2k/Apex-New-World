# Fall-C Research Final Decision Memo

- **Branch:** `research/fallc-trial-k2-e1-top15`
- **Date (UTC):** 2026-12-23
- **Governance:** `GATE_PROD_UNTOUCHED = ACTIVE` (no changes to `src/` on this branch)
- **Data Source:** `data/research_pit_48m.sqlite` (`2022-12-01` -> `2026-12-01`, PIT-clean, read-only)
- **Primary Candidate:** `P0A_H3_EQUAL_RISK_1500` (`K=2` + explicit `0.5% / 0.5%` risk parity)
- **Overall Verdict:** **CLOSE FALL-C RESEARCH** -> `S2-A` & `S2-B` **NO-GO**; Phase 0b (Bybit 2021-2022) **INFEASIBLE**; advance `H3_EQUAL_RISK` into **controlled Micro-Live Calibration (30-50 fills)** gated on realized execution costs (`<= 18 bps` Alt RT, break-even ceiling `~22 bps`).

---

## 1. Executive Summary of All Four Fall-C Tracks

| Track | Scope | Empirical Verdict | Key Evidence |
| :--- | :--- | :---: | :--- |
| **Phase 0a (`H3_EQUAL_RISK_1500`)** | Equal risk parity (`0.5% E1 / 0.5% S4B`) vs. silent `0.75%` S4B default at `$1,500` | **NEW BASELINE** | Eliminates `S4B` overweight; `C2` 1Y MC tail risk `P(DD>=25%)` drops from `17.34%` (Legacy `$700`) to `4.08%` (`G5 PASS`); Close MaxDD `14.19%` (`C1`) / `15.30%` (`C2`). |
| **Phase 3 (`S2A`, `S2B`)** | Orthogonal second sleeve (`k_eff = 2`, 24M Discovery / 24M Locked Holdout) | **NO-GO (BOTH)** | `S2-B`: rejected in Discovery (`exTop3` fail; holdout permanently locked). `S2-A`: passed 6/6 Discovery (`+51.86R`, `PF 3.89`), failed Pure-OOS Holdout (`n=45`, `-6.75R` T1 / `-7.08R` T2, `PF 0.636`, combo Sharpe lift `-0.262`). Zero post-holdout tuning permitted. |
| **Phase 0b (Bybit 2021-2022)** | Pre-sample bull/crash regime check via public Bybit V5 API | **INFEASIBLE** | Real `>= 180d` mature USDT Linear Perps on Bybit: `1` (`2021-01-01`), `5` (`2021-07-01`), `15` (`2022-01-01`), `96` (`2022-07-01`), `161` (`2022-12-01`). No viable PIT Top-15 universe in 2021. |
| **Execution & Cost-Model Audit** | 4-way R anatomy + Digital Twin order-type audit on `H3_EQUAL_RISK_1500` | **CALIBRATE LIVE** | Both sleeves already execute via `POST_ONLY` maker entries (`2.0 bps` VIP0, `2 bps` queue-cross in Twin). `costModel.ts` ignored `isMaker` and charged flat `12 bps` (`C1`) / `20 bps` (`C2`) per leg, implying `16.5 bps` / `32.5 bps` average exit slippage on every trade. |

---

## 2. Phase 3 Audit Summary (`trial_register.json`, `k_eff = 2`)

| Strategy | Window (`$1,500` OPEN) | Preset | n | Net Port-R | PF | exTop3 Net-R (PF) | Sharpe / HAC-t | Close MaxDD | Corr vs P0A | P0A -> Combo Sharpe | Verdict |
| :--- | :--- | :--- | ---: | ---: | ---: | :--- | :---: | ---: | ---: | :---: | :---: |
| `S2A_DONCHIAN20_LONG_V1` | Discovery `2022-12..2024-11` | `T1` | 47 | +51.86 | 3.89 | PASS | 1.33 / 1.78 | — | -0.044 | 0.34 -> 1.04 (+0.70) | Discovery PASS |
| `S2A_DONCHIAN20_LONG_V1` | **Pure-OOS Holdout `2024-12..2026-11`** | **`T1`** | **45** | **-6.75** | **0.636** | **-12.31 (0.336)** | **-0.649 / -0.943** | **7.75%** | **-0.0759** | **1.407 -> 1.145 (-0.262)** | **NO-GO** |
| `S2A_DONCHIAN20_LONG_V1` | **Pure-OOS Holdout `2024-12..2026-11`** | **`T2`** | **45** | **-7.08** | **0.623** | **-12.63 (0.327)** | **-0.667 / -0.968** | **7.88%** | **-0.0786** | **0.930 -> 0.677 (-0.253)** | **NO-GO** |
| `S2A_DONCHIAN20_LONG_V1` | Seamless 48M `2022-12..2026-11` | `T1` | 92 | +39.15 | 2.072 | — | 0.640 / 1.196 | 8.91% (IB) | -0.0544 | 0.867 -> 1.092 (+0.225) | Holdout Failed |
| `S2B_NEGFUND_SQUEEZE_V1` | Discovery `2022-12..2024-11` | `T1` | — | — | — | FAIL | — | — | — | — | REJECTED (Locked) |

- Accounting check on `S2-A`: 3 open `WINDOW_END` positions on `2024-11-30` (`DOGEUSDT`, `SOLUSDT`, `BTCUSDT`) carried `+19.77R` unrealized and realized `+13.81R` in Holdout (`32.09R + 7.06R = 39.15R` exact 48M conservation).
- Holdout is permanently consumed for `S2-A`; no further backtest-driven iterations on `data/research_pit_48m.sqlite`.

---

## 3. Execution & Cost Break-Even Anatomy (`H3_EQUAL_RISK_1500`)

- **Verified Execution Mechanics:**
  - **Entries (`E1_PURE` & `S4B_SHORT`):** Already `entryOrderType: POST_ONLY` (`2.0 bps` VIP0 maker fee, `0 bps` entry slippage, `45m TTL`, `2 bps` queue-cross in `BybitV5DigitalTwin`). `S4B_SHORT` filled `703/704` trades passively better than `bar0.open` (median `+26.2 bps`).
  - **Exits:** Hardware Chandelier via `setTradingStop` (`BAR_1H_MARK`) executes as Stop-Market (Taker, `5.5 bps` VIP0 fee + exit slippage). Converting exits to static Limit TPs is rejected because it truncates the trend tails carrying the expectancy.
  - **Cost-Model Finding:** `createTwinFeeRateResolver` in `src/server/research/costModel.ts` ignored `isMaker` and booked symmetric 50% RT per leg (`12 bps` C1 / `20 bps` C2 on Alts), penalizing `POST_ONLY` maker entries as cascade taker orders.
  - **Stop-Distance Check:** Narrow `S4B_SHORT` stops (`1.5-2.5%`, `n=279`) generate `+81.16R` gross (`62%` of total S4B gross alpha) — filtering narrow stops would destroy the edge.

### Empirical Cost Ladder (`H3_EQUAL_RISK_1500`, `2.0 bps` Maker Entry + `5.5 bps` Taker Exit + Alt Exit Slippage)

| Scenario (Altcoin RT) | Final Eq (48M) | Net Trade-R (48M) | Sharpe (48M) | HAC-t (48M) | G1 (`>=2.0`) | Close MaxDD | Drought `23-01..24-11` Net-R (PF / Sharpe) |
| :--- | ---: | ---: | ---: | ---: | :---: | ---: | :--- |
| Maker+Taker `4 bp` AltSlip (`11.5 bp` RT) | $3,301 | +170.7 | 1.391 | 2.622 | **PASS** | 13.30% | +43.1R (1.160 / 0.715) |
| Maker+Taker `6 bp` AltSlip (`13.5 bp` RT) | $3,178 | +163.0 | 1.328 | 2.502 | **PASS** | 13.45% | +39.4R (1.145 / 0.652) |
| Maker+Taker `8 bp` AltSlip (`15.5 bp` RT) | $3,059 | +155.3 | 1.265 | 2.381 | **PASS** | 13.61% | +35.7R (1.131 / 0.589) |
| Maker+Taker `12 bp` AltSlip (`19.5 bp` RT) | $2,843 | +140.6 | 1.144 | 2.150 | **PASS** | 13.89% | +28.7R (1.103 / 0.469) |
| `C1_VIP0_BASE` Ref (`24.0 bp` RT / `16.5 bp` slip) | $2,628 | +124.8 | 1.013 | 1.901 | FAIL | 14.19% | +21.2R (1.075 / 0.339) |
| Maker+Taker `20 bp` AltSlip (`27.5 bp` RT) | $2,459 | +111.5 | 0.902 | 1.691 | FAIL | 14.45% | +14.8R (1.052 / 0.229) |
| `C2_POST_CASCADE` Ref (`40.0 bp` RT / `32.5 bp` slip) | $1,967 | +66.6 | 0.529 | 0.987 | FAIL | 15.30% | -6.6R (0.978 / -0.140) |

- **Break-Even Ceiling:** `<= 22 bps` realized Altcoin round-trip (`<= 14.5 bps` mean exit slippage) sustains `G1` (`HAC-t >= 2.0`) and positive drought expectancy.

---

## 4. Production Config Diff (`src/server/config/runtimeConfig.ts` vs. `H3_EQUAL_RISK`)

Apply via `.env` or dedicated release PR (not on this research branch):

| Parameter | Current Prod Default | Verified `H3_EQUAL_RISK` Target | Required Override |
| :--- | :--- | :--- | :--- |
| `s4bRiskPct` | `0.75` | `0.5` | `S4B_RISK_PCT=0.5` |
| `s4bAllowLong` | `true` | `false` | `S4B_ALLOW_LONG=false` |
| `e1MaxPitRank` | `0` | `15` | `E1_MAX_PIT_RANK=15` |
| `chandelierMode` | `BYBIT_LASTPRICE_TICK` | `BAR_1H_MARK` | `CHANDELIER_MODE=BAR_1H_MARK` |
| `entryOrderType` | `POST_ONLY` | `POST_ONLY` | Aligned |
| `breadthMode` | `ALL40_40PCT` | `ALL40_40PCT` | Aligned |
| `e1AdverseFundingVetoBps` | `2.0` | `2.0` | Aligned |
| `s4bMaxSlPct` | `4.5` | `4.5` | Aligned |
| `maxEquityDdPct` (`SAFE-04`) | `25.0` | `25.0` | Aligned |
| `riskPct` / `inverseVolEnabled` / `cppiMode` / `maxSameDir` | Verify in `runtimeConfig.ts:11-45` | `0.5` / `false` / `OFF` / `3` | Pin explicitly in `.env` |

---

## 5. Micro-Live Calibration Gates (`30-50` Live Fills)

Measured natively via existing `src/server/quant/attributionEngine.ts` before scaling beyond calibration size:

1. **Realized Altcoin RT Cost:** `<= 18.0 bps` mean (`stop_slippage` median `<= 10 bps`, P95 `<= 35 bps`, mean `<= 10.5 bps`; hard abort ceiling `> 22 bps` RT).
2. **Entry Execution:** `entry_slippage <= +2.0 bps` vs. signal limit and healthy `POST_ONLY` fill rate.
3. **Adverse Selection (`winner_miss_rate`):** `<= 12%` (`S4B_SHORT`) / `<= 15%` (`E1_PURE`).
4. **Accounting Parity (`accounting_match`):** `>= 95%` match against Bybit `closed-pnl`.
5. **Hard Risk Guard:** `SAFE-04` (`maxEquityDdPct = 25.0%`) armed at all times.
