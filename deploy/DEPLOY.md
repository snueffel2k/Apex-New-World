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

## 2. Repo klonen & `.env` anlegen

```bash
git clone https://github.com/snueffel2k/Apex-New-World.git /opt/apex-v7
cd /opt/apex-v7
mkdir -p data
cp .env.example .env
chmod 600 .env
```

Trage in `/opt/apex-v7/.env` deine Werte ein:

* **Start im Demo-Modus:**
  ```dotenv
  NODE_ENV="production"
  EXECUTION_MODE="SHADOW"
  BYBIT_ENV="DEMO"
  BYBIT_TESTNET="false"
  BYBIT_API_KEY="DEIN_DEMO_KEY"
  BYBIT_API_SECRET="DEIN_DEMO_SECRET"
  OWNER_PIN="1699"
  APEX_VAULT_SECRET="<64-zeichen-hex-random>"
  RISK_PCT="1.0"
  BREADTH_MODE="ALL40_40PCT"
  ```
* `APEX_VAULT_SECRET` erzeugen:
  ```bash
  openssl rand -hex 32
  ```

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

Über Tailscale öffnest du das Cockpit dann einfach unter `http://<tailscale-ip-des-vps>:3000` (oder per SSH-Tunnel: `ssh -L 3000:127.0.0.1:3000 user@vps-ip`).

1. Im Tab **Sicherheit & Betrieb** mit deiner PIN (`1699`) einloggen.
2. **Manuellen Scan** ausführen → prüfen, dass `40/40` Coins und `20d Market Breadth` sauber laden.
3. Erst wenn Bybit Demo keine alten `apex-...`-Orders/Positionen mehr hat, auf **`AUTO_LIVE`** umschalten.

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
3. Neu starten:
   ```bash
   docker compose up -d
   ```

---

## 5. Updates ausrollen & SQLite-Backup

```bash
# Update
cd /opt/apex-v7 && git pull && docker compose up -d --build

# Schnelles Online-Backup der SQLite-DB
sqlite3 /opt/apex-v7/data/apex_v7.sqlite ".backup '/opt/apex-v7/data/apex_v7_backup.sqlite'"
```

*(Falls du lieber ohne Docker direkt mit Node 22 + `systemd` laufen willst, liegt eine fertige Unit-Datei unter `deploy/apex-v7.service`.)*
