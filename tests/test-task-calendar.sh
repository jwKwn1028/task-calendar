#!/usr/bin/env bash
set -euo pipefail

ROOT="$(dirname "$(dirname "$(readlink -f "$0")")")"
APP="$ROOT/task-calendar"
TEST_TMP="$(mktemp -d)"
MOCK_BIN="$TEST_TMP/bin"
LOG="$TEST_TMP/task-calls"
TASKS="$TEST_TMP/tasks.json"
SERVER_PID=""

cleanup() {
    [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null
    rm -rf -- "$TEST_TMP"
}
trap cleanup EXIT HUP INT TERM
mkdir -p "$MOCK_BIN"

# The mock answers `export` from the fixture and records every argv it is
# handed, so the assertions below are about the exact command that would run.
cat >"$MOCK_BIN/task" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$TASK_CALENDAR_TEST_LOG"
for arg in "$@"; do
    [ "$arg" = export ] && { cat "$TASK_CALENDAR_TEST_JSON"; exit 0; }
done
exit 0
EOF
chmod +x "$MOCK_BIN/task"

cat >"$TASKS" <<'EOF'
[
  {"uuid":"11111111-1111-4111-8111-111111111111","description":"seminar",
   "status":"pending","scheduled":"20260901T033000Z","due":"20260901T044500Z"},
  {"uuid":"22222222-2222-4222-8222-222222222222","description":"undated thing",
   "status":"pending","urgency":3.2}
]
EOF

fail() { printf 'FAIL: %s\n' "$1" >&2; [ -s "$LOG" ] && cat "$LOG" >&2; exit 1; }
expect_match() { grep -Fq -- "$1" "$LOG" || fail "$2"; }
expect_no_match() { grep -Fq -- "$1" "$LOG" && fail "$2"; return 0; }
reset() { : >"$LOG"; }
# $1 is a "<code> <body>" string from call/authed.
body_has() { printf '%s' "$1" | grep -Fq -- "$2"; }

: >"$LOG"
env PATH="$MOCK_BIN:/usr/bin:/bin" TZ=Asia/Seoul \
    TASK_CALENDAR_TEST_LOG="$LOG" TASK_CALENDAR_TEST_JSON="$TASKS" \
    python3 "$APP" --port 0 --no-open >"$TEST_TMP/server.out" 2>&1 &
SERVER_PID=$!

PORT=""
for _ in $(seq 1 50); do
    PORT=$(sed -n 's#.*http://127\.0\.0\.1:\([0-9]*\)/.*#\1#p' "$TEST_TMP/server.out")
    [ -n "$PORT" ] && break
    sleep 0.1
done
[ -n "$PORT" ] || fail "the server never announced a port: $(cat "$TEST_TMP/server.out")"
BASE="http://127.0.0.1:$PORT"

TOKEN=$(curl -sS "$BASE/" | sed -n 's/.*data-token="\([^"]*\)".*/\1/p')
[ -n "$TOKEN" ] || fail 'the served page carried no token'

# $1 method, $2 path, $3 body (may be empty), $4.. extra curl args.
# Echoes "<code> <body>".
call() {
    local method=$1 path=$2 body=$3
    shift 3
    local args=(-sS -o "$TEST_TMP/body" -w '%{http_code}' -X "$method" "$BASE$path")
    if [ -n "$body" ]; then
        args+=(-H 'Content-Type: application/json' -d "$body")
    fi
    printf '%s %s' "$(curl "${args[@]}" "$@")" "$(cat "$TEST_TMP/body")"
}
authed() {
    local method=$1 path=$2 body=${3:-}
    call "$method" "$path" "$body" -H "X-Task-Calendar-Token: $TOKEN"
}
# The body may be multi-line (an asset), so only the first line is the code.
code() { printf '%s' "$1" | head -1 | cut -d' ' -f1; }

# --- the listener is loopback-only ----------------------------------------
if command -v ss >/dev/null 2>&1; then
    bound=$(ss -ltn "sport = :$PORT" | tail -n +2 | awk '{print $4}')
    case "$bound" in
        127.0.0.1:*) ;;
        *) fail "the listener is bound to '$bound', not 127.0.0.1" ;;
    esac
fi

# --- the token gate -------------------------------------------------------
reset
[ "$(code "$(call GET /api/tasks '')")" = 403 ] ||
    fail 'an untokened GET was served'
[ "$(code "$(call POST "/api/task/11111111-1111-4111-8111-111111111111" '{"priority":"H"}')")" = 403 ] ||
    fail 'an untokened POST was accepted'
[ "$(code "$(call POST "/api/task/11111111-1111-4111-8111-111111111111" '{"priority":"H"}' \
    -H 'X-Task-Calendar-Token: wrong')")" = 403 ] ||
    fail 'a POST with the wrong token was accepted'
[ "$(code "$(call POST "/api/task/11111111-1111-4111-8111-111111111111" '{"priority":"H"}' \
    -H "X-Task-Calendar-Token: $TOKEN" -H 'Origin: https://evil.example')")" = 403 ] ||
    fail 'a cross-origin POST was accepted'
[ "$(code "$(call GET /api/tasks '' -H "X-Task-Calendar-Token: $TOKEN" \
    -H 'Host: evil.example')")" = 403 ] ||
    fail 'a foreign Host header was accepted'
[ -s "$LOG" ] && fail 'a refused request still reached the task CLI'

# --- reads ----------------------------------------------------------------
reset
out=$(authed GET /api/tasks)
[ "$(code "$out")" = 200 ] || fail "an authorised GET returned $(code "$out")"
printf '%s' "$out" | grep -Fq 'seminar' || fail 'the dated task was not returned'
printf '%s' "$out" | grep -Fq 'undated thing' || fail 'the backlog task was not returned'
expect_match 'rc.gc=0' 'a read did not pin rc.gc=0'
expect_match 'rc.hooks=0' 'a read did not pin rc.hooks=0'

# --- the read window --------------------------------------------------------
# TZ is pinned above, so the fixture's 20260901T033000Z is 2026-09-01 12:30
# local: it falls in the first week of September and in no other week.
reset
out=$(authed GET '/api/tasks?from=2026-09-01&to=2026-09-07')
[ "$(code "$out")" = 200 ] || fail "a windowed read returned $(code "$out")"
body_has "$out" 'seminar' || fail 'an in-window task was dropped'

out=$(authed GET '/api/tasks?from=2026-10-01&to=2026-10-07')
if body_has "$out" 'seminar'; then fail 'an out-of-window task was returned'; fi
body_has "$out" 'undated thing' ||
    fail 'the backlog carries no date and must survive any window'

for bad in 'from=nonsense&to=2026-10-07' 'from=2026-10-01' 'to=2026-10-07' \
           'from=2026-02-30&to=2026-03-01' 'from=2026-10-08&to=2026-10-01'; do
    [ "$(code "$(authed GET "/api/tasks?$bad")")" = 400 ] ||
        fail "a malformed window ($bad) was accepted"
done

# --- a drag: move scheduled, carry due -------------------------------------
reset
out=$(authed POST "/api/task/11111111-1111-4111-8111-111111111111" \
      '{"scheduled":"2026-09-02T09:15:00","due":"2026-09-02T10:30:00"}')
[ "$(code "$out")" = 200 ] || fail "a drag returned $(code "$out")"
expect_match '11111111-1111-4111-8111-111111111111 modify scheduled:2026-09-02T09:15:00 due:2026-09-02T10:30:00' \
    'a drag did not emit the expected modify'
expect_match 'rc.confirmation=off' 'a mutation did not pin rc.confirmation=off'

# --- a resize touches due only ---------------------------------------------
reset
authed POST "/api/task/11111111-1111-4111-8111-111111111111" \
    '{"due":"2026-09-01T16:00:00"}' >/dev/null
expect_match 'modify due:2026-09-01T16:00:00' 'a resize did not emit a due change'
expect_no_match 'scheduled:' 'a resize also rewrote scheduled'

# --- clearing a field ------------------------------------------------------
reset
authed POST "/api/task/11111111-1111-4111-8111-111111111111" '{"scheduled":""}' >/dev/null
expect_match 'modify scheduled:' 'an empty value did not clear the field'

# --- a write carries the window, without disturbing the path ---------------
reset
out=$(authed POST \
      "/api/task/11111111-1111-4111-8111-111111111111?from=2026-09-01&to=2026-09-07" \
      '{"priority":"H"}')
[ "$(code "$out")" = 200 ] || fail "a windowed write returned $(code "$out")"
expect_match '11111111-1111-4111-8111-111111111111 modify priority:H' \
    'a windowed write did not emit the expected modify'
if body_has "$out" '"error"'; then fail 'a windowed write reported an error'; fi

# --- complete and delete ---------------------------------------------------
reset
authed POST "/api/task/11111111-1111-4111-8111-111111111111/done" >/dev/null
expect_match '11111111-1111-4111-8111-111111111111 done' 'complete did not emit done'
reset
authed POST "/api/task/11111111-1111-4111-8111-111111111111/delete" >/dev/null
expect_match '11111111-1111-4111-8111-111111111111 delete' 'delete did not emit delete'

# --- create ----------------------------------------------------------------
reset
out=$(authed POST /api/tasks \
      '{"description":"write up results","scheduled":"2026-09-03T13:00:00"}')
[ "$(code "$out")" = 200 ] || fail "a create returned $(code "$out")"
expect_match 'add scheduled:2026-09-03T13:00:00 -- write up results' \
    'a create did not emit the expected add'

# Taskwarrior parses +tag and project: out of a bare description, so the text
# must arrive behind `--` intact.
reset
authed POST /api/tasks \
    '{"description":"read +urgent about project:physics; ok"}' >/dev/null
expect_match '-- read +urgent about project:physics; ok' \
    'a description with task syntax was not passed literally'

# The panel offers a textarea, so a newline is ordinary input. Deleting it
# outright would glue the words on either side of it together.
reset
authed POST /api/tasks '{"description":"buy milk\nand eggs"}' >/dev/null
expect_match '-- buy milk and eggs' \
    'a newline in a description was not collapsed to a space'

# --- refusals never reach an argv ------------------------------------------
reset
[ "$(code "$(authed POST "/api/task/not-a-uuid" '{"priority":"H"}')")" = 400 ] ||
    fail 'a bogus uuid was not refused'
[ "$(code "$(authed POST "/api/task/11111111-1111-4111-8111-111111111111" \
    '{"scheduled":"tomorrow at noon"}')")" = 400 ] ||
    fail 'a free-form datetime was not refused'
[ "$(code "$(authed POST "/api/task/11111111-1111-4111-8111-111111111111" \
    '{"scheduled":"2026-02-30T10:00:00"}')")" = 400 ] ||
    fail 'an impossible date was not refused'
[ "$(code "$(authed POST "/api/task/11111111-1111-4111-8111-111111111111" \
    '{"priority":"X"}')")" = 400 ] ||
    fail 'an unknown priority was not refused'
[ "$(code "$(authed POST "/api/task/11111111-1111-4111-8111-111111111111" \
    '{"project":"a b; rm -rf"}')")" = 400 ] ||
    fail 'a project name with shell syntax was not refused'
[ "$(code "$(authed POST "/api/task/11111111-1111-4111-8111-111111111111" \
    '{"tags":["ok","bad tag"]}')")" = 400 ] ||
    fail 'a tag containing a space was not refused'
[ "$(code "$(authed POST /api/tasks '{"scheduled":"2026-09-03T13:00:00"}')")" = 400 ] ||
    fail 'a create without a description was not refused'
[ -s "$LOG" ] && fail 'a refused value still reached the task CLI'

# --- asset serving is a whitelist, not a filesystem -------------------------
[ "$(code "$(call GET /assets/app.js '')")" = 200 ] || fail 'app.js was not served'
[ "$(code "$(call GET /assets/style.css '')")" = 200 ] || fail 'style.css was not served'
[ "$(code "$(call GET /assets/../task-calendar '' --path-as-is)")" = 404 ] ||
    fail 'a traversal outside web/ was served'
[ "$(code "$(call GET /assets/../../.taskrc '' --path-as-is)")" = 404 ] ||
    fail 'a traversal reaching the home directory was served'

printf 'PASS: task-calendar edits taskwarrior only through validated, authorised calls\n'
