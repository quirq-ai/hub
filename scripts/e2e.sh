#!/usr/bin/env bash
# End-to-end test: starts a throwaway SpacetimeDB on a spare port, publishes
# the module, then drives the hub CLI, real git through git-remote-hub, and
# the web service's app API, as one team: an owner, a member, someone not on
# the team yet, and an agent.
#   scripts/e2e.sh                     (needs: spacetime, git, node 22+, curl)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${PORT:-3197}"
WEB_PORT="${WEB_PORT:-3198}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/hub-e2e.XXXXXX")"
SERVER_PID=""
WEB_PID=""
BG=""
PASS=0

cleanup() {
  local status=$?
  set +e
  for pid in $BG; do kill "$pid" 2>/dev/null; done
  if [[ -n "$WEB_PID" ]]; then kill "$WEB_PID" 2>/dev/null; wait "$WEB_PID" 2>/dev/null; fi
  if [[ -n "$SERVER_PID" ]]; then kill "$SERVER_PID" 2>/dev/null; wait "$SERVER_PID" 2>/dev/null; fi
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT

ok() { PASS=$((PASS + 1)); printf '  ok  %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1" >&2; exit 1; }
expect_fail() { # expect_fail <label> <grep pattern> <cmd...>
  local label="$1" pattern="$2"; shift 2
  local out
  if out="$("$@" 2>&1)"; then fail "$label (command succeeded)"; fi
  grep -q -- "$pattern" <<<"$out" || { echo "$out" >&2; fail "$label (no \"$pattern\")"; }
  ok "$label"
}
check() { # check <label> <cmd...>
  local label="$1"; shift
  local out
  if out="$("$@" 2>&1)"; then ok "$label"; else echo "$out" >&2; fail "$label"; fi
}
has() { # has <label> <text> <cmd...>: the command's output holds the text
  local label="$1" text="$2"; shift 2
  local out
  out="$("$@" 2>&1)" || { echo "$out" >&2; fail "$label (command failed)"; }
  grep -qF -- "$text" <<<"$out" && ok "$label" || { echo "$out" >&2; fail "$label (no \"$text\")"; }
}
same() { # same <label> <a> <b>
  if [[ "$2" == "$3" ]]; then ok "$1"; else fail "$1 ($2 != $3)"; fi
}
commit() { git -c user.name=e2e -c user.email=e2e@example.com commit -q "$@"; }
wait_for() { # wait_for <seconds> <cmd...>: until the command succeeds
  local tries=$(($1 * 5)); shift
  for _ in $(seq 1 "$tries"); do "$@" >/dev/null 2>&1 && return 0; sleep 0.2; done
  return 1
}
as() { # as <person> <cmd...>: run with that person's hub identity
  local who="$1"; shift
  SPACEHUB_HOME="$WORK/home-$who" "$@"
}

echo "building"
(cd "$ROOT/cli" && npm install --silent --no-audit --no-fund >/dev/null 2>&1 && npm run build --silent >/dev/null 2>&1)
(cd "$ROOT/app" && npm install --silent --no-audit --no-fund >/dev/null 2>&1 && npm run build --silent >/dev/null 2>&1)
(cd "$ROOT/module" && npm install --silent --no-audit --no-fund >/dev/null 2>&1)
export PATH="$ROOT/cli/bin:$PATH"
# Each person here signs in on their own; a token from the environment would win.
unset SPACEHUB_TOKEN
export SPACEHUB_SERVER="ws://127.0.0.1:$PORT"
export SPACEHUB_DB="hub-e2e"
HTTP="http://127.0.0.1:$PORT"

echo "starting SpacetimeDB on :$PORT"
if curl -sf "$HTTP/v1/ping" >/dev/null 2>&1; then fail "port $PORT is already in use (an old e2e server?); stop it or set PORT"; fi
spacetime start --in-memory --data-dir "$WORK/stdb" --listen-addr "127.0.0.1:$PORT" --non-interactive >"$WORK/server.log" 2>&1 &
SERVER_PID=$!
wait_for 20 curl -sf "$HTTP/v1/ping" || fail "SpacetimeDB did not start"
spacetime publish --server "$HTTP" "$SPACEHUB_DB" --module-path "$ROOT/module" --yes >"$WORK/publish.log" 2>&1 \
  || { cat "$WORK/publish.log" >&2; fail "publish module"; }
# The identity that published is the hub's admin, as in the server image.
spacetime call --server "$HTTP" "$SPACEHUB_DB" claim_admin >/dev/null 2>&1 || fail "claim admin"
spacetime call --server "$HTTP" "$SPACEHUB_DB" set_accounts '"open"' >/dev/null 2>&1 || fail "open accounts"
spacetime call --server "$HTTP" "$SPACEHUB_DB" set_hub '"Acme"' '""' '""' >/dev/null 2>&1 || fail "name the hub"
ADMIN_TOKEN="$(spacetime login show --token 2>/dev/null | grep -oE 'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+' | head -n 1)"
ok "module published, hub named Acme"

SPACEHUB_SERVER="$SPACEHUB_SERVER" SPACEHUB_INTERNAL_HTTP="$HTTP" SPACEHUB_DB="$SPACEHUB_DB" SPACEHUB_WEB_PORT="$WEB_PORT" \
  SPACEHUB_ADMIN_TOKEN="$ADMIN_TOKEN" SPACEHUB_APP_DIR="$ROOT/app/dist" node "$ROOT/cli/dist/web.mjs" >"$WORK/web.log" 2>&1 &
WEB_PID=$!
WEB="http://127.0.0.1:$WEB_PORT"
wait_for 20 curl -sf "$WEB/-/api/me" || { cat "$WEB/web.log" >&2; fail "the web service did not start"; }
ok "web service up"

HUBURL="hub://127.0.0.1:$PORT"

echo "the team"
has "the CLI names the protocol it speaks" "(protocol " hub --version
has "the first person to sign in owns the hub" "owner" as ada hub auth login --name ada
check "a second person signs in" as bo hub auth login --name bo
check "a third person signs in" as cy hub auth login --name cy
expect_fail "names are unique" "taken" as dee hub auth login --name ada
has "auth status shows the name and role" "ada" as ada hub auth status
expect_fail "only owners add members" "permission denied\|owner" as bo hub member add cy
check "the owner adds bo as a member" as ada hub member add bo
has "member list shows the owner and the member" "bo" as ada hub member list
has "hub status names the team" "Acme" as ada hub status

echo "projects and git"
A="$WORK/a"
git init -q -b main "$A"
cd "$A"
echo hello >a.txt; printf '\x00\x01binary' >bin.dat; printf '# Site\n' >README.md
git add . && commit -m first
check "project create --source . --push" as ada hub project create site -d "the website" --source . --push
same "the remote is named hub and names the host" "$(git -C "$A" remote get-url hub)" "$HUBURL/site"
expect_fail "project names are unique" "already exists" as ada hub project create site
has "project list shows it" "site" as bo hub project list
B="$WORK/b"
(cd "$WORK" && as bo hub project clone site b -- -q >/dev/null 2>&1) || fail "member clone"
same "a member's clone matches" "$(git -C "$B" rev-parse HEAD)" "$(git -C "$A" rev-parse HEAD)"
check "binary content round-trips" cmp -s "$A/bin.dat" "$B/bin.dat"
cd "$B"; echo bo >>a.txt; commit -am "bo edit"
check "a member pushes to every project" as bo git push -q hub main
C="$WORK/c"
(cd "$WORK" && as cy hub project clone site c -- -q >/dev/null 2>&1) || fail "anyone signed in can clone"
cd "$C"; echo cy >>a.txt; commit -am "cy edit"
expect_fail "someone not on the team cannot push" "permission denied\|not a member\|member" as cy git push hub main
expect_fail "a member cannot delete a project" "permission denied\|owner" as bo hub project delete site --yes
cd "$A"
check "project sync fast-forwards" as ada hub project sync
same "the first clone has bo's push" "$(git -C "$A" rev-parse HEAD)" "$(git -C "$B" rev-parse HEAD)"
echo diverge >>a.txt; commit -am "diverge"
cd "$B"; echo other >>a.txt; commit -am "other"; as bo git push -q hub main
cd "$A"
expect_fail "a non-fast-forward push is rejected" "rejected\|non-fast-forward\|fetch first" as ada git push hub main
git reset -q --hard hub/main 2>/dev/null || git reset -q --hard HEAD~1

echo "the whole hub in one folder"
check "a second project" as ada hub project create docs -d "the docs"
H="$WORK/all"
(cd "$WORK" && as bo hub clone all >/dev/null 2>&1) || fail "hub clone"
check "hub clone has every project" test -d "$H/site/.git" -a -d "$H/docs"
check "hub sync fetches new projects" bash -c "cd '$WORK' && SPACEHUB_SERVER='$SPACEHUB_SERVER' SPACEHUB_DB='$SPACEHUB_DB' SPACEHUB_HOME='$WORK/home-ada' hub project create notes && cd '$H' && SPACEHUB_HOME='$WORK/home-bo' hub sync && test -d '$H/notes'"

echo "agents"
expect_fail "only owners create agents" "permission denied\|owner" as bo hub agent create euler -d "answers questions"
check "the owner creates an agent" as ada hub agent create euler -d "answers questions"
has "agents are listed" "euler" as bo hub agent list
has "its home is the project with its name" "euler" as bo hub project list
as ada hub agent token euler >"$WORK/euler.token" 2>/dev/null || fail "agent token"
EULER="$WORK/euler"
(SPACEHUB_TOKEN="$(cat "$WORK/euler.token")" SPACEHUB_HOME="$WORK/home-euler" exec hub agent run euler "$EULER" --interval 1 --host e2e >"$WORK/agent.log" 2>&1) &
BG="$BG $!"
wait_for 30 test -d "$EULER/site/.git" || { cat "$WORK/agent.log" >&2; fail "agent run checks out every project"; }
ok "agent run checks out every project"
wait_for 20 bash -c "SPACEHUB_HOME='$WORK/home-ada' hub agent list | grep -q e2e" || fail "the running agent shows where it runs"
ok "the running agent shows where it runs"
echo "from euler" >"$EULER/site/euler.txt"
wait_for 30 bash -c "cd '$A' && SPACEHUB_HOME='$WORK/home-ada' hub project sync >/dev/null 2>&1; test -f '$A/euler.txt'" || { cat "$WORK/agent.log" >&2; fail "the agent's change reaches the team"; }
same "the agent pushes under its own name" "$(git -C "$A" log -1 --format=%an -- euler.txt)" "euler"

echo "settings"
check "owners change the hub's settings" as ada hub settings --description "Acme's projects" --join invite
expect_fail "members cannot" "permission denied\|owner" as bo hub settings --name Other

echo "the app"
COOKIE="spacehub_session=$(as ada hub auth token)"
has "the hub page is the app" '<div id="root">' curl -sf "$WEB/"
has "a project page is the app" '<div id="root">' curl -sf "$WEB/site"
has "/-/api/me names who is signed in" '"name":"ada"' curl -sf -H "cookie: $COOKIE" "$WEB/-/api/me"
VIEW="$WEB/-/api/view"
has "the hub's view is the team's" '"level":"hub"' curl -sf "$VIEW"
has "and names it" '"name":"Acme"' curl -sf "$VIEW"
has "a project's view lists the team by name" '"people":["ada","bo"]' curl -sf "$VIEW?project=site"
check "the app starts the hub's chat" curl -sf -X POST -H "cookie: $COOKIE" -H "origin: $WEB" -H 'content-type: application/json' -d '{"project":""}' "$WEB/-/api/start-chat"
has "it lives in the project chat" "chat" as ada hub project list
check "owners save the settings from the app" curl -sf -X POST -H "cookie: $COOKIE" -H "origin: $WEB" -H 'content-type: application/json' -d '{"name":"Acme Labs","description":"","join":""}' "$WEB/-/api/hub-settings"
has "the new name shows" '"name":"Acme Labs"' curl -sf "$VIEW"
has "the guide is the module's page" "Get started" curl -sf "$HTTP/v1/database/$SPACEHUB_DB/route/ui?p=-/guide"

echo
echo "all $PASS checks passed"
