# Sleeve-3 Discovery Welle 1 (`K = 8, 9, 10`) — Konsolidierter Entscheidungsbericht

> **Datum:** 2026-12-30  
> **Branch:** `research/sleeve3-wave1-k8-k10` (Basis `origin/main` `ee6427e`, PR #17)  
> **Phase-0 Pre-Registration Spec:** [`2026-12-30-sleeve3-wave1-preregistration.md`](./2026-12-30-sleeve3-wave1-preregistration.md) (`SHA-256: 2747f601045d71c523c2f7e2ada3870541eb7df6d72114641cf2fcd84be42787`)  
> **Governance-Bindung:** **Zero Edits** an produktiver `v8.0-LEAN`-Live-Strategie (`src/server/quant/*`, `src/server/execution/*`), UI, Radar, `scripts/deploy.sh` und `docs/research/trial_register.json` (bleibt unverändert bei **`K = 7`** bis zur gemeinsamen Freigabe; exakte `K = 8..10`-Einträge unten in §8).  
> **Lockbox-Status:** **Era 1 OOS (`2022-12..2024-11`) und Era 0 (`2021–2022`, Referenz `med180`) wurden für KEINE der 3 Hypothesen entsiegelt (`holdout_unlocked: false` für `K = 8, 9, 10`)** — das gesamte 48M-/Era-0-OOS-Budget bleibt zu `100 %` unberührt für Welle 2!

---

## 1. Executive Verdict (`K = 8, 9, 10`)

Alle drei vorregistrierten, orthogonalen Wave-1-Hypothesen scheitern nach harter 1-Shot-Ausführung auf echten **`15m`-Bybit-Kerzen (`bybit_micro_pit48m_15m.sqlite`, `Q2bp`, adverse-first)** bereits in **Phase 1 (Era 2: `2024-12-01 .. 2026-12-01`)** an den vorab eingefrorenen A5-Abbruchkriterien und werden ohne jedes Nach-Tuning sauber als **`FAST-FAIL / NO-GO`** abgeschlossen:

| Trial | Hypothese (Vektor) | Phase-1 Era 2 (`\$2.000`, `C1_VIP0_BASE`, `15m`) | `exTop3` Net-R | `±20 %` Plateau | `\$700` Lot-Drops | Era-2 `SUBORDINATE_5` Lift (`base_rej`) | Era 1 OOS / Era 0 `med180` | **Verdict** |
| :---: | :--- | :--- | ---: | :---: | ---: | :---: | :---: | :---: |
| **`K = 8`** | **`H-S3-1`** Bull RS-Compression Breakout (`LONG`, Vektor C) | `n=21`, **`-17,19R`** (`avg -0,8186R`, `PF 0,109`, `WR 9,5 %`) | **`-18,70R`** | `0 / 8` (`0,0 %`) | `0,0 %` | `-0,315` (`0 / 554 = 0,0 %`) | **VERSIEGELT** *(nicht entsiegelt)* | **`NO-GO (FAST-FAIL)`** |
| **`K = 9`** | **`H-S3-2`** 48M Microstructure Leverage-Washout (`LONG`, Vektor A/B) | `n=62`, **`-0,94R`** (`avg -0,0152R`, `PF 0,971`, `WR 35,5 %`) | **`-12,67R`** | `2 / 8` (`25,0 %`) | `0,0 %` | `-0,299` (`0 / 554 = 0,0 %`) | **VERSIEGELT** *(nicht entsiegelt)* | **`NO-GO (FAST-FAIL)`** |
| **`K = 10`** | **`H-S3-3`** Cross-Sectional Funding-Carry Pair (`Alt-S / Alt-L`, Vektor D) | `n=108` Pairs, `+9,25R` (`avg +0,0857R`, `PF 1,157`), aber Carry/Fee nur **`1,08x`** (`+5,54R / -5,15R`) | **`-7,92R`** | `6 / 6` Net-R, aber **`0 / 6` `exTop3 > 0`** | `0,0 %` *(Alt-BTC: `100 %`!)* | `-0,481` *(True Uncoupled: `+0,013`, MaxDD/UW schlechter)* (`0,0 %`) | **VERSIEGELT** *(nicht entsiegelt)* | **`NO-GO (FAST-FAIL)`** |

### Referenz-Anker (unveränderte kanonische `v8.0-LEAN`-Baselines)
- **48M Full-Stack (`2022-12-01..2026-12-01`, `\$2.000`, `C1_VIP0_BASE`):** `+143,96R` *(Trades-CSV-Summe `+145,83R`)*, `avgPortR +0,1310R`, `PF 1,266`, `SR 1,167`, `HAC-t 2,165`, `MaxDD 12,64 %`, `MaxUW 307d`, `G5 0,72 %`, **`5/5` Gates PASS**.
- **Era-2-Teilstück (`2024-12-01..2026-12-01`, `\$2.000`, `C1_VIP0_BASE`, `n = 554`):** `+91,79R` *(Realization-Day-Summe)*, `SR 1,506`, `HAC-t 2,062`, `MaxDD 11,41 %`, `MaxUW 189d`, `G5 0,13–0,22 %`.
- **Era-0-Pflichtreferenz (`2021-01..2022-11`, `\$2.000`, `C1_VIP0_BASE`):** Produktive **`med180`-Kontrolle `+58,86R` (`SR 1,207`, `MaxDD 9,73 %`, `G5 0,13 %`)** — niemals gegen schwächeres `med90`-Kit (`+31,00R`, `SR 0,644`) benchmarken. *(Da 0/3 Hypothesen Era 2 überlebten, blieb Era 0 vollständig versiegelt.)*

---

## 2. `H-S3-3` (`K = 10`) Gate-0 Trocken-Machbarkeitsaudit (vor `15m`-Simulation)

Ausgeführt via [`scripts/research/run_wave1_gate0_carry.py`](../../scripts/research/run_wave1_gate0_carry.py) streng auf Era 2 (`2024-12-01..2026-12-01`) für beide Pair-Strukturen (`Alt-Short` vs. `Alt-Long` und `Alt-Short` vs. `BTCUSDT-Long`, `M-15` `derived_interval_min > 120`, kausales PIT-40):

| Pair-Struktur (`C1` 4-Leg-RT) | Hold | Entry-Spread-Gate (`3d`-Avg) | Roll-N | Seq-N | Real. Carry | `x C1 Fee` | Net Carry (`C1`) | `PxStd` | `Carry/Vol` | Med MAE | `10 %` SL (4h-Approx) | `\$700` Lot-Drops |
| :--- | :---: | :--- | ---: | ---: | ---: | :---: | ---: | ---: | :---: | ---: | ---: | ---: |
| **`Alt-S vs. BTC-L`** (`36,5 bps`) | `7d` | `ALL` | `724` | `104` | `+23,0 bps` | `0,63x` | `-13,4 bps` | `2.023 bps` | `-0,007` | `6,1 %` | `+32,83R` | **`100,0 %`** |
| **`Alt-S vs. BTC-L`** (`36,5 bps`) | `14d` | `>= 3 bps/8h` | `65` | `12` | `+94,3 bps` | `2,58x` | `+57,8 bps` | `2.066 bps` | `+0,028` | `6,2 %` | `+10,09R` | **`100,0 %`** |
| **`Alt-S vs. BTC-L`** (`36,5 bps`) | `14d` | `>= 5 bps/8h` | `21` | `4` | `+96,5 bps` | `2,64x` | `+60,0 bps` | `2.013 bps` | `+0,030` | `6,2 %` | `+3,90R` | **`100,0 %`** |
| **`Alt-S vs. Alt-L`** (`47,8 bps`) | `7d` | `>= 3 bps/8h` | `504` | `90` | `+81,9 bps` | `1,71x` | `+34,0 bps` | `2.197 bps` | `+0,015` | `8,2 %` | `+11,48R` | `1,1 %` |
| **`Alt-S vs. Alt-L`** (`47,8 bps`) | `14d` | `>= 3 bps/8h` | `497` | `46` | **`+145,6 bps`** | **`3,04x`** | `+97,8 bps` | `2.795 bps` | `+0,035` | `10,6 %` | `+12,94R` | **`0,0 %`** |
| **`Alt-S vs. Alt-L`** (`47,8 bps`) | `14d` | `>= 5 bps/8h` | `265` | `32` | **`+164,8 bps`** | **`3,45x`** | `+117,0 bps` | `2.700 bps` | `+0,043` | `10,7 %` | `+22,94R` | **`0,0 %`** |

**Gate-0-Kernbefunde:**
1. **`Alt-Short vs. BTC-Long` scheitert sofort am Gate-0:** **`100,0 %` `\$700`-Lot-Drops** (`0,50 %` Risiko = `\$3,50`, bei `10 %` Pair-SL = `\$35` Notional/Leg `< 0,001 BTC` ≈ `\$85–100` `minOrderQty`!) **und** Carry `< 3,0x` `C1`-Fees in jeder einzigen Zelle (`0,63x..2,64x`).
2. **`Alt-Short vs. Alt-Long` (`14d`)** überlebte Gate-0 knapp (`3,04x` `C1`-Fees ab `>= 3,5 bps/8h` = exakte theoretische `144 bps / 42 Settlements`-Schwelle, `0,0 %` `\$700`-Lot-Drops), offenbarte aber bereits das Warnsignal **`PxStd = 2.795 bps` (`28 %`)** vs. **`+98 bps` Net-Carry (`Carry/Vol = 0,035`)** — was sich in der echten `15m`-Simulation sofort als tödlich erwies (siehe §3–§4).

---

## 3. Vollständige Phase-1 Era-2 Matrix (`\$2.000` & `\$700`, `15m` `Q2bp`, alle 3 Kostenmodelle)

Ausgeführt via [`scripts/research/run_wave1_discovery.py`](../../scripts/research/run_wave1_discovery.py) & [`scripts/research/wave1_signals.py`](../../scripts/research/wave1_signals.py) (streng Era 2 `2024-12-01..2026-12-01`, `s3_max_slots = 2`, `s3_max_same_dir = 2`, `M-20` Zero-Liq-Leverage, reale `pit_instruments`-Specs, echte 8h-Funding-Settlements, kausales Delisting-Settlement):

### 3.1 `\$2.000` Konto (`POST_ONLY Q2bp 60m` vs. `IOC_LIMIT`)

| Hypothese | Entry-Mode | `n` (Fill %) | `C1` **Net Port-R** (`avgPortR`) | `C1` **PF** (`WR %`) | `C1` **`exTop3`** | 4-Wege `C1` (`Gross / Fee / Fund`) | `C2` Net-R (`PF`) | `REALISTIC` Net-R (`PF`) | `15m` WMiss Asym | Delist-Trades |
| :--- | :--- | :---: | ---: | :---: | ---: | :---: | ---: | ---: | ---: | :---: |
| **`H-S3-1`** (`K=8`) | **`POST_ONLY`** *(gewählt)* | `21` (`100,0 %`) | **`-17,19R`** (`-0,8186R`) | `0,109` (`9,5 %`) | **`-18,70R`** | `-16,04 / -1,06 / -0,09` | `-17,90R` (`0,102`) | `-16,68R` (`0,115`) | `-9,52 pp` (`0` miss) | `1` (`-0,96R`) |
| **`H-S3-1`** (`K=8`) | `IOC_LIMIT` | `21` (`100,0 %`) | **`-17,19R`** (`-0,8186R`) | `0,109` (`9,5 %`) | **`-18,70R`** | `-16,04 / -1,06 / -0,09` | `-17,90R` (`0,102`) | `-17,06R` (`0,111`) | — | `1` (`-0,96R`) |
| **`H-S3-2`** (`K=9`) | **`POST_ONLY`** *(gewählt)* | `62` (`96,9 %`) | **`-0,94R`** (`-0,0152R`) | `0,971` (`35,5 %`) | **`-12,67R`** | `+1,74 / -2,73 / +0,05` | `-2,66R` (`0,921`) | `+0,31R` (`1,010`) | `-35,48 pp` (`2` miss, `-0,74R`) | `1` (`-1,05R`) |
| **`H-S3-2`** (`K=9`) | `IOC_LIMIT` | `64` (`100,0 %`) | **`-1,68R`** (`-0,0263R`) | `0,949` (`34,4 %`) | **`-13,41R`** | `+1,06 / -2,80 / +0,06` | `-3,45R` (`0,900`) | `-1,40R` (`0,958`) | — | `1` (`-1,05R`) |
| **`H-S3-3`** (`K=10`) | `POST_ONLY` | `108` (`96,4 %`) | `+8,24R` (`+0,0763R`) | `1,141` (`37,0 %`) | **`-8,93R`** | `+7,93 / -5,15 / +5,46` | `+4,84R` (`1,080`) | `+10,71R` (`1,188`) | **`+37,96 pp`** (`4` miss, `+2,35R`) | `2` (`-0,84R`) |
| **`H-S3-3`** (`K=10`) | **`IOC_LIMIT`** *(gewählt)* | `108` (`100,0 %`) | **`+9,25R`** (`+0,0857R`) | `1,157` (`38,0 %`) | **`-7,92R`** | `+8,86 / -5,15 / +5,54` | `+5,85R` (`1,096`) | `+9,89R` (`1,169`) | — | `2` (`-0,84R`) |

### 3.2 `\$700` Lot-Step-Belastbarkeit (jeweils gewählter Entry-Mode)

| Hypothese (`\$700`) | `n` | Lot-Drops (`%`) | `C1` Net Port-R (`PF`) | `C1` `exTop3` | `C2` Net Port-R (`PF`) | `REALISTIC` Net Port-R (`PF`) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **`H-S3-1`** (`POST_ONLY`) | `21` | `0` (`0,0 %`) | `-16,77R` (`0,112`) | `-18,30R` | `-17,46R` (`0,104`) | `-16,26R` (`0,118`) |
| **`H-S3-2`** (`POST_ONLY`) | `62` | `0` (`0,0 %`) | `-0,30R` (`0,990`) | `-11,56R` | `-1,99R` (`0,938`) | `+0,92R` (`1,030`) |
| **`H-S3-3`** (`IOC_LIMIT`, Alt-Alt) | `108` | `0` (`0,0 %`) | `+9,19R` (`1,156`) | `-7,92R` | `+5,82R` (`1,095`) | `+9,82R` (`1,168`) |

*(Das `0,50 %`-Risikobudget verhinderte `\$700`-Lot-Drops auf Altcoins vollständig; nur `Alt-Short vs. BTC-Long` fiel wegen `0,001 BTC` `minOrderQty` zu `100 %` durch.)*

---

## 4. Forensische Ursachen-Analyse (Warum alle 3 Vektoren physikalisch scheitern)

### 4.1 `H-S3-1` (`K = 8`): Unbedingte Forward-Returns beweisen klassische Bull-Trap-Physik
Ohne Stop-Loss, ohne Chandelier und bei `0 bps` Gebühren driften die `21` ausgelösten `4h`-Kompressions-Ausbrüche der stärksten 14d-Alts im Bull-Regime (`all40BullShare > 0,55 & maj10BullShare > 0,50`) **sofort massiv negativ**:

| Horizont (0 bps, kein SL) | `n` | Mean Return `%` | Positiv `%` | Sum-R (`ret / slDistPct`) |
| :--- | ---: | ---: | ---: | ---: |
| **`+4h`** | `21` | **`-1,264 %`** | `14,3 %` | **`-5,38R`** |
| **`+12h`** | `21` | **`-2,520 %`** | `14,3 %` | **`-9,76R`** |
| **`+24h`** | `21` | **`-4,231 %`** | **`9,5 %`** | **`-16,35R`** |
| **`+72h`** | `21` | `-2,714 %` | `33,3 %` | `-10,56R` |
| **`+120h`** | `21` | **`-6,187 %`** | `23,8 %` | **`-25,51R`** |

**Befund:** `16 / 21` Trades liefen direkt in den `STOP_LOSS`, `4` in `CHANDELIER_STOP`, `1` in `TIME_STOP_120H`. In Krypto-Linear-Perps sind `4h`-High-Breakouts auf bereits stark gelaufenen 14d-RS-Leadern bei hoher Marktbreite klassische Liquidity-Sweeps / Bull-Traps (kein SL- oder Fill-Artefakt, sondern direkt negative Roh-Drift).

### 4.2 `H-S3-2` (`K = 9`): Echter, aber zu kurzer `12h`-Bounce wird von VIP-0-Fees aufgefressen

| Horizont (0 bps, kein SL) | `n` | Mean Return `%` | Positiv `%` | Sum-R (`ret / slDistPct`) |
| :--- | ---: | ---: | ---: | ---: |
| **`+4h`** | `64` | `+0,279 %` | `50,0 %` | `+5,08R` |
| **`+12h`** | `64` | **`+1,042 %`** | `53,1 %` | **`+11,57R`** |
| **`+24h`** | `64` | `+0,524 %` | `43,8 %` | `+4,31R` |
| **`+72h`** | `64` | `+0,797 %` | `40,6 %` | `+9,56R` |

**Befund:** Nach einem 24h-OI-Washout (`<= -8 %`) + negativem Basis-Abschlag (`<= -5 bps`) + grüner 4h-Kerze existiert ein kleiner, kurzlebiger `12h`-Snapback (`+1,04 %` roh), der jedoch bereits bei `+24h` verpufft (`43,8 %` positiv). Unter realen `15m`-Adverse-First-Stops (`25` `STOP_LOSS`, `22` `CHANDELIER_STOP`, `14` `TIME_STOP_72H`, `1` `TRAILING_CHANDELIER_1_4R`) bleibt nur **`+1,74R` Brutto** (`+0,028R`/Trade) übrig, was vollständig durch **`-2,73R` `C1`-Gebühren** vernichtet wird (`-0,94R` Netto, `exTop3 = -12,67R`). Die Anti-Delisting-Messer-Sperre funktionierte sauber (`1` Delisting-Trade `-1,05R`).

### 4.3 `H-S3-3` (`K = 10`): Warum `15m`-Stop-Outs den Gate-0-Carry zerstören (`3,04x → 1,08x`)
Die `15m`-Trade-Anatomie über alle `108` Alt-Short/Alt-Long-Pairs entlarvt eine fundamentale Strukturfalle:
- **85,2 % vorzeitige Stop-Outs (`92 / 108` Pairs):** `56` `LEG_HW_SL` (`15 %` Einzel-Leg-Katastrophenstop bei Markt-Drift!), `34` `PAIR_STOP_LOSS` (`-10 %`), `2` `PAIR_STOP_INTRABAR`, `1` `CONTRACT_DELISTED`, `1` `END_OF_DATA` — nur **`14 / 108` Pairs (`13,0 %`)** erreichten den 14-Tage-`TIME_STOP_336H`!
- **Haltedauer-Kollaps & Gebühren-Verhältnis:** Die mittlere Haltedauer fiel von `336h` (`14d`) auf **`116,3h` (`4,84d`)**, während bei jedem Stop-Out `100 %` der 4-Leg-RT-Gebühren (`48 bps`) fällig wurden. Damit sank das reale Carry/Fee-Verhältnis von Gate-0 (`3,04x`) auf **`1,08x`** (**`+5,54R` Funding vs. `-5,15R` `C1`-Fees = lediglich `+0,39R` reiner Netto-Carry über 24 Monate!**).
- **Schein-Profit aus 3 ungesicherten Altcoin-Ausreißern:** Die Top-3-Gewinner (`FARTCOIN/WLD +6,22R` [Gross `+6,16R`, Fund `+0,11R`], `TRB/ENA +5,54R` [Gross `+5,39R`, Fund `+0,20R`], `1000RATS/ONDO +5,41R` [Gross `+4,96R`, Fund `+0,49R`]) trugen **`+17,17R`** (`96 %` reine Preis-Dispersion, kein Carry!). Ohne sie stürzt `H-S3-3` auf **`exTop3 = -7,92R`** ab.

---

## 5. Lokaler `±20 %`-Parameter-Plateau-Audit (Era 2, `C1_VIP0_BASE`, `\$2.000`)

| `H-S3-1` (`0/8` pos. = `0,0 %`) | `n` | Net-R (`PF`) | `exTop3` | `H-S3-2` (`2/8` pos. = `25,0 %`) | `n` | Net-R (`PF`) | `exTop3` | `H-S3-3` (`6/6` Net-R, **`0/6` `exTop3 > 0`**) | `n` | Net-R (`PF`) | `exTop3` |
| :--- | ---: | ---: | ---: | :--- | ---: | ---: | ---: | :--- | ---: | ---: | ---: |
| `rs_top_frac = 0,20` | `15` | `-11,44R` (`0,156`) | `-12,56R` | `oi_drop = -6,4 %` | `93` | `-4,29R` (`0,915`) | `-18,60R` | `min_spread = 2,8 bp` | `120` | `+4,43R` (`1,062`) | `-13,05R` |
| `rs_top_frac = 0,30` | `24` | `-18,22R` (`0,118`) | `-20,58R` | `oi_drop = -9,6 %` | `32` | `+4,60R` (`1,282`) | `-7,13R` | `min_spread = 4,2 bp` | `93` | `+13,58R` (`1,271`) | `-3,59R` |
| `vol_comp = 0,60` | `1` | `-1,05R` (`0,000`) | `+0,00R` | `basis = -4,0 bp` | `98` | `+3,62R` (`1,076`) | `-9,21R` | `hold = 264h (11d)` | `112` | `+6,33R` (`1,101`) | `-8,54R` |
| `vol_comp = 0,90` | `54` | `-9,50R` (`0,751`) | `-22,02R` | `basis = -6,0 bp` | `30` | `-3,23R` (`0,782`) | `-11,48R` | `hold = 408h (17d)` | `102` | `+24,65R` (`1,433`) | `-6,47R` |
| `breakout = 14` | `24` | `-17,98R` (`0,159`) | `-21,38R` | `acct_ceil = 0,52` | `50` | `-1,63R` (`0,941`) | `-13,36R` | `pair_sl = 8,0 %` | `116` | `+11,94R` (`1,164`) | `-9,49R` |
| `breakout = 22` | `15` | `-12,87R` (`0,091`) | `-12,56R` | `acct_ceil = 0,78` | `108` | `-5,36R` (`0,905`) | `-19,73R` | `pair_sl = 12,0 %` | `101` | `+6,59R` (`1,141`) | `-7,70R` |
| `sl_atr = 1,6` | `22` | `-18,70R` (`0,097`) | `-19,56R` | `sl_atr = 1,6` | `65` | `-12,29R` (`0,664`) | `-21,78R` | — | — | — | — |
| `sl_atr = 2,4` | `21` | `-14,81R` (`0,169`) | `-17,82R` | `sl_atr = 2,4` | `60` | `-2,95R` (`0,903`) | `-12,36R` | — | — | — | — |

---

## 6. Era-2 Portfolio-Coupling-Matrix (`sleeve_evaluation_template.py` v2, `C1_VIP0_BASE`)

Baseline Era 2 (`v8.0-LEAN`, `n = 554`): **`+91,79R`**, **`SR 1,506`**, `HAC-t 2,062`, `MaxDD 11,41 %`, `MaxUW 189d`, `G5 0,22 %`.

| Hypothese | Modus | Combo Net Port-R | **Sharpe (Lift)** | `MaxDD` | `MaxUW` | `G5` | S3 Akzeptiert (`S3 Net-R`) | `base_rej` | `Corr All` / `DD>=5%` | `Corr vs E1` (`E1 Long`) | `INV_03` Overlap |
| :--- | :--- | ---: | :---: | ---: | ---: | ---: | :---: | :---: | :---: | :---: | ---: |
| **`H-S3-1`** | **`SUBORDINATE_5`** | `+73,32R` | `1,191` (`-0,315`) | `15,04 %` | `189d` | `0,37 %` | `19 / 21` (`-15,54R`) | `0` (`0,0 %`) | `+0,011` / `-0,001` | `-0,016` (`-0,039`) | `4,76 %` |
| **`H-S3-1`** | `FCFS_5` / `UNCOUPLED` | `+72,02R` / `+74,60R` | `1,168` / `1,210` | `15,04 %` | `189d` | — | `20 / 21` (`-16,59R`) | `1` (`+0,25R`) | — | — | — |
| **`H-S3-2`** | **`SUBORDINATE_5`** | `+76,39R` | `1,207` (`-0,299`) | `13,56 %` | `189d` | `0,30 %` | `54 / 62` (`-12,47R`) | `0` (`0,0 %`) | `+0,075` / `+0,041` | `+0,129` (`+0,209`) | `6,45 %` |
| **`H-S3-2`** | `FCFS_5` / `UNCOUPLED` | `+81,78R` / `+90,85R` | `1,289` / `1,412` | `12,82 %` | `189d` | — | `56 / 62` (`-9,03R`) | `2` (`-1,96R`) | — | — | — |
| **`H-S3-3`** | **`SUBORDINATE_5`** *(atomar 2-Slot)* | `+65,03R` | `1,025` (`-0,481`) | `15,02 %` | **`360d`** | **`1,08 %`** | `57 / 108` Pairs (`-23,83R`) | `0` (`0,0 %`) | `+0,086` / `+0,017` | `+0,033` (`+0,031`) | `27,8 %` (`30` `INV_03`, `21` `SameDir`) |
| **`H-S3-3`** | **`TRUE UNCOUPLED`** *(alle `108` Pairs)* | `+101,04R` | `1,519` (**`+0,013`**) | **`12,75 %`** | **`233d`** | **`0,50 %`** | `108 / 108` (`+9,25R`) | N/A | `+0,056` / `-0,024` | — | — |

> **Wichtige Methodik-Erkenntnis für Welle 2 (`SUBORDINATE_5` Duration-Selektionseffekt):**  
> Bei `H-S3-3` blockierte die strikte atomare 2-Slot-`SUBORDINATE_5`-Prüfung `51 / 108` Pairs (`47,2 %`), deren mittlere Haltedauer `164,6h` (`6,9d`, **`+32,79R`**) betrug, während die `57` akzeptierten Pairs im Schnitt nur `74,6h` (`3,1d`, **`-23,83R`**) hielten. Ursache: Lange Gewinner-Holds kollidieren im 5-Slot-Portfolio zwangsläufig viel häufiger mit künftigen `v8.0-LEAN`-Signalen als schnelle `-1R`-Stop-Outs — und selbst im naiven `TRUE UNCOUPLED` über alle `108` Pairs verschlechterte `H-S3-3` `MaxDD` (`11,41 % → 12,75 %`), `MaxUW` (`189d → 233d`) und `G5` (`0,22 % → 0,50 %`) bei nur `+0,013` Sharpe-Lift. **Konsequenz:** Ein tragfähiger Sleeve 3 im 5-Slot-`v8.0-LEAN`-Portfolio darf keine multi-wöchigen 2-Slot-Holds auf denselben Altcoins belegen.

---

## 7. Zero-Lookahead-, Kausalitäts- & Bug-zu-Test-Verifikation

In [`tests/sleeve3Wave1Causality.test.ts`](../../tests/sleeve3Wave1Causality.test.ts) sind `4` deterministische Regressionstests verankert (alle grün in `npm test` & `npm run verify:all`):
1. **`H-S3-1` (`K=8`) Future-Mutation-Invarianz:** Extremmutation aller künftigen `4h`-Kerzen, künftiger Funding-Spikes (`+500 bps`), künftiger `M-15`-`60m`-Intervalle und künftiger `delivery_time_ms > t_sig` lässt Signale bei `t_sig` bit-genau identisch; prüft zudem Doppel-Bull-Gate (`all40 > 0,55`, `maj10 > 0,50`), Anti-Crowding (`<= +5 bps`), `M-15` und kausales Delisting.
2. **`H-S3-2` (`K=9`) Future-Mutation-Invarianz & Anti-Knife-Gates:** Extremmutation künftiger OHLCV-/OI-/Basis-/Account-Ratio-Zeilen lässt Signale bit-genau identisch; verifiziert `all40 > 0,40`, `30d`-Return `> -25 %`, grüne Stabilisierungskerze (`close > open`) und Retail-Anti-Crowding (`<= 0,65` oder `24h`-Delta `<= 0`).
3. **`H-S3-3` (`K=10`) & `15m`-Execution-Invarianten:** Future-Funding-Invarianz, strikte `00:00 UTC`-Taktung, `Q2bp`-No-Fill bei `0 bp`-Touch, Adverse-First-Stop-Out auf der Fill-Kerze, `M-20`-Zero-Liq-Leverage, `\$700` `BTCUSDT`-`LOT_DROP` und atomares Pair-Delisting-Settlement (`CONTRACT_DELISTED`).
4. **Bug-zu-Test-Regression (während Wave 1 gefunden & sofort gefixt):** Ein anfänglicher Boundary-Bug in `filter_pair_trades_atomic_subordinate` prüfte nur Base-Entries *während* `[op, cl)`, nicht aber bereits *bei* `op` offene 3×-Same-Dir-Positionen (wodurch 1 Pair halb-akzeptiert wurde: `115/116` Legs). Nach Fix (`2a. Entry-time atomic capacity check`) und Regressionstest akzeptiert `SUBORDINATE_5` ausschließlich exakte atomare Paare (`114/114` Legs = `57` Paare, `0` halb-offene Legs).

---

## 8. Fertige Governance-Einträge zur Freigabe vor Merge

### 8.1 Vorgeschlagene `AGENTS.md §4` ADR-Einträge (Anti-Overfitting-Gedächtnis)

```markdown
| **2026-12-30** | **`H-S3-1` (`K=8`, Bull-Regime RS-14d Compression `4h`-Breakout `LONG`)** | Phase-1 Era 2 (`15m Q2bp`, `C1_VIP0_BASE`, `\$2.000`): `n=21`, **`-17,19R`** (`PF 0,109`, `WR 9,5 %`, `exTop3 -18,70R`), `0/8` `±20 %`-Plateau positiv, unbedingter 0-bps-Forward-Drift ohne SL `-4,23 %` (`+24h`) / `-6,19 %` (`+120h`). Klassische Crypto-Breakout-Bull-Trap; Era 1 & Era 0 blieben versiegelt. | **Verworfen (`FAST-FAIL`)** — keine `4h`-High-Breakouts auf gelaufenen Bull-Alts. |
| **2026-12-30** | **`H-S3-2` (`K=9`, 48M PIT-40 Leverage-Washout-Snapback `LONG`: OI + Basis + Ratio)** | Phase-1 Era 2 (`15m Q2bp`, `C1_VIP0_BASE`, `\$2.000`): `n=62`, **`-0,94R`** (`PF 0,971`, `exTop3 -12,67R`), `2/8` (`25 %`) Plateau positiv (`0/8` mit `exTop3 > 0`), Era-2 `SUB5` Lift `-0,299`. Kurzlebiger `12h`-Bounce (`+1,04 %` roh) wird von `24 bps` VIP-0-Alt-RT-Fees (`-2,73R`) und Intrabar-Whipsaw aufgefressen; Era 1 & Era 0 blieben versiegelt. | **Verworfen (`FAST-FAIL`)** — kurzfristige Washout-Rebounds tragen VIP-0-Fees nicht. |
| **2026-12-30** | **`H-S3-3` (`K=10`, Cross-Sectional Funding-Carry 2-Leg Pair `14d`)** | Gate-0: `Alt-S vs BTC-L` **`100 %` `\$700`-Lot-Drops** (`0,001 BTC`) & `< 3x` Fees (`FAST-FAIL`). `Alt-S vs Alt-L` (`n=108` Pairs `15m`): `85,2 %` (`92/108`) frühe Preis-Stop-Outs drücken Hold von `14d` auf `4,84d` → realer Carry/Fee-Faktor bricht von `3,04x` auf **`1,08x`** ein (`+5,54R` Fund vs `-5,15R` `C1`-Fees = `+0,39R` Net-Carry/2J); `+9,25R` Standalone rein 3 Preis-Ausreißer (`exTop3 -7,92R`, `0/6` Plateau `exTop3 > 0`), `SUB5` `-23,83R` (`-0,481` Lift, `UW 360d`), selbst `TRUE UNCOUPLED` nur `+0,013` Lift bei schlechterem DD/UW/G5. Era 1 & Era 0 blieben versiegelt. | **Verworfen (`FAST-FAIL`)** — 2-Leg-Alt-Carry auf VIP-0 & 5-Slot-Portfolio ungeeignet. |
```

### 8.2 Vorgeschlagene `docs/research/trial_register.json`-Einträge (`K = 8, 9, 10`) *(noch NICHT überschrieben!)*

```json
[
  {
    "trial_id": "K8_WAVE1_HS3_1_BULL_RS_COMP_BREAKOUT",
    "k_index": 8,
    "phase": "SLEEVE3_WAVE1_ERA2_DISCOVERY",
    "sleeve": "H_S3_1_BULL_RS_COMP",
    "created_at": "2026-12-30T15:30:00Z",
    "is_neighbor_check": false,
    "preset": "C1_VIP0_BASE",
    "spec_sha256": "2747f601045d71c523c2f7e2ada3870541eb7df6d72114641cf2fcd84be42787",
    "parameter_delta": {
      "regimeGate": "all40BullShare>0.55 && maj10BullShare>0.50",
      "rsTopFrac14dVsBtc": 0.25,
      "volCompAtr6OverAtr42Max": 0.75,
      "breakoutBars4h": 18,
      "maxFunding8hBps": 5.0,
      "slAtrMult4hClamp": "2.0*[2%,6%]",
      "trail": "0.6R/1.6R",
      "timeStopHours": 120,
      "s3MaxSlots": 2
    },
    "hypothesis": "Bull-regime cross-sectional RS-14d top-quartile altcoins breaking out of 4h volatility compression with non-overheated funding capture bull-drought alpha orthogonal to E1_PURE and S4B_SHORT.",
    "status": "FAST_FAIL_ERA2",
    "holdout_unlocked": false,
    "metrics": {
      "era2_2000_c1_n": 21,
      "era2_2000_c1_net_r": -17.19,
      "era2_2000_c1_avg_r": -0.8186,
      "era2_2000_c1_pf": 0.109,
      "era2_2000_c1_ex_top3_r": -18.7,
      "era2_700_lot_drop_pct": 0.0,
      "era2_plateau_pos_pct": 0.0,
      "era2_sub5_sr_lift": -0.315,
      "era2_sub5_base_rej": 0,
      "era2_corr_vs_e1": -0.0157
    },
    "dsr": null,
    "diagnostics": {
      "failure_reason": "Unconditional 0bp forward drift deeply negative (+4h -1.26%, +24h -4.23%, +120h -6.19%); 0/8 plateau neighbors positive. Era 1 OOS & Era 0 kept sealed."
    }
  },
  {
    "trial_id": "K9_WAVE1_HS3_2_MICRO_WASHOUT_SNAPBACK",
    "k_index": 9,
    "phase": "SLEEVE3_WAVE1_ERA2_DISCOVERY",
    "sleeve": "H_S3_2_MICRO_WASHOUT",
    "created_at": "2026-12-30T15:30:00Z",
    "is_neighbor_check": false,
    "preset": "C1_VIP0_BASE",
    "spec_sha256": "2747f601045d71c523c2f7e2ada3870541eb7df6d72114641cf2fcd84be42787",
    "parameter_delta": {
      "antiKnifeGate": "all40BullShare>0.40 && ret30d>-25%",
      "oiDrop24hMaxPct": -8.0,
      "basis4hMaxBps": -5.0,
      "antiCrowdingAcctRatio": "avg<=0.65 || delta24h<=0",
      "stabilizationTrigger": "4h_close>open",
      "slAtrMult4hClamp": "2.0*[2%,7%]",
      "trail": "0.6R/1.4R",
      "timeStopHours": 72,
      "s3MaxSlots": 2
    },
    "hypothesis": "Long snapback after forced 24h leverage washout (OI drop + negative perp-spot basis + non-crowded retail ratio + green 4h close) captures Bull/Chop pullbacks while filtering falling knives.",
    "status": "FAST_FAIL_ERA2",
    "holdout_unlocked": false,
    "metrics": {
      "era2_2000_c1_n": 62,
      "era2_2000_c1_net_r": -0.94,
      "era2_2000_c1_avg_r": -0.0152,
      "era2_2000_c1_pf": 0.971,
      "era2_2000_c1_ex_top3_r": -12.67,
      "era2_2000_realistic_net_r": 0.31,
      "era2_700_lot_drop_pct": 0.0,
      "era2_plateau_pos_pct": 25.0,
      "era2_sub5_sr_lift": -0.299,
      "era2_sub5_base_rej": 0,
      "era2_corr_vs_e1": 0.129
    },
    "dsr": null,
    "diagnostics": {
      "failure_reason": "Short-lived +12h raw bounce (+1.04%) decays by +24h; +1.74R gross wiped out by -2.73R C1 VIP-0 fees; exTop3=-12.67R and 2/8 plateau positive (0/8 with exTop3>0). Era 1 OOS & Era 0 kept sealed."
    }
  },
  {
    "trial_id": "K10_WAVE1_HS3_3_XSEC_FUNDING_CARRY_PAIR",
    "k_index": 10,
    "phase": "SLEEVE3_WAVE1_ERA2_DISCOVERY",
    "sleeve": "H_S3_3_XSEC_CARRY",
    "created_at": "2026-12-30T15:30:00Z",
    "is_neighbor_check": false,
    "preset": "C1_VIP0_BASE",
    "spec_sha256": "2747f601045d71c523c2f7e2ada3870541eb7df6d72114641cf2fcd84be42787",
    "parameter_delta": {
      "pairStructure": "ALT_SHORT_VS_ALT_LONG (ALT_VS_BTC failed Gate-0 100% $700 lot-drop)",
      "minSpread3d8hBps": 3.5,
      "holdHours": 336,
      "pairSlPct": 10.0,
      "legHwSlPct": 15.0,
      "atomicSlots": 2
    },
    "hypothesis": "Market-neutral 2-leg funding-carry pair (short highest 3d-avg funding alt vs long lowest funding alt in PIT-40) harvests leverage demand during quiet bull/chop droughts.",
    "status": "FAST_FAIL_ERA2",
    "holdout_unlocked": false,
    "metrics": {
      "era2_2000_c1_n": 108,
      "era2_2000_c1_net_r": 9.25,
      "era2_2000_c1_avg_r": 0.0857,
      "era2_2000_c1_pf": 1.157,
      "era2_2000_c1_ex_top3_r": -7.92,
      "era2_2000_c1_funding_r": 5.54,
      "era2_2000_c1_fee_r": -5.15,
      "era2_realized_carry_to_fee_mult": 1.08,
      "era2_early_stopout_pct": 85.2,
      "era2_700_lot_drop_pct": 0.0,
      "era2_plateau_pos_pct": 100.0,
      "era2_plateau_extop3_pos_pct": 0.0,
      "era2_sub5_sr_lift": -0.481,
      "era2_true_uncoupled_sr_lift": 0.013,
      "era2_sub5_base_rej": 0
    },
    "dsr": null,
    "diagnostics": {
      "failure_reason": "85.2% early price-noise stop-outs cut hold from 14d to 4.84d and crushed realized carry/fee multiple from Gate-0 3.04x to 1.08x (+0.39R net carry over 24M); standalone +9.25R entirely from 3 price-dispersion outliers (exTop3=-7.92R, 0/6 plateau exTop3>0); atomic 2-slot SUBORDINATE_5 collapses (-23.83R, UW 360d) and even true uncoupled worsens MaxDD/UW/G5. Era 1 OOS & Era 0 kept sealed."
    }
  }
]
```

---

## 9. Leitplanken für eine mögliche Welle 2 (`K >= 11`, Lockbox 100 % intakt!)

1. **VIP-0-Reibungsrealität ernst nehmen:** Bei `24 bps` Alt-RT (`C1`) und `0,50 %` Risiko kostet jeder Altcoin-Trade `~0,05–0,10R` Reibung (bei 2-Leg-Pairs sogar `48 bps`). Signale mit `12h` Haltedauer (`H-S3-2`) oder ungesichertem Pair-Basis-Rauschen (`H-S3-3`) können diese Hürde systematisch nicht tragen.
2. **Kein blindes Bull-Breakout-Jagen auf Alts (`H-S3-1`):** Upside-Breakouts auf bereits gelaufenen 14d-Alts in High-Breadth-Phasen haben stark negativen Roh-Drift (`-4,23 %` in 24h). Wenn ein Bull-Regime-Sleeve funktionieren soll, dann eher über **BTC/ETH-Majors (`12,5–15 bps` RT-Kosten!)** statt hochvolatiler Mid-Cap-Alt-Breakouts — oder über **reine Trend-Fortsetzung auf `1D`/`4h`-Pullbacks mit tiefem `SL`**, ohne `E1` zu duplizieren.
3. **Slot-Ökonomie (`SUBORDINATE_5`):** Nur **1-Slot-Signale** mit kompakter Haltedauer (`24h–96h`) oder **strikter Symbol-Trennung** (`BTC`/`ETH` Spot/Perp-Trend im Bull-Regime) vermeiden die 47 %-Kollisionsfalle multi-wöchiger 2-Slot-Holds im 5-Slot-Portfolio.
4. **Status Quo bleibt stark:** **`v8.0-LEAN` besteht unverändert alle `5/5` kanonischen Gates** auf 48M Full-Stack (`\$2.000` & `\$700`, `0` Violations) und Era 0 `med180` (`+58,86R`, `SR 1,207`). Kein unnötiges Risiko für ein bereits starkes System eingehen!
