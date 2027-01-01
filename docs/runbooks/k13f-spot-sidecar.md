# Betriebs- & Rollout-Runbook — Isolierter `K13-F` Spot-Sidecar (`BTCUSDT / XAUTUSDT / USDT`)

> **Strategie-Status:** Eingefrorener 6-Jahres-Lockbox-Unseal-Sieger (`K = 13`, `0` Post-Unseal-Tuning)
> **Isolation:** 100 % isoliert unter [`src/sidecars/k13f/`](../../src/sidecars/k13f/index.ts) mit eigener SQLite (`data/k13f_sidecar.sqlite`), eigenem Status-Snapshot (`data/k13f_status.json`) und eigenem Worker (`npm run sidecar:k13f`). Null Änderungen am `v8.0-LEAN`-Perp-Kern.

---

## 1. Read-Only-Audit-Befunde & **HARTES GO-LIVE-GATE**

Vor der Implementierung wurden die 4 Pflichtpunkte im bestehenden `v8.0-LEAN`-Code und per Read-Only-API-Check geprüft:

| # | Prüfpunkt | Verifizierter Befund | Auswirkung / Gate |
| :-: | :--- | :--- | :--- |
| **1** | **UTA-Equity-Basis in `v8.0-LEAN`** | **`[P1-LF-03]` in `src/server/execution/bybitV5Client.ts:662-699`:** `getWalletBalance('USDT')` bevorzugt **`coin[USDT].equity`** (Fallback `coin[USDT].walletBalance`) vor `account.totalEquity`. Sowohl Perp-Sizing (`executionEngineV7.ts:2010`) als auch der **30s-Intrabar-Kill-Switch** (`reconcilerWatchdog.ts:2140`) nutzen diesen Wert. | **HARTES LIVE-BLOCKER-GATE:** Ein `30 %`-Spot-Kauf auf demselben UTA senkt `coin[USDT].equity` sofort um `-30 %` (`$700 → $490`) und löst binnen `30 s` den permanenten `SAFE-04` `25 %`-Kill-Switch in `v8.0-LEAN` aus! **Lösung zwingend vor `LIVE` auf demselben UTA** (siehe § 4). |
| **2** | **`SAFE-04` & Foreign-Bot-Isolierung** | `-4,0R / 24h` (`safetyKernel.ts:337`) summiert **reine Perp-Closed-PnL** (keine Spot-PnL im Zähler), aber der Nenner `baseUnitRiskUsd` schrumpft mit `coin[USDT].equity`. `getPositions()` & `getOpenOrders()` fragen strikt `category: 'linear'` ab (`0` Konflikte mit Spot-Orders). | Keine Foreign-Bot-Fehlalarme durch Spot-Orders; Nenner-Drift wird durch Lösung von Punkt 1 mitbehoben. |
| **3** | **Unseal-Mathematik-Parität** | Verifiziert gegen `scripts/research/k13_k15_lockbox_lib.py`, `wave3b_gate0_lib.py` und `docs/research/atlas/atlas_daily_streams.csv` (`308` Mittwoche): **`rv_12w_ann`** nutzt **Simple Returns (`c_t / c_{t-1} - 1`)**, **`ddof = 1` (`n - 1`)**, **`× sqrt(365)`** auf `84` strikt geschlossenen `1D`-Returns; Tie-Break `btcMom >= goldMom && btcMom > 0 → BTC`. | `0 / 308` Abweichungen bei Asset-Wahl & Zielgewicht in `tests/k13f-sidecar/signalParity.test.ts` (`< 1e-12` gegen Python-Lib). |
| **4** | **Bybit Demo-Verfügbarkeit (`XAUTUSDT`)** | Live-Check gegen `api-demo.bybit.com`: **`XAUTUSDT` und `BTCUSDT` Spot sind beide `status: "Trading"`** mit identischen Lot-Specs zum Mainnet (`minOrderAmt = 5`, `XAUT` `basePrecision = 0.00001`, `BTC` `basePrecision = 0.000001`, Spread `$0,01`, Live-Klines & Ticker). | Sowohl `SHADOW` (Mainnet-Daten) als auch `DEMO_LIVE` (`api-demo.bybit.com`) sind vollständig nutzbar. |

---

## 2. Eingefrorene `K = 13`-Spezifikation & 6 Fail-Closed-Invarianten

- **Takt:** Wöchentlich **Mittwoch `00:02 UTC`** (`1D`-Kerzen schließen `00:00 UTC`).
- **Stale-/Open-Candle-Guard:** Lädt `120` `1D`-Spot-Kerzen, verwirft offene Kerzen (`closeTime > now`), prüft `>= 100` geschlossene Kerzen, `00:00 UTC`-Alignment, `<= 26 h` Alter, `0` Kalenderlücken im `84d`-Fenster und identisches Enddatum für beide Symbole — sonst fail-closed `BLOCKED`.
- **Signal:**
  - `mom(asset) = (ret_28d + ret_56d + ret_84d) / 3`
  - Gewinner mit höherem `mom`, sofern `mom > 0` (`BTC >= GOLD > 0 → BTC`); sonst `CASH (USDT)`
  - `rv_12w_ann = sampleStd(dailySimpleReturns[84], ddof=1) * sqrt(365)`
  - `sleeve_scale = min(1.0, 0.20 / rv_12w_ann)`, `target_weight = 0.30 * sleeve_scale`
  - Dust-Filter: Delta-Orders nur bei `|delta_usdt| >= max(5.0, exchange.minOrderAmt)`.
- **6 harte Execution-Invarianten:**
  1. **Idempotenz-Lock:** `rebalance_date` (`YYYY-MM-DD`) ist `PRIMARY KEY` in `k13f_rebalances`. Zweiter Aufruf/Neustart am selben Tag beendet sauber mit `ALREADY_EXECUTED`.
  2. **Sell-Before-Buy-Sequenz:** Bei Asset-Switch wird zuerst verkauft, der Fill abgewartet/bestätigt, die UTA-USDT-Balance neu geladen und erst danach gekauft. Scheitert der Verkauf, wird **kein** Kauf gesendet.
  3. **UTA-Free-Margin-Guard (`$700`-tauglich):** Reserviert `used_perp_im` (bereits in `freeUsdt` abgezogen) **plus** `(5 - openPerps) × 5,075 %` für alle freien `v8.0-LEAN`-Slots **plus** `K13F_MIN_FREE_USDT_PCT` (`35 %` Default). Bei zu wenig freiem USDT wird gekappt (`CAPPED`) oder geblockt (`BLOCKED`). Falls ein strikter Spot-Only-Key `position/list` (`10005`) verweigert, reserviert der Guard konservativ alle `5` Slots.
  4. **Harte Spot-Order-Parameter:** `category: "spot"`, `orderType: "Market"`, **`isLeverage: 0`**, explizites **`marketUnit`** (`quoteCoin` bei Buy, `baseCoin` bei Sell), Abwärtsrundung auf `quotePrecision` / `basePrecision`, Pre-Trade-Notional-Cap **`<= 0.32 * totalEquity`**.
  5. **Portfolio-DD-Schutz (`25 %`):** Trackt High-Water-Mark der Gesamt-UTA-Equity (`hwm_equity:<mode>`); bei `DD >= 25 %` fail-closed `NO_NEW_BUYS` + Urgent-Alarm (risikoreduzierende Sells bleiben erlaubt).
  6. **Post-Run-Reconciler:** Vergleicht reale Exchange-Spot-Bestände (`BTC`, `XAUT`) gegen das lokale Sidecar-Ledger (inkl. Base-Coin-Fee-Korrektur beim Kauf) und löst bei Drift **`> $5,00`** einen Urgent-Alarm (`DRIFT_ALARM`) aus.

---

## 3. Checkliste: Dedizierter Bybit Spot-Only API-Key

Vor `DEMO_LIVE` (auf Demo-Account) und später vor `LIVE` (auf Produktions-Account) einen **eigenen, strikt begrenzten API-Key** anlegen:

- [ ] **Key-Typ:** System-generated HMAC API Key (getrennt vom `v8.0-LEAN`-Perp-Key!).
- [ ] **Berechtigungen (MINIMAL-PRINZIP):**
  - [x] **Unified Trading → `Spot Trade`** (Orders auf `category: "spot"`)
  - [x] **Account / Wallet → `Read-Only`** (`/v5/account/wallet-balance`)
  - [ ] **`Derivatives / Contract / Perpetual`: DEAKTIVIERT** *(der Sidecar degradiert bei `10005` auf `/v5/position/list` automatisch konservativ auf volle 5-Slot-Reserve!)*
  - [ ] **`Margin Trading / Spot Leverage / Loan`: DEAKTIVIERT**
  - [ ] **`Asset Transfer / Subaccount Transfer`: DEAKTIVIERT**
  - [ ] **`Withdrawal`: DEAKTIVIERT**
- [ ] **IP-Restriktion:** Ausschließlich die statische IPv4-Adresse des VPS whitelisten (niemals „Unrestricted“).
- [ ] **Env-Variablen setzen (niemals in Git committen!):**
  - `K13F_BYBIT_API_KEY` & `K13F_BYBIT_API_SECRET`
  - `K13F_BTC_SYMBOL="BTCUSDT"` & `K13F_GOLD_SYMBOL="XAUTUSDT"`
  - `K13F_NTFY_TOPIC` (optional; fällt sonst auf `NTFY_TOPIC` zurück) und/oder `K13F_WEBHOOK_URL`.

---

## 4. Betriebs-Kommandos & Steuer-Export (`§ 23 EStG`)

```bash
# Trockener Einzel-Check ohne DB-/Order-Schreibzugriff (Mainnet-Daten, 0 Orders)
npm run sidecar:k13f -- --run-once --dry-run

# Manueller idempotenter Einzel-Lauf (Standard-Modus: SHADOW, 0 Orders)
npm run sidecar:k13f -- --run-once

# Aktuellen persistierten Status & lokales Ledger ausgeben
npm run sidecar:k13f -- --status

# Kontinuierlicher Mittwochs-00:02-UTC-Daemon (graceful SIGINT/SIGTERM)
npm run sidecar:k13f

# § 23 EStG FIFO-Steuer-Ledger als CSV exportieren (unveränderliche Tabelle k13f_tax_ledger)
npm run sidecar:k13f:export-tax-csv -- --year 2027 --mode LIVE --out data/k13f_tax_2027.csv
```

**WAL-sicheres Backup der Sidecar-SQLite (analog zu `v8.0-LEAN`):**
```bash
node --no-warnings -e "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync('data/k13f_sidecar.sqlite'); db.exec(\"VACUUM INTO 'data/backups/k13f_sidecar_$(date -u +%Y%m%dT%H%M%SZ).sqlite'\"); console.log(db.prepare('PRAGMA integrity_check').all()); db.close();"
```

---

## 5. Stufenweiser Soak- & Freigabe-Plan (Kein vorzeitiger Live-Rollout!)

### Stufe 1 — `SHADOW`-Soak (`>= 4` Mittwoche, empfohlen 4 Wochen)
- `K13F_MODE="SHADOW"`, `K13F_CONFIRM_LIVE="NO"` (harter Default).
- Optional Read-Only-UTA-Anbindung (nutzt echte Mainnet-Marktdaten & echte UTA-Equity/Margin-Prüfung, sendet garantiert `0` Orders).
- **Abnahme-Kriterien:**
  - `>= 4` aufeinanderfolgende Mittwochs-Läufe ohne `FAILED` oder unerwartetes `STALE_CANDLE`.
  - Signale (`btc_mom`, `gold_mom`, `rv_12w`, `target_weight`) stimmen mit manueller Stichprobe überein.
  - Idempotenz bei Neustart (`ALREADY_EXECUTED`) und `npm run sidecar:k13f:export-tax-csv` verifiziert.

### Stufe 2 — `DEMO_LIVE`-Soak (`>= 2` Mittwoche auf `api-demo.bybit.com`)
- Dedizierten **Demo-Spot-Only-Key** setzen (`K13F_MODE="DEMO_LIVE"`, `K13F_BYBIT_API_KEY`, `K13F_BYBIT_API_SECRET`).
- **Abnahme-Kriterien:**
  - Echte Spot-Market-Orders (`isLeverage: 0`, `marketUnit: quoteCoin/baseCoin`) auf `BTCUSDT` und `XAUTUSDT` erfolgreich gefüllt.
  - Sell-Before-Buy-Sequenz (Asset-Switch) sowie Post-Run-Reconciler (`OK`, Drift `< $5,00` inkl. Base-Coin-Fee) live auf Demo bestätigt.

### Stufe 3 — **Pflicht-Voraussetzung für `LIVE` (Hard Blocker-Gate!)**
> **WARNUNG:** `K13F_MODE=LIVE` **NIEMALS** auf demselben Bybit-UTA neben laufendem `v8.0-LEAN` aktivieren, solange Punkt 1 aus § 1 offen ist!

Vor der Live-Freigabe genau **eine** der beiden sauberen Architekturentscheidungen umsetzen:
1. **Option A (Gemeinsames UTA — empfohlene 1:1 Unseal-Kopplung):** Dedizierter separater PR am Perp-Kern (`bybitV5Client.ts`), der per explizitem Opt-In-Flag (`USE_UTA_TOTAL_EQUITY=true`) `account.totalEquity` statt `coin[USDT].equity` für `0,50 %`-Sizing & `SAFE-04` `25 %`-DD nutzt — inklusive vollständiger Digital-Twin- & Regressionstest-Abnahme.
2. **Option B (Sofort ohne Perp-Kern-Änderung):** Dedizierter **Bybit-Sub-Account** ausschließlich für den `K13-F`-Spot-Sidecar (eigener `30 %`-Topf, `0 %` Interaktion mit `v8.0-LEAN`s `coin[USDT].equity` oder `SAFE-04`).

Erst nach Abnahme von Stufe 1 + Stufe 2 + Stufe 3:
- Doppeltes Opt-In setzen: `K13F_MODE="LIVE"` **UND** `K13F_CONFIRM_LIVE="YES"`.
- Dedizierten isolierten Sidecar-Service (z. B. eigener Container/systemd-Unit neben `v8.0-LEAN`, niemals im selben Prozess) auf dem VPS starten.

---

## 6. Incident- & Notfall-Reaktion

| Ereignis / Alarm | Automatische Reaktion des Sidecars | Operator-Maßnahme |
| :--- | :--- | :--- |
| **`PORTFOLIO_DD_25PCT_NO_NEW_BUYS`** | Blockiert alle neuen Spot-Käufe fail-closed + Urgent-Alert (`ntfy.sh` / Webhook). Risikoreduzierende Sells (`CASH_EXIT`/`VOL_CAP_TRIM`) bleiben aktiv. | Ursache im Gesamt-UTA (`v8.0-LEAN` + Spot) analysieren. Erst nach bewusster Risiko-Prüfung weiterführen; im Zweifel `K13F_MODE=SHADOW`. |
| **`RECONCILER DRIFT ALARM (> $5)`** | Schreibt `DRIFT_ALARM` in `k13f_rebalances` + `k13f_status.json` + Urgent-Alert. | Prüfen, ob manuelle Spot-Trades oder andere Bots auf `BTC`/`XAUT` aktiv waren. Nicht blind neu starten, bevor Bestand & `k13f_state` abgeglichen sind. |
| **`STALE_CANDLE` / `CANDLE_GAP_DETECTED`** | Bricht fail-closed mit `0` Orders ab (`BLOCKED`) + High-Alert. | Bybit-API-Status / Klines für `BTCUSDT` & `XAUTUSDT` prüfen. Kein manueller Override bei fehlerhaften Marktdaten. |
| **`UTA_FREE_MARGIN_CAPPED` / `BLOCKED`** | Kappt oder blockiert Spot-Kauf automatisch; `v8.0-LEAN`-Perp-Margin bleibt unberührt. | Normaler Selbstschutz bei vielen offenen Perps / niedrigem freiem USDT; kein Eingriff nötig. |
| **Sofortiger Not-Aus** | — | `K13F_MODE="SHADOW"` und `K13F_CONFIRM_LIVE="NO"` setzen, Sidecar-Prozess stoppen. Offene Spot-Bestände sind `1x` ohne Liquidation — können bei Bedarf manuell auf Bybit Spot in USDT verkauft werden. |
