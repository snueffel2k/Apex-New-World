# Google AI Studio — Sandbox & Collaboration Contract (`Apex v7.1 Pure Quant`)

> **Verbindlicher Arbeitsvertrag** für die Zusammenarbeit zwischen **Google AI Studio / Gemini** (UI-Prototyping, Frontend-Komponenten & Quant-/Architektur-Reviews) und **Antigravity (Agy)** (Backend, Quant-Engine, Safety-Kernel, Backtests, `verify:all`-Gatekeeper & VPS-Deploy).
> Ergänzt [`AGENTS.md`](../AGENTS.md) — bei Konflikten gelten immer die eisernen Invarianten aus `AGENTS.md`.

---

## 1. Rollenverteilung

| Bereich | Zuständig | Zweck |
| :--- | :--- | :--- |
| **Deep Research, Second-Opinion-Reviews, Quant-/Architektur-Analysen** | **Google AI Studio / Gemini** | Kritische Prüfung von Briefings & Datenpaketen aus `docs/research/`, Hypothesen-Review, Risiko-Challenges |
| **Frontend- & UI-Weiterentwicklung (React, Charts, Themes)** | **Google AI Studio (Build)** | Komponenten, Layouts, Visualisierungen, UX-Politur auf eigenen `ai-studio/*`-Branches |
| **Backend, Execution, Safety, SQLite, Backtests, Merge & Deploy** | **Antigravity (Agy)** | Alle Änderungen unter `src/server/`, `src/shared/`, `server.ts`, `tests/`, `scripts/`; Pflicht-Gate `npm run verify:all`, PR-Review/Merge nach `main` und `./scripts/deploy.sh` |

---

## 2. Strikte Dateigrenzen (CI-erzwungen für `ai-studio/*`-PRs)

### Erlaubte Pfade (Allowlist)
AI Studio darf ausschließlich Dateien in folgenden Pfaden anlegen oder ändern:
- `src/components/**`
- `src/styles/**`
- `src/utils/**`
- `src/App.tsx`
- `docs/research/**`

### Gesperrte Pfade (Fail-Closed durch GitHub Actions `ai-studio-sandbox`)
AI Studio darf **niemals** ändern:
- `src/server/**` (Quant-Sensoren, Bybit-Client, Execution-Engine, Watchdog, Safety-Kernel, SQLite, Radar-Sidecar, API-Routes)
- `src/shared/**` (API-/Typ-Verträge, 40-Coin-Universum)
- `server.ts`, `scripts/**`, `tests/**`
- `package.json`, `package-lock.json`, `vite.config.ts`, `tsconfig.json`
- `.github/**`, `AGENTS.md`, `Dockerfile`, `docker-compose.yml`, `.env*`

> **Wenn ein UI-Feature ein neues API-Feld oder Paket braucht:** Nicht `src/shared/types.ts` oder `package.json` anfassen, sondern im PR-Kommentar oder in `docs/research/` den gewünschten Contract notieren — Agy ergänzt Typen, Backend und Tests im PR-Review.

---

## 3. Pflicht-Regeln für Frontend-Code (durch `npm run verify:all` geprüft)

1. **Saubere Schichten-Grenze (`[P2-CE-03]`):** Frontend-Code darf niemals aus `src/server/` importieren. Typen ausschließlich aus `src/shared/types.ts` beziehen.
2. **Multi-Theme WCAG-AA-Parität (`tests/themeParity.test.ts`):**
   - Jede neue UI-Komponente muss in allen Dark-Themes **und** im hellen **`Paper`-Theme** (`src/styles/themes.css`) kontraststark lesbar sein.
   - **Verbotene Regressionen:** Keine primären CTAs oder Badges mit `bg-emerald-600`, `bg-sky-600` oder `bg-slate-700` in Kombination mit `text-white` (bricht den Paper-Kontrasttest). Stattdessen die bestehenden invertierenden `slate-*`-/`emerald-*`-Tokens aus `src/components/` nutzen.
3. **Chart-Invariante:** Beim Wechsel von Symbol oder Setup im Chart immer `rightPriceScale.autoScale = true` zurücksetzen.
4. **Kein Mock-Backend in Produktion:** AI Studio Preview hat keinen laufenden Node.js/SQLite-Server. Niemals Fake-Fetch-Handler, statische Demo-Fallbacks oder Dummy-API-Daten in Produktivkomponenten einbauen.
5. **OpSec & Portabilität (`[0/5]` Hygiene Gate):** Keine Secrets, API-Keys, Live-URLs, IP-Adressen, VPS-Hostnamen, lokalen Dateipfade oder Datenbanknamen in Code oder `docs/research/` schreiben.

---

## 4. Git- & Handoff-Workflow

1. **Branching:** In AI Studio **niemals direkt auf `main` pushen**. Immer einen Feature-Branch nach dem Schema `ai-studio/ui-<thema>` oder `ai-studio/research-<thema>` anlegen und einen **Pull Request gegen `main`** öffnen.
2. **Automatische CI-Gates (`.github/workflows/ci.yml`):**
   - `ai-studio-sandbox`: Prüft fail-closed, dass ausschließlich erlaubte Pfade geändert wurden.
   - `verify`: Führt `npm run verify:all` (`[0/5]` OpSec/Portabilität, `[1/5]` `tsc --noEmit`, `[2/5]` komplette Test-Suite inkl. `themeParity.test.ts`, `[3/5]` `vite build`, `[4/5]` Node-22 Cold-Boot) aus.
3. **Gatekeeper-Merge durch Agy:** Agy prüft den PR, behebt bei Bedarf kleine Type-/Theme-Anpassungen, verifiziert `npm run verify:all` grün, merged in `main` und übernimmt das VPS-Deployment.
4. **Research-Handoff (`docs/research/`):**
   - Agy legt OpSec-geprüfte Analyse-Briefings (z. B. `docs/research/YYYY-MM-DD-<thema>-briefing.md`) im Repo ab.
   - AI Studio / Gemini liefert Second-Opinion-Reviews als `docs/research/YYYY-MM-DD-<thema>-review.md` (per PR auf `ai-studio/research-*`) oder direkt im Chat zurück.

---

## 5. Copy-Paste System-Instruktion für Google AI Studio

```text
Du arbeitest am Repository `snueffel2k/Apex-New-World` (Apex v7.1 Pure Quant) im Sandbox-Modus gemäß `docs/AI_STUDIO_CONTRACT.md` und `AGENTS.md`.
- Arbeite ausschließlich auf Feature-Branches `ai-studio/*` und öffne einen PR gegen `main` (niemals direkt auf `main` pushen).
- Erlaubte Schreibpfade: `src/components/**`, `src/styles/**`, `src/utils/**`, `src/App.tsx`, `docs/research/**`.
- Fasse NIEMALS `src/server/**`, `src/shared/**`, `server.ts`, `scripts/**`, `tests/**`, `package.json`, `.github/**` oder `AGENTS.md` an.
- Importiere im Frontend niemals aus `src/server/`.
- Halte strikte WCAG-AA-Parität für das helle `Paper`-Theme ein (kein `bg-emerald-600`/`bg-sky-600`/`bg-slate-700` + `text-white`).
- Baue keine Mock-Backends oder Dummy-API-Daten in Produktivkomponenten ein.
- Keine Secrets, IPs, Hostnamen oder lokalen Pfade in Code oder Markdown.
```
