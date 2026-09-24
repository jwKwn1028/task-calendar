# task-calendar

An editable, local-first week calendar for Taskwarrior. It draws `scheduled` →
`due` spans in a browser and writes edits back through the `task` CLI — no
second database, cache, or network service.

- Drag, resize, create, complete and delete on a week grid.
- Recurring tasks, with coming occurrences drawn on every week.
- Undated pending tasks in an urgency-sorted backlog.
- Loopback-only, with a per-run token on every API request.

## Requirements

Taskwarrior 3.x, Python 3.9+ (standard library only — nothing to install), and
a browser with native `<dialog>`. Node.js 20+ and ruff are for the tests.

## Quick start

```sh
./task-calendar              # pick a port and open the browser
./task-calendar --no-open    # print the URL instead
./task-calendar --port 7777  # fixed port
./task-calendar --verbose    # log requests
./task-calendar --stay-open  # keep serving after the tabs close
```

Closing the last calendar tab stops the server after about 3 seconds; reloading
or switching tabs does not. Ctrl-C always works.

## Tests

```sh
python3 -m unittest discover -s tests -p 'test_*.py'
bash tests/test-task-calendar.sh
node --test tests/test-web.mjs
ruff check .
```

See [docs.md](docs.md) for installation, task mapping, recurrence, security
design, architecture and tests.
