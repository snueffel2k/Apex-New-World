# Apex v7.1 Pure Quant — Zentrale ToDo-Liste

> **Single Source of Truth** für offene Aufgaben, Sicherheits-Checks, Automatisierungen und abgeschlossene Meilensteine in `snueffel2k/Apex-New-World`.
> Verwaltet durch den Skill `apex-todo-manager`.

---

## 1. Sofort / Sicherheit & Bybit (Offen)

- [ ] **Alte Apex-v6.2-App / alte Demo-API-Keys abschalten**
  - Nur den aktiven Bybit-Demo-Key behalten: **API ID `125957246`** (`Apex New World`, `3fUevW...79Qi`).
  - Alle älteren Demo-API-Keys in Bybit löschen/deaktivieren, damit keine fremden `reduceOnly`-TP-Orders mehr injiziert werden.
- [ ] **IP-Whitelist für Bybit-API-Key `125957246` setzen**
  - Im Bybit API-Management `ips: ["*"]` auf die statische Hetzner-VPS-IP **`65.109.174.175`** einschränken.

---

## 2. Automatisierung & Features (Backlog)

- [ ] **Discretionary „Breakout Radar“ (v7.1-Regelwerk für manuelles Trading, strikt isoliert von `AUTO_LIVE`)**
  - Konzept aus alter `alphaRadarEngine.ts` sauber als Read-Only-Radar-Tab in v7.1 integrieren (ohne Auto-Orders oder Verfälschung der `E1_PURE`/`S4B_XSEC`-Statistik).
  - Verwendet als harte Filter: **4h SuperTrend + ADX ≥ 20**, **20d Market Breadth (`EMA 480`)**, **`GUARD-2` Funding- & Max-SL-Check (`≤ 4.5%`)** sowie `R`-normierte Vorschau (`Entry`, `SL`, `TRAIL AKTIV`, `1.4R/1.6R` Chandelier).
  - Klick auf Radar-Kandidat öffnet direkt das **`TradeChartModal`** (inkl. `BTC`-Overlay & `TV-Chart`-Link) + optionaler `ntfy.sh`-Radar-Push.
- [ ] **Automatisches Batch-Post-Mortem / Wöchentlicher Quant-Report (ab `N ≥ 15–20` Trades)**
  - Skript / Sonntags-Report (`ntfy.sh`) aus der SQLite-DB: vergleicht Live-Performance vs. Backtest-Erwartung pro Sleeve (`E1_PURE` / `S4B_XSEC`) anhand von Winrate, Ø True-R, Fill-Rate, Slippage und Funding-Drag (kein `N = 1`-Overfitting).
- [ ] **Go-Live-Vorbereitung (ca. \$700 Startkapital)**
  - Nach ausreichender Demo-Laufzeit: Mainnet-API-Key (mit IP-Whitelist `65.109.174.175`, Isolated Margin, One-Way Mode) anlegen, `.env` auf `BYBIT_ENV=MAINNET` umstellen, `CPPI` (`OFF` vs. `STD`) und Risk/Slot (`0.75%`–`1.0%`) final festlegen.

---

## 3. Quant Research (erst nach 22.6M OOS-/Walk-Forward-Test!)

- [ ] **Trade-Regel „Time Decay“ (Stale-Trade Stop-Tightening / Soft-Invalidation)**
  - **Hypothese:** Ein Setup invalidiert sich nicht nur über den Preis, sondern auch über die **Zeit**. Verweilt der Kurs nach `T` Stunden (z. B. `24h` / `36h` / `48h`) seitwärts am Entry, ohne den Hardware-Chandelier (`+0.4R` / `+0.6R`) zu aktivieren, deutet das oft auf Bodenbildung / Micro-Trendumkehr hin (vgl. `TRXUSDT SHORT` 2026-11-28/29).
  - **Zu testende Varianten (getrennt für `E1_PURE` & `S4B_XSEC`):**
    1. **SL-Decay:** Nach `T` Stunden ohne Trail-Aktivierung SL schrittweise enger ziehen (z. B. `-1.0R` → `-0.5R` → Breakeven, streng kompatibel mit `INV-02` Never-Widen-SL).
    2. **Kürzerer Stale-Time-Stop:** Früherer Exit (`36h–48h`) ausschließlich für Trades, die bis dahin noch nie `+0.4R`/`+0.6R` erreicht haben (während laufende Gewinner weiterhin die vollen `120h`/`140h` behalten).
  - **Akzeptanzkriterium:** Nur in Produktion übernehmen, wenn im 40-Coin Full-Stack-Replay (22,6 Monate, Walk-Forward OOS) Profit-Factor, Calmar und Max-DD netto profitieren (kein `N = 1`-Overfitting).

---

## 4. Erledigt (Verlauf)

- [x] **2026-11-29** — `ntfy.sh` Topic (`apex-nwo-9f4k2x`) im VPS-`.env` aktiviert & **Watchdog-Push-Alert** bei `foreignBotDetected === true` (inkl. Entwarnung) in `/usr/local/bin/apex-watchdog.sh` eingerichtet
- [x] **2026-11-29** — UI: **Dual-Sleeve Telemetrie & Risk-Scaling** standardmäßig eingeklappt & nach unten verschoben (`e43fafd`)
- [x] **2026-11-29** — Live Bybit **`TRAIL EXIT`**-Linie + HUD-Pill + **`uPnL`** in Chart-Modal & Slot-Karte (`712e5b0`)
- [x] **2026-11-28** — Klick-auf-Chart-Modal für **abgeschlossene Trades** in `ScannerForensicsTab` (inkl. `EXIT`-Preislinie, `EXIT`-Pill, Entry/Exit-Pfeilmarkern, PnL & Close-Reason) (`6931e41`)
- [x] **2026-11-28** — Full-Size Precision Trade-Chart-Modal (`lightweight-charts` v5.2.1 + `/api/market/klines/:symbol`) für offene Positionen & Pending-Limit-Orders (`c6cb070`)
- [x] **2026-11-28** — 6 fremde `TRXUSDT` `reduceOnly`-Orders auf Bybit DEMO bereinigt (`foreignBotDetected: false`)
- [x] **2026-11-27** — Dual-Sleeve `E1_PURE` + `S4B_XSEC` (00:00 UTC) + `InvVol` + `CPPI` + `GUARD-2` + Zero-Upsie 5-Gate-Suite auf Hetzner-VPS live deployed (`10461f7`)
- [x] **2026-11-27** — 24/7 VPS-Betrieb eingerichtet (`apex-watchdog.sh`, `apex-daily-report.sh`, `apex-backup.sh`, `apex-status`, Tailscale Serve `https://ubuntu-1gb-hel1-1.tail0dd016.ts.net/`)
