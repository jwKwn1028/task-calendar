"""Loopback Taskwarrior week-calendar server.

The executable entry point lives in ``task-calendar``.  Keeping the
implementation in an importable module lets the validation, filtering, and
HTTP boundary be tested with the Python standard library.
"""

from __future__ import annotations

import argparse
import calendar
import hmac
import json
import math
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import webbrowser
from datetime import date, datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse


WEB = Path(__file__).resolve().parent / "web"
ASSETS = {
    "app.js": "text/javascript; charset=utf-8",
    "style.css": "text/css; charset=utf-8",
}

# Resolved once: PATH will not change under a running process, and run_task
# would otherwise pay for a lookup on every call.
TASK_BIN = shutil.which("task")

# Programmatic invocation: no decoration, no hooks, and no GC -- GC renumbers
# ids while the UI holds uuids.
# Define remind so Taskwarrior treats it as a field without a user UDA.
TASK_RO = ["rc.verbose=nothing", "rc.hooks=0", "rc.gc=0", "rc.uda.remind.type=string"]
# A write reaches exactly the tasks it names.  Left to a taskrc, a `yes` for
# recurrence.confirmation would copy one occurrence's new due onto every one
# of its siblings; series edits name their tasks through a filter instead,
# which is the one place more than one task is touched and bulk matters.
TASK_RW = [
    *TASK_RO,
    "rc.confirmation=off",
    "rc.recurrence.confirmation=no",
    "rc.bulk=0",
]

# Collection is filtered before export.  An RLock keeps each read-back on one
# consistent side of every write while still allowing run_task to guard an
# individual process when called on its own.
TASK_LOCK = threading.RLock()

UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.I,
)
STAMP_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
PROJECT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
TAG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$")
REMIND_RE = re.compile(r"^[0-9smhd.,: ]{0,64}$")
# Recurrence periods in Taskwarrior's own spelling.  To its recurrence code a
# number followed by m counts months and by q quarters, whatever the same
# letters mean elsewhere; y is a flat 365 days.
RECUR_RE = re.compile(
    r"^(?:daily|weekdays|weekly|biweekly|fortnight|monthly|bimonthly|quarterly"
    r"|semiannual|annual|yearly|biannual|biyearly|[1-9][0-9]{0,2}[dwmqy])$"
)
PRIORITIES = {"H", "M", "L", ""}
EDITABLE_FIELDS = {
    "description",
    "scheduled",
    "due",
    "until",
    "recur",
    "priority",
    "project",
    "remind",
    "tags",
}
MAX_TEXT = 512
MAX_BODY = 64 * 1024
MAX_BACKLOG = 100
# Projection bounds for one series in one reply.  The page's nine-day window
# never comes near the second, and a daily series half a century old stays
# inside the first.
MAX_STEPS = 100_000
MAX_OCCURRENCES = 400
DAY = 86400


class Refused(ValueError):
    """Input that must never reach an argv."""


class TaskError(RuntimeError):
    """A failure at the Taskwarrior process boundary."""


# --- validation: everything below runs before a value becomes an argv -------


def want_uuid(value):
    if not isinstance(value, str) or not UUID_RE.fullmatch(value):
        raise Refused("not a task uuid")
    return value.lower()


def want_stamp(value):
    if not isinstance(value, str) or not STAMP_RE.fullmatch(value):
        raise Refused("not a YYYY-MM-DDTHH:MM:SS local datetime")
    try:
        datetime.strptime(value, "%Y-%m-%dT%H:%M:%S")
    except ValueError:
        raise Refused("not a real datetime") from None
    return value


def want_date(value):
    if not isinstance(value, str) or not DATE_RE.fullmatch(value):
        raise Refused("not a YYYY-MM-DD date")
    try:
        return date.fromisoformat(value)
    except ValueError:
        raise Refused("not a real date") from None


def want_text(value):
    if not isinstance(value, str):
        raise Refused("not text")
    # Control characters would let one logical value span several task terms,
    # but the panel offers a textarea, so a newline is ordinary input rather
    # than an attack: it collapses to a space instead of being deleted, which
    # would glue the words on either side of it together.
    text = " ".join("".join(c if c.isprintable() else " " for c in value).split())
    if not text:
        raise Refused("empty text")
    if len(text) > MAX_TEXT:
        raise Refused(f"longer than {MAX_TEXT} characters")
    return text


def want_match(pattern, value, what):
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise Refused(f"not a {what}")
    return value


def want_clearable_text(body, field):
    value = body[field]
    if value is None or value == "":
        return ""
    if not isinstance(value, str):
        raise Refused(f"{field} must be text or null")
    return value


def want_window(query):
    """Return an inclusive (first, last) date pair, or None for no window."""
    try:
        params = parse_qs(query, keep_blank_values=True, max_num_fields=8)
    except ValueError:
        raise Refused("too many query parameters") from None
    unknown = set(params) - {"from", "to"}
    if unknown:
        raise Refused(f"unknown query parameter: {sorted(unknown)[0]}")
    first, last = params.get("from"), params.get("to")
    if first is None and last is None:
        return None
    if not first or not last or len(first) != 1 or len(last) != 1:
        raise Refused("from and to must each be given once")
    window = (want_date(first[0]), want_date(last[0]))
    if window[0] > window[1]:
        raise Refused("from is after to")
    return window


# --- the task CLI ----------------------------------------------------------


def run_task(args, *, write=False):
    if TASK_BIN is None:
        raise TaskError("task is not on PATH")
    argv = [TASK_BIN, *(TASK_RW if write else TASK_RO), *args]
    try:
        # stdin must be closed, not inherited: `task delete` still prompts when
        # it sees an open stdin, and would hang holding the launching terminal.
        with TASK_LOCK:
            done = subprocess.run(
                argv,
                capture_output=True,
                text=True,
                stdin=subprocess.DEVNULL,
                timeout=20,
                check=False,
            )
    except subprocess.TimeoutExpired:
        raise TaskError("task did not answer within 20s") from None
    except UnicodeError:
        raise TaskError("task returned text in an invalid encoding") from None
    except OSError as failure:
        raise TaskError(f"could not run task: {failure}") from None
    if done.returncode != 0:
        raise TaskError(done.stderr.strip() or f"task exited {done.returncode}")
    return done.stdout


def export_tasks(filters):
    raw = run_task([*filters, "export"])
    try:
        tasks = json.loads(raw or "[]")
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise TaskError("task export returned invalid JSON") from None
    if not isinstance(tasks, list) or any(not isinstance(task, dict) for task in tasks):
        raise TaskError("task export did not return a list of objects")
    return tasks


def dated_filters(window):
    """Taskwarrior filters that safely over-approximate the visible window."""
    if window is None:
        return ["status.not:deleted", "( scheduled.any: or due.any: )"]

    first, last = window
    # before/after are strict in Taskwarrior.  Adjacent midnights make the
    # requested calendar dates inclusive; the final exact check remains in
    # touches() so a broad CLI match can never put a wrong task on the page.
    lower = (first - timedelta(days=1)).isoformat()
    upper = (last + timedelta(days=1)).isoformat()
    overlap = (
        f"( ( scheduled.before:{upper} or due.before:{upper} ) and "
        f"( scheduled.after:{lower} or due.after:{lower} ) )"
    )
    return ["status.not:deleted", overlap]


def collection_filters(window):
    """One export: visible dated tasks, the undated backlog, and every series.

    A recurring template's due is its first occurrence, which can lie in any
    week at all, so templates are fetched whatever the window.  There are
    only ever a handful of them.
    """
    status_filter, dated = dated_filters(window)
    backlog = "( status:pending and scheduled.none: and due.none: )"
    return [status_filter, f"( {dated} or {backlog} or status:recurring )"]


def local(stamp):
    """Taskwarrior's UTC stamp -> aware local datetime, or None."""
    if not isinstance(stamp, str):
        return None
    try:
        naive = datetime.strptime(stamp, "%Y%m%dT%H%M%SZ")
    except ValueError:
        return None
    return naive.replace(tzinfo=timezone.utc).astimezone()


def midnight(when):
    return when is not None and (when.hour, when.minute, when.second) == (0, 0, 0)


def touches(scheduled, due, window):
    """Does a task drawn between these local datetimes fall in the window?"""
    first, last = window
    days = sorted(when.date() for when in (scheduled, due) if when is not None)
    return days[0] <= last and days[-1] >= first


def placement(task):
    """The local (scheduled, due) a task is drawn between.

    Taskwarrior advances due for each occurrence of a series but copies
    scheduled from the template unchanged, so an occurrence's scheduled names
    the first occurrence's day.  An occurrence is placed by due alone.
    """
    scheduled, due = local(task.get("scheduled")), local(task.get("due"))
    if task.get("parent") and task.get("recur") and due is not None:
        return None, due
    return scheduled, due


def series_of(task):
    """The template a recurring task belongs to: its parent, or itself."""
    if task.get("status") == "recurring":
        template = task.get("uuid")
    elif task.get("recur"):
        template = task.get("parent")
    else:
        return None
    if isinstance(template, str) and UUID_RE.fullmatch(template):
        return template.lower()
    return None


def shape(task, scheduled, due):
    anchor = scheduled or due
    tags = task.get("tags", [])
    until = local(task.get("until"))
    return {
        "uuid": task.get("uuid", ""),
        "description": task.get("description", ""),
        "project": task.get("project", ""),
        "tags": tags if isinstance(tags, list) else [],
        "priority": task.get("priority", ""),
        "status": task.get("status", "pending"),
        "urgency": task.get("urgency", 0),
        "remind": task.get("remind", ""),
        "scheduled": scheduled.isoformat() if scheduled else None,
        "due": due.isoformat() if due else None,
        "recur": task.get("recur", ""),
        "until": until.isoformat() if until else None,
        "series": series_of(task),
        "virtual": False,
        # The anchoring field is scheduled when present, otherwise due.  A
        # midnight anchor has no meaningful row, so it belongs in all-day.
        "allDay": midnight(anchor),
    }


# --- recurrence: where a series' next occurrences will fall ------------------
#
# A port of getNextRecurrence() from Taskwarrior's src/recur.cpp, restricted to
# the periods RECUR_RE admits.  Month and year steps work on the local wall
# clock and pull a day back until it exists -- and the pulled-back day sticks,
# so a series from 31 January goes on to the 28th of every later month.
# Every other step adds a fixed number of seconds, which is why a daily series
# drifts by an hour across a daylight-saving change there too.

NAMED_PERIODS = {
    "daily": ("seconds", DAY),
    "weekdays": ("weekdays", 1),
    "weekly": ("seconds", 7 * DAY),
    "biweekly": ("seconds", 14 * DAY),
    "fortnight": ("seconds", 14 * DAY),
    "monthly": ("months", 1),
    "bimonthly": ("months", 2),
    "quarterly": ("months", 3),
    "semiannual": ("months", 6),
    "annual": ("years", 1),
    "yearly": ("years", 1),
    "biannual": ("years", 2),
    "biyearly": ("years", 2),
}
UNIT_PERIODS = {
    "d": ("seconds", DAY),
    "w": ("seconds", 7 * DAY),
    "y": ("seconds", 365 * DAY),
    "m": ("months", 1),
    "q": ("months", 3),
}


def wall_clock(when, year, month, day):
    """The same local time of day on another date, as an aware datetime."""
    naive = datetime(year, month, day, when.hour, when.minute, when.second)
    return naive.astimezone()


def add_months(when, months):
    index = when.month - 1 + months
    year, month = when.year + index // 12, index % 12 + 1
    return wall_clock(when, year, month, min(when.day, calendar.monthrange(year, month)[1]))


def add_years(when, years):
    year, month, day = when.year + years, when.month, when.day
    if (month, day) == (2, 29):
        if years == 1:
            day = 28           # annual: an explicit step back to the 28th
        elif not calendar.isleap(year):
            month, day = 3, 1  # biannual: mktime rolls 29 February over
    return wall_clock(when, year, month, day)


def add_seconds(when, seconds):
    return (when + timedelta(seconds=seconds)).astimezone()


def next_weekday(when):
    # Friday skips to Monday, Saturday too, and Sunday is one day from Monday.
    days = {4: 3, 5: 2}.get(when.weekday(), 1)
    return add_seconds(when, days * DAY)


def stepper(period):
    """How Taskwarrior advances an occurrence, or None for a period this
    calendar does not follow."""
    if not isinstance(period, str) or not RECUR_RE.fullmatch(period):
        return None
    if period in NAMED_PERIODS:
        kind, size = NAMED_PERIODS[period]
    else:
        kind, unit = UNIT_PERIODS[period[-1]]
        size = unit * int(period[:-1])
    if kind == "weekdays":
        return next_weekday
    if kind == "months":
        return lambda when: add_months(when, size)
    if kind == "years":
        return lambda when: add_years(when, size)
    return lambda when: add_seconds(when, size)


def occurrences(template, window):
    """Local due datetimes of the occurrences Taskwarrior has not created yet.

    The template's mask holds one character for every occurrence already
    created, whatever became of it since, so projection starts after them: a
    completed or deleted occurrence never comes back as a projection.  until
    is inclusive, as in Taskwarrior.
    """
    step = stepper(template.get("recur"))
    when = local(template.get("due"))
    if step is None or when is None:
        return []
    until = local(template.get("until"))
    mask = template.get("mask")
    created = len(mask) if isinstance(mask, str) else 0
    first, last = window
    found = []
    for index in range(MAX_STEPS):
        if when.date() > last or (until is not None and when > until):
            break
        if index >= created and when.date() >= first:
            found.append(when)
            if len(found) >= MAX_OCCURRENCES:
                break
        when = step(when)
    return found


def projected(template, due):
    item = shape(template, None, due)
    # Not a task yet: Taskwarrior creates it on some later run with gc on,
    # as whatever the template then says.
    item.update(status="pending", urgency=0, virtual=True)
    return item


def urgency(task):
    try:
        value = float(task.get("urgency") or 0)
    except (TypeError, ValueError):
        return 0.0
    return value if math.isfinite(value) else 0.0


def collect(window=None):
    # Unlike the old all-tasks export, one combined expression bounds dated
    # records at Taskwarrior while retaining the pending undated backlog.
    with TASK_LOCK:
        source = export_tasks(collection_filters(window))

    dated = []
    backlog = []
    series = []
    for task in source:
        if task.get("status") == "recurring":
            # A template is not an occurrence.  Drawn as one, it would sit on
            # top of the real first occurrence, and a drag would silently
            # re-anchor the whole series.
            series.append(task)
            continue
        scheduled, due = placement(task)
        if scheduled or due:
            if window is None or touches(scheduled, due, window):
                dated.append(shape(task, scheduled, due))
        elif task.get("status") == "pending":
            backlog.append(shape(task, scheduled, due))
    # rc.gc=0 keeps Taskwarrior from creating occurrences on our reads, and
    # recurrence.limit keeps it to one ahead even with gc on, so the weeks
    # beyond would otherwise look free of every series.
    if window is not None:
        for template in series:
            dated.extend(projected(template, due) for due in occurrences(template, window))
    backlog.sort(key=urgency, reverse=True)
    backlog_total = len(backlog)
    return {
        "tasks": dated,
        "series": [shape(template, None, local(template.get("due"))) for template in series],
        "backlog": backlog[:MAX_BACKLOG],
        "backlogTotal": backlog_total,
        "backlogTruncated": backlog_total > MAX_BACKLOG,
        "now": datetime.now().astimezone().isoformat(),
    }


def field_args(body):
    """Only keys actually present are touched; an empty value clears a field."""
    unknown = set(body) - EDITABLE_FIELDS
    if unknown:
        raise Refused(f"unknown field: {sorted(unknown)[0]}")

    args = []
    for field in ("scheduled", "due", "until"):
        if field in body:
            value = body[field]
            if value is None or value == "":
                args.append(f"{field}:")
            else:
                args.append(f"{field}:{want_stamp(value)}")
    if "recur" in body:
        recur = want_clearable_text(body, "recur")
        if recur:
            # Taskwarrior repeats from due and copies scheduled onto every
            # occurrence unchanged; a series with one would stack them all on
            # its first day.
            if body.get("scheduled"):
                raise Refused("a recurring task cannot be scheduled: "
                              "Taskwarrior repeats due, not scheduled")
            if "due" in body and not body["due"]:
                raise Refused("a recurring task needs a due date to repeat from")
        args.append(
            "recur:"
            if not recur
            else f"recur:{want_match(RECUR_RE, recur, 'recurrence period')}"
        )
    if "priority" in body:
        priority = want_clearable_text(body, "priority")
        if priority not in PRIORITIES:
            raise Refused("priority is not H, M, L or empty")
        args.append(f"priority:{priority}")
    if "project" in body:
        project = want_clearable_text(body, "project")
        args.append(
            "project:"
            if not project
            else f"project:{want_match(PROJECT_RE, project, 'project name')}"
        )
    if "remind" in body:
        remind = want_clearable_text(body, "remind")
        args.append(
            "remind:"
            if not remind
            else f"remind:{want_match(REMIND_RE, remind, 'remind offset list')}"
        )
    if "tags" in body:
        tags = body["tags"]
        if tags is None:
            tags = []
        if not isinstance(tags, list) or len(tags) > 16:
            raise Refused("tags must be a list of at most 16")
        args.append("tags:" + ",".join(want_match(TAG_RE, tag, "tag") for tag in tags))
    # Description last and behind `--`, so Taskwarrior reads the rest of the
    # line as literal text instead of parsing +tag / project: out of it.
    if "description" in body:
        args += ["--", want_text(body["description"])]
    return args


def add_args(body):
    args = field_args(body)
    if "--" not in args:
        raise Refused("a new task needs a description")
    if body.get("recur") and not body.get("due"):
        raise Refused("a recurring task needs a due date to repeat from")
    return ["add", *args]


def series_filter(uuid):
    """A template and the occurrences still to come.

    Completed and deleted occurrences are history and stay out of it.  That is
    why a series is never changed through Taskwarrior's own propagation:
    with gc off the working set still lists occurrences completed since the
    last gc, and propagating a delete turns them into deleted ones.
    """
    return f"( uuid:{uuid} or ( parent:{uuid} and ( status:pending or status:waiting ) ) )"


def series_calls(uuid, body):
    """The writes that change a series, all validated before any runs.

    A new due moves the template alone.  Taskwarrior would copy one literal
    date onto every occurrence; on the template it re-times only the
    occurrences not created yet, and those already created stay individual
    tasks that are moved one by one.
    """
    body = dict(body)
    if "scheduled" in body:
        raise Refused("a series is placed by due; Taskwarrior does not repeat scheduled")
    if "recur" in body and not body["recur"]:
        raise Refused("a series needs a recurrence period")
    calls = []
    if "due" in body:
        start = body.pop("due")
        if not start:
            raise Refused("a series needs a due date to repeat from")
        calls.append([uuid, "modify", f"due:{want_stamp(start)}"])
    args = field_args(body)
    if args:
        calls.insert(0, [series_filter(uuid), "modify", *args])
    if not calls:
        raise Refused("nothing to change")
    return calls


def change_task(calls, window):
    """Write and read back without allowing another request between them."""
    with TASK_LOCK:
        for call in calls:
            run_task(call, write=True)
        try:
            return collect(window)
        except TaskError as failure:
            # A committed create must not be retried after a failed refresh.
            return {"saved": True, "refreshError": str(failure)}


# --- http ------------------------------------------------------------------


class CalendarServer(ThreadingHTTPServer):
    """Stay alive while a browser tab is connected, allowing time to reload."""

    close_grace = 1
    session_tick = 0.5

    def __init__(self, address, handler, *, stay_open=False):
        super().__init__(address, handler)
        self.stay_open = stay_open
        self.verbose = False
        self.sessions = 0
        self.active_requests = 0
        self.idle_since = None
        self.lifecycle_lock = threading.Lock()
        self.stopping = threading.Event()

    def session_opened(self):
        with self.lifecycle_lock:
            self.sessions += 1
            self.idle_since = None

    def session_closed(self):
        with self.lifecycle_lock:
            self.sessions -= 1
            if not self.sessions:
                self.idle_since = time.monotonic()

    def service_actions(self):
        with self.lifecycle_lock:
            expired = (not self.stay_open and not self.sessions
                       and not self.active_requests and self.idle_since is not None
                       and time.monotonic() - self.idle_since >= self.close_grace)
            if not expired or self.stopping.is_set():
                return
            self.stopping.set()
        # shutdown() must run outside the serve_forever thread.
        threading.Thread(target=self.shutdown, daemon=True).start()


class Handler(BaseHTTPRequestHandler):
    server_version = "task-calendar"
    sys_version = ""
    # Ordinary replies set Content-Length for HTTP/1.1 keep-alive. The browser
    # lifetime stream is delimited by explicitly closing its connection.
    protocol_version = "HTTP/1.1"
    # A client that announces a body and then stalls would otherwise hold a
    # thread for as long as it liked.
    timeout = 30
    token = ""
    hosts = ()
    allowed_origins = ()
    page = ""
    assets = {}

    def log_message(self, fmt, *args):
        if self.server.verbose:
            sys.stderr.write("task-calendar: %s\n" % (fmt % args))

    def reply(self, code, payload, ctype="application/json; charset=utf-8"):
        body = (
            json.dumps(payload).encode()
            if ctype.startswith("application/json")
            else payload.encode()
        )
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        # Nothing here should ever be embedded, cached or sniffed elsewhere.
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'self'; "
            "style-src 'self'; connect-src 'self'; form-action 'none'; "
            "frame-ancestors 'none'; base-uri 'none'",
        )
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        # A refusal usually happens before the request body has been read, and
        # leftover bytes in the socket would be parsed as the next request on a
        # kept-alive connection. send_header closes it for us.
        if code >= 400:
            self.send_header("Connection", "close")
        try:
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            # Navigation aborts obsolete reads.  Their Taskwarrior work may
            # already have finished, but the vanished client is not an error.
            return

    def valid_host(self):
        return (self.headers.get("Host") or "").strip() in self.hosts

    def guard(self):
        """Loopback binding alone does not stop a web page from posting here."""
        if not self.valid_host():
            self.reply(403, {"error": "unexpected Host header"})
            return False
        origin = self.headers.get("Origin")
        if origin is not None and origin.strip() not in self.allowed_origins:
            self.reply(403, {"error": "cross-origin request refused"})
            return False
        # A custom header cannot be set cross-origin without a preflight this
        # server never grants, so a token here is unreachable from another page.
        sent = self.headers.get("X-Task-Calendar-Token") or ""
        if not hmac.compare_digest(sent, self.token):
            self.reply(403, {"error": "bad or missing token"})
            return False
        return True

    @staticmethod
    def reject_json_constant(value):
        raise Refused(f"non-finite JSON number: {value}")

    def body(self):
        if self.headers.get("Transfer-Encoding") is not None:
            raise Refused("Transfer-Encoding is not supported")
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise Refused("bad Content-Length") from None
        if length < 0:
            raise Refused("negative Content-Length")
        if length > MAX_BODY:
            raise Refused("body too large")
        if length == 0:
            return {}
        content_type = (self.headers.get("Content-Type") or "").split(";", 1)[0]
        if content_type.strip().lower() != "application/json":
            raise Refused("Content-Type must be application/json")
        try:
            raw = self.rfile.read(length)
        except TimeoutError:
            raise Refused("request body timed out") from None
        if len(raw) != length:
            raise Refused("incomplete request body")
        try:
            parsed = json.loads(raw, parse_constant=self.reject_json_constant)
        except (json.JSONDecodeError, UnicodeDecodeError):
            raise Refused("body is not json") from None
        if not isinstance(parsed, dict):
            raise Refused("body is not a json object")
        return parsed

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/":
            if not self.valid_host():
                self.reply(403, {"error": "unexpected Host header"})
                return
            self.reply(200, self.page, "text/html; charset=utf-8")
            return
        name = path.removeprefix("/assets/")
        if path.startswith("/assets/") and name in ASSETS:
            if not self.valid_host():
                self.reply(403, {"error": "unexpected Host header"})
                return
            self.reply(200, self.assets[name], ASSETS[name])
            return
        if path == "/api/session":
            if self.guard():
                self.session()
            return
        if path == "/api/tasks":
            if not self.guard():
                return
            self.dispatch(lambda: collect(want_window(parsed.query)))
            return
        self.reply(404, {"error": "no such path"})

    def session(self):
        """A streamed response detects tab/browser closure without JS timers."""
        self.server.session_opened()
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            # This response is delimited by closing the connection.
            self.send_header("Connection", "close")
            self.end_headers()
            while not self.server.stopping.is_set():
                self.wfile.write(b": connected\n\n")
                self.wfile.flush()
                if self.server.stopping.wait(self.server.session_tick):
                    break
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass
        finally:
            self.server.session_closed()

    def do_POST(self):
        if not self.guard():
            return
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            # The grid the caller is looking at, so the reply that follows a
            # write is the same shape as a read.
            window = want_window(parsed.query)
            if path == "/api/tasks":
                call = add_args(self.body())
                self.dispatch(lambda: change_task([call], window))
                return
            parts = path.strip("/").split("/")
            if len(parts) in (3, 4) and parts[:2] == ["api", "task"]:
                uuid = want_uuid(parts[2])
                verb = parts[3] if len(parts) == 4 else "modify"
                if verb == "modify":
                    args = field_args(self.body())
                    if not args:
                        raise Refused("nothing to change")
                    calls = [[uuid, "modify", *args]]
                elif verb == "series":
                    calls = series_calls(uuid, self.body())
                elif verb in ("done", "delete", "delete-series"):
                    if self.body():
                        raise Refused(f"{verb} does not accept a body")
                    calls = (
                        [[series_filter(uuid), "delete"]]
                        if verb == "delete-series"
                        else [[uuid, verb]]
                    )
                else:
                    self.reply(404, {"error": "no such action"})
                    return
                self.dispatch(lambda: change_task(calls, window))
                return
        except Refused as refusal:
            self.reply(400, {"error": str(refusal)})
            return
        self.reply(404, {"error": "no such path"})

    def dispatch(self, work):
        with self.server.lifecycle_lock:
            self.server.active_requests += 1
        try:
            self.reply(200, work())
        except Refused as refusal:
            self.reply(400, {"error": str(refusal)})
        except TaskError as failure:
            self.reply(502, {"error": str(failure)})
        finally:
            with self.server.lifecycle_lock:
                self.server.active_requests -= 1


def main():
    parser = argparse.ArgumentParser(
        description="Editable week grid over Taskwarrior, served on loopback."
    )
    parser.add_argument(
        "--port", type=int, default=0, help="port to bind (default: an ephemeral one)"
    )
    parser.add_argument(
        "--no-open", action="store_true", help="do not launch a browser"
    )
    parser.add_argument(
        "--stay-open", action="store_true",
        help="keep serving after all calendar tabs close (stop with Ctrl-C)",
    )
    parser.add_argument(
        "--verbose", action="store_true", help="log every request to stderr"
    )
    options = parser.parse_args()

    if TASK_BIN is None:
        sys.exit("task-calendar: task is not on PATH (needs Taskwarrior 3.x)")
    for needed in ("index.html", *ASSETS):
        if not (WEB / needed).is_file():
            sys.exit(f"task-calendar: missing {WEB / needed}")

    Handler.token = secrets.token_urlsafe(32)
    # Read once, at startup: the token is fixed for the run, and a missing or
    # unreadable file is then a startup error with a clear message rather than
    # a traceback raised inside a request thread.
    try:
        Handler.page = (
            (WEB / "index.html").read_text().replace("__TOKEN__", Handler.token)
        )
        Handler.assets = {name: (WEB / name).read_text() for name in ASSETS}
    except OSError as failure:
        sys.exit(f"task-calendar: cannot read {WEB}: {failure}")

    server = CalendarServer(("127.0.0.1", options.port), Handler,
                            stay_open=options.stay_open)
    server.verbose = options.verbose
    port = server.server_address[1]
    Handler.hosts = (f"127.0.0.1:{port}", f"localhost:{port}")
    Handler.allowed_origins = tuple(f"http://{host}" for host in Handler.hosts)
    url = f"http://127.0.0.1:{port}/"

    # Flushed: stdout is block-buffered when it is a pipe, and anything
    # supervising this process needs the URL before the first request.
    print(f"task-calendar: serving {url}", flush=True)
    print("task-calendar: " + ("Ctrl-C to stop" if options.stay_open else
          "close all calendar tabs to stop (or press Ctrl-C)"), flush=True)
    if not options.no_open:
        threading.Timer(0.2, webbrowser.open, (url,)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print()
    finally:
        server.stopping.set()
        server.server_close()


if __name__ == "__main__":
    main()
