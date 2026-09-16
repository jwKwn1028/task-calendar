"use strict";

const TOKEN = document.body.dataset.token;
const SNAP = 15;              // minutes; matches how coarsely one actually plans
const DEFAULT_SPAN = 30;      // minutes given to a task carrying only one time
const MIN_SPAN = 15;

const el = (id) => document.getElementById(id);
const grid = el("grid");
const panel = el("panel");

let state = { anchor: startOfWeek(new Date()), tasks: [], backlog: [],
              now: new Date(), selected: null, draft: null };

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
function snap(min) { return Math.round(min / SNAP) * SNAP; }
function hhmm(d) { return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }

// --- api ------------------------------------------------------------------

async function api(path, method = "GET", body) {
  const headers = { "X-Task-Calendar-Token": TOKEN };
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(path, {
    method, headers,
    body: body ? JSON.stringify(body) : undefined,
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
  try {
    absorb(await api(`/api/tasks?${weekWindow()}`));
    say("");
  } catch (err) { say(err.message, true); }
}

async function mutate(path, method, body) {
  try {
    say("…");
    const sep = path.includes("?") ? "&" : "?";
    absorb(await api(`${path}${sep}${weekWindow()}`, method, body));
    say("");
    return true;
  } catch (err) { say(err.message, true); await load(); return false; }
}

function absorb(data) {
  state.tasks = data.tasks;
  state.backlog = data.backlog;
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
  return out;
}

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
      chip.textContent = task.description;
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
    const startMin = Math.max(0, Math.round((from - midnight) / 60000));
    const endMin = Math.min(24 * 60, Math.round((to - midnight) / 60000));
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
  when.textContent = `${hhmm(from)}–${hhmm(to)}`;
  const what = document.createElement("div");
  what.className = "what";
  what.textContent = task.description;
  const grip = document.createElement("div");
  grip.className = "grip";
  block.append(when, what, grip);

  clickable(block, () => openPanel(task, block));
  grip.addEventListener("pointerdown", (ev) => beginResize(ev, block, task));
  block.addEventListener("pointerdown", (ev) => beginMove(ev, block, task, columns));
  columns[index].append(block);
}

function drawBacklog() {
  const box = el("backlog");
  box.replaceChildren();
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
  if (ev.target.classList.contains("grip") || ev.button !== 0) return;
  ev.stopPropagation();
  ev.preventDefault();
  const { from, to } = spanOf(task);
  const startY = ev.clientY, startX = ev.clientX;
  const startMin = Number(block.dataset.startMin);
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
      const newFrom = new Date(target);
      newFrom.setMinutes(snap(startMin + minutes));
      // The logical length is carried across, so dragging a span that was
      // drawn clamped to its column cannot silently shorten it.
      const newTo = new Date(+newFrom + (to - from));
      const patch = {};
      if (task.scheduled) {
        patch.scheduled = iso(newFrom);
        if (task.due) patch.due = iso(newTo);
      } else {
        patch.due = iso(newTo);
      }
      mutate(`/api/task/${task.uuid}`, "POST", patch);
    },
  });
}

function beginResize(ev, block, task) {
  if (ev.button !== 0) return;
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
  if (ev.button !== 0 || ev.target.closest(".block")) return;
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
                  priority: "", remind: "", scheduled: iso(from), due: iso(to) });
    },
  });
}

// --- detail panel ---------------------------------------------------------

// What opened the panel, so focus has somewhere to go back to when it closes.
let opener = null;

function openPanel(task, from = null) {
  opener = from;
  state.selected = task.uuid;
  state.draft = task;
  el("f-desc").value = task.description || "";
  el("f-project").value = task.project || "";
  el("f-tags").value = (task.tags || []).join(" ");
  el("f-priority").value = task.priority || "";
  el("f-scheduled").value = task.scheduled ? isoMinute(new Date(task.scheduled)) : "";
  el("f-due").value = task.due ? isoMinute(new Date(task.due)) : "";
  el("f-remind").value = task.remind || "";
  panel.querySelector("h2").textContent = task.uuid ? "task" : "new task";
  el("done").disabled = !task.uuid;
  el("drop").disabled = !task.uuid;
  panel.classList.add("open");
  // The closed panel is only slid off-screen, so it has to be taken out of the
  // tab order explicitly -- otherwise Tab walks into an invisible form.
  panel.removeAttribute("inert");
  panel.setAttribute("aria-hidden", "false");
  el("f-desc").focus();
}

function closePanel() {
  panel.classList.remove("open");
  panel.setAttribute("inert", "");
  panel.setAttribute("aria-hidden", "true");
  state.selected = null;
  state.draft = null;
  if (opener && opener.isConnected) opener.focus();
  opener = null;
}

function fromPanel() {
  const stamp = (id) => {
    const raw = el(id).value;
    return raw ? raw.length === 16 ? raw + ":00" : raw : "";
  };
  return {
    description: el("f-desc").value.trim(),
    project: el("f-project").value.trim(),
    tags: el("f-tags").value.split(/\s+/).filter(Boolean),
    priority: el("f-priority").value,
    scheduled: stamp("f-scheduled"),
    due: stamp("f-due"),
    remind: el("f-remind").value.trim(),
  };
}

el("save").onclick = async () => {
  const body = fromPanel();
  if (!body.description) { say("a task needs a description", true); return; }
  const ok = state.selected
    ? await mutate(`/api/task/${state.selected}`, "POST", body)
    : await mutate("/api/tasks", "POST", body);
  if (ok) closePanel();
};
el("close").onclick = closePanel;
el("done").onclick = async () => {
  if (state.selected && await mutate(`/api/task/${state.selected}/done`, "POST")) closePanel();
};
el("drop").onclick = async () => {
  if (!state.selected) return;
  if (!confirm("Delete this task?")) return;
  if (await mutate(`/api/task/${state.selected}/delete`, "POST")) closePanel();
};

// --- navigation -----------------------------------------------------------

// The frame and the week label move at once; the blocks for that week follow,
// because the server only sends the window being looked at.
function showWeek(anchor) {
  state.anchor = anchor;
  render();
  load();
}
function shift(weeks) { showWeek(addDays(state.anchor, weeks * 7)); }

el("prev").onclick = () => shift(-1);
el("next").onclick = () => shift(1);
el("today").onclick = () => showWeek(startOfWeek(new Date()));
el("refresh").onclick = load;

document.addEventListener("keydown", (ev) => {
  if (panel.contains(ev.target)) {
    if (ev.key === "Escape") closePanel();
    return;
  }
  if (ev.key === "h") shift(-1);
  else if (ev.key === "l") shift(1);
  else if (ev.key === "t") showWeek(startOfWeek(new Date()));
  else if (ev.key === "r") load();
  else if (ev.key === "Escape") closePanel();
});

// Someone else -- taskwarrior-tui, the CLI -- may be writing to the same
// database, so re-read on a slow tick rather than trusting our own last write.
load();
setInterval(() => {
  if (gesturing || panel.classList.contains("open")) return;
  load();
}, 15000);
