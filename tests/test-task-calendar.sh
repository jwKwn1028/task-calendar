#!/usr/bin/env bash
set -euo pipefail

ROOT="$(dirname "$(dirname "$(readlink -f "$0")")")"
APP="$ROOT/task-calendar"
TEST_TMP="$(mktemp -d)"
MOCK_BIN="$TEST_TMP/bin"
LOG="$TEST_TMP/task-calls"
ARGV_LOG="$TEST_TMP/task-argv.jsonl"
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
#!/usr/bin/env python3
import json
import os
import sys

args = sys.argv[1:]
with open(os.environ["TASK_CALENDAR_TEST_ARGV"], "a", encoding="utf-8") as stream:
    stream.write(json.dumps(args) + "\n")
with open(os.environ["TASK_CALENDAR_TEST_LOG"], "a", encoding="utf-8") as stream:
    stream.write(" ".join(args) + "\n")
if "export" in args:
    with open(os.environ["TASK_CALENDAR_TEST_JSON"], encoding="utf-8") as stream:
        sys.stdout.write(stream.read())
EOF
chmod +x "$MOCK_BIN/task"

# The series is a weekly template whose first occurrence (2 September, 10:00
# in Seoul) Taskwarrior has created -- mask "-" -- and which ends on the 16th.
# That occurrence still carries the template's stale scheduled, as real ones do.
cat >"$TASKS" <<'EOF'
[
  {"uuid":"11111111-1111-4111-8111-111111111111","description":"seminar",
   "status":"pending","scheduled":"20260901T033000Z","due":"20260901T044500Z"},
  {"uuid":"22222222-2222-4222-8222-222222222222","description":"undated thing",
   "status":"pending","urgency":3.2},
  {"uuid":"33333333-3333-4333-8333-333333333333","description":"team sync",
   "status":"recurring","recur":"weekly","due":"20260902T010000Z",
   "until":"20260916T010000Z","mask":"-","rtype":"periodic"},
  {"uuid":"44444444-4444-4444-8444-444444444444","description":"team sync",
   "status":"pending","recur":"weekly","due":"20260902T010000Z",
   "until":"20260916T010000Z","scheduled":"20260801T000000Z",
   "parent":"33333333-3333-4333-8333-333333333333","imask":0}
]
EOF
SERIES=33333333-3333-4333-8333-333333333333
OCCURRENCE=44444444-4444-4444-8444-444444444444
SERIES_FILTER="( uuid:$SERIES or ( parent:$SERIES and ( status:pending or status:waiting ) ) )"
# Every write pins these; recurrence.confirmation=no is what keeps a drag on
# one occurrence from rewriting all of its siblings.
RW=(rc.verbose=nothing rc.hooks=0 rc.gc=0 rc.uda.remind.type=string rc.confirmation=off
    rc.recurrence.confirmation=no rc.bulk=0)

# --- reporting -------------------------------------------------------------
# TAP, as `node --test` emits.  A section is one test: assertions are fail-fast,
# so reaching the next section means every assertion in the last one passed.
TESTS_RUN=0
SECTION=""

# Close the section that passed, then name the next.
section() {
    if [ -n "$SECTION" ]; then printf 'ok %d - %s\n' "$TESTS_RUN" "$SECTION"; fi
    TESTS_RUN=$((TESTS_RUN + 1))
    SECTION=$1
}

# A section that could not run, rather than an empty pass.
skip() { SECTION="$SECTION # SKIP $1"; }

finish() {
    if [ -n "$SECTION" ]; then printf 'ok %d - %s\n' "$TESTS_RUN" "$SECTION"; fi
    printf '1..%d\n' "$TESTS_RUN"
    printf '# task-calendar edits taskwarrior only through validated, authorised calls\n'
}

# TAP to stdout for a harness; the recorded argv to stderr for a human.
fail() {
    if [ "$TESTS_RUN" -eq 0 ]; then TESTS_RUN=1; fi
    printf 'not ok %d - %s\n' "$TESTS_RUN" "${SECTION:-startup}"
    printf '# %s\n' "$1"
    printf 'Bail out! %s\n' "$1"
    if [ -s "$LOG" ]; then
        printf 'task calls recorded before the failure:\n' >&2
        cat "$LOG" >&2
    fi
    exit 1
}

expect_match() { grep -Fq -- "$1" "$LOG" || fail "$2"; }
expect_no_match() { grep -Fq -- "$1" "$LOG" && fail "$2"; return 0; }
expect_argv() {
    local message=$1
    shift
    python3 - "$ARGV_LOG" "$@" <<'PY' || fail "$message"
import json
import sys

path, *expected = sys.argv[1:]
with open(path, encoding="utf-8") as stream:
    calls = [json.loads(line) for line in stream]
if expected not in calls:
    print(f"missing exact argv: {expected!r}", file=sys.stderr)
    raise SystemExit(1)
PY
}
reset() { : >"$LOG"; : >"$ARGV_LOG"; }
# $1 is a "<code> <body>" string from call/authed.
body_has() { printf '%s' "$1" | grep -Fq -- "$2"; }
# $1 a "<code> <body>" string, $2 a Python expression over the parsed body
# (`data`, plus `named(description)` for its drawn tasks), $3 the failure.
json_ok() {
    printf '%s' "${1#* }" | python3 -c "
import json, sys
data = json.load(sys.stdin)
named = lambda text: [t for t in data['tasks'] if t['description'] == text]
sys.exit(0 if ($2) else 1)" || fail "$3"
}

: >"$LOG"
: >"$ARGV_LOG"
env PATH="$MOCK_BIN:/usr/bin:/bin" TZ=Asia/Seoul \
    TASK_CALENDAR_TEST_LOG="$LOG" TASK_CALENDAR_TEST_ARGV="$ARGV_LOG" \
    TASK_CALENDAR_TEST_JSON="$TASKS" \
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

# ---------------------------------------------------------------------------
section 'the served page carries a token and an accessible shell'
PAGE=$(curl -sS "$BASE/")
TOKEN=$(printf '%s' "$PAGE" | sed -n 's/.*data-token="\([^"]*\)".*/\1/p')
[ -n "$TOKEN" ] || fail 'the served page carried no token'
printf '%s' "$PAGE" | grep -Fq '<dialog id="panel"' ||
    fail 'the editor is not a native modal dialog'
printf '%s' "$PAGE" | grep -Fq 'id="new"' || fail 'there is no keyboard-reachable new-task control'
printf '%s' "$PAGE" | grep -Fq 'aria-live="polite"' || fail 'status changes are not announced'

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

# ---------------------------------------------------------------------------
section 'the listener is loopback-only'
if command -v ss >/dev/null 2>&1; then
    bound=$(ss -ltn "sport = :$PORT" | tail -n +2 | awk '{print $4}')
    case "$bound" in
        127.0.0.1:*) ;;
        *) fail "the listener is bound to '$bound', not 127.0.0.1" ;;
    esac
else
    skip 'ss is not installed'
fi

# ---------------------------------------------------------------------------
section 'the token gate'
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
[ "$(code "$(call POST "/api/task/11111111-1111-4111-8111-111111111111" '{"priority":"H"}' \
    -H "X-Task-Calendar-Token: $TOKEN" -H "Origin: https://127.0.0.1:$PORT")")" = 403 ] ||
    fail 'an origin with the right host but wrong scheme was accepted'
[ "$(code "$(call GET /api/tasks '' -H "X-Task-Calendar-Token: $TOKEN" \
    -H 'Host: evil.example')")" = 403 ] ||
    fail 'a foreign Host header was accepted'
[ -s "$LOG" ] && fail 'a refused request still reached the task CLI'

# ---------------------------------------------------------------------------
section 'reads'
reset
out=$(authed GET /api/tasks)
[ "$(code "$out")" = 200 ] || fail "an authorised GET returned $(code "$out")"
printf '%s' "$out" | grep -Fq 'seminar' || fail 'the dated task was not returned'
printf '%s' "$out" | grep -Fq 'undated thing' || fail 'the backlog task was not returned'
printf '%s' "$out" | grep -Fq '"backlogTotal"' || fail 'the backlog total was not returned'
expect_match 'rc.gc=0' 'a read did not pin rc.gc=0'
expect_match 'rc.hooks=0' 'a read did not pin rc.hooks=0'
expect_match 'status:pending and scheduled.none: and due.none:' \
    'the export did not retain a filtered undated backlog branch'
out=$(call GET /api/tasks '' -H "X-Task-Calendar-Token: $TOKEN" \
      -H "Origin: http://127.0.0.1:$PORT")
[ "$(code "$out")" = 200 ] || fail 'the exact same origin was refused'

# ---------------------------------------------------------------------------
section 'the read window'
# TZ is pinned above, so the fixture's 20260901T033000Z is 2026-09-01 12:30
# local: it falls in the first week of September and in no other week.
reset
out=$(authed GET '/api/tasks?from=2026-09-01&to=2026-09-07')
[ "$(code "$out")" = 200 ] || fail "a windowed read returned $(code "$out")"
body_has "$out" 'seminar' || fail 'an in-window task was dropped'
expect_match 'scheduled.before:2026-09-08' 'the upper window bound did not reach Taskwarrior'
expect_match 'due.before:2026-09-08' 'the due upper bound did not reach Taskwarrior'
expect_match 'scheduled.after:2026-08-31' 'the lower window bound did not reach Taskwarrior'
expect_no_match 'status.not:deleted export' 'a windowed read still exported the whole database'

out=$(authed GET '/api/tasks?from=2026-10-01&to=2026-10-07')
if body_has "$out" 'seminar'; then fail 'an out-of-window task was returned'; fi
body_has "$out" 'undated thing' ||
    fail 'the backlog carries no date and must survive any window'

# ---------------------------------------------------------------------------
section 'series'
# Templates are fetched whatever the window, since a series' first due can lie
# in any week before the one on screen.
expect_match 'or status:recurring )' 'the export did not fetch recurring templates'

out=$(authed GET '/api/tasks?from=2026-09-01&to=2026-09-07')
json_ok "$out" "[t['uuid'] for t in named('team sync')] == ['$OCCURRENCE']" \
    'the template was drawn as a task, or the created occurrence was not drawn'
json_ok "$out" "named('team sync')[0]['scheduled'] is None" \
    "an occurrence was placed by the stale scheduled it inherited"
json_ok "$out" "named('team sync')[0]['series'] == '$SERIES'" \
    'an occurrence did not name its series'
json_ok "$out" "[s['uuid'] for s in data['series']] == ['$SERIES']" \
    'the series itself was not returned'
json_ok "$out" "data['series'][0]['recur'] == 'weekly'" 'the period was not returned'

# The 9th is the next occurrence and the 16th the last, as until is inclusive.
out=$(authed GET '/api/tasks?from=2026-09-14&to=2026-09-20')
json_ok "$out" "[(t['due'], t['virtual'], t['uuid']) for t in named('team sync')] == \
[('2026-09-16T10:00:00+09:00', True, '$SERIES')]" \
    'a coming occurrence was not projected from its series'
out=$(authed GET '/api/tasks?from=2026-09-21&to=2026-09-27')
json_ok "$out" "named('team sync') == []" 'an occurrence was projected past until'

for bad in 'from=nonsense&to=2026-10-07' 'from=2026-10-01' 'to=2026-10-07' \
           'from=&to=' 'from=2026-10-01&from=2026-10-02&to=2026-10-07' \
           'from=2026-10-01&to=2026-10-07&extra=yes' \
           'from=2026-02-30&to=2026-03-01' 'from=2026-10-08&to=2026-10-01'; do
    [ "$(code "$(authed GET "/api/tasks?$bad")")" = 400 ] ||
        fail "a malformed window ($bad) was accepted"
done

# ---------------------------------------------------------------------------
section 'a drag: move scheduled, carry due'
reset
out=$(authed POST "/api/task/11111111-1111-4111-8111-111111111111" \
      '{"scheduled":"2026-09-02T09:15:00","due":"2026-09-02T10:30:00"}')
[ "$(code "$out")" = 200 ] || fail "a drag returned $(code "$out")"
expect_match '11111111-1111-4111-8111-111111111111 modify scheduled:2026-09-02T09:15:00 due:2026-09-02T10:30:00' \
    'a drag did not emit the expected modify'
expect_match 'rc.confirmation=off' 'a mutation did not pin rc.confirmation=off'

# ---------------------------------------------------------------------------
section 'a resize touches due only'
reset
authed POST "/api/task/11111111-1111-4111-8111-111111111111" \
    '{"due":"2026-09-01T16:00:00"}' >/dev/null
expect_match 'modify due:2026-09-01T16:00:00' 'a resize did not emit a due change'
expect_no_match 'scheduled:' 'a resize also rewrote scheduled'

# ---------------------------------------------------------------------------
section 'clearing a field'
reset
authed POST "/api/task/11111111-1111-4111-8111-111111111111" '{"scheduled":""}' >/dev/null
expect_match 'modify scheduled:' 'an empty value did not clear the field'

# ---------------------------------------------------------------------------
section 'a write carries the window, without disturbing the path'
reset
out=$(authed POST \
      "/api/task/11111111-1111-4111-8111-111111111111?from=2026-09-01&to=2026-09-07" \
      '{"priority":"H"}')
[ "$(code "$out")" = 200 ] || fail "a windowed write returned $(code "$out")"
expect_match '11111111-1111-4111-8111-111111111111 modify priority:H' \
    'a windowed write did not emit the expected modify'
if body_has "$out" '"error"'; then fail 'a windowed write reported an error'; fi

# ---------------------------------------------------------------------------
section 'complete and delete'
reset
authed POST "/api/task/11111111-1111-4111-8111-111111111111/done" >/dev/null
expect_match '11111111-1111-4111-8111-111111111111 done' 'complete did not emit done'
reset
authed POST "/api/task/11111111-1111-4111-8111-111111111111/delete" >/dev/null
expect_match '11111111-1111-4111-8111-111111111111 delete' 'delete did not emit delete'

# ---------------------------------------------------------------------------
section 'recurring writes'
reset
out=$(authed POST /api/tasks '{"description":"team sync","scheduled":"",
      "due":"2026-09-07T10:00:00","recur":"weekly","until":"2026-12-31T00:00:00"}')
[ "$(code "$out")" = 200 ] || fail "a recurring create returned $(code "$out")"
expect_argv 'a recurring create did not emit the expected add' \
    "${RW[@]}" add scheduled: due:2026-09-07T10:00:00 until:2026-12-31T00:00:00 \
    recur:weekly -- 'team sync'

# A drag on an occurrence is a plain modify, and stays one occurrence wide.
reset
authed POST "/api/task/$OCCURRENCE" '{"due":"2026-09-02T11:00:00"}' >/dev/null
expect_argv 'a drag on an occurrence was not pinned to that occurrence' \
    "${RW[@]}" "$OCCURRENCE" modify due:2026-09-02T11:00:00

# A series edit names its template and pending occurrences; a new first due
# moves the template alone.
reset
out=$(authed POST "/api/task/$SERIES/series" \
      '{"project":"work","recur":"2w","due":"2026-09-02T11:00:00"}')
[ "$(code "$out")" = 200 ] || fail "a series edit returned $(code "$out")"
expect_argv 'a series edit did not reach the template and its pending occurrences' \
    "${RW[@]}" "$SERIES_FILTER" modify recur:2w project:work
expect_argv 'a new first due did not move the template alone' \
    "${RW[@]}" "$SERIES" modify due:2026-09-02T11:00:00
[ "$(grep -c '"modify"' "$ARGV_LOG")" = 2 ] || fail 'a series edit made extra writes'

reset
authed POST "/api/task/$SERIES/series" '{"description":"stand-up"}' >/dev/null
expect_argv 'a renamed series did not carry its description literally' \
    "${RW[@]}" "$SERIES_FILTER" modify -- stand-up
expect_no_match "$SERIES modify due:" 'a series edit without a due moved the template'

reset
out=$(authed POST "/api/task/$SERIES/delete-series")
[ "$(code "$out")" = 200 ] || fail "a series delete returned $(code "$out")"
expect_argv 'a series delete did not spare completed occurrences' \
    "${RW[@]}" "$SERIES_FILTER" delete

# ---------------------------------------------------------------------------
section 'create'
reset
out=$(authed POST /api/tasks \
      '{"description":"write up results","scheduled":"2026-09-03T13:00:00"}')
[ "$(code "$out")" = 200 ] || fail "a create returned $(code "$out")"
expect_match 'add scheduled:2026-09-03T13:00:00 -- write up results' \
    'a create did not emit the expected add'
expect_argv 'a description with spaces did not remain one argv element' \
    "${RW[@]}" add \
    scheduled:2026-09-03T13:00:00 -- 'write up results'

# Taskwarrior parses +tag and project: out of a bare description, so the text
# must arrive behind `--` intact.
reset
authed POST /api/tasks \
    '{"description":"read +urgent about project:physics; ok"}' >/dev/null
expect_match '-- read +urgent about project:physics; ok' \
    'a description with task syntax was not passed literally'
expect_argv 'task syntax in a description crossed an argv boundary' \
    "${RW[@]}" add -- \
    'read +urgent about project:physics; ok'

# The panel offers a textarea, so a newline is ordinary input. Deleting it
# outright would glue the words on either side of it together.
reset
authed POST /api/tasks '{"description":"buy milk\nand eggs"}' >/dev/null
expect_match '-- buy milk and eggs' \
    'a newline in a description was not collapsed to a space'
expect_argv 'a normalized multiline description was split into several args' \
    "${RW[@]}" add -- \
    'buy milk and eggs'

# ---------------------------------------------------------------------------
section 'refusals never reach an argv'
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
[ "$(code "$(authed POST "/api/task/11111111-1111-4111-8111-111111111111" \
    '{"project":false}')")" = 400 ] ||
    fail 'JSON false silently cleared a text field'
[ "$(code "$(authed POST "/api/task/11111111-1111-4111-8111-111111111111" \
    '{"priority":"H","typo":"ignored"}')")" = 400 ] ||
    fail 'an unknown mutation field was silently ignored'
[ "$(code "$(authed POST "/api/task/11111111-1111-4111-8111-111111111111" \
    '{"priority":NaN}')")" = 400 ] ||
    fail 'a non-finite JSON number was accepted'
[ "$(code "$(call POST "/api/task/11111111-1111-4111-8111-111111111111" '' \
    -H "X-Task-Calendar-Token: $TOKEN" -H 'Content-Type: text/plain' \
    --data-binary '{"priority":"H"}')")" = 400 ] ||
    fail 'a non-JSON request body was accepted'
[ "$(code "$(authed POST /api/tasks '{"scheduled":"2026-09-03T13:00:00"}')")" = 400 ] ||
    fail 'a create without a description was not refused'
[ "$(code "$(authed POST "/api/task/11111111-1111-4111-8111-111111111111/done" \
    '{"unexpected":true}')")" = 400 ] ||
    fail 'a body on a bodyless action was ignored'
[ "$(code "$(authed POST "/api/task/11111111-1111-4111-8111-111111111111/start")")" = 404 ] ||
    fail 'the undocumented start action is still exposed'
for bad in '{"description":"x","recur":"weekly"}' \
           '{"description":"x","recur":"weekly","due":""}' \
           '{"description":"x","recur":"weekly","due":"2026-09-07T10:00:00","scheduled":"2026-09-07T09:00:00"}' \
           '{"description":"x","recur":"hourly","due":"2026-09-07T10:00:00"}' \
           '{"description":"x","recur":"0d","due":"2026-09-07T10:00:00"}' \
           '{"description":"x","recur":"2w; rm -rf ~","due":"2026-09-07T10:00:00"}' \
           '{"description":"x","recur":"weekly","due":"2026-09-07T10:00:00","until":"never"}'; do
    [ "$(code "$(authed POST /api/tasks "$bad")")" = 400 ] ||
        fail "a bad recurring create was accepted: $bad"
done
for bad in '{}' '{"scheduled":"2026-09-07T09:00:00"}' '{"recur":""}' '{"due":""}' \
           '{"due":"next week"}' '{"recur":"weekly","typo":1}'; do
    [ "$(code "$(authed POST "/api/task/$SERIES/series" "$bad")")" = 400 ] ||
        fail "a bad series edit was accepted: $bad"
done
[ "$(code "$(authed POST "/api/task/$SERIES/delete-series" '{"all":true}')")" = 400 ] ||
    fail 'a body on a series delete was ignored'
[ "$(code "$(authed POST "/api/task/not-a-uuid/series" '{"project":"x"}')")" = 400 ] ||
    fail 'a series edit with a bogus uuid was not refused'

python3 - "$PORT" "$TOKEN" <<'PY' || fail 'a negative Content-Length was not refused immediately'
import socket
import sys

port = int(sys.argv[1])
token = sys.argv[2]
request = (
    "POST /api/task/11111111-1111-4111-8111-111111111111 HTTP/1.1\r\n"
    f"Host: 127.0.0.1:{port}\r\n"
    f"X-Task-Calendar-Token: {token}\r\n"
    "Content-Type: application/json\r\n"
    "Content-Length: -1\r\n\r\n"
).encode()
with socket.create_connection(("127.0.0.1", port), timeout=2) as connection:
    connection.sendall(request)
    response = connection.recv(4096)
if b" 400 " not in response.split(b"\r\n", 1)[0]:
    raise SystemExit(f"unexpected response: {response[:100]!r}")
PY
[ -s "$LOG" ] && fail 'a refused value still reached the task CLI'

# ---------------------------------------------------------------------------
section 'Taskwarrior failures stay structured'
cp "$TASKS" "$TEST_TMP/tasks.good.json"
printf 'not json\n' >"$TASKS"
out=$(authed GET /api/tasks)
[ "$(code "$out")" = 502 ] || fail "malformed task output returned $(code "$out"), not 502"
body_has "$out" 'invalid JSON' || fail 'malformed task output had no useful error'
reset
out=$(authed POST /api/tasks '{"description":"saved despite refresh failure"}')
[ "$(code "$out")" = 200 ] || fail 'a committed create was reported as a failed write'
body_has "$out" '"saved": true' || fail 'a committed create was not acknowledged'
body_has "$out" '"refreshError"' || fail 'the failed refresh was not reported'
expect_argv 'a create was lost when its following export failed' \
    "${RW[@]}" add -- 'saved despite refresh failure'
[ "$(grep -c '"add"' "$ARGV_LOG")" = 1 ] || fail 'a failed refresh repeated the create'
cp "$TEST_TMP/tasks.good.json" "$TASKS"
out=$(authed GET /api/tasks)
[ "$(code "$out")" = 200 ] || fail 'the server did not recover after malformed task output'

# ---------------------------------------------------------------------------
section 'asset serving is a whitelist, not a filesystem'
[ "$(code "$(call GET /assets/app.js '')")" = 200 ] || fail 'app.js was not served'
[ "$(code "$(call GET /assets/style.css '')")" = 200 ] || fail 'style.css was not served'
[ "$(code "$(call GET /assets/../task-calendar '' --path-as-is)")" = 404 ] ||
    fail 'a traversal outside web/ was served'
[ "$(code "$(call GET /assets/../../.taskrc '' --path-as-is)")" = 404 ] ||
    fail 'a traversal reaching the home directory was served'

finish
