# task-calendar

An editable week grid over Taskwarrior. It serves a local page, lays your
`scheduled` → `due` spans out against a clock, and writes every edit back
through the `task` CLI — so `~/.task/taskchampion.sqlite3` stays the only copy
of the truth. There is no database of its own and no cache.

It fills the gap between the two views that already exist: `task calendar`
draws a month of due-date marks with no times, and `taskwarrior-tui` lists
tasks without laying them against a clock. Neither lets you *move* one.

```sh
task-calendar              # serves on an ephemeral port, opens a browser
task-calendar --no-open    # just print the URL
task-calendar --port 7777  # pin the port
task-calendar --verbose    # log every request
```

Ctrl-C stops it. It is deliberately on-demand — there is no systemd unit,
unlike `task-notify.timer`.

## What the grid shows

| Taskwarrior | On the grid |
|---|---|
| `scheduled` + `due` | a block spanning the two |
| `scheduled` only | a 30-minute block from that time |
| `due` only | a 30-minute block ending at it |
| either at local midnight | a chip in the **all-day** strip |
| neither, still pending | the **backlog** list on the left |

A block sits in the day of whichever field anchors it — `scheduled` if there
is one, otherwise `due` — and is clipped to that column. So a task due at 00:15
appears at the top of its own morning instead of vanishing into the evening
before, and one that runs past midnight stops at the bottom of its day rather
than spilling over the grid. Blocks that overlap in time split the width of the
day between them, as many ways as that particular pile-up needs.

The midnight rule is not a heuristic: Taskwarrior stores a date-only
`scheduled:` or `due:` as local midnight, so a task with no time of day is
indistinguishable from one genuinely at 00:00. `task-notify` makes the same
call before it arms a reminder, and this agrees with it rather than inventing
a second rule.

## Editing

| Gesture | What runs |
|---|---|
| drag a block | `task <uuid> modify scheduled:…` (and `due:` shifted with it) |
| drag the bottom edge | `task <uuid> modify due:…` |
| drag empty grid | opens the panel prefilled; save runs `task add` |
| click a block | the panel: description, project, tags, priority, `remind` |
| complete / delete | `task <uuid> done` / `task <uuid> delete` |

Times snap to 15 minutes. Keys: `h` / `l` for weeks, `t` for this week, `r` to
reload, `Esc` to close the panel. Blocks and backlog chips take Tab focus and
open with Enter, so nothing on the grid needs a pointer to reach.

The page re-reads every 15 seconds — while the panel is closed and no drag is in
flight, since re-rendering would pull the block out from under the pointer —
because `taskwarrior-tui` or a shell may be writing to the same database.
Conflicts are last-write-wins; anything you regret is a `task undo` away.

A read asks for only the week on screen, as `?from=&to=` dates validated like
every other input, so the payload stays flat instead of growing with a database
full of completed tasks. Moving to another week fetches it.

## Security

This is a process that will modify your tasks when a browser asks it to, and
binding to loopback is *not* by itself a defence — any page open in your
browser can `fetch()` a localhost URL, and the same-origin policy stops it
reading the reply, not sending the request. So:

- Binds `127.0.0.1` only, on an ephemeral port by default.
- Mints a fresh token per run, delivers it in the served page, and requires it
  on every `/api/*` call as an `X-Task-Calendar-Token` header. A *custom*
  header is the load-bearing part: it forces a CORS preflight that this server
  never grants, so no other origin can send one. Compared with
  `hmac.compare_digest`.
- Rejects any request whose `Host` or `Origin` is not the address it bound —
  a DNS-rebinding guard.
- Serves the page under a CSP with no inline script, which is why the token
  rides a `data-` attribute rather than a `<script>` tag.
- Assets are a two-name whitelist, not a directory: they are read once at
  startup and served from memory, and paths are never joined with user input.
- Every `task` call is an argv list through `subprocess.run(shell=False)`.
  UUIDs, datetimes, projects, tags, priorities and `remind` offsets are matched
  against strict patterns *before* they can become an argument; free text goes
  behind `--` so Taskwarrior reads it literally instead of parsing `+tag` and
  `project:` out of it.
- `stdin` is `/dev/null`. Taskwarrior still prompts on `delete` when it sees an
  open stdin, and would otherwise hang holding the launching terminal —
  `rc.confirmation=off` alone does not cover this.

Reads pin `rc.verbose=nothing rc.hooks=0 rc.gc=0`; writes add
`rc.confirmation=off`. `rc.gc=0` matters because GC renumbers task ids while
this UI holds uuids. Only one `task` process runs at a time: the server is
threaded, and Taskwarrior 3 keeps a single sqlite database underneath.

## Colour

TokyoNight Storm in 24-bit. The palette is the real hex that
`~/.config/task/tokyonight-storm.theme` can only approach through the
terminal's remapped ANSI slots — but the *semantics* are ported from that file
rule for rule, in its own precedence order, so a task reads the same here as in
`task next`: completed muted, then overdue red, then due-today yellow, then
scheduled cyan, `+next` green, priority H outlined.

## Tests

```sh
bash tests/test-task-calendar.sh   # the server
node --test tests/test-web.mjs     # the page
```

A mock `task` on `PATH` records every argv it is handed; the suite drives the
real server over HTTP and asserts on those command lines. It covers the gesture
→ command mapping, the rc flags, and — the point of it — that an untokened,
mistokened, cross-origin or foreign-`Host` request reaches the CLI not at all,
and that a bad uuid, an impossible date, or a project name with shell syntax is
refused before it can become an argument. It also covers the read window —
that a task outside it is withheld, that the undated backlog is not — and that a
newline in a description survives as a space rather than gluing two words
together.

The page suite runs `web/app.js` itself, inside a `vm` context against a fake
document just large enough for it, so the tests drive the shipped file rather
than a copy of its logic. It covers lane allocation, which day a block is
anchored to and how it is clipped to that column, the theme's precedence, the
keyboard path onto the grid, and the gestures — that a drag writes the time it
was dropped at, that a cancelled one writes nothing, and that the 15-second poll
cannot rebuild the grid under a drag in flight. It needs node; the program
itself does not.

Fixtures are invented tasks. Nothing here reads your real database.

## Why it lives in ~/Applications

This is a program, not configuration, so it is deliberately outside the chezmoi
source directory. Taskwarrior itself is here too — `~/Applications/task-3.4.2/`
is the source tree built into `/usr/local/bin/task`, which is what
`packages.toml` means by "Install task by hand." chezmoi carries only the PATH
entry that makes `task-calendar` callable, and a pointer from
`~/.config/task/MANUAL.md`.

That also keeps a UI which renders real task descriptions out of a public
repository.

## Requirements

Taskwarrior 3.x on `PATH`, python3 (stdlib only — no pip, no venv), and a
browser. No network access at any point.
