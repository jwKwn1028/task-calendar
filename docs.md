# task-calendar documentation

## Overview

`task-calendar` provides editable week and month views of Taskwarrior tasks.
It runs locally, writes edits through the `task` CLI, and uses Taskwarrior's
`~/.task/taskchampion.sqlite3` as its only database. No network access is needed.

## Requirements

- Taskwarrior 3.x on `PATH`.
- Python 3.9+; runtime code uses only the standard library.
- A modern browser with native `<dialog>` support.
- Node.js 20+ for browser tests only.

## Installation

Run from the checkout; no package installation or build is needed. Keep
`task-calendar`, `task_calendar.py`, and `web/` together. To run from anywhere,
symlink the launcher onto `PATH` rather than copying it:

```sh
ln -s /path/to/task-calendar/task-calendar ~/.local/bin/task-calendar
```

## Running the server

```sh
task-calendar              # choose a port and open a browser
task-calendar --no-open    # print the URL without opening a browser
task-calendar --port 7777  # bind a specific port
task-calendar --verbose    # log every request
task-calendar --stay-open  # keep serving until Ctrl-C
```

Use `./task-calendar` from the checkout. Closing the last calendar tab stops
the server in about 1–2 seconds, after in-flight operations finish. A one-second
grace period allows reloads; other open tabs keep it running. Switching tabs
does not stop it. An authenticated stream detects browser closure without
background JavaScript timers.

The server waits indefinitely for its first page, including with `--no-open`.
Use `--stay-open` to disable automatic shutdown, or Ctrl-C to stop at any time.
No daemon or systemd unit is installed.

## Task mapping

| Taskwarrior data | Calendar representation |
|---|---|
| `scheduled` and `due` | A block spanning the two values |
| `scheduled` only | A 30-minute block beginning at that time |
| `due` only | A 30-minute block ending at that time |
| Anchoring field at local midnight | An all-day chip |
| Neither field, task still pending | A backlog item |
| Recurring occurrence | A `due`-only block marked ↻ |
| Recurring template | Dashed ↻ projections of future occurrences |

### Anchoring and clipping

Tasks belong to the date of `scheduled`, or `due` when scheduled is absent.
Week blocks are clipped to that day's column; overlapping blocks share its
width. A task due at 00:15 stays in its own morning, and a span past midnight
stops at the bottom of its anchored day.

Rows use local clock hours, including during daylight-saving changes. Dragging
moves the actual anchor, carrying a separate due by the same time shift.

### Date-only and midnight values

Taskwarrior stores date-only values as local midnight, indistinguishable from
an explicit 00:00. A midnight anchor appears all-day, matching `task-notify`'s
interpretation. A timed `scheduled` stays on the clock even if `due` is midnight.

## Editing and navigation

Select **week** for the hourly grid or **month** for complete Monday–Sunday
weeks, including adjacent-month dates. Month tasks use the same anchoring dates,
with all-day tasks first, then timed tasks. Each day shows up to four tasks;
busier days show three and **+N more**, which opens the day's week.
Completed tasks appear only in week view.
Click a task to edit, **+** to add a task due that day, or a date to open its week.
Arrows and **today** follow the selected view.

Select sidebar **projects** and **tags** to filter both calendar and backlog.
Selections combine with AND and match names exactly; parent projects exclude
subprojects. **Clear filters** restores all tasks. Counts cover stored
pending/waiting tasks across all dates, before the backlog cap, and stay global.
History and recurring-series names remain selectable with zero active tasks.

The URL preserves view, date, and filters, for example
`#view=month&date=2026-10-20&project=lab`. Defaults and the current period are
omitted so later reloads follow today. Editing the URL updates the view.

Cards show projects and `+tags`; hover a week block for full details. The editor
suggests projects and up to twelve tags, ranked by usage or the word being typed
(prefix matches first). A suggestion completes that word. New values are allowed;
tags accept either `next` or `+next`.

| Gesture or control | Effect |
|---|---|
| Drag a week block | Move its anchor; carry a separate `due` by the same amount |
| Drag its bottom edge | Modify `due` |
| Drag an empty grid range | Open a prefilled editor |
| **new task** | Open an empty editor |
| Click a task | Edit description, project, tags, priority, dates, and `remind` |
| **repeat** / **last due** | Set recurrence and its optional end |
| **complete** / **delete** | Run `task <uuid> done` / `delete` |
| **edit series** / **delete series** | Change the template and pending occurrences |

Times snap to 15-minute intervals.

### Keyboard controls

| Key | Action |
|---|---|
| `h` / `l` | Previous / next week or month |
| `t` | Current week or month |
| `w` / `m` | Week / month view |
| `r` | Reload tasks |
| `n` | Create a task |
| `Esc` | Close the editor |

Tab reaches tasks; Enter opens them. The modal editor holds focus until closed.
Focus returns to its opener, or its replacement after a save, and survives
periodic refreshes.

## Recurring tasks

The **repeat** menu offers common intervals and a **Custom interval** of 1–999
days, weeks, months, quarters, or years. **last due** is optional and cannot
precede **first due**. Saving creates a Taskwarrior recurring template, as with
`task add due:… recur:weekly until:…`.

### Periods

Supported aliases are `daily`, `weekdays`, `weekly`, `biweekly`, `fortnight`,
`monthly`, `bimonthly`, `quarterly`, `semiannual`, `annual`, `yearly`, `biannual`,
and `biyearly`. Numeric intervals use 1–999 followed by:

| Unit | Meaning |
|---|---|
| `d` | days |
| `w` | weeks |
| `m` | calendar months (`3m` means quarterly) |
| `q` | quarters |
| `y` | 365-day years (`1y` can differ from `yearly`) |

These follow Taskwarrior's recurrence syntax; other values, including `hourly`,
are refused. Existing aliases are preserved.

### Placement: due only

Taskwarrior advances `due` but copies `scheduled` unchanged into each occurrence.
Recurring tasks therefore require `due` and cannot set `scheduled`. Choosing
**repeat** hides and sets aside scheduled; clearing repeat restores it.
Occurrences use due-only placement, ignoring any inherited scheduled value.

### Projected occurrences

Reads disable Taskwarrior GC, which creates occurrences; even with GC enabled,
`recurrence.limit` creates only one ahead. The server projects uncreated
occurrences into the displayed period, matching Taskwarrior's `getNextRecurrence`:

- Month steps clamp to valid dates and retain the clamped day afterward.
- `annual` moves 29 February to the 28th; `biannual` rolls it to 1 March.
- Day/week steps add fixed seconds, causing an hour's drift across DST changes.

The template's `mask` excludes all created occurrences, including completed or
deleted ones. `until` is inclusive. Projections are dashed, cannot be dragged,
and open their series when clicked. Unsupported periods are not projected;
created occurrences still appear. Each series is limited to 400 projections per
reply, beyond the month view's maximum 44-day request.

### Editing an occurrence or a series

| Selection | Effect |
|---|---|
| Drag, resize, save, complete, or delete an occurrence | That occurrence only |
| **edit series**, or click a projection | Edit the template and pending/waiting occurrences |
| **delete series** | Delete the template and pending/waiting occurrences |

Series saves send only changed fields, preserving individual occurrence edits.
Changing **first due** moves only the template and future projections; created
occurrences must be moved individually. To stop recurrence, delete the series.

Series writes use `( uuid:T or ( parent:T and ( status:pending or status:waiting ) ) )`,
preserving completed/deleted history. Taskwarrior's own propagation is disabled
because it can include recently completed occurrences while GC is off.

Taskwarrior may create an occurrence past `until` and delete it after that date.
The calendar shows it if already created, but never projects it.

## Synchronization and filtering

Tasks refresh every 15 seconds, pausing while hidden, editing, or dragging.
Returning to the tab refreshes when idle. Changes use last-write-wins;
`task undo` can revert an unintended write. If a write succeeds but its refresh
fails, the editor closes and reports the saved state. Use
**reload**; the committed operation is not repeated.

Reads cover the displayed period plus one day on either side. Validated
`?from=&to=` windows are inclusive and limited to 62 days; month view needs at
most 44. Omitting dates returns all dated tasks. One export includes all
pending/waiting tasks for global counts, recurring templates, and dated history
in the window; the reply limits dated tasks to the window.

The backlog contains the 100 most urgent undated pending tasks. Reads and write
readbacks apply `&project=` and `&tag=` before this cap. Names are compared with
exported values and never passed to the CLI. Headings show `N matching` or
`100 of N matching` when filtered, and `updating…` until a matching reply arrives.
The page filters loaded tasks immediately and cancels obsolete requests so late
responses cannot replace the current view.

## Security model

- Bind only to `127.0.0.1`, on an ephemeral port by default.
- Require a fresh per-run token in `X-Task-Calendar-Token` for every `/api/*`
  request. The custom header requires a cross-origin preflight, which is denied;
  token comparison uses `hmac.compare_digest`.
- Require the bound `Host` and matching `http` origin to prevent DNS rebinding.
- Disallow inline scripts with CSP; embed the token in a `data-` attribute.
  Serve only whitelisted assets, loaded at startup.
- Use `subprocess.run(shell=False)` with validated argument lists. Descriptions
  follow `--` to keep `+tag` and `project:` literal. Validate all series fields
  before running commands.
- Reject unknown or mistyped mutation fields, invalid lengths or transfer
  encodings, and non-finite numbers before Taskwarrior runs.
- Close child-process stdin to prevent Taskwarrior prompts from hanging.

### Taskwarrior process settings

Reads use:

```text
rc.verbose=nothing rc.hooks=0 rc.gc=0 rc.uda.remind.type=string
```

Writes add:

```text
rc.confirmation=off rc.recurrence.confirmation=no rc.bulk=0
```

GC stays off to avoid renumbering task IDs. Defining `remind` prevents it from
being parsed as description text on an unconfigured taskrc. Recurrence
propagation stays off so writes reach only explicitly selected tasks; `bulk=0`
allows series writes without prompts. These overrides leave the taskrc unchanged.
Taskwarrior processes are serialized, including each write and its readback.

## Colour and task state

The UI uses Helix's `tokyonight_storm` palette and Taskwarrior theme precedence:
completed (muted), overdue (red), due today (yellow), scheduled (cyan), then
`+next` (green). High priority adds an outline. Blue marks navigation/today,
cyan creation, and magenta repeat settings.

## Code layout

| Path | Purpose |
|---|---|
| `task-calendar` | Executable launcher |
| `task_calendar.py` | HTTP server, validation, filtering, and recurrence |
| `web/` | HTML, CSS, and browser script |
| `tests/` | Python, HTTP, and browser regression suites |
| `ruff.toml` | Lint configuration |
| `ty.toml` | Type-check configuration |

## Tests

Run from the repository root:

```sh
python3 -m unittest discover -s tests -p 'test_*.py'
bash tests/test-task-calendar.sh
node --test tests/test-web.mjs
ruff check .
ty check
```

Python tests cover validation, recurrence quirks, filtering, write failures, and
browser lifetime. Real-CLI tests use disposable Taskwarrior data and skip if it
is unavailable. HTTP tests use a mock CLI to check exact arguments and request
guards. Browser tests run the shipped script in a VM with a minimal DOM, covering
views, gestures, filters, suggestions, URL state, focus, and request ordering.
Fixtures use invented tasks; no suite reads the user's database.

The shell and Node suites report TAP; shell failures include recorded CLI calls.
Ruff and ty check the Python 3.9 target and are needed only for development.
