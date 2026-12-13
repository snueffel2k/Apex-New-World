# Phase 0A Second-Opinion Quant Review (`Apex v7.1 Pure Quant`)

> **Verfasser:** Google AI Studio / Gemini Deep Research (Second-Opinion-Review gemäß `docs/AI_STUDIO_CONTRACT.md` und `AGENTS.md`)
> **Bezug:** `docs/research/2026-12-13-phase0a-briefing.md` (Null-DSR-Diagnose, `R1`–`R4`, `D0.3`–`D0.5`)
> **Scope-Disziplin:** Strikt ohne Parameter-Mining, ohne Code-Änderungen und unter Wahrung aller eisernen Invarianten (`INV_01`–`INV_10`, `SAFE-04`, Zero-Lookahead).

---

## Executive Summary (TL;DR)

Die Phase-0A-Diagnostik liefert ein ungewöhnlich sauberes Fundament: Bit-identische Parität im 30-Tage-Gate, `0` Invarianten-Verstöße über 677 Tage, echte OOS-Persistenz (`Blind-OOS Y2` stärker als `Train Y1`), minimale Session-Klumpung (`D0.4b`), balancierte Volatilitäts-Allokation (`D0.4d`) und einen klaren Ablationsbeweis für Hidden-Divergence + `WT1` (`D0.5`).

Gleichzeitig deckt die tiefere Prüfung der **Ausführungs- und Simulationsphysik** im Codebase drei kritische Befunde auf, die vor Phase 0B und Phase 1 zwingend berücksichtigt werden müssen:

1. **Methodisches Artefakt in `R4_MARK_35BP` (und verdecktes Live-Risiko):** Im Digital Twin (`bybitV5DigitalTwin.ts`) bläst `lastPriceWickBps = 35` auch die passiven `POST_ONLY`-Entry-Fills künstlich auf (`S4B`: `426 → 500` Trades, `+17,4 %`), während `BAR_1H_MARK`-Exits davon unberührt bleiben. Außerdem liest `BAR_1H_MARK` in Produktion `/v5/market/kline` (**LastPrice-OHLC**, nicht MarkPrice-Klines!) für `closed1hExtreme`, was ein verdecktes Live-Wick-Risiko bei der stündlichen Ratchet-/Breach-Prüfung erzeugt. **`R5_MARK_0BP` und ein entkoppelter Exit-Wick-Test sind Pflicht vor einer Default-Umstellung.**
2. **`D0.3` rechtfertigt keinen vorschnellen Wechsel auf `IOC_LIMIT`:** `volScaled30m` (~`23 bps` Stop-Slippage im Mittel) ist für kleine/mittlere Konto-Notionals ein konservativer Tail-Stress, und `IOC_LIMIT` kostet sicher `~0,03R–0,04R/Trade`. Da 1h-OHLC-Backtests reale Queue-Priorität und die `25s`-Post-Close-Runaway-Physik nicht messen können, **muss zuerst 4–8 Wochen echte Live-Telemetrie (Sleeve-getrennte `winner_miss_rate` & `stop_slippage`) entscheiden**.
3. **`INV_03` (strikt 1 Position pro Symbol) unangetastet lassen:** Die `67` blockierten `E1`-Signale (`+0,4268R`, PF `2,37`) liegen statistisch im Rausch-/Selektionsbereich (`t ≈ 1,4–1,6` vs. `E1`-Baseline), unterliegen einem Konditionierungs-Artefakt (das blockierende `S4B` ist *bereits* im überlebenden Trend investiert) und würden beim Aufbrechen die One-Way-Mode-Integrität und das Pyramiding-ADR (`2026-12-01`) verletzen. Die deutlich härtere Evidenz aus `D0.4c` ist die **klare Widerlegung eines `S4B` Rank-3/4-Fallbacks** (`-8,09R` kombiniert, PF `~0,82`).
4. **Keine Short-Sonderregel für `E1_PURE` — aber Prüfung einer strukturellen Asymmetrie im Code:** Die OOS-Erholung (`-2,60R → +13,46R`, PF `1,39`) widerlegt jede Short-Abschaltung klar. Dennoch gibt es **zwei parameterfreie strukturelle Ursachen** für den historischen `E1 SHORT`-Rückstand, die in Phase 0B kostenlos diagnostiziert werden sollten: die **`baselineBps = 1.0`-Verschiebung im `GUARD-2` Funding-Veto** (blockiert `E1 SHORT` schon ab `-1,0 bps`, `E1 LONG` erst ab `+3,0 bps`!) sowie die `50 %–60 %`-Bull-Breadth-Zone.

Zusätzlich liefert `D0.4e` ein klares Urteil zu **`CPPI=STD`**: Es verliert gegen `CPPI=OFF` auf *jeder* Achse (niedrigerer CAGR, niedrigerer Calmar, **höheres** Monte-Carlo-Kill-Switch-Risiko `17,28 %` vs. `15,54 %`) wegen des klassischen Cash-Lock-Effekts bei fehlender negativer Autokorrelation (`lag-1 = +0,0396`). **`CPPI=OFF` bleibt zwingend Standard.**

---

## 1. Review-Frage 1: `BAR_1H_MARK` vs. `BYBIT_LASTPRICE_TICK` (`R3` vs. `R4`)

### 1.1 Methodische Kritik am Vergleich `R1` vs. `R3` vs. `R4`

Der dominante Vorsprung von `R4_MARK_35BP` (`$2448,20`, `+172,63R`, DD `13,68 %`) gegenüber `R3_LTP_35BP` (`$1030,55`, `+59,55R`, DD `20,97 %`) beweist eine **reale strukturelle Verwundbarkeit** von Bybits nativem `LastPrice`-TrailingStop. Dennoch darf `$2448,20` **nicht** unkritisch als sauberer Mehrertrag gegenüber `R1_BASELINE` (`$2119,12`, `+151,31R`) interpretiert werden:

1. **Synthetische Fill-Inflation durch `lastPriceWickBps = 35`:**
   In `BybitV5DigitalTwin.stepSymbolBar` / `stepPriceTick` (`src/server/verification/bybitV5DigitalTwin.ts`) werden bei `lastPriceWickBps = 35` auf **jeder einzelnen 1h-Kerze** sowohl `bar.high * 1.0035` als auch `bar.low * 0.9965` erzeugt — und passive `POST_ONLY`-Limit-Orders füllen gegen genau dieses `lastPrice`.
   - Dadurch steigt die Trade-Anzahl in `R4_MARK_35BP` gegenüber `R1_BASELINE` von `712` auf `789` (**`+74` zusätzliche `S4B_XSEC`-Trades**, da deren passives `close ∓ 0,2 * ATR14`-Limit viel häufiger getroffen wird!).
   - Weil `BAR_1H_MARK`-Exits `lastPriceWickBps` komplett ignorieren, erhält `R4` den künstlichen Fill-Vorteil *gratis* ohne den Wick-Nachteil — das erklärt den Großteil des Sprungs von `+151,31R` (`R1`) auf `+172,63R` (`R4`).
   - **Pflicht-Gegenprobe in Phase 0B:** `R5_MARK_0BP` (`BAR_1H_MARK`, `0bp` Wick) sowie ein **Exit-only-Wick-Test** (Wick-Noise nur auf Stop/Trailing-Trigger, nicht auf passives Entry-Limit-Matching).
2. **Realitätsgrad des `35bp`-Wick-Modells:**
   Ein deterministischer, symmetrischer `±35bp`-LastPrice-Wick auf *100 % aller 1h-Bars* über 22 Monate ist kein Erwartungswert-Modell (auf Top-40-Bybit-Perpetuals liegt der Last/Mark-Spread im Normalregime typischerweise bei `1–5 bps` und springt nur episodisch bei Liquidationskaskaden auf `20–80+ bps`), sondern ein **Worst-Case-Stresstest**. Dass `R3` dabei auf `Calmar 1,11` (`E1` OOS PF `1,04`) kollabiert, bleibt dennoch ein gewichtiges Argument *gegen* `BYBIT_LASTPRICE_TICK`, weil Bybits natives TrailingStop unveränderlich an `LastPrice` gekoppelt ist.

### 1.2 Verbleibende Live-Ausführungsrisiken von `BAR_1H_MARK` (vor Default-Umstellung zwingend abzusichern)

| # | Live-Risiko | Technische Ursache im aktuellen Code | Schweregrad | Zwingende Prüfung / Absicherung vor Default-Switch |
| :--- | :--- | :--- | :---: | :--- |
| **1** | **LastPrice-Klines als Input für „MarkPrice“-Chandelier** | `ReconcilerWatchdog.computeClosed1hExtremeSinceEntry` nutzt `getBars1h()` aus `/v5/market/kline` (**LastPrice-OHLC**, nicht `/v5/market/mark-price-kline`!). Ein einzelner LastPrice-Scam-Wick in einer 1h-Kerze zieht `closed1hExtreme` nach oben/unten, ratcheted den SL zu eng — und kann bei sofortigem Snap-Back über `chandelierAlreadyBreached` einen **ungewollten Market-Exit** auslösen. *Im Digital Twin `R4` war `klines1h` sauber und nicht mit `35bp` verrauscht, weshalb dieser Effekt im Replay unsichtbar blieb!* | **Hoch** | Klären, ob `BAR_1H_MARK` für `closed1hExtreme` bewusst `/v5/market/mark-price-kline` abrufen sollte (echtes Mark-OHLC) — oder im Twin gezielt LastPrice-Wicks in `klines1h` injizieren und den Impact quantifizieren. |
| **2** | **Intrabar-Round-Trip / Flash-Crash zwischen zwei 1h-Closes** | Der **harte Verlust-Cap** (`1.0R` oder letzter Ratchet-SL) liegt permanent serverseitig als `MarkPrice`-SL auf Bybit (`INV_01` bleibt intakt — kein unbegrenztes Tail-Risiko). **Aber:** Läuft ein Trade intrabar `+2,5R` ins Plus und crasht vor dem 1h-Close komplett zurück, gibt `BAR_1H_MARK` den gesamten intrabar Buchgewinn bis zum alten SL ab (während natives Trailing unterwegs nachgezogen hätte). Bei teilweisem Reversal unter `candidateChandelierSl`, aber über dem alten SL, erfolgt zum Stundenwechsel ein **client-seitiger Market `reduceOnly`-Exit** (`chandelierAlreadyBreached`). | **Mittel** | In Phase 0B auf `30m`-Kerzen (oder 1m/5m-Stichprobe hochvolatiler Tage) prüfen, wie oft `chandelierAlreadyBreached` auftritt und wie hoch die zusätzliche Exit-Slippage durch Market-Closes an Stundengrenzen ist. |
| **3** | **VPS-Abhängigkeit, Rate-Limit (`10006`) & API-Ausfall beim stündlichen Ratchet** | Anders als bei `BYBIT_LASTPRICE_TICK` lebt die Trailing-Logik nicht auf Bybits Matching-Engine, sondern im lokalen Reconciler. Bei VPS-Downtime, Netzwerkausfall oder Bybit-API-Störung (`10006`/`503` — gerade bei Volatilitätsspitzen!) friert der SL auf dem alten Niveau ein. Zudem besteht zwischen `getPositions()` und `setTradingStop()` ein **TOCTOU-Fenster**: Rutscht `markPrice` während des Calls unter `newSl + 3*tickSize`, lehnt Bybit ab (`10001`) und der Forced-Exit verzögert sich um bis zu `30s` bis zum nächsten Reconcile-Zyklus. | **Mittel** | Fault-Injection-Test (Phase 0B / Test-Suite): `10006`/`503`/TOCTOU exakt beim stündlichen Ratchet + verifizierte schnelle Recovery. Bei `maxOpenSlots = 5` ist die reine Call-Last gering (`<= 5` `setTradingStop`-Calls/Stunde), aber bei `10001`-TOCTOU-Rejection sollte geprüft werden, ob sofortiger Re-Check auf `chandelierAlreadyBreached` sinnvoller ist als `30s` Wartezeit. |
| **4** | **Stale `fallbackBars1hCache` an der Stundengrenze (`XX:00:00–XX:00:25`)** | Der Reconciler läuft auf einem unaligned `30s`-Intervall, während der Hourly Scan erst bei `XX:00:25 UTC` (`hourlyScanDelaySec = 25`) läuft. Feuerte `reconcileOnce` bei `XX:00:02` (vor Kline-Roll), greift `getBars1h()` auf `fallbackBars1hCache` zurück (`hourBucket = floor(nowMs / 1h)`), **ohne** zu prüfen, ob die gecachte Fallback-Antwort bereits die frisch geschlossene `(XX-1):00`-Bar enthält. Schlägt der reguläre Scan bei `XX:00:25` für ein Symbol fehl, bliebe der Ratchet für die gesamte Stunde blind. Außerdem fällt ein `XX:00:02`-Forced-Exit genau in den `0–10s`-Algo-Burst an der Stundengrenze. | **Mittel** | Im Review für Agy vermerken: `fallbackBars1hCache` sollte analog zu `klineCache1h` eine `last.open_time >= expectedLatestClosedOpen`-Frischeprüfung haben; Forced-Exits idealerweise nicht in den ersten `10s` nach Stundenwechsel ohne frische Bar auslösen. |
| **5** | **Entry-Bar-Verzögerung (`firstPostEntryBarOpenMs`)** | Bei `POST_ONLY`-Fills mehr als `60s` nach Stundenbeginn (Standard bei passivem Fill) wird die laufende Entry-Kerze kausal übersprungen (`reconcilerWatchdog.ts:698`). Das ist korrekt (Zero-Lookahead), bedeutet aber `0` Trailing-Ratchet für die ersten bis zu `59` Minuten (Initial-SL schützt). | **Niedrig (Design)** | Akzeptabel und 1:1 paritätisch mit Phantom-Ledger; keine Änderung nötig, nur dokumentieren. |

### 1.3 Urteil zu Frage 1
**Strukturell klares Ja zu `BAR_1H_MARK`, aber erst nach 2-stufiger Freigabe:**
1. **Phase 0B:** `R5_MARK_0BP` + Exit-only-Wick-Test + Klärung `mark-price-kline` vs. `kline` (LastPrice).
2. **Betriebliche Härtung + 2–4 Wochen Demo/Small-Live-Telemetrie** (Beobachtung von `chandelierAlreadyBreached`-Quote, Ratchet-Fehlerrate und `stop_slippage` vs. `BYBIT_LASTPRICE_TICK`), bevor der Production-Default umgestellt wird.

---

## 2. Review-Frage 2: `D0.3` Stress-Resilienz von `E1_PURE` (`IOC_LIMIT` vs. Live-Telemetrie)

### 2.1 Warum `E1_PURE` in `D0.3` schneller bricht als `S4B_XSEC`

Der Vergleich unter `volScaled30m` (~`22,89 bps` mittlere Stop-Slippage) zeigt:

- **Stop-Slippage allein (`0 %` MissWin):**
  - `E1_PURE`: `+44,84R → +31,51R` (`-13,33R`, `-0,0466R/Trade`, entspricht **29,7 %** der Brutto-Edge).
  - `S4B_XSEC`: `+106,47R → +80,07R` (`-26,40R`, `-0,0620R/Trade`, entspricht **24,8 %** der Brutto-Edge).
- **Zusätzlicher Winner-Miss:** Jede `+5 %` asymmetrisch verpasster Gewinner kostet `E1_PURE` ca. **`-8,66R`** (`-0,030R/Trade`). Der Break-Even von `E1_PURE` unter `volScaled30m` liegt bei **`~18,2 %` Winner-Miss**.
- **Die strukturelle Ursache** ist *nicht* schlechtere Ausführungsqualität von `E1`, sondern die Kombination aus:
  1. kleinerem Baseline-Edge-Puffer (`+0,1568R` / PF `1,33` vs. `S4B` `+0,2499R` / PF `1,51`), und
  2. engerem minimalen Stop-Loss-Floor (`1,0 %` bei `E1` `Swing-16` vs. `2,0 %` bei `S4B`), wodurch `23 bps` Stop-Slippage bei engen `E1`-Stops bis zu **`0,23R`** ausmachen.

### 2.2 Kritische Einordnung von `volScaled30m` + `20 %` MissWin (Kein Alarmismus!)

1. **`volScaled30m` (~`23 bps` Mittelwert) überschätzt reale Stop-Slippage für kleines Kapital deutlich:**
   Bei `$700–$10.000` Equity und `0,75 %` Risk liegen Einzelpositionsgrößen auf Top-40-Bybit-Perpetuals meist bei `$150–$2.000` Notional. Dort ist der eigene Orderbuch-Impact vernachlässigbar; reale Stop-Slippage besteht im Normalregime aus Half-Spread + Trigger-Latenz (`~3–8 bps`), nicht `23 bps` im *Mittel* über alle Trades. Die `30m`-Kerzen-Range vermischt direktionale 30-Minuten-Volatilität mit Millisekunden-Ausführungsgaps und ist daher ein **extremer Liquiditäts-Tail-Stresstest**, kein erwarteter Live-Mittelwert.
2. **Exakte Break-Even-Rechnung für `IOC_LIMIT` bei `E1_PURE`:**
   Ein Wechsel von `POST_ONLY` auf `IOC_LIMIT` (`maxEntrySlippageBps = 15`) ist kein Free Lunch:
   - Sicherer Fee-Nachteil: Taker `5,5 bps` minus Maker `2,0 bps` = **`+3,5 bps`** auf *jeden* Trade.
   - Spread-Crossing + Post-Close-Runaway-Slippage (nach `hourlyScanDelaySec = 25s`): realistisch **`+2 bis +6 bps`** zusätzlich → gesamt **`+5,5 bis +9,5 bps`/Trade**.
   - Bei typischer `E1`-SL-Distanz (`2,0 %–2,5 %`) kostet `IOC_LIMIT` sicher **`~0,025R–0,040R`/Trade** (`~7R–11R` über `286` Trades) — und verliert trotzdem die extremsten Runaway-Gewinner jenseits des `15 bps`-Caps (`IOC_SLIPPAGE_CAP_EXCEEDED`).
   - **Equivalenzpunkt:** `IOC_LIMIT` schlägt `POST_ONLY` bei `E1_PURE` nur dann netto, wenn die **reale asymmetrische `winner_miss_rate`** (Differenz zwischen verpassten Gewinnern und verpassten Verlierern) dauerhaft oberhalb von ca. **`6 %–8 %`** liegt.
3. **Warum ein Backtest von `IOC_LIMIT` vs. `POST_ONLY` in Phase 1 kaum Aussagekraft hat:**
   Auf `1h`- oder `30m`-OHLC-Kerzen sind sowohl die `POST_ONLY`-Queue-Cross-Schwelle (`2–3 bps`) als auch die `IOC`-Entry-Slippage (`5 bps`) und die fehlende `25s`-Scan-Verzögerung **reine Modellannahmen**. Ein Phase-1-Backtest vergleicht daher primär zwei Simulator-Annahmen gegeneinander statt echter Orderbuch-Mikrostruktur — und verbrennt dabei DSR-Budget.

### 2.3 Urteil zu Frage 2
**Klare Empfehlung: Erst 4–8 Wochen echte Live-Telemetrie aus Track 1 abwarten — KEIN vorgezogener `IOC_LIMIT`- oder „Hybrid-TTL“-Test in Phase 1.**

- **Begründung:** Track 1 (`attributionEngine.ts`) misst bereits exakt `winner_miss_rate` (via `EXEC_POSTONLY_EXPIRED`/`EXEC_POSTONLY_REJECTED` Phantoms) und `stop_slippage` (gegen `lastActiveStopPrice`). Nur reale Mainnet-Fills zeigen, ob die `25s`-Verzögerung + `clampPostOnlyLimitToBbo` tatsächlich eine `> 10 %` Winner's-Curse-Asymmetrie erzeugt.
- **Konkreter Beobachtungs-Fix (0 % Strategie-Änderung, für Agy vormerken):** In `attributionEngine.ts` (`evaluateLiveDrift`) werden `winner_miss_rate` und `stop_slippage` aktuell **über beide Sleeves aggregiert**. Da `S4B` eine `120m`-Pullback-Limit-Physik und `E1` eine `45m`-Close-Entry-Physik hat, kann eine hohe `E1`-Winner-Miss-Rate im Gesamtdurchschnitt maskiert werden. **Sleeve-getrennte Ausweisung (`E1_PURE` vs. `S4B_XSEC`) im Weekly Quant Report ist zwingend.**
- **Vorab registrierte, binäre Entscheidungsregel (nach `N >= 30` `E1`-Orderversuchen im Live-Betrieb):**
  - **`POST_ONLY` behalten**, solange `E1` `winner_miss_rate <= 12 %` (bzw. Asymmetrie `winner_miss - loser_miss <= 6 Prozentpunkte`) und `stop_slippage` Median `<= 10 bps`.
  - **Erst bei Überschreitung** genau **einen** binären Test fahren (`E1: IOC_LIMIT(15bp)` vs. `E1: POST_ONLY`, `S4B` bleibt `POST_ONLY`) — **keine** neuen Hybrid-TTL-Zustandsmaschinen bauen.

---

## 3. Review-Frage 3: `D0.4c` Cross-Sleeve-Kollisionen (`E1` blockiert durch `S4B`)

### 3.1 Konfluenz oder Selektionsartefakt? (Nüchterne Statistik & Ökonomie)

Die Zahl `+28,60R` (`+0,4268R/Trade`, PF `2,37`, WR `49,3 %`) auf `n = 67` blockierten `E1`-Signalen sieht optisch verlockend aus, hält aber einer strengen Quant-Prüfung als Begründung für eine Regeländerung **nicht** stand:

1. **Statistische Signifikanz nach Multiple-Testing (DSR):**
   Bei der typischen Einzeltrade-Streuung des Chandelier-Profils (`σ ≈ 1,4R–1,7R`) beträgt der Standardfehler bei `n = 67` rund `SE ≈ 0,18R–0,21R`.
   - Die Differenz zur `E1`-Baseline (`+0,4268R - 0,1568R = +0,270R`) entspricht lediglich **`t ≈ 1,3–1,5`** (`p ≈ 0,13–0,19` zweiseitig) — schon *vor* Korrektur für das multiple Screening der `D0.4a`–`D0.4e`-Slices nicht signifikant.
2. **Drei strukturelle Artefakte, die in `D0.4c` noch nicht bereinigt sind:**
   - **Konditionierungs- & Doppelzählungs-Bias:** Warum ist `S4B` überhaupt noch offen, wenn Stunden oder Tage später ein `E1`-Signal auf demselben Symbol feuert? Weil der `S4B`-Top-2-Leader-Trade **nicht ausgestoppt wurde und der Trend noch intakt ist** (überlebender Trend-Zustand)! Da beide Sleeves denselben 4h-SuperTrend-Filter teilen, dürften fast alle `67` Kollisionen **gleichgerichtet** sein. Das Portfolio ist auf diesem Coin **bereits durch `S4B` investiert** — die `+28,60R` sind hochkorrelierte Doppel-Allokation auf denselben Move, keine unkorrelierte Zusatz-Alphaquelle.
   - **Fehlender Train/OOS- & Cluster-Split:** Ohne Aufschlüsselung nach `Train Y1` vs. `Blind-OOS Y2` und ohne Session-Clusterung bleibt offen, ob wenige Trend-Wochen einen Großteil der `67` Fälle dominieren.
   - **Direkter Verstoß gegen das Pyramiding-ADR (`AGENTS.md`, `2026-12-01`):** Eine zweite gleichgerichtete Position auf demselben Symbol ist ökonomisch **identisch zu One-Way-Pyramiding** (`1,50 %` Risiko auf einem Altcoin, erhöhte Korrelations-/Gap-Drawdown-Spitzen), das bereits empirisch verworfen wurde.

### 3.2 Der eigentlich härteste Befund in `D0.4c`

Während die `67` blockierten `E1`-Signale ein schwaches, überlappendes Signal sind, ist der **zweite Befund aus `D0.4c` glasklar und handlungsrelevant**:
- `S4B` Rank-3-Fallback: `n = 54`, **`-4,24R`** (`AvgR -0,0784R`, PF `0,83`).
- `S4B` Rank-4-Fallback: `n = 35`, **`-3,85R`** (`AvgR -0,1099R`, PF `0,80`).
- Kombiniert **`-8,09R` auf `n = 89` Trades**! Das beweist eine steile Alpha-Degeneration jenseits der Top-2-XSEC-Leader. **Ein Rank-3/4-Fallback darf definitiv NICHT implementiert werden.**

Außerdem zeigt der Befund `S4B blockiert durch E1` (`n = 65`, `+0,1193R`, PF `1,26` — also deutlich *schwächer* als der `S4B`-Gesamtschnitt von `+0,2499R`), dass die bestehende `00:00 UTC`-Priorität (`E1` vor `S4B` in `executionEngineV7.ts:416`) keinen massiven Schaden anrichtet.

### 3.3 Urteil zu Frage 3 & `INV_03`

- **`INV_03` (strikt max. 1 Position/Pending pro Symbol über beide Sleeves) MUSS UNANGETASTET BLEIBEN.**
  Auf Bybit im One-Way-Mode (`positionIdx = 0`) würde ein Aufbrechen von `INV_03` Positionen serverseitig zu einer Mischposition verschmelzen und unabhängige Sleeve-SLs, Chandelier-Parameter (`1,4R` vs. `1,6R`), Time-Stops (`140h` vs. `120h`) sowie exaktes `closed-pnl`-Accounting (`INV_08`) zerstören. Das Risiko-Nutzen-Verhältnis ist katastrophal schlecht.
- **Saubere, falsifizierbare Prüfung (streng `INV_03`-konform):**
  1. **Phase 0B (reine Null-DSR-Diagnose):** Die `67` Kollisionen zerlegen in (a) `Train Y1` vs. `Blind-OOS Y2`, (b) `Same-Direction` vs. `Opposite-Direction`, und (c) realisierte Performance der **blockierenden `S4B`-Positionen** genau auf diesen `67` Events. (Erwartung: Die blockierenden `S4B`-Trades verdienen den Großteil dieser Bewegung bereits selbst.)
  2. **Einzige saubere, parameterfreie Phase-1-Hypothese (nur falls Phase 0B eine echte Lücke zeigt):**
     - **H-Kollision (Prioritäts-Check bei `00:00 UTC`):** Da `S4B` langfristig die höhere Expectancy (`+0,25R` vs. `+0,16R`) hat, ließe sich rein binär prüfen, ob bei gleichzeitiger `00:00 UTC`-Kollision `S4B`-Priorität vor `E1` (bei intaktem `INV_03`) besser ist — wobei die Zahlen (`n = 65`, `+0,1193R`) bereits nahelegen, dass der Effekt minimal ist.
     - **Kein** Risk-Up-Sizing / Pyramiding auf offenen `S4B`-Positionen bei späterem `E1`-Signal: Das würde einen neuen Sizing-Multiplikator einführen (Overfitting-Risiko) und die Einzelwert-Risikokappe aufweichen.

---

## 4. Review-Frage 4: `E1_PURE SHORT` in Train Y1 (`-2,60R`) vs. Blind-OOS Y2 (`+13,46R`)

### 4.1 Warum jede Short-Sonderregel ein klassischer Overfitting-Fehler wäre

Die Zahlen sprechen eine eindeutige Sprache:
- `E1_PURE SHORT` gesamt: `N = 151`, `+10,86R` (`AvgR +0,0719R`, PF `1,15`).
  - `Train Y1 (2025)`: ca. `75` Trades, `-2,60R` (`AvgR ≈ -0,035R`, PF `0,93`).
  - `Blind-OOS Y2 (2026)`: ca. `76` Trades, `+13,46R` (`AvgR ≈ +0,177R`, PF `1,39`).
- Ein Blick auf die Bootstrap-Konfidenzbänder in `attributionEngine.ts` (`FULLSTACK_22M_REFERENCE`) zeigt: Selbst bei `N = 60`–`100` Trades reicht das normale 90-%-Zufallskorridor-Minimum (`p05`) für `E1_PURE` bis **`-0,190R` bzw. `-0,127R`**. Ein Y1-Ergebnis von `-0,035R` liegt damit **mitten im normalen 1-Sigma-Stichprobenrauschen** eines Bullen-/Chop-Jahres.
- Auch `S4B_XSEC SHORT` zeigt denselben Regime-Sprung (OOS Y2 allein `+51,28R`, PF `1,83` vs. Train Y1 `+25,76R`). Hätte man auf Basis von Train Y1 eine Short-Sperre oder Short-Sonderparameter eingebaut, hätte man `+13,46R` saubere Blind-OOS-Performance und den wichtigsten Portfolio-Regime-Stabilisator im Bärenmarkt vernichtet.

### 4.2 Gibt es dennoch eine fundamentale, parameterfreie Ursache für den Rückstand von `E1 SHORT` (`+0,072R`) vs. `E1 LONG` (`+0,252R`)?

**Ja!** Ein direkter Abgleich zwischen `E1_PURE` (wo `SHORT` um `-0,18R/Trade` hinter `LONG` liegt) und `S4B_XSEC` (wo `SHORT` mit `+0,2477R` exakt auf Augenhöhe mit `LONG` `+0,2559R` liegt) offenbart **zwei konkrete, ökonomisch begründbare, parameterfreie Asymmetrien im aktuellen System**:

1. **Versteckte Asymmetrie im `GUARD-2` Adverse-Funding-Veto (`src/server/execution/safetyKernel.ts:566–578`):**
   - `evaluateAdverseFundingVeto` nutzt `baselineBps = 1.0` und `thresholdBps = 2.0`:
     - Für **`E1 LONG`**: `adverseFundingBps = fundingRateBps - 1.0 >= 2.0` → Veto erst ab **`fundingRate >= +3,0 bps / 8h`** (echte Überhitzung!).
     - Für **`E1 SHORT`**: `adverseFundingBps = -(fundingRateBps - 1.0) >= 2.0` → Veto schon ab **`fundingRate <= -1,0 bps / 8h`**!
   - **Ökonomische Konsequenz:** Während `E1 LONG` eine Toleranz von `+3,0 bps` ab Null erhält, wird `E1 SHORT` bereits bei leicht negativem Funding (`-1,0 bps`) blockiert — genau dann, wenn in Krypto-Abwärtstrends echtes Downside-Momentum einsetzt! `S4B_XSEC SHORT` ist von `GUARD-2` Funding explizit ausgenommen (`executionEngineV7.ts:1176`) und liefert prompt PF `1,52` (OOS `1,83`).
   - Das ist ein **realer, struktureller Mechanismus**, der in Phase 0B ohne jedes Parameter-Mining über den `E1_GUARD2_FUNDING`-Counterfactual-Split (`LONG` vs. `SHORT`) geprüft werden kann.
2. **Breadth-Asymmetrie (`ALL40_40PCT`) × Krypto-Short-Squeeze-Mikrostruktur:**
   - Unter `ALL40_40PCT` darf `E1 SHORT` handeln, sobald `shortAlignedAll40 >= 40 %`, also bis **`all40BullShare <= 60 %`** (`breadthEngine.ts:247,273`).
   - Im 2025er Bullenmarkt bedeutet das: `E1 SHORT` shortet `1h`-Pullbacks in einem Umfeld, in dem `50 %–60 %` der Top-40-Coins noch über dem 20d-EMA liegen. Kombiniert mit dem engen `E1`-Stop-Floor (`1,0 %`) und dem engeren Chandelier (`0,4R/1,4R`) führen bullische Short-Squeezes zu überproportionalen Stop-Outs — während `S4B SHORT` erst ab `<= 55 %` aktiv wird, nur die Top-2 schwächsten Nachzügler shortet und einen `2,0 %`-SL-Floor plus `0,6R/1,6R`-Chandelier besitzt.

### 4.3 Urteil zu Frage 4
- **Keine Short-Sonderregeln, kein Short-Deweighting, kein separates Short-Parameter-Set.**
- **In Phase 0B (Null-DSR-Diagnose):**
  1. `E1_GUARD2_FUNDING` Counterfactual getrennt nach `LONG` vs. `SHORT` (Train Y1 vs. OOS Y2) auswerten: Schützt das `-1,0 bps`-Veto `E1 SHORT`, oder leckt es systematisch gute Short-Trends?
  2. `E1_PURE SHORT` nach 20d-Breadth-Zonen (`< 40 %`, `40 %–50 %`, `50 %–60 %`) aufschlüsseln, um den reinen Bull-Regime-Anteil in Train Y1 sauber zu beziffern.

---

## 5. Priorisierte Roadmap-Empfehlung für Phase 0B & Phase 1 (DSR-Budget-Schutz)

Um das Deflated-Sharpe-Budget streng sauber zu halten, sollten **Diagnostik (Phase 0B, Null-DSR)**, **echte Ausführungsphysik (Track 1 Live-Telemetrie)** und **maximale 1–2 saubere Hypothesen (Phase 1)** strikt getrennt bleiben.

### Priorität 1 — Phase 0B (Null-DSR-Abgleich & Verifikation, vor jeder Hypothese)
1. **`R5_MARK_0BP` & entkoppelter Exit-only-Wick-Replay:** Trennt den echten `BAR_1H_MARK`-Vorteil vom `+74`-S4B-Fill-Artefakt aus `R4_MARK_35BP`.
2. **`BAR_1H_MARK` Live-Härtungsprüfung:**
   - Klärung `/v5/market/mark-price-kline` vs. `/v5/market/kline` (LastPrice-OHLC-Wick-Test im Twin).
   - Prüfung `fallbackBars1hCache`-Frischeguard an Stundengrenzen + Fault-Injection (`10006`/TOCTOU) beim stündlichen Ratchet.
   - Zählung und Slippage-Analyse aller `chandelierAlreadyBreached`-Forced-Exits.
3. **Zero-DSR-Zerlegung offener Strukturfragen:**
   - `E1_GUARD2_FUNDING` Counterfactual-Split `LONG` vs. `SHORT` (Prüfung des `baselineBps = 1.0`-Effekts).
   - `E1 SHORT` nach Breadth-Buckets (`<40 %`, `40–50 %`, `50–60 %`) in `Y1` vs. `Y2`.
   - `D0.4c` Kollisionen (`n = 67`) nach `Y1`/`Y2`, Same- vs. Opposite-Direction und Performance der blockierenden `S4B`-Trades.
4. **Track-1-Telemetrie schärfen (0 % Strategie-Änderung):** `winner_miss_rate` und `stop_slippage` im Weekly Quant Report künftig **pro Sleeve (`E1_PURE` vs. `S4B_XSEC`)** ausweisen.

### Priorität 2 — Phase 1 (Streng limitiertes Hypothesen-Budget, max. 1–2 Tests)
1. **Default-Switch-Kandidat `BAR_1H_MARK` (Ausführungsphysik, kein Strategie-Parameter):** Nur nach grünem `R5_MARK_0BP`, geklärter MarkPrice-Kline-Frage und erfolgreicher Demo/Small-Live-Validierung.
2. **Optional — Symmetrie-Check `GUARD-2` Funding-Baseline (`baselineBps = 0.0` vs. `1.0`, nur falls Phase 0B klares `REVIEW_LEAK` auf `E1 SHORT` zeigt):** Ein einziger, ökonomisch fundierter, symmetrischer A/B-Test (beide Seiten erst ab `>= 2,0 bps` echtem Adverse Funding blockieren statt `-1,0 bps` für Shorts / `+3,0 bps` für Longs), nur freigeben bei Verbesserung in **beiden** Zeiträumen (`Train Y1` UND `Blind-OOS Y2`).
3. **Bedingter späterer Test (erst nach 4–8 Wochen Track-1-Live-Daten):** Binärer `E1: IOC_LIMIT(15bp)` vs. `E1: POST_ONLY`-Vergleich **nur**, falls reale Live-Telemetrie eine asymmetrische `E1` `winner_miss_rate > 12 %` bestätigt.

### Bewusst VERWERFEN (nicht testen — schützt DSR & Invarianten)
- **`CPPI=STD` als Default oder Schutzmaßnahme:** Empirisch dominiert von `CPPI=OFF` (erhöht sogar `P(DD >= 25 %)` im Block-Bootstrap von `15,54 %` auf `17,28 %`). `CPPI=OFF` fest verankern.
- **`S4B` Rank-3/4-Fallback auf Kollisionstagen:** Empirisch stark negativ (`-8,09R`, PF `~0,82`). Sofort verwerfen.
- **Aufweichung von `INV_03` (Cross-Sleeve-Pyramiding / 2 Positionen pro Symbol):** Statistisch nicht belastbar (`t ≈ 1,4`), verletzt One-Way-Mode-Sauberkeit, dupliziert Risiko und widerspricht dem Pyramiding-ADR (`2026-12-01`).
- **`E1_PURE SHORT`-Sonderregeln / Short-Deweighting:** Durch `Blind-OOS Y2` (`+13,46R`, PF `1,39`) widerlegt; reines Regime-Overfitting-Risiko.
- **Ausschluss der `S4B` `45 %–55 %`-Breadth-Zone (`D0.4a`):** Weiterhin positiv (`+3,81R`, PF `1,21` bei nur `n = 36`); kein Eingriff.
- **Vorgezogene `IOC_LIMIT`- oder „Hybrid-TTL“-Optimierung im Backtest:** Ohne reale Orderbuch-Queue-Daten reines Simulator-Rauschen.
