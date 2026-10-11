"use strict";

const TOKEN = document.body.dataset.token;
const SNAP = 15;              // minutes; matches how coarsely one actually plans
const DEFAULT_SPAN = 30;      // minutes given to a task carrying only one time
const MIN_SPAN = 15;

const el = (id) => document.getElementById(id);
const grid = el("grid");
const panel = el("panel");

let state = { anchor: startOfWeek(new Date()), tasks: [], backlog: [],
              backlogTotal: 0, backlogTruncated: false, series: {},
              now: new Date(), selected: null, draft: null, mode: "task" };

let viewGeneration = 0;
let loadGeneration = 0;
let loadController = null;
let mutationInFlight = false;

// A streamed connection lives as long as this document. Server-side pulses
// detect even a killed browser; hidden tabs need no JavaScript heartbeat.
let sessionController = null;
let sessionRetry = null;
let pageActive = true;

async function connectSession() {
  if (!pageActive || sessionController) return;
  clearTimeout(sessionRetry);
  const controller = new AbortController();
  sessionController = controller;
  try {
    const response = await fetch("/api/session", {
      headers: { "X-Task-Calendar-Token": TOKEN }, signal: controller.signal,
    });
    if (!response.ok || !response.body) throw new Error("session disconnected");
    const reader = response.body.getReader();
    try {
      while (!(await reader.read()).done) { /* drain server pulses */ }
    } finally {
      reader.releaseLock();
    }
  } catch (err) {
    // Reconnect transient failures within the server's reload grace period.
  } finally {
    if (sessionController === controller) {
      sessionController = null;
      if (pageActive) sessionRetry = setTimeout(connectSession, 500);
    }
  }
}

window.addEventListener("pagehide", () => {
  pageActive = false;
  clearTimeout(sessionRetry);
  if (sessionController) sessionController.abort();
  sessionController = null;
});
window.addEventListener("pageshow", () => {
  pageActive = true;
  connectSession();
});

// --- time helpers ---------------------------------------------------------

function pad(n) { return String(n).padStart(2, "0"); }

// Taskwarrior wants a local wall-clock stamp, never a UTC one.
function iso(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
         `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function isoMinute(d) { return iso(d).slice(0, 16); }
function day(d) { return iso(d).slice(0, 10); }

function startOfWeek(d) {
  const out = new Date(d);
  out.setHours(0, 0, 0, 0);
  out.setDate(out.getDate() - ((out.getDay() + 6) % 7));   // Monday
  return out;
}
function addDays(d, n) { const o = new Date(d); o.setDate(o.getDate() + n); return o; }
function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() &&
         a.getDate() === b.getDate();
}
function minutesInto(d) { return d.getHours() * 60 + d.getMinutes(); }
// Local clock minutes, independent of DST offsets.
function wallMinutes(when, anchor) {
  const wall = Date.UTC(when.getFullYear(), when.getMonth(), when.getDate(),
                        when.getHours(), when.getMinutes(), when.getSeconds());
  const midnight = Date.UTC(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  return (wall - midnight) / 60000;
}
function snap(min) { return Math.round(min / SNAP) * SNAP; }
function hhmm(d) { return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }

// --- api ------------------------------------------------------------------

async function api(path, method = "GET", body, signal) {
  const headers = { "X-Task-Calendar-Token": TOKEN };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(path, {
    method, headers, signal,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

// The server sends only the tasks this window can draw, so a database that
// keeps growing does not make every poll heavier. A day of slack on each side:
// a block anchored just outside the visible week still has to be known about.
function weekWindow() {
  return `from=${day(addDays(state.anchor, -1))}&to=${day(addDays(state.anchor, 7))}`;
}

function say(text, bad = false) {
  const box = el("state");
  box.textContent = text;
  box.classList.toggle("error", bad);
}

async function load() {
  const generation = ++loadGeneration;
  if (loadController) loadController.abort();
  const controller = new AbortController();
  loadController = controller;
  try {
    const data = await api(`/api/tasks?${weekWindow()}`, "GET", undefined,
                           controller.signal);
    if (generation !== loadGeneration) return false;
    absorb(data);
    say("");
    return true;
  } catch (err) {
    if (generation !== loadGeneration || err.name === "AbortError") return false;
    say(err.message, true);
    return false;
  } finally {
    if (generation === loadGeneration) loadController = null;
  }
}

async function mutate(path, method, body) {
  if (mutationInFlight) return false;
  const view = viewGeneration;
  const window = weekWindow();
  ++loadGeneration;
  if (loadController) loadController.abort();
  loadController = null;
  setMutationBusy(true);
  try {
    say("…");
    const sep = path.includes("?") ? "&" : "?";
    const data = await api(`${path}${sep}${window}`, method, body);
    if (data.saved === true) {
      // A failed refresh does not undo the write.
      say(`Saved, but the calendar could not refresh: ${data.refreshError}`, true);
    } else if (view === viewGeneration) {
      absorb(data);
      say("");
    } else {
      await load();
    }
    return true;
  } catch (err) {
    if (view === viewGeneration) await load();
    say(err.message, true);
    return false;
  } finally {
    setMutationBusy(false);
  }
}

function absorb(data) {
  state.tasks = data.tasks;
  state.backlog = data.backlog;
  state.backlogTotal = Number.isInteger(data.backlogTotal)
    ? data.backlogTotal : data.backlog.length;
  state.backlogTruncated = Boolean(data.backlogTruncated);
  state.series = Object.fromEntries((data.series || []).map((s) => [s.uuid, s]));
  state.now = new Date(data.now);
  // Never re-render under a gesture: replaceChildren would detach the very
  // node the pointer is holding.
  if (!gesturing) render();
}

// --- geometry -------------------------------------------------------------

function spanOf(task) {
  const scheduled = task.scheduled ? new Date(task.scheduled) : null;
  const due = task.due ? new Date(task.due) : null;
  if (scheduled && due && due > scheduled) return { from: scheduled, to: due };
  if (scheduled) return { from: scheduled, to: new Date(+scheduled + DEFAULT_SPAN * 60000) };
  return { from: new Date(+due - DEFAULT_SPAN * 60000), to: due };
}

// The day a block belongs to is the day of the field that anchors it, not the
// day its drawn lead-in happens to start: a task due at 00:15 belongs to that
// morning, not to the previous evening.
function dayOf(task) { return new Date(task.scheduled || task.due); }

function classesFor(task) {
  const out = ["block"];
  const due = task.due ? new Date(task.due) : null;
  // The theme's own precedence: completed wins, then overdue, then due today.
  if (task.status === "completed") out.push("done");
  else if (due && due < state.now) out.push("overdue");
  else if (due && sameDay(due, state.now)) out.push("duetoday");
  else out.push("scheduled");
  if ((task.tags || []).includes("next")) out.push("next");
  if (task.priority) out.push("prio-" + task.priority);
  if (task.virtual) out.push("virtual");
  return out;
}

// Marks a member of a series, projected or real, wherever it is drawn.
function repeats(task) { return task.recur ? "↻ " : ""; }

// Blocks and chips are divs -- a <button> may not contain block-level content
// -- so the keyboard affordance has to be added by hand.
function clickable(node, activate) {
  node.tabIndex = 0;
  node.setAttribute("role", "button");
  node.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    ev.preventDefault();
    activate();
  });
}

// --- render ---------------------------------------------------------------

function render() {
  const days = Array.from({ length: 7 }, (_, i) => addDays(state.anchor, i));
  const last = days[6];
  const month = (d) => d.toLocaleDateString(undefined, { month: "short" });
  el("range").textContent =
    `${month(days[0])} ${days[0].getDate()} – ${month(last)} ${last.getDate()}, ${last.getFullYear()}`;

  grid.replaceChildren(head(days), allDay(days), body(days));
  drawBacklog();
  place(days);
  if (!grid.dataset.scrolled) {
    grid.scrollTop = Math.max(0, (8 * hourPx()) - 20);   // open near the workday
    grid.dataset.scrolled = "1";
  }
}

function head(days) {
  const row = document.createElement("div");
  row.className = "cols head-row";
  row.append(cell("cell", ""));
  for (const d of days) {
    const box = cell("cell", "");
    if (sameDay(d, state.now)) box.classList.add("today");
    const dow = document.createElement("div");
    dow.className = "dow";
    dow.textContent = d.toLocaleDateString(undefined, { weekday: "short" });
    const num = document.createElement("div");
    num.textContent = d.getDate();
    box.append(dow, num);
    row.append(box);
  }
  return row;
}

function allDay(days) {
  const row = document.createElement("div");
  row.className = "cols allday-row";
  row.append(cell("label", "all-day"));
  for (const d of days) {
    const box = cell("cell", "");
    for (const task of state.tasks) {
      if (!task.allDay) continue;
      if (!sameDay(dayOf(task), d)) continue;
      const chip = document.createElement("div");
      chip.className = classesFor(task).join(" ");
      chip.style.position = "static";
      chip.textContent = repeats(task) + task.description;
      const activate = () => openPanel(task, chip);
      chip.onclick = activate;
      clickable(chip, activate);
      box.append(chip);
    }
    row.append(box);
  }
  return row;
}

function body(days) {
  const row = document.createElement("div");
  row.className = "cols body";
  const gutter = document.createElement("div");
  gutter.className = "gutter";
  for (let h = 0; h < 24; h++) {
    const tick = document.createElement("div");
    tick.className = "tick";
    tick.textContent = h === 0 ? "" : `${pad(h)}:00`;
    gutter.append(tick);
  }
  row.append(gutter);
  for (const d of days) {
    const col = document.createElement("div");
    col.className = "day";
    col.dataset.date = day(d);
    if ([0, 6].includes(d.getDay())) col.classList.add("weekend");
    for (let h = 0; h < 24; h++) {
      const slot = document.createElement("div");
      slot.className = "slot";
      col.append(slot);
    }
    if (sameDay(d, state.now)) {
      col.classList.add("now");
      col.style.setProperty("--nowtop",
        `${minutesInto(state.now) / 60 * hourPx()}px`);
    }
    col.addEventListener("pointerdown", (ev) => beginCreate(ev, col, d));
    row.append(col);
  }
  return row;
}

function cell(cls, text) {
  const node = document.createElement("div");
  node.className = cls;
  node.textContent = text;
  return node;
}

function hourPx() {
  const slot = grid.querySelector(".slot");
  return slot ? slot.offsetHeight : 48;
}

// Overlapping blocks share the width of their column instead of hiding each
// other. Only a cluster -- a chain of overlaps -- narrows, so one busy hour
// does not squeeze the rest of the day.
function lanes(items) {
  const sorted = [...items].sort((a, b) => a.startMin - b.startMin ||
                                           a.endMin - b.endMin);
  const out = [];
  let cluster = [], ends = [];
  const flush = () => {
    for (const item of cluster) item.width = 100 / ends.length;
    out.push(...cluster);
    cluster = [];
    ends = [];
  };
  for (const item of sorted) {
    if (cluster.length && item.startMin >= Math.max(...ends)) flush();
    let lane = ends.findIndex((end) => end <= item.startMin);
    if (lane < 0) { lane = ends.length; ends.push(item.endMin); }
    else ends[lane] = Math.max(ends[lane], item.endMin);
    item.lane = lane;
    cluster.push(item);
  }
  flush();
  return out;
}

function place(days) {
  const columns = [...grid.querySelectorAll(".day")];
  const perDay = days.map(() => []);
  for (const task of state.tasks) {
    if (task.allDay) continue;
    const index = days.findIndex((d) => sameDay(d, dayOf(task)));
    if (index < 0) continue;
    const { from, to } = spanOf(task);
    const midnight = days[index];
    // Clamped to the column it is drawn in, so a span beginning the evening
    // before -- or running past midnight -- stays inside its own day.
    const startMin = Math.max(0, Math.round(wallMinutes(from, midnight)));
    const endMin = Math.min(24 * 60, Math.round(wallMinutes(to, midnight)));
    perDay[index].push({ task, from, to, startMin, endMin });
  }
  perDay.forEach((items, index) => {
    for (const item of lanes(items)) draw(item, columns, index);
  });
}

function draw(item, columns, index) {
  const { task, from, to, startMin, endMin, lane, width } = item;
  const block = document.createElement("div");
  block.className = classesFor(task).join(" ");
  block.dataset.uuid = task.uuid;
  // Where it is drawn, which is what a drag measures from -- it can differ
  // from the task's own times when the span was clamped to the column.
  block.dataset.startMin = String(startMin);
  block.style.top = `${startMin / 60 * hourPx()}px`;
  block.style.height = `${Math.max(18, (endMin - startMin) / 60 * hourPx())}px`;
  block.style.left = `calc(${lane * width}% + 2px)`;
  block.style.width = `calc(${width}% - 4px)`;
  block.style.right = "auto";

  const when = document.createElement("div");
  when.className = "when";
  when.textContent = `${repeats(task)}${hhmm(from)}–${hhmm(to)}`;
  const what = document.createElement("div");
  what.className = "what";
  what.textContent = task.description;
  block.append(when, what);

  const activate = () => openPanel(task, block);
  clickable(block, activate);
  if (task.virtual) {
    // Nothing to move or resize: Taskwarrior has not created it yet. A click
    // opens its series instead.
    block.title = "projected from its series — not a task yet";
    block.onclick = activate;
  } else {
    const grip = document.createElement("div");
    grip.className = "grip";
    block.append(grip);
    grip.addEventListener("pointerdown", (ev) => beginResize(ev, block, task));
    block.addEventListener("pointerdown", (ev) => beginMove(ev, block, task, columns));
  }
  columns[index].append(block);
}

function drawBacklog() {
  const box = el("backlog");
  box.replaceChildren();
  const count = state.backlogTruncated
    ? `${state.backlog.length} of ${state.backlogTotal}`
    : String(state.backlogTotal);
  el("backlog-title").textContent = `backlog — undated (${count})`;
  for (const task of state.backlog) {
    const chip = document.createElement("div");
    chip.className = "chip";
    if (task.priority) chip.style.borderLeftColor =
      { H: "var(--magenta)", M: "var(--blue)", L: "var(--edge)" }[task.priority];
    const what = document.createElement("div");
    what.textContent = task.description;
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = [task.project, ...(task.tags || []).map((t) => "+" + t)]
      .filter(Boolean).join(" ");
    chip.append(what, meta);
    const activate = () => openPanel(task, chip);
    chip.onclick = activate;
    clickable(chip, activate);
    box.append(chip);
  }
}

// --- dragging -------------------------------------------------------------

// A gesture owns the pointer until it ends, and nothing may re-render the grid
// while one is in flight.
let gesturing = false;

// pointercancel matters as much as pointerup: the browser fires it when the
// captured node goes away, and without it the listeners and the flag above
// would leak, leaving the poll switched off for good.
function capture(node, ev, { move, finish }) {
  gesturing = true;
  const onMove = (e) => move(e);
  const onUp = (e) => done(e, true);
  const onCancel = (e) => done(e, false);
  const done = (e, committed) => {
    gesturing = false;
    node.removeEventListener("pointermove", onMove);
    node.removeEventListener("pointerup", onUp);
    node.removeEventListener("pointercancel", onCancel);
    if (node.hasPointerCapture(ev.pointerId)) node.releasePointerCapture(ev.pointerId);
    finish(e, committed);
  };
  node.setPointerCapture(ev.pointerId);
  node.addEventListener("pointermove", onMove);
  node.addEventListener("pointerup", onUp);
  node.addEventListener("pointercancel", onCancel);
}

function columnUnder(columns, x) {
  return columns.find((c) => {
    const r = c.getBoundingClientRect();
    return x >= r.left && x <= r.right;
  });
}

function beginMove(ev, block, task, columns) {
  if (mutationInFlight || ev.target.classList.contains("grip") || ev.button !== 0) return;
  ev.stopPropagation();
  ev.preventDefault();
  const anchor = dayOf(task);
  const startY = ev.clientY, startX = ev.clientX;
  const originalTop = parseFloat(block.style.top);
  const originalColumn = block.parentElement;
  let moved = false, minutes = 0;

  capture(block, ev, {
    move(e) {
      const dy = e.clientY - startY;
      if (!moved && Math.abs(dy) < 3 && Math.abs(e.clientX - startX) < 3) return;
      moved = true;
      block.classList.add("dragging");
      minutes = snap(dy / hourPx() * 60);
      block.style.top = `${originalTop + minutes / 60 * hourPx()}px`;
      const over = columnUnder(columns, e.clientX);
      if (over && over !== block.parentElement) over.append(block);
    },
    finish(e, committed) {
      block.classList.remove("dragging");
      if (!committed) {
        block.style.top = `${originalTop}px`;
        originalColumn.append(block);
        return;
      }
      if (!moved) { openPanel(task, block); return; }
      const target = new Date(block.parentElement.dataset.date + "T00:00:00");
      // Move the actual anchor, including clipped due-only blocks.
      target.setMinutes(snap(minutesInto(anchor) + minutes));
      const patch = {};
      if (task.scheduled) {
        patch.scheduled = iso(target);
        // Preserve the full duration across days and DST changes.
        if (task.due) patch.due = iso(new Date(+new Date(task.due) + (target - anchor)));
      } else {
        patch.due = iso(target);
      }
      mutate(`/api/task/${task.uuid}`, "POST", patch);
    },
  });
}

function beginResize(ev, block, task) {
  if (mutationInFlight || ev.button !== 0) return;
  ev.stopPropagation();
  ev.preventDefault();
  const column = block.parentElement;
  const startY = ev.clientY;
  const startMin = Number(block.dataset.startMin);
  const startHeight = parseFloat(block.style.height);
  let span = null;

  capture(block, ev, {
    move(e) {
      const px = Math.max(18, startHeight + (e.clientY - startY));
      span = Math.max(MIN_SPAN, snap(px / hourPx() * 60));
      block.style.height = `${span / 60 * hourPx()}px`;
    },
    finish(e, committed) {
      if (!committed || span === null) {
        block.style.height = `${startHeight}px`;
        return;
      }
      // Resizing means "this ends later", which is the due field. It is
      // measured from where the block is drawn, so the bottom edge lands
      // where it was dragged to.
      const end = new Date(column.dataset.date + "T00:00:00");
      end.setMinutes(startMin + span);
      mutate(`/api/task/${task.uuid}`, "POST", { due: iso(end) });
    },
  });
}

function beginCreate(ev, column, when) {
  if (mutationInFlight || ev.button !== 0 || ev.target.closest(".block")) return;
  const rect = column.getBoundingClientRect();
  const startMin = snap((ev.clientY - rect.top) / hourPx() * 60);
  const ghost = document.createElement("div");
  ghost.className = "block ghost";
  ghost.style.top = `${startMin / 60 * hourPx()}px`;
  // The same span a click with no drag commits to, so the ghost never
  // promises one length and creates another.
  let endMin = startMin + DEFAULT_SPAN;
  ghost.style.height = `${DEFAULT_SPAN / 60 * hourPx()}px`;
  column.append(ghost);

  capture(column, ev, {
    move(e) {
      endMin = Math.max(startMin + MIN_SPAN, snap((e.clientY - rect.top) / hourPx() * 60));
      ghost.style.height = `${(endMin - startMin) / 60 * hourPx()}px`;
    },
    finish(e, committed) {
      ghost.remove();
      if (!committed) return;
      const from = new Date(when); from.setMinutes(startMin);
      const to = new Date(when); to.setMinutes(endMin);
      openPanel({ uuid: null, description: "", project: "", tags: [],
                  priority: "", remind: "", recur: "", until: null,
                  scheduled: iso(from), due: iso(to) });
    },
  });
}

// --- detail panel ---------------------------------------------------------

// What opened the panel, so focus has somewhere to go back to when it closes.
let opener = null;
// The scheduled value set aside while repeat is filled in, so clearing repeat
// again gives it back.
let heldScheduled = "";

// What the editor holds decides what it may change:
//   task        a plain task, or one being created
//   occurrence  one occurrence Taskwarrior has created from a series
//   series      the series itself: its template and its pending occurrences
function modeOf(task) {
  if (task.virtual || task.status === "recurring") return "series";
  return task.series ? "occurrence" : "task";
}

// The template behind whatever the editor holds, when it is known.
function seriesOf(task) {
  if (!task) return null;
  if (task.status === "recurring") return task;
  return (task.series && state.series[task.series]) || null;
}

const NOTES = {
  occurrence: "One occurrence of a series. Saving, completing and deleting " +
              "change this occurrence only.",
  series: "Changes reach the series and its pending occurrences; completed " +
          "ones keep their history. A new first due re-times the occurrences " +
          "Taskwarrior has not created yet.",
  repeating: "Each timed occurrence ends at its due time and appears as a 30-minute " +
             "block. Set the first due above to choose when the series starts.",
};

const REPEAT_LABELS = {
  daily: "Daily", weekdays: "Every weekday (Mon–Fri)", weekly: "Weekly",
  biweekly: "Every 2 weeks", fortnight: "Every 2 weeks", monthly: "Monthly",
  bimonthly: "Every 2 months", quarterly: "Every 3 months",
  semiannual: "Every 6 months", annual: "Yearly", yearly: "Yearly",
  biannual: "Every 2 years", biyearly: "Every 2 years",
};
const REPEAT_PRESETS = new Set(["", "daily", "weekdays", "weekly", "biweekly",
                               "monthly", "quarterly", "yearly"]);

function setRepeat(period) {
  const custom = /^([1-9][0-9]{0,2})([dwmqy])$/.exec(period);
  const existing = el("repeat-existing");
  existing.hidden = true;
  existing.disabled = true;
  existing.value = "";
  el("f-repeat-count").value = custom ? custom[1] : "1";
  el("f-repeat-unit").value = custom ? custom[2] : "w";
  if (custom) {
    el("f-recur").value = "custom";
  } else if (REPEAT_PRESETS.has(period)) {
    el("f-recur").value = period;
  } else {
    // Preserve imported aliases and unfamiliar periods on unchanged saves.
    existing.value = period;
    existing.textContent = REPEAT_LABELS[period] || `${period} (existing period)`;
    existing.hidden = false;
    existing.disabled = false;
    el("f-recur").value = period;
  }
}

function repeatValue() {
  const choice = el("f-recur").value;
  return choice === "custom"
    ? el("f-repeat-count").value + el("f-repeat-unit").value : choice;
}

function repeatLabel(period) {
  const custom = /^([1-9][0-9]{0,2})([dwmqy])$/.exec(period);
  if (!custom) return REPEAT_LABELS[period] || period;
  const units = { d: "day", w: "week", m: "month", q: "quarter", y: "year" };
  const unit = units[custom[2]] + (custom[1] === "1" ? "" : "s");
  return `Every ${custom[1]} ${unit}` + (custom[2] === "y" ? " (365 days each)" : "");
}

function repeatSummary() {
  if (!el("f-recur").value) return "";
  const period = repeatValue();
  if (el("f-recur").value === "custom" && !/^[1-9][0-9]{0,2}[dwmqy]$/.test(period)) {
    return "Choose an interval from 1 to 999.";
  }
  const due = el("f-due").value;
  const start = due ? "First due " + new Date(due).toLocaleString(undefined, {
    weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  }) : "Choose a first due date and time above";
  return `${repeatLabel(period)}. ${start}.` +
         (el("f-until").value ? " Ends at the last due above." : " No end date.");
}

function updateMutationControls() {
  const series = state.mode === "series";
  panel.setAttribute("aria-busy", String(mutationInFlight));
  el("new").disabled = mutationInFlight;
  el("save").disabled = mutationInFlight;
  el("close").disabled = mutationInFlight;
  el("done").disabled = mutationInFlight || !state.selected || series;
  el("drop").disabled = mutationInFlight || !state.selected || series;
  el("series-row").hidden = !seriesOf(state.draft);
  el("edit-series").hidden = series;
  el("edit-series").disabled = mutationInFlight;
  el("drop-series").disabled = mutationInFlight;
}

function setMutationBusy(busy) {
  mutationInFlight = busy;
  updateMutationControls();
}

// Taskwarrior repeats a task from its due and copies scheduled onto every
// occurrence unchanged, so anything that repeats is given no scheduled; and
// only a series itself has a period and an end to edit.
function syncRepeat() {
  const mode = state.mode;
  const repeating = mode !== "task" || Boolean(el("f-recur").value.trim());
  const scheduled = el("f-scheduled");
  if (repeating && !scheduled.disabled) {
    heldScheduled = scheduled.value;
    scheduled.value = "";
  } else if (!repeating && scheduled.disabled) {
    scheduled.value = heldScheduled;
  }
  scheduled.disabled = repeating;
  el("scheduled-row").hidden = repeating;
  el("f-due-label").textContent = repeating && mode !== "occurrence" ? "first due" : "due";
  el("f-due").required = repeating;
  el("f-recur").disabled = mode === "occurrence";
  el("repeat-none").disabled = mode === "series";
  el("repeat-custom").hidden = el("f-recur").value !== "custom";
  el("f-repeat-count").disabled = mode === "occurrence";
  el("f-repeat-unit").disabled = mode === "occurrence";
  el("repeat-end").hidden = !repeating;
  el("f-until").disabled = mode === "occurrence" || !repeating;
  el("repeat-summary").textContent = repeatSummary();
  el("f-error").hidden = true;
  el("f-note").textContent =
    NOTES[mode] || (repeating ? NOTES.repeating : "");
}

function openPanel(task, from = null) {
  const mode = modeOf(task);
  // A projected occurrence is not a task yet; what it opens is its series.
  if (task.virtual) task = seriesOf(task) || task;
  opener = from;
  state.mode = mode;
  state.selected = task.uuid;
  state.draft = task;
  el("f-desc").value = task.description || "";
  el("f-project").value = task.project || "";
  el("f-tags").value = (task.tags || []).join(" ");
  el("f-priority").value = task.priority || "";
  el("f-scheduled").value = task.scheduled ? isoMinute(new Date(task.scheduled)) : "";
  el("f-scheduled").disabled = false;
  el("f-due").value = task.due ? isoMinute(new Date(task.due)) : "";
  setRepeat(task.recur || "");
  el("f-until").value = task.until ? isoMinute(new Date(task.until)) : "";
  el("f-remind").value = task.remind || "";
  const period = task.recur ? ` ↻ ${task.recur}` : "";
  el("panel-title").textContent =
    mode === "task" ? (task.uuid ? "task" : "new task") : mode + period;
  el("f-due-label").textContent = mode === "series" ? "first due" : "due";
  syncRepeat();
  updateMutationControls();
  if (!panel.open) panel.showModal();
  el("f-desc").focus();
}

function closePanel() {
  if (mutationInFlight) return;
  if (panel.open) panel.close();
  state.selected = null;
  state.draft = null;
  state.mode = "task";
  updateMutationControls();
  if (opener && opener.isConnected) opener.focus();
  opener = null;
}

function newTask() {
  openPanel({ uuid: null, description: "", project: "", tags: [],
              priority: "", remind: "", recur: "", until: null,
              scheduled: null, due: null }, el("new"));
}

panel.addEventListener("cancel", (ev) => {
  ev.preventDefault();
  closePanel();
});
el("f-recur").addEventListener("input", syncRepeat);
for (const id of ["f-repeat-count", "f-repeat-unit", "f-due", "f-until"]) {
  el(id).addEventListener("input", syncRepeat);
}

function stamp(id) {
  const raw = el(id).value;
  return raw ? raw.length === 16 ? raw + ":00" : raw : "";
}

function fromPanel() {
  const fields = {
    description: el("f-desc").value.trim(),
    project: el("f-project").value.trim(),
    tags: el("f-tags").value.split(/\s+/).filter(Boolean),
    priority: el("f-priority").value,
    due: stamp("f-due"),
    remind: el("f-remind").value.trim(),
  };
  const recur = repeatValue();
  // An occurrence keeps its series' period and end, and whatever scheduled
  // Taskwarrior copied onto it.
  if (state.mode === "occurrence") return fields;
  if (state.mode === "series") {
    return seriesChanges({ ...fields, recur, until: stamp("f-until") });
  }
  if (!recur) return { ...fields, scheduled: stamp("f-scheduled") };
  return { ...fields, scheduled: "", recur, until: stamp("f-until") };
}

// A series edit reaches every pending occurrence, so it carries only what was
// changed: an occurrence renamed on its own keeps its name when the series is
// given a new period.
function seriesChanges(fields) {
  const was = state.draft;
  const minute = (value) => (value ? isoMinute(new Date(value)) : "");
  const before = {
    description: was.description || "", project: was.project || "",
    tags: (was.tags || []).join(" "), priority: was.priority || "",
    remind: was.remind || "", recur: was.recur || "",
    until: minute(was.until), due: minute(was.due),
  };
  const after = { ...fields, tags: fields.tags.join(" "),
                  until: fields.until.slice(0, 16), due: fields.due.slice(0, 16) };
  const changed = {};
  for (const key of Object.keys(before)) {
    if (after[key] !== before[key]) changed[key] = fields[key];
  }
  return changed;
}

function panelError(message, field) {
  el("f-error").textContent = message;
  el("f-error").hidden = false;
  say(message, true);
  el(field).focus();
}

el("save").onclick = async () => {
  if (state.mode !== "occurrence" && el("f-recur").value === "custom" &&
      !/^[1-9][0-9]{0,2}[dwmqy]$/.test(repeatValue())) {
    panelError("Choose a whole-number interval from 1 to 999.", "f-repeat-count");
    return;
  }
  const body = fromPanel();
  if ("description" in body && !body.description) {
    panelError("A task needs a description.", "f-desc");
    return;
  }
  if ((repeatValue() || state.mode !== "task") && !el("f-due").value) {
    panelError("A recurring task needs a due date to repeat from.", "f-due");
    return;
  }
  if (state.mode !== "occurrence" && repeatValue() && el("f-until").value &&
      stamp("f-until") < stamp("f-due")) {
    panelError("The last due must be on or after the first due.", "f-until");
    return;
  }
  let ok;
  if (state.mode === "series") {
    ok = Object.keys(body).length === 0 ||
         await mutate(`/api/task/${state.selected}/series`, "POST", body);
  } else if (state.selected) {
    ok = await mutate(`/api/task/${state.selected}`, "POST", body);
  } else {
    ok = await mutate("/api/tasks", "POST", body);
  }
  if (ok) closePanel();
  else {
    el("f-error").textContent = el("state").textContent;
    el("f-error").hidden = false;
  }
};
el("close").onclick = closePanel;
el("done").onclick = async () => {
  if (state.selected && await mutate(`/api/task/${state.selected}/done`, "POST")) closePanel();
};
el("drop").onclick = async () => {
  if (!state.selected) return;
  const what = state.mode === "occurrence" ? "occurrence" : "task";
  if (!confirm(`Delete this ${what}?`)) return;
  if (await mutate(`/api/task/${state.selected}/delete`, "POST")) closePanel();
};
el("edit-series").onclick = () => {
  const template = seriesOf(state.draft);
  if (template && !mutationInFlight) openPanel(template, opener);
};
el("drop-series").onclick = async () => {
  const template = seriesOf(state.draft);
  if (!template) return;
  if (!confirm("Delete this series and its pending occurrences? " +
               "Completed ones are kept.")) return;
  if (await mutate(`/api/task/${template.uuid}/delete-series`, "POST")) closePanel();
};

// --- navigation -----------------------------------------------------------

// The frame and the week label move at once; the blocks for that week follow,
// because the server only sends the window being looked at.
function showWeek(anchor) {
  viewGeneration += 1;
  state.anchor = anchor;
  render();
  load();
}
function shift(weeks) { showWeek(addDays(state.anchor, weeks * 7)); }

el("prev").onclick = () => shift(-1);
el("next").onclick = () => shift(1);
el("today").onclick = () => showWeek(startOfWeek(new Date()));
el("new").onclick = newTask;
el("refresh").onclick = load;

document.addEventListener("keydown", (ev) => {
  if (panel.open) {
    if (ev.key === "Escape") {
      ev.preventDefault();
      closePanel();
    }
    return;
  }
  if (ev.key === "h") shift(-1);
  else if (ev.key === "l") shift(1);
  else if (ev.key === "t") showWeek(startOfWeek(new Date()));
  else if (ev.key === "r") load();
  else if (ev.key === "n") newTask();
  else if (ev.key === "Escape") closePanel();
});

// Someone else -- taskwarrior-tui, the CLI -- may be writing to the same
// database, so re-read on a slow tick rather than trusting our own last write.
load();
connectSession();
setInterval(() => {
  if (gesturing || panel.open || mutationInFlight || loadController) return;
  load();
}, 15000);
