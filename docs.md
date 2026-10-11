# task-calendar documentation

## Overview

`task-calendar` is an editable week grid over Taskwarrior. It serves a local
page, lays `scheduled` → `due` spans out against a clock, and writes every edit
back through the `task` CLI. `~/.task/taskchampion.sqlite3` remains the only
source of truth: the application has no database or cache of its own and does
not require network access.

It complements Taskwarrior's existing interfaces. `task calendar` draws a
month of due-date marks without times, while `taskwarrior-tui` lists tasks
without laying them against a clock. Neither provides direct calendar-style
movement and resizing.

## Requirements

- Taskwarrior 3.x on `PATH`.
- Python 3.9 or newer. Runtime code uses only the standard library, so no pip
  packages or virtual environment are needed.
- A modern browser with native `<dialog>` support.
- Node.js 20 or newer only when running the page tests. Node is not a runtime
  dependency.

## Installation

The application runs from wherever it is checked out. Nothing is installed into
`site-packages`, there is no build step, and there is no package to uninstall.

Two layout rules matter:

- `web/` must stay beside `task_calendar.py`. The server resolves its assets
  relative to the module file, not the working directory.
- `task-calendar` must be able to import `task_calendar`, which it can as long
  as the two sit in the same directory.

To call it from anywhere, symlink the launcher onto `PATH` rather than copying
it. Python resolves a symlinked script to its real location before deciding
what to put on the import path, so the link finds both the module and `web/`:

```sh
ln -s /path/to/task-calendar/task-calendar ~/.local/bin/task-calendar
```

Copying the launcher on its own fails with `ModuleNotFoundError: No module
named 'task_calendar'`, because the copy's own directory is what Python
searches.

One placement note: the page renders real task descriptions. If you keep
dotfiles in a public repository, this checkout belongs outside it.

## Running the server

```sh
task-calendar              # serve on an ephemeral port and open a browser
task-calendar --no-open    # print the URL without opening a browser
task-calendar --port 7777  # bind a specific port
task-calendar --verbose    # log every request
task-calendar --stay-open  # keep serving until Ctrl-C
```

When running directly from a checkout, use `./task-calendar`. Closing the last
calendar tab or browser window stops the server automatically in about
1–2 seconds. A grace period of one second after disconnection lets you reload;
other open calendar tabs keep the server running. Switching to another tab
does not stop it. In-flight task operations finish before automatic shutdown.

Each page holds an authenticated streaming connection. The server sends small
pulses to detect a disconnected browser even when no unload event is delivered.
This does not depend on JavaScript timers in background tabs. Before the first
page connects, the server waits indefinitely, including with `--no-open`.
Use `--stay-open` to disable automatic shutdown. Ctrl-C remains available.

The application is intentionally on-demand: it installs no systemd unit and
runs no background daemon. Nothing is left running once the last tab closes.

## Task mapping

| Taskwarrior data | Calendar representation |
|---|---|
| `scheduled` and `due` | A block spanning the two values |
| `scheduled` only | A 30-minute block beginning at that time |
| `due` only | A 30-minute block ending at that time |
| Anchoring field at local midnight | A chip in the all-day strip |
| Neither field, task still pending | An item in the backlog |
| Occurrence of a recurring series | A `due`-only block marked ↻ |
| Recurring template (`status:recurring`) | Not drawn; its future occurrences are projected as dashed ↻ blocks |

See [Recurring tasks](#recurring-tasks) for how series are placed and edited.

### Anchoring and clipping

A block belongs to the day of its anchoring field: `scheduled` when present,
otherwise `due`. It is clipped to that day's column. A task due at 00:15
therefore appears at the top of its own morning, and a task that runs past
midnight stops at the bottom of its anchored day instead of spilling into the
next column.

Blocks that overlap in time divide the available day width into as many lanes
as the overlapping group requires.

Rows use local clock hours, including on daylight-saving transition days.
Dragging moves the task's actual anchoring time rather than its clipped drawn
edge, and carries a separate due by the same time shift.

### Date-only and midnight values

The midnight rule applies only to the anchoring field. Taskwarrior stores a
date-only value as local midnight, so the application cannot distinguish it
from a value intentionally set to 00:00. Such tasks appear in the all-day
strip. `task-notify` applies the same interpretation before arming a reminder.

A task with a timed `scheduled` value remains on the clock even when its
separate `due` value is midnight.

## Editing and navigation

| Gesture or control | Taskwarrior operation |
|---|---|
| Drag a block | Move `scheduled`, or `due` when alone; carry a separate `due` by the same amount |
| Drag a block's bottom edge | Modify `due` |
| Drag an empty grid range | Open a prefilled editor; saving runs `task add` |
| Select **new task** | Open an empty editor |
| Click a block or backlog item | Edit description, project, tags, priority, and `remind` |
| Choose **repeat** (and optionally **last due**) | Saving runs `task add … due:… recur:… until:…` |
| Select complete | Run `task <uuid> done` |
| Select delete | Run `task <uuid> delete` |
| Select **edit series** / **delete series** | Change or delete a series; see below |

Times snap to 15-minute intervals.

### Keyboard controls

| Key | Action |
|---|---|
| `h` | Previous week |
| `l` | Next week |
| `t` | Current week |
| `r` | Reload tasks |
| `n` | Create a task |
| `Esc` | Close the editor |

Blocks and backlog items participate in Tab navigation and open with Enter.
The editor uses a native modal dialog, so focus remains inside it until the
edit is saved or dismissed.

## Recurring tasks

The editor's **repeat** menu offers daily, weekdays, weekly, every two weeks,
monthly, every three months, and yearly. **Custom interval** adds an “every”
count (1–999) and a day/week/month/quarter/year unit, without requiring shorthand.
A summary shows the interval and first due; **last due** is optional and cannot
precede the first due. Leave it empty to repeat indefinitely.

Saving creates the task the way
`task add due:… recur:weekly until:…` would: Taskwarrior stores it as a
template with `status:recurring` and creates each occurrence from it.

### Periods

The controls produce Taskwarrior's own periods and preserve existing aliases:
`daily`, `weekdays`, `weekly`,
`biweekly`, `fortnight`, `monthly`, `bimonthly`, `quarterly`, `semiannual`,
`annual`, `yearly`, `biannual`, `biyearly`, or a count from 1 to 999 followed
by a unit. Units follow Taskwarrior's recurrence code rather than its general
duration syntax:

| Unit | Meaning |
|---|---|
| `d` | days |
| `w` | weeks |
| `m` | calendar months (`3m` is quarterly, not 90 minutes) |
| `q` | quarters |
| `y` | 365-day years (`1y` drifts from `yearly` across a leap day) |

`hourly` is not a Taskwarrior period and is refused, as is anything else
outside this list.

### Placement: due only

Taskwarrior repeats a task from `due`. For each new occurrence it advances
`due` but copies `scheduled` from the template unchanged, so every occurrence
would carry the first one's `scheduled`. For that reason:

- A recurring task needs a `due` and cannot be given a `scheduled`. Filling in
  **repeat** hides the scheduled field and sets its value aside. Choosing
  **Does not repeat** restores it. The **due** label becomes **first due** so
  the series' start is explicit.
- An occurrence is drawn from `due` alone, as a 30-minute block ending at it.
  A stale `scheduled` on an occurrence created elsewhere is ignored and left
  untouched.

### Projected occurrences

The server runs Taskwarrior with `rc.gc=0` (see below), and occurrences are
only created on runs with GC enabled. Even then, `recurrence.limit` keeps
Taskwarrior to one future occurrence. Without extra work, a new series would
not appear at all, and later weeks would look free of every series.

The server therefore projects each template onto the displayed week. It
reimplements `getNextRecurrence` from Taskwarrior's `src/recur.cpp` for the
periods above, including its quirks:

- Month steps pull the day back until it exists, and that pulled-back day
  sticks: a series from 31 January continues on the 28th.
- `annual` moves 29 February to the 28th; `biannual` rolls it over to
  1 March.
- Day and week steps add a fixed number of seconds, so a daily series moves
  by an hour across a daylight-saving change.

The template's `mask` records every occurrence already created, whatever
happened to it since. Projection starts after those, so a completed or
deleted occurrence is never projected again, and a created occurrence
replaces its projection. `until` is inclusive.

Projected blocks are dashed and cannot be dragged. There is no task to move
until Taskwarrior creates one. Clicking a projected block opens its series.
A template whose period falls outside the list above is not projected; its
created occurrences still appear. Projection stops after 400 occurrences of
one series per reply, far beyond the nine-day window the page requests.

### Editing an occurrence or a series

| Selection | Effect |
|---|---|
| Drag, resize, save, complete, or delete an occurrence | That occurrence only |
| **edit series**, or click a projected block | Edit the template and its pending occurrences |
| **delete series** | Delete the template and its pending occurrences |

A series save sends only the fields that changed. Renaming the series
therefore does not undo a rename made earlier on a single occurrence.

Series writes name their tasks explicitly through the filter
`( uuid:T or ( parent:T and ( status:pending or status:waiting ) ) )`.
Completed and deleted occurrences are history and stay outside it.
Taskwarrior's own propagation (`recurrence.confirmation=yes`) is avoided
because, with GC disabled, its working set still lists recently completed
occurrences, and a propagated delete turns them into deleted ones.

In the series editor, **first due** is the template's `due`. Changing it
re-times only the occurrences Taskwarrior has not created yet. Occurrences
already created are separate tasks and are moved individually, matching
`task <template> modify due:…`. Taskwarrior refuses to remove the recurrence
from a series; delete the series instead.

Taskwarrior itself creates one occurrence past `until` and deletes it once
`until` has passed. The page does not project that occurrence, but it
appears if Taskwarrior has already created it.

## Synchronization and filtering

The page reloads task data every 15 seconds to pick up changes made by a shell
or `taskwarrior-tui`. Polling pauses while the editor is open or a drag is in
progress so a render cannot remove the block under the pointer.

Conflicting changes use last-write-wins behavior. Taskwarrior's `task undo`
can revert an unintended write.

If an edit commits but the following task export fails, the editor closes and
reports that the task was saved but the calendar could not refresh. Select
**reload** to refresh the view; the committed operation is not repeated.

Reads request only dated records that can overlap the displayed week. The
server validates the `?from=&to=` dates before building the Taskwarrior filter.
Undated pending tasks and every recurring template are selected by separate
branches of the same filter. A template's first `due` can fall in any earlier
week, and templates are few.
This keeps Taskwarrior exports and HTTP payloads bounded as completed-task
history grows, without starting a second process.

Changing weeks cancels the obsolete request. A late response for an older week
cannot overwrite the current view.

The backlog is ordered by urgency and contains at most 100 tasks. When more
tasks exist, its heading reports `100 of N` rather than silently hiding the
limit.

## Security model

The server can modify tasks in response to browser requests. Loopback binding
alone is insufficient because another page open in the browser can send a
request to a localhost address even when the same-origin policy prevents it
from reading the response. The application therefore uses several controls:

- It binds only to `127.0.0.1`, using an ephemeral port by default.
- It creates a fresh token for every run, embeds it in the served page, and
  requires it in the `X-Task-Calendar-Token` header on every `/api/*` request.
  The custom header forces a CORS preflight, which the server never grants to
  another origin. Token comparison uses `hmac.compare_digest`.
- It rejects requests whose `Host` or `Origin` does not exactly match the bound
  address and `http` scheme, protecting against DNS rebinding.
- It serves a Content Security Policy that disallows inline scripts. The token
  is therefore delivered through a `data-` attribute rather than a script tag.
- Static assets use a two-name whitelist. They are read once at startup and
  served from memory; no request path is joined to a filesystem path.
- Every Taskwarrior invocation uses an argument list with
  `subprocess.run(shell=False)`. UUIDs, datetimes, projects, tags, priorities,
  recurrence periods, and reminder offsets must match strict patterns before
  becoming arguments. A series write validates every field before running
  any command.
  Free-text descriptions follow `--`, so Taskwarrior treats strings such as
  `+tag` and `project:` literally.
- Mutation bodies must be JSON objects containing only known, correctly typed
  fields. Invalid lengths, transfer encodings, non-finite numbers, and unknown
  keys are rejected before Taskwarrior runs.
- Child-process stdin is `/dev/null`. Taskwarrior can otherwise prompt during
  deletion and hang while holding the launching terminal;
  `rc.confirmation=off` alone does not prevent every prompt path.

### Taskwarrior process settings

Read commands set:

```text
rc.verbose=nothing rc.hooks=0 rc.gc=0 rc.uda.remind.type=string
```

Write commands add:

```text
rc.confirmation=off rc.recurrence.confirmation=no rc.bulk=0
```

Disabling garbage collection matters because Taskwarrior GC can renumber task
IDs while the UI holds UUIDs.

The `remind` string attribute is defined for each invocation, so the reminder
field works with an unmodified Taskwarrior configuration. Without that
definition, Taskwarrior would interpret even an empty `remind:` as description
text. These command overrides do not change the user's taskrc.

`rc.recurrence.confirmation=no` makes each write reach exactly the tasks it
names. With `yes` in a taskrc, dragging one occurrence would copy its new `due`
onto every pending sibling and the template. `rc.bulk=0` lets a series write,
the only command that addresses several tasks, proceed without a prompt.

The HTTP server is threaded, but it serializes Taskwarrior invocations so only
one `task` process runs at a time. Taskwarrior 3 uses a single SQLite database
underneath.

## Colour and task state

The interface uses the local Helix `tokyonight_storm` palette in 24-bit color,
including its background, cursor-line and focus surfaces, cyan border highlight,
and brighter line-number color for secondary labels. Blue marks today and
navigation, cyan highlights creation and repeat summaries, and magenta groups
repeat settings. Task-state colors match what
`~/.config/task/tokyonight-storm.theme` approximates with remapped ANSI slots.

Task-state rules retain the theme's precedence so the same task has comparable
meaning in the browser and `task next`:

1. Completed tasks are muted.
2. Overdue tasks are red.
3. Tasks due today are yellow.
4. Scheduled tasks are cyan.
5. Tasks tagged `+next` are green.
6. High-priority tasks receive an outline.

## Code layout

- `pyproject.toml` holds the lint configuration; it declares no package.
- `task-calendar` is a small executable launcher.
- `task_calendar.py` contains the HTTP server plus importable validation and
  filtering logic.
- `web/index.html`, `web/style.css`, and `web/app.js` implement the browser UI.
- `tests/test_task_calendar.py` covers pure Python boundaries.
- `tests/test_taskwarrior_integration.py` checks descriptions and reminders
  against the installed Taskwarrior in a disposable database; it skips when
  Taskwarrior is unavailable.
- `tests/test_browser_lifecycle.py` checks automatic shutdown with loopback HTTP
  connections, including reloads, multiple tabs, and in-flight writes.
- `tests/test-task-calendar.sh` exercises the real server over HTTP with a mock
  Taskwarrior executable.
- `tests/test-web.mjs` runs the shipped browser script in a controlled DOM.

Keeping the launcher thin and the implementation importable lets the
standard-library unit suite test validation and filtering directly.

## Tests

Run all three suites and the linter from the repository root:

```sh
python3 -m unittest discover -s tests -p 'test_*.py'
bash tests/test-task-calendar.sh
node --test tests/test-web.mjs
ruff check .
```

The shell and Node suites both report TAP: one `ok` line per test, and on a
failure a `not ok` line naming the test followed by `Bail out!`. The shell
suite writes the Taskwarrior calls it had recorded to stderr at that point,
which is usually enough to see what the server actually did.

Linting is not a runtime concern. `ruff` is never imported, and `pyproject.toml`
holds tool configuration only -- there is no `[project]` table and no build
backend, because nothing here is installed as a package. The config pins
`target-version = "py39"`, which is what turns the Python floor stated under
[Requirements](#requirements) into something checked rather than promised. CI
runs the same command with `--output-format github` so findings appear on the
diff.

### Server and command tests

A mock `task` executable on `PATH` records every argument vector it receives.
The shell suite drives the real HTTP server and asserts on those vectors. It
verifies:

- gesture-to-command mapping and Taskwarrior rc settings;
- rejection of missing or incorrect tokens, cross-origin requests, and foreign
  `Host` values before the CLI is reached;
- validation of UUIDs, dates, and project names containing shell syntax;
- filtering of tasks outside the requested week while retaining the undated
  backlog;
- preservation of argument boundaries, including normalization of newlines in
  descriptions to spaces; and
- recurring creates, the pinned occurrence-only drag, series filters, the
  template-only start move, projection up to an inclusive `until`, and
  refusal of invalid periods or of `recur` combined with `scheduled`.

The Python unit suite pins projection to Taskwarrior's quirks: sticky month
clamping, leap days, weekday skipping, `1y` versus `yearly`, and
daylight-saving behavior. During development, the projection was also
compared with the occurrences Taskwarrior 3.4.2 itself generated for every
supported period, 30 occurrences each, in `Asia/Seoul` and
`America/New_York`.

The mock records JSON arrays instead of flattened command strings so the tests
can verify exact argument boundaries.

The optional real-CLI suite uses an empty taskrc and a temporary data directory
to verify reminder storage and clearing without user configuration. The HTTP
and Python suites also distinguish a failed write from a committed write whose
following export failed.

### Browser tests

The Node suite executes `web/app.js` itself in a `vm` context with a minimal
fake document. It covers:

- overlap-lane allocation;
- day anchoring and column clipping;
- clock placement and gestures across daylight-saving transitions, and moving
  a due-only block whose lead-in is clipped at midnight;
- task-color precedence;
- keyboard access to the grid;
- drag, resize, cancellation, and create gestures;
- suppression of polling while a drag is active;
- protection against stale week responses;
- duplicate-save prevention, including committed creates with failed refreshes; and
- the three editor modes (task, occurrence, and series), including projected
  blocks that cannot be dragged, series saves that send only changed fields,
  and the scheduled field giving way to **repeat**.

Fixtures contain invented tasks. The suites do not read the user's Taskwarrior
database.
