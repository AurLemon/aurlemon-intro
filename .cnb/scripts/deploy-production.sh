#!/usr/bin/env bash

set -euo pipefail

require_env() {
  local name="$1"

  if [ -z "${!name:-}" ]; then
    echo "DEPLOY_CONFIGURATION_MISSING: $name is required" >&2
    exit 1
  fi
}

for required_env in \
  BACKEND_DEPLOY_HOST \
  BACKEND_DEPLOY_USER \
  BACKEND_DEPLOY_SSH_PRIVATE_KEY; do
  require_env "$required_env"
done

SSH_PORT="${BACKEND_DEPLOY_SSH_PORT:-233}"

case "${BASELINE_EXISTING_DB:-false}" in
  true | false) ;;
  *)
    echo 'DEPLOY_CONFIGURATION_INVALID: BASELINE_EXISTING_DB must be true or false' >&2
    exit 1
    ;;
esac

case "${RUN_USER_IDENTITY_MIGRATION:-false}" in
  true | false) ;;
  *)
    echo 'DEPLOY_CONFIGURATION_INVALID: RUN_USER_IDENTITY_MIGRATION must be true or false' >&2
    exit 1
    ;;
esac

test -f deploy-artifact/.playwright/browser.json
test -f deploy-artifact/scripts/check-friend-link-browser.mjs
test -f deploy-artifact/.output/server/index.mjs
test -f deploy-artifact/prisma/schema.prisma
test -f deploy-artifact/prisma/migrations/migration_lock.toml
test -f deploy-artifact/node_modules/.bin/prisma
if [ "${RUN_USER_IDENTITY_MIGRATION:-false}" = 'true' ]; then
  test -f deploy-artifact/.scripts-dist/scripts/migrate-social-users.js
fi
test -f deploy-artifact/data/ip2region/ip2region_v4.xdb

install -d -m 700 ~/.ssh
printf '%s\n' "$BACKEND_DEPLOY_SSH_PRIVATE_KEY" > ~/.ssh/deploy_key
chmod 600 ~/.ssh/deploy_key
ssh-keyscan -p "$SSH_PORT" "$BACKEND_DEPLOY_HOST" >> ~/.ssh/known_hosts

cat > ~/.ssh/config <<EOF
Host deploy-host
  HostName $BACKEND_DEPLOY_HOST
  User $BACKEND_DEPLOY_USER
  Port $SSH_PORT
  IdentityFile ~/.ssh/deploy_key
  StrictHostKeyChecking yes
  ServerAliveInterval 10
  ServerAliveCountMax 3
  ConnectTimeout 30
EOF
chmod 600 ~/.ssh/config

app=aurlemon-intro
release="${CNB_COMMIT:?}-${CNB_BUILD_ID:?}"
[[ "$release" =~ ^[0-9a-f]{7,64}-[a-zA-Z0-9_-]{1,90}$ ]] || exit 2
baseline="${BASELINE_EXISTING_DB:-false}"
extra="${RUN_PRODUCTION_INIT:-${RUN_USER_IDENTITY_MIGRATION:-false}}"
[[ "$baseline" =~ ^(true|false)$ && "$extra" =~ ^(true|false)$ ]] || exit 2

remote=/opt/deploy/bin/deploy
root=$(ssh deploy-host "$remote root $app")
[[ $root == "/srv/apps/$app" || $root == "/www/wwwroot/$app" ]] || exit 1
ssh deploy-host "$remote prepare $app $release"
# Reuse identical files locally without hard-linking writable release data.
echo 'Uploading release'
time rsync -azc --copy-dest="$root/current/" --exclude='/.env' \
  deploy-artifact/ "deploy-host:$root/incoming/$release/"
ssh deploy-host "$remote publish $app $release $baseline $extra"
