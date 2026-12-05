#!/usr/bin/env bash
set -euo pipefail

# Zero-Upsie VPS Deployment Script for Apex v7.1 Pure Quant
# 1. Creates pre-deploy SQLite backup (keeps last 20 backups)
# 2. Records current HEAD for automatic rollback
# 3. Fast-forward pulls origin/main and rebuilds Docker container
# 4. Verifies http://127.0.0.1:3000/api/health; auto-rolls back on failure

APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/api/health}"
BACKUP_DIR="${APP_DIR}/data/backups"
DB_FILE="${APP_DIR}/data/apex_v7.sqlite"
HEALTH_RETRIES="${HEALTH_RETRIES:-15}"
HEALTH_SLEEP_SEC="${HEALTH_SLEEP_SEC:-2}"

cd "$APP_DIR"

PREV_SHA="$(git rev-parse HEAD)"
echo "[deploy] Starting deploy in ${APP_DIR} (current HEAD: ${PREV_SHA:0:7})"

if [[ -f "$DB_FILE" ]]; then
  mkdir -p "$BACKUP_DIR"
  STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
  BACKUP_PATH="${BACKUP_DIR}/apex_v7_${STAMP}_${PREV_SHA:0:7}.sqlite"
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$DB_FILE" ".backup '${BACKUP_PATH}'"
  else
    cp -p "$DB_FILE" "$BACKUP_PATH"
  fi
  chmod 600 "$BACKUP_PATH" || true
  echo "[deploy] Saved pre-deploy SQLite backup: ${BACKUP_PATH}"
  ls -1t "${BACKUP_DIR}"/apex_v7_*.sqlite 2>/dev/null | tail -n +21 | xargs -r rm -f
fi

wait_for_health() {
  for ((i = 1; i <= HEALTH_RETRIES; i++)); do
    if body="$(curl -fsS --max-time 4 "$HEALTH_URL" 2>/dev/null)" && [[ "$body" == *'"ok":true'* ]]; then
      echo "[deploy] Health check PASSED (${i}/${HEALTH_RETRIES}): ${body}"
      return 0
    fi
    sleep "$HEALTH_SLEEP_SEC"
  done
  return 1
}

rollback() {
  echo "[deploy] ERROR: Deployment health check failed! Rolling back to ${PREV_SHA:0:7}..." >&2
  git reset --hard "$PREV_SHA"
  docker compose up -d --build
  if wait_for_health; then
    echo "[deploy] Rollback to ${PREV_SHA:0:7} succeeded and service is healthy." >&2
  else
    echo "[deploy] CRITICAL: Rollback health check also failed — inspect 'docker compose logs apex-v7'!" >&2
  fi
  exit 1
}

git fetch origin main
git pull --ff-only origin main
NEW_SHA="$(git rev-parse HEAD)"
echo "[deploy] Updated HEAD: ${PREV_SHA:0:7} -> ${NEW_SHA:0:7}"

if ! docker compose up -d --build; then
  rollback
fi

if ! wait_for_health; then
  rollback
fi

echo "[deploy] SUCCESS: ${NEW_SHA:0:7} is live and healthy."
