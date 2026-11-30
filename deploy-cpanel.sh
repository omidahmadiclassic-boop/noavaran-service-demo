#!/usr/bin/env bash
# Noavaran Service cPanel deployment puller.
# Run from cPanel Cron Jobs every 5 minutes.
set -Eeuo pipefail

REPO_DIR="/home/noavaran/noavaran-service-demo"
WEB_DIR="/home/noavaran/public_html"
APP_DIR="/home/noavaran/noavaran_api"
VENV="/home/noavaran/nodevenv/noavaran_api/24/bin/activate"
LOG_DIR="/home/noavaran/logs"
LOG_FILE="$LOG_DIR/noavaran-deploy.log"
LOCK_FILE="/home/noavaran/.noavaran-deploy.lock"

mkdir -p "$LOG_DIR"
exec 9>"$LOCK_FILE"
if command -v flock >/dev/null 2>&1; then
  flock -n 9 || exit 0
fi

exec >>"$LOG_FILE" 2>&1
echo "===== $(date -Is) deploy check started ====="

cd "$REPO_DIR"
git fetch --prune origin
git pull --ff-only origin main
NEW_COMMIT="$(git rev-parse HEAD)"
DEPLOYED_FILE="/home/noavaran/.noavaran-deployed-commit"
DEPLOYED_COMMIT="$(cat "$DEPLOYED_FILE" 2>/dev/null || true)"

if [[ "$DEPLOYED_COMMIT" == "$NEW_COMMIT" ]]; then
  echo "No new GitHub commit; nothing to deploy."
  exit 0
fi

echo "Deploying ${DEPLOYED_COMMIT:-<first-deployment>} -> $NEW_COMMIT"

# Publish website entry files only; preserve cPanel .htaccess and PHP config.
install -m 0644 "$REPO_DIR/index.html" "$WEB_DIR/index.html"
install -m 0644 "$REPO_DIR/admin.html" "$WEB_DIR/admin.html"
if [[ -f "$REPO_DIR/.nojekyll" ]]; then
  install -m 0644 "$REPO_DIR/.nojekyll" "$WEB_DIR/.nojekyll"
fi

# Update Node app code while preserving environment, node_modules, DB, uploads, logs and schema.
install -m 0644 "$REPO_DIR/backend/app.js" "$APP_DIR/app.js"
install -m 0644 "$REPO_DIR/backend/package.json" "$APP_DIR/package.json"

# Install packages only when the dependency manifest changes.
PACKAGE_HASH="$(sha256sum "$REPO_DIR/backend/package.json" | awk '{print $1}')"
HASH_FILE="$APP_DIR/.deployed-package-hash"
OLD_HASH="$(cat "$HASH_FILE" 2>/dev/null || true)"
if [[ "$PACKAGE_HASH" != "$OLD_HASH" ]]; then
  if [[ ! -f "$VENV" ]]; then
    echo "ERROR: Node virtual environment activation file not found: $VENV"
    exit 1
  fi
  # shellcheck disable=SC1090
  source "$VENV"
  cd "$APP_DIR"
  npm install --omit=dev --no-audit --no-fund
  printf '%s\n' "$PACKAGE_HASH" > "$HASH_FILE"
fi

# Passenger watches this marker and restarts the Node application.
mkdir -p "$APP_DIR/tmp"
date -Is > "$APP_DIR/tmp/restart.txt"
printf '%s\n' "$NEW_COMMIT" > "$DEPLOYED_FILE"

echo "DEPLOY_SUCCESS commit=$NEW_COMMIT"
echo "===== $(date -Is) deploy check finished ====="
