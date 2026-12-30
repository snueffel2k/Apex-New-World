# Phase-0 Pre-Registration Spec: Sleeve-3 Discovery Welle 1 (`K = 8, 9, 10`)

> **Datum:** 2026-12-30 (eingefroren **vor** dem ersten Backtest & **vor** Daten-Download)  
> **Branch:** `research/sleeve3-wave1-k8-k10` (Basis `origin/main` `ee6427e`, PR #17)  
> **Trial-Register-Stand:** `K = 7` unverändert; diese Welle reserviert exakt `K = 8, 9, 10`.  
> **Governance:** Striktes Lockbox-Protokoll — Phase 1 läuft ausschließlich auf **Era 2 (`2024-11-01 .. 2026-11-30`)** (bzw. bis `2026-12-01` analog kanonischer 48M-Full-Stack-Baseline). Era 1 (`2022-12-01 .. 2024-11-01`) und Era 0 (`2021-01-01 .. 2022-11-30`, Referenz **`med180` `+58,86R / SR 1,207 / MaxDD 9,73 %`**) bleiben versiegelt und werden pro Era-2-Überlebendem **exakt einmal** ohne Parameteränderung entsiegelt.

---

## 1. Gemeinsame Portfolio-, Kosten- & Ausführungsregeln

- **Kanonische Baseline:** `v8.0-LEAN` Full-Stack (`48M PIT-40`, `2022-12-01..2026-12-01`, `\$2.000` `C1_VIP0_BASE`: `+143,96R`, `avgPortR +0,1310R`, `PF 1,266`, `SR 1,167`, `HAC-t 2,165`, `MaxDD 12,64 %`, `G5 0,72 %`, `5/5 PASS`).
- **Primär-Coupling-Modus (`sleeve_evaluation_template.py` v2):** `SUBORDINATE_5` (Vergleich mit `FCFS_5`, `BULL_SLOT_6`, `UNCOUPLED`):
  - Globale Caps: `maxOpenSlots = 5`, `maxSameDir = 3`, `INV_03` One-Way-Symbol-Lock.
  - Sleeve-3-Caps (eingefroren in A4): **`s3_max_slots = 2`**, **`s3_max_same_dir = 2`** (bei `0,50 %` Risiko max. `-2,0R` gleichzeitiger Sleeve-3-Verlust → schützt gemeinsames `SAFE-04 -4,0R` Rolling-24h-Cap).
  - Für 2-Leg-Pairs (`H-S3-3`): **atomar `2` Slots** (`1 LONG` + `1 SHORT`, max. `1` Pair aktiv, All-or-Nothing gegen `INV_03` & freie Slots).
- **Kostenmodelle (exakt [`src/server/research/costModel.ts`](../../src/server/research/costModel.ts)):**
  - `C1_VIP0_BASE`: `BTC 12,5 / ETH-SOL 15,0 / Alts 24,0 bps` RT (50 % pro Leg).
  - `C2_POST_CASCADE`: `BTC 16,0 / ETH-SOL 22,0 / Alts 40,0 bps` RT (50 % pro Leg).
  - `C1_MAKER_TAKER_REALISTIC`: Maker `2,0 bps`, Taker `5,5 bps + Tier-Slippage (BTC 1,5 / ETH-SOL 2,5 / Alts 5,0 bps)`.
- **`15m`-Fill-Realismus (`bybit_micro_pit48m_15m.sqlite`, `Q2bp`, adverse-first):**
  - Binärer Entry-Check je Hypothese: `POST_ONLY` (Limit am Signal-Close, Fill-Bedingung `low <= limit * (1 - 2bp)` für LONG bzw. `high >= limit * (1 + 2bp)` für SHORT innerhalb TTL `60m` = 4× `15m`-Kerzen; Intrabar-SL-Check adverse-first ab Fill-Kerze) vs. `IOC_LIMIT` (sofortiger Taker-Fill am `open` der ersten `15m`-Folgekerze + Taker-Cost).
- **Kontogrößen & Lot-Step-Hygiene:** `\$2.000` & `\$700` mit realen `pit_instruments`-Specs (`minOrderQty`, `qtyStep`, `minNotionalValue`, `tickSize`, `M-20` Zero-Liq-Leverage `floor(55 / slDistPct)`).
- **Kausale Hygiene (Zero Lookahead):** Alle Indikatoren, Breadth-Werte, PIT-40-Masken, Funding-Raten und Microstructure-Werte nutzen ausschließlich `open_time + intervalMs <= signalTsMs` bzw. `ts <= signalTsMs`. Keine zukünftige `deliveryTimeMs`-Nutzung (`NEW-01` blockiert erst kausal wenn `signalTsMs >= deliveryTimeMs` oder fehlende aktuelle Daten).

---

## 2. Eingefrorene 1-Shot-Spezifikationen (`K = 8, 9, 10`)

### `H-S3-1` (`K = 8`) — Vektor C: Bull-Regime Relative-Strength Compression Breakout (`LONG`-Only)
- **Universum & Hygiene:** Aktives kausales PIT-40 (`in_pit40 == 1`), `fundingInterval > 120m` (`M-15`), `BTCUSDT` als Benchmark-Referenz verfügbar.
- **Regime-Gate (hart, 0 neue DoF):** `all40BullShare > 0,55` **UND** `maj10BullShare > 0,50` (streng kausal zum Signalzeitpunkt auf geschlossenen `1h`-Kerzen).
- **Auswertungs-Takt:** Jede geschlossene `4h`-Kerze (`00, 04, 08, 12, 16, 20 UTC`).
- **Signal-Definition (eingefroren, 3 echte numerische Parameter: `rsTopFrac = 0,25`, `volCompRatioMax = 0,75`, `breakoutBars = 18`):**
  1. **Querschnitts-Relative-Stärke (`14d` = 84 `4h`-Bars):** `RS_14d(s) = ret_14d(s) - ret_14d(BTCUSDT)` im **Top-Quartil (`Top 25 %`)** der am Zeitpunkt gültigen PIT-40-Symbole (und `ret_14d(s) > 0`).
  2. **Pre-Breakout-Volatilitäts-Kompression:** `ATR_6(4h) / ATR_42(4h)` (entspricht `24h / 168h` Wilder/SMA-TR-Verhältnis auf den vorangehenden geschlossenen Kerzen bis `t - 1`, sodass die Ausbruchskerze `t` sich nicht selbst disqualifiziert) **`<= 0,75`**.
  3. **4h-Range-Breakout:** `close[t] > max(high[t - 18 .. t - 1])` (`18` `4h`-Bars = `72h` High-Breakout).
  4. **Anti-Crowding-Funding:** Letzte bekannte realisierte 8h-Funding-Rate `<= +5,0 bps` (`+0,0005`).
- **Tie-Break bei Mehrfach-Signalen am selben `4h`-Bar:** Absteigend nach `RS_14d` (stärkster Leader zuerst).
- **Risiko & Exit:**
  - Risiko: **`0,50 %`** (`1,0R`), `M-20`-Zero-Liq-Leverage `floor(55 / slDistPct)`.
  - Initialer SL: `2,0 * ATR14(4h)` geklemmt auf **`[2,0 %, 6,0 %]`** (Signale mit rohem `slDistPct` außerhalb bleiben geklemmt wie bei `E1`/`S4B`).
  - Trailing-Stop: Chandelier **`0,6R` Aktivierung / `1,6R` Trail-Abstand** (exakt `v8.0-LEAN`-Mechanik, `BAR_1H_MARK` + Hardware-SL).
  - Time-Stop: **`120h`** (`5` Tage, signal-verankert).
- **Lokaler `±20 %`-Plateau-Check (nur auf Era 2):**
  - `rsTopFrac`: `0,20` / `0,30`
  - `volCompRatioMax`: `0,60` / `0,90`
  - `breakoutBars`: `14` / `22`
  - `slAtrMult`: `1,6` / `2,4`

---

### `H-S3-2` (`K = 9`) — Vektor A/B: 48M PIT-40 Leverage-Washout-Snapback (`LONG`-Only)
- **Universum & Hygiene:** Aktives kausales PIT-40 (`in_pit40 == 1`), `fundingInterval > 120m` (`M-15`), `15m`-Microstructure (`bybit_micro_pit48m_15m.sqlite` / 4h-Panel).
- **Anti-Delisting-Messer-Gate (hart, streng kausal):**
  - `all40BullShare > 0,40` (nicht im `BEAR_LOW_BREADTH`-Crash-Regime)
  - `30d`-Return des Coins (`180` `4h`-Bars) **`> -25,0 %`** (filtert sterbende/kollabierende Coins ohne Lookahead)
- **Auswertungs-Takt:** Jede geschlossene `4h`-Kerze (`00, 04, 08, 12, 16, 20 UTC`).
- **Signal-Definition (eingefroren, 3 echte numerische Parameter: `oiDrop24hMax = -8,0 %`, `basisMaxBps = -5,0 bps`, `acctRatioCeiling = 0,65`):**
  1. **Leverage-Washout (`24h` = 6 `4h`-Bars):** `oi_chg_24h_pct = (oi_close[t] / oi_close[t - 6] - 1) * 100 <= -8,0 %`.
  2. **Perp-Spot-Basis-Dislokation:** `premium_avg_bps[t] <= -5,0 bps` (Perp handelt mit klarem Abschlag zum Spot = Zwangsliquidation).
  3. **Retail-Anti-Crowding:** `acct_buy_ratio_avg[t] <= 0,65` **ODER** `acct_buy_ratio_24h_delta = acct_buy_ratio_avg[t] - acct_buy_ratio_avg[t - 6] <= 0,0` (kein blindes Retail-Dip-Buying-Crowding).
  4. **Stabilisierungs-Trigger:** Geschlossene `4h`-Kerze grün (`close[t] > open[t]`).
- **Tie-Break bei Mehrfach-Signalen am selben `4h`-Bar:** Stärkster kombinierter Washout (`-oi_chg_24h_pct - premium_avg_bps`).
- **Risiko & Exit:**
  - Risiko: **`0,50 %`** (`1,0R`), `M-20`-Zero-Liq-Leverage.
  - Initialer SL: `2,0 * ATR14(4h)` geklemmt auf **`[2,0 %, 7,0 %]`**.
  - Trailing-Stop: Chandelier **`0,6R` Aktivierung / `1,4R` Trail-Abstand**.
  - Time-Stop: **`72h`** (`3` Tage, signal-verankert).
- **Era-0-Spezialprotokoll (Binance `2021–2022`):** Transparente Aufspaltung in (a) Voll-Signal (`2021-12..2022-11`, ab Verfügbarkeit von Binance `metrics` mit OI-Korrelations-Disclaimer `r = +0,462`) und (b) Basis + `account_ratio` (`Spearman +0,805`, sowie reine Basis `2021-01..2022-11`).
- **Lokaler `±20 %`-Plateau-Check (nur auf Era 2):**
  - `oiDrop24hMax`: `-6,4 %` / `-9,6 %`
  - `basisMaxBps`: `-4,0 bps` / `-6,0 bps`
  - `acctRatioCeiling`: `0,52` / `0,78`
  - `slAtrMult`: `1,6` / `2,4`

---

### `H-S3-3` (`K = 10`) — Vektor D: Cross-Sectional Funding-Carry (`2-Leg Market-Neutral`)
- **Gate-0-Machbarkeits- & Gebühren-Audit (ZWINGEND trocken auf Era 2 vor jedem Backtest):**
  - Geprüft werden **beide** Pair-Strukturen auf dem kausalen PIT-40 (`fundingInterval > 120m` `M-15`):
    1. **Variante A (`Alt-Short` vs. `Alt-Long`):** Top-Funding-Short vs. Lowest-Funding-Long im PIT-40 (`4`-Leg `C1_VIP0_BASE` RT = **`48,0 bps`**, `3x`-Hürde = **`144,0 bps`**).
    2. **Variante B (`Alt-Short` vs. `BTCUSDT-Long`):** Top-Funding-Short vs. `BTCUSDT`-Long-Hedge (`4`-Leg `C1_VIP0_BASE` RT = **`36,5 bps`**, `3x`-Hürde = **`109,5 bps`**).
  - Gemessen auf Era 2 über Haltedauern `H = 7d` (`21` Settlements) und `H = 14d` (`42` Settlements) für kausale Eintritts-Spread-Schwellen (z. B. `7d`-Trailing-Avg-Funding-Spread oder aktueller 8h-Spread):
    - Realisierter kumulierter Netto-Funding-Carry (`bps`) vs. `3x` `C1_VIP0_BASE` RT-Fees (plus Vergleich `C1_MAKER_TAKER_REALISTIC`),
    - Preis-Basis-Risiko: `7d` / `14d` realisierte Pair-Return-StdDev (`bps`), Carry-to-PriceVol-Ratio, notwendiger Pair-SL für `0,50 %` Risiko vs. resultierendes Notional und erwarteter Carry in `R` pro Trade,
    - `\$700` & `\$2.000` `minOrderQty`/`qtyStep`/`minNotional`-Lot-Drop-Rate (`BTCUSDT` `0,001` BTC!) und Slot-Kosten (`2` Slots atomar).
  - **Harte Gate-0-Fast-Fail-Regel (eingefroren in A3):** Scheitert der realisierte 7d/14d-Netto-Carry an **`< 3x` `C1_VIP0_BASE` 4-Leg-RT-Fees (`144 / 109,5 bps`)**, ODER ist die Carry/Price-Vol-Struktur bei `0,50 %` Risiko unprofitabel, ODER liegen `\$700` Lot-Drops **`> 2 %`**, erfolgt sauberer **`FAST-FAIL`** mit vollständiger Beweis-Tabelle (kein Umbiegen in einen direktionalen `S4B`-Klon!).

---

## 3. Eingefrorene Abbruch- & Promotions-Gates (A5)

### Phase-1 Era-2-Unseal-Gate (Bedingung zum Entsiegeln von Era 1 & Era 0)
Ein Kandidat überlebt Phase 1 genau dann, wenn auf Era 2 (`2024-11..2026-11`) unter `C1_VIP0_BASE` (`\$2.000`) **alle** folgenden Bedingungen erfüllt sind:
1. Stichprobe: `n >= 25` Trades (`>= 15` Pairs bei `H-S3-3`).
2. Standalone-Edge: `Net Port-R > 0`, `PF >= 1,05`, `exTop3 Net-R > 0`.
3. Lokales `±20 %`-Plateau: **`>= 75 %`** der getesteten Parameter-Nachbarn bleiben `Net-R > 0`.
4. `15m`-Fill-Realismus (`Q2bp`): Mindestens eine der beiden Entry-Varianten (`POST_ONLY` oder `IOC_LIMIT`) hält `Net-R > 0` und `PF >= 1,05`.
5. Era-2-Kopplung (`SUBORDINATE_5`): Positiver Sharpe-Lift und `base_rej < 2,0 %`.

Jeder Kandidat, der eine dieser 5 Bedingungen verfehlt, wird sofort als **`FAST-FAIL`** beendet — Era 1 & Era 0 bleiben für ihn unberührt.

### Phase-2 Volles Promotions-Gate (unverändert streng)
Für alle Era-2-Überlebenden im einmaligen blinden Unseal (48M Full-Stack + Era 1 OOS + Era 0 `med180` `+58,86R / SR 1,207`):
- Standalone Era 2 **UND** blind Era 1 OOS: `Net-R > 0`, `PF >= 1,10` (`C1`), kein `C2`-Kollaps, `\$700` Lot-Drops `<= 1,0 %`.
- Gekoppeltes Portfolio (`SUBORDINATE_5`, 48M `C1`, `\$2.000`): `Sharpe-Lift >= +0,10` (`SR >= 1,27`), `avgPortR >= +0,12R`, `MaxDD <= 12,64 %`, `G5 P(DD>=25%) <= 1,0 %`, `DSR(K=10) >= 85 %`, `corr_all <= 0,30`, `corr_dd5 <= 0,15`, `base_rej < 2,0 %`, Underwater-Dürre `< 220d` (`C1`) / `< 280d` (`C2`).
- Era 0 (`2021–2022` gegen **`med180` `+58,86R / SR 1,207`**): Kein Kill-Switch (`DD < 20 %`), kein nennenswerter Drag.
