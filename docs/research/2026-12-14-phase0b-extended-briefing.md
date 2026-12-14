# Phase 0B-Extended — 48M Point-in-Time Universe & Survivorship-Bias Audit (`Apex v7.1 Pure Quant`)

> **Handoff- & Audit-Briefing** (gemäß [`docs/AI_STUDIO_CONTRACT.md`](../AI_STUDIO_CONTRACT.md) und [`AGENTS.md`](../../AGENTS.md)).
> **Status:** Abgeschlossene **Null-DSR-Diagnose** über **48 Monate** (`0` Änderungen an `src/`, `0` Parameter-Tuning). Baut auf [`2026-12-13-phase0b-briefing.md`](./2026-12-13-phase0b-briefing.md) auf und quantifiziert erstmals den vollständigen Point-in-Time- (PIT) sowie Survivorship-Bias-Effekt inkl. delisteter Bybit-V5-Kontrakte (`status=Closed`).

---

## 1. Executive Summary (Wichtigste Erkenntnisse)

1. **Massiver Survivorship-/Selection-Bias in `APEX_V7_UNIVERSE` aufgedeckt:**
   Im ungelatchten 48-Monats-Full-Stack-Replay (`2022-12-01` bis `2026-12-01`, `BAR_1H_MARK`, `$700` Startkapital) erzielt das statische End-of-2026-Universum (`U3_STATIC`) **`$2.381,34` (`+202,36R`, CAGR `+35,78%`, Sharpe `1,21`, `PSR(Lo) = 99,50%`)**. Das kausale monatliche Top-40-Umsatz-Universum (`U1_PIT`, inkl. delisteter Coins) erreicht im exakt selben Setup dagegen nur **`$707,54` (`+42,38R`, CAGR `+0,27%`, Sharpe `0,14`, `PSR(Lo) = 60,76%`)** — ein Survivorship-Delta von **`-159,98R` (`-0,1006R/Trade`)**. Im identischen Fresh-Start-Überlappungsfenster (`2025-01-15 .. 2026-11-22`, Track C) beträgt das Delta zwischen `O1_PIT` (`$634,38`, `-1,06R`) und `O3_STATIC` (`$2.301,72`, `+159,56R`) sogar **`-160,62R`**.
2. **Nicht Delistings sind die Hauptursache, sondern Ex-Post-Gewinner-Auswahl:**
   Über 48 Monate entfielen in `U1_PIT` `165` Trades auf `46` später delistete (`Closed`) Kontrakte mit leicht **positivem** Gesamtergebnis (`+7,27R`, PF `1,09`), und es trat lediglich **1** erzwungenes Delisting-Settlement auf (`MATICUSDT` SHORT, `-0,2276R`). Nahezu der gesamte Gap von `~160R` stammt daraus, dass `APEX_V7_UNIVERSE` Ende 2026 bekannte Groß-Performer (`SUIUSDT`, `TAOUSDT`, `PEPEUSDT`, `RENDERUSDT` etc.) ex post selektiert, während ein rein volumenbasiertes Live-Top-40-Ranking über `264` zeitweise volatile/kurzlebige Coins rotierte.
3. **`SAFE-04` (`25%` Kill-Switch) löst bei Start `12/2022` real in Q2/Q3 2023 aus (Track A):**
   Unter aktivem `25%`-Drawdown-Kill-Switch stoppten **alle vier** 48M-Startläufe (`P1`–`P4`) bereits zwischen `27.06.2023` und `28.07.2023` bei realisierten Max-DDs von `25,17%`–`26,02%` (nach Zwischenhochs um `$767–$778`) und blieben anschließend `41` Monate im Cash. Selbst `O1_PIT` (`2025–2026`) erreichte in 2026 die `25,25%`-Schwelle.
4. **Sleeve-Zerlegung (`U1_PIT`) & Execution-Bestätigung (`BAR_1H_MARK`):**
   - Im kausalen 48M-PIT-Universum liegt `E1_PURE` kumulativ bei **`-10,56R`** (`843` Trades, PF `0,97`), während `S4B_XSEC` **`+52,94R`** (`843` Trades, `avgR +0,0628R`, PF `1,12`, positiv in allen 4 Kalenderjahren, `t = +1,19`) trägt.
   - `BAR_1H_MARK` (`U1`: `$707,54`, `+42,38R`, DD `34,65%`) schlägt auch auf PIT klar `BYBIT_LASTPRICE_TICK 0bp` (`U2`: `$624,97`, `+26,24R`, DD `47,06%`) und `LTP 35bp` (`U4`: `$258,25`, `-102,81R`, DD `75,91%`).

---

## 2. Methodik, Kausalität & Paritäts-Gates

- **Zeitraum (`48M`):** `2022-12-01T00:00:00Z` bis `2026-12-01T00:00:00Z` (`1.461` Kalendertage; `1.460` tägliche MTM-Return-Tage inkl. Warmup ab `2022-10-01`).
- **Overlap-Referenzfenster (`Phase 0B`):** `2025-01-15T00:00:00Z` bis `2026-11-22T18:00:00Z` (`676,8` Tage).
- **Point-in-Time-Konstruktion (Zero-Lookahead):** Zu jedem Monatsanfang (`00:00 UTC`) werden ausschließlich zu diesem Zeitpunkt aktive Bybit-USDT-Linear-Perpetuals nach kausalem trailing-30d-USDT-Umsatz (strikt geschlossene 1D-Kerzen `< Monatsbeginn`) gerankt; die Top 40 bilden das handelbare Universum inkl. Breadth (`ALL40_40PCT`), `E1_PURE` und `S4B_XSEC` für den Folgemonat.
- **Delisting-Regel im Simulator:** Erreicht eine Simulation `deliveryTime` (oder endet die Historie vor `EVAL_END`), werden ruhende Limit-Orders mit `CONTRACT_DELISTED` storniert und offene Positionen zum letzten geschlossenen 1h-Close zuzüglich `0,5%` konservativem Slippage-Abschlag geschlossen sowie regulär über [`ReconcilerWatchdog`](../../src/server/execution/reconcilerWatchdog.ts) gebucht.
- **Drei-Track-Design (keine Zensur durch `SAFE-04`):**
  - **Track A (`P1`–`P4`):** Produktiv-Konfiguration ab `2022-12-01` inkl. permanentem `25%`-DD-Kill-Switch (`SAFE-04`).
  - **Track B (`U1`–`U4`):** Identische Replays über volle 48M mit entlatched `maxEquityDdPct = 999` (Rolling-`-4,0R`-24h-Cap bleibt aktiv), um die 48M-Alpha- und Survivorship-Effekte 2023–2026 vollständig zu messen.
  - **Track C (`O1`, `O3`):** Fresh-Start im exakten `2025-01-15 .. 2026-11-22`-Fenster (`SAFE-04 25%` aktiv) zum direkten Vergleich PIT vs. Static vs. Phase-0B-Referenz `R5_MARK_0BP`.
- **Verifizierte Gates & Integrität:**
  - **60d-Paritäts-Gate (`2025-01-15 .. 2025-03-16`):** `checkedBreadth = 241, breadthDiffs = 0` und `checkedXsec = 61, xsecDiffs = 0` zwischen generalisierter PIT-Logik und Produktions-Engines ([`breadthEngine.ts`](../../src/server/quant/breadthEngine.ts), [`xsecLeaderSensor.ts`](../../src/server/quant/xsecLeaderSensor.ts)).
  - **Invarianz & Buchhaltung:** Über **alle 10** Full-Stack-Replays (`P1`–`P4`, `U1`–`U4`, `O1`, `O3`) traten **`0` Orakel-Verstöße** (`INV_01`–`INV_10`) bei maximal **`$0,0010`** Wallet-DB-Drift auf.
  - **Track-C-Datenbank-Parität (`O3_STATIC` vs. `Phase0B_R5_Static`):** `O3` liefert `722` Trades / `+159,56R` (`avgR +0,2210R`, PF `1,47`) gegenüber Phase-0B `R5` mit `712` Trades / `+161,45R` (`avgR +0,2268R`, PF `1,49`) — Delta `+1,4%` Trades / `-1,2%` Total-R innerhalb des `< 5%`-Toleranzkorridors.

---

## 3. Universums-Audit (`2022-12` bis `2026-12`)

- **Instrumente gesamt (Bybit V5 Linear USDT):** `1.163` (`837` `Trading`, `326` `Closed`), davon `1.120` 1D-Historien geladen.
- **Einzigartige PIT-Top-40-Symbole:** `303` (`304` Symbole im 1h-/Funding-Union-Datensatz, **`264` Nicht-`APEX_V7_UNIVERSE`-Coins**).
- **Delistete Kontrakte in den PIT-Top-40:** **`58` geschlossene Kontrakte** (`BITUSDT`, `FTMUSDT`, `MATICUSDT`, `RNDRUSDT`, `EOSUSDT`, `MKRUSDT`, `TONUSDT`, `OCEANUSDT`, `RENUSDT`, `AI16ZUSDT`, `UXLINKUSDT` u. a.), im Schnitt `10,66` Universums-Zugänge pro Monat.
- **Kausalitäts-Nachweis Start-Quorum (`2022-12-01`):** `PIT` besitzt `40 / 40` Coins (`minBreadthTotalCount = 40`), während `STATIC` (`APEX_V7_UNIVERSE`) Ende 2022 nur `32 / 40` Coins aufweist, da `8` Coins der Ende-2026-Liste erst nach `12/2022` gelauncht wurden (`4.131` E1 / `1.833` S4B Signale im PIT vs. `3.987` E1 / `2.229` S4B im Static).

---

## 4. Ergebnisse — Track A (`SAFE-04 25%` Kill-Switch ab `2022-12-01`)

Unter produktivem `maxEquityDdPct = 25%` starteten alle vier Läufe positiv in Dez 2022 – Q1 2023, fielen danach im Altcoin-Chop Q2 2023 über `-25%` MTM-Drawdown und schalteten dauerhaft ab:

| Replay | Peak Closed (Datum) | Letzter Close | Final Equity (Return) | MaxDD Twin (Realized) | Trades (WR / Fill) | Total R / AvgR / PF (`t`) | Sleeves (`E1` / `S4B`) |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| `P1_PIT_48M_MARK_0BP` | `$778,25` (`2023-03-18`) | `2023-07-06` | `$593,85` (`-15,16%`) | `25,43%` (`23,69%`) | `274` (`32,1%` / `82,5%`) | `-17,99R` / `-0,0656R` / `0,88` (`-0,73`) | `E1 -15,16R` (`118`) · `S4B -2,82R` (`156`) |
| `P2_PIT_48M_LTP_0BP` | `$766,65` (`2023-03-18`) | `2023-07-05` | `$586,46` (`-16,22%`) | `25,24%` (`23,50%`) | `271` (`31,7%` / `82,9%`) | `-20,37R` / `-0,0752R` / `0,87` (`-0,82`) | `E1 -16,48R` (`117`) · `S4B -3,89R` (`154`) |
| `P3_STATIC_48M_MARK_0BP` | `$775,35` (`2023-01-14`) | `2023-07-28` | `$600,01` (`-14,28%`) | `26,02%` (`24,97%`) | `271` (`32,8%` / `81,1%`) | `-8,00R` / `-0,0295R` / `0,94` (`-0,33`) | `E1 -23,41R` (`114`) · `S4B +15,41R` (`157`) |
| `P4_PIT_48M_LTP_EXIT35BP` | `$766,66` (`2022-12-30`) | `2023-06-27` | `$583,14` (`-16,69%`) | `25,17%` (`24,08%`) | `280` (`33,9%` / `82,4%`) | `-23,88R` / `-0,0853R` / `0,84` (`-1,11`) | `E1 -18,73R` (`126`) · `S4B -5,15R` (`154`) |

- **Hinweis zu `Y2024`–`Y2026` in Track A:** Durch das permanente `setKillSwitchState(true)` fanden nach Juli 2023 in allen vier Läufen `0` Trades statt (`overlap2025_2026 = 0` Trades; ~85% der 1.460 Tagesrenditen waren `0,00%`). In `P1` entfielen bis zum Halt `51` Trades auf `18` geschlossene Kontrakte (`-7,68R`, PF `0,73`; `E1 +3,89R` / `S4B -11,57R`).

---

## 5. Ergebnisse — Track B (Ungelatchte 48M-Analyse `U1`–`U4`)

Alle vier Läufe handelten durchgängig über alle `48` Monate bei `0` Invarianten-Verstößen und Drift `<= $0,0010`:

| Replay | Modus / Wick | Final Equity | Return / CAGR | MaxDD / Calmar | Trades (WR / Fill) | Total R / AvgR / PF (`t`) | Sharpe (SE iid / Lo) · `PSR(Lo)` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| **`U1_PIT_48M_MARK_0BP`** | PIT · `BAR_1H_MARK` · `0bp` | **`$707,54`** | `+1,08%` / `+0,27%` | `34,65%` / `0,01` | `1.686` (`35,9%` / `86,6%`) | **`+42,38R`** / `+0,0251R` / `1,05` (`+0,74`) | `+0,14` (`0,50` / `0,50`) · `60,76%` |
| `U2_PIT_48M_LTP_0BP` | PIT · `LTP_TICK` · `0bp` | `$624,97` | `-10,72%` / `-2,79%` | `47,06%` / `-0,06` | `1.688` (`35,3%` / `86,7%`) | `+26,24R` / `+0,0155R` / `1,03` (`+0,42`) | `+0,03` (`0,50` / `0,50`) · `52,57%` |
| **`U3_STATIC_48M_MARK_0BP`** | Static · `BAR_1H_MARK` · `0bp` | **`$2.381,34`** | `+240,19%` / `+35,78%` | `26,02%` / `1,38` | `1.610` (`38,9%` / `83,1%`) | **`+202,36R`** / `+0,1257R` / `1,26` (`+3,31`) | **`+1,21`** (`0,47` / `0,47`) · **`99,50%`** |
| `U4_PIT_48M_LTP_EXIT35BP` | PIT · `LTP_TICK` · `35bp` | `$258,25` | `-63,11%` / `-22,05%` | `75,91%` / `-0,29` | `1.824` (`35,1%` / `86,5%`) | `-102,81R` / `-0,0564R` / `0,89` (`-1,79`) | `-0,84` (`0,53` / `0,53`) · `5,61%` |

### Sleeve-, Jahres- und Regime-Split (Track B)

| Replay | `E1_PURE` (N / WR / Total R / PF / `t`) | `S4B_XSEC` (N / WR / Total R / PF / `t`) | `2023–2024` (Era 1) | `2025–2026` (Era 2) |
| :--- | :--- | :--- | :--- | :--- |
| `U1_PIT_48M_MARK_0BP` | `843` / `35,6%` / **`-10,56R`** / `0,97` (`-0,29`) | `843` / `36,2%` / **`+52,94R`** / `1,12` (`+1,19`) | `882` / `+18,12R` (`+0,0205R`, PF `1,04`, `t=+0,43`) | `804` / `+24,26R` (`+0,0302R`, PF `1,06`, `t=+0,63`) |
| `U2_PIT_48M_LTP_0BP` | `844` / `35,2%` / `-13,08R` / `0,97` (`-0,32`) | `844` / `35,4%` / `+39,32R` / `1,08` (`+0,85`) | `885` / `+4,54R` (`+0,0051R`, PF `1,01`, `t=+0,10`) | `803` / `+21,70R` (`+0,0270R`, PF `1,05`, `t=+0,49`) |
| `U3_STATIC_48M_MARK_0BP` | `693` / `38,2%` / `+50,48R` / `1,15` (`+1,39`) | `917` / `39,5%` / `+151,88R` / `1,33` (`+3,08`) | `861` / `+39,88R` (`+0,0463R`, PF `1,09`, `t=+0,94`) | `749` / **`+162,48R`** (`+0,2169R`, PF `1,46`, `t=+3,68`) |
| `U4_PIT_48M_LTP_EXIT35BP` | `917` / `34,6%` / `-68,22R` / `0,85` (`-1,70`) | `907` / `35,6%` / `-34,59R` / `0,93` (`-0,84`) | `945` / `-54,21R` (`-0,0574R`, PF `0,89`, `t=-1,39`) | `879` / `-48,60R` (`-0,0553R`, PF `0,89`, `t=-1,16`) |

Jahres-Verlauf `U1_PIT_48M_MARK_0BP` vs. `U3_STATIC_48M_MARK_0BP`:
- **2023 (inkl. 12/2022):** `U1` `498` Trades / `-3,63R` (PF `0,99`; `E1 -23,19R`, `S4B +19,55R`) vs. `U3` `461` Trades / `+20,96R` (PF `1,09`; `E1 -27,61R`, `S4B +48,58R`).
- **2024:** `U1` `384` Trades / `+21,75R` (PF `1,11`; `E1 +9,57R`, `S4B +12,18R`) vs. `U3` `400` Trades / `+18,92R` (PF `1,09`; `E1 +26,18R`, `S4B -7,27R`).
- **2025:** `U1` `379` Trades / `+12,97R` (PF `1,07`; `E1 +3,70R`, `S4B +9,27R`) vs. `U3` `393` Trades / `+69,54R` (PF `1,36`; `E1 +23,49R`, `S4B +46,05R`).
- **2026 (11M):** `U1` `425` Trades / `+11,29R` (PF `1,05`; `E1 -0,65R`, `S4B +11,94R`) vs. `U3` `356` Trades / `+92,94R` (PF `1,58`; `E1 +28,42R`, `S4B +64,52R`).

### Delisted-Contract Attribution & Forced Settlements (`U1_PIT_48M_MARK_0BP`)

- **Closed-Contracts gesamt (`U1`):** `165` Trades über **`46` später delistete Symbole**, **`+7,27R`** (`avgR +0,0441R`, WR `37,6%`, PF `1,09`, `t = +0,40`):
  - `E1_PURE`: `82` Trades / `+1,74R` (`40,2%` WR, PF `1,05`).
  - `S4B_XSEC`: `83` Trades / `+5,54R` (`34,9%` WR, PF `1,13`).
  - Stärkste Einzel-Delistings in `U1`: `AI16ZUSDT` (`6` / `+8,47R`), `HIFIUSDT` (`4` / `+6,92R`), `MATICUSDT` (`18` / `+5,10R`), `STORJUSDT` (`6` / `+4,74R`), `GPTUSDT` (`1` / `+3,85R`), `UXLINKUSDT` (`3` / `+3,80R`). Größte Verlierer: `TONUSDT` (`9` / `-4,50R`), `RNDRUSDT` (`7` / `-3,86R`), `RENUSDT` (`6` / `-3,82R`), `GLMRUSDT` (`5` / `-3,03R`).
- **Forced Delisting Settlements:** Exakt **`1`** Vorfall in allen `48` Monaten (`U1`, `U2` und `U4` identisch): `MATICUSDT` `SHORT` am `2024-09-06T10:00:00Z` (`deliveryTime`, `refClose = 0.3708`, `delistPrice = 0.372654`, realisiert `-0,2276R`).
- In `U2` erzielten die `Closed`-Kontrakte `+4,40R` (`164` Trades, PF `1,05`), in `U4` `+2,03R` (`178` Trades, PF `1,02`).

### 10.000 Block-Bootstrap Monte Carlo (`U1_PIT_48M_MARK_0BP`, Blockgröße `3d`)

| Horizont | `P(DD >= 25%)` | MaxDD (`P25 / P50 / P75 / P95`) | Unstopped CAGR (`P10 / P50 / P90`) | Kill-Switch-zensierte CAGR (`P10 / P50 / P90`) |
| :--- | ---: | :--- | :--- | :--- |
| `365d` (1J) | **`48,19%`** | `19,08%` / `24,59%` / `31,64%` / `43,23%` | `-28,55%` / `-0,63%` / `+39,67%` | `-23,80%` / `-4,36%` / `+39,15%` |
| `1.461d` (4J) | **`96,62%`** | `35,88%` / `44,80%` / `55,14%` / `68,83%` | `-15,94%` / `-0,47%` / `+18,18%` | `-6,65%` / `-2,40%` / `+10,56%` |

---

## 6. Ergebnisse — Track C (Fresh-Start `2025-01-15 .. 2026-11-22` Overlap)

| Replay | Final Equity | Return / CAGR | MaxDD / Calmar | Trades (WR / Fill) | Total R / AvgR / PF (`t`) | Sharpe (`PSR Lo`) | Sleeves (`E1` / `S4B`) |
| :--- | ---: | ---: | ---: | ---: | ---: | :--- | :--- |
| **`O1_PIT_OVERLAP_MARK_0BP`** | **`$634,38`** | `-9,37%` / `-5,17%` | **`25,25%`** / `-0,20` | `526` (`35,6%` / `84,6%`) | **`-1,06R`** / `-0,0020R` / `1,00` (`-0,04`) | `-0,15` (`41,71%`) | `E1 -6,58R` (`266`) · `S4B +5,52R` (`260`) |
| **`O3_STATIC_OVERLAP_MARK_0BP`** | **`$2.301,72`** | `+228,82%` / `+90,03%` | **`12,31%`** / `7,31` | `722` (`41,0%` / `84,4%`) | **`+159,56R`** / `+0,2210R` / `1,47` (`+3,69`) | `+2,23` (`99,98%`) | `E1 +52,30R` (`287`) · `S4B +107,27R` (`435`) |
| *Ref Track B `U1_PIT` (im Overlap)* | — | — | — | `777` (`36,3%`) | `+24,97R` / `+0,0321R` / `1,06` (`+0,66`) | — | `E1 +6,92R` (`402`) · `S4B +18,05R` (`375`) |
| *Ref `Phase0B_R5_Static` (im Overlap)* | — | — | — | `712` (`40,9%`) | `+161,45R` / `+0,2268R` / `1,49` (`+3,74`) | — | `E1 +52,15R` (`285`) · `S4B +109,30R` (`427`) |

- **Survivorship Delta im Overlap (`O1` vs. `O3`):** **`-160,62R`** (`-0,2230R/Trade`). Auch bei frischem Start im Januar 2025 stößt `O1_PIT` in `2026` an den `25,25%`-Kill-Switch (`Y2025 +15,36R`, `Y2026 -16,42R`), während ungelatchtes `U1_PIT` im selben Zeitfenster lediglich `+24,97R` (`t = +0,66`) gegenüber `+159,56R` (`U3_STATIC`, `t = +3,69`) erzielt. In `O1` lieferten `25` Trades auf `12` geschlossenen Kontrakten `+5,20R` (PF `1,53`).

---

## 7. Empirische Einordnung & Handlungsempfehlung

1. **Produktive Parameter bleiben vorerst unverändert (`0` Edits in `src/`):** Dieser Audit ist reine Diagnose ohne Code- oder Parameter-Anpassung. `CHANDELIER_MODE="BAR_1H_MARK"` ist execution-seitig in allen Universen überlegen (`+16R` ggü. `LTP 0bp`, `+145R` ggü. `LTP 35bp` auf PIT) und bleibt aktiver Demo-Standard.
2. **Kritische strategische Konsequenz vor einem Mainnet-Go-Live:**
   - Die scheinbare `> 80%`/a-Rendite (`$700 -> $2.119–$2.381`, Sharpe `1,21–2,23`) hängt nahezu vollständig an der Ex-Post-Auswahl der Ende-2026 bekannten `40` Coins in [`APEX_V7_UNIVERSE`](../../src/shared/universe.ts).
   - Im kausalen monatlichen Top-40-Umsatz-Universum schrumpft die Erwartung über `1.686` Trades auf **`+0,0251R/Trade` (`+0,27%` CAGR, Sharpe `+0,14`, `PSR(Lo) = 60,76%`, 4J-MC `P(DD >= 25%) = 96,62%`)** — getragen ausschließlich von `S4B_XSEC` (`+52,94R`), während `E1_PURE` bei `-10,56R` leicht negativ bleibt.
3. **Empfohlene nächste Quant-Schritte (`Phase 1`):**
   - **Keine Mainnet-Skalierung**, solange nicht geklärt ist, ob ein kausaler **Quality-/Large-Cap-Anchor-Filter** (z. B. Fokus auf `MAJ10` / etablierte Liquiditäts-Tiers statt kurzlebiger Hype-Turnover-Spitzen) das Alpha gegenüber dem rohen Top-40-Umsatz-Ranking stabilisiert, ohne Lookahead-Selection-Bias neu einzuführen.
   - Geplante Evaluierung des **3. Range-/Mean-Reversion-Sleeves** sowie kritische Überprüfung von **`E1_PURE`** auf einem PIT-verifizierten kausalen Universum als Pflicht-Gate für alle künftigen Backtests.
