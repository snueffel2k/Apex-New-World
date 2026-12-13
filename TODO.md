# Apex v7.1 Pure Quant — Zentrale ToDo-Liste

> **Single Source of Truth** für offene Aufgaben, Sicherheits-Checks, Automatisierungen und abgeschlossene Meilensteine in `snueffel2k/Apex-New-World`.
> Verwaltet durch den Skill `apex-todo-manager`.

---

## 1. Sofort / Sicherheit & Bybit (Offen)

- *(Aktuell keine offenen Sofort-Punkte — Konto & IP-Whitelist sauber!)*

---

## 2. Automatisierung & Features (Backlog)

- [ ] **Discretionary „Breakout Radar“ (v7.1-Regelwerk für manuelles Trading, strikt isoliert von `AUTO_LIVE`)**
  - Konzept aus alter `alphaRadarEngine.ts` sauber als Read-Only-Radar-Tab in v7.1 integrieren (ohne Auto-Orders oder Verfälschung der `E1_PURE`/`S4B_XSEC`-Statistik).
  - Verwendet als harte Filter: **4h SuperTrend + ADX ≥ 20**, **20d Market Breadth (`EMA 480`)**, **`GUARD-2` Funding- & Max-SL-Check (`≤ 4.5%`)** sowie `R`-normierte Vorschau (`Entry`, `SL`, `TRAIL AKTIV`, `1.4R/1.6R` Chandelier).
  - Klick auf Radar-Kandidat öffnet direkt das **`TradeChartModal`** (inkl. `BTC`-Overlay & `TV-Chart`-Link) + optionaler `ntfy.sh`-Radar-Push.
- [ ] **Externer Dead-Man's-Switch aktivieren (`HEALTHCHECKS_PING_URL` oder `HEARTBEAT_URL`)**
  - Zwei Optionen ohne offene Ports: entweder den Watchdog-Hook `/usr/local/bin/apex-watchdog.sh` (`HEALTHCHECKS_PING_URL=`) oder den eingebauten Node-Pinger (`HEARTBEAT_URL=` + `HEARTBEAT_INTERVAL_SEC=60`) in `/opt/apex-v7/.env` nutzen.
  - Kostenlosen 5-Minuten-Check (Grace: 10 Min) auf `healthchecks.io` (oder UptimeRobot Heartbeat) anlegen und Ping-URL in `/opt/apex-v7/.env` eintragen.
- [ ] **Go-Live-Vorbereitung (ca. \$700 Startkapital)**
  - Nach ausreichender Demo-Laufzeit: Mainnet-API-Key (mit IP-Whitelist `<VPS_IPV4>`, Isolated Margin, One-Way Mode) anlegen, `.env` auf `BYBIT_ENV=MAINNET` umstellen, `CPPI` (`OFF` vs. `STD`) und Risk/Slot (`0.75%`–`1.0%`) final festlegen.
- [ ] **Modularer MiFID-Venue-Adapter (Hinterkopf / Go-Live-Option für DE/EWR)**
  - Da Bybit EU unter MiCA Stand Ende 2026 primär Spot/Spot-Margin und keine Perpetuals anbietet, Venue-Zugang vor Mainnet-Skalierung neu bewerten; bei Bedarf modularen Adapter (z. B. Kraken Derivatives / One Trading / OKX X-Perps) unter Beibehaltung derselben `SafetyKernel`- & Orakel-Invarianten ergänzen.

---

## 3. Quant Research (Pflicht: echter 22,3M `runFullStackReplay` + Paired Decomposition!)

- [ ] **Audit Phase 0B: Entkoppelte `BAR_1H_MARK`- & Zero-DSR-Struktur-Diagnose (`<scratch>`)**
  - `R5_MARK_0BP` (`0bp` Wick) vs. `R1_BASELINE` + entkoppelter Exit-only-Wick-Test (`R6_LTP_EXIT35BP` vs. `R7_MARK_EXIT35BP`) inkl. Zählung/Slippage aller `chandelierAlreadyBreached`-Exits — eliminiert das `+74`-S4B-Fill-Artefakt aus `R4_MARK_35BP`.
  - Null-DSR-Zerlegungen: `E1_GUARD2_FUNDING`-Split `LONG` vs. `SHORT` (`baselineBps = 1.0`-Asymmetrie), `E1 SHORT` nach Breadth-Buckets (`<40%`, `40–50%`, `50–60%`), `D0.4c`-Kollisionen (`n=67`) nach `Y1`/`Y2`, Richtung und realisiertem `S4B`-`trueR`.
- [ ] **Audit Phase 0B-Extended: 36–48M Point-in-Time-Erweiterung & Survivorship-Bias-Audit (`status=Closed`)**
  - Abfrage von `/v5/market/instruments-info?category=linear&status=Closed`, Bau eines monatlich rollierenden kausalen Point-in-Time Top-40-Universums (inkl. delisteter Kontrakte) und Historien-Erweiterung auf 36–48 Monate zur Reduktion des Sharpe-Standardfehlers.
- [ ] **Audit Phase 1: Streng limitiertes Hypothesen-Budget (max. 1–2 Tests nach Phase 0B)**
  - **Ausführungs-Kandidat:** `BAR_1H_MARK` als Production-Default nur nach sauberem `R5_MARK_0BP` / Exit-only-Wick-Abgleich + `mark-price-kline`-Härtung + 2–4 Wochen Demo-Validierung.
  - **Optionaler Strategie-A/B-Test:** Symmetrische `GUARD-2` Funding-Baseline (`baselineBps = 0.0` vs. `1.0`) nur bei klarem `REVIEW_LEAK` auf `E1 SHORT` in Phase 0B und nur bei Verbesserung in **Train Y1 UND Blind-OOS Y2**.
  - **Bedingter Live-Check (nach `N >= 30` realen `E1`-Orderversuchen):** Binärer Test `E1: IOC_LIMIT(15bp)` vs. `E1: POST_ONLY` **nur**, falls echte Track-1-Live-Telemetrie eine `E1` `winner_miss_rate > 12 %` bestätigt.
- [ ] **Range- / Mean-Reversion-Sleeve (kurzfristige Bodenbildungs-Setups) prüfen**
  - Hypothese: Eigenständiges, unkorreliertes 3. Sleeve für `ADX < 20` / Range-Bound-Phasen (kurzfristige Mean-Reversion mit fixem TP statt weitem Chandelier), um die Seitwärts-Schwäche von `E1_PURE` & `S4B_XSEC` abzufedern.
  - Pflicht-Abnahme: Echter 23M Full-Stack-Replay (Train + OOS, `TOUGH`-Slippage, feinste verfügbare Kerzen & 8h-Funding) inkl. Portfolio-Korrelation & Drawdown-Beitrag; erst bei klarem OOS-Plateau weiterverfolgen (sonst im ADR-Log in `AGENTS.md` verwerfen).
- *(Abgeschlossen & verworfen: Time-Decay, E1-Pyramiding, bedingter Time-Stop, `CPPI=STD`, `S4B` Rank-3/4-Fallback, `INV_03`-Aufweichung, `E1 SHORT`-Sonderregeln — im ADR-Log in `AGENTS.md` dokumentiert.)*

---

## 4. Erledigt (Verlauf)

- [x] **2026-12-13** — **Phase 0B Live-Härtung (`BAR_1H_MARK` + Sleeve-Split-Telemetrie)**: Echter `/v5/market/mark-price-kline`-Client inkl. `BybitV5DigitalTwin`-Support; `fallbackBars1hCache`- & `markPriceBars1hCache`-Stundengrenzen-Frischeguard (`last.open_time >= expectedLatestClosedOpen`); sofortiger Live-MarkPrice-Check bei `10001`-TOCTOU-Rejection auf Chandelier-Ratchets; getrennte Ausweisung von `winner_miss_rate` & `stop_slippage` (Med/P95) nach `E1_PURE` vs. `S4B_XSEC` in Store, Attribution, `/api/attribution`, Forensik-UI & Wochen-Report.
- [x] **2026-12-13** — **Phase 0A Null-DSR Empirie & Google AI Studio Sandbox-Bridge (`b1fbacf`)**: 676,8d Full-Stack-Diagnose (`R1` `\$2.119,12` / PF `1,44`, `R2 CPPI=STD` `\$1.739,15`, `R3 LTP 35bp` `\$1.030,55` vs. `R4 MARK 35bp` `\$2.448,20`, `D0.3`–`D0.5` inkl. 30d Bit-Paritätsgate); `docs/AI_STUDIO_CONTRACT.md` + CI-Sandbox-Path-Guard (`.github/workflows/ci.yml`) + AI-Studio Second-Opinion-Review (`docs/research/2026-12-13-phase0a-review.md`).
- [x] **2026-12-13** — **Track 1 Audit-Hardening, Bybit-2026-Guards, Live-Telemetrie & DAC8-CSV-Export**: `HOURLY_SCAN_DELAY_SEC=25` Post-Burst-Scan-Delay gegen den 10s-Kerzengrenzen-Burst; Bybit-V5-`fundingInterval`-, `contractStatus`- & `isPreListing`-Parsing inkl. N/8-Funding-Skalierung in `GUARD-2` + Preflight-Check; automatisches Counterfactual-Tracking abgelaufener/abgelehnter `POST_ONLY`-Orders (`EXEC_POSTONLY_EXPIRED`/`EXEC_POSTONLY_REJECTED`) + Tier-1-Monitor für `Asymmetrische Winner-Miss-Rate`; Persistenz von `last_active_stop_price` (ohne `sl_price`/`INV_01`-Mutation) & `stop_slippage_bps` inkl. Tier-1-Median/P95-Monitor (`Med ≤ 10 / P95 ≤ 35 bp`) sowie PIN-geschützter DAC8-/Steuer-CSV-Export (`GET /api/export/trades.csv` + Button in `Konsole`).
- [x] **2026-12-06** — **Phase 1 Mainnet-Blocker-Fixes (`P0-01..04`) & Verification Blind Spots (`P1-GAP-05`, Issue `#4`)**: Stale-Snapshot-Race mit SQLite-`placement_intents`-Barrier & `openOnly=0`/`orderStatus`-Guards behoben (`P0-01`); Filled+Closed-Orders bei `>65s` `closed-pnl`-Lag oder HTTP-`500` Fail-Safe gegen `CANCELLED`-Drop geschützt inkl. Fallback-Accounting + Urgent-Alert (`P0-02`); Forced-Exit (`TIME_STOP` & `BAR_1H_MARK`) um Pflicht-Flat-Check (`size === 0`) und Retry-Loop mit Attempt-Suffix (`_a1`/`_a2`) bei Teil-Fills ergänzt (`P0-03`); Cross-Env Kill-Switch-Wipe durch explizites `(mode, bybitEnv)`-Scoping + `scope: 'GLOBAL'`-Guard geschlossen (`P0-04`); `BybitV5DigitalTwin` (`openOnly=1`-Treue, Partial-ReduceOnly, `HTTP_500`) & `FormalInvariantOracle` (`INV_01`/`INV_03`/`INV_04` `tickSize`-aware/`INV_09` `ALL`-Guard) gehärtet + deterministische Regressionstests ergänzt.
- [x] **2026-12-06** — **Phase 0 OpSec-Härtung (`NTFY_TOPIC`-Rotation, Repo-Redaktion & Hygiene-Guard)**: Geleaktes `NTFY_TOPIC` auf dem VPS gegen kryptographisch zufälliges Topic rotiert (`.env` & Host-Skripte verifiziert), echte Infrastruktur-Metadaten (`<NTFY_TOPIC>`, `<VPS_IPV4>`, `<BYBIT_DEMO_KEY_ID>`, Tailscale-URL) aus `TODO.md` redigiert, `.agents/` in `.gitignore`/`.dockerignore` ausgeschlossen sowie automatischen OpSec-Hygiene-Guard (`src/server/verification/opsecHygiene.ts`, `tests/opsecHygiene.test.ts`, `scripts/verify-all.ts`) ergänzt.
- [x] **2026-12-06** — **Outbound Heartbeat-Pinger (`HEARTBEAT_URL`, UptimeRobot / Healthchecks.io)**: Eingebauter IPv4-HTTPS-Pinger (`src/server/execution/heartbeatPinger.ts`, verdrahtet in `server.ts`, `.env.example`, `deploy/DEPLOY.md` + 4 Unit-Tests in `tests/heartbeatPinger.test.ts`), token-sicher im Log und ohne offenen Inbound-Port.
- [x] **2026-12-05** — **Clean-Engineering-Infrastruktur (`AGENTS.md`, GitHub Actions CI & Zero-Upsie `scripts/deploy.sh`)**: Repo-internes `AGENTS.md` (Architektur, Orakel-Invarianten `INV_01..INV_10`, ADR-Log verworfener Ideen), automatische CI-Pipeline (`.github/workflows/ci.yml` für Typecheck, Test-Suite & Build auf Node 22) sowie `scripts/deploy.sh` (WAL-sicheres `VACUUM INTO`-SQLite-Backup + Health-Check + Auto-Rollback) eingerichtet.
- [x] **2026-12-04** — **Bear-Pennant Radar Live-Chart, 30d-Rückblick & Lifecycle-Fix (`2420ad0`, `1339ffc`, `ff6ebd3`)**: Interaktiver `lightweight-charts` Live-Chart (inkl. Wimpel-Trendlinien, Outcome-Marker, `Setup-Fokus`, `autoScale`-Reset & Signal-Snapshot-Toggle), 30d-Rückblick mit 120d-Daily-Warmup & paginierter 30m-Historie, Fix für Limit-Fill-vor-Upper-Invalidation (`LTCUSDT` `+2,93R`) sowie `Paper`-Theme-Kontrast-Feinschliff.
- [x] **2026-12-04** — **Quant Research abgeschlossen & verworfen („Bedingter Time-Stop >120h/140h“)**: 23M Full-Stack-Vergleich (`$700`, `TOUGH`, `GUARD-2`, 10 Varianten) — fixer `V0_HARD` (`$2.119`, `+78,2 %/y`, DD `12,4 %`, Calmar `6,32`) schlägt alle freien Varianten (`$1.728–$2.006`); bewusste Beibehaltung in `AGENTS.md` dokumentiert.
- [x] **2026-12-03** — **Standalone Read-Only „Bear-Pennant Semi-Auto Radar“ (4h, 0% Auto-Execution)**: Empirisch auf 2J / 1,40 Mio. 30m-Kerzen kalibriert (`4h` Bear Pennant · harte `24h`-TTL · `50% TP @ 2.0R → Breakeven + Runner` · WR `54%–60%`, PF `2.52–2.98`, `JK-3` `+0.42R–+0.54R`). Strikt isolierte SQLite-Tabelle `radar_setups`, `BearPennantRadarService` + reiner PNG-Rasterizer + optionaler Gemini Vision „Devil’s Advocate“ (`GEMINI_API_KEY`), 4 API-Routen (`/api/radar*`), eigener 4. Tab `Pennant Radar` inkl. SVG-Chart, 5-Faktoren-Ampel, Bybit-Order-Spickzettel & Decision-Journal-Scorecard (`53/53` Tests grün).
- [x] **2026-12-01** — **Counterfactual Gate- & Drift-Attribution Engine + Wöchentlicher Quant-Report (`Feature 3`)**: Phantom-Ledger (`phantom_trades` + `phantom_gate_rollups` inkl. 180d-Pruning, 0 Extra-API-Calls), 2-Stufen Anti-False-Alarm Drift-Monitor kalibriert auf dem echten 22,3M Full-Stack-Replay (`N=600`, `+44,03%`, PF `1,20`, `0` Violations), `GET /api/attribution`, Forensik-UI in `ScannerForensicsTab.tsx` und `npm run report:weekly` (`scripts/weekly-quant-report.ts` inkl. `--ntfy`).
- [x] **2026-12-01** — **Quant Research abgeschlossen & verworfen („Time Decay“ & „E1 One-Way Pyramiding“)**: Im echten 22,3M `runFullStackReplay` + gepaarter Trade-Level-Zerlegung empirisch widerlegt — harter `STALE_36H` zerstört `-16,8R` unconstrained; passiver SL-Decay `-1.0R → -0.5R` zeigt bei `48h` **negativen Direkteffekt** (`-0,51R`, `t = -0,14`, Y2026 OOS `-0,12R`) und bei `36h` reines Rauschen (`+1,59R`, `t = +0,37`, `E1_PURE = -1,37R`; scheinbarer Portfolio-Boost war zu 86 % Slot-Timing-Lotterie auf 10 Draws). Bewusst **nicht** eingebaut; eiserne 22,3M Full-Stack-Abnahme-Regel dauerhaft verankert.
- [x] **2026-11-30** — Alte Apex-v6.2-Demo-API-Keys abgeschaltet (nur `<BYBIT_DEMO_KEY_ID>` / `Apex New World` aktiv) & **IP-Whitelist `<VPS_IPV4>`** auf Bybit gesetzt
- [x] **2026-11-29** — `ntfy.sh` Topic (`<NTFY_TOPIC>`) im VPS-`.env` aktiviert & **Watchdog-Push-Alert** bei `foreignBotDetected === true` (inkl. Entwarnung) in `/usr/local/bin/apex-watchdog.sh` eingerichtet
- [x] **2026-11-29** — UI: **Dual-Sleeve Telemetrie & Risk-Scaling** standardmäßig eingeklappt & nach unten verschoben (`e43fafd`)
- [x] **2026-11-29** — Live Bybit **`TRAIL EXIT`**-Linie + HUD-Pill + **`uPnL`** in Chart-Modal & Slot-Karte (`712e5b0`)
- [x] **2026-11-28** — Klick-auf-Chart-Modal für **abgeschlossene Trades** in `ScannerForensicsTab` (inkl. `EXIT`-Preislinie, `EXIT`-Pill, Entry/Exit-Pfeilmarkern, PnL & Close-Reason) (`6931e41`)
- [x] **2026-11-28** — Full-Size Precision Trade-Chart-Modal (`lightweight-charts` v5.2.1 + `/api/market/klines/:symbol`) für offene Positionen & Pending-Limit-Orders (`c6cb070`)
- [x] **2026-11-28** — 6 fremde `TRXUSDT` `reduceOnly`-Orders auf Bybit DEMO bereinigt (`foreignBotDetected: false`)
- [x] **2026-11-27** — Dual-Sleeve `E1_PURE` + `S4B_XSEC` (00:00 UTC) + `InvVol` + `CPPI` + `GUARD-2` + Zero-Upsie 5-Gate-Suite auf Hetzner-VPS live deployed (`10461f7`)
- [x] **2026-11-27** — 24/7 VPS-Betrieb eingerichtet (`apex-watchdog.sh`, `apex-daily-report.sh`, `apex-backup.sh`, `apex-status`, Tailscale Serve `https://<VPS_HOSTNAME>.<TAILNET>.ts.net/`)
