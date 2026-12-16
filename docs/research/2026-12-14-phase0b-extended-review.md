# Phase 0B-Extended Second-Opinion Quant Review — 48M PIT & Survivorship Audit (`Apex v7.1 Pure Quant`)

> **Verfasser:** Google AI Studio / Gemini Deep Research (Second-Opinion-Review gemäß `docs/AI_STUDIO_CONTRACT.md` und `AGENTS.md`)
> **Bezug:** Phase-0B-Extended Audit (`2026-12-14-phase0b-extended-briefing.md`, 48M PIT vs. Static, Tracks A–C, Delisting-Attribution)
> **Status:** **HARD STOP für Mainnet-Skalierung bestätigt.** Strikte forensische Einordnung ohne Parameter-Mining und ohne Code-Änderungen (`0` Edits in `src/`).

---

## 1. Executive Verdict — Ein Audit, das echtes Kapital gerettet hat

Der 48-Monats-Point-in-Time-Audit (`2022-12` bis `2026-12` inkl. `326` geschlossener Bybit-Kontrakte, `0` Orakel-Verstöße, `60d`-Paritätsgate mit `0` Diffs) ist die wertvollste Diagnose der gesamten bisherigen Projektgeschichte. Sie falsifiziert die scheinbare `> 80 %/a`-Rendite (`Sharpe 2,23`) vollständig und schützt vor einem verfrühten Mainnet-Deployment.

Gleichzeitig zeigt eine tiefere forensische Zerlegung der Zahlen **drei kritische Muster, die über das reine Label „Survivorship-Bias“ hinausgehen** und den entscheidenden Unterschied für die nächsten Schritte ausmachen:

1. **Die 2×2-Matrix (`Era 1` vs. `Era 2` × `PIT` vs. `STATIC`) entlarvt ZWEI getrennte Effekte — nicht nur einen:**
   - **86,4 % des gesamten `-159,98R`-Deltas (`-138,22R`) entstanden in `2025–2026`**, obwohl im Bullenjahr `2024` das kausale `U1_PIT` (`+21,75R`) sogar leicht *besser* abschnitt als `U3_STATIC` (`+18,92R`)!
   - Selbst auf dem **statischen** `APEX_V7_UNIVERSE` (`U3_STATIC`) brach die Performance in `2023–2024` (dem echten Pre-Development-Out-of-Sample!) auf **`+0,0463R/Trade`, PF `1,09`, `t = +0,94`** ein — und `P3_STATIC` löste im Juli 2023 ebenfalls den `25 %`-Kill-Switch aus!
   - Das bedeutet: Wir haben es gleichzeitig mit **(a) Architektur-/Ära-Overfitting auf `2025–2026`** UND **(b) einer Überlagerung aus Ex-Post-Universumsselektion und extremer `30d`-Turnover-Meme-/Hype-Kontamination (`303` Symbole, `10,66` neue Coins/Monat!)** zu tun.
2. **Versteckter `Total R → Equity`-Verdampfungs-Bug (`+42,38R` ergibt nur `+1,08 %` Equity!):**
   In `U1_PIT` führten `+42,38R` (bei `0,75 %` Basis-Risiko naiv `~+31,8 %` Log-Return) zu lediglich **`+$7,54` (`+1,08 %`, CAGR `+0,27 %`)** — eine **Verdampfung von rund `~30 Prozentpunkten` (`~41R`!)** durch Volatilitäts-Drag, `$700`-Rundung und sehr wahrscheinlich **pro-zyklischen Gegenwind von `InvVol [0.60..1.30]`** (volles `1,30x`-Risiko im ruhigen 2023-Chop, halbiertes `0,60x`-Risiko in volatilen Trend-Breakouts).
3. **Klare Diagnose zu den Sleeves & Execution:**
   - **`BAR_1H_MARK` ist endgültig bestätigt:** Auch unter entkoppeltem `EXIT35BP` und auf feindlichen 48M-PIT-Daten dominiert `BAR_1H_MARK` (`+16,14R` ggü. `LTP 0bp`, `+145,19R` ggü. `LTP 35bp`, `-12,4 Prozentpunkte` weniger DD als `LTP 0bp`).
   - **`E1_PURE` hat auf kausalem PIT keinen nachgewiesenen Edge** (`-10,56R` über `843` Trades, PF `0,97`, `t = -0,29`; auch auf `U3_STATIC` in 2023 `-27,61R`).
   - **`S4B_XSEC` ist der einzige tragfähige Kern** (`+52,94R` über `843` Trades, positiv in **allen 4 Kalenderjahren** auf PIT!), aber mit `avgR = +0,0628R`, PF `1,12` und `t = +1,19` auf rohem `30d`-Turnover-PIT **statistisch noch nicht signifikant** und ohne Puffer gegen reale Stop-Slippage (`D0.3`: `~0,06R/Trade`).
   - **Warnung vor voreiligem 3. Sleeve:** Kein Range-/Mean-Reversion-Sleeve bauen, *bevor* die Universums-Zerlegung und die Zukunft von `E1_PURE` sauber geklärt sind!

---

## 2. Forensische Tiefenanalyse: Warum die `-160R`-Lücke NICHT nur klassischer Survivorship-Bias ist

### 2.1 Die entscheidende 2×2-Matrix (Track B, `BAR_1H_MARK 0bp`)

| Universum | `Era 1: 2023–2024` (Echtes Pre-Dev-OOS) | `Era 2: 2025–2026` (Entwicklungs-Ära) | Gesamt 48M |
| :--- | :--- | :--- | :--- |
| **`U1_PIT`** (Kausal Top-40 `30d`-Umsatz) | `882` Tr. · `+18,12R` (`+0,0205R`, PF `1,04`, `t=+0,43`) | `804` Tr. · `+24,26R` (`+0,0302R`, PF `1,06`, `t=+0,63`) | `+42,38R` (`+0,0251R`, `t=+0,74`) |
| **`U3_STATIC`** (`APEX_V7_UNIVERSE`) | `861` Tr. · **`+39,88R` (`+0,0463R`, PF `1,09`, `t=+0,94`)** | `749` Tr. · **`+162,48R` (`+0,2169R`, PF `1,46`, `t=+3,68`)** | `+202,36R` (`+0,1257R`, `t=+3,31`) |
| **Delta (`U1_PIT - U3_STATIC`)** | **`-21,76R`** (`-0,0258R/Tr.`, `2024` sogar `+2,83R` pro PIT!) | **`-138,22R`** (`-0,1867R/Tr.` — **86,4 % des Gesamt-Deltas!**) | **`-159,98R`** |

### 2.2 Warum das ein Paradoxon für die einfache „Ex-Post-Gewinner“-Erklärung ist

Ein klassischer „Ex-Post-Gewinner“-Bias (Coins auszuwählen, die bis Ende 2026 überlebt und stark gestiegen sind) wirkt vor allem auf **LONG-Trades** und in **Bullenmärkten** (`2024`). Die Empirie zeigt jedoch das genaue Gegenteil:
- Im Bullenjahr **`2024`** schlug `U1_PIT` (`+21,75R`) das statische `U3_STATIC` (`+18,92R`) sogar leicht!
- Den größten Abstand erzeugte **`2026`** (`U3_STATIC +92,94R`, PF `1,58` vs. `U1_PIT +11,29R`, PF `1,05`, Delta **`-81,65R`**) — also genau das Bärenmarkt-Jahr, in dem `S4B SHORT` in Phase 0A `PF 1,83` lieferte!
- Zudem waren delistete Kontrakte in `U1_PIT` **leicht profitabel** (`165` Trades, `+7,27R`, PF `1,09`) mit nur `1` Forced-Settlement (`MATICUSDT`, `-0,2276R`).

**Schlussfolgerung:** Hinter den `-138,22R` in `2025–2026` verbergen sich **drei unterscheidbare Mechanismen**, die bisher vermischt sind:

1. **Mechanismus A — `30d`-Turnover-Toxizität („Hype-/Listing-Climax-Falle“ in `U1_PIT`):**
   - `U1_PIT` rotierte über **`303` Symbole** (`264` Nicht-`APEX_V7_UNIVERSE`-Coins) mit **`10,66` Neuzugängen pro Monat** (`26,6 %` monatlicher Universums-Churn!).
   - Ein reines **Trailing-`30d`-USDT-Volumen-Ranking** auf Bybit Perpetuals zieht 2025–2026 systematisch **frisch gelistete Memecoins, AI-Hype-Token und Short-Squeeze-Casinos genau am Höhepunkt ihres 30-Tage-Umsatz-Klimax** in die Top 40.
   - Das vergiftet **alle drei Schichten** von Apex v7.1 gleichzeitig:
     - **`S4B_XSEC`:** Die Top-2-/Bottom-2-Extreme werden von hypervolatilen Hype-Blowoffs gekapert, die statt mehrtägigem Trend-Follow-Through brutal mean-reverten oder an `GUARD-2 (Max-SL <= 4,5 %)` abprallen (`U1_PIT` generierte `18 %` weniger `S4B`-Signale als `U3_STATIC`: `1.833` vs. `2.229`).
     - **`Breadth (ALL40_40PCT)`:** Wenn über ein Viertel der `40` Coins jeden Monat aus neu gelisteten Hype-Token mit Post-TGE-Abverkauf besteht, misst der 20d-EMA (`EMA 480`) nicht mehr den Krypto-Makrotrend, sondern den Post-Listing-Verfall kurzlebiger Token.
     - **`E1_PURE`:** `1h`-Hidden-Divergence + enger `1,0 %`-`Swing-16`-Stop wird auf Casino-Token mit erratischen Liquidations-Spikes systematisch ausgestoppt.
2. **Mechanismus B — Echte Ex-Post-Kurierung von `APEX_V7_UNIVERSE` (Selection Bias):**
   - Obwohl alle 40 Coins in `src/shared/universe.ts` vor `2024-06` gelistet waren, ist die Liste **kein kausaler `2024-06`-Snapshot**: Damalige Top-40-Coins, die zwischen `2024` und `2026` delistet, rebranded oder kollabiert sind (`MATIC`, `FTM`, `EOS`, `MKR`, `OCEAN`, `RNDR` → `RENDER` etc.), fehlen oder wurden bereinigt.
3. **Mechanismus C — Stilles Architektur-Overfitting auf das `2025–2026`-Regime (belegt durch `U3_STATIC` selbst!):**
   - Selbst *ohne* jedes Universums-Problem fällt `U3_STATIC` in `2023–2024` von `+0,2169R/Trade` (`t = +3,68`) auf **`+0,0463R/Trade` (`t = +0,94`)** zurück.
   - Das beweist: Die Gesamtarchitektur (`E1` + `S4B` + `Breadth` + `GUARD-2` + `Chandelier`) profitierte in `2025–2026` massiv von stark ausgeprägten, direktionalen Trends (und wurde iterativ auf dieser Ära validiert), während das zähe Altcoin-Chop-Regime `2023` die aktuelle Doppel-Trend-Struktur nahe an den Break-Even drückt.

**Kernerkenntnis:** Solange Mechanismus A (heilbares Universums-Design: roher `30d`-Turnover statt kausaler Mature-/Large-Cap-Liquidität) nicht sauber von Mechanismus B + C (echter Selection-Bias & Ära-Overfitting) getrennt ist, darf **weder** auf Mainnet skaliert **noch** vorschnell das gesamte Konzept verworfen werden.

---

## 3. Drei weitere kritische Befunde aus den Zahlen

### 3.1 Das `Total R → Equity`-Verdampfungsproblem (`+42,38R` → nur `+1,08 %` Equity!)
Ein mathematischer Alarmwert im Briefing, der unbedingt aufgeklärt werden muss:
- `U1_PIT` erzielte **`+42,38R`** über 48 Monate. Bei `0,75 %` konstantem Risiko pro Trade entspräche das naiv `~+31,8 %` Log-Return (`~$960` Endkapital).
- Tatsächlich endete `U1_PIT` bei **`$707,54` (`+1,08 %`, CAGR `+0,27 %`)** — rund **`30 Prozentpunkte` (`~41R`!) gingen zwischen `R` und `USD` verloren!**
- Selbst bei `U3_STATIC` liegt `$2.381,34` (`+240 %`, Log-Return `+1,224`) deutlich unter dem linearen `202,36 * 0,0075 = +1,518` (`$3.194`), also ein Verlust von `~29 Prozentpunkten` (`~39R`).
- **Mögliche Ursachen (mit `0` DSR-Kosten direkt aus den vorhandenen Trade-Logs prüfbar):**
  1. **Negatives Timing durch `InvVol [0.60..1.30]`:** Skaliert `InvVol` das Risiko in ruhigen Chop-Phasen (`2023`) auf `1,30x` hoch (Verluste wiegen `-0,98 %`) und drosselt es in volatilen Trend-Breakouts auf `0,60x` herunter (Gewinne bringen nur `+0,45 %` pro `R`)? Bei Trendfolgern ist Volatilität häufig **positiv korreliert** mit positiven Fat-Tail-Renditen — dann zerstört `InvVol` systematisch USD-Rendite relativ zu `R`!
  2. **Geometrischer Varianz-Drag** (`-0,5 * σ² * T`) bei hoher Drawdown-Volatilität (`34,65 %` MaxDD).
  3. **`$700`-Kontogröße:** `qtyStep`-Abrundungen (`floorToStep`) und `$5,50` Min-Notional-Effekte verzerren effektive `riskUsd` besonders nach Drawdowns (wenn Equity Richtung `$480–$550` fällt).

### 3.2 `SAFE-04` (`25 %` Kill-Switch) ist bei `0,75 %` Dual-Sleeve-Risk mathematisch fehlkalibriert
- In Track A lösten **alle 4 Läufe inkl. `P3_STATIC`** binnen 7 Monaten (`06–07/2023`) den permanenten Kill-Switch aus und verpassten `41` Monate Marktgeschehen.
- Im Block-Bootstrap (`U1_PIT`) liegt `P(DD >= 25 %)` bei **`48,19 %` (1J)** und **`96,62 %` (4J)** — und der Kill-Switch **verschlechtert** die Median-CAGR (`-4,36 %` vs. `-0,63 %` auf 1J), weil er Konten strukturell am Drawdown-Tiefpunkt einloggt.
- **Konsequenz:** Ein permanenter `25 %`-Halt ist nur tragfähig, wenn die erwartete Portfolio-Volatilität bzw. das Risiko pro Trade (`riskPct`) so skaliert wird, dass `P(DD >= 25 %)` über 1–2 Jahre unter `10 %–15 %` bleibt — *vorausgesetzt*, es existiert überhaupt ein statistisch signifikanter kausaler Edge (`Sharpe >= 0,8`). Ein Kill-Switch repariert keinen Null-Edge.

### 3.3 Warnung vor dem geplanten „3. Range-/Mean-Reversion-Sleeve“ zum jetzigen Zeitpunkt
Die Idee eines unkorrelierten 3. Sleeves ist langfristig ökonomisch plausibel — **zum jetzigen Zeitpunkt wäre sie aber ein schwerer methodischer Fehler (DSR- und Overfitting-Falle)**:
- Wer jetzt einen Mean-Reversion-Sleeve entwickelt, während das `2023`-Chop-Loch frisch im Kopf ist, optimiert implizit gegen genau dieses historische Loch und überdeckt die ungelöste Kernfrage, ob `E1_PURE` und `S4B_XSEC` überhaupt echtes kausales Alpha besitzen.
- **Eiserne Reihenfolge:** Erst Universums-Forensik + Sleeve-Bereinigung (`E1` Go/No-Go) abschließen → **erst danach** auf dem fest eingefrorenen kausalen PIT-Universum einen 3. Sleeve mit striktem Blind-Split testen.

---

## 4. Schlanker, strikt DSR-disziplinierter Aktionsplan (`Phase 0C` → `Phase 1`)

Keine Parameter-Sweeps, keine Code-Änderungen an Live-/Demo-Logik, maximal **3 kausale Kontroll-Replays** plus **2 kostenlose Log-Auswertungen**:

### Schritt 1 — Kostenlose Post-Processing-Forensik (`0` neue Replays, `0` DSR-Kosten)
1. **`F4_EQUITY_DRAG_AUDIT` (auf bestehenden `U1_PIT`- und `U3_STATIC`-Trade-Logs):**
   - Korrelation zwischen `inverseVolMultiplier` und realisiertem `trueR` messen (`InvVol ON` vs. fixer `0,75 %`-Rechnung).
   - Aufklären, welcher Anteil der `-30 %`-Lücke (`+42,38R → +1,08 %`) von `InvVol`, Varianz-Drag oder `$700`-Rounding stammt.
2. **`F5_GAP_ATTRIBUTION` (auf bestehenden `U1_PIT`/`U3_STATIC` & `O1_PIT`/`O3_STATIC`-Logs):**
   - `LONG` vs. `SHORT` Split für `U1_PIT` vs. `U3_STATIC` in `2025–2026`.
   - Top-10-Gewinner- und Bottom-10-Verlierer-Symbole in `U3_STATIC` vs. `U1_PIT` (zeigt sofort, ob `5–8` ex-post gewählte Coins oder breite Hype-Coin-Verluste die `-160R` treiben).

### Schritt 2 — Kausale Universums-Zerlegung (max. `3` parameterfreie Kontroll-Replays, `BAR_1H_MARK 0bp`, ungelatcht)
1. **`F1_CAUSAL_MATURE40` (48M, kausales Quality-/Reife-Universum):**
   - **Strikt Zero-Lookahead:** Zu jedem Quartals- oder Monatsbeginn nur Kontrakte mit **Listing-Alter `>= 180 Tage`**, gerankt nach **180-Tage-Median-Tagesumsatz (USDT)** (immun gegen kurzlebige 30d-Hype-/Meme-Spikes!), Top-40 (optional mit `Top-40 rein / Top-50 raus`-Hysterese gegen Monats-Churn).
   - *Falsifizierbare Frage:* Trennt sauber **30d-Turnover-Meme-Toxizität** von echtem **Ex-Post-Selection-Bias** über alle 48 Monate (`Era 1` UND `Era 2`).
2. **`F2_MAJ10_PURE` (48M, `MAJ10_SYMBOLS` aus `src/shared/universe.ts`, `MAJ10_50PCT`-Breadth):**
   - **Null Survivorship-Bias, Null Churn** (alle 10 Majors existieren seit `<= 2021`).
   - *Falsifizierbare Frage:* Besitzen `E1_PURE` und `S4B_XSEC` auf den 10 liquidesten Kern-Assets überhaupt eine positive 48M-Expectancy?
3. **`F3_FROZEN_2024_12` (Overlap `2025-01-15 .. 2026-11-22`, Fresh-Start):**
   - Kausaler `F1`-Snapshot exakt zum Stichtag `2024-12-31` eingefroren und blind durch `2025–2026` gehandelt (inkl. Delisting-Regel).
   - *Exakte Zerlegung des `-160R`-Overlap-Deltas:*
     - `O3_STATIC - F3_FROZEN_2024_12` = **Reiner Ex-Post-Selection-Bias**
     - `F3_FROZEN_2024_12 - O1_PIT` = **Reiner 30d-Turnover-Meme-/Churn-Schaden**

---

## 5. Harte Go-/No-Go-Kriterien vor jedem Mainnet-Schritt

Ein Mainnet-Go-Live bleibt **fail-closed blockiert**, bis **alle** folgenden Kriterien auf einem **strikt kausalen 48M-PIT-Universum** (z. B. `F1` oder `F2`) mit `BAR_1H_MARK` nachgewiesen sind:

| Gate | Kriterium | Mindestanforderung (48M Kausal-PIT) | Aktueller Stand (`U1_PIT`) |
| :--- | :--- | :--- | :---: |
| **G1 · Statistisches Alpha** | Annualisierte Sharpe & `PSR(Lo)` | `Sharpe >= 0,80` · `PSR(Lo) >= 95 %` · `t >= 2,0` | ❌ `0,14` / `60,8 %` / `+0,74` |
| **G2 · Ära-Stabilität** | Beide 24M-Blöcke (`2023–24` & `2025–26`) | Beide Blöcke positiv (`PF >= 1,15` in Era 1 & Era 2) | ❌ `PF 1,04` / `1,06` |
| **G3 · Sleeve-Beitrag** | Einzel-Sleeve-Berechtigung (`E1`, `S4B`) | Nur Sleeves mit `PF >= 1,10` über 48M behalten — sonst abschalten | ❌ `E1 PF 0,97` · ⚠️ `S4B PF 1,12` |
| **G4 · Execution-Puffer** | Netto-Expectancy ggü. Slippage | `AvgR >= +0,12R` (Puffer gegen `10–15 bps` reale Stop-Slippage) | ❌ `+0,025R` |
| **G5 · Ruin-/Kill-Switch-Risiko** | 1J-Block-Bootstrap `P(DD >= 25 %)` | `<= 15 %` bei gewähltem `riskPct` (inkl. `InvVol`-Klärung) | ❌ `48,19 %` (4J: `96,62 %`) |

### Klare Entscheidungslogik nach `F1`–`F5`:
- **Szenario 1 (`F1` / `F2` erfüllen G1–G5 für `S4B_XSEC`, aber `E1_PURE` scheitert weiterhin):** `E1_PURE` sauber stilllegen (kein Parameter-Retten!), System als fokussierte **`S4B`-Core-Engine auf kausalem Mature-PIT-Universum** neu aufsetzen — erst dann orthogonalen 2./3. Sleeve evaluieren.
- **Szenario 2 (`F1` / `F2` retten auch `E1_PURE` in beiden Ären):** Universums-Konstruktion (`30d`-Turnover-Meme-Filter) war die Hauptursache; auf kausales Mature-Top-40-Universum umstellen und Execution (`BAR_1H_MARK`) live verifizieren.
- **Szenario 3 (`F1` UND `F2` bleiben beide unter `Sharpe < 0,5` / `PF < 1,12`):** Ehrliches Ergebnis akzeptieren — die bisherige Signal-Architektur hat keinen robusten 48M-Kausal-Edge. **Kein Mainnet-Kapital riskieren**, sondern sauberen Forschungs-Neustart auf der verifizierten 48M-PIT-Infrastruktur durchführen (die als Testbed und Execution-Engine bereits erstklassig ist).
