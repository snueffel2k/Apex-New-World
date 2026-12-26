# Apex v7.0 — Produktions- & Demo-Deployment auf eigenem EU-VPS

Empfohlenes Setup für 24/7-Echtgeld- & Demo-Betrieb: **Ubuntu 24.04 VPS** (z. B. Hetzner `CX22` in Falkenstein/Nürnberg/Helsinki, `~€4–€5/Monat`, feste statische IPv4).

---

## 1. Server absichern & Docker + Tailscale installieren (einmalig)

```bash
# System aktualisieren & Firewall dichtmachen (nur SSH erlauben)
sudo apt-get update && sudo apt-get upgrade -y
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw --force enable

# Docker & Compose installieren
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER

# Optional (empfohlen): Tailscale für privaten Cockpit-Zugriff ohne offenen Port 3000
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

*(Alternative zu Tailscale, falls du eine Domain hast: Caddy installieren und `reverse_proxy 127.0.0.1:3000` eintragen — dann gibt es automatisches HTTPS.)*

---

## 2. Repo klonen, `./data`-Rechte setzen & `.env` anlegen

```bash
git clone https://github.com/snueffel2k/Apex-New-World.git /opt/apex-v7
cd /opt/apex-v7
mkdir -p data
# Wichtig: Der Docker-Container läuft als USER node (UID 1000, GID 1000)
sudo chown -R 1000:1000 data
cp .env.example .env
chmod 600 .env
```

Trage in `/opt/apex-v7/.env` deine Werte ein (für `OWNER_PIN` bitte eine starke ≥8-stellige PIN oder Passphrase wählen):

* **Start im Demo-Modus:**
  ```dotenv
  NODE_ENV="production"
  EXECUTION_MODE="SHADOW"
  BYBIT_ENV="DEMO"
  BYBIT_TESTNET="false"
  BYBIT_API_KEY="DEIN_DEMO_KEY"
  BYBIT_API_SECRET="DEIN_DEMO_SECRET"
  OWNER_PIN="REPLACE_WITH_STRONG_8PLUS_PIN"
  APEX_VAULT_SECRET="<64-zeichen-hex-random>"
  OWNER_TOTP_SECRET=""
  RISK_PCT="0.5"
  S4B_ENABLED="true"
  S4B_RISK_PCT="0.5"
  S4B_ALLOW_LONG="false"
  E1_MAX_PIT_RANK="15"
  INVERSE_VOL_ENABLED="false"
  CPPI_MODE="OFF"
  CHANDELIER_MODE="BAR_1H_MARK"
  BREADTH_MODE="ALL40_40PCT"
  ```
* `APEX_VAULT_SECRET` erzeugen:
  ```bash
  openssl rand -hex 32
  ```
* **Optional (empfohlen): Google Authenticator 2FA aktivieren (kostenlos, RFC 6238 TOTP):**
  ```bash
  docker compose exec apex-v7 node --no-warnings scripts/setup-totp.ts
  ```
  Den ausgegebenen `OWNER_TOTP_SECRET` in `/opt/apex-v7/.env` eintragen, den Schlüssel in **Google Authenticator → `+` → „Setup-Schlüssel eingeben“** (zeitbasiert) hinzufügen und `docker compose up -d` ausführen.

---

## 3. Starten & prüfen

```bash
cd /opt/apex-v7
docker compose up -d --build
docker compose logs -f apex-v7
```

Health-Check lokal auf dem Server:
```bash
curl -s http://127.0.0.1:3000/api/health
```

`docker-compose.yml` bindet bewusst nur an `127.0.0.1:3000` (kein offener Internet-Port). Für den Zugriff aus deinem Tailnet aktivierst du **Tailscale Serve** (oder einen SSH-Tunnel):
```bash
# Option A (empfohlen): HTTPS über Tailscale Serve direkt in deinem Tailnet
sudo tailscale serve --bg http://127.0.0.1:3000

# Option B: SSH-Port-Forwarding von deinem Laptop
ssh -L 3000:127.0.0.1:3000 user@vps-ip
```

1. Im Tab **Sicherheits- & Betriebs-Konsole** mit deiner starken `OWNER_PIN` einloggen.
2. **Manuellen Scan** ausführen → prüfen, dass `40/40` Coins (`ALL40`) und `20d Market Breadth` sauber laden.
3. **Live Pre-Flight Contract Probe ausführen (Zero-Upsie Gate 5):**
   ```bash
   docker compose exec apex-v7 npm run verify:preflight -- --require-keys
   ```
   Prüft live gegen Bybit `DEMO`/`MAINNET`: RTT & Clock-Skew, alle 40 Perpetual-Specs, `ISOLATED_MARGIN`, UTA Free-Margin-Formel, `One-Way Mode (positionIdx=0)`, Foreign-Bot-Freiheit und Makro-Kalender.
4. Prüfen, dass im Header `BYBIT DEMO` (bzw. später `BYBIT MAINNET`) angezeigt wird und die Pre-Flight Checklist sowie das **Runtime Self-Audit Panel** alle Punkte grün zeigen.
5. Erst wenn `verify:preflight` ohne Fehler durchläuft, auf **`AUTO_LIVE`** umschalten.

---

## 4. Später auf Echtgeld (`MAINNET`) wechseln

1. Auf **Bybit Mainnet** einen neuen API-Key erstellen:
   * **IP-Whitelist:** ausschließlich die **statische IPv4 deines VPS** eintragen!
   * **Rechte:** nur **Contract / Unified Trading (Orders & Positions)** — **niemals** Withdrawal!
2. In `/opt/apex-v7/.env` umstellen:
   ```dotenv
   BYBIT_ENV="MAINNET"
   BYBIT_TESTNET="false"
   BYBIT_API_KEY="DEIN_MAINNET_KEY"
   BYBIT_API_SECRET="DEIN_MAINNET_SECRET"
   ```
   *(Hinweis: SQLite trennt `DEMO`, `TESTNET` und `MAINNET` über `bybit_env` automatisch — ein Wechsel von `$50.000` Demo auf `$1.000` Mainnet löst keinen falschen Drawdown-Kill-Switch aus.)*
3. Neu starten & Live Pre-Flight Probe gegen `MAINNET` verifizieren:
   ```bash
   docker compose up -d
   docker compose exec apex-v7 npm run verify:preflight -- --require-keys
   ```

---

## 5. Updates ausrollen & SQLite-Backup

```bash
# Empfohlen: Zero-Upsie Deploy (VACUUM INTO Backup, Health-Check, Auto-Rollback)
cd /opt/apex-v7 && ./scripts/deploy.sh

# Optional: alte Docker-Images nach erfolgreichem Deploy aufräumen
docker image prune -f
```

*(Falls du lieber ohne Docker direkt mit Node.js `>= 22.18` (natives Type-Stripping) + `systemd` laufen willst, liegt eine fertige Unit-Datei unter `deploy/apex-v7.service` — stelle sicher, dass `npm run build` vorher gelaufen ist und der User `apex` Schreibrechte auf `/opt/apex-v7/data` besitzt.)*

---

## 6. Externes Uptime-Monitoring (UptimeRobot / Healthchecks.io)

Da Apex v7 bewusst nur an `127.0.0.1:3000` bindet (kein offener Internet-Port), nutzt der Server einen eingebauten **Outbound-Heartbeat-Pinger** (IPv4-HTTPS):

1. Bei **UptimeRobot** (Monitor-Typ **Heartbeat**, ab Solo/Pro) oder kostenlos bei **Healthchecks.io** einen neuen Check anlegen (Intervall z. B. `5 Min`, Grace `2 Min`) und die generierte Ping-URL kopieren.
2. In `/opt/apex-v7/.env` eintragen:
   ```dotenv
   HEARTBEAT_URL="https://heartbeat.uptimerobot.com/DEIN_TOKEN"
   HEARTBEAT_INTERVAL_SEC="60"
   ```
   *(Für Healthchecks.io entsprechend `HEARTBEAT_URL="https://hc-ping.com/DEINE_UUID"`.)*
3. Container neu starten:
   ```bash
   cd /opt/apex-v7 && docker compose up -d
   ```
4. Im Log prüfen: `docker compose logs apex-v7 | grep Heartbeat` → sollte `Heartbeat pinger enabled` anzeigen (der geheime Token-Pfad wird nie geloggt).

