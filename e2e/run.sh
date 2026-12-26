#!/usr/bin/env bash
#
# The end-to-end test: a real Worker, a real D1, the real built web client, and
# a browser driving them.
#
#     ./e2e/run.sh
#
# Nothing here is mocked except the mail provider, and that one is a real HTTP
# server the Worker really posts to — which is what lets the test read the
# sign-in code out of the message rather than be handed one.
#
# Everything it starts, it stops.

set -euo pipefail
cd "$(dirname "$0")/.."

BOLD=$(tput bold 2>/dev/null || true); OFF=$(tput sgr0 2>/dev/null || true)
say() { printf '\n%s%s%s\n' "$BOLD" "$1" "$OFF"; }

WORKER_PORT=8787
WEB_PORT=4173
pids=()
cleanup() {
  for pid in "${pids[@]:-}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap cleanup EXIT

# Two runs at once share these ports: the second one's steps then talk to
# the first one's servers and fail in ways that look like flakes. Say so
# and stop instead.
for port in "$WORKER_PORT" "$WEB_PORT"; do
  if curl -s --max-time 1 "http://127.0.0.1:$port/" >/dev/null 2>&1; then
    echo "Port $port is already in use — another end-to-end run (or a dev server) is up. Stop it and run again." >&2
    exit 2
  fi
done

# Wait for something to answer, and say so plainly when it never does.
#
# The loops here used to give up in silence. When the preview server did not
# start on CI, every one of the 24 steps failed with a timeout or a refused
# connection, and not one line of the output said which server was missing —
# the harness knew, and threw the answer away.
wait_for() {
  local name=$1 url=$2 tries=$3 log=$4
  for _ in $(seq 1 "$tries"); do
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then return 0; fi
    printf '.'
    sleep 1
  done
  echo
  echo "the $name never came up at $url after ${tries}s" >&2
  echo "--- $log ---" >&2
  tail -40 "$log" >&2 || true
  exit 1
}

say "1. Mail sink"
node e2e/mail-sink.mjs >/tmp/e2e-sink.log 2>&1 & pids+=($!)

say "2. Worker (real workerd, local D1)"
cd worker
[ -d node_modules ] || npm ci
# The schema has to exist before anything signs in. --local keeps it on disk
# under .wrangler, so this is the same database the dev server will open.
npx -y wrangler@4 d1 execute tiktokforwork --local --file schema.sql --yes >/tmp/e2e-d1.log 2>&1
npx -y wrangler@4 d1 execute tiktokforwork --local --file workflow-runtime.sql --yes >>/tmp/e2e-d1.log 2>&1
npx -y wrangler@4 d1 execute tiktokforwork --local --file workflow-revisions.sql --yes >>/tmp/e2e-d1.log 2>&1
# …and then the migrations, exactly the way the deploy applies them: statement
# by statement, tolerating "duplicate column name" as the already-applied
# signal. Without this the harness only ever built a database from schema.sql,
# which on a second run is a no-op for a table that already exists — so a
# column added by a migration was missing here and present in production, and
# the suite that exists to catch that could not see it.
while IFS= read -r stmt; do
  [ -z "$stmt" ] && continue
  if ! npx -y wrangler@4 d1 execute tiktokforwork --local --command "$stmt" --yes >>/tmp/e2e-d1.log 2>&1; then
    grep -qi "duplicate column name" /tmp/e2e-d1.log || {
      echo "migration failed: $stmt" >&2
      tail -20 /tmp/e2e-d1.log >&2
      exit 1
    }
  fi
done < <(grep -E '^(ALTER TABLE|CREATE |INSERT OR IGNORE INTO|UPDATE )' migrations.sql)
# --test-scheduled opens /__scheduled, so the spec can fire the cron the
# way Cloudflare does and watch a due routine arrive in the feed.
npx -y wrangler@4 dev --local --test-scheduled --port "$WORKER_PORT" \
  --var RESEND_API_KEY:re_e2e \
  --var RATE_LIMIT_SCALE:20 \
  --var RESEND_API_BASE:http://127.0.0.1:9099 \
  --var APP_WEB_URL:"http://127.0.0.1:$WEB_PORT" \
  --var AUDIT_MASTER_KEY:"$(head -c 32 /dev/urandom | base64)" \
  --var AUDIT_PSEUDONYM_KEY:"$(head -c 32 /dev/urandom | base64)" \
  --var SSO_SECRET_KEY:"$(head -c 32 /dev/urandom | base64)" \
  --var AUDIT_SIGNING_KEY:"$(node -e 'const c=require("crypto");process.stdout.write(c.generateKeyPairSync("ed25519").privateKey.export({type:"pkcs8",format:"der"}).toString("base64"))')" \
  >/tmp/e2e-worker.log 2>&1 & pids+=($!)
cd ..

printf 'waiting for the Worker'
wait_for "Worker" "http://127.0.0.1:$WORKER_PORT/health" 60 /tmp/e2e-worker.log
echo
curl -fsS "http://127.0.0.1:$WORKER_PORT/health" >/tmp/e2e-health.json
# Node rather than python: a Windows runner has node on its path for certain,
# and python3 under that name not always.
node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")), null, 2))' /tmp/e2e-health.json
# Parsed, not grepped: curl returns compact JSON and the pretty-print above is
# a different string. The first version of this check looked for `"email": true`
# in a body that says `"email":true`, and stopped a Worker that was fine.
node -e 'process.exit(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).email ? 0 : 1)' /tmp/e2e-health.json \
  || { echo "the Worker has no mail configured; the sign-in flow cannot run" >&2; exit 1; }

say "3. Web client, built against that Worker"
cd web-react
[ -d node_modules ] || npm ci
# The browser the spec drives. Some images ship one at a fixed path and set
# PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, in which case `install` is a no-op that
# would fail; everywhere else this is what makes a clean clone runnable at all.
if [ -n "${E2E_CHANNEL:-}" ]; then
  # A browser the machine already has, by channel (Edge on Windows): nothing to fetch.
  :
elif [ -n "${E2E_CHROMIUM:-}" ] || [ -x /opt/pw-browsers/chromium ]; then
  export E2E_CHROMIUM="${E2E_CHROMIUM:-/opt/pw-browsers/chromium}"
else
  npx playwright install --with-deps chromium >/tmp/e2e-browser.log 2>&1 \
    || npx playwright install chromium >>/tmp/e2e-browser.log 2>&1
fi
E2E_FIXTURES=1 VITE_API_HOST="127.0.0.1:$WORKER_PORT" npm run build >/tmp/e2e-build.log 2>&1
grep -q "127.0.0.1:$WORKER_PORT" dist/assets/*.js || { echo "the backend host did not make it into the build" >&2; exit 1; }
# --host 127.0.0.1, explicitly. Vite's default is `localhost`, which is a name
# and not an address: on a machine with IPv6 it can resolve to ::1, and the
# preview server then listens there and nowhere else — while the spec, the
# Worker's APP_WEB_URL and the mail sink all speak 127.0.0.1. That is exactly
# what happened the first time this ran on a CI runner, and nothing in this
# container reproduces it, because IPv6 is switched off here.
E2E_FIXTURES=1 npx vite preview --host 127.0.0.1 --port "$WEB_PORT" --strictPort >/tmp/e2e-preview.log 2>&1 & pids+=($!)
cd ..
printf 'waiting for the web client'
wait_for "web client" "http://127.0.0.1:$WEB_PORT/" 30 /tmp/e2e-preview.log
echo

say "4. Clear the rate-limit window"
# The credential routes are rate limited per caller, which is right, and this
# runs them several times from one address several times a day. Resetting the
# local window is the harness getting out of its own way — production is
# untouched, and a 429 during the run would look like a broken sign-in.
(cd worker && npx -y wrangler@4 d1 execute tiktokforwork --local \
  --command "DELETE FROM rate_limits" --yes >/tmp/e2e-ratelimit.log 2>&1) || true

say "5. Drive it"
# E2E_SPEC picks another driver against the same stack — the design audit
# (e2e/design-audit.mjs) photographs every screen at five widths.
node "${E2E_SPEC:-e2e/spec.mjs}"
