# Second-Opinion Quant Review — Phase 0C (Kausale Universums-Zerlegung, Equity-Drag-Forensik & Mainnet-Gates)

> **Review-Gegenstand:** Phase-0C-Audit (`2026-12-14-phase0c-briefing.md`) als Umsetzung der Kontroll-Matrix aus [`2026-12-14-phase0b-extended-review.md`](./2026-12-14-phase0b-extended-review.md) — gemäß [`docs/AI_STUDIO_CONTRACT.md`](../AI_STUDIO_CONTRACT.md) und [`AGENTS.md`](../../AGENTS.md).
> **Scope & Disziplin:** Striktes Anti-Overfitting- & Live-Physik-Review (**0 Code-Änderungen**, **0 Parameter-Mining**, **0 Anpassung der Go-Live-Gates `G1`–`G5`**).

---

## 1. Executive Verdict — Mainnet bleibt gesperrt, aber die Diagnose ist jetzt messerscharf

Die Phase-0C-Ergebnisse liefern die bisher klarste und methodisch sauberste Evidenz im gesamten Projekt (`100 %` geschlossene 48M-PIT-Daten, `0` Paritäts-Diffs, `0` Orakel-Verstöße, `<= $0,0012` DB-Drift). Das **Mainnet-Veto (`Szenario 3`: `F1` nur `1 / 5` Gates)** ist zu **100 % korrekt** und darf nicht aufgeweicht werden.

Gleichzeitig offenbart die genaue Querrechnung der Phase-0C-Tabellen **vier nicht-offensichtliche Kernbefunde**, die über das Briefing hinausgehen und die Erwartungen an Phase 1 (`H1`–`H3`) entscheidend korrigieren:

1. **Der „Bombshell“-Befund — `E1_PURE` ist vollständig rehabilitiert, `110,1 %` des verbleibenden `U3 - F1`-Gaps liegen in `S4B_XSEC`:**
   - Auf kausalem `F1_CAUSAL_MATURE40` dreht **`E1_PURE`** von `-10,56R` (`U1`) auf **`+60,04R` (`PF 1,19`)** — und **schlägt damit sogar das Hindsight-Universum `U3_STATIC_48M` (`+50,48R`, `PF 1,15`) um `+9,56R`**! Zudem ist `E1_PURE` auf `F1` in **allen vier Einzeljahren (`2023..2026`) profitabel**.
   - Umgekehrt bricht **`S4B_XSEC`** von `+151,88R` (`U3_STATIC`, `PF 1,33`) auf **`+47,88R` (`F1`, `PF 1,10`)** ein — ein Verlust von **`-104,00R`**, was **`110,1 %` des gesamten `U3 - F1`-Netto-Gaps (`+94,44R`)** entspricht.
2. **Das versteckte `-40,55R`-Rätsel zwischen `F3U` (`+110,04R`) und `F1[overlap]` (`+69,49R`):**
   - Beide Läufe starten am `2025-01-01` mit **exakt demselben kausalen 40-Coin-Korb**. Trotzdem verliert die monatliche Rotation in `F1` (`1,21` Zugänge/Monat) gegenüber dem schlichten Einfrieren (`F3U`) **`-40,55R`** — und **`83 %` davon (`-33,67R`) treffen erneut `S4B_XSEC`** (`+62,20R` vs. `+28,53R`).
3. **Warum `InvVol [0.60..1.30]` strukturell versagt — und warum `H1 + H2 + H3` allein `G4` & `G2` wahrscheinlich NICHT bestehen werden:**
   - `computeCausalMarketVolRatio` (`src/server/quant/breadthEngine.ts`) skaliert Risiko doppelt invers zur Volatilität (`~1/σ²` Notional) und wettet `1,30x` in totem Chop. **`H2` (`InvVol = OFF`) ist klar richtig**, aber `trueR` ist skalierungsinvariant: `H2` und `H3` können **`Sharpe` (`G1`)** und **`Tail-Risk` (`G5`)** massiv verbessern, bewegen aber **`Avg True R` (`G4`: `+0,0664R` vs. Ziel `+0,12R`)** und **`Era-1 PF` (`G2`: `1,10` vs. Ziel `1,15`)** kaum.
4. **Kritisches Live-Physik-Risiko bei `H3` (`0,50 %` Risk auf `$700` Kapital):**
   - Bei `$700 × 0,50 % = $3,50` Risiko pro Trade (im `20 %`-DD nur `$2,80`) stößt `computeOneShotSizing` (`src/server/execution/safetyKernel.ts`) bei hochpreisigen Coins (`BTCUSDT` `minQty = 0,001`) an harte `minQty`/`floorToStep`-Grenzen — ein stilles Small-Account-Selektionsartefakt droht, wenn nicht gegen eine skalierte Kontrolle getestet wird.

---

## 2. Forensische Tiefenanalyse der vier Hauptbefunde

### 2.1 Der Sleeve-Rollentausch (`E1_PURE` vs. `S4B_XSEC`): 110 % des Rest-Gaps liegen in `S4B`

Nach Phase 0B-Extended wirkte `E1_PURE` tot (`-10,56R`, `PF 0,97`) und `S4B_XSEC` wie der einzige stabile Kern (`+52,94R`). Phase 0C kehrt dieses Bild auf sauberem kausalem Fundament dramatisch um:

| Komponente (`48M`, `BAR_1H_MARK 0bp`) | `U1_PIT` *(Raw 30d)* | `F1_CAUSAL_MATURE40` *(Kausal)* | `U3_STATIC` *(Hindsight)* | Delta `F1 - U1` *(Churn-Bereinigung)* | Delta `U3 - F1` *(Rest-Gap)* | Anteil am `U3 - F1`-Gap |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **`E1_PURE`** | `-10,56R` (`PF 0,97`) | **`+60,04R` (`PF 1,19`)** | `+50,48R` (`PF 1,15`) | **`+70,60R`** | **`-9,56R`** *(F1 besser!)* | **`-10,1 %`** |
| **`S4B_XSEC`** | `+52,94R` (`PF 1,12`) | `+47,88R` (`PF 1,10`) | `+151,88R` (`PF 1,33`) | `-5,06R` | **`+104,00R`** | **`+110,1 %`** |
| **Gesamt (`Dual-Sleeve`)** | `+42,38R` (`PF 1,05`) | **`+107,92R` (`PF 1,13`)** | `+202,36R` (`PF 1,26`) | **`+65,54R`** | **`+94,44R`** | **`100,0 %`** |

**Ökonomische Diagnose:**
- **Warum `E1_PURE` auf `F1` aufblüht (`+70,60R`):** `E1_PURE` ist ein 1h-Pullback-/Hidden-Divergence-Sensor auf Basis von 4h-SuperTrend + Swing-16-SL. Auf kurzlebigen 30d-Hype-/Meme-Listings (`U1`) wird Swing-16 durch Post-Listing-Wicks und dünne Orderbücher zerrissen. Auf reifen, liquiden Coins (`F1`, `>= 180d` Alter + `180d`-Median-Umsatz) funktioniert `E1_PURE` **besser ohne Hindsight als mit Hindsight** — ein Lehrbuch-Beweis für einen echten, nicht überfitteten strukturellen Edge (`2023 +2,68R`, `2024 +18,92R`, `2025 +2,66R`, `2026 +35,79R`).
- **Warum `S4B_XSEC` auf `F1` von `+151,88R` auf `+47,88R` kollabiert:** `S4B_XSEC` handelt ausschließlich die **extremen Ränder** des Universums (Top-2 Long / Bottom-2 Short). Damit vergrößert `S4B` jede Universums-Verzerrung maximal:
  1. **Ex-Post-Kurierung (`O3 - F3U`):** Ein Ende 2026 manuell kuratierter Korb (`U3`) enthält gezielt Mid-Cap-Altcoins, die über 2025–2026 hohe Liquidität behielten und 2026 sauber im Trend abverkauften.
  2. **Adverse Tail-Selektion durch monatliche Turnover-Rotation (`F3U - F1[overlap] = +40,55R`, davon `+33,67R` in `S4B`!):**
     - **Neu-Aufsteiger** in die 180d-Median-Top-40 steigen oft *nach* einem massiven Hype-/Listing-Zyklus ein — exakt in das **`180–365d`-Altersfenster**, das in `U1` (`-5,45R`, einziger negativer Bucket) und `O1` (`-18,98R`, `WR 23,8 %`, `PF 0,50`, `t = -2,22`) die toxischste Phase (Token-Unlocks / Distribution / Chop) ist. Dazu kamen 2026 Nicht-Krypto-Perps (`SOXLUSDT -6,68R`, `CLUSDT`, `XAU`), die als Fremdkörper das Krypto-Cross-Sectional-Ranking verzerren.
     - **Absteiger** unter Rang #50 fallen im Bärenmarkt (2026) oft heraus, *weil* ihr USDT-Umsatz im langsamen Abwärtstrend schrumpft — genau dann, wenn sie für `S4B SHORT` saubere Trend-Fortsetzer wären. `F3U` behielt diese Coins; `F1` rotierte sie raus und holte frische 180d-Volatilitäts-Ausreißer rein.

> **Wichtig:** Diese Hypothese darf **nicht** blind durch ein Parameter-Raster (`180d` vs. `270d` vs. `365d` vs. jährliches Rebalancing) „ausprobiert“ werden — das wäre sofortiges Universums-Overfitting! Sie lässt sich stattdessen zunächst mit **0 DSR** aus den bestehenden `F1`- und `F3U`-Trade-Logs forensisch prüfen (siehe `F6` in Abschnitt 4).

---

### 2.2 `F2_MAJ10_PURE` — Eindeutig und endgültig widerlegt

Das negative Ergebnis von `F2_MAJ10_PURE` (`-17,14R`, `$442,57`, MaxDD `52,15 %`, Sharpe `-0,32`) ist ein **wertvoller Falsifikations-Erfolg**:
- Cross-Sectional-Momentum (`S4B_XSEC`) braucht Querschnitts-Dispersion. Über nur `10` hochkorrelierte Majors schrumpft der Spread zwischen Rank #1/#2 und #9/#10 auf Rauschen (`S4B -14,24R`, in Era 2 `-41,04R`), während Gebühren (`~0,025R/Trade`) den Rest auffressen.
- Gleichzeitig verliert `E1_PURE` bei nur `10` Coins die Signal-Diversifikation (`-2,91R`, `PF 0,98`).
- **ADR-Beschluss:** Pure-Major-Reduktion (`MAJ10`) ist endgültig verworfen; die 40-Coin-Breite ist strukturell zwingend.

---

### 2.3 `F4` — Warum `InvVol [0.60..1.30]` strukturell anti-zyklisch gegen Trend-Alpha arbeitet

Ein Blick in `src/server/quant/breadthEngine.ts` (`computeCausalMarketVolRatio`) und `src/server/execution/safetyKernel.ts` (`computeOneShotSizing`) erklärt den durchgängig negativen Korrelationsbefund (`corr(invVol, trueR) < 0` in allen 48M-Läufen: `U1 -0,0374`, `U3 -0,0222`, `F1 -0,0479`, `F2 -0,0587`) ohne jedes Fitting:

1. **Doppelte Volatilitäts-Normierung (`~1 / σ²` Notional):**
   - `computeOneShotSizing` normiert die Positionsgröße bereits über `qty = targetRiskUsd / |entry - SL|` auf die lokale Instrument-Volatilität (Swing-16 / ATR). Steigt die Marktvolatilität um Faktor `2x`, halbiert sich das Notional bereits automatisch.
   - Multipliziert `InvVol` das Risiko zusätzlich mit `1 / marketVolRatio24v30d` (runter bis `0,60x`), wird das Notional in Volatilitäts-Ausbrüchen auf `~30 %` gedrückt — **genau in dem Regime, in dem Trend- & Momentum-Systeme ihre höchsten Profit-Faktoren erzielen** (`U3 LOW_MULT < 0,85x`: `PF 1,36`, `t = +2,50`, `WR 42,0 %`; `U1`: `PF 1,10`, `+$45,52`).
2. **Over-Betting (`1,30x`) auf Low-Vol-Chop:**
   - Fällt die 24h-Volatilität unter den 30d-Median (`invVol > 1,15x`), vergibt `InvVol` im Schnitt `1,27x` Risiko (`~0,95 %` pro Slot!) auf enge Stops in richtungslosen Seitwärtsphasen. Ergebnis in `U1`: `WR` stürzt auf `32,2 %`, `PF 0,90`, **`-34,32R` (`-$263,36` USD)** — und selbst in `U3_STATIC` ist `HIGH_MULT` der schwächste Bucket (`PF 1,16`, `t = +1,15`).
3. **Verbleibendes `D - C`-Residuum im Wasserfall (`-$60,01` in `F1`, `-$160,29` in `U3`):**
   - In **allen 5 Replays** liegt das tatsächliche Wallet (`D`) unter der sequenziell gecompoundeten `InvVol`-Kurve (`C`: `U1 -$45,08`, `U3 -$160,29`, `F1 -$60,01`, `F2 -$14,77`, `F3U -$42,91`).
   - Ursache sind vor allem **gleichzeitig offene Slots** (Sizing auf Entry-Equity vor Realisierung paralleler Gewinner statt sequenziellem Compounding) sowie `floorToStep`-Abrundung (`mean actualRisk/targetRisk = 0,9871`). Dennoch sollte im Rahmen von `F6` kurz bestätigt werden, dass keine unerwartete `availableBalance`/Margin-Drosselung oder `maxRiskPct`-Kappung dahintersteckt.

---

### 2.4 `F3` vs. `F3U` — Das `SAFE-04 25 %`-Absorptionsproblem

Der krasseste Einzelfall in Phase 0C ist der Kontrast zwischen `F3` und `F3U`:
- **`F3_FROZEN_2024_12` (gelatcht `25 %`):** Stoppt nach `183` Trades bei **`25,79 %` DD** (`-26,24R`, `$569,74`).
- **`F3U_FROZEN_2024_12_UNLATCHED`:** Erreicht seinen absoluten Tiefpunkt bei **`26,13 %` DD** — exakt **`0,34 Prozentpunkte` tiefer** — und läuft anschließend auf **`+110,04R` (`$1.527,99`, CAGR `+52,35 %`, Sharpe `1,57`, `PSR(Lo) 99,17 %`)**!

**Diagnose:** Ein permanentes `25 %`-Kill-Switch-Latch verträgt sich mathematisch nicht mit `5` Slots à `0,75 % × 1,30x (InvVol) = 0,975 %` (`~4,9 %` gleichzeitiges Risiko). Schon ein normaler `25R`-Cluster-Drawdown absorbiert das Konto irreversibel (`35,32 %` 1J-Abbruchwahrscheinlichkeit in `F1`, `89,38 %` über 4 Jahre). **Beide Maßnahmen (`H2: InvVol=OFF` + `H3: Risk 0,50 %`) setzen exakt an dieser strukturellen Fehlanpassung an.**

---

## 3. Nüchterne Vorab-Prognose: Was `H1`–`H3` realistisch gegen `G1`–`G5` erreichen können

**Zentrale Warnung vor falscher Hoffnung:** Die Go-Live-Gates `G1`–`G5` dürfen **nicht** nachträglich abgesenkt werden. Besonders `G4` (`Avg True R >= +0,12R`) ist eine harte Live-Überlebensgrenze: Bei `~0,025R/Trade` Basis-Gebühren und `~0,04R–0,06R/Trade` realem Live-Stress (Winner-Miss + Slippage gemäß Phase 0A `D0.3`) bietet das aktuelle `F1`-Niveau von `+0,0664R` **praktisch keinen Sicherheitspuffer**.

Eine ehrliche Wirkungsmatrix **vor** dem Ausführen von `H1`–`H3` zeigt klar, welche Gates diese drei Maßnahmen treffen — und welche **offen bleiben**:

| Hypothese | Wirkung auf **`G1`** (`Sharpe >= 0,80`, `PSR >= 95 %`, `t >= 2,0`) | Wirkung auf **`G2`** (`Beide Eras PF >= 1,15`) | Wirkung auf **`G3`** (`E1 & S4B PF >= 1,10`) | Wirkung auf **`G4`** (`AvgR >= +0,12R`) | Wirkung auf **`G5`** (`1J-MC P(DD>=25%) <= 15 %`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`H1`** *(Krypto-Only auf `F1`)* | Gering positiv (`+0,03..+0,06` Sharpe, `t` ~`+1,95`) | **Keine** für Era 1 (`2023–2024` gab es keine Equity/ETF-Perps) | Positiv (`S4B` leicht rauf) | Gering (`+0,066R -> ~+0,072R`) | Gering positiv |
| **`H2`** *(`InvVol = OFF`)* | **Stark positiv auf Sharpe/PSR** (`~0,57 -> ~0,75–0,85`), **keine** Wirkung auf `t(trueR)` | **Keine** (`trueR`-PF unverändert) | **Keine** (`trueR`-PF unverändert) | **Keine** (`trueR` skalierungsinvariant!) | **Spürbar positiv** (`1,30x`-Chop-Spikes weg) |
| **`H3`** *(`0,50 %` Risk/Slot)* | **Keine** auf Sharpe / `t` *(CAGR sinkt um `~1/3`)* | **Keine** | **Keine** | **Keine** | **Entscheidend (`~35 % -> ~6 %–12 %`) — löst `G5`!** |
| **Prognose `H1 + H2 + H3`** | **Grenzbereich (`Sharpe ~0,80`, `t ~1,95`)** | **Bleibt voraussichtlich `❌` (`Era 1 ~1,10`)** | **`✅` bleibt bestanden** | **Bleibt sicher `❌` (`~+0,072R < +0,12R`)** | **Wird voraussichtlich `✅`** |

**Konsequenz dieser Prognose:**
1. Selbst wenn `H1 + H2 + H3` optimal aufgehen, landet das System vermutlich bei **`2 / 5` bis `3 / 5` Gates** (`G3 ✅`, `G5 ✅`, `G1` knapp; **`G2 ❌` und `G4 ❌`**).
2. **`H1`–`H3` sind dennoch zwingend richtig**, weil sie das kausale Fundament (`F1` + Krypto-Only + kein Anti-Trend-`InvVol` + sauberes DD-Budget) endgültig bereinigen — sie sind aber **Sanierung des Fundaments, nicht das finale Alpha-Upgrade**.

---

## 4. Kritische Detail-Auflagen für Phase 1 (Execution-Physik & Anti-Overfitting)

### Auflage 1 — Deterministische Asset-Class-Regel für `H1` (keine Ex-Post-Blacklist!)
- Der Krypto-Only-Filter darf **niemals** auf historischen Verlierer-Symbolen (`SOXLUSDT`, `CLUSDT`) basieren, sondern ausschließlich auf einer **kausalen, regelbasierten Asset-Klassen-Taxonomie** (Ausschluss von TradFi-Aktien/ETFs, Indizes, Rohstoffen, Edelmetallen, FX-Paaren und gehebelten Token-Perps — idealerweise direkt über Bybit-Instrument-Metadaten/Contract-Kategorie + statische Non-Crypto-Base-Asset-Liste).
- **Wichtig:** Dokumentiere vorab exakt, welche Symbole aus den `93` `F1`-Symbolen herausfallen und wie hoch ihr Trade-Anteil war.

### Auflage 2 — Small-Account-Kontrolle (`$700` vs. `$2.000`) für `H3` (`0,50 %` Risk/Slot)
- Bei `$700` Startkapital und `0,50 %` Risiko beträgt `targetRiskUsd = $3,50` (bei `-20 %` DD nur `$2,80`).
- In `src/server/execution/safetyKernel.ts` (`computeOneShotSizing`) wird jede Order verworfen, deren abgerundete Stückzahl `floorToStep(targetRiskUsd / slAbsDist, qtyStep) < minQty` ist.
- **Rechenbeispiel `BTCUSDT` (`minQty = 0,001 BTC`):** Bei einem BTC-Kurs von `$90.000` liegt das Mindest-Notional bei `$90`. Bei `slDistPct = 4,0 %` verlangt `0,50 %` Risk auf `$700` nur `$3,50 / 0,04 = $87,50` Notional -> **BTC-Signale werden systematisch verworfen!** Bei anderen High-Price-Coins (`ETH`, `BNB`, `MKR`, `TAO`) entsteht starke `floorToStep`-Sägezahn-Diskretisierung.
- **Pflicht-Check in `H3`:** Logge die **`minQty`-Reject-Rate pro Symbol** bei `$700` und fahre parallel einen einzigen Kontroll-Lauf bei `$2.500` Startkapital (oder prüfe `actualRisk / targetRisk` P05), um sicherzustellen, dass `H3` keinen versteckten „No-BTC-Filter“ erzeugt.

### Auflage 3 — Live-Stress-Gate auf dem Phase-1A-Gewinner nicht vergessen
- Alle Phase-0C-Läufe wurden mit `BAR_1H_MARK 0bp` gefahren. Sobald `H1 + H2 + H3` abgeschlossen sind, muss der Gewinner zusätzlich gegen den **Phase-0A-Realitätstest** laufen:
  1. `BAR_1H_MARK` mit **`volScaled30m` + `10 %–20 %` Winner-Miss** (`D0.3`-Stress).
  2. Validierung der **Live-Telemetrie-Schwellen** (Demo-Bot weiterlaufen lassen; echte `winner_miss_rate` und `stop_slippage_bps` sammeln).

---

## 5. Verbindlicher Phasenplan: `F6` (0 DSR) -> Phase 1A (`H1`–`H3`) -> Vorab fixierter Entscheidungsbaum

### Schritt 0 (`0 DSR`, reine Log-Auswertung auf vorhandenen Phase-0C-Artefakten): **`F6_S4B_GAP_AND_RESIDUAL_AUDIT`**
Bevor ein einziger neuer Replay gestartet wird, sollten drei gezielte Fragen aus den bestehenden `F1`-/`F3U`-Logs beantwortet werden:
1. **`F3U` (`+110,04R`) vs. `F1[overlap]` (`+69,49R`) = `-40,55R` (`S4B -33,67R`):** Wie viel davon stammt aus (a) Nicht-Krypto-Perps in `F1`, (b) neu in `F1` aufgestiegenen `180–365d`-Coins und (c) aus `F1` rausrotierten Absteigern, die in `F3U` profitabel geshortet wurden?
2. **`F1` Sleeve-Detailmetriken:** Exakte Trade-Anzahl, `Avg True R`, `t-Stat`, `Long/Short`-Split und `Era 1 / Era 2` für `E1_PURE` und `S4B_XSEC` getrennt.
3. **`D - C`-Residuum (`-$60,01` in `F1`):** Bestätigung, dass `100 %` aus Concurrent-Slot-Equity-Timing + `floorToStep` stammen (und `0 %` aus Margin-Cap-Rejects).

### Schritt 1 (Phase 1A — strikt begrenztes 3-Run-Budget, 0 Indikator-Tuning):
1. **`P1_H1`:** `F1_CAUSAL_MATURE40` + deterministischer Krypto-Only-Filter (`48M`, `BAR_1H_MARK 0bp`, ungelatcht).
2. **`P1_H1_H2`:** `P1_H1` + `INVERSE_VOL_ENABLED = false` (`48M`, ungelatcht + gelatcht `25 %` + 10.000er Block-Bootstrap MC).
3. **`P1_H1_H2_H3`:** `P1_H1_H2` + `RISK_PCT = 0,50 %`, `S4B_RISK_PCT = 0,50 %` (`48M`, gelatcht `25 %` + `minQty`-Reject-Audit auf `$700` vs. `$2.500` Kontrolle).

### Schritt 2 (Vorab fixierter Entscheidungsbaum nach `P1_H1_H2_H3` — Anti-Goalpost-Moving):

| Ergebnis nach `P1_H1_H2_H3` | Verbindliche Entscheidung |
| :--- | :--- |
| **Fall A: Alle `5 / 5` Gates (`G1`–`G5`) bestanden** *(unerwartet stark)* | Phase-0A-Stress-Check (`D0.3` Slippage + Winner-Miss) + 4–8 Wochen Demo-Telemetrie-Abgleich -> danach Go-Live-Freigabe. |
| **Fall B: `G1`, `G3`, `G5` bestanden, aber `G4` (`AvgR < +0,12R`) und/oder `G2` (`Era 1 PF < 1,15`) scheitern — und `E1` ist klar stärker als `S4B`** *(wahrscheinlichstes Szenario)* | **Kein 3. Sleeve und kein Indikator-Tuning an `E1`!** Stattdessen gezielte strukturelle Ursachenbehebung an **`S4B_XSEC`** auf Basis von `F6` (z. B. ob `S4B` durch monatliche Rotation / `180–365d`-Neuzugänge / fehlende Krypto-Only-Reinheit verwässert wird, oder ob `E1`-Fokus + orthogonales 2. Sleeve ökonomisch überlegen ist). |
| **Fall C: Beide Sleeves bleiben dauerhaft bei `AvgR +0,06R..+0,08R` und `Era 1 PF ~1,10`** | Ehrliches strukturelles Eingeständnis: Der aktuelle 1h-/Daily-Momentum-Edge auf kausalen Krypto-Perps trägt netto real ~`+0,07R/Trade` (zu dünn für hohe Live-Slippage). Erst **dann** — auf sauberem `P1_H1_H2_H3`-Fundament — Entwicklung einer **echten orthogonalen Alpha-Quelle** (z. B. Funding-Carry / Basis-Dislokation oder 4h-Volatilitäts-Kompressions-Ausbruch) mit eigener, unabhängiger 48M-PIT-Falsifikation. |

---

## 6. Bewusst zu verwerfende Irrwege (ADR-Schutz)

- **Kein 3. Range-/Mean-Reversion-Sleeve vor Abschluss von `F6` + `H1`–`H3`:** Volle Zustimmung zu Abschnitt 7.3 des Briefings. Ein drittes Sleeve auf ungelöstem `S4B`-/`InvVol`-Unterbau verschleiert Ursachen und verbrennt DSR-Budget.
- **Kein Parameter-Grid-Search auf `F1`-Selektionsregeln:** Nicht `{90d, 180d, 270d, 365d} × {Top-30/40/50} × {monatlich/quartalsweise/jährlich}` durchoptimieren. Jede Universums-Regel muss ökonomisch aus `F6` begründet und einfach bleiben.
- **Kein Absenken von `G4` (`+0,12R`) auf `+0,06R`:** Ein System mit `+0,066R` im `0bp`-Backtest hat unter realer Bybit-Mainnet-Adverse-Selection ein hohes Risiko für Null-Rendite nach Kosten.
- **Kein Zurück zu `MAJ10` (`F2` widerlegt) und kein Anfassen der eingefrorenen `E1`/`S4B`-Kernparameter (`AGENTS.md` ADR-Log).**
