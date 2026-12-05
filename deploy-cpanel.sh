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

# Always reconcile public entry files, even when the Git commit is already
# marked deployed. This repairs missing/out-of-sync files in public_html.
publish_file() {
  local source="$1" destination="$2"
  if [[ ! -f "$destination" ]] || ! cmp -s "$source" "$destination"; then
    install -m 0644 "$source" "$destination"
    echo "PUBLISHED $destination"
  else
    echo "UNCHANGED $destination"
  fi
}

publish_file "$REPO_DIR/index.html" "$WEB_DIR/index.html"
publish_file "$REPO_DIR/admin.html" "$WEB_DIR/admin.html"
publish_file "$REPO_DIR/technician.html" "$WEB_DIR/technician.html"
mkdir -p "$WEB_DIR/assets"
publish_file "$REPO_DIR/assets/location-picker.js" "$WEB_DIR/assets/location-picker.js"
if [[ -f "$REPO_DIR/.nojekyll" ]]; then
  publish_file "$REPO_DIR/.nojekyll" "$WEB_DIR/.nojekyll"
fi
publish_file "$REPO_DIR/robots.txt" "$WEB_DIR/robots.txt"
publish_file "$REPO_DIR/sitemap.xml" "$WEB_DIR/sitemap.xml"
# Publish the AI-readable business profile at the website root.
publish_file "$REPO_DIR/llms.txt" "$WEB_DIR/llms.txt"

# Publish crawlable SEO landing pages as clean directory URLs.
SEO_SOURCE_DIR="$REPO_DIR/seo-pages"
if [[ -d "$SEO_SOURCE_DIR" ]]; then
  SEO_FILE_LIST="$(mktemp)"
  find "$SEO_SOURCE_DIR" -type f -name 'index.html' -print0 > "$SEO_FILE_LIST"
  while IFS= read -r -d '' source; do
    relative="${source#"$SEO_SOURCE_DIR"/}"
    destination="$WEB_DIR/services/$relative"
    mkdir -p "$(dirname "$destination")"
    if [[ ! -f "$destination" ]] || ! cmp -s "$source" "$destination"; then
      install -m 0644 "$source" "$destination"
      echo "PUBLISHED $destination"
    fi
  done < "$SEO_FILE_LIST"
  rm -f "$SEO_FILE_LIST"
fi

# Keep service-card photos on our own domain instead of depending on third-party hotlinks.
SERVICE_IMAGE_DIR="$WEB_DIR/assets/services"
mkdir -p "$SERVICE_IMAGE_DIR"
download_service_image() {
  local name="$1" url="$2" target="$SERVICE_IMAGE_DIR/$1"
  if [[ -s "$target" ]]; then echo "SERVICE_IMAGE_OK $target"; return 0; fi
  local temp="$target.tmp"
  if curl --fail --location --silent --show-error --retry 2 --max-time 60 "$url" -o "$temp" && [[ -s "$temp" ]]; then
    mv "$temp" "$target"
    chmod 0644 "$target"
    echo "SERVICE_IMAGE_DOWNLOADED $target"
  else
    rm -f "$temp"
    echo "WARNING: Could not download service image: $name (you can replace it from the owner panel)"
    return 0
  fi
}
download_service_image 'refrigerator.webp' 'https://upload.wikimedia.org/wikipedia/commons/8/89/Refrigerator.jpg'
download_service_image 'cold-room.jpeg' 'https://www.darwinchambers.com/wp-content/uploads/front.4.fdts_.wnd_-scaled.jpeg'
download_service_image 'air-conditioner.jpeg' 'https://s.alicdn.com/%40sc04/kf/A0b79ad55f3dc4f71a7fe67b3ac48d807M.jpeg_640x640.jpeg'
download_service_image 'compressor.jpg' 'https://azure-na-images.contentstack.com/v3/assets/blta76611689adb5848/bltfe5b3992630d101f/67ef8986a83ed3c09478a759/regulated-speed-large-air-compressor-250-kw.jpg?auto=webp&format=pjpeg&quality=80&width=1300'
download_service_image 'air-dryer.jpg' 'https://cdn.merheinflare.com/public-site/products/jianye-refrigerated-air-dryer/0.jpg'
download_service_image 'gas-appliance.jpg' 'https://upload.wikimedia.org/wikipedia/commons/3/3a/Gas_stove_with_oven%2C_2009.jpg'
download_service_image 'washing-machine.png' 'https://egiteknik.com/assets/images/teknisi-asia-2.png'
download_service_image 'electric-oven.jpg' 'https://maxelektro.pl/storage/image/core_files/2025/9/25/abce773613bc086153be61d2bc31b520/jpg/maxelektro/preview/piekarnik-amica-eb7541db-fine.jpg'
download_service_image 'packaging-machine.png' 'https://upload.wikimedia.org/wikipedia/commons/8/8f/Milk_bag_packaging_machine.jpg'
download_service_image 'kitchen-sink.jpg' 'https://www.todaysdesignhouse.com/products/sink-kit-with-satin-nickel-faucet-and-strainer_3.jpg?resizeh=600&resizeid=3&resizew=600'
download_service_image 'plumbing-fixtures.jpg' 'https://images.squarespace-cdn.com/content/v1/561fe37ae4b0acfa4038d04c/1445948982867-YQFCN0CRKCTO9O3F9HKA/com%2Bplumb.jpg?format=750w'
download_service_image 'industrial-boiler.jpg' 'https://www.temmen-vdi.de/files/cache/images/b/a/2f509ba4bc4ff3436e02d3e69f78c3.jpg'
download_service_image 'industrial-water-treatment.jpg' 'https://aromaspeciality.com/images/ro-plant-aroma-large.jpg'
download_service_image 'industrial-control-panel.jpg' 'https://cpimg.tistatic.com/12203043/b/4/Plc-Panel..jpg'

if [[ "$DEPLOYED_COMMIT" == "$NEW_COMMIT" ]]; then
  echo "Backend already deployed; public files reconciled."
  echo "===== $(date -Is) deploy check finished ====="
  exit 0
fi

echo "Deploying ${DEPLOYED_COMMIT:-<first-deployment>} -> $NEW_COMMIT"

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
