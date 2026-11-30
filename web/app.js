"use strict";

const TOKEN = document.body.dataset.token;
const SNAP = 15;              // minutes
const DEFAULT_SPAN = 30;      // minutes
const MIN_SPAN = 15;
const MONTH_VISIBLE = 4;
const TAG_SUGGESTIONS = 12;
const HINTS = {
  week: "drag to move · drag the bottom edge to set due · new task or drag empty " +
        "space to create · click to edit · set repeat for a series",
  month: "click a task to edit · + to add on a date · click a date for its week · " +
         "w / m to switch view",
};

const el = (id) => document.getElementById(id);
const grid = el("grid");
const panel = el("panel");

let state = { anchor: startOfWeek(new Date()), focusDate: new Date(), view: "week",
              projectFilter: "", tagFilter: "", projects: [], tags: [], tasks: [], backlog: [],
              backlogTotal: 0, backlogTruncated: false, backlogFilter: { project: "", tag: "" },
              series: {}, now: new Date(), selected: null, draft: null, mode: "task" };

let viewGeneration = 0;
let loadGeneration = 0;
let loadController = null;
let mutationInFlight = false;

// Server pulses detect closed browsers without background-tab timers.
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
    // Retry within the server's reload grace period.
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

// Time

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
function startOfMonth(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
function calendarDays() {
  const first = state.view === "month" ? startOfWeek(state.anchor) : state.anchor;
  const end = state.view === "month"
    ? addDays(startOfWeek(new Date(state.anchor.getFullYear(), state.anchor.getMonth() + 1, 0)), 7)
    : addDays(first, 7);
  const days = [];
  for (let d = first; d < end; d = addDays(d, 1)) days.push(d);
  return days;
}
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

// API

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

// Include a day on either side for spans anchored outside the view.
function calendarWindow() {
  const days = calendarDays();
  return `from=${day(addDays(days[0], -1))}&to=${day(addDays(days[days.length - 1], 1))}`;
}
function calendarQuery() {
  const params = new URLSearchParams(calendarWindow());
  if (state.projectFilter) params.set("project", state.projectFilter);
  if (state.tagFilter) params.set("tag", state.tagFilter);
  return params.toString();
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
    const data = await api(`/api/tasks?${calendarQuery()}`, "GET", undefined,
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
  const window = calendarQuery();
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
  const applied = data.backlogFilter || {};
  state.backlogFilter = { project: applied.project || "", tag: applied.tag || "" };
  state.series = Object.fromEntries((data.series || []).map((s) => [s.uuid, s]));
  const known = [...data.tasks, ...data.backlog, ...Object.values(state.series)];
  // History and series names stay selectable without increasing active counts.
  const choices = (values, field) => {
    const counts = new Map(names(known, field).map((name) => [name, 0]));
    for (const { name, count } of values) counts.set(name, count);
    return [...counts].sort(([a], [b]) => a.localeCompare(b))
      .map(([name, count]) => ({ name, count }));
  };
  state.projects = choices(data.projects || [], "project");
  state.tags = choices(data.tags || [], "tags");
  state.now = new Date(data.now);
  // Rendering during a gesture would detach the captured node.
  if (!gesturing) render();
}

// Geometry

function spanOf(task) {
  const scheduled = task.scheduled ? new Date(task.scheduled) : null;
  const due = task.due ? new Date(task.due) : null;
  if (scheduled && due && due > scheduled) return { from: scheduled, to: due };
  if (scheduled) return { from: scheduled, to: new Date(+scheduled + DEFAULT_SPAN * 60000) };
  return { from: new Date(+due - DEFAULT_SPAN * 60000), to: due };
}

// Due-only tasks belong to their due date even when their lead-in crosses midnight.
function dayOf(task) { return new Date(task.scheduled || task.due); }

function classesFor(task) {
  const out = ["block"];
  const due = task.due ? new Date(task.due) : null;
  if (task.status === "completed") out.push("done");
  else if (due && due < state.now) out.push("overdue");
  else if (due && sameDay(due, state.now)) out.push("duetoday");
  else out.push("scheduled");
  if ((task.tags || []).includes("next")) out.push("next");
  if (task.priority) out.push("prio-" + task.priority);
  if (task.virtual) out.push("virtual");
  return out;
}

function repeats(task) { return task.recur ? "↻ " : ""; }

function taskMeta(task) {
  return [task.project, ...(task.tags || []).map((tag) => "+" + tag)]
    .filter(Boolean).join(" ");
}

function addTaskMeta(node, task) {
  const meta = taskMeta(task);
  if (meta) node.append(cell("meta", meta));
  const times = ["scheduled", "due"].filter((field) => task[field]).map((field) => {
    const date = new Date(task[field]);
    const time = task.allDay && minutesInto(date) === 0 ? "all-day" : hhmm(date);
    return `${field} ${day(date)} ${time}`;
  });
  const label = [repeats(task) + task.description, ...times, meta].filter(Boolean).join(" · ");
  node.title = label + (task.virtual ? " · projected from its series — not a task yet" : "");
  node.setAttribute("aria-label", node.title);
}

function matchesFilters(task) {
  return (!state.projectFilter || task.project === state.projectFilter) &&
    (!state.tagFilter || (task.tags || []).includes(state.tagFilter));
}

function names(tasks, field) {
  const out = new Set();
  for (const task of tasks) {
    for (const name of field === "tags" ? (task.tags || []) : [task.project]) {
      if (name) out.add(name);
    }
  }
  return [...out];
}

// Preserve list scroll and keyboard position when options have not changed.
function unchanged(node, value) {
  const signature = JSON.stringify(value);
  if (node.dataset.signature === signature) return true;
  node.dataset.signature = signature;
  return false;
}

// Avoid repeated live-region announcements on polling.
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function filterOptions(id, values, selected, label) {
  const select = el(id);
  const options = [{ name: "", count: null }, ...values];
  if (selected && !values.some((v) => v.name === selected)) {
    options.push({ name: selected, count: 0 });
  }
  if (!unchanged(select, options)) {
    select.replaceChildren(...options.map(({ name, count }) => {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name ? `${name} (${count})` : label;
      option.title = option.textContent;
      return option;
    }));
  }
  if (select.value !== selected) select.value = selected;
}

function drawFilters(byDay) {
  filterOptions("filter-project", state.projects, state.projectFilter, "All projects");
  filterOptions("filter-tag", state.tags, state.tagFilter, "All tags");
  el("clear-filters").hidden = !state.projectFilter && !state.tagFilter;
  let count = 0;
  for (const tasks of byDay.values()) count += tasks.length;
  const selected = [state.projectFilter, state.tagFilter && "+" + state.tagFilter].filter(Boolean);
  setText(el("filter-summary"),
    `${selected.length ? selected.join(" · ") + " · " : ""}${count} calendar task${count === 1 ? "" : "s"}`);
  const projects = state.projects.map(({ name }) => name);
  if (!unchanged(el("project-options"), projects)) {
    el("project-options").replaceChildren(...projects.map((name) => {
      const option = document.createElement("option");
      option.value = name;
      return option;
    }));
  }
  drawTagSuggestions();
}

function typedTags() {
  return el("f-tags").value.split(/\s+/).map((tag) => tag.replace(/^\+/, "")).filter(Boolean);
}

function partialTag() {
  const value = el("f-tags").value;
  if (/\s$/.test(value)) return "";
  const word = value.split(/\s+/).at(-1).replace(/^\+/, "");
  return state.tags.some(({ name }) => name === word) ? "" : word;
}

function tagSuggestions() {
  const typed = new Set(typedTags());
  const partial = partialTag().toLowerCase();
  const prefix = ({ name }) => Number(name.toLowerCase().startsWith(partial));
  return state.tags
    .filter(({ name }) => !typed.has(name) && name.toLowerCase().includes(partial))
    .sort((a, b) => prefix(b) - prefix(a) || b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, TAG_SUGGESTIONS);
}

function drawTagSuggestions() {
  const suggestions = tagSuggestions().map(({ name }) => name);
  if (unchanged(el("editor-tags"), [suggestions, mutationInFlight])) return;
  el("editor-tags").replaceChildren(...suggestions.map((name) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "+" + name;
    button.disabled = mutationInFlight;
    button.onclick = () => {
      const tags = typedTags();
      if (partialTag()) tags.pop();
      if (!tags.includes(name)) tags.push(name);
      el("f-tags").value = tags.join(" ") + " ";
      drawTagSuggestions();
      el("f-tags").focus();
    };
    return button;
  }));
}

// Focus

// Stable keys reconnect focus and editor openers after rendering.
let focusable = new Map();

function trackFocus(node, key) {
  node.dataset.focusKey = key;
  focusable.set(key, node);
}

// A projected occurrence shares its series' uuid; its due tells them apart.
function taskKey(task) {
  return task.virtual ? `task:${task.uuid}@${task.due}` : `task:${task.uuid}`;
}

function focusKey(node) {
  const key = node && node.dataset && node.dataset.focusKey;
  return key && focusable.get(key) === node ? key : null;
}

function refocus(key, preventScroll = false) {
  const node = key && focusable.get(key);
  if (!node || !node.isConnected) return false;
  node.focus({ preventScroll });
  return true;
}

function clickable(node, activate) {
  node.tabIndex = 0;
  node.setAttribute("role", "button");
  node.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    ev.preventDefault();
    activate();
  });
}

// Rendering

function tasksByDay(days) {
  const out = new Map(days.map((d) => [day(d), []]));
  for (const task of state.tasks) {
    if (state.view === "month" && task.status === "completed") continue;
    if (!matchesFilters(task)) continue;
    const list = out.get(day(dayOf(task)));
    if (list) list.push(task);
  }
  return out;
}

function render() {
  const held = focusKey(document.activeElement);
  focusable = new Map();
  const days = calendarDays();
  const byDay = tasksByDay(days);
  const last = days[days.length - 1];
  const month = (d) => d.toLocaleDateString(undefined, { month: "short" });
  const monthly = state.view === "month";
  el("range").textContent = monthly
    ? state.anchor.toLocaleDateString(undefined, { month: "long", year: "numeric" })
    : `${month(days[0])} ${days[0].getDate()} – ${month(last)} ${last.getDate()}, ${last.getFullYear()}`;
  for (const view of ["week", "month"]) {
    el("view-" + view).setAttribute("aria-pressed", String(state.view === view));
  }
  for (const [id, label, key] of [["prev", "Previous", "h"], ["next", "Next", "l"]]) {
    el(id).setAttribute("aria-label", `${label} ${state.view}`);
    el(id).title = `${label} ${state.view} (${key})`;
  }
  el("today").title = `This ${state.view} (t)`;
  grid.setAttribute("aria-label", monthly ? "Month calendar" : "Week calendar");
  grid.classList.toggle("monthly", monthly);
  setText(el("hint"), HINTS[state.view]);
  drawFilters(byDay);
  drawBacklog();
  if (monthly) {
    grid.replaceChildren(drawMonth(days, byDay));
  } else {
    grid.replaceChildren(head(days), allDay(days, byDay), body(days));
    place(days, byDay);
    if (!grid.dataset.scrolled) {
      grid.scrollTop = Math.max(0, (8 * hourPx()) - 20);
      grid.dataset.scrolled = "1";
    }
  }
  if (held) refocus(held, true);
}

function monthTime(task) {
  if (task.allDay) return "all-day";
  return task.scheduled ? hhmm(new Date(task.scheduled)) : `due ${hhmm(new Date(task.due))}`;
}

function drawMonth(days, byDay) {
  const month = cell("month-grid", "");
  const weekdays = cell("month-weekdays", "");
  for (const d of days.slice(0, 7)) {
    weekdays.append(cell("cell", d.toLocaleDateString(undefined, { weekday: "short" })));
  }
  month.append(weekdays);
  const dates = cell("month-dates", "");
  for (const d of days) {
    const key = day(d);
    const box = cell("month-day", "");
    box.dataset.date = key;
    if (d.getMonth() !== state.anchor.getMonth()) box.classList.add("outside");
    if ([0, 6].includes(d.getDay())) box.classList.add("weekend");
    if (sameDay(d, state.now)) box.classList.add("today");
    const header = cell("month-day-head", "");
    const date = document.createElement("button");
    date.type = "button";
    date.className = "month-date";
    date.textContent = d.getDate() === 1
      ? d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) : String(d.getDate());
    date.title = `Open week of ${key}`;
    const fullDate = d.toLocaleDateString(undefined, { dateStyle: "full" });
    date.setAttribute("aria-label", `${fullDate} — open week`);
    if (sameDay(d, state.now)) date.setAttribute("aria-current", "date");
    date.onclick = () => showWeek(d);
    trackFocus(date, `date:${key}`);
    const add = document.createElement("button");
    add.type = "button";
    add.className = "month-add";
    add.textContent = "+";
    add.title = `New task on ${key}`;
    add.setAttribute("aria-label", add.title);
    add.onclick = () => newTask(d, add);
    trackFocus(add, `add:${key}`);
    header.append(date, add);
    box.append(header);
    const tasks = [...byDay.get(key)]
      .sort((a, b) => Number(Boolean(b.allDay)) - Number(Boolean(a.allDay)) ||
        dayOf(a) - dayOf(b) || a.description.localeCompare(b.description));
    const shown = tasks.length > MONTH_VISIBLE ? tasks.slice(0, MONTH_VISIBLE - 1) : tasks;
    for (const task of shown) {
      const block = cell(classesFor(task).join(" ") + " month-task", "");
      block.dataset.uuid = task.uuid;
      block.append(cell("when", repeats(task) + monthTime(task)),
                   cell("what", task.description));
      addTaskMeta(block, task);
      const activate = () => openPanel(task, block);
      block.onclick = activate;
      clickable(block, activate);
      trackFocus(block, taskKey(task));
      box.append(block);
    }
    const hidden = tasks.length - shown.length;
    if (hidden) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "month-more";
      more.textContent = `+${hidden} more`;
      more.title = `Open week of ${key} to see all ${tasks.length} tasks`;
      more.setAttribute("aria-label", `${hidden} more tasks on ${fullDate} — open week`);
      more.onclick = () => showWeek(d);
      trackFocus(more, `more:${key}`);
      box.append(more);
    }
    dates.append(box);
  }
  month.append(dates);
  return month;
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
    num.className = "date";
    num.textContent = d.getDate();
    box.append(dow, num);
    row.append(box);
  }
  return row;
}

function allDay(days, byDay) {
  const row = document.createElement("div");
  row.className = "cols allday-row";
  row.append(cell("label", "all-day"));
  for (const d of days) {
    const box = cell("cell", "");
    for (const task of byDay.get(day(d))) {
      if (!task.allDay) continue;
      const chip = document.createElement("div");
      chip.className = classesFor(task).join(" ");
      chip.style.position = "static";
      chip.append(cell("what", repeats(task) + task.description));
      addTaskMeta(chip, task);
      const activate = () => openPanel(task, chip);
      chip.onclick = activate;
      clickable(chip, activate);
      trackFocus(chip, taskKey(task));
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

// Only connected groups of overlapping blocks share column width.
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

function place(days, byDay) {
  const columns = [...grid.querySelectorAll(".day")];
  const hourHeight = hourPx();
  days.forEach((midnight, index) => {
    const items = [];
    for (const task of byDay.get(day(midnight))) {
      if (task.allDay) continue;
      const { from, to } = spanOf(task);
      // Clip spans to their anchoring day.
      const startMin = Math.max(0, Math.round(wallMinutes(from, midnight)));
      const endMin = Math.min(24 * 60, Math.round(wallMinutes(to, midnight)));
      items.push({ task, from, to, startMin, endMin });
    }
    for (const item of lanes(items)) draw(item, columns, index, hourHeight);
  });
}

function draw(item, columns, index, hourHeight) {
  const { task, from, to, startMin, endMin, lane, width } = item;
  const block = document.createElement("div");
  block.className = classesFor(task).join(" ");
  block.dataset.uuid = task.uuid;
  // Drag geometry uses the clipped span; task times may extend past midnight.
  block.dataset.startMin = String(startMin);
  block.style.top = `${startMin / 60 * hourHeight}px`;
  block.style.height = `${Math.max(18, (endMin - startMin) / 60 * hourHeight)}px`;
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
  addTaskMeta(block, task);

  const activate = () => openPanel(task, block);
  clickable(block, activate);
  trackFocus(block, taskKey(task));
  if (task.virtual) {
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
  const filtered = Boolean(state.projectFilter || state.tagFilter);
  // Narrow stale backlog data until the server returns the selected filter.
  const current = state.backlogFilter.project === state.projectFilter &&
                  state.backlogFilter.tag === state.tagFilter;
  const tasks = state.backlog.filter(matchesFilters);
  const total = state.backlogTruncated
    ? `${state.backlog.length} of ${state.backlogTotal}`
    : String(state.backlogTotal);
  const count = current ? total + (filtered ? " matching" : "") : "updating…";
  setText(el("backlog-title"), `backlog — undated (${count})`);
  for (const task of tasks) {
    const chip = document.createElement("div");
    chip.className = "chip";
    if (task.priority) chip.style.borderLeftColor =
      { H: "var(--magenta)", M: "var(--blue)", L: "var(--edge)" }[task.priority];
    const what = document.createElement("div");
    what.textContent = task.description;
    chip.append(what);
    addTaskMeta(chip, task);
    const activate = () => openPanel(task, chip);
    chip.onclick = activate;
    clickable(chip, activate);
    trackFocus(chip, taskKey(task));
    box.append(chip);
  }
  if (current && filtered && !tasks.length) box.append(cell("note", "No matching undated tasks."));
}

// Dragging

let gesturing = false;

// Cancellation must release listeners and resume polling just like pointerup.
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
      // Resize from the drawn edge, which may be clipped.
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
  // Keep the preview consistent with the span created by a click.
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

// Editor

let opener = null;
let openerKey = null;
let heldScheduled = "";

// Modes: task, occurrence, or series (template and pending occurrences).
function modeOf(task) {
  if (task.virtual || task.status === "recurring") return "series";
  return task.series ? "occurrence" : "task";
}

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
  drawTagSuggestions();
}

// Recurrence advances due but copies scheduled unchanged; only series edit the period.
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
  if (task.virtual) task = seriesOf(task) || task;
  opener = from;
  openerKey = (from && from.dataset && from.dataset.focusKey) || null;
  state.mode = mode;
  state.selected = task.uuid;
  state.draft = task;
  el("f-desc").value = task.description || "";
  el("f-project").value = task.project || "";
  el("f-tags").value = (task.tags || []).join(" ");
  drawTagSuggestions();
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
  else refocus(openerKey);
  opener = null;
  openerKey = null;
}

function newTask(date = null, from = el("new")) {
  openPanel({ uuid: null, description: "", project: "", tags: [],
              priority: "", remind: "", recur: "", until: null,
              scheduled: null, due: date ? iso(date) : null }, from);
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
    tags: typedTags(),
    priority: el("f-priority").value,
    due: stamp("f-due"),
    remind: el("f-remind").value.trim(),
  };
  const recur = repeatValue();
  // Preserve recurrence fields inherited by an occurrence.
  if (state.mode === "occurrence") return fields;
  if (state.mode === "series") {
    return seriesChanges({ ...fields, recur, until: stamp("f-until") });
  }
  if (!recur) return { ...fields, scheduled: stamp("f-scheduled") };
  return { ...fields, scheduled: "", recur, until: stamp("f-until") };
}

// Send only changed fields so series edits preserve occurrence overrides.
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

// Navigation

function setPeriod(date, view) {
  if (state.view !== view) {
    delete grid.dataset.scrolled;
    grid.scrollTop = 0;
  }
  state.view = view;
  state.focusDate = new Date(date);
  state.anchor = view === "month" ? startOfMonth(date) : startOfWeek(date);
}

function viewChanged() {
  viewGeneration += 1;
  saveHash();
  if (!gesturing) render();
  load();
}

function showPeriod(date, view = state.view) {
  if (gesturing) return;
  setPeriod(date, view);
  viewChanged();
}
function showWeek(anchor) { showPeriod(anchor, "week"); }
function setFilters(project, tag) {
  state.projectFilter = project;
  state.tagFilter = tag;
  viewChanged();
}

// URL state

function parseDay(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text || "");
  if (!match) return null;
  const out = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return day(out) === text ? out : null;
}

function readHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  setPeriod(parseDay(params.get("date")) || new Date(),
            params.get("view") === "month" ? "month" : "week");
  state.projectFilter = params.get("project") || "";
  state.tagFilter = params.get("tag") || "";
}

// Omit the current period so a later reload still follows today.
function saveHash() {
  const params = new URLSearchParams();
  if (state.view !== "week") params.set("view", state.view);
  const today = new Date();
  const current = state.view === "month" ? startOfMonth(today) : startOfWeek(today);
  if (!sameDay(state.anchor, current)) params.set("date", day(state.focusDate));
  if (state.projectFilter) params.set("project", state.projectFilter);
  if (state.tagFilter) params.set("tag", state.tagFilter);
  const hash = params.toString() ? `#${params}` : "";
  if (location.hash === hash) return;
  try {
    history.replaceState(null, "", hash || location.pathname + location.search);
  } catch (err) {
    // URL persistence is optional.
  }
}
function setView(view) {
  if (state.view !== view) showPeriod(state.focusDate, view);
}
function shift(steps) {
  showPeriod(state.view === "month"
    ? new Date(state.anchor.getFullYear(), state.anchor.getMonth() + steps, 1)
    : addDays(state.anchor, steps * 7));
}

el("prev").onclick = () => shift(-1);
el("next").onclick = () => shift(1);
el("today").onclick = () => showPeriod(new Date());
el("view-week").onclick = () => setView("week");
el("view-month").onclick = () => setView("month");
el("new").onclick = () => newTask();
el("refresh").onclick = load;
el("filter-project").addEventListener("change", () =>
  setFilters(el("filter-project").value, state.tagFilter));
el("filter-tag").addEventListener("change", () =>
  setFilters(state.projectFilter, el("filter-tag").value));
el("clear-filters").onclick = () => {
  setFilters("", "");
  el("filter-project").focus();
};
el("f-tags").addEventListener("input", drawTagSuggestions);
window.addEventListener("hashchange", () => {
  if (gesturing) return;
  readHash();
  viewChanged();
});

document.addEventListener("keydown", (ev) => {
  if (panel.open) {
    if (ev.key === "Escape") {
      ev.preventDefault();
      closePanel();
    }
    return;
  }
  if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.target?.isContentEditable ||
      ["INPUT", "TEXTAREA", "SELECT"].includes(ev.target?.tagName)) return;
  if (ev.key === "h") shift(-1);
  else if (ev.key === "l") shift(1);
  else if (ev.key === "t") showPeriod(new Date());
  else if (ev.key === "w") setView("week");
  else if (ev.key === "m") setView("month");
  else if (ev.key === "r") load();
  else if (ev.key === "n") newTask();
  else if (ev.key === "Escape") closePanel();
});

// Pick up external edits when no editor or gesture is active.
function refreshIfIdle() {
  if (document.hidden || gesturing || panel.open || mutationInFlight || loadController) return;
  return load();
}

readHash();
render();
load();
connectSession();
document.addEventListener("visibilitychange", refreshIfIdle);
setInterval(refreshIfIdle, 15000);
