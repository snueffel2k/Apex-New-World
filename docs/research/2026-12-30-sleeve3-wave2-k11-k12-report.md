# Sleeve-3 Discovery Wave 2 (`K = 11, 12`) — Abschlussbericht & Governance-Vorlage

> **Datum:** 2026-12-30  
> **Branch:** `research/sleeve3-wave2-k11-k12` (abgezweigt von `research/sleeve3-wave1-k8-k10` @ `e8a9250`, Governance-Stand `K = 10`)  
> **Pre-Registration SHA-256:** `cd4446ff2cbc8b37effe27e37791388b121d429a11b68e298e9bab4241b966b6` ([`docs/research/2026-12-30-sleeve3-wave2-preregistration.md`](2026-12-30-sleeve3-wave2-preregistration.md))  
> **Datenbasis Phase 1:** Strikt Era 2 (`2024-12-01..2026-12-01`, `731` Tage, `554` `v8.0-LEAN` C1-Trades, `research_pit_48m.sqlite` + `bybit_micro_pit48m_15m.sqlite` `15m Q2bp` adverse-first).  
> **Lockbox-Integrität:** **Era 1 OOS (`2022-12-01..2024-11-30`) und Era 0 (`2021–2022` `med180`) wurden NICHT geladen, NICHT ausgewertet und bleiben zu 100 % versiegelt.**  
> **Produktions-Code:** 0 Änderungen an `src/server/quant/*`, `src/server/execution/*`, UI, Radar oder `scripts/deploy.sh`.

---

## 1. Executive Verdict (`2/2` sauberer `FAST-FAIL` auf Era 2 — Übergang auf `v8.0-LEAN` Demo-Soak)

| Hypothese | `K` | Mechanismus | Phase-1 Era-2 Standalone (`C1`, `\$2.000`) | `±20 %`-Plateau | Era-2 Coupled Lift (`C1`) | Era 1 OOS & Era 0 `med180` | **Verdict** |
| :--- | :---: | :--- | :--- | :---: | :---: | :---: | :---: |
| **`H-S3-4`** | `11` | `1x` BTC Spot Bull-Core (`30 %`, `all40 > 0,55 & BTC > EMA480` → `< 0,45`, `24 bp` RT, `0 bp` Fund) | `n = 33` (`16,5/y`, `6,7d` Hold), **`-2,83 %` (`-5,27R`)**, `PF 0,824`, `WR 36,4 %`, `exTop3 -22,45R` | **`0 / 8`** (`0,0 %`) | **`SR 1,459 → 1,282 (-0,177)`**, `DD 11,41 % → 13,05 %`, `G5 0,18 % → 1,18 %`, `0` UTA Margin-Blocks | **SEALED (nicht entsiegelt)** | **`NO-GO (FAST-FAIL)`** |
| **`H-S3-5`** | `12` | Majors-Only Slow Pullback (`BTC/ETH/SOL` Perp, `1D > EMA50` + `4h RSI14 <= 35` + Green Reclaim, `96h` TS) | `POST_ONLY` & `IOC`: `n = 8` (`< 20`), **`-3,06R`** (`Avg -0,3824R`, `PF 0,399`, `WR 25,0 %`, `exTop3 -4,71R`) | **`0 / 8`** (`0,0 %`; `RSI<=42`: `n=38`, **`-8,43R`**) | **`SR 1,506 → 1,404 (-0,102)`**, `DD 11,41 % → 11,70 %`, `BaseDisp = 0`, `0 %` `E1`-Overlap | **SEALED (nicht entsiegelt)** | **`NO-GO (FAST-FAIL)`** |

**Gesamtergebnis über beide Sleeve-3-Discovery-Wellen (`K = 8..12`):**
Alle `5 / 5` vorregistrierten Sleeve-3-Kandidaten (Welle 1: `H-S3-1` RS-Breakout, `H-S3-2` Leverage-Washout, `H-S3-3` 14d Funding-Carry; Welle 2: `H-S3-4` BTC Spot Bull-Core, `H-S3-5` Majors Slow Pullback) scheiterten bereits auf Era 2 eindeutig an Roh-Alpha, Whipsaw/Reibung oder Drawdown-Verschlechterung. **`v8.0-LEAN` pur bleibt unverändert der einstimmige Champion** (`48M C1 \$2.000: +143,96R / SR 1,167 / DD 12,64 % / G5 0,72 % / 5/5 Gates`; `\$700: +141,03R / SR 1,155 / DD 12,55 %`; `Era 0 med180: +58,86R / SR 1,207 / DD 9,73 %`). Die geplante Sleeve-3-Suche wird nach `K = 12` sauber abgeschlossen; der nächste operative Schritt ist der **direkte Übergang auf `v8.0-LEAN` Demo-Soak & Live-Härtung**.

---

## 2. Teilaufgabe 0: Wave-1-Governance-Abschluss (`K = 8..10`)

- **Git-/PR-Klärung:** `PR #17` (`research/v80-forensics-and-kit-v2`) war bereits in `origin/main` (`ee6427e`) gemergt. Der Wave-1-Branch `research/sleeve3-wave1-k8-k10` lag offen auf `origin` (`ca453c4`).
- **Durchgeführte Governance-Aktualisierung:** Die vorbereiteten Wave-1-Einträge (§8.1 ADRs für `H-S3-1..3` und §8.2 JSON-Einträge `K = 8, 9, 10`) wurden sauber in [`AGENTS.md`](../../AGENTS.md) §4 und [`docs/research/trial_register.json`](trial_register.json) (`K = 10`, `14` Trials gesamt) übernommen, als Commit `e8a9250` auf `research/sleeve3-wave1-k8-k10` gepusht und `research/sleeve3-wave2-k11-k12` direkt davon abgezweigt (`0` Merge-Konflikte).

---

## 3. Hypothese 4 (`H-S3-4` | `K = 11`): Regime-geschaltetes `1x` BTC Spot Bull-Core-Overlay

### 3.1 Eingefrorene Mechanik & UTA-Free-Margin-Nachweis
- **Regel (2 numerische Parameter: `spot_weight = 0,30`, `exit_breadth = 0,45`):** Täglich `00:00:00 UTC` auf streng geschlossenen Kerzen (`BTC_EMA480(1h)` bit-identisch zu `indicators.ts:computeEmaSeries`). Entry bei `all40BullShare > 0,55` UND `BTC_close > BTC_EMA480(1h)`, Exit erst bei `all40BullShare < 0,45`, `qty_btc` fix bis Exit (`0 bps` Funding, `0` tägliches Rebalancing, `0 %` Spot-Lot-Drops bei `\$700` & `\$2.000`).
- **UTA `ISOLATED_MARGIN`-Beweis:** In Bybit UTA `ISOLATED_MARGIN` dienen Spot-Coins **nicht** als Collateral für Isolated-USDT-Perps. Über alle `554` Era-2-Perp-Entries (`\$2.000` & `\$700`) lag die maximale gleichzeitige Perp-Margin bei **`10,11 %`** der Equity; das freie USDT-Polster sank selbst im Tiefpunkt nie unter **`62,29 %`** (`\$1.245,14` bei `\$2.000` bzw. `\$435,79` bei `\$700`) → **`0` Margin-Blockierungen (`margin_blocks = 0`)**. Die Mechanik funktioniert einwandfrei.

### 3.2 Era-2-Haupttabelle & Anti-Beta-Selbstbetrug-Benchmark (`v8.0-LEAN` vs. `H-S3-4` vs. `30 % Buy-&-Hold BTC`)

*Hinweis: In Era 2 (`2024-12-01..2026-12-01`) lief BTC von `\$96.484` bis zum ATH `\$124.606` (`2025-10-07`) und fiel anschließend im Bärenmarkt bis `\$59.587` (`-38,2 %` über 24M). Alle drei Varianten (`BASE`, `H-S3-4`, `30 % B&H`) wurden symmetrisch ab `initial_equity` (`\$2.000` & `\$700`) mit täglichem Spot-Mark-to-Market und gemeinsamem `25 %`-DD-Kill-Switch simuliert.*

| Kosten-Preset & Equity | Variante | Endkapital | Return (`CAGR`) | Net Port-R | **Sharpe (`Δ`)** | `HAC-t` | `DSR(K=11)` | **MaxDD (Intra)** | **MaxUW** | **Calmar** | **G5 `DD>=25%`** | Spot-Fees | Free-USDT Min |
| :--- | :--- | ---: | ---: | ---: | :---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: |
| **`C1_VIP0_BASE` (`24 bp` Spot) `\$2.000`** | **`BASE v8.0-LEAN`** | `\$3.034,06` | `+51,70 %` (`+23,15 %`) | `+87,82R` | **`1,459`** (`+0,000`) | `1,996` | `69,0 %` | **`11,41 %`** (`11,53 %`) | `189d` | **`2,03`** | **`0,18 %`** | `\$0,00` | `89,90 %` |
| **`C1_VIP0_BASE` (`24 bp` Spot) `\$2.000`** | **`v8.0-LEAN + H-S3-4`** | `\$2.943,45` | `+47,17 %` (`+21,30 %`) | `+82,39R` | **`1,282`** (**`-0,177`**) | `1,709` | `58,2 %` | **`13,05 %`** (`13,64 %`) | `189d` | `1,63` | **`1,18 %`** | `\$52,12` | `62,29 %` (`0` Blk) |
| **`C1_VIP0_BASE` (`24 bp` Spot) `\$2.000`** | **`v8.0-LEAN + 30 % B&H`** | `\$2.796,73` | `+39,84 %` (`+18,24 %`) | `+73,13R` | `1,042` (`-0,417`) | `1,703` | `43,7 %` | `11,67 %` (`11,83 %`) | `163d` | `1,56` | `0,80 %` | `\$1,17` | `60,90 %` (`0` Blk) |
| **`C1_VIP0_BASE` (`24 bp` Spot) `\$700`** | **`BASE v8.0-LEAN`** | `\$1.061,92` | `+51,70 %` (`+23,15 %`) | `+87,82R` | **`1,459`** (`+0,000`) | `1,996` | `69,0 %` | **`11,41 %`** (`11,53 %`) | `189d` | **`2,03`** | **`0,18 %`** | `\$0,00` | `89,90 %` |
| **`C1_VIP0_BASE` (`24 bp` Spot) `\$700`** | **`v8.0-LEAN + H-S3-4`** | `\$1.030,20` | `+47,17 %` (`+21,30 %`) | `+82,38R` | **`1,282`** (**`-0,177`**) | `1,709` | `58,2 %` | **`13,05 %`** (`13,64 %`) | `189d` | `1,63` | **`1,18 %`** | `\$18,24` | `62,29 %` (`0` Blk) |
| **`C2_POST_CASCADE` (`40 bp` Spot) `\$2.000`** | **`BASE v8.0-LEAN`** | `\$2.695,21` | `+34,76 %` (`+16,07 %`) | `+64,11R` | **`1,067`** (`+0,000`) | `1,446` | `45,1 %` | **`13,65 %`** (`13,65 %`) | `232d` | **`1,18`** | **`0,74 %`** | `\$0,00` | `89,90 %` |
| **`C2_POST_CASCADE` (`40 bp` Spot) `\$2.000`** | **`v8.0-LEAN + H-S3-4`** | `\$2.578,87` | `+28,94 %` (`+13,54 %`) | `+55,93R` | **`0,870`** (**`-0,197`**) | `1,146` | `34,0 %` | **`15,49 %`** (`15,69 %`) | **`359d`** | `0,87` | **`3,24 %`** | `\$83,55` | `62,19 %` (`0` Blk) |
| **`C2_POST_CASCADE` (`40 bp` Spot) `\$2.000`** | **`v8.0-LEAN + 30 % B&H`** | `\$2.438,82` | `+21,94 %` (`+10,42 %`) | `+45,76R` | `0,651` (`-0,416`) | `1,060` | `23,3 %` | `12,75 %` (`12,89 %`) | `412d` | `0,82` | `2,78 %` | `\$1,94` | `60,48 %` (`0` Blk) |
| **`REALISTIC` (`20 bp` Spot) `\$2.000`** | **`BASE v8.0-LEAN`** | `\$3.393,84` | `+69,69 %` (`+30,24 %`) | `+110,30R` | **`1,821`** (`+0,000`) | `2,508` | `86,6 %` | **`9,74 %`** (`9,74 %`) | `174d` | **`3,10`** | **`0,02 %`** | `\$0,00` | `89,90 %` |
| **`REALISTIC` (`20 bp` Spot) `\$2.000`** | **`v8.0-LEAN + H-S3-4`** | `\$3.312,97` | `+65,65 %` (`+28,68 %`) | `+106,11R` | **`1,642`** (**`-0,179`**) | `2,196` | `78,1 %` | **`11,47 %`** (`11,65 %`) | `188d` | `2,50` | `0,40 %` | `\$45,81` | `62,32 %` (`0` Blk) |

- **Standalone Spot-Telemetrie (`C1`, `\$2.000`):** **`n = 33` Roundtrips** (**`16,49 Trades/Jahr`** → über DE-Turnover-/Whipsaw-Limit `<= 15/y`!), **`avg_hold_days = 6,7 Tage`**, `time_in_market = 30,4 %`, Standalone Return **`-2,83 %` (`-5,27R`)**, `PF 0,824`, `WR 36,4 %`, `exTop3 -22,45R`, Standalone `MaxDD 7,79 %`, `MaxUW 723d`, Korrelation vs. `v8.0-LEAN`: `all = -0,0263`, `DD>=5% = +0,0159`, `Bull = -0,0570`.
- **Informativer `SHARED_4R`-Stresstest (`C1 \$2.000`):** Wenn Spot-Realisierungen in den `-4,0R` 24h-Cap zählen, sperrt der `-5,29R`-Spot-Exit vom `2025-03-04` exakt **`2` `v8.0-LEAN`-Perp-Trades** (`base_rejected_safe04_24h = 2`, `SR 1,306`, `DD 12,40 %`) — bestätigt exakt die A3-Analyse.

### 3.3 `±20 %`-Plateau-Audit (`H-S3-4` — `0 / 8` bestanden!)

| Nachbar (`spot_weight`, `exit_breadth`) | Coupled Sharpe (`Δ` vs. Base `1,459`) | Coupled MaxDD | Calmar | Spot Standalone Ret | Trades/Jahr | Gate-Pass (`SR > Base`, `Ret > 0`, `DD <= 12,41 %`) |
| :--- | :---: | :---: | ---: | ---: | ---: | :---: |
| `w = 0,24, exit = 0,36` | `1,382` (`-0,077`) | `12,63 %` | `1,80` | `-0,67 %` | `14,5` | `FAIL` |
| `w = 0,24, exit = 0,45` | `1,330` (`-0,129`) | `12,46 %` | `1,74` | `-2,23 %` | `16,5` | `FAIL` |
| `w = 0,24, exit = 0,54` | `1,292` (`-0,167`) | `12,32 %` | `1,70` | `-3,35 %` | `18,5` | `FAIL` |
| `w = 0,30, exit = 0,36` | `1,344` (`-0,115`) | `13,27 %` | `1,70` | `-0,89 %` | `14,5` | `FAIL` |
| `w = 0,30, exit = 0,54` | `1,236` (`-0,223`) | `12,89 %` | `1,58` | `-4,22 %` | `18,5` | `FAIL` |
| `w = 0,36, exit = 0,36` | `1,302` (`-0,157`) | `13,91 %` | `1,61` | `-1,12 %` | `14,5` | `FAIL` |
| `w = 0,36, exit = 0,45` | `1,231` (`-0,228`) | `13,65 %` | `1,53` | `-3,44 %` | `16,5` | `FAIL` |
| `w = 0,36, exit = 0,54` | `1,178` (`-0,281`) | `13,45 %` | `1,48` | `-5,10 %` | `18,5` | `FAIL` |

**Ursachen-Forensik (`Warum scheitert H-S3-4 strukturell?`):**
`all40BullShare` (`EMA 480` = 20d-Breadth über 40 volatile Altcoins) funktioniert hervorragend als **Short-Schutzschalter** für `S4B_SHORT`, aber **katastrophal als BTC-Spot-Timing-Trigger**. Jede 2–3-tägige Altcoin-Relief-Rally im Chop/Bärenmarkt hebt `all40` kurz über `0,55` exakt am lokalen Top — und der nächste rote Tag wirft `all40` sofort unter `0,45` zurück (Beispiele aus den 33 Roundtrips: `2025-03-03 -> 03-04` `-8,59 % / -5,29R`, `2025-08-23 -> 08-26` `-5,84 % / -3,64R`, `2025-10-07 -> 10-08` ATH `\$124,6k` `-2,65 % / -1,73R`, `2026-03-05 -> 03-07` `-6,28 % / -3,91R`). Das führt zu `16,5` Whipsaws/Jahr, negativem Standalone-Return in **allen `8/8` Plateau-Punkten** und einem schlechteren Drawdown als selbst stumpfes `30 % Buy-&-Hold` (`13,05 %` vs. `11,67 %`). **Sauberer `FAST-FAIL`.**

---

## 4. Hypothese 5 (`H-S3-5` | `K = 12`): Majors-Only Slow Pullback (`BTC / ETH / SOL`, `linear` Perp)

### 4.1 Gate-0-Trockenaudit: `\$700` vs. `\$2.000` Bybit-Linear-Perp-Lot-Step (`0,50 %` Risiko)

| Symbol | `minQty` (`qtyStep`) | Era-2 Preis `p50` / `p90` / `max` | `\$700` max. zulässiger SL (`p50` / `p90` / `max`) | `\$2.000` max. SL (`p90`) | Hyperliquid `\$700` max. SL (`p90`) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`BTCUSDT`** | `0,001 BTC` | `\$87.185` / `\$112.826` / `\$124.606` | **`4,01 %` / `3,10 %` / `2,81 %`** *(Lot-Falle!)* | `8,86 %` (`0 %` Drops) | `310,2 %` (`0,00001 BTC`) |
| **`ETHUSDT`** | `0,01 ETH` | `\$2.505` / `\$3.978` / `\$4.832` | `13,97 %` / `8,80 %` / `7,24 %` (`0 %` Drops) | `25,14 %` | — |
| **`SOLUSDT`** | `0,1 SOL` | `\$129,4` / `\$206,5` / `\$261,9` | `27,05 %` / `16,95 %` / `13,36 %` (`0 %` Drops) | `48,43 %` | — |

### 4.2 Era-2 `15m Q2bp` Execution-, Cost- & Symbol-Audit (`H-S3-5`)

| Order-Art & Kontokonfiguration | `n` / Signale | Fill % / Drop % | Avg Hold | **`C1` Net-R (`AvgR`)** | `C1` PF / WR | `exTop3` | `Gross / Fee / Fund` | `C2` Net-R (`PF`) | `REALISTIC` Net-R |
| :--- | :---: | :---: | ---: | ---: | :---: | ---: | :---: | ---: | ---: |
| **`POST_ONLY` (`60m` TTL, `Q2bp`) `\$2.000` All-3** | `8 / 8` | `100,0 %` / `0,0 %` | `55,2h` | **`-3,06R`** (`-0,3824R`) | `0,399` / `25,0 %` | **`-4,71R`** | `-2,58 / -0,38 / -0,09` | `-3,22R` (`0,383`) | `-2,94R` |
| **`IOC_LIMIT` `\$2.000` All-3** | `8 / 8` | `100,0 %` / `0,0 %` | `55,2h` | **`-3,06R`** (`-0,3824R`) | `0,399` / `25,0 %` | **`-4,71R`** | `-2,58 / -0,38 / -0,09` | `-3,22R` (`0,383`) | `-3,09R` |
| **`POST_ONLY` `\$700` Bybit All-3**\* | `8 / 8` | `100,0 %` / `0,0 %` | `55,2h` | **`-2,10R`** | `0,425` / `25,0 %` | `-3,80R` | *(Step-Under-Risking auf BTC)* | `-2,24R` | `-1,99R` |
| **`POST_ONLY` `\$700` Bybit `ETH/SOL`-Only** | `7 / 7` | `100,0 %` / `0,0 %` | — | **`-2,76R`** | — | — | — | — | — |
| **`POST_ONLY` `\$700` Hyperliquid All-3** | `8 / 8` | `100,0 %` / `0,0 %` | — | **`-2,30R`** | — | — | — | — | — |

*\*Auf den 2 zufällig engen BTC-Signalen (`Median-SL 2,56 %`) fiel kein harter `LOT_DROP` an, aber `floorToStep(rawQty, 0,001)` reduzierte das reale BTC-Risiko auf `~0,70R` statt `1,0R`. Exits (`POST_ONLY \$2.000`): `3× STOP_LOSS`, `3× CHANDELIER_STOP`, `2× TIME_STOP_96H`; `0` Expired (`WMiss = 0`).*

- **Symbol-Aufschlüsselung (`\$2.000`, `C1`):** `BTCUSDT`: `2` Trades (`-0,18R`, `MedSL 2,56 %`), `ETHUSDT`: `4` Trades (**`-3,38R`**, `MedSL 2,47 %`), `SOLUSDT`: `2` Trades (`+0,50R`, `MedSL 4,87 %`).
- **Unbedingter `0 bps`-Forward-Drift (ohne SL, ohne Chandelier, ohne Gebühren):**
  `+4h: -0,946 %` (`25,0 %` pos) | `+24h: -0,286 %` (`37,5 %` pos) | `+48h: -0,638 %` (`62,5 %` pos) | `+96h: -1,005 %` (`50,0 %` pos).
- **Filter-Funnel (Era 2, `4.380` `4h`-Kerzen):** `1.524` Bars mit `all40 > 0,40` (`4.572` Major-Evals) → `4.486` (`98,1 %`) Funding `<= +3 bp` → `3.562` (`79,4 %`) `1D > EMA50` → `23` (`0,65 %`) `min(RSI14[t-3..t-1]) <= 35` → `15` Green Reclaim + steigender RSI → `8` Trades unter `s3_max_slots = 1`.

### 4.3 `±20 %`-Plateau (`0 / 8` positiv) & Era-2-Kopplungs-Matrix (`sleeve_evaluation_template.py` v2)

| Plateau-Nachbar (`POST_ONLY`, `C1 \$2.000`) | `n` | Net Port-R | PF | `exTop3` | Positiv? |
| :--- | ---: | ---: | ---: | ---: | :---: |
| `ema_daily_period = 40` (`-20 %`) | `8` | `-3,06R` | `0,399` | `-4,71R` | `FAIL` |
| `ema_daily_period = 60` (`+20 %`) | `8` | `-3,06R` | `0,399` | `-4,71R` | `FAIL` |
| `rsi_oversold_4h = 28,0` (`-20 %`) | `0` | `+0,00R` | `0,000` | `+0,00R` | `FAIL` |
| **`rsi_oversold_4h = 42,0` (`+20 %`)** | **`38`** | **`-8,43R`** | **`0,573`** | **`-15,63R`** | **`FAIL`** *(beweist Alpha-Defizit auch bei hoher Stichprobe!)* |
| `sl_atr_mult = 1,6` (`-20 %`) | `8` | `-4,33R` | `0,200` | `-4,95R` | `FAIL` |
| `sl_atr_mult = 2,4` (`+20 %`) | `8` | `-3,18R` | `0,335` | `-4,74R` | `FAIL` |
| `time_stop_hours = 76h` (`-20 %`) | `8` | `-2,45R` | `0,440` | `-4,38R` | `FAIL` |
| `time_stop_hours = 116h` (`+20 %`) | `8` | `-3,42R` | `0,329` | `-4,71R` | `FAIL` |

| Kopplungs-Modus (Era 2 `C1 \$2.000`, `s3_max_slots = 1`) | Net Port-R | Sharpe (`Δ`) | `HAC-t` | `DSR(K=12)` | MaxDD | MaxUW | G5 | S3 Acc | BaseDisp |
| :--- | ---: | :---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: |
| `BASE v8.0-LEAN` (Era-2 CSV) | `+91,79R` | `1,506` (`+0,000`) | `2,062` | — | `11,41 %` | `189d` | `0,10 %` | — | — |
| **`SUBORDINATE_5` (PRIMARY)** | `+85,80R` | **`1,404`** (**`-0,102`**) | `1,917` | `64,0 %` | `11,70 %` | `189d` | `0,15 %` | `8 / 8` | `0` |
| `FCFS_5` / `BULL_SLOT_6` | `+85,80R` | `1,404` (`-0,102`) | `1,917` | `64,0 %` | `11,70 %` | `189d` | `0,15 %` | `8 / 8` | `0` |
| `UNCOUPLED LINEAR` | `+88,73R` | `1,451` (`-0,055`) | `1,983` | — | `11,70 %` | `189d` | `0,15 %` | `8` | N/A |

- **Orthogonalität zu `E1_PURE` (mechanisch bestätigt):** `0 / 8` (`0,0 %`) `INV_03`-Kollisionen mit `E1_PURE` auf `BTC/ETH/SOL`, `corr_vs_e1_all = +0,0410`, `corr_vs_e1_long = +0,0789`, `corr_all = +0,0176`, `corr_dd5 = +0,0121`.
- **Ursachen-Forensik:** Obwohl Gebühren gering waren (`-0,38R` über 8 Trades) und `0 %` Overlap mit `E1` bestand, ist der unbedingte Roh-Drift negativ (`-0,95 %` nach 4h, `-1,01 %` nach 96h) und bricht auch bei `n = 38` (`RSI <= 42`: `-8,43R`, `exTop3 -15,63R`) tief ein. Wenn Majors über `EMA_50(1D)` auf `4h` scharf abverkaufen (`RSI <= 35..42`), signalisiert das häufig den Beginn einer Top-Distribution/Korrektur und keinen profitablen Swing-Boden. **Sauberer `FAST-FAIL`.**

---

## 5. Deterministische Causality-, UTA-Margin- & Bug-zu-Test-Regressionen

Alle 5 deterministischen Tests in [`tests/sleeve3Wave2Causality.test.ts`](../../tests/sleeve3Wave2Causality.test.ts) laufen grün:
1. **Indikator-Parität:** Python `compute_ema_series` stimmt bit-genau (`< 1e-12`) mit TypeScript [`computeEmaSeries`](../../src/server/quant/indicators.ts) überein.
2. **`H-S3-4` Zero-Lookahead & Hysterese:** Künftige `1h`-BTC-Crash-Mutationen verändern die `00:00 UTC`-Entscheidung nicht; `[0,45..0,55]` hält Position unverändert, `BTC <= EMA480` blockiert Entry.
3. **`H-S3-4` Daily-MtM-Konservierung, UTA-Free-Margin & SAFE-04:** Verifiziert `prod(1+r)*eq0 == final_eq` (`< \$0,01`) inkl. Regressionstest für Perp-Closes um exakt `00:00:00 UTC` (`sod_eq` vor `00:00`-Closes erfassen!), `0` Margin-Blocks bei `30 %` Spot + `5` gleichzeitigen Worst-Case-`1 %`-SL-Perps auf `\$700` vs. erzwungene Blocks bei `90 %` Spot, Perp-only vs. `SHARED_4R` `-4,0R`-Verhalten und gemeinsamen `25 %`-DD-Kill-Switch.
4. **`H-S3-5` Zero-Lookahead & Gate-0-Lot-Step:** Offene Intraday-`1D`-Kerze und künftige `4h`/Funding/Delisting-Mutationen lassen Signale bit-identisch; beweist `\$700` `BTCUSDT`-`LOT_DROP` bei `4,0 %` SL (`\$100k`) vs. Pass bei `3,0 %` SL, `\$2.000`, `ETHUSDT`/`SOLUSDT` und Hyperliquid `0,00001 BTC`.
5. **Bug-zu-Test-Regression (während Phase 1 gefunden & sofort gefixt):** Im ersten Phase-1-Lauf nutzte `BASE \$2.000` versehentlich `raw_realised_pnl_usd` aus der 48M-CSV (die in Era 2 bereits auf `~\$2.547` Era-1-Endkapital skaliert waren) auf einer frischen `\$2.000`-Era-2-Startbasis (`13,60 %` statt echter `11,41 %` MaxDD). Gefixt via `use_exact_base_pnl_when_none=False` auf gesliceten Fenstern + deterministischem Skaleninvarianz-Regressionstest (`\$2.000 == \$700` MaxDD & Sharpe) + `SUBORDINATE_5` `s3_max_slots=1` Test.

---

## 6. Fertige Governance-Einträge zur gemeinsamen Freigabe (`K = 11, 12`) *(noch NICHT überschrieben!)*

### 6.1 Vorgeschlagene `AGENTS.md §4` ADR-Einträge

```markdown
| **2026-12-30** | **`H-S3-4` (`K=11`, Regime-geschaltetes `1x` BTC Spot Bull-Core-Overlay `30 %`: `all40 > 0,55 & BTC > EMA480` → `< 0,45`)** | Phase-1 Era 2 (`C1` `24 bp` Spot-RT, `0 bp` Fund, `\$2.000` & `\$700`): Mechanik sauber (`0` UTA-Margin-Blocks, `62,29 %` Min-Free-USDT, `0` Spot-Lot-Drops), aber `20d`-Breadth-Whipsaw zerstört Alpha: `n=33` (`16,5/y`, `avgHold 6,7d`), Standalone **`-2,83 %` (`-5,27R`)**, `PF 0,824`, `exTop3 -22,45R`; Coupled `SR 1,459 → 1,282 (-0,177)`, `DD 11,41 % → 13,05 %` (schlechter als `30 % B&H` `11,67 %`), `G5 0,18 % → 1,18 %`, `C2 UW 232d → 359d`, **`0/8` `±20 %`-Plateau**. Era 1 OOS & Era 0 blieben versiegelt. | **Verworfen (`FAST-FAIL`)** — `20d`-Alt-Breadth taugt als Short-Cut, nicht als BTC-Spot-Timing. |
| **2026-12-30** | **`H-S3-5` (`K=12`, Majors-Only Slow Pullback `BTC/ETH/SOL`: `1D > EMA50` + `4h RSI14 <= 35` + Green Reclaim, `96h` TS)** | Phase-1 Era 2 (`15m Q2bp`, `C1_VIP0_BASE`, `\$2.000`): `0 %` `E1`-Overlap (`corr +0,041`), aber `POST_ONLY` & `IOC` beide **`n=8` (`< 20`), `-3,06R`** (`PF 0,399`, `WR 25,0 %`, `exTop3 -4,71R`), `0 bp` Raw-Drift negativ (`+4h -0,95 %`, `+96h -1,01 %`), **`0/8` `±20 %`-Plateau** (auch `RSI<=42` mit `n=38` blutet `-8,43R`, `exTop3 -15,63R`), Era-2 `SUB5` Lift **`-0,102`**; Gate-0 zeigt zudem `\$700` BTC-Lot-Decke `3,10 %` SL (`p90`). Era 1 OOS & Era 0 blieben versiegelt. | **Verworfen (`FAST-FAIL`)** — `4h`-RSI-Dips in überdehnten Major-Trends sind Top-Breakdowns; Sleeve-3-Discovery nach `K=12` beendet → Fokus auf `v8.0-LEAN` Demo-Soak. |
```

### 6.2 Vorgeschlagene `docs/research/trial_register.json`-Einträge (`K = 11, 12`)

```json
[
  {
    "trial_id": "K11_WAVE2_HS3_4_BTC_SPOT_BULL_CORE_OVERLAY",
    "k_index": 11,
    "phase": "SLEEVE3_WAVE2_ERA2_DISCOVERY",
    "sleeve": "H_S3_4_BTC_SPOT_OVERLAY",
    "created_at": "2026-12-30T19:51:00Z",
    "is_neighbor_check": false,
    "preset": "C1_VIP0_BASE",
    "spec_sha256": "cd4446ff2cbc8b37effe27e37791388b121d429a11b68e298e9bab4241b966b6",
    "parameter_delta": {
      "assetMix": "100%_BTC_SPOT_1X",
      "spotWeight": 0.30,
      "entryGate": "00:00_UTC all40BullShare>0.55 && BTC_close>BTC_EMA480(1h)",
      "exitHysteresis": "all40BullShare<0.45",
      "spotRtBpsC1C2Real": "24/40/20",
      "fundingBps": 0.0,
      "safe04_24hCap": "PERP_ONLY (SHARED_4R stress tested)"
    },
    "hypothesis": "Deploying 30% idle USDT into 1x BTC Spot during confirmed bull regimes (all40>0.55 & BTC>EMA480) with hysteresis exit (<0.45) captures bull-drought drift with 0 bps funding and 0 INV_03 perp conflicts while maintaining UTA ISOLATED_MARGIN headroom for 5 perp slots.",
    "status": "FAST_FAIL_ERA2",
    "holdout_unlocked": false,
    "metrics": {
      "era2_2000_c1_n_roundtrips": 33,
      "era2_2000_c1_trades_per_year": 16.49,
      "era2_2000_c1_avg_hold_days": 6.7,
      "era2_2000_c1_spot_standalone_ret_pct": -2.83,
      "era2_2000_c1_spot_net_port_r": -5.27,
      "era2_2000_c1_spot_pf": 0.824,
      "era2_2000_c1_spot_ex_top3_r": -22.45,
      "era2_2000_c1_coupled_sr": 1.282,
      "era2_2000_c1_base_sr": 1.459,
      "era2_2000_c1_sr_lift": -0.177,
      "era2_2000_c1_coupled_max_dd_pct": 13.05,
      "era2_2000_c1_base_max_dd_pct": 11.41,
      "era2_2000_c1_bh30_max_dd_pct": 11.67,
      "era2_2000_c1_coupled_g5_pct": 1.18,
      "era2_700_uta_margin_blocks": 0,
      "era2_700_min_free_usdt_pct": 62.29,
      "era2_plateau_full_pass_pct": 0.0,
      "era2_corr_all": -0.0263
    },
    "dsr": null,
    "diagnostics": {
      "failure_reason": "20d altcoin breadth (all40BullShare) whipsaws 16.5x/yr at local rally tops (avgHold 6.7d), producing -2.83% (-5.27R) standalone loss, -0.177 Sharpe drag, higher MaxDD than both pure v8.0-LEAN (11.41%) and static 30% B&H (11.67%), and 0/8 plateau neighbors positive. Era 1 OOS & Era 0 kept sealed."
    }
  },
  {
    "trial_id": "K12_WAVE2_HS3_5_MAJORS_SLOW_PULLBACK",
    "k_index": 12,
    "phase": "SLEEVE3_WAVE2_ERA2_DISCOVERY",
    "sleeve": "H_S3_5_MAJORS_PULLBACK",
    "created_at": "2026-12-30T19:51:00Z",
    "is_neighbor_check": false,
    "preset": "C1_VIP0_BASE",
    "spec_sha256": "cd4446ff2cbc8b37effe27e37791388b121d429a11b68e298e9bab4241b966b6",
    "parameter_delta": {
      "universe": "BTCUSDT/ETHUSDT/SOLUSDT_PIT40",
      "regimeGate": "all40BullShare>0.40 && funding<=+3bp && M15>120m",
      "trend1d": "Close_1D>EMA50_1D",
      "trigger4h": "min(RSI14[t-3..t-1])<=35 && close>open && RSI14[t]>RSI14[t-1]",
      "slAtrMult4hClamp": "2.0*[1.5%,6.0%]",
      "trail": "0.6R/1.6R",
      "timeStopHours": 96,
      "s3MaxSlots": 1
    },
    "hypothesis": "Low-fee Majors-Only (12.5-15 bps C1 RT) slow 4h RSI pullback longs in intact 1D uptrends capture multi-day dip-buying alpha orthogonal to E1_PURE without 24 bps altcoin fee drag.",
    "status": "FAST_FAIL_ERA2",
    "holdout_unlocked": false,
    "metrics": {
      "era2_2000_c1_n": 8,
      "era2_2000_c1_net_r": -3.06,
      "era2_2000_c1_avg_r": -0.3824,
      "era2_2000_c1_pf": 0.399,
      "era2_2000_c1_ex_top3_r": -4.71,
      "era2_2000_c2_net_r": -3.22,
      "era2_2000_realistic_net_r": -2.94,
      "era2_gate0_700_btc_p90_max_sl_pct": 3.10,
      "era2_plateau_pos_pct": 0.0,
      "era2_plateau_rsi42_n": 38,
      "era2_plateau_rsi42_net_r": -8.43,
      "era2_sub5_sr_lift": -0.102,
      "era2_sub5_base_rej": 0,
      "era2_corr_vs_e1": 0.041,
      "era2_e1_major_inv03_overlap_pct": 0.0
    },
    "dsr": null,
    "diagnostics": {
      "failure_reason": "Zero raw alpha: 0bp unconditional forward drift negative across all horizons (+4h -0.95%, +24h -0.29%, +96h -1.01%); n=8 < 20, -3.06R (PF 0.399), 0/8 plateau positive (even relaxed RSI<=42 with n=38 loses -8.43R, exTop3 -15.63R); SUB5 Sharpe lift -0.102. Era 1 OOS & Era 0 kept sealed."
    }
  }
]
```

---

## 7. Operatives Fazit & Empfohlener Nächster Schritt

Nach 5 disziplinierten, vorregistrierten Versuchen (`K = 8..12`) über alle orthogonalen Vektoren (Alt-Breakouts, Leverage-Washouts, Funding-Carry-Pairs, BTC-Spot-Regime-Overlay, Majors-Pullbacks) steht empirisch fest:
- Zusätzliche Komplexität schadet dem bestehenden Dual-Sleeve-System **`v8.0-LEAN`** unter echten VIP-0-Kosten und realen Markt-Regimen durchweg.
- **`v8.0-LEAN`** selbst bleibt mit **`5/5` bestandenen Gates** (`+143,96R` / `SR 1,167` / `DD 12,64 %` / `G5 0,72 %` auf 48M Full-Stack, `+58,86R` / `SR 1,207` / `DD 9,73 %` auf Era 0 `med180`, `0` Oracle-Violations) ein außergewöhnlich sauberes, gehärtetes System.
- **Empfehlung:** **Kein `K = 13+`**. Nach Freigabe und Übernahme der `K = 11, 12` ADR-/Register-Einträge direkt auf den **`v8.0-LEAN` Demo-Soak / VPS-Preflight** umschalten.
