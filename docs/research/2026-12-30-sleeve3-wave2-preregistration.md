# Sleeve-3 Discovery Wave 2 (`K = 11, 12`) — Eingefrorene Phase-0-Vorregistrierung

> **Datum:** 2026-12-30  
> **Branch:** `research/sleeve3-wave2-k11-k12` (abgezweigt von `research/sleeve3-wave1-k8-k10` @ `e8a9250`, Governance-Stand `K = 10`)  
> **Status:** **FROZEN BEFORE ANY BACKTEST** (1-Shot-Spezifikation nach abgeschlossenem `/grillme` auf allen 5 Entscheidungsachsen)  
> **Lockbox-Disziplin:** Era 1 OOS (`2022-12-01..2024-11-30`) und Era 0 (`2021-01-01..2022-11-30`) sind **100 % versiegelt**. Phase 1 läuft ausschließlich auf Era 2 (`2024-12-01..2026-12-01`). Nur echte Era-2-Überlebende dürfen genau einmal unverändert entsiegelt werden.

---

## 1. Gemeinsame Leitplanken & Invarianten (`K = 11, 12`)

- **Kanonische Baseline (`v8.0-LEAN` auf `origin/main` @ `ee6427e`):**
  - 48M Full-Stack (`\$2.000`, `C1_VIP0_BASE`): `+143,96R` (`avgPortR +0,1310R`), `PF 1,266`, `SR 1,167`, `HAC-t 2,165`, `MaxDD 12,64 %`, `G5 0,72 %`, `MaxUW 307d`, **`5/5` Gates PASS**.
  - 48M Full-Stack (`\$700`, `C1_VIP0_BASE`): `+141,03R` (`avgPortR +0,1284R`), `PF 1,268`, `SR 1,155`, `HAC-t 2,145`, `MaxDD 12,55 %`, `G5 0,72 %`, **`5/5` Gates PASS**.
  - **Era 0 (`2021–2022` Binance, produktive `med180`-Kontrolle):** **`+58,86R`**, `SR 1,207`, `MaxDD 9,73 %`, `G5 0,13 %` *(verbindlicher Era-0-Benchmark — niemals gegen das alte `med90`-Kit `+31,0R` bewerten)*.
- **Zero-Lookahead-Garantie:** Sämtliche Signale, Regime-Filter, EMA/RSI/ATR-Indikatoren, Funding-Snapshots und PIT-40-Masken verarbeiten ausschließlich streng geschlossene Kerzen (`close_time_ms <= signal_ts_ms`) bzw. Settlements `ts_ms <= signal_ts_ms`. Deterministische Future-Mutation-Tests in `tests/sleeve3Wave2Causality.test.ts` beweisen bit-genaue Invarianz.
- **Unantastbarer Produktions-Code:** Keine Änderungen an `src/server/quant/*`, `src/server/execution/*`, UI, Radar oder `scripts/deploy.sh`.

---

## 2. Eingefrorene 1-Shot-Spezifikationen

### 2.1 Hypothese 4 (`H-S3-4` | `K = 11`) — Regime-geschaltetes `1x` Spot-Bull-Core-Overlay (`100 % BTC`)

- **Ökonomische Hypothese:** Im bestätigten Bull-Regime (`all40BullShare > 0,55`) ist `S4B_SHORT` abgeschaltet und `~80–90 %` des Kapitals liegen als totes USDT-Cash brach. Ein regimeschaltendes `1x` BTC-Spot-Overlay nutzt diese Cash-Reserve mit **`0 bps` Funding**, **`0 %` `INV_03`-Perp-Slot-Konflikt** und **`0 %` `\$700`-Lot-Drops** (Bybit Spot `BTCUSDT`: `0,000001 BTC`, Min-Order `\$5`).
- **Eingefrorener Kernentwurf (`2` echte numerische Parameter: `spot_weight = 0,30`, `exit_breadth = 0,45`):**
  - **Asset-Mix:** `100 % BTCUSDT` (`1x` Spot, kein Hebel, kein Funding, kein tägliches Rebalancing).
  - **Entscheidungs-Takt:** Täglich um **`00:00:00 UTC`** auf streng geschlossenen Kerzen (`close_time_ms <= D 00:00 UTC`).
  - **Entry-Bedingung (`0` neue DoF):** Position aktuell `FLAT` **UND** `all40BullShare(D 00:00) > 0,55` (exaktes Komplement des `S4B`-Cutoffs) **UND** `BTC_close(<= D 00:00) > BTC_EMA480(1h, <= D 00:00)` (exakter `20d`-EMA aus `breadthEngine.ts`, SMA-geseedet nach `indicators.ts:computeEmaSeries`).
  - **Allokation bei Entry:** Fester Anteil **`spot_weight = 30,0 %`** der gesamten Portfolio-Equity zum Entry-Zeitpunkt (`qty_btc = (0,30 * equity_usd) / open_D`). `qty_btc` bleibt über die gesamte Haltedauer fix (kein tägliches Gebühren-/Steuer-Churn-Rebalancing).
  - **Exit-Bedingung (Anti-Whipsaw-Hysterese, `10 pp`-Band):** Position aktuell `LONG` **UND** `all40BullShare(D 00:00) < 0,45` → vollständiger Verkauf von `qty_btc` bei `open_D`. Kein separater Asset-Stop.
- **Realistische Spot-Kosten (Bybit VIP-0 Spot `10 bps` Maker / `10 bps` Taker = `20 bps` Basis-RT):**
  - `C1_VIP0_BASE`: **`24,0 bps` RT** (`12,0 bps` je Leg inkl. konservativer Slippage)
  - `C2_POST_CASCADE`: **`40,0 bps` RT** (`20,0 bps` je Leg Stress)
  - `C1_MAKER_TAKER_REALISTIC`: **`20,0 bps` RT** (`10,0 bps` je Leg VIP-0 Spot)
  - Funding: **`0,0 bps`**.
- **Fairness-, MtM-, UTA-Free-Margin- & SAFE-04-Kopplung (Achse 3):**
  - **Tägliches Spot-Mark-to-Market (`Daily MtM`):** Jeden UTC-Tag wird die Gesamt-Portfolio-Equity exakt als `cash_usdt + qty_btc * btc_close_EOD` bewertet (inkl. Entry-/Exit-Fees am jeweiligen Ausführungstag). Zusätzlich wird der tägliche Intraday-Tiefststand (`btc_low_D`) für den `25 %`-DD-Kill-Switch mitgeprüft.
  - **Striktes UTA-Free-Margin-Gate (`ISOLATED_MARGIN`, `\$700` & `\$2.000`):** In Bybit UTA `ISOLATED_MARGIN` zählen Spot-Assets **nicht** als Collateral für Isolated-USDT-Perps. Bei jedem `v8.0-LEAN`-Perp-Entry wird geprüft, ob `free_usdt = cash_usdt - sum(open_perp_required_margin_usd) >= required_margin_usd` (exakte `safetyKernel.ts`-Formel `notional / lev + notional * 0,0015`, `M-20` Leverage). Jeder blockierte Perp-Trade wird hart als `base_rej_margin` gezählt (`Ziel = 0`).
  - **SAFE-04-Kopplung:**
    - Gemeinsamer **`25 %` Portfolio-Equity-DD-Kill-Switch** über die Gesamt-Equity (`cash_usdt + spot_mtm`, permanent ohne Auto-Reset).
    - **`SAFE-04` `-4,0R` Rolling-24h-Cap** bleibt **Perp-only** (da ein 45-Tage-Spot-Regime-Exit als Einmal-Realisierung sonst fälschlich den Perp-Circuit-Breaker am Bärenmarkt-Start sperrt). Zusätzlich wird ein **informativer Stresstest `SHARED_4R`** ausgewiesen, bei dem auch Spot-Realisierungen in das `-4,0R`-24h-Fenster zählen.
- **Pflicht-Benchmarks & Telemetrie:**
  - Direkter Vergleich von (a) `v8.0-LEAN` pur, (b) `v8.0-LEAN + H-S3-4` (`30 %` Regime-Spot) und (c) **`v8.0-LEAN + stumpfes permanentes 30 % Buy-&-Hold BTC`** (Anti-Beta-Selbstbetrug-Check).
  - Ausweis von `trades_per_year` (Roundtrips/Jahr) und `avg_hold_days` (DE-Steuer-/Turnover-Transparenz).
- **Lokaler `±20 %`-Plateau-Check (8 Nachbarn der 2D-Box auf Era 2):**
  - `spot_weight ∈ {0,24, 0,30, 0,36}` × `exit_breadth ∈ {0,36, 0,45, 0,54}` ohne Zentrum `(0,30, 0,45)` → exakt **8 Nachbarn**.

---

### 2.2 Hypothese 5 (`H-S3-5` | `K = 12`) — Majors-Only Slow Pullback (`BTC / ETH / SOL`, `linear` Perp)

- **Ökonomische Hypothese:** Die 3 liquidesten Majors kosten auf Bybit VIP-0 nur **`12,5 bps` (`BTC`)** bzw. **`15,0 bps` (`ETH`/`SOL`) RT** in `C1` statt `24 bps` bei Alts. Ein langsamer `24h–96h`-Pullback-Long im intakten `1D`-Aufwärtstrend kauft mehrtägige Abkühlungen *auch dann*, wenn der `4h`-SuperTrend temporär auf `BEAR` dreht (`E1_PURE LONG` also blockiert ist) — damit echte strukturelle Orthogonalität zu `E1_PURE`.
- **Gate-0-Trockencheck `\$700`-Lot-Step (ZWINGEND vor Backtest):**
  - Bybit Linear Perp Spezifikation (`bybit_instrument_specs_pit48m.csv`):
    - `BTCUSDT`: `minQty = 0,001 BTC`, `qtyStep = 0,001 BTC`, `tickSize = 0,1`. Bei `\$700` & `0,50 %` Risiko (`\$3,50`) gilt `slDistPct <= 350 / BTC_Preis` (`<= 3,89 %` bei `\$90k`, `<= 3,50 %` bei `\$100k`, `<= 2,92 %` bei `\$120k`).
    - `ETHUSDT`: `minQty = 0,01 ETH` (`~ \$30`, tragfähig bis `SL <= 11,6 %`).
    - `SOLUSDT`: `minQty = 0,1 SOL` (`~ \$18`, tragfähig bis `SL <= 19,4 %`).
  - **Verbindliche `\$700`-Regel (Achse 4):** Primär-Bewertung auf `BTC/ETH/SOL` bei `\$2.000` (`0 %` Lot-Drops). Bei `\$700` wird die echte `BTC/ETH/SOL`-Bybit-Lot-Drop-Rate transparent ausgewiesen **plus** (a) `\$700` `ETH/SOL`-Only als operativer Bybit-Fallback und (b) informativ Hyperliquid (`0,00001 BTC`) dokumentiert. Kein Aufblasen des Risikos `> 0,50 %`.
- **Eingefrorener Kernentwurf (`3` echte numerische Parameter: `ema_daily_period = 50`, `rsi_oversold_4h = 35,0`, `sl_atr_mult = 2,0`):**
  - **Universum & Hygiene:** Strikt nur `BTCUSDT`, `ETHUSDT`, `SOLUSDT` (sofern im aktiven monatlichen `in_pit40 == 1`), kausaler `delivery_time_ms`-Check, `fundingInterval > 120m` (`M-15`), letzte bekannte 8h-Funding-Rate `<= +3,0 bps`.
  - **Regime-Gate (`0` neue DoF):** `all40BullShare > 0,40` (`BULL` oder `NEUTRAL_CHOP`, keine fallenden Messer im Deep-Bear).
  - **Auswertungs-Takt:** Jede geschlossene `4h`-Kerze (`00, 04, 08, 12, 16, 20 UTC`).
  - **Signal-Formel (bewusst ohne WaveTrend, ohne `4h`-SuperTrend, ohne Fraktal-Divergenz):**
    1. **Intakter `1D`-Aufwärtstrend:** Auf der letzten streng geschlossenen `1D`-Kerze (`close_time_ms <= signal_ts_ms`): `Close_1D > EMA_50(1D)`.
    2. **`4h` Oversold-Pullback:** Wilder `RSI(14)` auf geschlossenen `4h`-Closes fiel in den vorangehenden `3` Kerzen (`12h`) unter die Schwelle: `min(RSI14[t-3], RSI14[t-2], RSI14[t-1]) <= 35,0`.
    3. **Stabilisierungs-Reclaim auf Kerze `t`:** `close[t] > open[t]` (grüne Kerze) **UND** `RSI14[t] > RSI14[t-1]` (Momentum dreht nach oben).
  - **Tie-Break:** Tiefster vorheriger `min_rsi_3bar` zuerst (sekundär alphabetisch).
  - **Risiko, Exit & Execution:**
    - Risiko: `0,50 %` (`1,0R`), `M-20` Zero-Liq-Leverage `floor(55 / sl_dist_pct)`.
    - Initialer SL: `2,0 * ATR14(4h)` geklemmt auf `[1,5 %, 6,0 %]`.
    - Trailing: Chandelier `0,6R` Aktivierung / `1,6R` Trail (`BAR_1H_MARK`, `INV_04` niemals weiten).
    - Time-Stop: `96h` (`4` Tage, signal-verankert).
    - Execution: Echte **`15m`-Kerzen (`bybit_micro_pit48m_15m.sqlite`, `Q2bp`, adverse-first)**, binärer Vergleich `POST_ONLY` (`60m` TTL) vs. `IOC_LIMIT`.
    - Kopplung: **`SUBORDINATE_5`** mit `s3_max_slots = 1`, `s3_max_same_dir = 1` (`0 %` Verdrängung von `v8.0-LEAN`), explizite Korrelations- & `INV_03`-Overlap-Messung gegen `E1_PURE` auf `BTC/ETH/SOL`.
- **Lokaler `±20 %`-Plateau-Check (8 Nachbarn auf Era 2):**
  1. `ema_daily_period`: `40` (`-20 %`) / `60` (`+20 %`)
  2. `rsi_oversold_4h`: `28,0` (`-20 %`) / `42,0` (`+20 %`)
  3. `sl_atr_mult`: `1,6` (`-20 %`) / `2,4` (`+20 %`)
  4. `time_stop_hours`: `76` (`-20 %`) / `116` (`+20 %`)

---

## 3. Verbindliche Fast-Fail- & Promotions-Gates (Achse 5)

### Phase-1 Era-2-Unseal-Gate (Bedingung zum Entsiegeln von Era 1 OOS & Era 0 `med180`)

- **`H-S3-4` (`K = 11`, Era 2 `C1` `24 bps` RT, `\$2.000` & `\$700`):**
  1. Standalone Spot Era 2: `Net Return > 0` und `trades_per_year <= 15` (kein Whipsaw).
  2. Gekoppeltes Portfolio (`v8.0-LEAN + H-S3-4`, Daily MtM): **`Era-2 SR-Lift >= +0,10`**.
  3. Drawdown-Disziplin: `Coupled Era-2 MaxDD <= min(12,64 %, Base_Era2_MaxDD + 1,0 pp)`.
  4. Anti-Beta-Selbstbetrug: Klar besserer `MaxDD` **und** `Calmar` als `v8.0-LEAN + stumpfes permanentes 30 % Buy-&-Hold BTC`.
  5. Lokales `±20 %`-Plateau: **`>= 6/8` (`>= 75 %`)** der Nachbarn schlagen `v8.0-LEAN` im gekoppelten Sharpe bei positivem Spot-Return & intaktem DD-Limit.
  6. UTA-Free-Margin-Gate: **`0`** Margin-Blockierungen von `v8.0-LEAN` bei `\$700` und `\$2.000`.
- **`H-S3-5` (`K = 12`, Era 2 `15m Q2bp`, `C1_VIP0_BASE`, `\$2.000`):**
  1. Stichprobe: **`n >= 20`** gefüllte Trades.
  2. Standalone-Edge: `Net Port-R > 0`, `PF >= 1,05`, `exTop3 Net-R > 0`.
  3. Lokales `±20 %`-Plateau: **`>= 6/8` (`>= 75 %`)** der Nachbarn mit `Net Port-R > 0`.
  4. `15m`-Fill-Realismus: Mindestens eine Order-Art (`POST_ONLY` oder `IOC_LIMIT`) hält `Net Port-R > 0` & `PF >= 1,05`.
  5. Era-2 `SUBORDINATE_5` (`s3_max_slots = 1`): positiver Sharpe-Lift (`> 0`), `base_rej < 2,0 %`, `corr_vs_e1 <= 0,30`.

Scheitert ein Kandidat an **einer** Phase-1-Bedingung, wird er sofort als **`FAST-FAIL / NO-GO`** gestoppt (kein Nach-Tunen!). Scheitern **beide**, bleiben Era 1 OOS & Era 0 zu 100 % versiegelt und die Sleeve-3-Discovery endet sauber mit Übergang auf `v8.0-LEAN` Demo-Soak.

### Phase-2 Volles Promotions-Gate (nur für Phase-1-Überlebende, 1-Shot blind)
- **Standalone Era 2 UND blind Era 1 OOS:** Positives Net-R / Return in beiden Eras, `PF >= 1,10` (`H-S3-5`), `exTop3 > 0`, kein `C2`-Kollaps.
- **Gekoppeltes 48M-Portfolio (`C1`, `\$2.000` & `\$700`):** Primär `Sharpe-Lift >= +0,20` (`SR >= 1,37`; `+0,10..+0,20` explizit `MARGINAL`), `avgPortR >= +0,12R` (`G4`), `MaxDD <= 12,64 %`, `G5 P(DD>=25%) <= 1,0 %`, `DSR(K=12) >= 85 %`, `corr_all <= 0,30`, `corr_dd5 <= 0,15`, `MaxUW < 220d` (`C1`) / `< 280d` (`C2`), `base_rej < 2,0 %`.
- **Era 0 (`2021–2022` gegen produktive `med180`-Kontrolle `+58,86R / SR 1,207 / DD 9,73 %`):** Kein Kill-Switch (`DD < 20 %`), kein signifikanter Drag, bei `H-S3-4` expliziter Bear-2022-Schutz gegenüber Buy-&-Hold.
