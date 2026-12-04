#!/bin/sh
# Start SpacetimeDB on an internal port and the allowlist proxy on the
# public port, publish (or update) the hub module, then start the web
# service (sign in, sign up, GitHub import, backups). A starting proxy holds the public
# port at once, so platform probes see it open, but answers 503 to everything:
# nobody reaches SpacetimeDB until the module is published and the hub admin
# claimed. Only then does the real allowlist proxy take the port over.
# Publishing never passes --delete-data: a breaking schema change makes
# startup fail instead of wiping projects.
set -eu

ROOT="${SPACETIME_ROOT:-/data}"
DB="${SPACEHUB_DB:-spacehub}"
INTERNAL="127.0.0.1:${SPACETIME_INTERNAL_PORT:-3001}"
export PORT="${PORT:-3000}"
# The hub backs up this folder on a schedule (cli/src/hubbackup.ts).
export SPACEHUB_DATA_ROOT="$ROOT"

# Platform volumes usually arrive owned by root. Started as root, take the
# data directory for the spacetime user, then drop root for everything else.
if [ "$(id -u)" = 0 ]; then
  mkdir -p "$ROOT"
  if [ "$(stat -c %u "$ROOT")" != "$(id -u spacetime)" ]; then
    echo "hub: giving $ROOT to the spacetime user"
    chown -R spacetime:spacetime "$ROOT"
  fi
  export HOME=/home/spacetime
  exec setpriv --reuid=spacetime --regid=spacetime --init-groups /usr/local/bin/spacehub-server "$@"
fi
if [ ! -w "$ROOT" ]; then
  echo "hub: $ROOT is not writable by uid $(id -u). Mount writable storage there," >&2
  echo "hub: give the pod an fsGroup of 1000, or let the container start as root so it can fix ownership." >&2
  exit 1
fi

start_spacetime() {
  spacetime --root-dir "$ROOT" start --listen-addr "$INTERNAL" --non-interactive &
  server=$!
  tries=0
  until curl -sf "http://$INTERNAL/v1/ping" >/dev/null 2>&1; do
    if ! kill -0 "$server" 2>/dev/null; then
      echo "hub: SpacetimeDB exited during startup" >&2
      exit 1
    fi
    tries=$((tries + 1))
    if [ "$tries" -gt 300 ]; then
      echo "hub: SpacetimeDB did not answer on $INTERNAL" >&2
      exit 1
    fi
    sleep 0.2
  done
}

server=""
caddy run --config /opt/spacehub/starting.Caddyfile --adapter caddyfile &
proxy=$!
web=""
stop() {
  kill -TERM $server "$proxy" $web 2>/dev/null || true
  wait
}
trap 'stop; exit 0' TERM INT
start_spacetime

publish() {
  spacetime --root-dir "$ROOT" publish --server "http://$INTERNAL" "$DB" --js-path /opt/spacehub/module.js --yes
}
if ! publish; then
  echo "hub: could not publish the module to \"$DB\"" >&2
  exit 1
fi

# The identity that owns the database is the hub's admin (it alone switches
# sign-up and links GitHub accounts to people). Claim it on every start, while only this
# script can reach SpacetimeDB: the first claim sticks, and if another identity
# holds it, stop rather than serve.
if ! claim="$(spacetime --root-dir "$ROOT" call --server "http://$INTERNAL" "$DB" claim_admin 2>&1)"; then
  echo "hub: could not claim the hub admin: $claim" >&2
  echo "hub: refusing to start; if another identity holds it, the database was tampered with" >&2
  exit 1
fi

# The web service acts as the admin for two things: mirroring the GitHub
# organization the hub is linked to, and signing people up with GitHub
# (/-/api/auth/github), and it lists runners and workers with the token.
# The CLI keeps the owner's token as spacetimedb_token in its cli.toml.
SPACEHUB_ADMIN_TOKEN="$(sed -n 's/^[[:space:]]*spacetimedb_token[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' \
  "$ROOT/config/cli.toml" 2>/dev/null | head -n 1)"
if [ -z "$SPACEHUB_ADMIN_TOKEN" ]; then
  SPACEHUB_ADMIN_TOKEN="$(spacetime --root-dir "$ROOT" login show --token 2>/dev/null \
    | grep -oE 'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+' | head -n 1)"
fi
if [ -n "$SPACEHUB_ADMIN_TOKEN" ]; then
  export SPACEHUB_ADMIN_TOKEN
else
  echo "hub: the admin's token could not be read; the GitHub mirror will not sync" >&2
fi
# How people sign up, from SPACEHUB_ACCOUNTS: "github" (the default: with a
# GitHub account, checked by the web service as the admin) or "open" (anyone
# registers a name). Who joins the team is the hub's own setting (Settings).
ACCOUNTS="${SPACEHUB_ACCOUNTS:-github}"
case "$ACCOUNTS" in
  github | open) ;;
  *)
    echo "hub: SPACEHUB_ACCOUNTS must be \"github\" or \"open\"" >&2
    exit 1
    ;;
esac
if [ "$ACCOUNTS" = github ] && [ -z "$SPACEHUB_ADMIN_TOKEN" ]; then
  echo "hub: GitHub sign-up needs the admin's token, and it could not be read" >&2
  exit 1
fi
# The hub's GitHub OAuth App (device flow sign-in): its client id and secret, both or neither.
if [ -z "${SPACEHUB_GITHUB_CLIENT_ID:-}" ] && [ -n "${SPACEHUB_GITHUB_CLIENT_SECRET:-}" ]; then
  github_app=half
elif [ -n "${SPACEHUB_GITHUB_CLIENT_ID:-}" ] && [ -z "${SPACEHUB_GITHUB_CLIENT_SECRET:-}" ]; then
  github_app=half
else
  github_app=ok
fi
if [ "$github_app" = half ]; then
  echo "hub: set both SPACEHUB_GITHUB_CLIENT_ID and SPACEHUB_GITHUB_CLIENT_SECRET (the OAuth App's), or neither" >&2
  exit 1
fi
spacetime --root-dir "$ROOT" call --server "http://$INTERNAL" "$DB" set_accounts "\"$ACCOUNTS\"" >/dev/null
# The team's name (SPACEHUB_HUB_NAME), shown across the app; owners can change
# it in Settings, but this setting wins again on every start: leave it unset
# to keep the name in Settings. Empty fields leave the rest as they are.
if [ -n "${SPACEHUB_HUB_NAME:-}" ]; then
  name="$(printf '%s' "$SPACEHUB_HUB_NAME" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  spacetime --root-dir "$ROOT" call --server "http://$INTERNAL" "$DB" set_hub "\"$name\"" '""' '""' >/dev/null
fi

# Ready: hand the public port to the allowlist proxy.
kill -TERM "$proxy" 2>/dev/null || true
wait "$proxy" 2>/dev/null || true
caddy run --config /opt/spacehub/Caddyfile --adapter caddyfile &
proxy=$!

SPACEHUB_SERVER="ws://$INTERNAL" SPACEHUB_INTERNAL_HTTP="http://$INTERNAL" SPACEHUB_DB="$DB" node /opt/spacehub/cli/dist/web.mjs &
web=$!
echo "hub: serving database \"$DB\" on port $PORT"

while kill -0 "$server" 2>/dev/null && kill -0 "$proxy" 2>/dev/null && kill -0 "$web" 2>/dev/null; do
  sleep 2
done
echo "hub: a server process exited; stopping" >&2
stop
exit 1
