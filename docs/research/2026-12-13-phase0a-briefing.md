# Phase 0A Empirical Diagnostics — Research Briefing (`Apex v7.1 Pure Quant`)

> **Handoff-Briefing für Google AI Studio / Gemini Deep Research** (gemäß [`docs/AI_STUDIO_CONTRACT.md`](../AI_STUDIO_CONTRACT.md) und [`AGENTS.md`](../../AGENTS.md)).
> **Status:** Null-DSR-Diagnose abgeschlossen (`0` Parameter-Änderungen an der Live-Strategie). Ziel ist ein kritischer Second-Opinion-Review vor Phase 0B (23M-Abgleich) und Phase 1 (`H2`–`H6`).

---

## 1. Rahmenbedingungen & Datenbasis

- **Zeitraum:** `2025-01-15T00:00:00Z` bis `2026-11-22T18:00:00Z` (`676.8` Tage, 40 Bybit Linear Perpetuals aus `APEX_V7_UNIVERSE`, reale 8h-Funding-Historie).
- **Train / Blind-OOS Split:** `Train Y1` (`< 2025-12-10T00:00:00Z`) vs. `Blind-OOS Y2` (`>= 2025-12-10T00:00:00Z`).
- **Startkapital:** `$700`, Production Defaults (`0.75%` E1 / `0.75%` S4B, `maxOpenSlots = 5`, `maxSameDir = 3`, `InvVol [0.60..1.30]`, `GUARD-2`: E1 Adverse Funding `>= +2.0bp`, S4B Max-SL `<= 4.5%`).
- **30-Tage-Paritätsgate (`2025-01-15 .. 2025-02-14`):** Produktions-`runFullStackReplay` vs. vorab berechneter Sensor-Runner ergab bit-identische Parität (`25` Trades vs. `25` Trades, `$781.47` vs. `$781.47`, `+13.8049R` vs. `+13.8049R`, `0` Violations).
- **Hinweis zur Granularität (`D0.3`):** Der historische 40-Coin-Cache enthält `30m`/`1h`/`2h`/`4h`/`D` Klines (keine `15m`-Kerzen); die vol-skalierte Stop-Slippage (`volScaled30m`) nutzt daher die feinste verfügbare `30m`-Bar-Range.

---

## 2. Full-Stack Replays (`R1`–`R4`, alle mit `0` Invarianten-Verstößen)

| Replay | Chandelier / CPPI / Wick | Final Equity | Return / CAGR | MaxDD / Calmar | Trades (WR) | Total R / AvgR / PF | Wallet/DB-Drift |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `R1_BASELINE_075_CPPI_OFF` | `BYBIT_LASTPRICE_TICK`, `CPPI=OFF`, `0bp` | `$2119.12` | `+202.73%` / `+81.74%` | `12.96%` / `6.31` | `712` (`40.9%`) | `+151.31R` / `+0.2125R` / `1.44` | `$0.0005` |
| `R2_CPPI_STD` | `BYBIT_LASTPRICE_TICK`, `CPPI=STD`, `0bp` | `$1739.15` | `+148.45%` / `+63.37%` | `12.81%` / `4.95` | `712` (`40.9%`) | `+151.56R` / `+0.2129R` / `1.44` | `$0.0003` |
| `R3_LTP_35BP` | `BYBIT_LASTPRICE_TICK`, `CPPI=OFF`, `35bp` | `$1030.55` | `+47.22%` / `+23.20%` | `20.97%` / `1.11` | `908` (`38.4%`) | `+59.55R` / `+0.0656R` / `1.14` | `$0.0009` |
| `R4_MARK_35BP` | `BAR_1H_MARK`, `CPPI=OFF`, `35bp` | `$2448.20` | `+249.74%` / `+96.46%` | `13.68%` / `7.05` | `789` (`40.9%`) | `+172.63R` / `+0.2188R` / `1.48` | `$0.0008` |

### Train Y1 vs. Blind-OOS Y2 & Sleeve-Split

| Replay | Train Y1 (N / Total R / PF) | Blind-OOS Y2 (N / Total R / PF) | `E1_PURE` (N / Total R / PF) | `S4B_XSEC` (N / Total R / PF) |
| :--- | :--- | :--- | :--- | :--- |
| `R1_BASELINE` | `356` / `+61.31R` / `1.34` | `356` / `+90.00R` / `1.55` | `286` / `+44.84R` / `1.33` | `426` / `+106.47R` / `1.51` |
| `R3_LTP_35BP` | `433` / `+24.42R` / `1.12` | `475` / `+35.14R` / `1.16` | `330` / `+14.75R` / `1.10` (OOS `+3.99R`, PF `1.04`) | `578` / `+44.81R` / `1.17` |
| `R4_MARK_35BP` | `385` / `+75.81R` / `1.42` | `404` / `+96.83R` / `1.54` | `289` / `+50.57R` / `1.38` (OOS `+26.44R`, PF `1.34`) | `500` / `+122.06R` / `1.54` |

---

## 3. Stress- & Struktur-Diagnostik (`D0.3`–`D0.5`)

### `D0.3` — Asymmetrische Fill-Attrition & Vol-Scaled Stop-Slippage (`30m`-Range)
Mittlere `30m`-Stop-Slippage: `22.89 bps` gesamt (`E1`: `22.67 bps`, `S4B`: `23.03 bps`).

| Scope (auf `R1`-Trades) | `0%` MissWin | `10%` MissWin | `15%` MissWin | `20%` MissWin |
| :--- | :--- | :--- | :--- | :--- |
| `ALL` (`twin4bp`) | `+151.31R` (PF `1.44`) | `+101.79R` (PF `1.30`) | `+77.03R` (PF `1.22`) | `+52.27R` (PF `1.15`) |
| `ALL` (`volScaled30m`) | `+111.57R` (PF `1.30`) | `+63.75R` (PF `1.17`) | `+39.84R` (PF `1.11`) | `+15.93R` (PF `1.04`) |
| `E1_PURE` (`volScaled30m`) | `+31.51R` (PF `1.22`) | `+14.19R` (PF `1.10`) | `+5.52R` (PF `1.04`) | `-3.14R` (PF `0.98`) |
| `S4B_XSEC` (`volScaled30m`) | `+80.07R` (PF `1.36`) | `+49.57R` (PF `1.22`) | `+34.33R` (PF `1.15`) | `+19.08R` (PF `1.08`) |

### `D0.4a` — Long vs. Short & S4B `45%–55%` Breadth-Zone
- `E1_PURE LONG`: `135` Trades, `+33.98R` (AvgR `+0.2517R`, PF `1.54`; Train `+19.20R`, OOS `+14.78R`).
- `E1_PURE SHORT`: `151` Trades, `+10.86R` (AvgR `+0.0719R`, PF `1.15`; Train `-2.60R` / PF `0.93`, OOS `+13.46R` / PF `1.39`).
- `S4B_XSEC LONG`: `115` Trades, `+29.43R` (AvgR `+0.2559R`, PF `1.49`).
- `S4B_XSEC SHORT`: `311` Trades, `+77.04R` (AvgR `+0.2477R`, PF `1.52`; OOS `+51.28R`, PF `1.83`).
- `S4B` innerhalb Breadth `45%–55%`: `36` Trades, `+3.81R` (AvgR `+0.1058R`, PF `1.21`) vs. außerhalb: `390` Trades, `+102.66R` (AvgR `+0.2632R`, PF `1.53`).

### `D0.4b` — Trade- vs. Session-gewichtete Expectancy
- `ALL`: Trade `+0.2125R` vs. Session `+0.1397R` (`454` aktive UTC-Tage).
- `E1_PURE`: Trade `+0.1568R` vs. Session `+0.1384R` (`208` Tage).
- `S4B_XSEC`: Trade `+0.2499R` vs. Session `+0.2426R` (`346` Tage).
- `OOS_ALL`: Trade `+0.2528R` vs. Session `+0.2217R` (`228` Tage).

### `D0.4c` — `INV_03` Cross-Sleeve-Kollisionen & S4B Rank-3/4-Fallback
- Durch offenes `S4B` blockierte `E1`-Signale: `67` Signale, Counterfactual **`+28.60R`** (WR `49.3%`, AvgR `+0.4268R`, PF `2.37`).
- Durch `E1` blockierte `S4B`-Signale: `75` Signale auf `68` Tagen (Counterfactual `n=65`, `+7.76R`, AvgR `+0.1193R`, PF `1.26`).
- `S4B` Rank-3-Fallback auf Kollisionstagen: `n=54`, **`-4.24R`** (AvgR `-0.0784R`, PF `0.83`).
- `S4B` Rank-4-Fallback auf Kollisionstagen: `n=35`, **`-3.85R`** (AvgR `-0.1099R`, PF `0.80`).

### `D0.4d` — S4B ATR%-Volatilitäts-Buckets (`1096` Top-2 Picks)
- `LOW_10`: `300` (`27.4%`), `MID_20`: `470` (`42.9%`), `HIGH_10`: `326` (`29.7%`).

### `D0.4e` — Kaminski & Lo + 10.000 Block-Bootstrap Monte Carlo (`blockSize = 3`, `677d`)
- Tägliche Lag-1-Autokorrelation (`R1`, `676` Tage): `+0.0396`; nach `<= -2%`-Verlusttagen (`n=21`): nächster Tag Mean `+0.235%` (`57.1%` positiv, `condRho1 = +0.1431`); `1` Tag `<= -3%` (`-2.24%`), `0` Tage `<= -4%`.
- `MC R1 (CPPI=OFF)`: `P(DD >= 25%) = 15.54%`, MaxDD P50 `18.35%` / P95 `30.27%`, Realized-KS CAGR P50 `+74.79%` (P10 `+16.43%`).
- `MC R2 (CPPI=STD)`: `P(DD >= 25%) = 17.28%`, MaxDD P50 `18.62%` / P95 `31.15%`, Realized-KS CAGR P50 `+57.34%` (P10 `+7.35%`).

### `D0.5` — E1 Hidden-Divergence-Ablation (kausaler 1:1 Phantom-Vergleich)

| Variante | ALL (N / Total R / AvgR / PF) | Train Y1 | Blind-OOS Y2 |
| :--- | :--- | :--- | :--- |
| `E1_PURE_WITH_HDIV_AND_WT1` | `1155` / `+237.74R` / `+0.2058R` / `1.48` | `+103.52R` (PF `1.39`) | `+134.22R` (PF `1.57`) |
| `ABLATION_RAW_PULLBACK_WITH_WT1_NO_HDIV` | `6131` / `+171.02R` / `+0.0279R` / `1.06` | `-40.57R` (PF `0.97`) | `+211.58R` (PF `1.15`) |
| `ABLATION_RAW_PULLBACK_NO_WT1_NO_HDIV` | `14753` / `-460.70R` / `-0.0312R` / `0.94` | `-500.39R` (PF `0.88`) | `+39.69R` (PF `1.01`) |

---

## 4. Konkrete Review-Fragen für AI Studio / Gemini

Bitte prüfe diese Befunde kritisch (Anti-Overfitting-Fokus, DSR-Disziplin, ohne Parameter-Mining) und liefere eine strukturierte Zweitmeinung (gerne als `docs/research/2026-12-13-phase0a-review.md` auf einem `ai-studio/research-*`-Branch):

1. **`BAR_1H_MARK` als neuer Production-Default (`R3` vs. `R4`):** Unter `35bp` LastPrice-Wicks dominiert `BAR_1H_MARK` (`$2448.20`, DD `13.68%`) klar gegen `BYBIT_LASTPRICE_TICK` (`$1030.55`, DD `20.97%`). Welche verbleibenden Live-Risiken (z. B. Flash-Crash zwischen zwei 1h-Closes vor dem Hard-SL, Rate-Limit-Ausfall beim stündlichen SL-Ratchet) müssen vor einer Default-Umstellung noch geprüft werden?
2. **`D0.3` Stress-Resilienz von `E1_PURE`:** Bei `volScaled30m` (~`23bps` Stop-Slippage) + `20%` verpassten Gewinnern fällt `E1_PURE` auf `-3.14R` (PF `0.98`), während `S4B_XSEC` bei `+19.08R` (PF `1.08`) stabil bleibt. Rechtfertigt das einen gezielten Test von `IOC_LIMIT` vs. `POST_ONLY` (oder Hybrid-TTL) nur für `E1_PURE` in Phase 1 — oder zuerst 4–8 Wochen Live-Telemetrie (`winner_miss_rate` & `stop_slippage` aus Track 1) abwarten?
3. **`D0.4c` Cross-Sleeve-Kollisionen (`E1` blockiert durch `S4B`: `+0.4268R`, PF `2.37` bei `n=67`):** Ist das ein echtes Signal (Konfluenz aus XSEC-Leader + 1h Hidden-Divergence) oder ein Selektionsartefakt? Sollten wir `INV_03` (strikt 1 Position pro Symbol) unangetastet lassen oder eine Phase-1-Hypothese daraus formulieren?
4. **`E1_PURE SHORT` in Train Y1 (`-2.60R`) vs. OOS Y2 (`+13.46R`):** Spricht die starke OOS-Erholung gegen jede Short-Spezialregel (Regime-Effekt 2025 Bull vs. 2026 Bear), oder gibt es eine fundamentale, parameterfreie Ursache?
