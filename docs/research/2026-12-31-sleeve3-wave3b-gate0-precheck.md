# Apex `v8.0-LEAN` — Sleeve-3 Gate-0 Runde 3B (`K13-F`, `K13-G`, `K13-H` vs. Champion `K13-A`) — NUR Era 2

> **Datum:** `2026-12-31` | **Branch:** `research/sleeve3-wave3b-gate0-precheck` (Basis: `research/sleeve3-wave3-gate0-precheck`, `62837a3`)
> **OOS- & Governance-Status:** **STRIKT ERA 2 ONLY** (`2024-12-01 .. 2026-11-30`, exakt `730` Kalendertage, `1:1` identisch zu Wave-3A `K13-A`; Warmup kausal ab `2024-08-01` ohne jegliche Auswertung `< 2024-12-01`). **Era 1 OOS (`2022-12..2024-11`) und Era 0 (`2021–2022`) wurden NICHT angefasst.** `docs/research/trial_register.json` bleibt unverändert auf **`K = 12`** eingefroren.
> **Skripte & Tests:** [`scripts/research/fetch_paxg_xaut_era2_spot.py`](../../scripts/research/fetch_paxg_xaut_era2_spot.py), [`scripts/research/wave3b_gate0_lib.py`](../../scripts/research/wave3b_gate0_lib.py), [`scripts/research/run_wave3b_gate0.py`](../../scripts/research/run_wave3b_gate0.py), [`tests/sleeve3Wave3bGate0Causality.test.ts`](../../tests/sleeve3Wave3bGate0Causality.test.ts).

---

## Executive Summary — 4er-Kopf-an-Kopf-Vergleich (Era 2, `2024-12-01..2026-11-30`, `730d`)

Alle Spot-Overlays laufen `1:1` auf demselben **`30 %` freie-Cash-Spot-Topf**, identischen Era-2-Tagen (`730d`), identischem Bybit-VIP-0-Kostenmodell (**`C1 = 24 bps` RT**, **`C2 = 40 bps` RT**, `0 bps` Funding, `0 %` `INV_03`-Konflikt), identischer UTA-Isolated-Margin- und `SAFE-04`-Kopplung (`10.000` Block-Bootstrap-Iterationen, `seed = 42`) gegen `v8.0-LEAN`.

| Kandidat / Benchmark (Era 2, `730d`) | Typ / Takt / Pot | Standalone (`C1 24 bp` bzw. `0 bp`) | Gekoppelt **`C1` (`$2.000`)** (`Ret / SR / HAC-t / DD / UW / G5`) | Gekoppelt **`C2` (`$2.000`)** (`Ret / SR / DD / UW / G5`) | `corr(DD >= 5%)` / Min. Free USDT (`$700`) | **Gate-0-Urteil** |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: |
| **`v8.0-LEAN` pur** *(Baseline)* | Dual-Sleeve Perp (`0,5 %` Risk) | — | `+51,84 %` (`$3.037`) / **`1,463`** / `2,001` / `11,41 %` / `189d` / `0,18 %` | `+34,92 %` (`$2.698`) / **`1,071`** / `13,65 %` / `232d` / `0,76 %` | — / `$664,19` (`89,9 %`) | *Baseline* |
| **`BH30 (50/50 BTC/PAXG)`** | Statisch `15 % BTC + 15 % PAXG` | `-0,19 %` (`-0,39R`, `SR 0,020`, `DD 13,92 %`) | `+55,29 %` (`$3.106`) / `1,408` / `2,235` / `9,05 %` / `163d` / `0,10 %` | `+36,09 %` (`$2.722`) / `1,007` / `12,68 %` / `264d` / `0,71 %` | `-0,0816` / `$451,72` (`59,8 %`) | *Benchmark* |
| **`BH30 (100 % PAXG)`** | Statisch `30 % PAXG` *(Hindsight-Ref)* | `+11,09 %` (`+22,17R`, `SR 0,537`, `DD 17,08 %`) | `+70,55 %` (`$3.411`) / `1,602` / `2,448` / `12,87 %` / `258d` / `0,26 %` | `+50,04 %` / `1,227` / `18,05 %` / `274d` / `1,04 %` | `-0,0370` / — | *Benchmark* |
| **`K13-A` Wrapper 1** *(Baseline-Champion)* | `1x` Spot `15/15 BTC/ETH`, Donchian `40/20` + `2,5×ATR20` SL (`7,5 Ep./y`) | **`+1,57 %`** (`+3,91R`, `exT2 -14,32R`, `SR 0,138`, `DD 9,46 %`) | `+53,95 %` (`$3.079`) / `1,405` (`-0,058`) / `1,869` / **`8,97 %`** / `161d` / `0,57 %` | `+36,33 %` (`$2.727`) / `1,032` / **`11,51 %`** / `276d` / `1,99 %` | `-0,0745` / `$451,79` (`57,2 %`, `0` Blocks) | **`PROMOTE_TO_K13`** *(#2 Bull-Gegenpol)* |
| **`K13-F` (`Wed 20 % VC`)** *(Neuer Era-2-Sieger)* | `1x` Spot `BTC/PAXG(XAUT)/USDT` `30 %`, `4/8/12W` DM + `20 %` Vol-Cap (`3,5 Ep./y`) | **`+11,18 %`** (**`+22,20R`**, `exT2 -3,54R`, **`SR 0,864`**, **`DD 7,54 %`**) | **`+69,37 %`** (`$3.387`) / **`1,715`** (**`+0,252`**) / **`2,540`** / **`9,35 %`** / **`138d`** / **`0,04 %`** | **`+49,63 %`** (`$2.993`) / **`1,332`** (**`+0,261`**) / **`12,04 %`** / `282d` / **`0,32 %`** | **`-0,0818`** / **`$496,66`** (`62,1 %`, `0` Blocks) | **`PROMOTE_TO_K13`** *(#1 Favorit)* |
| **`K13-G` (`PIT40_LOW_VOL`)** | `1x` Spot `PIT-40` `Q1` Low-Vol (`30d`, `LONG`-Only; Wrapper: Top-5 + `EMA50`) | `Q1 (0 bp)`: **`-61,54 %`** (`SR -0,521`, `DD 68,0 %`) / Wrapper `EMA50`: **`-9,41 %`** (`-19,08R`) | Top-5 pur: `+25,65 %` / `0,655` / `DD 13,11 %` / `407d` / `G5 6,46 %` — `EMA50`: `+39,26 %` / `1,103` | Top-5 pur: `SR 0,327`, `DD 19,70 %` — `EMA50`: `SR 0,720`, `DD 14,06 %` | `-0,1177` / `$460,47` | **`DEAD_SIGNAL`** |
| **`K13-H` (`MONDAY_ASIA`)** | `15m` `BTC/ETH` `00:00–01:00 UTC` Mom (`0` Param.), `+8h` Peak (`105` Mon.) | `0 bp`: `+0,151 %` (`PF 1,263`, **BTC `-0,094 %`**) → `HL 6 bp`: `exT3 +0,002 %` (`t 0,70`) → `Bybit 15 bp`: `+0,0005 %` | *Kein gekoppelter Lauf (Schicht 1 + 3 durchgefallen)* | *Bybit `12,5–15 bp`: `exT3 = -0,063 %..-0,088 %` negativ* | `$700` `0,001 BTC` Drops `24,8–48,6 %` / `INV_03` `4,3–6,7 %` | **`DEAD_SIGNAL`** |

**Kurzfazit:** Von den drei neuen Kandidaten aus Runde 3B scheiden **`K13-G`** (akademischer `Q1-Q5`-Spread ist zu `150–187 %` reiner `Q5`-Junk-Verfall, `Q1` `LONG`-Only verliert `-58 %..-62 %`) und **`K13-H`** (primäre `1h`-Regel auf BTC bei `0 bps` negativ, Placebo durch Donnerstag/Freitag gebrochen, selbst auf Hyperliquid `6 bps` fällt `exTop3` auf `+0,2 bps`) sauber und endgültig als **`DEAD_SIGNAL`** aus. **`K13-F` (`BTC/Gold` Dual Momentum + `20 %` Vol-Cap)** liefert dagegen den stärksten Gate-0-Befund aller bisherigen Sleeve-3-Wellen (`C1 SR 1,463 → 1,715`, `MaxDD 11,41 % → 9,35 %`, `MaxUW 189d → 138d`, `G5 0,18 % → 0,04 %`, `0` UTA-Blocks bei `$700`, `r = 0,9952` Parität zu live handelbarem Bybit Spot `XAUTUSDT`) — mit dem ehrlichen Vorbehalt, dass Era 2 ein starker Gold-Bullen- und Krypto-Bärenmarkt war (`PAXG +37,1 %`, `BTC -38,2 %`), sodass **erst der gemeinsame Lockbox-Unseal von `{K13-F (K=13), K13-A (K=14)}` auf Era 1 & Era 0** entscheidet, wie sich Cross-Asset-Defensive (`K13-F`) gegen reinen Krypto-Trend (`K13-A`) im Bullenmarkt schlägt.

---

## 1. Block 1: `K13-F` — `BTC / Gold` Dual Momentum + `20 %` Vol-Cap (`1x` Spot)

### 1.1 Daten-Audit & Bybit-Spot-Operabilität (`PAXGUSDT` vs. `XAUTUSDT`)

- **Lokaler Befund:** `PAXGUSDT` (und `XAUTUSDT`) waren nicht in `ohlcv_1d_pit_symbols_48m.csv.gz` (`92` Krypto-Perp-Symbole) enthalten.
- **Börsen-Realität (live per API geprüft):** **Bybit Spot listet `PAXGUSDT` überhaupt nicht** (`list: []`). Bybit Spot listet stattdessen **`XAUTUSDT`** (`Trading`, Tether Gold, `minOrderQty = 0,00001`, `minOrderAmt = $5`, Median-Tagesumsatz `$9,54 Mio.`), allerdings erst ab **`2025-04-11`**.
- **Gate-0-Datenquelle:** Über [`scripts/research/fetch_paxg_xaut_era2_spot.py`](../../scripts/research/fetch_paxg_xaut_era2_spot.py) wurden streng kausal für **`2024-08-01..2026-11-30`** (Era 2 + `12W`-Warmup, **keine** Era-1/0-Daten geladen) heruntergeladen:
  - **Binance Spot `PAXGUSDT` `1D`:** `852 / 852` Tageskerzen, **`0` Lücken**, Median-Tagesumsatz `$16,99 Mio.` (Gate-0-Primärserie).
  - **Bybit Spot `XAUTUSDT` `1D`:** `599 / 599` Tageskerzen (`2025-04-11..2026-11-30`), **`0` Lücken**.
- **Tracking- & Strategie-Parität `PAXGUSDT` vs. `XAUTUSDT` (`599d` Overlap, `2025-04-11..2026-11-30`):**
  - Tagesrendite-Korrelation (Pearson): **`r = 0,99521`**, mittlere Tagesabweichung `-0,043 bps/d`, annualisierter Tracking-Error `2,629 %`, mittlere Preis-Basis `-21,17 bps`, kumulierte Rendite **`PAXG +10,707 %` vs. `XAUT +10,684 %`** (`-2,3 bps` über 20 Monate).
  - **Direkter Strategie-Test auf dem `510d`-Overlap nach `12W`-Warmup (`2025-07-09..2026-11-30`, `C1 24 bps`):**
    - `BTC / PAXGUSDT`: **`+5,50 %`** (`+11,53R`, `SR +0,626`, `MaxDD 7,54 %`, `5` Episoden)
    - `BTC / XAUTUSDT`: **`+5,77 %`** (`+12,07R`, `SR +0,666`, `MaxDD 7,51 %`, `5` Episoden)
  - **Fazit Datenqualität:** Binance `PAXGUSDT` ist ein hochpräziser historischer Proxy für live auf Bybit Spot handelbares `XAUTUSDT`.

### 1.2 Schicht 1 & 2 — Vol-Cap-Vergleich, Gewichtsanatomie & Wochentags-Robustheit (`Era 2`, `30 %` Spot-Topf)

Regel (1-Shot, `3` Parameter, kein Grid): Wöchentliches Rebalancing (primär **Mittwoch `00:00 UTC`**), gleichgewichteter `4W / 8W / 12W`-Composite (`28d / 56d / 84d`), wähle Asset mit höherem Score falls `> 0 %`, sonst `100 % USDT`, skaliert über `sleeve_scale = min(1.0, vol_cap / rv_12w)` (`84d` tägliche `ddof=1` Vol × `sqrt(365)`). Bei Verbleib im selben Asset wird ausschließlich das Notional-Delta (`>= $5`) gehandelt (kein künstlicher Churn).

| `K13-F`-Variante (`30 %` Topf, `104` Rebalances) | `0 bp` Gross SO | `C1 (24 bp)` SO (`Ret / Net-R / exT2 / SR / DD`) | Effektive Gewichte (`BTC` Tage / Aktiv-Ø / Unbed.-Ø \| `PAXG` Tage / Aktiv-Ø / Unbed.-Ø \| `Cash`-Tage) | Gekoppelt `C1 $2k` (`Ret / SR / DD / UW / G5`) | Gekoppelt `C2 $2k` (`Ret / SR / DD / UW / G5`) | `Dürre 1` / `Dürre 2` SO |
| :--- | ---: | :--- | :--- | :--- | :--- | :---: |
| **`Wed 20 % VC`** *(Primär)* | `+11,61 %` | **`+11,18 %`** / `+22,20R` / `-3,54R` / **`0,864`** / **`7,54 %`** (`7` Ep., `79` Ord.) | `BTC`: `41,2 %` / **`14,55 %`** / `6,00 %` \| `PAXG`: `43,2 %` / **`25,58 %`** / `11,04 %` \| `Cash`: `15,6 %` | **`+69,37 %`** / **`1,715`** / `9,35 %` / **`138d`** / **`0,04 %`** | **`+49,63 %`** / **`1,332`** / `12,04 %` / `282d` / **`0,32 %`** | `+5,74 %` / `+0,27 %` |
| **`Wed 30 % VC`** *(Diagnostik)* | `+10,48 %` | `+9,96 %` / `+20,20R` / `-6,01R` / `0,640` / `9,93 %` (`7` Ep., `79` Ord.) | `BTC`: `41,2 %` / `21,80 %` / `8,99 %` \| `PAXG`: `43,2 %` / `29,10 %` / `12,56 %` \| `Cash`: `15,6 %` | `+67,78 %` / `1,628` / **`8,74 %`** / **`138d`** / `0,08 %` | `+48,04 %` / `1,256` / `13,20 %` / `264d` / `0,53 %` | `+6,74 %` / `+0,06 %` |
| **`Wed Uncapped (30 %)`** *(Diagnostik)* | `+8,34 %` | `+7,75 %` / `+16,22R` / `-8,32R` / `0,436` / `12,63 %` (`7` Ep., `78` Ord.) | `BTC`: `41,2 %` / `29,94 %` / `12,34 %` \| `PAXG`: `43,2 %` / `30,13 %` / `13,00 %` \| `Cash`: `15,6 %` | `+64,77 %` / `1,513` / `9,81 %` / `264d` / `0,18 %` | `+45,08 %` / `1,151` / `14,65 %` / `274d` / `0,74 %` | `+7,52 %` / `-0,76 %` |
| **`Mon 20 % VC`** *(Robustheit)* | `+12,04 %` | `+11,59 %` / `+23,03R` / `-3,60R` / `0,891` / `8,54 %` (`7` Ep., `77` Ord.) | `BTC`: `43,2 %` / `14,43 %` / `6,23 %` \| `PAXG`: `42,2 %` / `25,78 %` / `10,88 %` \| `Cash`: `14,7 %` | `+70,29 %` / `1,737` / `9,25 %` / `138d` / `0,04 %` | `+50,38 %` / `1,353` / `12,60 %` / `282d` / `0,26 %` | `+6,85 %` / `+0,41 %` |
| **`Thu 20 % VC`** *(Wed-24h-Close-Check)* | `+13,60 %` | `+13,15 %` / `+26,02R` / `-1,96R` / `1,035` / `6,54 %` (`7` Ep., `76` Ord.) | `BTC`: `40,3 %` / `14,41 %` / `5,81 %` \| `PAXG`: `45,1 %` / `25,44 %` / `11,46 %` \| `Cash`: `14,7 %` | `+72,15 %` / `1,774` / `9,20 %` / `138d` / `0,05 %` | `+52,21 %` / `1,391` / `12,42 %` / `276d` / `0,23 %` | `+5,14 %` / `+0,98 %` |

**Kernbefunde & ehrlicher Lügendetektor zu `K13-F`:**
1. **Saubere Vol-Cap-Physik & Gewichtsanatomie:** Ja — der `20 %`-Vol-Cap drückt aktives BTC tatsächlich auf **`14,55 %` Ø-Gewicht** (`6,0 %` ungedeckelt über alle Tage) und Gold auf **`25,58 %` Ø-Gewicht** (`11,0 %` über alle Tage). Genau das wirkt in Era 2 **streng monoton positiv**: `Uncapped → 30 % VC → 20 % VC` hebt Standalone-Sharpe (`0,436 → 0,640 → 0,864`), halbiert Standalone-MaxDD (`12,63 % → 9,93 % → 7,54 %`), hebt Coupled-`C1`-Sharpe (`1,513 → 1,628 → 1,715`) und senkt `G5` (`0,18 % → 0,08 % → 0,04 %`). Selbst ungecappt schlägt `K13-F` noch `v8.0-LEAN` pur, `K13-A` und `BH30 (50/50 BTC/PAXG)`.
2. **Kein Wochentags-Artefakt:** Montag (`SR 1,737`), Mittwoch (`1,715`) und Donnerstag (`1,774`) liegen extrem eng beieinander — alle drei zeigen identische `138d` `C1`-MaxUW und `0,04–0,05 %` `G5`. Der gesamte 2-Jahres-Fee-Drag unter `C1 (24 bps)` beträgt winzige **`0,43 pp`** (`+11,61 % → +11,18 %`).
3. **UTA- & Kleinkapital-Tauglichkeit (`$700` & `$2.000`):** **`0` UTA-Margin-Blocks**, **`0` Spot-Lot-Drops**, **`minFree = $496,66` (`62,14 %` Equity)** bei `$700` — noch `+$45` mehr Free-USDT-Puffer als `K13-A` (`$451,79` / `57,2 %`).
4. **DER ENTSCHEIDENDE ERA-2-VORBEHALT (Warum der Lockbox-Unseal auf Era 1 & Era 0 zwingend ist!):**
   - Zerlegt man die `7` Episoden von `K13-F wed_vc20`, stammen **100 % der Era-2-Gewinne aus den `3` `PAXGUSDT`-Episoden (`+28,63R` / `+$300,10`: `2025-02..05 +8,60R`, `2025-09..2026-03 +17,14R`, `2026-08 +2,89R`)**, während die `4` `BTCUSDT`-Episoden netto **`-6,43R` (`-$76,54`)** verloren (2 späte Bärenmarkt-Whipsaws `2026-04..06 -4,36R` und `2026-08..11 -4,82R`).
   - Dennoch ist `K13-F` **KEIN schlichter Gold-Klon**: Gegenüber statischem `BH30 (100 % PAXG)` (`+11,09 %`, `DD 17,08 %`, `SR 0,537`, gekoppelt `DD 12,87 %`, `UW 258d`, `G5 0,26 %`) erzielte `K13-F` exakt dieselbe Rendite (`+11,18 %`) bei **weniger als halbem Drawdown (`7,54 %`)**, **`-3,52 pp` niedrigerem Portfolio-DD (`9,35 %`)** und **`-120d` kürzerer Underwater-Phase (`138d`)**, weil der `> 0 %`-Cash-Filter den `-36,1 %`-Gold-Einbruch 2026 weitgehend aussaß.
   - **Kritischer Vergleich zu `K13-A` in den 2 Era-2-Dürren:** Während der exakten Krypto-Rallye-Dürren von `v8.0-LEAN` lieferte `K13-A` **`+9,65 %`** (Dürre 1) und **`+3,01 %`** (Dürre 2), während `K13-F` dort nur **`+5,74 %`** und **`+0,27 %`** lieferte (weil `20 %` Vol-Cap BTC auf `~14,6 %` drosselt und ETH fehlt). In `C2` verlängert sich `K13-F`s MaxUW zudem durch die 2026er BTC-Whipsaws (`2026-02-12..11-20`, `282d` vs. `232d` pur), obwohl `C2 SR` um `+0,261` und `C2 DD` um `-1,61 pp` besser werden.
   - **Verdict Block 1 (`K13-F`):** **`PROMOTE_TO_K13`** — #1 Shortlist-Favorit für das blinde Lockbox-Unseal!

---

## 2. Block 2: `K13-G` — `PIT-40` Low-Volatility-Anomalie (`LONG`-Only, Era 2)

### 2.1 Schicht 1 — Roh-Physik (`0 bps`, strikt kausales `in_pit40 == 1`, inkl. Delistings `FTMUSDT` & `TONUSDT`)

Alle aktiven Krypto-PIT-40-Coins (`min/med/max = 39/40/40` je Stichtag, `0` Stablecoins, `0` TradFi, inklusive beider realer Era-2-Delistings `FTMUSDT` `2025-01-10` und `TONUSDT` `2026-06-15`, die kausal in `Q4`/`Q5` gehalten und am Delisting-Tag zwangsgeschlossen wurden) wurden nach realisierter kausaler `30d`-Volatilität in 5 gleichgewichtete Quintile (`Q1` niedrigste Vol .. `Q5` höchste Vol) sortiert:

| Quintil (`0 bps`, Era 2 `730d`) | **`14d`-Rebal:** Cum Ret | `14d` Ann Vol / **`SR`** | `14d` MaxDD / `UW` / **`exTop3`** | **`30d`-Rebal:** Cum Ret | `30d` Ann Vol / **`SR`** | `30d` MaxDD / `UW` / **`exTop3`** |
| :--- | ---: | :---: | :---: | ---: | :---: | :---: |
| **`Q1` (Lowest 30d-Vol)** | **`-58,07 %`** | `57,5 %` / **`-0,465`** | `67,34 %` / `722d` / **`-74,36 %`** | **`-61,54 %`** | `58,5 %` / **`-0,521`** | `68,01 %` / `722d` / **`-79,99 %`** |
| **`Q2`** | `-76,90 %` | `76,9 %` / `-0,564` | `83,19 %` / `722d` / `-87,58 %` | `-73,68 %` | `77,8 %` / `-0,466` | `81,29 %` / `722d` / `-88,57 %` |
| **`Q3`** | `-85,28 %` | `83,4 %` / `-0,724` | `88,59 %` / `722d` / `-91,46 %` | `-83,74 %` | `83,5 %` / `-0,666` | `88,15 %` / `722d` / `-93,09 %` |
| **`Q4`** | `-88,24 %` | `90,2 %` / `-0,727` | `90,06 %` / `723d` / `-94,09 %` | `-89,50 %` | `89,9 %` / `-0,793` | `91,21 %` / `723d` / `-95,23 %` |
| **`Q5` (Highest 30d-Vol)** | **`-92,70 %`** | `102,2 %` / `-0,763` | `94,42 %` / `722d` / `-96,55 %` | **`-87,24 %`** | `105,4 %` / **`-0,447`** | `90,31 %` / `722d` / `-96,19 %` |
| **`EW_ALL` (PIT-40 Equal-Weight)** | `-82,44 %` | `78,8 %` / `-0,704` | `85,59 %` / `722d` / `-89,94 %` | `-79,87 %` | `79,3 %` / `-0,608` | `83,48 %` / `722d` / `-90,63 %` |
| **`Q1 - Q5` Spread (Long/Short)** | `+90,29 %` | `SR +0,833` | `DD 56,68 %` | `-10,14 %` | `SR +0,254` | `DD 67,74 %` |
| *Referenz `BTC` 100 % BH (`0 bp`)* | **`-38,24 %`** | `43,2 %` / **`-0,342`** | `52,97 %` / `420d` | — | — | — |
| *Referenz `PAXG` 100 % BH (`0 bp`)* | **`+37,07 %`** | `25,1 %` / **`+0,754`** | `36,12 %` / `306d` | — | — | — |

### 2.2 Die beiden Pflicht-Lügendetektoren & diagnostischer Wrapper-Check

1. **Lügendetektor #1 — Klon-Check & Spread-Zerlegung (vernichtender Befund):**
   - **Spread-Attribution (`Q1 - Q5`):** Die Log-Rendite-Zerlegung beweist eindeutig, dass **`149,7 %`** (`14d`) bzw. **`186,6 %`** (`30d`) des akademischen `Q1-Q5`-Spreads ausschließlich aus dem **Totalverfall von `Q5` (`-87 %..-93 %`)** stammen, während **`Q1` selbst negativ beiträgt (`-49,7 %` bzw. `-86,6 %`)**! Das Short-Leg (`Q5`-Verfall) schöpft unser bestehender **`S4B_XSEC` SHORT** bereits ab — auf der `LONG`-Only-Seite existiert kein positiver Faktor.
   - **Klon-Check `{BTC, ETH, TRX, BNB, PAXG}`:** `31,27 %` (`14d`) bzw. `30,82 %` (`30d`) aller `Q1`-Coin-Tage entfallen allein auf `{BTC, BNB, ETH}` (`TRX` und `PAXG` sind nicht im Era-2-PIT-40). `BTCUSDT` ist an **100 % aller Rebalance-Tage** in `Q1` (`12,50 % = 1/8` der `Q1`-Slots), gefolgt von `BNBUSDT` (`11,3–11,5 %`), `LTCUSDT` (`8,6–9,9 %`), `XRPUSDT` (`7,9 %`), `ETHUSDT` (`6,9–7,5 %`) und dem später delisteten `TONUSDT` (`6,5–6,7 %`). `Q1` ist strukturell nichts anderes als `BTC + BNB + ETH`, verwässert mit blutenden Dino-Alts.
2. **Lügendetektor #2 — Benchmark-Check:** `Q1` (`-58,1 % / -61,5 %`, `SR -0,465 / -0,521`, `DD 67–68 %`) verliert katastrophal gegen simples `BTC` (`-38,2 %`, `SR -0,342`), `PAXG` (`+37,1 %`, `SR +0,754`), `K13-A` (`+1,57 %`) und `K13-F` (`+11,18 %`). Auf `30d`-Rebalancing ist nicht einmal die Sharpe-Reihenfolge monoton (`Q5 -0,447 > Q1 -0,521`).
3. **Schicht-2/3-Gegenprobe (`30 %` Spot Top-5 niedrigste 30d-Vol, `30d`-Rebal, `C1 24 bps`):**
   - **Pur:** Standalone **`-19,91 %` (`-40,69R`, `SR -0,641`, `DD 24,86 %`)**, zieht `v8.0-LEAN` von `+51,84 %` (`SR 1,463`, `G5 0,18 %`) auf `+25,65 %` (`SR 0,655`, `UW 407d`, **`G5 6,46 %` — BRICHT `G5`-Gate!**).
   - **Mit `Close > EMA(50)` Trend-Gate:** Selbst mit Cash-Fallback verliert der Wrapper **`-9,41 %` (`-19,08R`, `SR -0,637`)** und senkt `v8.0-LEAN` auf `+39,26 %` (`SR 1,103`, `DD 11,92 %`).
- **Verdict Block 2 (`K13-G`):** **Endgültiges `DEAD_SIGNAL`** — ab in den ADR-Friedhof.

---

## 3. Block 3: `K13-H` — `Monday Asia Open` Intraday-Trend (`15m` `BTCUSDT` & `ETHUSDT`, Era 2)

### 3.1 Schicht 1 — Roh-Physik & Pflicht-Wochentags-Placebo (`0 bps`, `bybit_micro_pit48m_15m.sqlite`)

Eingefrorene `0`-Parameter-1-Shot-Regel (per `/grillme` A2): Beobachte strikt geschlossene `15m`-Kerzen **`00:00–01:00 UTC`** (`Close(00:45) > Open(00:00) → LONG`, sonst `SHORT`), Entry am `01:00 UTC` Open, Exit bei `+4h/+8h/+12h/+24h` (`n = 210` Montags-Signale = `105` Montage × `2` Coins vs. `n = 1.040` Di–Sa-Placebo-Signale). Ergänzend Sensitivitäts-Check `23:00–01:00 UTC` (`2h`).

| Fenster & Horizont (`0 bps`) | **Montag ALL** (`Mean / Med / PF / exTop3 / t`) | **Di–Sa Placebo** (`Mean / PF`) | **Welch-t** (`Mo vs Di–Sa`) | Montag **`LONG`** / **`SHORT`** (`Mean / PF`) | Montag **`BTC`** / **`ETH`** (`Mean / PF`) | Beste(r) Nicht-Montag-Wochentag(e) |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **`1h (00–01)` `+4h`** *(Primär)* | `+0,0913 %` / `-0,019 %` / `1,198` / **`-0,0075 %`** / `+0,84` | `-0,0993 %` / `0,756` | `+1,68` | `+0,099 %` (`1,27`) / `+0,083 %` (`1,15`) | **`+0,001 %` (`1,00`)** / `+0,181 %` (`1,35`) | `Fri +0,032 %` |
| **`1h (00–01)` `+8h`** *(Primär)* | `+0,1505 %` / `+0,092 %` / `1,263` / `+0,0623 %` / `+1,17` | `-0,0696 %` / `0,871` | `+1,61` | `+0,145 %` (`1,34`) / `+0,157 %` (`1,22`) | **`-0,094 %` (`0,83`)** / `+0,395 %` (`1,67`) | **`Thu +0,149 % (PF 1,321)`** *(identisch!)* |
| **`1h (00–01)` `+12h`** *(Primär)* | `+0,0066 %` / `+0,077 %` / `1,009` / **`-0,0789 %`** / `+0,05` | `-0,0609 %` / `0,904` | `+0,45` | `+0,110 %` (`1,18`) / `-0,105 %` (`0,88`) | **`-0,230 %` (`0,68`)** / `+0,243 %` (`1,32`) | — |
| **`1h (00–01)` `+24h`** *(Primär)* | **`-0,1211 %`** / `-0,131 %` / `0,887` / `-0,2809 %` / `-0,60` | `-0,1003 %` / `0,905` | `-0,09` | `-0,062 %` (`0,93`) / `-0,185 %` (`0,85`) | **`-0,260 %` (`0,72`)** / `+0,018 %` (`1,01`) | — |
| *`2h (23–01)` `+4h`* *(Check)* | `+0,1624 %` / `+0,152 %` / `1,382` / `+0,0654 %` / `+1,50` | `-0,0472 %` / `0,876` | `+1,86` | `+0,163 %` (`1,43`) / `+0,162 %` (`1,34`) | `+0,107 %` (`1,30`) / `+0,218 %` (`1,44`) | `Thu +0,085 %` |
| *`2h (23–01)` `+8h`* *(Check)* | `+0,1846 %` / `+0,118 %` / `1,332` / `+0,0969 %` / `+1,44` | `+0,0276 %` / `1,056` | `+1,15` | `+0,173 %` (`1,36`) / `+0,198 %` (`1,31`) | `+0,104 %` (`1,23`) / `+0,266 %` (`1,40`) | **`Fri +0,246 % (1,46)` & `Thu +0,214 % (1,50)` > Mon!** |
| *`2h (23–01)` `+12h / +24h`* | `+0,059 %` / **`-0,128 %`** (`exT3 -0,025 % / -0,272 %`) | `-0,028 %` / `-0,061 %` | `+0,58 / -0,30` | — | — | — |

### 3.2 Schicht 3 — Reibungs-Wasserfall & Operativer Check (`$700`-Lots & `INV_03`)

| Montag-Signal (Peak-Horizonte) | **`0 bp` Gross** (`Mean / PF / exTop3`) | **`Hyperliquid 6 bp` RT** (`Mean / PF / exTop3 / t`) | **`Bybit VIP-0 12,5 bp` RT** (`Mean / PF / exTop3`) | **`Bybit VIP-0 15,0 bp` RT** (`Mean / PF / exTop3`) |
| :--- | :---: | :---: | :---: | :---: |
| **`1h (00–01)` `+4h`** *(Primär)* | `+0,0913 %` / `1,198` / `-0,0075 %` | `+0,0313 %` / `1,064` / **`-0,0675 %`** / `t +0,29` | **`-0,0337 %`** / `0,936` / `-0,1325 %` | **`-0,0587 %`** / `0,891` / `-0,1575 %` |
| **`1h (00–01)` `+8h`** *(Primär)* | `+0,1505 %` / `1,263` / `+0,0623 %` | `+0,0905 %` / `1,150` / **`+0,0023 %`** (`PF 1,004`) / `t +0,70` | `+0,0255 %` / `1,040` / **`-0,0627 %`** | **`+0,0005 %`** / `1,001` / **`-0,0877 %`** |
| *`2h (23–01)` `+4h`* *(Check)* | `+0,1624 %` / `1,382` / `+0,0654 %` | `+0,1024 %` / `1,226` / **`+0,0054 %`** (`PF 1,012`) / `t +0,95` | `+0,0374 %` / `1,077` / **`-0,0596 %`** | `+0,0124 %` / `1,025` / **`-0,0846 %`** |
| *`2h (23–01)` `+8h`* *(Check)* | `+0,1846 %` / `1,332` / `+0,0969 %` | `+0,1246 %` / `1,214` / `+0,0369 %` (`PF 1,062`) / `t +0,97` | `+0,0596 %` / `1,097` / **`-0,0281 %`** | `+0,0346 %` / `1,055` / **`-0,0531 %`** |

- **Operative Realität (`$700` Bybit & `INV_03`):**
  - **`$700` `0,001 BTC` Lot-Drop-Quote:** **`24,8 %`** Drops bei fix `15 %` Notional (`$105`, sobald `BTC > $105k`), **`48,6 %`** Drops bei `0,5 %` Risk / `4 %` SL (`$87,50`), `0 %` erst ab `>= 20 %` (`$140`) Intraday-Notional (`<= 2,5 %` SL). (`ETHUSDT` `0,01 ETH`: `0 %` Drops.)
  - **`INV_03`-Overlap:** `4,29 %` (`+8h`) bis `5,71 %` (`+24h`) gegen `E1_PURE` bzw. `6,67 %` bis `8,10 %` gegen gesamt `v8.0-LEAN` — moderat, nicht der primäre Killer.
- **Warum `DEAD_SIGNAL` (und NICHT `PARK_HYPERLIQUID_ONLY`):**
  1. In der vorab eingefrorenen `1h`-Primärregel ist **`BTCUSDT` selbst bei `0 bps` negativ (`-0,094 %`, `PF 0,831`)**, kein einziger Horizont ist statistisch signifikant (`t <= 1,17`, `Welch-t <= 1,68`), Donnerstag liefert bei `+8h` exakt dasselbe Ergebnis wie Montag (`+0,149 %` vs. `+0,150 %`), und auf **Hyperliquid `6 bps`** schrumpft der `exTop3`-Rest auf **`+0,0023 %` (`+0,2 bps`, `PF 1,004`, `t = +0,70`)**.
  2. Auf **Bybit VIP-0 (`12,5–15 bps`)** ist **`exTop3` über ALLE Horizonte beider Fenster negativ (`-0,028 %` bis `-0,158 %`)**.
  3. Selbst im `2h`-Check schlagen **Freitag (`+0,246 %`) und Donnerstag (`+0,214 %`) den Montag (`+0,185 %`)** — das widerlegt eine echte Montags-Anomalie.
- **Verdict Block 3 (`K13-H`):** **Endgültiges `DEAD_SIGNAL`** — nicht für Hyperliquid parken.

---

## 4. Finale Shortlist-Empfehlung für das einmalige, blinde Lockbox-Unseal

Nach nun **15+ systematisch geprüften Sleeve-3-Hypothesen** über Phase C und Wellen 1, 2, 3A & 3B ist das Feld restlos geklärt. Alle Perp-Alts-, Mikrostruktur-, Carry-, Low-Vol- und Intraday-Ideen sind empirisch tot. Übrig bleiben **genau 2 strukturell komplementäre, produktionssaubere `1x`-Spot-Finalisten** auf identischer `30 %`-Spot-Architektur (`0 bp` Funding, `0 %` `INV_03`, `0` UTA-Blocks bei `$700`):

| Lockbox-Slot | Eingefrorene 1-Shot-Spezifikation (0 weiteres Tuning!) | Strukturelle Rolle | Era-2-Beweis (Bärenmarkt) | Was Era 1 OOS (`2023–2024`) & Era 0 (`2021–2022`) jetzt blind entscheiden müssen |
| :---: | :--- | :--- | :--- | :--- |
| **`K = 13`** *(Favorit #1)* | **`K13-F` (`BTC_GOLD_DUAL_MOMENTUM_VOLCAP`)**: `1x` Spot `30 %` Topf (`BTCUSDT` / `PAXGUSDT` [live `XAUTUSDT`] / `USDT`), wöchentlich **Mittwoch `00:00 UTC`**, `4W/8W/12W` Composite `> 0 %`, harter `20 %` `12W`-Vol-Cap | **Cross-Asset Macro Defense & Rotation** *(Krypto-Bär + Gold-Flucht + Cash-Schutz)* | **`C1 SR 1,463 → 1,715`**, `MaxDD 11,41 % → 9,35 %`, `UW 189d → 138d`, **`G5 0,04 %`**, `C2 SR 1,071 → 1,332` | Drosselt der `20 %`-Vol-Cap BTC im Krypto-Bullenmarkt (`2021`, `2023–24`) zu stark — und schützt der Cash-Filter im `2022`-Doppel-Bär? *(Binance `PAXGUSDT` `1D` lückenlos ab `2020-08-27` verfügbar!)* |
| **`K = 14`** *(Finalist #2)* | **`K13-A` Wrapper 1 (`MAJORS_1D_DONCHIAN_TREND`)**: `1x` Spot `30 %` Topf (`15 % BTC + 15 % ETH`), täglich `00:00 UTC` Donchian `40/20` + `2,5×ATR_1D(20)` Catastrophe-SL | **Reine Krypto-Bull-Konvexität** *(maximale Erfassung von `BTC/ETH`-Rallyes)* | Überlebt `-38 %/-55 %`-Bär positiv (`+1,57 %`, `+15,6 pp` über `BH30`), `MaxDD 8,97 %`, **Dürre 1 `+9,65 %`**, aber `C1 SR 1,405` (`-0,058`) | Liefert `K13-A` in den Bullenmärkten `2021` & `2023–24` den echten Rendite-/Sharpe-Lift über `v8.0-LEAN` pur, den ein Trendfolger braucht? |

### Klare Entscheidungsvorlage

1. **Empfohlener nächster Schritt (falls ein `1x` Bybit-Spot-Adapter für Sleeve 3 in Frage kommt):**
   - **EIN gemeinsamer, sauber preregistrierter Lockbox-Unseal für genau diese 2 Finalisten (`K = 13: K13-F`, `K = 14: K13-A`)** auf der unberührten **Era 1 OOS (`2022-12..2024-11`)** und **Era 0 (`2021–2022`, `med180`)** — im direkten Vergleich gegen **`v8.0-LEAN` pur** und statisches **`BH30`** (`50/50 BTC/PAXG` & `50/50 BTC/ETH`).
   - Danach endgültiges **Binär-Urteil (`GO` für maximal EINEN klaren Sieger, sonst `v8.0-LEAN` pur)** — keine weiteren Sleeve-3-Wellen, kein Nach-Tuning an Lockbox-Ergebnissen!
2. **Pragmatische Null-Aufwand-Alternative:** Falls kein neuer Bybit-Spot-Execution-Adapter gewünscht ist, bleibt **`v8.0-LEAN` pur (`K = 12`)** unverändert produktiv und geht direkt in Demo-Soak / VPS-Preflight.

---

## 5. Verifikation & Governance-Checkliste

- [x] **Strict Era-2 Only:** Ausschließlich `2024-12-01..2026-11-30` ausgewertet; Era 1 OOS & Era 0 blieben `100 %` versiegelt.
- [x] **`trial_register.json` unverändert auf `K = 12`** (automatisch per Unit-Test in `tests/sleeve3Wave3bGate0Causality.test.ts` abgesichert).
- [x] **Bug-zu-Test-Regressionen (`tests/sleeve3Wave3bGate0Causality.test.ts`):** Zero-Lookahead-Beweis für wöchentliches `K13-F` Dual-Momentum & `12W`-Vol-Cap (inkl. `<= 1x`-Clamp & Gap-Fail-Closed), kausales `PIT-40`-Vol-Quintil-Ranking ohne Delisting-/Survivorship-Bias (inkl. Stablecoin/TradFi-Ausschluss & kausalem Forced-Close), sowie UTC-Wochentags-Saisonalität & `15m`-Zero-Lookahead (`K13-H`).
- [x] **Minimal-invasiver Scope:** Keine Änderungen an `src/server/*`, `src/components/*`, `scripts/deploy.sh`, Radar oder Live-Adaptern.
