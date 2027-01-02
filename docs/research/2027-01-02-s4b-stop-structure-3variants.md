# Apex `v8.0-LEAN` — `S4B_XSEC` Stop-Physik Research (3 Varianten: SL-Floor/Chandelier, Struktur-High & FVG-Gap-Stop)

> **Datum:** `2027-01-02` | **Branch:** `research/s4b-stop-structure-3variants` *(Basis: `origin/main` `d1606a4`)*
> **Governance- & Unseal-Status:** **Post-Unseal-Diagnose & Leave-One-Era-Out-Prüfung** — alle 6 historischen Jahre (`Era 0 med180`: `2021-01-01..2022-11-30`, `Era 1`: `2022-12-01..2024-11-30`, `Era 2`: `2024-12-01..2026-12-01`) waren bereits entsiegelt (kein frisches OOS-Siegel mehr!). **ZERO-TOUCH am produktiven System:** keine Änderungen an `src/*`, `scripts/deploy.sh`, Live-SQLite, `.env` oder Hetzner. Keine Live-Promotion.
> **Reproduzierbare Artefakte:**
> - Research-Engine & Stop-Transformer: [`scripts/research/s4bStopStructureLib.ts`](../../scripts/research/s4bStopStructureLib.ts)
> - CLI-Runner (Forensik + 30-Varianten-Matrix + Counterfactual + LOEO): [`scripts/research/run-s4b-stop-structure.ts`](../../scripts/research/run-s4b-stop-structure.ts)
> - Deterministische Unit- & Paritätstests: [`tests/s4bStopStructure.test.ts`](../../tests/s4bStopStructure.test.ts)

---

## 0. Executive Verdict (`GO / NO-GO`)

**Ehrliche Kurzantwort auf die Forschungsfrage (*„XRP-Effekt vs. `1R`-Positionsgrößen-Verlust“*):**
1. **Auf isolierter Trade-Ebene (`< 2,5 %` SL) macht sich ein etwas weiterer Stop tatsächlich bezahlt:** Im exakten Matched-Pair-Vergleich (`V1_F25_C16` auf den `n = 235` Trades mit `baseSL < 2,5 %`) steigt die Trefferquote (`37,9 % → 40,0 %` `C1` / `35,7 % → 38,3 %` `C2`), die `Fee-Drag` sinkt durch die kleinere Positionsgröße massiv (`-26,47R → -21,55R` `C1`, `-43,66R → -35,54R` `C2`), und der **Netto-Ertrag springt um `+12,79R` (`C1`) bzw. `+15,98R` (`C2`, verdoppelt!)**. In `Era 0` (`n = 31`) ergibt dasselbe Matched-Pair **`+12,01R`**.
2. **Im vollen `v8.0-LEAN`-Gesamtportfolio besteht dennoch KEINE der 30 geprüften Varianten sauber alle drei Hürden `(a) + (b) + (c) Plateau`:** **`v8.0-LEAN` bleibt unverändert auf `BASE` (`ATR 2,5× [2 %..8 %]`, `GUARD-2 <= 4,5 %`, `0,6R / 1,6R` Chandelier).**

| Variante | Kurzbeschreibung | `48M C1 $2k` gekoppelt (`Δ SR / cDD / G5 / R`) | `48M C2 $2k` gekoppelt (`Δ SR / cDD / G5`) | `Era 0 / 1 / 2` (`C1 SR` vs. `BASE 1,040 / 0,813 / 1,490`) | Plateau & Mechanik | **Urteil** |
| :--- | :--- | :--- | :--- | :--- | :--- | :---: |
| **`BASE`** | `v8.0-LEAN` (`ATR 2,5×`, `1,6R`) | `1,144` / `12,09 %` / `0,78 %` / `+145,92R` | `0,703` / `13,83 %` / `2,67 %` | `1,040` / `0,813` / `1,490` | Referenz (`646` `S4B`-Trades) | **BASELINE** |
| **`V1_F0` (Chandelier)** | Kein SL-Floor, `1,6R+0,25×ATR` / `1,8R` / `2,0R` | **`+0,042`** / `12,71 %` / `0,86 %` / `+155,76R` | **`+0,065`** / `14,55 %` / `2,77 %` | `1,180` / `0,749` / `1,628` | Breites **Standalone**-Plateau (`1,7R–2,0R`, `exTop3 +15..+39R`), aber **höherer Coupled-DD/G5/UW** & `E1`-Verdrängung | **`NO-GO`** *(beobachtenswert für 2027+)* |
| **`V1_F25_C16`** | `2,5 %`-Floor, `1,6R` | `+0,041` / `12,18 %` / **`0,49 %`** / `+150,75R` | **`+0,089`** / **`13,67 %`** / **`1,97 %`** | `1,033` / `0,728` / `1,644` | Stark im `< 2,5 %`-Pair & `C2`-Stress, aber **Klippe bei `3,0 %`** (`SR 1,007`) & Verlust in `Era 1` (`-0,085`) | **`NO-GO`** *(knappe Klippe)* |
| **`V1_F3_*`** | `3,0 %`-Floor (`1,6R..2,0R`, `+ATR`) | **`-0,137..-0,097`** / `10,47–16,26 %` / `0,68–0,90 %` | **`-0,085..-0,013`** / `13,29–20,66 %` | `0,675–1,036` / `0,166–0,533` / `1,460–1,749` | Zerstört den `2,2–3,0 %`-Sweet-Spot; `SO48 +92,5R → +69,3R` | **`NO-GO`** |
| **`V2_W12_B05_C16pATR25`** | `HH(12h)+0,5×ATR`, `1,6R+0,25×ATR`, `skip=336` | **`+0,076`** / **`10,14 %`** / **`0,26 %`** / `+153,93R` | **`+0,158`** / **`11,22 %`** / **`0,99 %`** | `1,111` / `0,781` / `1,637` | **Schein-Sieger (`A+B` grün, aber `C` brutal gescheitert!)**: einsamer Spike bei `W=12h` (alle Nachbarn `6/8/10/14/16/20/24h < BASE`!), `SO48 -1,08R`, **68 %** des Coupled-Gains durch `E1` | **`NO-GO`** |
| **`V2_W24_*`** | `HH(24h)+{0,25,0,50}×ATR`, `skip=618..668` | **`-0,331..-0,126`** / `10,24–15,20 %` | **`-0,256..-0,047`** / `14,94–20,96 %` | `0,525–0,851` / `0,044–0,397` / `1,475–1,590` | Zu viele Skips (~50–60 %); `SO48` bricht auf `+29,6..+50,9R` ein | **`NO-GO`** |
| **`V3_*` (alle 10)** | Bärisches `1h`-FVG (`Low[i-2] > High[i]`, `24h`) | **`-0,128..-0,033`** / `12,20–12,81 %` / `0,98–1,25 %` | **`-0,119..+0,002`** / `13,79–14,40 %` | `0,914–1,135` / `0,466–0,763` / `1,360–1,612` | Schadet überall (youngest, nearest, closeMit, beide Buffers); `Wick-Stop-Out` praktisch unverändert (`22,1 % → 21,0–23,9 %`) | **`NO-GO`** |

---

## 1. Methodik, Kausalität & Baseline-Paritäts-Gate

Der isolierte Fast-Replay-Simulator ([`scripts/research/s4bStopStructureLib.ts`](../../scripts/research/s4bStopStructureLib.ts)) importiert ausschließlich die unveränderten Produktionsfunktionen (`scanPureSensorV7`, `scanXsecLeaderV7`, `computeCausalBreadthSnapshot`, `buildCausal4hBarsFrom1h`, `computeOneShotSizing`, `computeZeroLiqLeverage`, `checkDualSleevePortfolioSlots`, `evaluateAdverseFundingVeto`, `evaluateDynamicFundingSqueezeVeto`, `evaluateSafe04`, `COST_PRESETS`, `roundToTick`) und reproduziert `BybitV5DigitalTwin` (`POST_ONLY` `2 bp` Queue-Cross, `BAR_1H_MARK` Chandelier-Ratchet auf geschlossenen `1h`-Kerzen ab `firstPostEntryBarOpenMs`, `M-14`, `M-15`, `NEW-04` Rollover, `M-18` Delisting-Settlement, `M-20` Leverage, `SAFE-04`, `1R = 0,50 %`).

| Paritäts-Prüfung (`BASE` vs. kanonisches `v8.0-LEAN` `full48m_matrix_summary.json`) | Kanonisch (`FullStack`) | Fast-Replay (`s4bStopStructureLib`) | Drift / Match |
| :--- | ---: | ---: | :--- |
| **`48M $2k C1` Trades gesamt** | `1.099` (`E1: 453 / S4B: 646`) | `1.097` (`E1: 451 / S4B: 646`) | **`1.096 / 1.099` exakte Stunde (`99,73 %`)** |
| **`48M $2k C1` `S4B_XSEC` exakt** | `646` Tr., **`+87,72R`** | `646` Tr., **`+87,77R`** | **`646 / 646` (`+0,05R` auf 4 Jahre!)** |
| **`48M $2k C1` Median `|ΔR|` / `|ΔSL %|`** | — | `0,00003R` / `0,00003 %` | Exakte Tick-/Fee-/Funding-Parität |
| **`48M $2k C1` FinalEq / Net-R / SR** | `$3.920,54` / `+147,34R` / `1,167` | `$3.894,92` / `+145,92R` / `1,144` | `-1,43R` (3 `E1`-Randfälle) |
| **`48M $2k C2` FinalEq / Net-R / SR** | `$2.981,81` / `+92,03R` / `0,724` | `$2.961,23` / `+90,65R` / `0,703` | `-1,38R` / `-0,021 SR` |
| **`48M $700 C1 / C2` Net-R / SR** | `+148,36R (1,155)` / `+93,04R (0,712)` | `+146,94R (1,133)` / `+91,66R (0,701)` | `-1,42R` / `-1,38R` |
| **`Era 0 med180 $2k C1` Trades / Net-R** | `422` (`S4B: 225`, `+59,39R`, `SR 1,207`) | `422` (`S4B: 226`, `+57,03R`, `SR 1,040`) | `422/422` Trades (`S4B +57,04R` vs. `+58,13R`) |

*Methodik-Hinweis zur `SR`-/`UW`-Berechnung:* Der Fast-Replay-Simulator bewertet `dailyReturns` **täglich Mark-to-Market (`00:00 UTC` inkl. offener uPnL)**, während `statsV2.buildDailyNetSeries` realisierte PnL am Schlusstag bucht. Alle `V1/V2/V3`-Vergleiche laufen 100 % apples-to-apples auf demselben MtM-Engine-Stand; alle Haupttabellen nutzen **`10.000` Block-Bootstrap-Iterationen** (`blockSize = 5`, `seed = 42`).

*Hinweis zu `V3` (`youngest` vs. `nearest`):* Bei strikter **Wick-Mitigation** (`high[k] >= gap_top`) sind `V3_YNG` und `V3_NR` **mathematisch und empirisch bit-identisch** über alle 4 Kombinationen: Jedes jüngere bärische Gap `(j-2, j-1, j)`, das ein älteres Gap `A` nicht per Wick gefüllt hat, muss zwingend `low[j-2] <= high[j-2] < gap_top_A` erfüllen — das jüngste offene Gap ist daher automatisch auch das nächstgelegene oberhalb des Entries!

---

## 2. Schritt 1 — 0-Parameter-Baseline-Forensik (`S4B_XSEC`, unverändert)

### 2.1 Initial-SL-Abstands-Buckets (`6Y` = `872` Trades, `48M` = `646` Trades)

| Datensatz / Kosten | SL-Bucket | `N` (`Anteil`) | Winrate | Ø Gross-R | Ø Fee-Drag (R) | Ø Net-R | Total Net-R | PF | Wick-Stop `>= +1,5R` (`48h`) |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **`6Y C1` (`Era 0+1+2`)** | `< 2,2 %` | `205` (`23,5 %`) | `37,56 %` | `+0,2440R` | **`-0,1187R`** | `+0,1276R` | `+26,16R` | `1,240` | `18 / 66` (**`27,3 %`**) |
| **`6Y C1` (`Era 0+1+2`)** | **`2,2–3,0 %`** | `221` (`25,3 %`) | **`43,89 %`** | **`+0,4252R`** | `-0,0917R` | **`+0,3314R`** | **`+73,23R`** | **`1,702`** | `21 / 68` (**`30,9 %`**) |
| **`6Y C1` (`Era 0+1+2`)** | `3,0–4,5 %` | `446` (`51,1 %`) | `37,44 %` | `+0,1666R` | `-0,0639R` | `+0,1018R` | `+45,42R` | `1,196` | `26 / 140` (`18,6 %`) |
| **`6Y C2 Stress`** | `< 2,2 %` | `205` (`23,5 %`) | `34,63 %` | `+0,2440R` | **`-0,1957R`** | **`+0,0506R`** | `+10,38R` | `1,087` | `18 / 66` (`27,3 %`) |
| **`6Y C2 Stress`** | **`2,2–3,0 %`** | `221` (`25,3 %`) | **`43,44 %`** | **`+0,4252R`** | `-0,1524R` | **`+0,2707R`** | **`+59,83R`** | **`1,535`** | `21 / 68` (`30,9 %`) |
| **`6Y C2 Stress`** | `3,0–4,5 %` | `446` (`51,1 %`) | `37,00 %` | `+0,1666R` | `-0,1060R` | `+0,0598R` | `+26,66R` | `1,109` | `26 / 140` (`18,6 %`) |
| **`Era 0 C1`** | `< 2,2 %` / `2,2–3,0 %` / `3,0–4,5 %` | `18` / `44` / `164` | `55,6 %` / `47,7 %` / `40,9 %` | `+0,622` / `+0,417` / `+0,268` | `-0,123` / `-0,091` / `-0,062` | `+0,497` / `+0,330` / `+0,205` | `+9,0` / `+14,5` / `+33,6` | `2,27` / `1,74` / `1,43` | `20,0 %` / `28,6 %` / `26,2 %` |
| **`Era 1 C1`** | `< 2,2 %` / `2,2–3,0 %` / `3,0–4,5 %` | `122` / `79` / `115` | `39,3 %` / `39,2 %` / `37,4 %` | `+0,291` / `+0,287` / `+0,124` | `-0,120` / `-0,092` / `-0,066` | `+0,175` / `+0,195` / `+0,061` | `+21,3` / `+15,4` / `+7,0` | `1,35` / `1,40` / `1,11` | `27,8 %` / `41,7 %` / `12,5 %` |
| **`Era 2 C1`** | `< 2,2 %` / `2,2–3,0 %` / `3,0–4,5 %` | `65` / `98` / `167` | **`29,2 %`** / **`45,9 %`** / `34,1 %` | `+0,051` / `+0,540` / `+0,097` | `-0,115` / `-0,092` / `-0,064` | **`-0,063`** / **`+0,442`** / `+0,029` | **`-4,1`** / **`+43,3`** / `+4,9` | **`0,90`** / **`1,94`** / `1,05` | `28,0 %` / `23,3 %` / `17,2 %` |

**Kernbefund 1:** Der Live-`XRPUSDT`-Eindruck ist **real**: `< 2,2 %`-Stops zahlen unter `C1` fast das Doppelte der Fee-Drag (`-0,119R` vs. `-0,064R`), unter `C2` sogar **`-0,196R` pro Trade** (sodass die Era-2-Edge auf `PF 0,90` kippt!), und der **`2,2–3,0 %`-Bucket** trägt **50,5 % des gesamten 6-Jahres-Nettogewinns** (`+73,23R` von `+144,81R`, `PF 1,702`!). Gleichzeitig warnt der schwache `3,0–4,5 %`-Bucket (`avgGross +0,167R`, `PF 1,196`) sofort davor, Stops blind über `3,0 %` hinaus zu weiten!

### 2.2 Wick-Stop-Out-Rate („XRP-Effekt“ — streng in den `48` geschlossenen `1h`-Kerzen nach Stop-Out)

| Zeitraum | `S4B` Trades | `INITIAL_SL` Exits (`Anteil`) | Danach `>= +1,0R` (`48h`) | Danach **`>= +1,5R` (`48h`)** *(Anteil Init-SL / alle S4B)* | Danach `>= +2,0R` (`48h`) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **`Era 0 med180`** | `226` | `61` (`27,0 %`) | `21` (`34,4 %`) | **`16` (`26,2 %` / `7,1 %`)** | `12` (`19,7 %`) |
| **`Era 1 (2022–24)`** | `316` | `100` (`31,6 %`) | `37` (`37,0 %`) | **`25` (`25,0 %` / `7,9 %`)** | `17` (`17,0 %`) |
| **`Era 2 (2024–26)`** | `330` | `113` (`34,2 %`) | `32` (`28,3 %`) | **`24` (`21,2 %` / `7,3 %`)** | `19` (`16,8 %`) |
| **`48M (Era 1+2)`** | `646` | `213` (`33,0 %`) | `69` (`32,4 %`) | **`49` (`23,0 %` / `7,6 %`)** | `36` (`16,9 %`) |
| **`6Y Gesamt`** | **`872`** | **`274` (`31,4 %`)** | **`90` (`32,8 %`)** | **`65` (`23,7 %` / `7,5 %`)** | **`48` (`17,5 %`)** |

*Einordnung:* Fast **jeder vierte** per Initial-SL ausgestoppte `S4B`-Trade (`23,7 %`, bei `< 3,0 %` SL sogar `27,3–30,9 %`, bei `3,0–4,5 %` nur `18,6 %`!) erreicht innerhalb von `48h` doch noch `>= +1,5R` in Short-Richtung — bezogen auf alle `S4B`-Trades sind es **`7,5 %`** (~`11` Trades/Jahr).

### 2.3 Chandelier-Forensik (`MFE` vs. `Realized R` nach `+0,6R`-Aktivierung, `6Y` = `872` Trades)

- **Exit-Verteilung (`6Y C1`):** `INITIAL_SL` **`274`** (`31,4 %`, Ø `-1,085R`, `-297,29R`, Ø `MFE +0,227R`), **`TRAIL_SL`** **`587`** (`67,3 %`, WR `56,7 %`, Ø `+0,727R`, **`+426,60R`**, Ø `MFE +2,427R`), **`TIME_STOP 120h`** **`10`** (`1,1 %`, WR `80,0 %`, Ø `+1,567R`, `+15,67R`, Ø `MFE +2,424R`), `EOD` `1`.
- **Profit-Giveback nach `+0,6R`-Aktivierung (`597 / 872 = 68,5 %` aktiviert):**
  - **`TRAIL_SL` (`n = 587`):** `100 %` gaben Buchgewinn ab; Ø `MFE` nach Aktivierung `+2,427R` → Ø realisiert `+0,811R` brutto / `+0,727R` netto (`C1`, `+0,672R` `C2`); Median-Giveback exakt **`1,600R` brutto** (`1,677R` netto `C1`, Summe `997,99R` netto — exakt die `1,6R`-Chandelier-Konstruktion!).
  - **`TIME_STOP` (`n = 10`):** Ø `MFE` `+2,424R` → realisiert `+1,636R` brutto / `+1,567R` netto (`C1`), Giveback `+0,857R`.
- **Regime-Verteilung (`6Y C1`):** `BEAR_LOW_BREADTH` **`762`** Tr. (`WR 39,8 %`, Ø `+0,185R`, `+140,85R`, `PF 1,367`, Wick `23,4 %`) vs. `NEUTRAL_CHOP` **`110`** Tr. (`WR 34,6 %`, Ø `+0,036R`, `+3,96R`, `PF 1,065`, Wick `25,7 %`; unter `C2` **`-2,78R`, `PF 0,957`**!).

---

## 3. Schritt 2 — Ergebnismatrix der 3 Varianten (6 Jahre, `10k`-Bootstrap)

### 3.1 Gekoppeltes `v8.0-LEAN`-Gesamtportfolio (`$2.000 C1` — 3 Ären & 48M + `C2` Stress)

| Variante | `Era 0` `SR / R / cDD / G5` | `Era 1` `SR / R / cDD / G5` | `Era 2` `SR / R / cDD / G5` | `48M C1` `N / skip / WR / Fee-R / Wk15 / cDD [iDD] / UW / G5` | `48M C2` `SR / R / cDD / G5` | `$700` `ΔSR C1 / C2` | Gate `(a)/(b)` |
| :--- | :---: | :---: | :---: | :--- | :---: | :---: | :---: |
| **`BASE`** | `1,040 / +57,0 / 9,6 / 0,21` | `0,813 / +53,4 / 12,1 / 2,04` | `1,490 / +92,5 / 11,7 / 0,19` | `1097 / 0 / 38,4 / -86,6 / 23,0 / 12,1 [12,6] / 175d / 0,78` | `0,703 / +90,7 / 13,8 / 2,67` | `0 / 0` | **BASE** |
| **`V1_F0_C18`** | `1,029 / +57,9 / 9,7 / 0,39` | `0,750 / +50,7 / 13,4 / 2,99` | `1,589 / +105,8 / 12,8 / 0,27` | `1049 / 0 / 37,4 / -82,7 / 24,9 / 13,4 [14,2] / 365d / 0,94` | `0,772 / +103,8 / 15,2 / 3,02` | `+0,030 / +0,040` | ❌ / ❌ |
| **`V1_F0_C2`** | `0,851 / +49,1 / 10,9 / 0,71` | `0,572 / +39,1 / 14,4 / 4,44` | `1,750 / +121,2 / 11,7 / 0,14` | `1008 / 0 / 37,3 / -78,8 / 26,5 / 14,4 [15,4] / 389d / 1,05` | `0,785 / +110,2 / 17,1 / 3,22` | `+0,037 / +0,049` | ❌ / ❌ |
| **`V1_F0_C16pATR25`** | **`1,180`** / `+66,6 / 9,2 / 0,21` | `0,749 / +49,2 / 12,7 / 2,49` | **`1,628`** / `+106,5 / 12,2 / 0,23` | `1064 / 0 / 38,4 / -83,9 / 24,9 / 12,7 [13,5] / 357d / 0,86` | `0,768 / +102,3 / 14,6 / 2,77` | `+0,043 / +0,055` | ❌ / ❌ |
| **`V1_F25_C16`** | `1,033 / +56,0 / 9,0 / 0,19` | `0,728 / +46,1 / 12,2 / 2,01` | **`1,644`** / `+104,6 / 10,7 / 0,11` | `1060 / 0 / 38,9 / -77,9 / 20,4 / 12,2 [12,8] / 310d /` **`0,49`** | `0,792 / +101,2 / 13,7 /` **`1,97`** | `+0,058 / +0,078` | ❌ / ❌ |
| **`V1_F25_C18`** | `1,038 / +58,5 / 9,7 / 0,43` | `0,712 / +46,3 / 10,0 / 2,64` | `1,634 / +107,0 / 10,2 / 0,17` | `1008 / 0 / 38,4 / -73,8 / 21,4 / 10,2 [11,0] / 365d / 0,64` | `0,823 / +106,5 / 12,8 / 2,21` | `+0,052 / +0,089` | ✅ / ❌ |
| **`V1_F25_C2`** | `0,821 / +47,3 / 10,2 / 0,81` | `0,556 / +36,5 / 11,3 / 3,83` | **`1,857`** / `+124,8 / 10,2 / 0,13` | `972 / 0 / 38,2 / -70,8 / 23,0 / 11,3 [12,6] / 289d / 0,65` | `0,875 / +116,4 / 13,7 / 2,15` | `+0,100 / +0,148` | ✅ / ❌ |
| **`V1_F3_C16`** | `1,036 / +56,8 / 8,8 / 0,21` | `0,533 / +31,6 / 10,4 / 2,69` | `1,460 / +89,7 / 10,9 / 0,21` | `1025 / 0 / 38,5 / -70,8 / 20,7 / 10,9 [11,2] / 254d / 0,71` | `0,618 / +76,3 / 13,3 / 2,15` | `-0,154 / -0,097` | ❌ / ❌ |
| **`V2_W12_B025_C16`** | `0,756 / +36,4 / 8,6 / 0,16` | `0,748 / +45,0 / 9,7 / 1,00` | `1,572 / +105,9 / 10,6 / 0,07` | `969 / 297 / 39,3 / -73,4 / 19,4 / 10,6 [11,3] / 189d / 0,22` | `0,802 / +104,4 / 12,3 / 1,25` | `+0,026 / +0,086` | ✅ / ❌ |
| **`V2_W12_B025_C16pATR25`** | **`1,228`** / `+61,2 / 7,6 / 0,01` | `0,755 / +46,5 / 9,2 / 1,34` | `1,627 / +109,8 / 9,3 / 0,08` | `951 / 297 / 40,0 / -71,9 / 20,1 /` **`9,3 [10,1]`** `/ 173d / 0,37` | `0,848 / +110,7 /` **`10,7`** `/ 1,25` | `+0,064 / +0,128` | ✅ / ❌ |
| **`V2_W12_B05_C16`** | `0,810 / +38,2 / 8,5 / 0,10` | `0,718 / +43,1 / 10,0 / 1,10` | `1,618 / +105,7 / 10,2 / 0,05` | `952 / 336 / 39,6 / -71,5 / 19,5 / 10,2 [10,5] / 213d / 0,26` | `0,815 / +103,5 / 11,8 / 0,95` | `+0,030 / +0,095` | ✅ / ❌ |
| **`V2_W12_B05_C16pATR25`** | `1,111 / +54,4 / 8,7 / 0,08` | `0,781 / +47,7 / 10,1 / 1,26` | `1,637 / +106,3 / 9,5 / 0,07` | `931 / 336 / 39,6 / -69,9 / 19,9 / 10,1 [10,8] / 171d /` **`0,26`** | **`0,861`** / `+109,6 / 11,2 /` **`0,99`** | `+0,051 / +0,137` | ✅ / ✅ *(C ❌!)* |
| **`V2_W24_B05_C16`** | `0,525 / +22,5 / 10,8 / 0,18` | `0,044 / +2,7 / 15,2 / 2,47` | `1,524 / +84,8 / 9,4 / 0,02` | `837 / 668 / 38,2 / -61,2 / 17,8 / 15,2 [15,6] / 776d / 0,27` | `0,447 / +49,1 / 21,0 / 1,03` | `-0,313 / -0,195` | ❌ / ❌ |
| **`V3_YNG_B025_C16`** | `1,005 / +53,7 / 8,9 / 0,20` | `0,656 / +41,0 / 12,6 / 2,64` | `1,406 / +88,7 / 12,8 / 0,33` | `1086 / 53 / 37,5 / -85,2 / 23,1 / 12,8 [13,1] / 190d / 1,13` | `0,587 / +75,3 / 14,4 / 3,55` | `-0,125 / -0,121` | ❌ / ❌ |
| **`V3_YNG_B05_C16`** | `0,942 / +49,9 / 10,1 / 0,22` | `0,677 / +42,4 / 12,1 / 2,60` | `1,361 / +85,5 / 12,8 / 0,35` | `1078 / 73 / 37,6 / -84,1 / 22,3 / 12,8 [13,1] / 192d / 1,09` | `0,584 / +74,3 / 14,4 / 3,42` | `-0,134 / -0,124` | ❌ / ❌ |
| **`V3_YNG_B05_C16pATR25`** | `1,002 / +54,6 / 9,5 / 0,23` | `0,586 / +37,1 / 10,9 / 3,12` | `1,612 / +107,3 / 12,2 / 0,22` | `1047 / 73 / 37,7 / -81,5 / 23,4 / 12,2 [12,8] / 189d / 0,98` | `0,705 / +92,4 / 13,8 / 3,03` | `-0,045 / -0,017` | ❌ / ❌ |
| **`V3_YNG_CMIT_B05_C16`** | `0,914 / +48,8 / 10,1 / 0,27` | `0,729 / +46,1 / 12,1 / 2,67` | `1,383 / +88,3 / 12,8 / 0,40` | `1084 / 54 / 37,7 / -84,9 / 22,4 / 12,8 [13,0] / 190d / 1,16` | `0,616 / +80,2 / 14,3 / 3,59` | `-0,102 / -0,093` | ❌ / ❌ |

*Hinweis:* `V1` wählte als besten reinen Chandelier-Puffer **`V1_F0_C16pATR25` (`1,6R + 0,25×ATR_1h`)** (höchstes Mittel `mean(SR_C1, SR_C2) = 0,977` ggü. `BASE 0,924`), der anschließend für `V2` und `V3` gegengeprüft wurde. Vollständige `30`-Varianten-Daten inkl. `$700 C1/C2` liegen in der JSON-Ausgabe; `V1_F25_C16pATR25` fiel auf `SR 1,124` (`-0,020`), alle `V1_F3_*` auf `0,979..1,047`, alle `V2_W24_*` auf `0,813..1,018`, alle `V3_*` auf `1,016..1,111`. **Kein Kill-Switch (`0` KS)** in irgendeiner Zelle.

### 3.2 `S4B_XSEC` Standalone (`$2.000 C1 / C2`) + `Gap-Match %` + Regime-Effekt

| Variante | `N` / `skip` / `Gap %` | `WR` | `Ø Net-R` | `48M C1` `Total R / Fee-R / Wk15 / SR / cDD / G5` | `48M C2` `SR / R` | `Era 0 / 1 / 2` `SO-SR` | `48M BEAR / CHOP` `Total R (PF)` |
| :--- | :---: | :---: | :---: | :--- | :---: | :---: | :---: |
| **`BASE`** | `670 / 0 / —` | `37,6 %` | `+0,1380R` | `+92,49 / -58,53 / 22,1 % / 0,926 / 13,6 % / 0,13 %` | `0,537 / +54,13` | `1,494 / 0,993 / 0,856` | `+86,3 (1,28)` / `+6,2 (1,12)` |
| **`V1_F0_C18`** | `622 / 0 / —` | `36,5 %` | `+0,1890R` | **`+117,56`** `/ -54,62 / 23,8 % /` **`1,097`** `/ 11,6 % / 0,17 %` | `0,763 / +81,81` | `1,580 / 0,972 / 1,220` | `+112,1 (1,38)` / `+5,5 (1,10)` |
| **`V1_F0_C2`** | `586 / 0 / —` | `36,7 %` | **`+0,2312R`** | **`+135,48`** `/ -51,18 / 25,3 % /` **`1,181`** `/ 10,9 % / 0,24 %` | **`0,882 / +101,98`** | `1,272 / 0,963 / 1,404` | `+120,7 (1,41)` / `+14,8 (1,27)` |
| **`V1_F0_C16pATR25`** | `637 / 0 / —` | `38,1 %` | `+0,1755R` | **`+111,83`** `/ -55,78 / 23,8 % /` **`1,080`** `/ 11,4 % / 0,13 %` | `0,727 / +75,30` | **`1,642 / 1,000 / 1,158`** | `+102,6 (1,35)` / `+9,2 (1,17)` |
| **`V1_F25_C16`** | `637 / 0 / —` | `38,3 %` | `+0,1511R` | `+96,23 / -50,12 / 20,2 % / 0,969 / 12,3 % / 0,07 %` | `0,636 / +63,37` | `1,399 / 0,981 / 0,957` | `+74,2 (1,26)` / **`+22,0 (1,48)`** |
| **`V1_F3_C16`** | `601 / 0 / —` | `37,9 %` | `+0,1153R` | `+69,32 / -42,97 / 20,2 % / 0,746 / 13,1 % / 0,15 %` | `0,440 / +41,15` | `1,491 / 0,751 / 0,741` | `+62,1 (1,23)` / `+7,2 (1,17)` |
| **`V2_W12_B05_C16`** | `507 / 336 / —` | **`40,0 %`** | `+0,1976R` | `+100,20 / -42,57 / 18,0 % / 1,035 / 12,2 % / 0,01 %` | `0,744 / +72,30` | `1,347 / 1,094 / 0,978` | `+89,6 (1,41)` / `+10,6 (1,28)` |
| **`V2_W12_B05_C16pATR25`** | `491 / 336 / —` | `39,9 %` | `+0,1862R` | `+91,41 / -41,19 / 18,3 % / 0,945 / 12,7 % / 0,01 %` | `0,662 / +64,41` | **`1,680 / 1,138`** / `0,755` | `+80,9 (1,37)` / `+10,5 (1,28)` |
| **`V3_YNG_B025_C16`** | `654 / 53 / 68,1 %` | `36,4 %` | `+0,1180R` | `+77,19 / -56,83 / 22,5 % / 0,789 / 15,2 % / 0,26 %` | `0,410 / +39,94` | `1,417 / 0,868 / 0,709` | `+72,2 (1,24)` / `+5,0 (1,10)` |
| **`V3_YNG_B05_C16pATR25`** | `614 / 73 / 68,1 %` | `36,8 %` | `+0,1452R` | `+89,14 / -53,08 / 22,1 % / 0,904 / 13,4 % / 0,15 %` | `0,550 / +54,37` | `1,385 / 0,732 / 1,065` | `+78,4 (1,27)` / `+10,7 (1,21)` |
| **`V3_YNG_CMIT_B05_C16`** | `650 / 54 / 76,2 %` | `36,9 %` | `+0,1142R` | `+74,21 / -56,16 / 21,0 % / 0,763 / 14,4 % / 0,25 %` | `0,384 / +37,41` | `1,257 / 0,773 / 0,753` | `+71,0 (1,24)` / `+3,3 (1,06)` |

### 3.3 Qualität der durch `GUARD-2 > 4,5 %` geskippten Trades (`V2` / `V3` Counterfactual vs. Baseline Standalone)

- **`V2_W12_B025`:** `48M`: `297` Skips (`151` gefüllt in `BASE` → `WR 39,7 %`, **`+0,2867R`, `+43,29R`, `PF 1,588`!!**); `Era 0`: `127` Skips (`65` gefüllt → `+0,1476R`, `+9,60R`, `PF 1,278`).
- **`V2_W12_B05`:** `48M`: `336` Skips (`174` gefüllt → `WR 37,9 %`, **`+0,2091R`, `+36,39R`, `PF 1,407`!!**); `Era 0`: `144` Skips (`74` gefüllt → `+0,1333R`, `+9,87R`, `PF 1,246`).
- **`V2_W24_B05`:** `48M`: `668` Skips (`334` gefüllt → `+0,1210R`, `+40,42R`, `PF 1,237`); `Era 0`: `269` Skips (`134` gefüllt → `+0,2698R`, `+36,16R`, `PF 1,582`).
- **`V3_YNG_B025` / `B05`:** `48M`: `53` / `73` Skips (`32` / `36` gefüllt → `+0,0952R` / `+0,1176R`, `+3,05R` / `+4,23R`, `PF 1,23` / `1,26`).
  *`V2` schneidet also gezielt hochprofitable Trend-Setups ab (`PF 1,41–1,59`), die im `BASE` mehr R pro Trade verdienen als die behaltenen!*

---

## 4. Kritisches Anti-Overfit-Audit (Zerlegung, Matched Pairs & Plateaus)

### 4.1 Warum `V2_W12_B05_C16pATR25` trotz `A+B` klar `NO-GO` ist

1. **`Skip`-Effekt vs. `Widening`-Effekt vs. `E1`-Verdrängung:**
   - **`BASE + V2_W12_SKIP_ONLY`** *(nur die 336 Skips, unveränderter `BASE`-SL & `1,6R`)* **verschlechtert** das Portfolio: `CP48 C1` **`+145,92R → +133,80R` (`-12,12R`, `SR 1,144 → 1,111`, `cDD 12,09 → 12,71 %`)**, `C2 SR 0,703 → 0,674`, `Era 0 SR 1,040 → 0,878`, `SO48 +92,49R → +84,97R`.
   - **Matched-Pair auf den `n = 159` wirklich geweiteten Trades (`V2_W12_B05_C16`):** WR `40,3 % → 44,0 %`, `InitSL 48 → 45`, `Gross +42,48 → +46,27R`, `Fee -15,60 → -11,79R`, **`Net +27,05 → +34,99R (+7,94R)`**.
   - **`E1_PURE`-Interaktion im Coupled-Portfolio:** Bei `V2_W12_B05_C16pATR25` (`+8,01R` Gesamt-Lift ggü. `BASE`) stammen **`+5,44R` (`68 %`) von `E1_PURE` (`58,15R → 63,59R`)**, weil `S4B` `175` Slots geräumt hat! In `SO48` bleibt `V2_W12_B05_C16pATR25` sogar **unter `BASE`** (`+91,41R` vs. `+92,49R`).
2. **Brutaler Single-Point-Peak im `W`-Plateau (`buf = 0,50`, `1,6R+0,25×ATR`, `2k`-Bootstrap):**

| `W` | `6h` | `8h` | `10h` | **`12h`** | `14h` | `16h` | `18h` | `20h` | `24h` |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `Skip (48M)` | `81` | `148` | `263` | `336` | `387` | `446` | `501` | `558` | `668` |
| **`CP48 C1 SR`** *(BASE `1,144`)* | `1,089` | `0,936` | `1,112` | **`1,220`** | `1,096` | `1,023` | `1,152` | `1,040` | `0,821` |
| **`CP48 C2 SR`** *(BASE `0,703`)* | `0,683` | `0,522` | `0,721` | **`0,861`** | `0,730` | `0,656` | `0,780` | `0,672` | `0,467` |
| **`SO48 SR`** *(BASE `0,926`)* | `0,929` | `0,715` | `0,807` | **`0,945`** | `0,699` | `0,533` | `0,813` | `0,634` | `0,411` |

**7 von 8 Nachbarn fallen unter `BASE`.** Klassisches Overfitting an einer einzelnen Lookback-Stunde — **eindeutiges `NO-GO`**.

### 4.2 Matched-Pair-Antwort auf `XRPUSDT`: Zahlt sich ein enger `2,5 %`-Floor aus?

| Matched-Pair (`BASE` vs. `V1_F25_C16`, exakt identische Signale) | `n` | `WR` | `InitSL` | `Gross-R` | `Fee-Drag (R)` | **`Net-R` (`Δ`)** |
| :--- | ---: | :---: | :---: | :---: | :---: | :---: |
| **`baseSL < 2,5 %` (`48M C1`)** | `235` | `37,9 % → 40,0 %` | `74 → 71` | `+59,90 → +67,80` (`+7,90`) | `-26,47 → -21,55` (**`+4,92`**) | `+33,42 → +46,21` (**`+12,79R`**) |
| **`baseSL < 2,5 %` (`48M C2 Stress`)** | `235` | `35,7 % → 38,3 %` | `74 → 71` | `+59,90 → +67,80` (`+7,90`) | `-43,66 → -35,54` (**`+8,12`**) | `+16,24 → +32,22` (**`+15,98R`**) |
| **`baseSL < 2,5 %` (`Era 0 C1`)** | `31` | `41,9 % → 41,9 %` | `10 → 10` | `+9,11 → +20,67` (`+11,56`) | `-3,37 → -2,86` (`+0,51`) | `+5,86 → +17,87` (**`+12,01R`**) |

**Warum trotzdem `NO-GO` für `V1_F25`?** Im Portfolio frisst Slot-Verdrängung (`670 → 637` Trades in `SO48`, da weitere SLs länger laufen) den Großteil des Matched-Pair-Vorteils wieder auf (`SO48` nur `+3,74R`, `Era 0 SO -5,37R`!), `Era 1` fällt um **`-0,085 SR`**, und bereits **`0,5 pp` weiter (`3,0 %`-Floor)** stürzt `48M C1 SR` auf **`1,007`** ab — kein robustes Plateau!

### 4.3 Feines `V1_F0` Chandelier-Plateau (`kein SL-Floor`, `0 Skips`, `C1 $2k`, `2k`-Bootstrap)

| `trailR` | `1,4R` | `1,5R` | **`1,6R` (BASE)** | `1,7R` | `1,8R` | `1,9R` | `2,0R` | `2,2R` | `2,4R` | `1,6R+0,25ATR` |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **`SO48 Total R (exTop3)`** | `59,9 (38,0)` | `88,4 (64,8)` | **`92,5 (67,4)`** | `111,2 (82,6)` | `117,6 (89,1)` | `117,6 (89,2)` | **`135,5 (106,5)`** | `121,6 (91,3)` | `99,9 (70,0)` | `111,8 (83,2)` |
| **`SO48 SR` / `SO_E0 SR`** | `0,664 / 1,632` | `0,918 / 1,458` | **`0,926 / 1,494`** | **`1,071 / 1,673`** | `1,097 / 1,580` | `1,073 / 1,398` | `1,181 / 1,272` | `1,072 / 1,291` | `0,878 / 1,091` | **`1,080 / 1,642`** |
| **`CP48 Net-R` (`E1 / S4B`)** | `100,6 (59/42)` | `140,6 (60/80)` | **`145,9 (58/88)`** | `157,4 (58/100)` | `156,5 (52/105)` | `151,0 (44/107)` | `160,4 (36/125)` | `152,5 (40/112)` | `133,3 (40/93)` | `155,8 (58/98)` |
| **`CP48 SR` / `cDD` (`UW`)** | `0,871 / 11,3 %` | `1,127 / 11,4 %` | **`1,144 / 12,1 %`** | **`1,195 / 12,8 %`** | `1,166 / 13,4 %` | `1,111 / 14,0 %` | `1,164 / 14,4 %` | `1,115 / 12,0 %` | `0,978 / 14,0 %` | **`1,186 / 12,7 %`** |

**Ehrlichstes Learning der gesamten Studie:**
- Nicht der *Initial-SL* (`V2` / `V3`), sondern der **laufende `1,6R`-Chandelier-Puffer (`V1_F0`)** zeigt das einzige wirklich ruhige, ausreißer-freie **Standalone-Plateau** (`1,7R–2,0R` bzw. `1,6R+0,25×ATR_1h`, `exTop3` steigt um `+15,2R` bis `+39,1R`!).
- **Trotzdem bleibt es aktuell strikt `NO-GO` für Live**, weil **(1)** im gekoppelten Dual-Sleeve-Portfolio die längeren Haltedauern `MaxDD` (`12,09 % → 12,71–14,42 %` `C1`, `13,83 % → 14,55–17,11 %` `C2`), `G5` (`0,78 % → 0,86–1,05 %`), **`MaxUW` (`175d → 357–389d`)** und die **`E1`-Verdrängung (`+58,2R → +35,7R` bei `2,0R`)** verschlechtern, **(2)** `Era 1` gekoppelt in allen Fällen leicht fällt (`0,813 → 0,749`), und **(3)** alle 6 Jahre bereits entsiegelt sind.

---

## 5. Konkrete Empfehlung & ADR-Notiz

1. **Produktion (`v8.0-LEAN`) 100 % unverändert lassen** — `S4B_XSEC` behält `ATR 2,5× [2 %..8 %]`, `GUARD-2 <= 4,5 %` und `0,6R / 1,6R` Chandelier (`BAR_1H_MARK`).
2. **Kein Nach-Tuning an `V2` (Swing-High) oder `V3` (FVG-Gap-Stop)** — `V3` ist auf `1h`-Ebene empirisch widerlegt (`0/10` Varianten positiv), `V2` ist ein klassischer `W=12h`-Peak mit destruktiven `GUARD-2`-Skips (`PF 1,41–1,59`).
3. **Einziger legitimer Zukunfts-Kandidat (erst mit frischen Forward-Daten ab `2027-H2` prüfen!):** Die schlanke, skip-freie Beobachtungs-Hypothese **`S4B Chandelier 1,7R` / `1,6R + 0,25×ATR_1h`** *(oder alternativ `2,5 %`-Floor allein unter `C2`-Gebührenstress)* — **strikt erst nach neuem, unberührtem Out-of-Sample-Material**, niemals per Post-Unseal-Promotion!
