#!/usr/bin/env bash
set -euo pipefail

# Zero-Upsie VPS Deployment Script for Apex v7.2 Pure Quant
# 1. Fails closed if working tree has uncommitted local changes
# 2. Creates a WAL-safe pre-deploy SQLite snapshot via node:sqlite VACUUM INTO (keeps last 20)
# 3. Records current HEAD, fast-forward pulls origin/main, rebuilds Docker container
# 4. Verifies http://127.0.0.1:3000/api/health; prints logs and auto-rolls back on failure

APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
SERVICE_NAME="${SERVICE_NAME:-apex-v7}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/api/health}"
# [P1-EL-02] Keep pre-deploy SQLite backups outside ./data so container mount & Docker context stay slim
BACKUP_DIR="${BACKUP_DIR:-${APP_DIR}/backups}"
DB_FILE="${APP_DIR}/data/apex_v7.sqlite"
ROLLBACK_TAG="${ROLLBACK_TAG:-apex-v7:prev}"
HEALTH_RETRIES="${HEALTH_RETRIES:-15}"
HEALTH_SLEEP_SEC="${HEALTH_SLEEP_SEC:-2}"
DEPLOY_LOCK_FILE="${DEPLOY_LOCK_FILE:-/tmp/apex-v7-deploy.lock}"
ALLOW_NON_MAIN_DEPLOY="${ALLOW_NON_MAIN_DEPLOY:-false}"

if command -v flock >/dev/null 2>&1; then
  exec 9>"$DEPLOY_LOCK_FILE"
  if ! flock -n 9; then
    echo "[deploy] ERROR: Another deploy is already running (lock: ${DEPLOY_LOCK_FILE}) — aborting fail-closed." >&2
    exit 1
  fi
fi

cd "$APP_DIR"

CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$CURRENT_BRANCH" != "main" && "$ALLOW_NON_MAIN_DEPLOY" != "true" ]]; then
  echo "[deploy] ERROR: Expected branch 'main', found '${CURRENT_BRANCH}' — aborting fail-closed (set ALLOW_NON_MAIN_DEPLOY=true to override)." >&2
  exit 1
fi

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "[deploy] ERROR: Working tree has uncommitted changes — aborting fail-closed." >&2
  git status -s >&2
  exit 1
fi

PREV_SHA="$(git rev-parse HEAD)"
echo "[deploy] Starting deploy in ${APP_DIR} (current HEAD: ${PREV_SHA:0:7})"

# [P1-EL-02] Tag the currently running image as apex-v7:prev for instant zero-rebuild rollback on 1-GB VPS
PREV_IMAGE_ID="$(docker compose images -q "$SERVICE_NAME" 2>/dev/null | head -n 1 || true)"
COMPOSE_IMAGE_REF="$(docker inspect --format '{{.Config.Image}}' "$SERVICE_NAME" 2>/dev/null || true)"
HAS_PREV_IMAGE="false"
if [[ -n "$PREV_IMAGE_ID" ]]; then
  docker tag "$PREV_IMAGE_ID" "$ROLLBACK_TAG"
  HAS_PREV_IMAGE="true"
  echo "[deploy] Tagged current image ${PREV_IMAGE_ID:0:12} as ${ROLLBACK_TAG}"
fi

if [[ -f "$DB_FILE" ]]; then
  mkdir -p "$BACKUP_DIR"
  STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
  BACKUP_NAME="apex_v7_${STAMP}_${PREV_SHA:0:7}.sqlite"
  BACKUP_PATH="${BACKUP_DIR}/${BACKUP_NAME}"
  TMP_IN_DATA="${APP_DIR}/data/.predeploy_${BACKUP_NAME}"

  if docker compose ps --status running --services 2>/dev/null | grep -qx "$SERVICE_NAME"; then
    rm -f "$TMP_IN_DATA"
    # WAL-safe transactional snapshot via Node 22 built-in node:sqlite inside container (UID 1000)
    # Cap V8 heap at 64MB so backup subprocess cannot cause 512m cgroup OOM alongside main app!
    docker compose exec -T -e NODE_OPTIONS=--max-old-space-size=64 "$SERVICE_NAME" node --no-warnings -e "
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync('/app/data/apex_v7.sqlite', { readOnly: true });
      db.exec('PRAGMA busy_timeout = 5000;');
      db.exec(\"VACUUM INTO '/app/data/.predeploy_${BACKUP_NAME}';\");
      db.close();
    "
    mv "$TMP_IN_DATA" "$BACKUP_PATH" 2>/dev/null || { cp -f "$TMP_IN_DATA" "$BACKUP_PATH" && rm -f "$TMP_IN_DATA"; }
    echo "[deploy] Saved WAL-safe SQLite VACUUM INTO backup: ${BACKUP_PATH}"
  elif command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 -cmd ".timeout 5000" "$DB_FILE" ".backup '${BACKUP_PATH}'"
    echo "[deploy] Saved sqlite3 .backup snapshot: ${BACKUP_PATH}"
  else
    cp -p "$DB_FILE" "$BACKUP_PATH"
    [[ -f "${DB_FILE}-wal" ]] && cp -p "${DB_FILE}-wal" "${BACKUP_PATH}-wal"
    [[ -f "${DB_FILE}-shm" ]] && cp -p "${DB_FILE}-shm" "${BACKUP_PATH}-shm"
    echo "[deploy] Saved offline file copy backup (+WAL/SHM if present): ${BACKUP_PATH}"
  fi
  chmod 600 "$BACKUP_PATH" || true
  mapfile -t old_backups < <(ls -1t "${BACKUP_DIR}"/apex_v7_*.sqlite 2>/dev/null | tail -n +21 || true)
  for f in "${old_backups[@]}"; do
    rm -f "$f" "${f}-wal" "${f}-shm"
  done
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
  echo "[deploy] ERROR: Deployment failed! Recent container logs:" >&2
  docker compose logs --tail 30 "$SERVICE_NAME" >&2 || true
  echo "[deploy] Rolling back to ${PREV_SHA:0:7}..." >&2
  git reset --hard "$PREV_SHA" || true
  if [[ "$HAS_PREV_IMAGE" == "true" && -n "$COMPOSE_IMAGE_REF" ]]; then
    echo "[deploy] Restoring pre-deploy image ${ROLLBACK_TAG} -> ${COMPOSE_IMAGE_REF} (zero-rebuild rollback)..." >&2
    docker tag "$ROLLBACK_TAG" "$COMPOSE_IMAGE_REF" || true
    docker compose up -d --no-build || docker compose up -d --build || true
  else
    docker compose up -d --build || true
  fi
  if wait_for_health; then
    echo "[deploy] Rollback to ${PREV_SHA:0:7} succeeded and service is healthy." >&2
  else
    echo "[deploy] CRITICAL: Rollback health check also failed — inspect 'docker compose logs ${SERVICE_NAME}'!" >&2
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
