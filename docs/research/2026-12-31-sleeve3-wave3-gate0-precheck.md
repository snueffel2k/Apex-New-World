# Sleeve-3 Welle-3 Gate-0-Vorprüfung (`K13-A/B/C`, Zweifelsfälle `H-S3-2/3` & `v8.0-LEAN`-Diagnosen) — Konsolidierter Entscheidungsbericht

> **Datum:** 2026-12-31  
> **Branch:** `research/sleeve3-wave3-gate0-precheck` (aufgebaut auf `origin/research/sleeve3-wave2-k11-k12` `edb5703`)  
> **Governance-Stand:** Welle-2-Abschluss sauber verbucht (`H-S3-4` / `K = 11` & `H-S3-5` / `K = 12` in [`AGENTS.md §4`](../../AGENTS.md) und [`docs/research/trial_register.json`](./trial_register.json)). **`trial_register.json` bleibt strikt auf `K = 12`** — in diesem Gate-0-Zyklus wurde **kein `K = 13+`** verbraucht.  
> **OOS-Lockbox-Schutz:** **Era 1 OOS (`2022-12..2024-11`) und Era 0 (`2021–2022`) wurden für KEINEN Strategie-Test (`Block A, B, C, D1, D3`) angefasst.** Alle Strategie- und Signal-Auswertungen laufen streng auf **Era 2 (`2024-12-01..2026-11-30`, kausales PIT-40)**. *(Einzige zugelassene Ausnahme: `Block D2` skaliert die bereits unversiegelte kanonische 48M-`v8.0-LEAN`-Trade-CSV rein rechnerisch mit `0` neuen Strategie-Parametern neben Era 2.)*  
> **Reproduzierbare Skripte & Kausalitäts-Tests:**
> - [`scripts/research/wave3_gate0_lib.py`](../../scripts/research/wave3_gate0_lib.py) (kausale Feature-, Donchian-, Spot-/Perp-Wrapper-, Cash-&-Carry-, Risk-Scaling- & Dürren-Bibliothek)
> - [`scripts/research/run_wave3_gate0_ab.py`](../../scripts/research/run_wave3_gate0_ab.py) (`Block A` & `Block B`)
> - [`scripts/research/run_wave3_gate0_cd.py`](../../scripts/research/run_wave3_gate0_cd.py) (`Block C1/C2` & `Block D2/D3`)
> - [`scripts/research/run_wave3_block_d1_e1_funding.ts`](../../scripts/research/run_wave3_block_d1_e1_funding.ts) (`Block D1` über produktive `scanPureSensorV7`, `evaluateAdverseFundingVeto` & `runFullStackReplay`)
> - [`tests/sleeve3Wave3Gate0Causality.test.ts`](../../tests/sleeve3Wave3Gate0Causality.test.ts) (`6/6` deterministische Zero-Lookahead-, Kausalitäts- & Governance-Tests)

---

## 0. Executive Verdict (Alle 4 Blöcke auf einen Blick)

| Block | Kandidat / Diagnose | Schicht-1 Roh-Physik (`0 bps`) | Schicht-2/3 Wrapper & Kosten | **Urteil** | Kernbegründung |
| :---: | :--- | :--- | :--- | :---: | :--- |
| **A** | **`K13-B`** `RETAIL_CROWDING_1D` (`z_ratio < -1.5 & Close > EMA20`) | **`-1,44 %`** (`+5d`, med `-2,24 %`), **`-1,67 %`** (`+10d`), in `BULL` sogar **`-2,83 %` / `-3,02 %`**; **anti-monoton** (`< -2,0` am schlechtesten); schlechter als `Close > EMA20` (`-1,03 %`) | `MAE > MFE`, Funding negativ (`med -5,4..-10,0 bp`), `PF 0,67–0,73` | **`DEAD_SIGNAL`** | Klassische Late-Pump-Exhaustion-Falle (Retail shortet *nach* vertikalen Alt-Spikes); endgültig verwerfen. |
| **A** | **`K13-C`** `SPOT_LED_BASIS_DISCOUNT_1D` (`oi_7d > 15% & prem_7d < 0 & ret_7d > 0`) | **`-1,61 %`** (`+5d`, med `-3,20 %`), **`-2,66 %`** (`+10d`), negativ in **allen 3 Regimen**; schlechter als `ret_7d > 0` (`-1,29 %`); `prem_7d` dämpft nur ein toxisches OI-Pump-Base (`-9,11 %` bei `>= +5 bp`) | `MAE > MFE`, Funding **trotz Basis-Discount negativ** (`med -5,5..-10,0 bp`), `PF 0,61–0,68` | **`DEAD_SIGNAL`** | Kein Long-Edge bei `0 bps` (`43,2 %` `±2d`-Overlap mit `K13-B`); endgültig verwerfen. |
| **B** | **`K13-A` Wrapper 1** (`1x` Spot `30 %` = `15 % BTC + 15 % ETH`, Donchian `40/20` + `2,5×ATR20` SL) | **Schlägt `BH30` um `+15,6 pp` (`+31,9R`)** in einem `-37,8 % BTC / -55,3 % ETH`-Bärenmarkt (`+1,57 %` / `+3,91R` mit SL vs. `-14,01 %` `BH30`); `3/4` Plateau-Paare positiv mit SL (`40/20..60/30`) | `0 bp` Funding, `0 %` `INV_03`, **`0` UTA-Blocks** bei `\$700`/`\$2.000` (`minFree 57,2 %`), senkt `v8.0-LEAN` **`MaxDD` `11,41 % → 8,97 %`** & `MaxUW` `189d → 161d`, aber Era-2 `SR 1,463 → 1,405` (`-0,058`) | **`PROMOTE_TO_K13` *(bedingt auf Spot-Adapter)*** | Einziger Kandidat mit echter Makro-Trend-Physik & Krisen-Resilienz; echter Bull-Test erst über Lockbox Era 1 & Era 0. |
| **B** | **`K13-A` Wrapper 2 & 3** (Perp `0,5 %` Risk bzw. `1,0 %` Cap `15/20 %` auf Hyperliquid `6 bp`) | Gleiche Roh-Signale wie Wrapper 1 | Wrapper 2: `4,28 %` Med-Notional, **`66,7 %` `\$700`-Lot-Drops**, **`53,3 %` `INV_03`-Overlap**, `-0,26R`. Wrapper 3: `33,3 %` `\$700`-Drops, `53–79 %` `INV_03`, **`-1,40R..-2,70R` Funding-Drag** | **`PARK_FRICTION_OR_WRAPPER`** *(Perp-Wrapper klar unterlegen)* | Perp-Geometrie scheitert an Kleinkapital-Lots, `INV_03`-Kollision und bullischem Multi-Week-Funding; Spot (`Wrapper 1`) dominiert eindeutig. |
| **C1** | **`H-S3-2`** (Nachprüfung `15m` `+2h..+24h` & Hyperliquid `6–12 bp`) | `+12h` Brutto-Mean `+0,58 %`, **aber Median `-0,066 %`**, **`exTop3 = -0,001 %` bei `0 bp`** (dedup `n=76`); Score-Quartile nicht monoton (`Q3` negativ); `+6h` `exTop3 = -0,191 %` | Selbst auf **Hyperliquid `6 bp`/`12 bp`**: `+12h exTop3 = -0,061 % / -0,121 %` (`PF 0,952 / 0,908`), `+6h exTop3 = -0,251 % / -0,311 %` | **`DEAD_SIGNAL`** *(nicht für HL parken)* | Scheinbarer `+12h`-Bounce besteht zu `100 %` aus 3 Flash-Crash-Ausreißern (`+18,6 %`, `+16,0 %`, `+10,5 %`). |
| **C2** | **`H-S3-3`** (Same-Coin Cash-&-Carry `1x` Spot + `1x` Perp) | `54` Episoden (`>= 3 bp/8h`, `AVG_3D`), Med-Dauer `17,8d`, Med-Brutto `+148 bp`, Med-Netto `+121 bp` (`88,9 %` positiv) | `2×` Kapitalbindung drückt Ertrag selbst bei `50 %` Kontobindung auf **`2,40–2,74 %/y` (`4,8–5,5R/y`)** = **`\$17–\$19/y` auf `\$700`**, **`\$48–\$55/y` auf `\$2.000`** | **`NO-GO` *(Kapitalbindung)*** | Ökonomisch sauber, aber auf Kleinkapital bedeutungslos — rechtfertigt keinen Spot+Perp-Delta-Neutral-Adapter. |
| **D1** | **`v8.0-LEAN` `E1` `GUARD-2` Funding-Veto (`2 bp`)** | Blockiert nur **`9 / 261` (`3,4 %`)** Bull-`E1`-LONGs; geblockte Signale crashen **`-4,36 %`** (`> 4 bp`: **`-8,33 %`**) auf `+72h` vs. **`+1,08 %`** bei durchgelassenen | Lockerung `2 bp → 4 bp → OFF` im Full-Stack-Replay vernichtet **`-8,66R`** (`-\$141`) bis **`-12,38R`** (`-\$191`) auf Era 2 | **UNVERÄNDERT LASSEN** | `GUARD-2` (`2,0 bp`) filtert hochpräzise überhitzte Meme-/Momentum-Tops (`ENA`, `FARTCOIN`, `HYPE`, `RIVER`). |
| **D2** | **`v8.0-LEAN` Risk-Budget-Headroom (`0,50–0,75 %`)** | `0` neue Strategie-Parameter (`0 DoF`), `0 %` `\$700`-Lot-Drops ab `0,65 %` | `0,50 %` (`48M C1 G5 0,64 %`, `C2 2,51 %`) → **`0,60 %`** (`C1 G5 2,56 %` PASS, `C2 7,00 %` > `5 %`) → `0,65–0,75 %` (`C1 G5 4,18–8,55 %`, `C2 10,35–18,03 %`) | **HEADROOM BEI `0,55–0,60 %` *(erst nach Soak)*** | `0,50 %` klebt unter `C1` nicht am `G5`-Limit; `0,60 %` ist legaler `0-DoF`-Hebel (`+\$507` / `+\$180`), aber erst nach realem Live-Cost-Nachweis `<= C1`. |
| **D3** | **Markt-Anatomie der 2 Era-2-Dürren** | Dürre 1 (`190d`): BTC `+27,7 %`, ETH `+70,4 %`, **`45,3 %` Uptrend**; Dürre 2 (`139d`): BTC `+23,2 %`, ETH `+30,3 %`, **`38,8 %` Uptrend** | **`55–61 %`** beider Dürren bestehen aus Low-Vol-Chop (`19–32 %`) & Bear-Reversal-Peitschen (`29–36 %`, `7–12` EMA50-Flips) | **DIAGNOSE** | Maximal `~40 %` der Dürretage sind durch einen Bull-Trend-Sleeve adressierbar; der Rest ist struktureller Chop. |

---

## 1. Block A & Block B — 3-Schichten-Gate-0-Vorstudie (NUR Era 2)

> **Kausale Konvention (per `/grillme` & Unit-Test verifiziert):**
> - Tageszeile `date_utc = t` aggregiert `[t 00:00, t+1d 00:00)`. Ihr `Close`, `oi_close`, `premium_avg_bps` und `acct_buy_ratio_avg` sind erst bei **`decision_date = t+1d` (`00:00 UTC`)** bekannt und richten sich exakt an `market_regime_1d_panel_48m.csv` (`ts_utc = t+1d`, 00:00-UTC-Snapshot) und der aktiven PIT-40-Monatsliste aus.
> - **Feature-Definitionen (A3):** `oi_7d_chg` preisneutral auf **`oi_close`** (Contracts/Coins, frei von Preis-Endogenität), `z_ratio` als kausaler 30d-Trailing-Z-Score über geschlossene Tage `t-29..t` (`ddof=1`), `prem_7d` als 7d-Mittelwert von `premium_avg_bps` (`t-6..t`), M-15-Filter `derived_interval_min > 120`. Daten-Audit: `29.157` berechtigte Era-2-PIT-40-Symbol-Tage (`0` Nulls, `0` Warmup-Lücken).

### 1.1 Block A: Mikrostruktur-Event-Study `K13-B` vs. `K13-C`

#### Schicht 1 — Roh-Signal-Physik (`0 bps`, kein SL, inkl. Endogenitäts-Kontrolle & Overlap)

| Kohorte (Era 2 PIT-40, `M-15 > 120m`) | `n` | `+1d` Mean (Med) | `+3d` Mean (Med) | `+5d` Mean (Med / `%Pos`) | `+10d` Mean (Med / `%Pos`) | `+20d` Mean (Med / `%Pos`) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Baseline: Alle PIT-40 (`M-15`)** | `29.157` | `-0,15 %` (`-0,27 %`) | `-0,48 %` (`-0,90 %`) | `-0,84 %` (`-1,51 %`) | `-1,79 %` (`-2,96 %`) | `-3,21 %` (`-6,00 %`) |
| **Baseline: `Close > EMA(20)`** | `10.300` | `-0,12 %` (`-0,39 %`) | `-0,55 %` (`-1,26 %`) | `-1,03 %` (`-2,13 %`) | `-1,86 %` (`-3,74 %`) | `-2,34 %` (`-5,78 %`) |
| **`K13-B` (`z_ratio < -1.5 & > EMA20`) — Alle** | `1.764` | **`-0,19 %`** (`-0,58 %`) | **`-0,84 %`** (`-1,60 %`) | **`-1,44 %`** (`-2,24 %` / `40,0 %`) | **`-1,67 %`** (`-3,19 %` / `39,9 %`) | **`-1,75 %`** (`-5,85 %` / `37,6 %`) |
| **`K13-B` — Dedup (`5d` Cooldown)** | `738` | `-0,06 %` (`-0,52 %`) | `-0,61 %` (`-1,35 %`) | `-1,37 %` (`-2,10 %` / `41,4 %`) | `-1,74 %` (`-3,11 %` / `40,0 %`) | `-1,72 %` (`-5,24 %` / `38,1 %`) |
| **Baseline: `ret_7d > 0 %`** | `12.082` | `-0,16 %` (`-0,40 %`) | `-0,69 %` (`-1,30 %`) | `-1,29 %` (`-2,07 %`) | `-2,39 %` (`-3,73 %`) | `-3,26 %` (`-6,44 %`) |
| **Baseline: `oi_7d > 15 % & ret_7d > 0 %`** | `1.657` | `-0,28 %` (`-0,71 %`) | `-0,76 %` (`-1,99 %`) | `-1,63 %` (`-3,20 %`) | `-3,11 %` (`-5,07 %`) | `-4,50 %` (`-8,96 %`) |
| **`K13-C` (`+ prem_7d < 0 bp`) — Alle** | `1.470` | **`-0,26 %`** (`-0,71 %`) | **`-0,64 %`** (`-2,00 %`) | **`-1,61 %`** (`-3,20 %` / `36,2 %`) | **`-2,66 %`** (`-4,62 %` / `36,6 %`) | **`-3,63 %`** (`-8,60 %` / `32,6 %`) |
| **`K13-C` — Dedup (`5d` Cooldown)** | `607` | `-0,37 %` (`-0,86 %`) | `-0,33 %` (`-1,82 %`) | `-1,33 %` (`-3,12 %` / `36,4 %`) | `-2,32 %` (`-4,58 %` / `37,6 %`) | `-2,17 %` (`-8,01 %` / `33,4 %`) |

**Regime-Aufschlüsselung (`0 bps` Gross):**

| Signal | Regime | `n` | `+1d` Mean | `+5d` Mean (Med / `%Pos`) | `+10d` Mean (Med) | `+20d` Mean |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| **`K13-B`** | `BULL_HIGH_BREADTH` | `906` | `-0,34 %` | **`-2,83 %`** (`-3,31 %` / `35,2 %`) | **`-3,02 %`** (`-4,01 %`) | **`-3,70 %`** |
| **`K13-B`** | `NEUTRAL_CHOP` | `270` | `-0,32 %` | `-1,22 %` (`-2,52 %` / `38,5 %`) | `-2,37 %` (`-3,51 %`) | `-1,31 %` |
| **`K13-B`** | `BEAR_LOW_BREADTH` | `588` | `+0,09 %` | `+0,61 %` (`-0,47 %` / `48,0 %`) | `+0,74 %` (`-0,97 %`) | `+1,04 %` |
| **`K13-C`** | `BULL_HIGH_BREADTH` | `831` | `-0,22 %` | **`-1,53 %`** (`-3,38 %` / `35,7 %`) | **`-1,88 %`** (`-3,68 %`) | **`-2,13 %`** |
| **`K13-C`** | `NEUTRAL_CHOP` | `131` | `-0,29 %` | `-1,96 %` (`-4,39 %` / `33,6 %`) | `-3,77 %` (`-4,88 %`) | `-2,56 %` |
| **`K13-C`** | `BEAR_LOW_BREADTH` | `508` | `-0,32 %` | `-1,65 %` (`-2,67 %` / `37,7 %`) | `-3,66 %` (`-6,57 %`) | `-6,39 %` |

**Monotonie-Check (Schicht 1 — gegen Typ-II-Fehler & Zauber-Schwellwerte):**

| `K13-B`: `z_ratio` bedingt auf `Close > EMA(20)` | `n` | `+5d` Mean (Med / `%Pos`) | `+10d` Mean (Med / `%Pos`) | `K13-C`: `prem_7d` bedingt auf `oi_7d > 15% & ret_7d > 0` | `n` | `+5d` Mean (Med / `%Pos`) | `+10d` Mean (Med / `%Pos`) |
| :--- | ---: | ---: | ---: | :--- | ---: | ---: | ---: |
| **`< -2,0`** *(stärkstes Retail-Short)* | `919` | **`-1,73 %`** (`-2,57 %` / `38,5 %`) | **`-1,85 %`** (`-3,67 %` / `38,5 %`) | **`< -5 bp`** *(tiefster Discount)* | `173` | **`-1,11 %`** (`-3,52 %` / `35,8 %`) | **`-1,94 %`** (`-4,74 %` / `34,1 %`) |
| **`-2,0 .. -1,5`** | `845` | `-1,12 %` (`-1,98 %` / `41,7 %`) | `-1,47 %` (`-2,55 %` / `41,4 %`) | **`-5 .. 0 bp`** | `1.297` | `-1,68 %` (`-3,20 %` / `36,3 %`) | `-2,76 %` (`-4,61 %` / `37,0 %`) |
| **`-1,5 .. -1,0`** | `1.203` | `-0,69 %` (`-1,53 %` / `42,9 %`) | `-1,44 %` (`-2,68 %` / `41,0 %`) | **`0 .. +5 bp`** | `112` | `-1,73 %` (`-3,27 %` / `33,9 %`) | `-4,98 %` (`-7,47 %` / `28,6 %`) |
| **`-1,0 .. 0,0`** | `2.670` | `-0,98 %` (`-1,70 %` / `40,7 %`) | `-2,15 %` (`-3,70 %` / `37,1 %`) | **`>= +5 bp`** *(heißes Perp-Premium)* | `75` | `-1,89 %` (`-3,16 %` / `42,7 %`) | **`-9,11 %`** (`-10,37 %` / `18,7 %`) |
| **`>= 0,0`** | `4.663` | `-0,98 %` (`-2,38 %` / `38,5 %`) | `-1,88 %` (`-4,34 %` / `37,1 %`) | — | — | — | — |

- **Signal-Overlap (`±2 Tage`, gleicher Coin):** **`34,18 %`** (`603 / 1.764`) aller `K13-B`-Signale feuern innerhalb `±2d` auf demselben Coin wie `K13-C`; umgekehrt **`43,20 %`** (`635 / 1.470`) aller `K13-C`-Signale mit `K13-B`.
- **Physik-Diagnose (Endogenitäts-Falle bewiesen):**
  - Bei **`K13-B`** ist die Monotonie **invertiert**: Je extremer Retail shortet (`z_ratio < -2,0`), desto stärker bricht der Coin auf `+5d` ein (`-1,73 %` vs. `-0,98 %` bei `z >= 0`), im Bull-Regime sogar `-2,83 %`. Retail shortet auf Altcoins reaktiv *nach* vertikalen Spikes — `K13-B` selektiert späte Pump-Exhaustion statt frischer Short-Squeezes.
  - Bei **`K13-C`** ist `prem_7d` zwar **relativ** monoton (starkes Perp-Premium `>= +5 bp` bei OI-Surge crasht katastrophal mit `-9,11 %` auf `+10d`!), aber ein Basis-Discount `< 0 bp` dämpft diese toxische Pump-Basis lediglich auf `-1,11 %..-1,94 %`, **ohne jemals ins Positive zu drehen** — und verliert klar gegen naives `ret_7d > 0 %` (`-1,29 %`).

#### Schicht 2 & Schicht 3 — MFE/MAE, ATR-Geometrie, `$700`-Lots, Funding & Reibungs-Wasserfall

| Signal | `2,0×ATR14` Med / P90 (`2,5×`) | `\$700` Med-Notional & Lot-Drops (`2,0×` / `2,5×`) | Horizont | Uncapped `MFE` Med / P75 / P90 (`%` & `ATR`) | Uncapped `MAE` Med / P75 / P90 (`%` & `ATR`) | Reales Funding Med / Mean (Delist %) | Wasserfall: `0 bp` → `+Fund` → **`Bybit 24 bp`** → **`HL 12 bp`** (indik. `2×ATR` Net-R) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`K13-B`** | `13,24 % / 20,25 %` (`16,55 % / 25,32 %`) | `\$26,44` (`7,37 %` Drops) / `\$21,15` (`8,79 %`) | **`+5d`** | `5,67 / 11,64 / 21,52 %` (`0,86 / 1,72 / 3,16×`) | `7,42 / 12,31 / 18,59 %` (`1,12 / 1,74 / 2,43×`) | `-5,4 / -2,9 bp` (`0,0 %`) | `-1,44 %` (`PF 0,715`) → `-1,47 %` → **`-1,71 %`** (`PF 0,672`, `-186,9R`) → **`-1,59 %`** (`PF 0,691`, `-169,4R`) |
| **`K13-B`** | — | — | **`+10d`** | `7,55 / 16,67 / 29,78 %` (`1,15 / 2,48 / 4,27×`) | `10,00 / 17,41 / 25,95 %` (`1,53 / 2,43 / 3,40×`) | `-10,0 / -5,2 bp` (`0,0 %`) | `-1,67 %` (`PF 0,753`) → `-1,72 %` → **`-1,96 %`** (`PF 0,716`, `-199,2R`) → **`-1,84 %`** (`PF 0,731`, `-181,7R`) |
| **`K13-C`** | `14,95 % / 21,22 %` (`18,69 % / 26,53 %`) | `\$23,41` (`2,18 %` Drops) / `\$18,73` (`2,31 %`) | **`+5d`** | `6,05 / 12,22 / 22,31 %` (`0,82 / 1,71 / 3,17×`) | `8,34 / 13,31 / 19,05 %` (`1,10 / 1,75 / 2,40×`) | `-5,5 / -1,1 bp` (`0,0 %`) | `-1,61 %` (`PF 0,701`) → `-1,62 %` → **`-1,86 %`** (`PF 0,663`, `-152,2R`) → **`-1,74 %`** (`PF 0,681`, `-139,3R`) |
| **`K13-C`** | — | — | **`+10d`** | `7,84 / 17,32 / 29,63 %` (`1,06 / 2,24 / 4,36×`) | `11,63 / 19,11 / 25,70 %` (`1,60 / 2,48 / 3,27×`) | `-10,0 / -2,5 bp` (`0,0 %`) | `-2,66 %` (`PF 0,642`) → `-2,69 %` → **`-2,93 %`** (`PF 0,614`, `-253,5R`) → **`-2,81 %`** (`PF 0,626`, `-240,7R`) |

> **Wichtiger Schicht-2-Befund zu `K13-C` Funding:** Entgegen der Hypothese „neutraler/positiver Carry“ zahlen Longs auch bei `prem_7d < 0 bp` im Median **`-5,5 bp` (`+5d`) bzw. `-10,0 bp` (`+10d`)**, weil Bybits `+1,0 bp/8h`-Interest-Rate-Clamp kleine Basis-Discounts (`-5..0 bp`) auf `+1,0 bp/8h` festklemmt.
> **Urteil Block A:** Beide Kandidaten (`K13-B` und `K13-C`) sind klar **`DEAD_SIGNAL`** (scheitern bereits bei `0 bps` Brutto und gegen naive Preis-Baselines — kein Wrapper-/Fee-Problem).

---

### 1.2 Block B: Makro-Trend-Check `K13-A` (`MAJORS_1D_DONCHIAN_TREND` auf `BTCUSDT` & `ETHUSDT`, NUR Era 2)

> **Referenz-Setup (A2):** Wrapper 1 (`1x` Spot auf Bybit) und der permanente `Buy-&-Hold`-Benchmark nutzen exakt **`30 %` Equity (`15 % BTC + 15 % ETH`)** — direkt vergleichbar mit Wave-2 `BH30`. Alle gekoppelten Era-2-Läufe skalieren die kanonischen `v8.0-LEAN` Era-2-Trades konsistent ab `\$2.000` (bzw. `\$700`) via `port_r * open_eq * 0,5 %` (`Baseline C1 \$2k: +51,84 %, SR 1,463, MaxDD 11,41 %, MaxUW 189d, G5 0,18 %`).

#### Direkter 3-Wege-Wrapper-Vergleich vs. `v8.0-LEAN` pur & `30 %` Buy-&-Hold (Era 2: `2024-12-01..2026-11-30`)

| Konfiguration (Era 2 `\$2.000` / `\$700`) | Trades (`T/y`) | Avg Hold | SA Ret `%` (`Net-R` / `exTop2`) | SA `PF` | Funding / Fee (`R`) | Coupled Ret `%` | Coupled **`SR`** (`ΔSR`) | Coupled **`MaxDD`** | Coupled **`MaxUW`** | **`G5`** (`DD>=25%`) | `corr_All` / **`corr_DD5`** | `INV_03` Overlap / UTA-Blocks / `\$700`-Drops |
| :--- | :---: | :---: | ---: | :---: | :---: | ---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`v8.0-LEAN` pur** (`C1`, `\$2k` & `\$700`) | — | — | — | — | — | `+51,84 %` | **`1,463`** (`ref`) | **`11,41 %`** | `189d` | `0,18 %` | — | `0` UTA-Blocks (`minFree 89,9 %`) |
| **`v8.0-LEAN` pur** (`C2`, `\$2k`) | — | — | — | — | — | `+34,92 %` | `1,071` (`ref`) | `13,65 %` | `232d` | `0,76 %` | — | `0` UTA-Blocks |
| **`v8.0 + BH30` (`15/15 BTC/ETH`)** (`C1`) | `2` (`1,0/y`) | `730d` | **`-14,01 %`** (`-28,02R` / —) | `0,000` | `0 / -0,07R` | `+36,42 %` | **`0,947`** (`-0,516`) | `12,68 %` | `186d` | `1,65 %` | `-0,105` / `-0,107` | `0 %` `INV_03` / `0` UTA-Blocks (`minFree 64,0 %`) |
| **`v8.0 + BH30` (`15/15 BTC/ETH`)** (`C2`) | `2` (`1,0/y`) | `730d` | `-14,04 %` (`-28,07R` / —) | `0,000` | `0 / -0,12R` | `+19,06 %` | `0,570` (`-0,501`) | `13,80 %` | `413d` | `4,72 %` | — | `0` UTA-Blocks (`minFree 62,2 %`) |
| **W1 Spot `30 %` `NO_SL`** (`C1`, `\$2k`) | `14` (`7,0/y`) | `42,9d` | `+0,48 %` (`+1,93R` / `-16,30R`) | `1,084` | `0 / -1,02R` | `+52,53 %` | `1,350` (`-0,113`) | **`9,62 %`** | **`166d`** | `0,65 %` | `-0,079` / **`-0,065`** | `0 %` `INV_03` / **`0` UTA** (`55,2 %`) / `0` Drops |
| **W1 Spot `30 %` `WITH_SL` (`2,5×ATR20`)** (`C1`, `\$2k`) | `15` (`7,5/y`) | `29,9d` | **`+1,57 %`** (`+3,91R` / `-14,32R`) | **`1,186`** | `0 / -1,09R` | **`+53,95 %`** | `1,405` (`-0,058`) | **`8,97 %`** | **`161d`** | `0,57 %` | `-0,089` / **`-0,075`** | `0 %` `INV_03` / **`0` UTA** (`57,2 %`) / `0` Drops (`6` SL-Exits) |
| **W1 Spot `30 %` `WITH_SL`** (`C1`, `\$700`) | `15` (`7,5/y`) | `29,9d` | `+1,55 %` (`+3,88R` / `-14,35R`) | `1,185` | `0 / -1,09R` | `+53,96 %` | `1,405` (`-0,058`) | **`8,97 %`** | **`161d`** | `0,56 %` | `-0,089` / `-0,075` | **`0` UTA** (`minFree 57,2 %`, `\$451,79`) / `0` Spot-Drops |
| **W1 Spot `30 %` `WITH_SL`** (`C2`, `\$2k`) | `15` (`7,5/y`) | `29,9d` | `+1,20 %` (`+3,20R` / —) | `1,152` | `0 / -1,81R` | `+36,33 %` | `1,032` (`-0,039`) | **`11,51 %`** | `276d` | `1,99 %` | — | **`0` UTA** (`minFree 56,8 %`) |
| **W1 Spot `30 %` `NO_SL`** (`C2`, `\$2k`) | `14` (`7,0/y`) | `42,9d` | `+0,14 %` (`+1,25R` / `-16,87R`) | `1,053` | `0 / -1,70R` | `+34,87 %` | `0,982` (`-0,089`) | `11,88 %` | **`173d`** | `2,22 %` | — | **`0` UTA** (`minFree 54,8 %`) |
| **W2 Perp `0,5 %` Risk `WITH_SL`** (`HL 6 bp`) | `15` (`7,5/y`) | `29,9d` | **`-0,16 %`** (`-0,26R` / `-3,97R`) | `0,958` | **`-0,64R`** / `-0,08R` | `+51,69 %` | `1,465` (`+0,002`) | `10,19 %` | `174d` | `0,14 %` | `-0,098` / `-0,076` | **`53,3 %` `INV_03`** (`8` Base-Koll.) / **`66,7 %` `\$700`-Drops** (Med-Not `4,28 %`) |
| **W3 Perp `1,0 %` Cap `15 %` `WITH_SL`** (`HL 6 bp`) | `15` (`7,5/y`) | `29,9d` | `+0,16 %` (`+0,58R` / `-8,36R`) | `1,044` | **`-1,40R`** / `-0,17R` | `+52,29 %` | `1,450` (`-0,013`) | `9,19 %` | `166d` | `0,27 %` | `-0,095` / `-0,078` | **`53,3 %` `INV_03`** / **`33,3 %` `\$700`-Drops** (Med-Not `9,45 %`) |
| **W3 Perp `1,0 %` Cap `20 %` `WITH_SL`** (`HL 6 bp`) | `15` (`7,5/y`) | `29,9d` | `-0,11 %` (`+0,02R` / `-8,91R`) | `1,001` | **`-1,49R`** / `-0,19R` | `+51,87 %` | `1,439` (`-0,024`) | `9,19 %` | `166d` | `0,31 %` | `-0,096` / `-0,070` | **`53,3 %` `INV_03`** / **`20,0 %` `\$700`-Drops** (Med-Not `9,47 %`) |
| **W3 Perp Fix `15 %` `NO_SL`** (`HL 6 bp`) | `14` (`7,0/y`) | `42,9d` | `+1,20 %` (`+3,15R` / `-13,77R`) | `1,161` | **`-2,70R`** / `-0,22R` | `+53,94 %` | `1,390` (`-0,073`) | `9,59 %` | `166d` | `0,59 %` | `-0,077` / `-0,067` | **`78,6 %` `INV_03`** (`11` Base-Koll.) / `28,6 %` `\$700`-Drops |

#### Schicht-1-Plateau-/Monotonie-Diagnostik (`K13-A` Wrapper 1 Spot `30 %`, `C1`, `\$2.000`, kein Best-Pick!)

| Donchian `(Entry / Exit)` | `NO_SL`: `n` / SA Ret (`Net-R`, `exTop2`) | `NO_SL`: Coupled `SR` / `DD` / `UW` | `WITH_SL (2,5×ATR20)`: `n` / SA Ret (`Net-R`, `exTop2`) | `WITH_SL`: Coupled `SR` / `DD` / `UW` (`G5`) | `corr_DD5` |
| :---: | :---: | :---: | :---: | :---: | :---: |
| **`30 / 15`** | `19` / `-5,45 %` (`-10,02R`, `-25,17R`) | `1,186` / `10,27 %` / `165d` | `19` / `-2,30 %` (`-3,61R`, `-18,75R`) | `1,297` / `9,80 %` / `164d` (`1,24 %`) | `-0,050` |
| **`40 / 20`** *(Baseline)* | `14` / `+0,48 %` (`+1,93R`, `-16,30R`) | `1,350` / `9,62 %` / `166d` | `15` / **`+1,57 %`** (`+3,91R`, `-14,32R`) | `1,405` / **`8,97 %`** / `161d` (`0,57 %`) | `-0,075` |
| **`50 / 25`** | `10` / `+0,78 %` (`+2,40R`, `-14,33R`) | `1,353` / `9,38 %` / `163d` | `10` / **`+4,01 %`** (`+8,42R`, `-8,33R`) | **`1,463`** / **`8,34 %`** / `160d` (`0,54 %`) | `-0,088` |
| **`60 / 30`** | `10` / `-0,67 %` (`-0,50R`, `-17,22R`) | `1,311` / `10,20 %` / `166d` | `10` / **`+3,07 %`** (`+6,58R`, `-10,16R`) | `1,439` / **`8,64 %`** / `161d` (`0,54 %`) | `-0,090` |

**Kernbefunde Block B (`K13-A`):**
1. **Überraschung bei `WITH_SL` vs. `NO_SL`:** Anders als befürchtet erzeugte der Katastrophen-SL (`2,5 * ATR_1D(20)`) keinen Typ-II-Schaden — im Gegenteil: Er schnitt `6` falsche BTC/ETH-Top-Breakouts (`2024-12-17`, `2025-08-14`, `2025-10-02`, `2026-01-14`, `2026-03-17`, `2026-09-22`) früh ab, ohne die 2 großen ETH-Trends (`2025-07-11..09-23` `+42,2 % / +12,58R` und `2026-07-15..10-30` `+19,1 % / +5,65R`) auszustoppen, und verbesserte **alle 4** Donchian-Paare (`30/15` bis `60/30`)!
2. **Wrapper-Sieger eindeutig `Wrapper 1` (`1x` Spot):** Perp-Wrapper 2 und 3 versagen an der Realität: Wrapper 2 hat nur `4,28 %` Med-Notional und **`66,7 %` `\$700`-Lot-Drops** (`0,001 BTC` Min-Qty); Wrapper 3 zahlt bis zu **`-2,70R` Funding-Drag** und erzeugt **`53–79 %` `INV_03`-Kollisionen** mit `v8.0-LEAN`. Spot (`Wrapper 1`) eliminiert alle 3 Probleme (`0 bp` Funding, `0 %` `INV_03`, `0` UTA-Blocks, `0` Lot-Drops bei `\$700`).
3. **Ehrliche Einordnung für Gate 0:** Dass ein `LONG`-only Makro-Trendfolger in einem **`-37,8 % BTC / -55,3 % ETH`-Bärenmarkt** leicht positiv bleibt (`+1,57 %` vs. `-14,01 %` `BH30`), `v8.0-LEAN`s `MaxDD` um **`-2,44 pp`** (`11,41 % → 8,97 %`) und `MaxUW` um **`-28d`** (`189d → 161d`) senkt und in `3/4` Plateau-Paaren positiv bleibt, belegt intakte Physik. **Aber:** Auf Era 2 allein sinkt der gekoppelte Sharpe leicht (`1,463 → 1,405`), `n = 15` bleibt klein (`exTop2 = -14,32R` — typisch für konvexe Trendfolger im Bärenmarkt), und Live-Betrieb erfordert einen **neuen Bybit-Spot-Adapter**. Daher: **`PROMOTE_TO_K13` nur bedingt** (einziger Kandidat, der ein `K = 13`-Lockbox-Unseal auf den Bullenmärkten Era 1 & Era 0 überhaupt verdient — sofern die Spot-Architektur gewollt ist).

---

## 2. Block C — Anti-False-Negative-Nachprüfung (`H-S3-2` & `H-S3-3`, NUR Era 2)

### 2.1 `H-S3-2` (Leverage-Washout Snapback) — `15m`-Kurzhorizonte & Hyperliquid-Fee-Check

Ausgeführt auf den exakten kanonischen Wave-1-`H-S3-2`-Signalen (`n = 88` gesamt, `n = 76` nach `12h`-Per-Symbol-Deduplizierung) auf echten `15m`-Kerzen (`bybit_micro_pit48m_15m.sqlite`):

| Horizont (`DEDUP 12h`, `n = 76`) | `0 bp` Gross Mean (Med / `%Pos`) | `0 bp` `PF` | **`0 bp` `exTop3` Mean** (`PF`) | `Bybit 24 bp` Mean (`PF` / `exTop3`) | **`HL 12 bp` Mean (`PF` / `exTop3`)** | **`HL 6 bp` Mean (`PF` / `exTop3`)** | `MFE` / `MAE` Med |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`+2h`** | `+0,265 %` (`+0,064 %` / `51,3 %`) | `1,520` | — | `+0,025 %` (`1,040`) | `+0,145 %` (`1,255`) | `+0,205 %` (`1,380`) | `0,69 %` / `0,97 %` |
| **`+4h`** | `+0,205 %` (`-0,060 %` / `48,7 %`) | `1,256` | — | `-0,027 %` (`0,971`) | `+0,093 %` (`1,107`) | `+0,153 %` (`1,184`) | `1,17 %` / `1,19 %` |
| **`+6h`** | `+0,288 %` (`+0,124 %` / `52,6 %`) | `1,311` | **`-0,191 %`** (`0,800`) | `+0,055 %` (`1,053` / `-0,431 %`) | `+0,175 %` (`1,179` / **`-0,311 %`**) | `+0,235 %` (`1,248` / **`-0,251 %`**) | `1,66 %` / `1,22 %` |
| **`+12h`** | `+0,584 %` (**`-0,066 %`** / `47,4 %`) | `1,488` | **`-0,001 %`** (`1,000`) | `+0,353 %` (`1,267` / `-0,241 %`) | `+0,473 %` (`1,377` / **`-0,121 %`**) | `+0,533 %` (`1,437` / **`-0,061 %`**) | `2,35 %` / `1,83 %` |
| **`+24h`** | `+0,071 %` (`-0,347 %` / `40,8 %`) | `1,039` | — | `-0,153 %` (`0,922`) | `-0,033 %` (`0,983`) | `+0,028 %` (`1,015`) | `2,83 %` / `3,18 %` |

**Quantil-Monotonie (`0 bps` Gross, Era 2):**
- **Interne Washout-Score-Quartile (`n = 22` je Quartil):** `Q1` (`+6h +1,32 %`, `+12h +0,95 %`) → `Q2` (`+6h +1,03 %`, `+12h +0,58 %`) → **`Q3` (`+6h -0,44 %`, `+12h -0,26 %`)** → `Q4` (`+6h -0,41 %`, `+12h +1,05 %`, med `+1,45 %`) — **nicht monoton**!
- **Breiter OI-Drop (bei Basis `<= -5 bp`):** Nur der Extrem-Tail `oi < -12 %` (`n = 16`) springt stark (`+12h +1,98 %`, med `+1,83 %`); `-12..-8 %` (`n = 72`) liegt bei `+12h +0,27 %` (med `-0,11 %`), `-8..-4 %` (`n = 236`) bei `-0,06 %`.
- **Breite Basis-Dislokation (bei `oi <= -8 %`):** Extreme Basis `< -15 bp` (`n = 2`: `-2,80 %`) und `-15..-10 bp` (`n = 2`: `-2,53 %`) verlieren; nur `-10..-5 bp` (`n = 84`: `+0,73 %`, med `-0,02 %`) liegt leicht drüber — **nicht monoton**.
- **Entscheidendes `exTop3`-Urteil:** Der scheinbare `+12h`-Bounce (`+0,58 %`) basiert zu `100 %` auf 3 Flash-Crash-Ausreißern (`+18,56 %`, `+16,00 %`, `+10,53 %`). Ohne diese 3 Events ist der Rest-Edge selbst bei **`0 bp` tot (`-0,001 %`, `PF 1,000`)** und auf **Hyperliquid (`6–12 bp`) klar negativ (`-0,061 %` bis `-0,121 %`, `PF 0,908–0,952`)**!
- **Verdict `H-S3-2`:** **Endgültig `DEAD_SIGNAL`** *(NICHT als `PARK_HYPERLIQUID_ONLY` parken — auch Hyperliquid-Fees retten die fehlende Median-/Breiten-Physik nicht).*

### 2.2 `H-S3-3` (Same-Coin Cash-&-Carry: `1x` Spot Long + `1x` Perp Short) — Trockene Gate-0-Machbarkeit

Ausgeführt auf `funding_rates_pit_symbols_48m.csv.gz` (streng Era 2, `in_pit40 == 1`, `M-15 > 120m`, kausaler Entry ohne Einrechnung des Trigger-Settlements, **`27,5 bp`** Spot+Perp-RT-Fees, **`2×` Kapitalbindung** `notional = allocated_capital / 2`):

| Trigger-Modus (`27,5 bp` RT) | Episoden (`Tage >= 1`) | Med-Dauer | Med Brutto / Netto (`%Pos`) | `1-Slot` Ann. auf gebundenes Carry-Kapital | Bei `30 %` Konto-Allok. (`%/y` / `R/y`) | Bei `50 %` Konto-Allok. (`%/y` / `R/y`) | Real `\$/Jahr` (`@50 %` Eq) **`\$700`** / **`\$2.000`** | `2-Slot` / `3-Slot` (`@50 %` Eq `R/y`) |
| :--- | :---: | :---: | :---: | ---: | :---: | :---: | :---: | :---: |
| **`AVG_3D >= 3 bp`, Exit `< 1 bp`** | `54` (`15d`) | `17,84d` | `+148,2 / +120,7 bp` (`88,9 %`) | **`+5,38 %/y`** | `+1,61 %` (`3,23R`) | **`+2,69 %`** (`5,38R`) | **`\$18,84`** / **`\$53,82`** | `3,70R` / `3,33R` |
| **`AVG_3D >= 3 bp`, Exit `< 0 bp`** | `52` (`15d`) | `19,50d` | `+152,9 / +125,4 bp` (`90,4 %`) | `+5,48 %/y` | `+1,65 %` (`3,29R`) | `+2,74 %` (`5,48R`) | `\$19,19` / `\$54,84` | `3,76R` / `3,39R` |
| **`AVG_3D >= 5 bp`, Exit `< 1 bp`** | `42` (`12d`) | `14,84d` | `+97,9 / +70,4 bp` (`97,6 %`) | `+4,80 %/y` | `+1,44 %` (`2,88R`) | `+2,40 %` (`4,80R`) | `\$16,81` / `\$48,02` | `3,21R` / `2,79R` |
| **`SINGLE_8H >= 3 bp`, Exit `< 0 bp`** | `73` (`23d`) | `18,67d` | `+138,7 / +111,2 bp` (`86,3 %`) | `+7,03 %/y` | `+2,11 %` (`4,21R`) | `+3,51 %` (`7,02R`) | `\$24,59` / `\$70,25` | `4,90R` / `4,04R` |
| **`SINGLE_8H >= 5 bp`, Exit `< 1 bp`** | `60` (`17d`) | `16,16d` | `+127,5 / +100,0 bp` (`90,0 %`) | `+5,58 %/y` | `+1,67 %` (`3,35R`) | `+2,79 %` (`5,57R`) | `\$19,51` / `\$55,75` | `3,96R` / `3,48R` |

- **UTA-Free-Margin-Realität (`\$700` & `\$2.000`):** Die 5 produktiven `v8.0-LEAN`-Perp-Slots belegen auf Era 2 maximal **`10,1 %`** Equity als Isolated-Margin (`minFree = 89,9 %`), sodass `50 %` Allokation (`25 %` Spot + `25 %` Perp-Margin = `39,9 %` verbleibender UTA-Puffer) technisch gerade noch blockfrei wäre — aber bei `\$700` entspricht `25 %` Notional (`\$175/Leg` bei 1 Slot, `\$87/Leg` bei 2 Slots) nur einem Mini-Carry von **`\$17–\$25 pro Jahr`** (bei `\$2.000`: `\$48–\$70/Jahr`). Mehrere parallele Slots senken den Ertrag sogar noch weiter, da Spikes in Era 2 selten gleichzeitig auftreten (`12–23` Signal-Tage in 2 Jahren!).
- **Verdict `H-S3-3`:** **Klarer binärer `NO-GO`** — die `2×` Kapitalbindung macht Same-Coin Cash-&-Carry auf Kleinkapital (`\$700–\$2.000`) gegenüber `v8.0-LEAN` (`+52 %` / `+89R` in Era 2) ökonomisch völlig bedeutungslos und rechtfertigt niemals einen neuen Spot+Perp-Delta-Neutral-Stack.

---

## 3. Block D — Reine `v8.0-LEAN`-System-Diagnosen (`0` neues `K`)

### 3.1 Block D1: `E1` `GUARD-2` Funding-Veto (`2 bp`) im Bull-Regime (NUR Era 2)

> **Präzision aus [`src/server/execution/safetyKernel.ts`](../../src/server/execution/safetyKernel.ts#L559-L618):** `evaluateAdverseFundingVeto` normalisiert auf `8h`-Äquivalent und zieht die Bybit-Baseline `1,0 bp` ab (`adverseFundingBps = fundingRate8hBps - 1,0 bp` für `LONG`); das `2,0 bp`-Veto greift also exakt ab `>= +3,0 bp` 8h-Funding. Zur vollen Transparenz werden beide Skalen (`adverseFundingBps` und rohes `8h`-Funding) ausgewiesen.

| Bull-`E1`-LONG-Kohorte (`all40 > 0,55`, `M-15` clean, Era 2) | `n` (`%`) | `+12h` Mean (Med / `%Pos`) | `+24h` Mean (Med / `%Pos`) | **`+72h` Mean (Med / `%Pos`)** | `72h` Funding |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Durchgelassen (`adverse < 2,0 bp`, d. h. raw `< 3,0 bp`)** | **`252`** (`96,6 %`) | **`+0,38 %`** (`-0,22 %` / `46,8 %`) | **`+1,05 %`** (`+0,01 %` / `50,0 %`) | **`+1,08 %`** (`+0,44 %` / `53,2 %`) | `-6,5 bp` |
| **Blockiert durch `GUARD-2` GESAMT (`adverse >= 2,0 bp`)** | **`9`** (`3,4 %`) | **`-0,39 %`** (`-0,57 %` / `33,3 %`) | **`-0,87 %`** (`+0,78 %` / `66,7 %`) | **`-4,36 %`** (`-3,02 %` / `33,3 %`) | `-24,2 bp` |
| ↳ davon **`adverse 2..4 bp`** (raw `3..5 bp`) | `4` (`1,5 %`) | `-1,16 %` (`-1,36 %` / `25,0 %`) | `-0,64 %` (`+1,64 %` / `75,0 %`) | `+0,61 %` (`-0,81 %` / `50,0 %`) | `-19,8 bp` |
| ↳ davon **`adverse > 4 bp`** (raw `> 5 bp`) | `5` (`1,9 %`) | `+0,22 %` (`-0,57 %` / `40,0 %`) | `-1,06 %` (`+0,76 %` / `60,0 %`) | **`-8,33 %`** (`-5,12 %` / `20,0 %`) | `-27,7 bp` |
| *Zum Vergleich nach rohem `8h`-Funding: `<= 2 bp` / `2..4 bp` / `> 4 bp`* | `246` / `10` / `5` | `+0,42 %` / `-1,20 %` / `+0,22 %` | `+1,10 %` / `-0,80 %` / `-1,06 %` | **`+1,23 %`** / **`-2,70 %`** / **`-8,33 %`** | `-6,3` / `-20,8` / `-27,7 bp` |

*Die 9 blockierten Bull-`E1`-LONG-Signale:* `ENAUSDT (2025-07-21)`, `FARTCOINUSDT (2025-07-22, 2025-09-09, 2025-09-18, 2026-09-22)`, `HYPEUSDT (2025-07-12)`, `RIVERUSDT (2026-05-14 ×2)`, `ZECUSDT (2026-08-22)` — ausnahmslos überhitzte Momentum-/Meme-Spitzen (`0` Signale durch `M-15` blockiert).

**Produktiver Era-2-Full-Stack-Replay (`\$2.000`, `C1_VIP0_BASE`, `0` Oracle-Violations):**

| Diagnose-Variante (`runFullStackReplay` Era 2) | Endkapital | Return `%` | Total `True-R` (`ΔR`) | `E1` Trades (`True-R`) | `E1` Bull-LONG (`True-R`) | `E1` SHORT (`True-R`) | `S4B` (`True-R`) | `MaxDD` |
| :--- | ---: | ---: | ---: | :---: | :---: | :---: | :---: | :---: |
| **Kanonisch (`e1AdverseFundingVetoBps = 2,0`)** | **`\$3.034,80`** | **`+51,74 %`** | **`+89,30R`** (`ref`) | `224` (`+45,23R`) | `84` (`+29,86R`) | `120` (`+21,05R`) | `330` (`+44,07R`) | **`12,62 %`** |
| **Diagnose (`4,0 bp` — hebt `2..4 bp` auf)** | `\$2.894,17` | `+44,71 %` | `+80,64R` (**`-8,66R`**) | `231` (`+42,32R`) | `84` (`+29,86R`) | `127` (`+18,14R`) | `327` (`+38,32R`) | `12,97 %` |
| **Diagnose (`0,0 bp` — `GUARD-2` aus, `M-15` an)** | `\$2.843,38` | `+42,17 %` | `+76,92R` (**`-12,38R`**) | `234` (`+38,60R`) | `85` (`+28,88R`) | `129` (`+15,40R`) | `327` (`+38,32R`) | `12,98 %` |

- **Diagnose-Fazit D1:** `GUARD-2` (`2,0 bp`) hungert `E1` im Bullenmarkt **nicht** aus (`96,6 %` passieren!), sondern schützt das System hocheffektiv vor überhitzten Meme-Spikes (`-4,36 %` / `-8,33 %` auf `+72h`) sowie Short-Squeezes (`-8,66R` bis `-12,38R` Verlust bei Lockerung). **Keinerlei Regeländerung vornehmen!**

---

### 3.2 Block D2: Kapital- & Risiko-Headroom-Kurve (`0,50 %`–`0,75 %`, `0` neue Strategie-Parameter)

Trockene Skalierung der kanonischen `v8.0-LEAN`-Full-Stack-Trades (`v80_lean_trades_48m_c1.csv` & `v80_lean_daily_returns_48m_c2.csv`) bei unverändertem `25 %` DD-Kill-Switch und beiden `SAFE-04`-Interpretationen (`ABS_4R = -4,0R` absolut in Trade-R vs. `FIX_2PCT = -2,0 %` Equity):

| Risk / Trade | Era 2 `C1 \$2k` (`ABS_4R`: Eq / DD / `G5` / UW) | Era 2 `C1 \$700` (Eq / Lot-Drops / `G5`) | **48M `C1 \$2k`** (`ABS_4R`: Eq / DD / **`G5`**) | **48M `C1 \$2k`** (`FIX_2PCT`: Eq / `G5` / `Rej24h`) | **48M `C1 \$700`** (Eq / Lot-Drops / **`G5`**) | **48M `C2 \$2k`** (Eq / DD / **`G5`** / KS) |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`0,50 %`** *(Baseline)* | `\$3.034` / `11,41 %` / `0,18 %` / `189d` | `\$1.067` / `0,18 %` (`1`) / `0,18 %` | `\$3.921` / `12,08 %` / **`0,64 %`** | `\$3.921` / `0,64 %` / `0` | `\$1.379` / `0,09 %` (`1`) / **`0,63 %`** | `\$2.982` / `13,65 %` / **`2,51 %`** / `Nein` |
| **`0,60 %`** *(+20 %)* | `\$3.277` / `13,55 %` / `0,81 %` / `189d` | `\$1.153` / `0,18 %` (`1`) / `0,81 %` | **`\$4.427`** / `14,33 %` / **`2,56 %`** | `\$4.482` / `2,48 %` / `2` | **`\$1.558`** / `0,09 %` (`1`) / **`2,51 %`** | `\$3.195` / `16,18 %` / **`7,00 %`** *(>5%)* / `Nein` |
| **`0,65 %`** *(+30 %)* | `\$3.402` / `14,61 %` / `1,69 %` / `189d` | `\$1.198` / `0,18 %` (`1`) / `1,68 %` | `\$4.697` / `15,43 %` / **`4,18 %`** | `\$4.745` / `4,08 %` / `7` | `\$1.644` / **`0,00 %`** (`0`) / **`4,18 %`** | `\$3.302` / `17,42 %` / **`10,35 %`** / `Nein` |
| **`0,75 %`** *(+50 %)* | `\$3.663` / `16,69 %` / `3,93 %` / `189d` | `\$1.291` / `0,18 %` (`1`) / `3,93 %` | `\$5.271` / `17,60 %` / **`8,55 %`** *(FAIL)* | `\$5.363` / `7,94 %` / `13` | `\$1.845` / **`0,00 %`** (`0`) / **`8,55 %`** | `\$3.520` / `19,85 %` / **`18,03 %`** / `Nein` |

- **Diagnose-Fazit D2:**
  1. **`0,50 %` klebt unter `C1` NICHT am `G5`-Limit** (`0,64 %` vs. `5,0 %`-Grenze) und hält selbst im `C2`-Stress (`2,51 %`) einen `2×`-Puffer.
  2. **`0,60 %` Risk/Trade** ist der **einzige legale `0-DoF`-Headroom-Korridor** unter `C1` (`48M G5 = 2,56 % < 5 %`, `+\$507` auf `\$2k` / `+\$180` auf `\$700`, `MaxDD 14,33 %`), überschreitet aber unter `C2`-Stress bereits die `5 %`-Marke (`7,00 %`). Ab `0,65 %` klebt `C1` an der Grenze (`4,18 %`) und `C2` springt auf `10,35 %`; **`0,75 %` bricht `G5` bereits unter `C1` (`8,55 %`)**!
  3. **`\$700`-Lot-Drops** fallen auf nahezu `0 %` (`0,09 %` bei `0,50–0,60 %`, `0,00 %` ab `0,65 %`).
  4. **Praxis-Regel:** Starte live zwingend bei **`0,50 %`** (volle `C2`-Resilienz). Erst wenn `60–90` Tage echte Live-Execution-Telemetrie belegen, dass reale Kosten `<= C1` liegen, wäre ein `0-DoF`-Schritt auf **`0,55–0,60 %`** (mit festem `-2,0 %` Equity-24h-Cap) sauberer als jeder verlustreiche Sleeve 3.

---

### 3.3 Block D3: Markt-Anatomie der 2 Era-2-Dürren (streng kausal)

Kausale Tages-Zerlegung (auf geschlossenen `1D`-Kerzen `<= D 00:00 UTC`, `Era-2 btc_rv_7d P33,3 = 33,41 %`) in drei sich gegenseitig ausschließende, `100 %` abdeckende Marktphasen:
- **(a) Klarer Aufwärtstrend:** `BTC > EMA50` UND `btc_ret_20d > 0 %` *(zusätzlich ausgewiesen: `BTC & ETH` gleichzeitig)*,
- **(b) Low-Vol-Seitwärts-Chop:** nicht (a) UND `btc_rv_7d <= 33,41 %` *(zusätzlich kausales Expanding-`P33`)*,
- **(c) Bear-Reversal-Peitschen:** alle übrigen Tage (Abwärtstrend / High-Vol-Reversals).

| Fenster (Era 2) | Tage | BTC Ret | ETH Ret | `EMA50`-Flips | **(a) Klarer Uptrend** (`BTC+ETH` beide) | **(b) Low-Vol-Chop** (`kaus. P33`) | **(c) Bear / Peitschen** | Breadth-Mix (`BULL / NEUT / BEAR`) |
| :--- | :---: | ---: | ---: | :---: | :---: | :---: | :---: | :---: |
| **Dürre 1 (Exakter UW `2025-02-06..08-14`)** | `190d` | **`+27,73 %`** | **`+70,37 %`** | `7` | **`45,3 %`** (`30,0 %`) | `18,9 %` (`32,1 %`) | `35,8 %` | `46,3 % / 7,9 % / 45,8 %` |
| **Dürre 2 (Exakter UW `2026-06-27..11-12`)** | `139d` | **`+23,15 %`** | **`+30,26 %`** | `12` | **`38,8 %`** (`36,0 %`) | **`32,4 %`** (`35,3 %`) | `28,8 %` | `32,4 % / 11,5 % / 56,1 %` |
| *Dürre 1 (Monatsgrenzen `2025-02..08`)* | `212d` | `+6,25 %` | `+32,53 %` | `13` | `43,4 %` (`28,3 %`) | `20,3 %` (`32,1 %`) | `36,3 %` | `42,5 % / 8,5 % / 49,1 %` |
| *Dürre 2 (Monatsgrenzen `2026-06..11`)* | `183d` | `-18,56 %` | `-17,49 %` | `12` | `29,5 %` (`27,3 %`) | `25,7 %` (`27,9 %`) | `44,8 %` | `25,1 % / 8,7 % / 66,1 %` |
| **Gesamte Era 2 (`2024-12..2026-11`)** | `730d` | **`-37,84 %`** | **`-55,33 %`** | `45` | `35,5 %` (`24,8 %`) | `17,5 %` (`23,6 %`) | `47,0 %` | `28,2 % / 8,5 % / 63,3 %` |

- **Diagnose-Fazit D3:**
  - Während der **exakten Underwater-Spells** von `v8.0-LEAN` liefen tatsächlich beide Male starke Majors-Erholungsrallyes (**BTC `+23–28 %`**, **ETH `+30–70 %`**), was `S4B`-Shorts abschnitt — **`39–45 %`** dieser Dürretage waren klare Aufwärtstrends.
  - Genau deshalb reduzierte **`K13-A` Wrapper 1** `MaxDD` um `-2,44 pp` (`11,41 % → 8,97 %`) und `MaxUW` um `-28d` (`189d → 161d`)!
  - Gleichzeitig waren **`55–61 %`** beider Dürren jedoch **Low-Vol-Chop (`19–32 %`) und richtungslose Reversal-Peitschen (`29–36 %`, `7–12` EMA50-Kreuzungen)** — das erklärt objektiv, warum kein kurzfristiger Alt-Breakout (`H-S3-1`), kein Breadth-Switcher (`H-S3-4`) und kein 4h-Pullback (`H-S3-5`) diese Dürren sauber schließen konnte.

---

## 4. Synthese & Konkrete Empfehlung (Nächster Schritt)

### Endgültig geschlossen (kein `K = 13`, nicht wieder öffnen)
1. **`K13-B` (`RETAIL_CROWDING_1D`)** → **`DEAD_SIGNAL`** (anti-monoton, `-1,44 %..-2,83 %` bei `0 bps`).
2. **`K13-C` (`SPOT_LED_BASIS_DISCOUNT_1D`)** → **`DEAD_SIGNAL`** (`-1,61 %..-2,66 %` bei `0 bps`, Funding negativ).
3. **`K13-A` Perp Wrapper 2 & 3** → **`PARK_FRICTION_OR_WRAPPER`** (`67 %`/`33 %` `\$700`-Lot-Drops, `53–79 %` `INV_03`-Kollision, `-1,4R..-2,7R` Funding-Drag).
4. **`H-S3-2` (Leverage-Washout)** → **Endgültig `DEAD_SIGNAL`** (`exTop3 <= 0` selbst bei `0 bp` & Hyperliquid `6–12 bp`, Median negativ, nicht monoton).
5. **`H-S3-3` (Same-Coin Cash-&-Carry)** → **Endgültig `NO-GO`** (`\$17–\$19/Jahr` auf `\$700` durch `2×` Kapitalbindung).
6. **`E1` `GUARD-2` Lockerung** → **Verworfen** (`2,0 bp` schützt hocheffektiv, Lockerung verliert `-8,7R` bis `-12,4R`).

### Die zwei einzig verbliebenen strategischen Optionen

| Option | Beschreibung | Pro | Kontra | Lockbox-/`K`-Verbrauch |
| :--- | :--- | :--- | :--- | :---: |
| **Option A (Einziger verdienter `K = 13`-Test):** **`K13-A` Wrapper 1 (`1x` Bybit Spot `30 %` = `15 % BTC + 15 % ETH`, Donchian `40/20` + `2,5×ATR20` SL)** | Eingefrorene 1-Shot-Preregistrierung (`K = 13`) mit Unseal von **Era 1 OOS (2023–2024 Bull)** & **Era 0 (2021 Bull)**, wo `K13-A` seine eigentliche Bull-Rendite ausspielen muss | Einziger Kandidat über 12+ Versuche mit intakter Krisen-Physik (`+15,6 pp` über `BH30` im Bärenmarkt), **`-2,44 pp` MaxDD-Senkung**, `0 bp` Funding, `0 %` `INV_03`, `0` UTA-Blocks bei `\$700` | Erfordert bei `GO` einen **neuen Bybit-Spot-Execution-&-Reconciler-Adapter**; Era-2 `SR`-Lift noch leicht negativ (`-0,058`) | **`K = 12 → 13`** *(entsiegelt Era 1 & Era 0)* |
| **Option B (Pragmatische Empfehlung — sofort operativ):** **`v8.0-LEAN` pur in Demo-Soak / VPS-Preflight** (+ optional später `0-DoF` Risk-Headroom `0,55–0,60 %` erst nach realer `<= C1`-Verifikation) | Keine weitere Sleeve-3-Komplexität; volle Konzentration auf Live-Parität, Execution-Qualität und reale Slippage-Messung des bereits `5/5`-Gate-verifizierten Dual-Sleeve-Kerns | `0` neue Code-Angriffsfläche, `0` neue Parameter, `5/5` Gates über 6 Jahre (`+144R` / `SR 1,17` / `DD 12,6 %` / `G5 0,72 %`), sofort einsatzbereit | Akzeptiert strukturelle Bull-/Chop-Dürren von `4–6` Monaten (deren `55–61 %` Chop-Anteil ohnehin nicht wegzudiversifizieren ist) | **`K = 12` bleibt eingefroren** *(Lockbox geschont)* |

**Empfehlung:**
- **Standard-Pfad (`Option B`):** `v8.0-LEAN` unverändert auf `0,50 %` in den Demo-Soak / VPS-Preflight überführen.
- **Falls ein Bull-Versicherungs-Sleeve ausdrücklich gewünscht und der Bau eines Bybit-Spot-Adapters akzeptiert wird (`Option A`):** Ausschließlich die eine oben eingefrorene Spezifikation **`K13-A` Wrapper 1 (`1x` Spot `15/15 BTC/ETH`, Donchian `40/20` + `2,5×ATR_1D(20)` Catastrophe-SL)** als sauberes `K = 13` auf Era 1 & Era 0 gegen `v8.0-LEAN` pur und `BH30` testen — alle anderen Ideen sind empirisch abgeschlossen.
