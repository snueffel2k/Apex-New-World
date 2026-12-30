# Flaw #4a & #4b Audit-Bericht: 48M PIT-40 `15m`-Microstructure & Event-basierte Portfolio-Kopplung (`Kit v2`)

> **Datum:** 2026-12-28  
> **Scope:**  
> - **Flaw #4a:** Empirische Retention-Probe, 2J-Cross-Exchange-Korrelations-Audit (Bybit vs. Binance Vision), Vollausbau der **48M PIT-40 `15m`-Microstructure-Datenbank** (`bybit_micro_pit48m_15m.sqlite.gz`), abgeleitete `4h`/`1D`- & Binance-Era-0-Panels sowie das verbindliche **2J-Fallback-Anti-Overfit-Protokoll**.  
> - **Flaw #4b:** Upgrade von [`scripts/research/sleeve_evaluation_template.py`](../../scripts/research/sleeve_evaluation_template.py) auf **v2** mit echtem event-basiertem Portfolio-Coupling-Simulator (`INV_03`, `maxOpenSlots=5`, `maxSameDir=3`, `SAFE-04 -4,0R` Rolling-24h & permanenter `25 %` DD Hard-Halt), `4`-Modi-Vergleich und deterministischer Paritäts-/Regressionstest-Suite ([`tests/sleeveEvaluationTemplate.test.ts`](../../tests/sleeveEvaluationTemplate.test.ts)).  
> **Governance-Bindung:** Keine Änderung an produktiver Live-Strategie-Logik; `docs/research/trial_register.json` bleibt unverändert bei **`K = 7`**.

---

## Teil A (Flaw #4a): Erweiterung der Microstructure-Datenbasis auf 48M PIT-40 + Era 0

### 1. Empirische Bybit-V5- & Binance-Vision-Retention-Probe

Die direkte Read-Only-Probe über alle relevanten Public-Endpunkte lieferte ein zentrales Ergebnis, das die bisherige Annahme („Bybit liefert nur 2 Jahre Account-Ratio“) **empirisch widerlegte**:

| Datenquelle / Endpunkt | Reales `min(timestamp)` | Granularität | Delisted-Support (`BIT`, `EOS`, `FTM`, `MATIC`, `RNDR`, `TON`, `BLZ`, `UNFI`) | Entscheidung |
| :--- | :--- | :--- | :---: | :--- |
| Bybit V5 `/v5/market/kline` | **`2022-11-01`** (bzw. Listing-Datum) | `15m` | **8/8 vollständig** | Kanonische 48M PIT-40 `15m`-DB |
| Bybit V5 `/v5/market/open-interest` | **`2022-11-01`** | `15m` | **8/8 vollständig** | Kanonische 48M PIT-40 `15m`-DB |
| Bybit V5 `/v5/market/premium-index-price-kline` | **`2022-11-01`** | `15m` | **8/8 vollständig** | Kanonische 48M PIT-40 `15m`-DB |
| Bybit V5 `/v5/market/account-ratio` (`period=15min`) | **`2022-11-01`** | **`15m`** (+ `1h`-View) | **8/8 vollständig** | **Kanonische 48M PIT-40 `15m`-DB (kein Era-1-Proxy nötig!)** |
| Binance Vision `premiumIndexKlines` | **`2021-01-01`** | `1h` / `1D` | Binance Era-0-PIT (`66` Symbole) | Era-0-Basis-Panel (`2021-01..2022-11`) |
| Binance Vision `daily/metrics` (`OI`, `count_long_short_ratio`) | **`2021-12-01`** | `5m` → `1h` / `1D` | Binance Era-0-PIT (`66` Symbole) | **Era-0-Proxy (`2021-12..2022-11`) nach `Spearman >= 0,70`-Gate** |

### 2. Cross-Exchange-Korrelations-Audit (2J-Overlap `2024-11..2026-10`, Bybit vs. Binance Vision)

Zur objektiven Prüfung, ob Binance Vision `metrics` als valider **Era-0-OOS-Proxy** taugt (Gate: gepoolter `Spearman >= +0,70` für Account-Ratio), wurden `8` repräsentative PIT-40-Coins über den 2-Jahres-Overlap gematcht:

| Signal / Feld-Mapping | Beobachtungen | Gepoolter **Spearman $\rho$** | Gepoolter **Pearson $r$** | Befund & Proxy-Bewertung |
| :--- | ---: | :---: | :---: | :--- |
| **Account Ratio:** Bybit `buy_ratio` vs. Binance `count_long_short_ratio / (1 + r)` | `22.656` (1h) | **`+0,8050`** | **`+0,8442`** | **PASS (`>= 0,70`)!** Beide sind account-count-gewichtet; sauberer Era-0-Proxy ab `2021-12`. |
| Account Ratio (Vergleich): Bybit `buy_ratio` vs. Binance `count_toptrader_ls` | `22.656` (1h) | `+0,7947` | — | Ebenfalls account-count-gewichtet, aber `2022` bei Binance lückenhaft. |
| Account Ratio (Vergleich): Bybit `buy_ratio` vs. Binance `sum_toptrader_ls` | `22.656` (1h) | `+0,4654` | — | **NICHT verwenden** (notional-gewichtet ≠ Bybit-Retail-Count!). |
| **Perp-Spot-Basis:** Daily Avg Premium Index (`bps`) | `5.344` (1D) | `+0,6692` | **`+0,7183`** | Solide Cross-Exchange-Kopplung (`SOL r=+0,812`, `AVAX \rho=+0,773`, `XRP \rho=+0,770`). |
| **Open Interest:** `24h` prozentuale OI-Änderung | `704` (1D) | `+0,4621` | `+0,5169` | Venue-spezifisches Wachstum (`BTC +0,648`, `XRP +0,605`, `ADA +0,559`) — für Era-0-Stresstests nur als Richtungs-/Extreme-Check nutzen, nicht als 1:1-Kalibrierungsquelle. |

### 3. Neu erzeugte Artefakte & Abdeckungs-Audit (100 % Survivorship-Free)

#### A. Standalone 48M PIT-40 `15m`-Datenbank ([`scripts/research/backfill-micro-pit48m-15m.py`](../../scripts/research/backfill-micro-pit48m-15m.py))
- **Datei:** `03_Raw_Market_Databases_SQLite/bybit_micro_pit48m_15m.sqlite.gz` (`703 MB` komprimiert / `2,1 GB` entpackt; `research_pit_48m.sqlite.gz` bleibt unberührt).
- **Zeitraum & Universum:** `2022-11-01 .. 2026-12-01` über **alle `92 / 92` PIT-40-Symbole** (inkl. aller `8` realen Delistings):
  - `micro_klines_15m`: **`10.634.630`** Zeilen (`92` Symbole)
  - `micro_open_interest_15m`: **`10.634.587`** Zeilen (`92` Symbole)
  - `micro_premium_index_15m`: **`10.634.669`** Zeilen (`92` Symbole)
  - `micro_account_ratio_15m`: **`10.634.588`** Zeilen (`92` Symbole) + abwärtskompatible `VIEW micro_account_ratio_1h`
- **Qualitäts-Gate:** **`0 / 92` Symbole unter `99,0 %` Abdeckung** auf irgendeiner der 4 Tabellen! Alle `8` Delistings sind lückenlos bis zum Delisting-Tag abgedeckt:
  - `BITUSDT` (`2022-11-01..2023-07-04`: `23.549` Zeilen/Tabelle)
  - `BLZUSDT` (`2022-11-01..2024-12-24`: `75.304–75.305`)
  - `EOSUSDT` (`2022-11-01..2025-05-21`: `89.509`)
  - `FTMUSDT` (`2022-11-01..2025-01-10`: `76.936–76.937`)
  - `MATICUSDT` (`2022-11-01..2024-09-06`: `64.840–64.841`)
  - `RNDRUSDT` (`2022-11-01..2024-07-22`: `60.425`)
  - `TONUSDT` (`2023-08-31..2026-06-15`: `97.830–97.833`)
  - `UNFIUSDT` (`2022-11-01..2024-11-04`: `70.504–70.505`)

#### B. Abgeleitete Cross-Sectional-Panels (`02_Market_Regime_And_Universe_Panels/`)
1. `microstructure_daily_oi_basis_ratio_pit48m.csv.gz` (`110.878` Zeilen, `5,6 MB`, erzeugt via [`scripts/research/build-micro-panels-pit48m.py`](../../scripts/research/build-micro-panels-pit48m.py)) — vollständige `1D`-Aggregation über alle `92` PIT-40-Symbole inkl. `in_pit40` / `in_e1_top15`-Flags.
2. `microstructure_4h_oi_basis_ratio_pit48m.csv.gz` (`664.742` Zeilen, `34,9 MB`) — vollständige `4h`-Aggregation über alle `92` PIT-40-Symbole für schnelle Intraday-Prototypen (Vektor A/B).
3. `microstructure_pit48m_coverage_audit.json` — maschinenlesbares Abdeckungs-Audit je Symbol.
4. `microstructure_binance_era0_1d_panel.csv.gz` (`42.859` Zeilen, `1,3 MB`) & `microstructure_binance_era0_1h_panel.csv.gz` (`1.028.461` Zeilen, `27,7 MB`, erzeugt via [`scripts/research/backfill-binance-era0-micro.py`](../../scripts/research/backfill-binance-era0-micro.py)) über alle `66` Era-0-PIT-Symbole:
   - `2021-01..2021-11`: `100,0 %` `premium_avg_bps` (Binance `metrics` startet erst ab Dez 2021).
   - `2021-12..2022-11`: **`98,2 %–100,0 %` `premium_avg_bps`**, **`95,6 %–100,0 %` `oi_close`**, **`95,2 %–99,9 %` `acct_buy_ratio_proxy_avg`** (`count_long_short_ratio / (1+r)`). *(Hinweis: Ein Binance-2022-Quell-Artefakt mit leeren Strings in `count_toptrader_ls` wurde im Parser sauber via `_opt_float()` abgefangen, sodass `oi_close` und `acct_buy_ratio_proxy_avg` verlustfrei erhalten blieben.)*

### 4. Verbindliches 2J-Fallback-Anti-Overfit-Protokoll (für nicht erweiterbare künftige Signale)

Für Vektor A (`OI` + `Perp-Spot-Basis`) und Vektor B (`Account Ratio`) steht ab sofort die **volle 48M PIT-40-Tiefe (`Era 1` + `Era 2`) plus Binance Era 0** zur Verfügung — damit ist die 2J-Era-2-Overfit-Falle für diese Vektoren geschlossen.

Für künftige externe Datenquellen, die sich **wirklich nicht** über 2 Jahre hinaus zurück-erweitern lassen (z. B. L2-Orderbook-Snapshots, Liquidations-Feeds oder Hyperliquid-native Mikrostruktur), gilt verbindlich dieses **Fallback-Protokoll**:
1. **Strikte PIT-40-Maske:** Signale dürfen auch auf 2J-Daten ausschließlich auf dem jeweiligen kausalen Monats-PIT-40-Universum (`pit40_monthly_schedule_48m.csv`) ausgewertet werden — niemals auf einer statischen heutigen Top-40-Liste.
2. **Strikter Y1 / Y2 Chronologischer Split:** Jahr 1 = einmalige Discovery, Jahr 2 = einmaliger blinder Holdout (kein Nachjustieren nach Holdout-Einsicht).
3. **Trial-Deckel:** Maximal **`1–2` vorregistrierte Hypothesen** pro Datenquelle; ehrliche Erhöhung von `K` in `docs/research/trial_register.json` (aktuell `K = 7` → ab `K = 8`).
4. **Harter Promotions-Deckel:** Ein rein 2J-validiertes Signal darf **niemals direkt auf `MAINNET`** promoviert werden. Die maximal zulässige Promotionsstufe ist ein **Shadow- / Demo-Forward-Test (`>= 60` Tage oder `>= 30` OOS-Live-Trades)** mit dokumentierter Parität zu den Backtest-Erwartungen.

---

## Teil B (Flaw #4b): Event-basierte Portfolio-Kopplung in `sleeve_evaluation_template.py` v2

### 1. Architektur des gekoppelten Simulators ([`scripts/research/sleeve_evaluation_template.py`](../../scripts/research/sleeve_evaluation_template.py))

Die bisherige v1-Vorlage addierte Tagesrenditen linear und zählte `INV_03`-Symbol-Kollisionen lediglich passiv. **Version 2** bleibt **100 % Zero-Dependency Python 3.9+ Standardbibliothek** und ergänzt einen vollständigen **event-basierten Portfolio-Coupling-Simulator auf Trade-Intervall-Ebene** (`opened_at_ms`, `closed_at_ms`, `symbol`, `side`, `sleeve`, `portfolio_r`, `risk_pct`):

- **Exakte Produktions-Constraints:**
  - `INV_03`: Strikter One-Way-Symbol-Lock (max. `1` aktive Position pro Symbol über `E1_PURE`, `S4B_XSEC` und `SLEEVE_3`).
  - Globale Kapazität: `maxOpenSlots = 5` (bzw. `6` im `BULL_SLOT_6`-Regime bei `all40_bull_share > 0,55`) & `maxSameDir = 3`.
  - Konfigurierbare Sleeve-3-Caps: `--s3-max-slots`, `--s3-max-same-dir`, `--s3-risk-pct` (Default `0,50 %`).
  - Gemeinsames **`SAFE-04` Rolling-24h-Budget (`-4,0R`)**: Normiert auf `0,50 %` Base-Unit auf Basis realisierter `closed_at_ms`-Events im laufenden `24h`-Fenster (mit automatischem Wiederöffnen nach Ablauf des 24h-Fensters).
  - Gemeinsamer **`SAFE-04` `25 %`-Equity-DD-Kill-Switch**: Permanenter Hard-Halt ohne Auto-Reset (exakt analog [`src/server/execution/safetyKernel.ts`](../../src/server/execution/safetyKernel.ts)).
- **Vier parallele Vergleichsmodi in jedem Report:**
  1. **`SUBORDINATE_5` (Primär-Gate):** `v8.0-LEAN` hat strikten Vorrang — `0 %` Slot-/Symbol-Verdrängung von `v8.0-LEAN` (Sleeve 3 nutzt ausschließlich echte freie Kapazität der `5` Slots; gemeinsame `SAFE-04`-Koppelung bleibt aktiv).
  2. **`FCFS_5` (Diagnostik):** Gleichberechtigte chronologische First-Come-First-Served-Priorität inkl. Ausweis verdrängter `v8.0-LEAN`-Trades.
  3. **`BULL_SLOT_6` (Diagnostik):** `5` Basis-Slots plus `+1` dedizierter Bull-Slot (`6` gesamt) ausschließlich bei `all40_bull_share > 0,55` (mit explizitem Tail-Risk-/`G5`-Ausweis).
  4. **`UNCOUPLED` (Referenz):** Naive lineare Addition zur Offenlegung etwaiger Verdrängungs-Illusionen.
- **Vollständiger Ablehnungs- & Risiko-Ausweis:** `accepted_s3_trades`, `rejected_inv03_symbol`, `rejected_global_slots`, `rejected_same_dir`, `rejected_s3_caps`, `rejected_safe04_24h`, `rejected_safe04_dd`, plus echter gekoppelter Net-Portfolio-R, Ann. Sharpe, Newey-West `HAC-t`, `PSR`/`DSR` (ab `K = 8`), `MaxDD`, Underwater-Dürre-Verkürzung und `G5` `10.000`-Block-Bootstrap `P(DD >= 25 %)`.

### 2. Deterministische Verifikation (`--self-test` & Node-Testsuite)

1. **Synthetische Unit-Tests (`--self-test` + [`tests/sleeveEvaluationTemplate.test.ts`](../../tests/sleeveEvaluationTemplate.test.ts)):**
   - Test 1: `INV_03` One-Way-Symbol-Lock (`SUBORDINATE_5` 0 %-Verdrängung vs. `FCFS_5` Verdrängung) — **PASS**
   - Test 2: `maxOpenSlots = 5` & `BULL_SLOT_6` (`all40_bull_share > 0,55`-Gate) — **PASS**
   - Test 3: `maxSameDir = 3` Richtungscap — **PASS**
   - Test 4: Gemeinsames `SAFE-04` `-4,0R` Rolling-24h-Budget inkl. automatischer 24h-Rolloff-Erholung — **PASS**
   - Test 5: Gemeinsamer `SAFE-04` `25 %` Equity-DD permanenter Hard-Halt (kein Auto-Reset) — **PASS**
2. **Baseline-Paritäts-Selbsttest (leerer Sleeve 3 gegen kanonische Full-Stack-Exports):**
   - **48M Bybit PIT (`C1_VIP0_BASE`, kanonischer Full-Stack-Export):**  
     `n = 1.099 / 1.099 (base_rej = 0)` | `SR = 1,167 vs. 1,167 (diff = 0,0004)` | `HAC = 2,165 vs. 2,165 (diff = 0,0002)` | `MaxDD = 12,06 % vs. 12,08 % (diff = 0,0186 pp)` | `NetR = +145,83R vs. +145,83R (diff = 0,0001R)` — **PASS**
   - **Era 0 Binance (`C1_VIP0_BASE`, kanonischer Full-Stack-Export):**  
     `n = 436 / 436 (base_rej = 0)` | `SR = 0,644 vs. 0,644 (diff = 0,0005)` | `HAC = 0,818 vs. 0,818 (diff = 0,0003)` | `MaxDD = 10,77 % vs. 10,77 % (diff = 0,0016 pp)` | `NetR = +31,34R vs. +31,34R (diff = 0,0036R)` — **PASS**
