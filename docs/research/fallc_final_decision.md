# Fall-C Research Final Decision Memo

- **Research Archive Tag:** `archive/fallc-research-2026-12-23` (original branch `research/fallc-trial-k2-e1-top15`, **NOT** directly merged into `main`)
- **Release Branch:** `release/v7.2-h3-equal-risk` (from `main@2b9015d`, fail-closed clean-room release)
- **Date (UTC):** 2026-12-23 (audit corrections applied 2026-12-24)
- **Data Source:** `data/research_pit_48m.sqlite` (`2022-12-01` -> `2026-12-01`, PIT-clean, read-only)
- **Primary Candidate:** `H3_EQUAL_RISK` (`K=2`: `0.5% E1_PURE / 0.5% S4B_SHORT`, `s4bAllowLong=false`, `e1MaxPitRank=15`, `inverseVolEnabled=false`, `chandelierMode=BAR_1H_MARK`)
- **Overall Verdict:** **CLOSE FALL-C RESEARCH** -> `S2-A` & `S2-B` **NO-GO**; Phase 0b (Bybit 2021-2022) **INFEASIBLE** (no empirical test of `S4B_SHORT` in a parabolic 2021 altcoin bull mania); advance `H3_EQUAL_RISK` first into Bybit `DEMO` (`$700`) tech/sizing/invariant validation, then into **controlled Mainnet Micro-Live Calibration (30-50 fills)** gated on realized execution costs (`<= 18.0 bps` Alt RT, `$700` `G1` break-even ceiling `~20.5 bps` RT / `<= 13.0 bps` mean exit slippage).

---

## 1. Executive Summary of All Four Fall-C Tracks

| Track | Scope | Empirical Verdict | Key Evidence |
| :--- | :--- | :---: | :--- |
| **Phase 0a (`H3_EQUAL_RISK_700` / `_1500`)** | Equal risk parity (`0.5% E1 / 0.5% S4B`) vs. silent `0.75%` S4B default | **NEW BASELINE** | **`H3_EQUAL_RISK_700` (`C1_VIP0_BASE`, `trial_register.json`):** `n=1,152`, Final Eq `$1,209.14`, **`Net Portfolio-R +115.57R`** (`-10.33R` quantization drag vs. `Net Trade-R +125.90R`), `PF 1.200`, Daily Sharpe `0.9975`, **`HAC-t 1.851`**, Close MaxDD `14.05%`, `G5 MC b5 = 0.91%` / `intrabar = 1.12%` (`G5 PASS`). **`H3_EQUAL_RISK_1500` (`C2_POST_CASCADE` native replay):** `n=1,153`, Final Eq **`$1,980.35`**, `Net Portfolio-R +61.93R` / `Net Trade-R +66.73R`, Daily Sharpe `0.5392`, **`HAC-t 0.9958`**, Close MaxDD `15.33%`, `G5 MC intrabar = 4.08%` (`G5 PASS`). |
| **Phase 3 (`S2A`, `S2B`)** | Orthogonal second sleeve (`k_eff = 2`, 24M Discovery / 24M Locked Holdout) | **NO-GO (BOTH)** | `S2-B`: rejected in Discovery (`exTop3` fail; holdout permanently locked). `S2-A`: passed 6/6 Discovery (`+51.86R`, `PF 3.89`), failed Pure-OOS Holdout (`n=45`, `-6.75R` T1 / `-7.08R` T2, `PF 0.636`, combo Sharpe lift `-0.262`). Zero post-holdout tuning permitted. |
| **Phase 0b (Bybit 2021-2022)** | Pre-sample bull/crash regime check via public Bybit V5 API | **INFEASIBLE** | Real `>= 180d` mature USDT Linear Perps on Bybit: `1` (`2021-01-01`), `5` (`2021-07-01`), `15` (`2022-01-01`), `96` (`2022-07-01`), `161` (`2022-12-01`). **Blindspot:** `H3_EQUAL_RISK` (`S4B_SHORT`) has **zero** empirical backtest evidence in a parabolic 2021 altcoin bull mania. |
| **Execution & Cost-Model Audit** | 4-way R anatomy + Digital Twin order-type audit on `H3_EQUAL_RISK` | **CALIBRATE LIVE** | Both sleeves already execute via `POST_ONLY` maker entries (`2.0 bps` VIP0, `2 bps` queue-cross in Twin). `costModel.ts` ignored `isMaker` and charged flat `12 bps` (`C1`) / `20 bps` (`C2`) per leg, implying `16.5 bps` / `32.5 bps` average exit slippage on every trade. |

> **Limitations & Live-Gap Warnings:**
> 1. **25s Live Scan Delay:** Replay places `POST_ONLY` orders at `XX:00:05 UTC` against the full `[XX:00:00..XX:59:59]` bar; live starts at `XX:00:25 UTC` (`hourlyScanDelaySec = 25`, effective order-create `~XX:00:28 UTC`). Fast `00:00 UTC` breakdowns can run away before placement (adverse selection / Winner's Curse drag on top of realized bps).
> 2. **2021 Parabolic Bull Blindspot:** Because Bybit lacked `>= 32` mature linear perps in 2021, `S4B_SHORT` is untested in a sustained parabolic altcoin mania.
> 3. **Quantization Drag & Silent `BTCUSDT` Floor Drops at `$700`:** `H3_EQUAL_RISK_700` showed `-10.33R` drag (`Net Portfolio-R +115.57R` vs. `Net Trade-R +125.90R`, `n=1,152` vs. `1,153`). In `run_p0a_h3_baseline.ts`, `lot_reject_count: 0` was hardcoded; `release/v7.2-h3-equal-risk` logs real `minQty`/`minNotional`/`freeMargin` rejects explicitly in `warnings` and the counterfactual gate ledger (`P1-03`).
> 4. **Bybit Demo Scope:** `api-demo.bybit.com` validates config/invariants, live `1D` turnover PIT ranking, `$700` lot sizing, `POST_ONLY` clamp, `BAR_1H_MARK`, and `closed-pnl` schema — it does **NOT** validate Mainnet stop-market slippage (Gate #1) or FIFO queue adverse selection (Gate #3).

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

## 3. Execution & Cost Break-Even Anatomy (`H3_EQUAL_RISK`)

- **Verified Execution Mechanics:**
  - **Entries (`E1_PURE` & `S4B_SHORT`):** `entryOrderType: POST_ONLY` (`2.0 bps` VIP0 maker fee, `0 bps` entry slippage, `45m`/`120m` TTL, `2 bps` queue-cross in `BybitV5DigitalTwin`). `S4B_SHORT` filled `703/704` trades passively better than `bar0.open` (median `+26.2 bps`).
  - **Exits:** Hardware Chandelier via `setTradingStop` (`BAR_1H_MARK`) executes as Stop-Market (Taker, `5.5 bps` VIP0 fee + exit slippage). Converting exits to static Limit TPs is rejected because it truncates trend tails.
  - **Cost-Model Finding:** `createTwinFeeRateResolver` in `src/server/research/costModel.ts` ignored `isMaker` and booked symmetric 50% RT per leg (`12 bps` C1 / `20 bps` C2 on Alts), penalizing `POST_ONLY` maker entries as cascade taker orders.
  - **Stop-Distance Check:** Narrow `S4B_SHORT` stops (`1.5-2.5%`, `n=279`) generate `+81.16R` gross (`62%` of total S4B gross alpha) — filtering narrow stops would destroy the edge.

### Empirical Post-Hoc Cost Ladder (*Approximation* on `$1,500` `C1` Trade Sizes)

> **Important Approximation Disclaimer:** The table below is a **post-hoc linear approximation** (`deltaUsd / prevEq` on frozen `C1` contract sizes) using **`Net Trade-R`**, NOT a native replay. It does **not** reproduce the native `C2_POST_CASCADE` Digital Twin replay (**native `C2` ref: `$1,980.35`, `Net Portfolio-R +61.93R`, `Net Trade-R +66.73R`, Sharpe `0.5392`, `HAC-t 0.9958`, Close MaxDD `15.33%`** vs. post-hoc `$1,967 / HAC-t 0.987`). It also ignores correlated crash-stop clustering triggering the rolling `-4.0R` `SAFE-04` 24h halt on tight `1.5%` `S4B_SHORT` stops.

| Scenario (Altcoin RT) | Final Eq (48M, approx.) | Net Trade-R (48M, approx.) | Sharpe (48M) | HAC-t (48M) | G1 (`>=2.0`) | Close MaxDD | Drought `23-01..24-11` Net-R (PF / Sharpe) |
| :--- | ---: | ---: | ---: | ---: | :---: | ---: | :--- |
| Maker+Taker `4 bp` AltSlip (`11.5 bp` RT) | $3,301 | +170.7 | 1.391 | 2.622 | **PASS** | 13.30% | +43.1R (1.160 / 0.715) |
| Maker+Taker `6 bp` AltSlip (`13.5 bp` RT) | $3,178 | +163.0 | 1.328 | 2.502 | **PASS** | 13.45% | +39.4R (1.145 / 0.652) |
| Maker+Taker `8 bp` AltSlip (`15.5 bp` RT) | $3,059 | +155.3 | 1.265 | 2.381 | **PASS** | 13.61% | +35.7R (1.131 / 0.589) |
| Maker+Taker `12 bp` AltSlip (`19.5 bp` RT) | $2,843 | +140.6 | 1.144 | 2.150 | **PASS** | 13.89% | +28.7R (1.103 / 0.469) |
| `C1_VIP0_BASE` Ref (`24.0 bp` RT / `16.5 bp` slip) | $2,628 | +124.8 | 1.013 | 1.901 | FAIL | 14.19% | +21.2R (1.075 / 0.339) |
| Maker+Taker `20 bp` AltSlip (`27.5 bp` RT) | $2,459 | +111.5 | 0.902 | 1.691 | FAIL | 14.45% | +14.8R (1.052 / 0.229) |
| `C2_POST_CASCADE` Post-Hoc Approx (`40.0 bp` RT) | $1,967 | +66.6 | 0.529 | 0.987 | FAIL | 15.30% | -6.6R (0.978 / -0.140) |
| **`C2_POST_CASCADE` Native Replay (`$1,500`, `trial_register.json`)** | **$1,980.35** | **+66.73 (Port +61.93)** | **0.5392** | **0.9958** | **FAIL** | **15.33%** | **-6.55 (Port -9.02, PF 0.970)** |

- **Real `$700` Break-Even Ceiling (`H3_EQUAL_RISK_700`):** Using `primary_700.C1_VIP0_BASE` (`Net Portfolio-R +115.57R`, `HAC-t = 1.851` at `24.0 bps` RT), the real `G1` (`HAC-t >= 2.0`) break-even ceiling at `$700` is **`~20.5 bps` realized Altcoin round-trip (`<= 13.0 bps` mean exit slippage)** — tighter than the `$1,500` post-hoc `~22 bps` estimate.

---

## 4. Production Config Diff (All 6 Verified Code Defaults in `release/v7.2-h3-equal-risk`)

All 6 parameters are synchronized as code defaults in `src/server/config/runtimeConfig.ts` (`DEFAULT_RUNTIME_CONFIG`), `.env.example`, `src/components/SafetySettingsTab.tsx`, `executionEngineV7.ts`, `xsecLeaderSensor.ts`, and `safetyKernel.ts`, merged via the single central `mergeRuntimeConfigOverrides()`.

| Parameter | Old Prod Default (`main@2b9015d`) | Verified `H3_EQUAL_RISK` Code Default | ENV Variable |
| :--- | :--- | :--- | :--- |
| `riskPct` | `0.75` | **`0.5`** | `RISK_PCT=0.5` |
| `s4bRiskPct` | `0.75` | **`0.5`** | `S4B_RISK_PCT=0.5` |
| `inverseVolEnabled` | `true` | **`false`** | `INVERSE_VOL_ENABLED=false` |
| `s4bAllowLong` | `true` | **`false`** | `S4B_ALLOW_LONG=false` |
| `e1MaxPitRank` | `0` | **`15`** | `E1_MAX_PIT_RANK=15` |
| `chandelierMode` | `BYBIT_LASTPRICE_TICK` | **`BAR_1H_MARK`** | `CHANDELIER_MODE=BAR_1H_MARK` |
| `entryOrderType` | `POST_ONLY` | `POST_ONLY` | Aligned |
| `breadthMode` | `ALL40_40PCT` | `ALL40_40PCT` | Aligned |
| `cppiMode` | `OFF` | `OFF` | Aligned |
| `maxSameDir` | `3` | `3` | Aligned |
| `e1AdverseFundingVetoBps` | `2.0` | `2.0` | Aligned |
| `s4bMaxSlPct` | `4.5` | `4.5` | Aligned |
| `maxEquityDdPct` (`SAFE-04`) | `25.0` | `25.0` | Aligned |

---

## 5. Micro-Live Calibration Gates (`30-50` Live Mainnet Fills)

Measured natively via `src/server/quant/attributionEngine.ts` (`driftReport.altcoinGate1` & `driftReport.executionPhysics`):

1. **Altcoin Gate #1 (`driftReport.altcoinGate1`, strictly excluding `BTCUSDT`/`ETHUSDT`/`SOLUSDT`):**
   - `stopSlippageMeanBps <= 10.5 bps`, `stopSlippageMedianBps <= 10.0 bps`, `stopSlippageP95Bps <= 35.0 bps` (over valid stop/chandelier exits; `TIME_STOP` and `CONTRACT_DELISTED` return `stopSlippageBps = null`).
   - `roundTripCostMeanBps <= 18.0 bps` (realized all-in `feeBps + entrySlippageBps + stopSlippageBps` without double-counting; `CONTRACT_DELISTED` excluded entirely, `TIME_STOP` counted without phantom stop slippage; hard abort ceiling `> 20.5 bps` at `$700`).
2. **Entry Execution (`executionPhysics[entry_slippage]` & `fill_rate`):** `entry_slippage <= +2.0 bps` vs. signal limit and healthy `POST_ONLY` fill rate.
3. **Adverse Selection (`executionPhysics[winner_miss_rate]`):** `<= 12%` (`S4B_SHORT`) / `<= 15%` (`E1_PURE`).
4. **Accounting Parity (`executionPhysics[accounting_match]`):** `>= 95%` match against Bybit `closed-pnl`.
5. **Hard Risk Guard:** `SAFE-04` (`maxEquityDdPct = 25.0%`, `-4.0R` 24h cap) armed at all times.
