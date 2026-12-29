# Flaw #1 Forensik-Bericht: `E1_PURE` Era-0-Kollaps (`2021–2022` Binance)

> **Datum:** 2026-12-28  
> **Scope:** Strikte Diagnose & Ursachen-Trennung (Daten-/Pipeline-Artefakt vs. echte Marktphysik) für den `E1_PURE`-Verlust in Era 0 (`2021-01-01 .. 2022-11-30`, `research_era0_binance_2021.sqlite`).  
> **Governance-Bindung:** **Keinerlei Parameter-Tuning auf Era 0.** Keine Änderung an [`src/server/quant/pureSensorV7.ts`](../../src/server/quant/pureSensorV7.ts) oder der produktiven `v8.0-LEAN`-Strategie. `docs/research/trial_register.json` bleibt unverändert bei **`K = 7`**.

---

## 1. Executive Verdict (Binäre Ursachen-Zerlegung)

Der dokumentierte `E1_PURE`-Verlust in Era 0 (`-39,08R` in Phase-C Tabelle 3.3 / `-36,72R` im Lockbox-Kit / `-31,84R` im Full-Stack-Replay unter `med90`) ist **kein** Rohdaten-Korruptionsbug (`turnover`-Einheiten, Funding-Intervalle und Delistings sind sauber) und **kein** reines `> 100 %`-Volatilitäts-Stop-Artefakt — sondern ein **zweistufiger Effekt**:

1. **Primärursache (`+33,10R` Swing — Pipeline-Lookback-Mismatch im Era-0-Backtest):**  
   Die produktive `v8.0-LEAN` `M-18`-PIT-40-Spezifikation ([`src/server/quant/livePitUniverse.ts`](../../src/server/quant/livePitUniverse.ts), [`src/server/research/pitUniverse.ts`](../../src/server/research/pitUniverse.ts)) verwendet ein **`180d`-Median-USDT-Turnover-Ranking** (`medianTurnoverLookbackDays = 180`). Der Era-0-Stress-Lauf nutzte wegen des kürzeren Warmups (`2020-10..2020-12`) stattdessen ein verkürztes **`90d`-Lookback (`med90`)**.  
   - Im echten produktiven [`runFullStackReplay`](../../src/server/verification/fullStackReplay.ts) (`0` Oracle-Violations `INV_01..INV_10`, `\$2.000`, `C1_VIP0_BASE`) dreht der Wechsel von `med90` auf das echte produktive **`med180`** den `E1_PURE`-Sleeve in Era 0 **von `-31,84R` (`PF 0,723`) ins Positive auf `+1,26R` (`PF 1,012`, `197` Trades)** und hebt das Era-0-Gesamtportfolio von **`+31,00R` (`\$2.300,71`, `DD 11,47 %`) auf `+58,86R` (`\$2.643,53`, `+32,18 %`, `SR 1,207`, `DD 9,73 %`, `G5 = 0,13 %`)**!
   - **Ökonomischer Mechanismus:** Das kurze `90d`-Lookback jagte in der parabolischen 2021–2022-Alt-Season kurzlebige 60–90-Tage-Blow-off-Hype-Coins (`DOGEUSDT` Mai 2021, `ETCUSDT`/`FILUSDT` Jun 2021, `MATICUSDT` Jul 2021, `AVAXUSDT`/`FTMUSDT`/`LUNAUSDT`/`1000SHIBUSDT` Nov–Dez 2021, `MANAUSDT`/`SANDUSDT`/`GALAUSDT` Q1 2022, `WAVESUSDT`/`ZILUSDT` Mai–Aug 2022) **exakt am jeweiligen Zyklus-Top** in das `E1`-Top-15-Universum — direkt vor anschließenden `-70 %` bis `-90 %`-Mean-Reversion-Kollapsen.

2. **Sekundärursache (Echte Marktphysik auf den `med90`-Hype-Coins):**  
   Die unbedingte Forward-Return-Analyse (**ohne** Stop-Loss, **ohne** Chandelier, **0 bps** Gebühren/Slippage) auf den `208` `med90`-`E1`-Trades beweist, dass das reine WaveTrend-H-Div-Signal auf diesen parabolischen Blow-off-Coins sofort nach Entry negativ driftete (`+6h: -0,564 % / -21,98R`, `+12h: -1,023 % / -33,54R` bei nur `38,2 %` positiven Trades, `+120h: -51,91R`; `24h` Median-MFE `0,72R <` Median-MAE `0,87R`). Es handelte sich **nicht** um zu enge Swing-16-Stops (nur `13,4 %` der `STOP_LOSS`-Trades drehten bei `+72h` auf `>= +1R`, weniger als in Era 1 mit `17,1 %`), sondern um **echtes Trend-Exhaustion-/Blow-off-Versagen von `E1 LONG`** (`71,6 %` des Verlustes: `WR 26,0 %`, `-26,62R`, `PF 0,554`), wenn kurzfristige Hype-Rotationen (`med90`) in die Top-15 gelassen werden.

3. **Aufklärung der `~2,4R` Differenz (`-39,08R` vs. `-36,72R`) und `+6,02R` Portfolio-Differenz (`+21,84R` vs. `+27,86R`):**  
   Die Differenz ist zu **100 %** durch die **`M-14`-Prioritätsregel (`s4bPriorityAt00Utc`)** erklärt: Phase-C Tabelle 3.3 berichtete `B0 + M-11` (`M-14 OFF`, `E1 = 211 / -39,08R`, `S4B = 225 / +60,91R`, Gesamt `+21,84R`), während das Research-Kit `v8.0-LEAN` (`B0 + M-11 + M-14 ON`, `E1 = 208 / -36,72R`, `S4B = 227 / +64,58R`, Gesamt `+27,86R`) exportierte. Der Full-Stack-Kontrolllauf reproduziert diesen exakten `M-14`-Shift trade-genau (`-3` `E1`-Trades = `+2,39R`, `+2` `S4B`-Trades).

---

## 2. Daten- & Pipeline-Audit auf `research_era0_binance_2021.sqlite`

Geprüft wurden alle `162` Instrumente (`11` Delistings inkl. `LUNAUSDT`, `ANCUSDT`, `BZRXUSDT`, `SRMUSDT`, `FTTUSDT`), `1.565.855` `1h`-Klines, `102.569` `1D`-Klines und `193.646` Funding-Settlements:

| Prüfdimension | Empirischer Befund | Einfluss auf `E1_PURE`-Verlust |
| :--- | :--- | :--- |
| **`turnover`-Einheiten (`quoteAssetVolume` vs. Base-Vol)** | Median `turnover / (volume * close)` = **`0,99989`** (`1h`, `n=50.000`) und **`1,00103`** (`1D`, alle Zeilen). | **Kein Bug (`0,00R`).** Exakte USDT-Quote-Einheiten. |
| **Funding-Intervalle (`derived_interval_min`)** | `193.445 / 193.646` (`99,90 %`) exakt `480 min` (`8h`); `103` Zeilen `120 min` (`SOLUSDT` FTX-Krise Nov 2022), `3` Zeilen `240 min`, `1` Zeile `360 min`, `94` Erst-Settlements `NULL`. Gesamter `E1`+`S4B` Funding-Beitrag im Full-Stack-Replay: `-0,29R`. | **Kein Bug (`0,00R`).** |
| **Delisting-Exposition (`11` Closed-Contracts)** | Nur **`3` `E1`-Trades** auf delisteten Symbolen (alle `LUNAUSDT` *vor* dem Mai-2022-Kollaps: `2021-11-16 -0,40R`, `2022-04-11 -1,03R`, `2022-04-15 +0,17R` = gesamt **`-1,26R`**); `0` `S4B`-Trades auf delisteten Coins im Lockbox-Export, `2` bzw. `3` sauber abgewickelte Delisting-Settlements im Full-Stack-Replay. | **Vernachlässigbar (`-1,26R`).** Keine Delisting-Verzerrung. |
| **Kline-Gaps (`> 6h`)** | Exakt `72` Gaps über `37` Symbole — konzentriert auf zwei kurze Binance-Historien-Lücken über `35–36` Mid-Caps (`2022-02-25..03-01` `73h`, `2022-03-31..04-03` `49h`, plus `1` Einzel-Gap `2022-08-31`). Betroffen: `5` `E1`-Trades (`-4,97R`), kein systemischer Datenfehler in 2021. | **Gering (`-4,97R` in Q1 2022).** Erklärt nicht die 2021-Verluste (`-17,8R`). |
| **`minQuorum` & Maturity Q1 2021** | Durchgehend `40/40` PIT-Symbole in allen `23` Monaten (`2021-01..2022-11`), kein Fail-Closed-Ausfall. | **Sauber.** |
| **`medianTurnoverLookbackDays` (`90d` vs. `180d`)** | Era-0-Skript nutzte `med90` statt produktivem `M-18` `med180` → rotierte `1–3` parabolische Hype-Coins pro Monat vorzeitig in die `E1`-Top-15. | **Haupttreiber (`+33,10R` Delta im Full-Stack-Kontrolllauf!).** |

---

## 3. Auflösung der Abweichung `-39,08R` vs. `-36,72R` (und `+21,84R` vs. `+27,86R`)

| Quelle / Konfiguration (`2021-01..2022-11`, `\$2.000`, `C1_VIP0_BASE`) | `medTurn` | `M-14` (`00:00` Prio) | `E1` Trades / Net R (PF) | `S4B` Trades / Net R (PF) | Gesamt Trades / **Net Port-R** | Endkapital | MaxDD |
| :--- | :---: | :---: | :---: | :---: | :---: | ---: | ---: |
| Phase-C `phase_c_lockbox_results.json` (`B0_HARDENED`) | `90d` | OFF (`M-11` OFF) | `211` / `-39,38R` | `229` / `+59,65R` | `440` / `+20,27R` | `\$2.175,27` | `12,63 %` |
| Phase-C Tabelle 3.3 (`B0 + M-11`, Drive `09_PHASE_C_LOCKBOX_AND_HYPERLIQUID_DECISION_REPORT.md`) | `90d` | **OFF** | **`211` / `-39,08R`** | `225` / `+60,91R` | `436` / **`+21,84R`** | — | `12,61 %` |
| Research-Kit Lockbox (`v80_lean_trades_era0_2021_c1.csv`) | `90d` | **ON** | **`208` / `-36,72R`**\* (`0,673`) | `227` / `+64,58R` | `435` / **`+27,86R`** | `\$2.257,79` | `12,59 %` |
| **Full-Stack Kontrolllauf 1 (`ERA0_med90_m14_off`)** | `90d` | **OFF** | **`211` / `-34,23R`** (`0,708`) | `226` / `+62,70R` (`1,580`) | `437` / **`+28,52R`** | `\$2.272,96` | `11,49 %` |
| **Full-Stack Kontrolllauf 2 (`ERA0_med90_m14_on`)** | `90d` | **ON** | **`208` / `-31,84R`** (`0,723`) | `228` / `+63,06R` (`1,577`) | `436` / **`+31,00R`** | `\$2.300,71` | `11,47 %` |
| **Full-Stack Kontrolllauf 3 (`ERA0_med180_m14_on` — echtes `M-18`!)** | **`180d`** | **ON** | **`197` / `+1,26R` (`1,012`)** | `225` / `+58,13R` (`1,562`) | `422` / **`+58,86R`** | **`\$2.643,53`** | **`9,73 %`** |

*\*Hinweis: Im Kit-Export beträgt die `E1` Portfolio-R-Summe `-36,72R` (True-R-Summe `-37,91R`); die `M-14`-Differenz bei `E1` ist in Lockbox (`211 → 208`, `+2,36R`) und Full-Stack (`211 → 208`, `+2,39R`) identisch. Alle 3 Full-Stack-Läufe liefen über [`runFullStackReplay`](../../src/server/verification/fullStackReplay.ts) mit `0` Oracle-Violations (`INV_01..INV_10`) und `< \$0,0005` Accounting-Drift.*

---

## 4. Trade-Anatomie über alle 3 Eras (`E1_PURE`, `C1_VIP0_BASE`)

### 4.1 Richtung (`LONG` vs. `SHORT`) und Entry-Breadth-Regime

| Segment | Era 0 `med90` Lockbox (`n=208`) | Era 0 `med90` Full-Stack (`n=208`) | Era 1 `2022–2024` (`n=230`) | Era 2 `2024–2026` (`n=226`) |
| :--- | :---: | :---: | :---: | :---: |
| **Gesamt `E1` (n / True-R / WR / PF)** | `208` / `-37,91R` / `31,2 %` / `0,673` | `208` / `-31,84R` / `32,2 %` / `0,723` | `230` / `+12,20R` / `36,5 %` / `1,108` | `226` / `+46,59R` / `41,2 %` / `1,465` |
| **`LONG`** | `96` / **`-26,62R`** / `26,0 %` / `0,554` | `95` / **`-25,20R`** / `27,4 %` / `0,565` | `124` / `+0,84R` / `37,1 %` / `1,015` | `104` / `+27,76R` / `40,4 %` / `1,599` |
| **`SHORT`** | `112` / `-11,29R` / `35,7 %` / `0,799` | `113` / `-6,63R` / `36,3 %` / `0,884` | `106` / `+11,36R` / `35,8 %` / `1,196` | `122` / `+18,84R` / `41,8 %` / `1,350` |
| **`BULL_HIGH_BREADTH` (`> 0,55`)** | `71` / **`-20,47R`** / `25,4 %` / `0,541` | `71` / **`-23,68R`** / `25,4 %` / `0,473` | `112` / `-5,06R` / `36,6 %` / `0,907` | `95` / `+26,22R` / `40,0 %` / `1,598` |
| **`NEUTRAL_CHOP` (`0,40..0,55`)** | `36` / `-5,79R` / `30,6 %` / `0,733` | `25` / `+0,11R` / `28,0 %` / `1,008` | `26` / `+1,08R` / `34,6 %` / `1,105` | `30` / `-0,77R` / `40,0 %` / `0,948` |
| **`BEAR_LOW_BREADTH` (`<= 0,40`)** | `101` / `-11,65R` / `35,6 %` / `0,765` | `112` / `-8,27R` / `37,5 %` / `0,852` | `92` / `+16,17R` / `37,0 %` / `1,332` | `101` / `+21,15R` / `42,6 %` / `1,508` |

**Kernbeobachtung:** **`70–79 %`** des gesamten Era-0-`med90`-Verlustes entfielen auf **`E1 LONG`** im **`BULL_HIGH_BREADTH`**-Regime (`-23,68R` im Full-Stack bei `25,4 %` Trefferquote) — genau wenn die `90d`-Rotation parabolisch überdehnte Altcoins in die Top-15 holte.

### 4.2 SL-Distanz-Buckets & Volatilitäts-Regime (`btc_rv_7d_ann_pct`)

| Bucket | Era 0 `med90` Lockbox | Era 0 `med90` Full-Stack | Era 1 | Era 2 |
| :--- | :---: | :---: | :---: | :---: |
| **SL `< 2 %`** | `9` / `-4,09R` (`PF 0,258`) | `9` / `-4,13R` (`PF 0,257`) | `44` / `+7,00R` (`1,279`) | `38` / `+3,75R` (`1,191`) |
| **SL `2–4 %`** | `65` / `-14,64R` (`PF 0,638`) | `64` / `-9,96R` (`PF 0,738`) | `86` / `+1,72R` (`1,043`) | `66` / `+15,75R` (`1,524`) |
| **SL `4–6 %`** | `48` / `-12,27R` (`PF 0,543`) | `48` / `-12,43R` (`PF 0,534`) | `44` / `+6,48R` (`1,294`) | `55` / `+14,09R` (`1,671`) |
| **SL `6–8 %` (inkl. `8,0 %` Cap)** | `86` / `-6,91R` (`PF 0,837`) | `87` / `-5,32R` (`PF 0,879`) | `56` / `-2,99R` (`0,886`) | `67` / `+13,01R` (`1,440`) |
| **Median `sl_dist_pct`** | `5,18 %` (`p90 = 8,00 %`) | `5,21 %` (`p90 = 8,00 %`) | `3,75 %` (`p90 = 8,00 %`) | `4,26 %` (`p90 = 8,00 %`) |
| **BTC RV 7d `< 50 %`** | `47` / **`-11,17R`** (`PF 0,600`) | `46` / **`-10,29R`** (`PF 0,620`) | `184` / `+12,70R` (`1,140`) | `193` / `+37,17R` (`1,437`) |
| **BTC RV 7d `50–80 %`** | `113` / `-15,58R` (`PF 0,744`) | `115` / `-13,46R` (`PF 0,781`) | `43` / `-0,88R` (`0,960`) | `27` / `+8,68R` (`1,749`) |
| **BTC RV 7d `80–110 %`** | `28` / `-6,00R` (`PF 0,585`) | `27` / `-3,85R` (`PF 0,729`) | `3` / `+0,39R` (`1,744`) | `6` / `+0,74R` (`1,205`) |
| **BTC RV 7d `>= 110 %`** | `20` / `-5,17R` (`PF 0,597`) | `20` / `-4,25R` (`PF 0,650`) | — | — |

**Widerlegung der High-Vol-Stop-Hypothese:** In Era 0 `med90` verlor `E1_PURE` sogar in der **ruhigsten** Volatilitätsklasse (`BTC RV < 50 %`: `PF 0,600` bis `0,620`) exakt genauso stark wie bei `>= 110 %` Volatilität (`PF 0,597` bis `0,650`).

### 4.3 Exit-Struktur & Top-Verlierer-Symbole (`med90`)

- **Exit-Verteilung (Era 0 `med90` Lockbox vs. Era 1 / Era 2):**
  - `STOP_LOSS`: `67` Trades (`32,2 %`, `-70,68R`, Median-Hold `9h`) — Anteil fast identisch zu Era 1 (`30,4 %`, `-75,12R`) und Era 2 (`23,5 %`, `-56,55R`).
  - `CHANDELIER_STOP`: `134` Trades (`64,4 %`), aber nur **`+24,68R` (`PF 1,551`)** gegenüber **`+63,56R` (`PF 2,699`)** in Era 1 und **`+69,23R` (`PF 2,592`)** in Era 2! Die Gewinner brachen im `med90`-Universum deutlich früher ab (`TIME_STOP`-Gewinner: nur `6` Trades / `+7,57R` vs. `17` / `+23,76R` in Era 1 und `17` / `+33,92R` in Era 2).
- **Top-10-Verlierer (`FS_ERA0_E1` `med90`):** `ETCUSDT` (`9` / `-7,41R`), `MATICUSDT` (`14` / `-6,54R`), `DOTUSDT` (`8` / `-5,56R`), `BCHUSDT` (`5` / `-4,59R`), `LTCUSDT` (`8` / `-4,48R`), `NEARUSDT` (`5` / `-4,39R`), `EOSUSDT` (`4` / `-3,18R`), `LINKUSDT` (`3` / `-3,13R`), `DOGEUSDT` (`5` / `-2,99R`), `BNBUSDT` (`17` / `-2,74R`).

---

## 5. Unbedingte Signal-Physik (ohne SL, ohne Chandelier, 0 bps Kosten)

Gemessen wurden die rohen Forward-Returns der `E1_PURE`-Signale ab Entry-Open (`opened_at_ms`), normiert sowohl in `%` als auch in Einheiten der ursprünglichen `sl_dist_pct` (`R`):

| Horizont / Metrik | Era 0 `med90` (`n=208`) | Era 1 (`n=230`) | Era 2 (`n=226`) |
| :--- | ---: | ---: | ---: |
| **`+6h` Mean `%` / Pos `%` / Sum-R** | `-0,564 %` / `38,5 %` / **`-21,98R`** | `+0,035 %` / `45,2 %` / `+11,23R` | `+0,380 %` / `50,9 %` / `+29,53R` |
| **`+12h` Mean `%` / Pos `%` / Sum-R** | `-1,023 %` / `38,2 %` / **`-33,54R`** | `+0,454 %` / `51,7 %` / `+38,23R` | `+0,219 %` / `50,0 %` / `+10,80R` |
| **`+24h` Mean `%` / Pos `%` / Sum-R** | `-0,611 %` / `43,5 %` / **`-14,28R`** | `+0,232 %` / `49,6 %` / `+33,92R` | `+0,252 %` / `48,7 %` / `+12,94R` |
| **`+72h` Mean `%` / Pos `%` / Sum-R** | `-0,516 %` / `49,8 %` / **`-18,01R`** | `+1,735 %` / `53,5 %` / `+104,30R` | `+0,024 %` / `50,0 %` / `-0,51R` |
| **`+120h` Mean `%` / Pos `%` / Sum-R** | `-0,846 %` / `45,9 %` / **`-51,91R`** | `+1,719 %` / `54,8 %` / `+115,11R` | `+0,490 %` / `54,0 %` / `+7,19R` |
| **`24h` Median MFE vs. Median MAE** | **`0,72R < 0,87R`** *(negativ)* | **`0,86R > 0,72R`** *(positiv)* | **`0,84R > 0,62R`** *(positiv)* |
| **SL-Whipsaw-Recovery (`>= +1R` bei `+72h`)** | `9 / 67` (**`13,4 %`**) | `12 / 70` (`17,1 %`) | `4 / 53` (`7,5 %`) |

---

## 6. Kontrollbeweis: Warum `med180` (produktives `M-18`) den Kollaps beseitigt

Der direkte monatliche Vergleich der `E1`-Top-15-Mitgliedschaft in Era 0 zeigt, dass `med90` fast jeden spekulativen 2021–2022-Blow-off-Coin **3 Monate zu früh** — exakt am Höhepunkt seiner Volumen-Blase — in die `E1`-Top-15 aufnahm:

- `2021-05`: `only_med90 = [DOGEUSDT, FILUSDT, TRXUSDT]` *(Mai-2021-Blow-off-Top)*
- `2021-06`: `only_med90 = [ETCUSDT, FILUSDT, TRXUSDT]` *(ETC-Spike → `-75 %` Crash)*
- `2021-07`: `only_med90 = [MATICUSDT, SOLUSDT, TRXUSDT]` *(`MATICUSDT` = Top-Verlierer)*
- `2021-11..12`: `only_med90 = [AVAXUSDT, FTMUSDT, LUNAUSDT, 1000SHIBUSDT]` *(Nov-2021-Zyklus-Peak)*
- `2022-01..03`: `only_med90 = [MANAUSDT, SANDUSDT, GALAUSDT, NEARUSDT]` *(Metaverse-Peak → Bärenmarkt)*
- `2022-05..08`: `only_med90 = [WAVESUSDT, ZILUSDT, DOGEUSDT, MATICUSDT]` *(WAVES-Depeg-Kollaps)*

Unter dem **bereits in Produktion befindlichen `180d`-Median-Turnover-Lookback (`M-18`)** dreht `E1_PURE` im ansonsten identischen Era-0-Full-Stack-Replay (`\$2.000`, `C1_VIP0_BASE`, `M-14 ON`, `0` Oracle-Violations) auf **`+1,26R` (`PF 1,012`, `197` Trades)** und hebt das Gesamtportfolio auf **`+58,86R` (`\$2.643,53`, `+32,18 %`, `DD 9,73 %`, `SR 1,207`)**.

## 7. Konsequenz & Handlungsanweisung

1. **Keine Änderung an `E1_PURE` (`pureSensorV7.ts`) nötig und ausdrücklich untersagt.** Der Live-Bot läuft bereits mit `M-18` `180d`-Median-Turnover (`livePitUniverse.ts`).
2. **Governance-Regel für zukünftige Multi-Era-Tests:** Das `180d`-Median-Turnover-Fenster ist ein **struktureller Anti-Hype-Filter** für `E1_PURE` (kein bloßer Daten-Warmup-Komfortparameter) und darf in künftigen Backtests oder neuen Sleeves nicht stillschweigend auf `90d` verkürzt werden.
3. **Research-Kit-Transparenz:** Im Kit bleibt `v80_lean_trades_era0_2021_c1.csv` konsistent mit `pit40_monthly_schedule_era0_2021.csv` (`med90`, Full-Stack `+31,00R`), während dieser Bericht die exakte `med180`-Produktiv-Kontrolle (`+58,86R`, `E1 +1,26R`) dokumentiert.
