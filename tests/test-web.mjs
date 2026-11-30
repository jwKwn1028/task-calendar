#!/usr/bin/env node
// Run the shipped classic script in a VM with a minimal DOM.

// Set the zone before constructing fixture dates.
process.env.TZ = "Asia/Seoul";

import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOUR_PX = 48;

let focused = null;

function descendants(node) {
  return node.children.flatMap((child) => [child, ...descendants(child)]);
}

function matches(node, selector) {
  if (selector.startsWith(".")) {
    return node.className.split(/\s+/).includes(selector.slice(1));
  }
  if (/^[a-z][\w-]*$/i.test(selector)) {
    return node.tagName === selector.toUpperCase();
  }
  throw new Error(`the fake document cannot match ${selector}`);
}

function makeNode(tagName = "div") {
  const node = {
    tagName: tagName.toUpperCase(),
    children: [],
    parentElement: null,
    dataset: {},
    attributes: {},
    listeners: {},
    className: "",
    textContent: "",
    value: "",
    disabled: false,
    open: false,
    tabIndex: -1,
    scrollTop: 0,
    offsetHeight: HOUR_PX,

    get isConnected() {
      let at = node;
      while (at.parentElement) at = at.parentElement;
      return at === body || byId.get(at.id) === at;
    },
    style: { setProperty(name, value) { this[name] = value; } },

    get classList() {
      const classes = () => node.className.split(/\s+/).filter(Boolean);
      const write = (list) => { node.className = list.join(" "); };
      return {
        add: (...names) => write([...new Set([...classes(), ...names])]),
        remove: (...names) => write(classes().filter((c) => !names.includes(c))),
        contains: (name) => classes().includes(name),
        toggle: (name, on) =>
          (on ? node.classList.add(name) : node.classList.remove(name)),
      };
    },

    append(...nodes) {
      for (const child of nodes) {
        child.remove();
        child.parentElement = node;
        node.children.push(child);
      }
    },
    replaceChildren(...nodes) {
      for (const child of node.children) child.parentElement = null;
      node.children = [];
      node.append(...nodes);
    },
    remove() {
      const siblings = node.parentElement && node.parentElement.children;
      if (siblings) siblings.splice(siblings.indexOf(node), 1);
      node.parentElement = null;
    },
    addEventListener(name, fn) { (node.listeners[name] ||= []).push(fn); },
    removeEventListener(name, fn) {
      const list = node.listeners[name] || [];
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
    setAttribute(name, value) { node.attributes[name] = String(value); },
    getAttribute(name) { return name in node.attributes ? node.attributes[name] : null; },
    removeAttribute(name) { delete node.attributes[name]; },
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture() { return false; },
    focus() { focused = node; },
    showModal() {
      node.open = true;
      node.setAttribute("open", "");
    },
    close() {
      node.open = false;
      node.removeAttribute("open");
    },
    getBoundingClientRect() { return { top: 0, left: 0, right: 1000, bottom: 0 }; },
    contains(other) { return other === node || descendants(node).includes(other); },
    closest(selector) {
      for (let at = node; at; at = at.parentElement) {
        if (matches(at, selector)) return at;
      }
      return null;
    },
    querySelector(selector) {
      return node.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      return descendants(node).filter((n) => matches(n, selector));
    },
  };
  return node;
}

const byId = new Map();
function element(id) {
  if (!byId.has(id)) {
    const node = makeNode();
    node.id = id;
    byId.set(id, node);
  }
  return byId.get(id);
}

element("panel").append(makeNode("h2"));

const body = makeNode("body");
body.dataset.token = "test-token";

const sent = [];
const failingFetch = () => Promise.reject(new Error("the page must not reach the network here"));
let fetchImpl = failingFetch;
const documentListeners = {};
const windowListeners = {};
const sessionSent = [];
const timeouts = new Map();
let timerId = 0;
let poll = null;
let sessionFetchImpl = () => new Promise(() => {});

const location = { pathname: "/", search: "", hash: "" };
const history = {
  replaceState(_state, _title, url) {
    location.hash = url.startsWith("#") ? url : "";
  },
};

const context = vm.createContext({
  console,
  window: {
    addEventListener(name, fn) { (windowListeners[name] ||= []).push(fn); },
  },
  location,
  history,
  URLSearchParams,
  document: {
    body,
    hidden: false,
    get activeElement() { return focused; },
    createElement: (tag) => makeNode(tag),
    getElementById: element,
    addEventListener(name, fn) { (documentListeners[name] ||= []).push(fn); },
  },
  fetch(path, init = {}) {
    if (path === "/api/session") {
      sessionSent.push(init);
      return sessionFetchImpl(path, init);
    }
    sent.push({ path, method: init.method || "GET",
                body: init.body ? JSON.parse(init.body) : null,
                signal: init.signal });
    return fetchImpl(path, init);
  },
  AbortController,
  // Disable polling so the test process can exit.
  setInterval(fn) { poll = fn; return 0; },
  clearInterval: () => {},
  setTimeout(fn) { const id = ++timerId; timeouts.set(id, fn); return id; },
  clearTimeout(id) { timeouts.delete(id); },
  confirm: () => true,
});

vm.runInContext(readFileSync(join(ROOT, "web/app.js"), "utf8"), context,
                { filename: "web/app.js" });

const { lanes, spanOf, dayOf, classesFor, startOfWeek, addDays, sameDay, snap,
        iso, calendarWindow, absorb, showWeek, openPanel, closePanel,
        beginMove, newTask } = context;

const grid = element("grid");
const panel = element("panel");

// Copy VM arrays into this realm for strict deep equality.
const own = (list) => Array.from(list);

const MONDAY = new Date(2026, 8, 7);
const NOW = "2026-09-07T09:00:00+09:00";

const response = (data) => ({ ok: true, statusText: "OK", json: async () => data });
const turn = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function task(fields) {
  return {
    uuid: "11111111-1111-4111-8111-111111111111",
    description: "a task", project: "", tags: [], priority: "",
    status: "pending", urgency: 0, remind: "",
    scheduled: null, due: null, allDay: false, ...fields,
  };
}

function show(tasks, { backlog = [], now = NOW, anchor = MONDAY } = {}) {
  showWeek(anchor);
  absorb({ tasks, backlog, now });
  sent.length = 0;
}

const columns = () => grid.querySelectorAll(".day");
const blocksIn = (index) =>
  columns()[index].children.filter((n) => n.classList.contains("block"));
const allBlocks = () => grid.querySelectorAll(".block");

const at = (name, startMin, endMin) => ({ name, startMin, endMin });
const laid = (items) => own(lanes(items))
  .sort((a, b) => a.startMin - b.startMin || a.lane - b.lane)
  .map((i) => `${i.name}@${i.lane}/${100 / i.width}`);

test("lanes: a clear run keeps the whole column", () => {
  assert.deepEqual(laid([at("a", 540, 600), at("b", 600, 660)]),
                   ["a@0/1", "b@0/1"]);
});

test("lanes: an overlap splits the column in two", () => {
  assert.deepEqual(laid([at("a", 540, 660), at("b", 600, 720)]),
                   ["a@0/2", "b@1/2"]);
});

test("lanes: three at once split three ways", () => {
  assert.deepEqual(laid([at("a", 540, 660), at("b", 540, 660), at("c", 540, 660)]),
                   ["a@0/3", "b@1/3", "c@2/3"]);
});

test("lanes: a lane is reused once it has come free", () => {
  assert.deepEqual(laid([at("a", 540, 600), at("b", 540, 720), at("c", 600, 660)]),
                   ["a@0/2", "b@1/2", "c@0/2"]);
});

test("lanes: one busy hour does not narrow the rest of the day", () => {
  assert.deepEqual(laid([at("a", 0, 60), at("b", 30, 90), at("x", 600, 660)]),
                   ["a@0/2", "b@1/2", "x@0/1"]);
});

test("lanes: the order they arrive in does not matter", () => {
  assert.deepEqual(laid([at("c", 600, 660), at("a", 540, 600), at("b", 540, 720)]),
                   ["a@0/2", "b@1/2", "c@0/2"]);
});

test("lanes: nothing to lay out", () => {
  assert.deepEqual(own(lanes([])), []);
});

test("dayOf: scheduled anchors the block when there is one", () => {
  const when = dayOf(task({ scheduled: "2026-09-07T09:00:00+09:00",
                            due: "2026-09-09T17:00:00+09:00" }));
  assert.equal(when.getDate(), 7);
});

test("dayOf: due anchors it when scheduled is empty", () => {
  assert.equal(dayOf(task({ due: "2026-09-09T17:00:00+09:00" })).getDate(), 9);
});

test("spanOf: both ends given, both are kept", () => {
  const { from, to } = spanOf(task({ scheduled: "2026-09-07T09:00:00+09:00",
                                     due: "2026-09-07T10:30:00+09:00" }));
  assert.equal((to - from) / 60000, 90);
});

test("spanOf: scheduled alone runs the default half hour", () => {
  const { from, to } = spanOf(task({ scheduled: "2026-09-07T09:00:00+09:00" }));
  assert.equal(from.getHours(), 9);
  assert.equal((to - from) / 60000, 30);
});

test("spanOf: due alone ends at the due time", () => {
  const { from, to } = spanOf(task({ due: "2026-09-07T09:00:00+09:00" }));
  assert.equal(to.getHours(), 9);
  assert.equal(from.getHours(), 8);
  assert.equal(from.getMinutes(), 30);
});

test("spanOf: a due that precedes its scheduled falls back to the half hour", () => {
  const { from, to } = spanOf(task({ scheduled: "2026-09-07T09:00:00+09:00",
                                     due: "2026-09-07T08:00:00+09:00" }));
  assert.equal((to - from) / 60000, 30);
  assert.equal(from.getHours(), 9);
});

test("classesFor: completed outranks overdue", () => {
  show([]);
  const classes = classesFor(task({ status: "completed",
                                    due: "2026-09-01T09:00:00+09:00" }));
  assert.ok(classes.includes("done"));
  assert.ok(!classes.includes("overdue"));
});

test("classesFor: overdue outranks due-today", () => {
  show([]);
  assert.ok(classesFor(task({ due: "2026-09-07T08:00:00+09:00" }))
            .includes("overdue"));
});

test("classesFor: due later today is not overdue", () => {
  show([]);
  const classes = classesFor(task({ due: "2026-09-07T17:00:00+09:00" }));
  assert.ok(classes.includes("duetoday"));
  assert.ok(!classes.includes("overdue"));
});

test("classesFor: +next and priority ride along", () => {
  show([]);
  const classes = classesFor(task({ scheduled: "2026-09-09T09:00:00+09:00",
                                    tags: ["next"], priority: "H" }));
  assert.deepEqual(own(classes), ["block", "scheduled", "next", "prio-H"]);
});

test("startOfWeek: a Sunday belongs to the Monday that began its week", () => {
  const sunday = new Date(2026, 8, 13);
  assert.ok(sameDay(startOfWeek(sunday), new Date(2026, 8, 7)));
});

test("startOfWeek: a Monday is its own start", () => {
  assert.ok(sameDay(startOfWeek(MONDAY), MONDAY));
});

test("snap: rounds to the quarter hour", () => {
  assert.deepEqual([snap(0), snap(7), snap(8), snap(22), snap(-8)],
                   [0, 0, 15, 15, -15]);
});

test("iso: a local wall clock with no zone on the end", () => {
  assert.equal(iso(new Date(2026, 8, 7, 9, 5, 0)), "2026-09-07T09:05:00");
});

test("calendarWindow: a day of slack on each side of the week", () => {
  showWeek(MONDAY);
  assert.equal(calendarWindow(), "from=2026-09-06&to=2026-09-14");
});

test("a task due just after midnight is drawn at the top of its own morning", () => {
  show([task({ description: "early", due: "2026-09-07T00:15:00+09:00" })]);
  assert.equal(allBlocks().length, 1, "the block has to be drawn somewhere");
  const drawn = blocksIn(0);
  assert.equal(drawn.length, 1, "and that somewhere is Monday");
  assert.equal(drawn[0].style.top, "0px");
  assert.equal(drawn[0].style.height, "18px");
});

test("a span that runs past midnight stops at the bottom of its day", () => {
  show([task({ scheduled: "2026-09-07T23:00:00+09:00",
               due: "2026-09-08T01:00:00+09:00" })]);
  const drawn = blocksIn(0);
  assert.equal(drawn.length, 1);
  assert.equal(drawn[0].style.top, `${23 * HOUR_PX}px`);
  assert.equal(drawn[0].style.height, `${HOUR_PX}px`);
});

test("a block is drawn where its times say", () => {
  show([task({ scheduled: "2026-09-09T09:00:00+09:00",
               due: "2026-09-09T10:30:00+09:00" })]);
  const drawn = blocksIn(2)[0];
  assert.equal(drawn.style.top, `${9 * HOUR_PX}px`);
  assert.equal(drawn.style.height, `${1.5 * HOUR_PX}px`);
  assert.equal(drawn.querySelector(".when").textContent, "09:00–10:30");
});

test("two tasks at the same hour take half the column each", () => {
  show([task({ uuid: "11111111-1111-4111-8111-111111111111",
               scheduled: "2026-09-07T10:00:00+09:00",
               due: "2026-09-07T11:00:00+09:00" }),
        task({ uuid: "22222222-2222-4222-8222-222222222222",
               scheduled: "2026-09-07T10:30:00+09:00",
               due: "2026-09-07T11:30:00+09:00" })]);
  const [first, second] = blocksIn(0);
  assert.equal(first.style.width, "calc(50% - 4px)");
  assert.equal(first.style.left, "calc(0% + 2px)");
  assert.equal(second.style.left, "calc(50% + 2px)");
  assert.equal(first.style.right, "auto");
});

test("weekly rendering keeps layout measurements bounded as task count grows", () => {
  show([]);
  const query = grid.querySelector;
  let measurements = 0;
  grid.querySelector = function(selector) {
    if (selector === ".slot") measurements += 1;
    return query.call(this, selector);
  };
  try {
    absorb({ tasks: Array.from({ length: 50 }, (_, index) => task({
      uuid: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      scheduled: "2026-09-07T09:00:00+09:00", due: "2026-09-07T10:00:00+09:00",
    })), backlog: [], now: NOW });
    assert.equal(allBlocks().length, 50);
    assert.ok(measurements <= 4, `${measurements} layout measurements for one redraw`);
  } finally {
    grid.querySelector = query;
    show([]);
  }
});

test("a task outside the week on screen is not drawn", () => {
  show([task({ scheduled: "2026-10-07T09:00:00+09:00" })]);
  assert.equal(allBlocks().length, 0);
});

test("a midnight task floats in the all-day strip instead of the grid", () => {
  show([task({ description: "read the paper", allDay: true,
               scheduled: "2026-09-07T00:00:00+09:00" })]);
  assert.equal(allBlocks().filter((n) => n.closest(".day")).length, 0);
  const strip = grid.querySelector(".allday-row");
  const chips = strip.querySelectorAll(".block");
  assert.equal(chips.length, 1);
  assert.equal(chips[0].querySelector(".what").textContent, "read the paper");
});

test("undated pending tasks land in the backlog", () => {
  show([], { backlog: [task({ description: "someday", project: "home",
                              tags: ["next"] })] });
  const chips = element("backlog").children;
  assert.equal(chips.length, 1);
  assert.equal(chips[0].querySelectorAll(".meta")[0].textContent, "home +next");
  assert.equal(element("backlog-title").textContent, "backlog — undated (1)");
});

test("a truncated backlog says how many tasks are hidden", () => {
  show([], { backlog: [task({ description: "visible" })] });
  absorb({ tasks: [], backlog: [task({ description: "visible" })], now: NOW,
           backlogTotal: 125, backlogTruncated: true });
  assert.equal(element("backlog-title").textContent, "backlog — undated (1 of 125)");
});

test("blocks and backlog chips take focus and announce themselves", () => {
  show([task({ scheduled: "2026-09-07T09:00:00+09:00" })],
       { backlog: [task({ uuid: "22222222-2222-4222-8222-222222222222",
                          description: "someday" })] });
  for (const node of [blocksIn(0)[0], element("backlog").children[0]]) {
    assert.equal(node.tabIndex, 0);
    assert.equal(node.getAttribute("role"), "button");
  }
});

test("Enter on a focused block opens it", () => {
  show([task({ description: "seminar", scheduled: "2026-09-07T09:00:00+09:00" })]);
  closePanel();
  const block = blocksIn(0)[0];
  let defaultPrevented = false;
  block.listeners.keydown[0]({ key: "Enter",
                               preventDefault() { defaultPrevented = true; } });
  assert.ok(defaultPrevented, "Space would scroll the page otherwise");
  assert.ok(panel.open);
  assert.equal(element("f-desc").value, "seminar");
});

test("the editor uses native modal open and close behavior", () => {
  openPanel(task({ description: "seminar" }));
  assert.equal(panel.open, true);
  assert.equal(panel.getAttribute("open"), "");
  closePanel();
  assert.equal(panel.open, false);
  assert.equal(panel.getAttribute("open"), null);
});

test("the new-task control opens an empty editor without a pointer gesture", () => {
  closePanel();
  element("new").onclick();
  assert.equal(panel.open, true);
  assert.equal(element("panel-title").textContent, "new task");
  assert.equal(element("f-desc").value, "");
  assert.equal(element("done").disabled, true);
  closePanel();

  documentListeners.keydown[0]({ key: "n", target: body, preventDefault() {} });
  assert.equal(panel.open, true, "the n shortcut also opens the editor");
  closePanel();
});

test("closing the panel hands focus back to whatever opened it", () => {
  show([task({ scheduled: "2026-09-07T09:00:00+09:00" })]);
  const block = blocksIn(0)[0];
  openPanel(task({ description: "seminar" }), block);
  assert.equal(focused, element("f-desc"), "the panel takes focus when it opens");
  closePanel();
  assert.equal(focused, block);
});

test("an older week response cannot overwrite a newer navigation", async () => {
  const pending = [];
  fetchImpl = () => {
    const request = deferred();
    pending.push(request);
    return request.promise;
  };
  sent.length = 0;
  try {
    showWeek(MONDAY);
    const followingMonday = addDays(MONDAY, 7);
    showWeek(followingMonday);
    assert.equal(pending.length, 2);

    const current = task({ description: "current week",
                           scheduled: "2026-09-14T09:00:00+09:00" });
    pending[1].resolve(response({ tasks: [current], backlog: [],
                                  backlogTotal: 0, backlogTruncated: false,
                                  now: "2026-09-14T08:00:00+09:00" }));
    await turn();
    assert.equal(blocksIn(0)[0].querySelector(".what").textContent, "current week");

    const stale = task({ description: "stale week",
                         scheduled: "2026-09-07T09:00:00+09:00" });
    pending[0].resolve(response({ tasks: [stale], backlog: [],
                                  backlogTotal: 0, backlogTruncated: false,
                                  now: NOW }));
    await turn();
    assert.equal(blocksIn(0)[0].querySelector(".what").textContent, "current week");
  } finally {
    fetchImpl = failingFetch;
  }
});

test("hidden tabs pause refreshes and refresh when shown without closing their session", async () => {
  show([]);
  await turn();
  const request = deferred();
  const session = sessionSent.at(-1).signal;
  fetchImpl = () => request.promise;
  sent.length = 0;
  try {
    context.document.hidden = true;
    poll();
    assert.equal(sent.length, 0, "a hidden tab does not export tasks");
    assert.equal(session.aborted, false, "the lifetime stream stays connected");

    context.document.hidden = false;
    documentListeners.visibilitychange[0]();
    assert.equal(sent.length, 1, "returning to the tab refreshes immediately");
    poll();
    assert.equal(sent.length, 1, "a slow refresh is not restarted by polling");
    assert.equal(sent[0].signal.aborted, false);
  } finally {
    context.document.hidden = false;
    request.resolve(response({ tasks: [], backlog: [], now: NOW }));
    await turn();
    fetchImpl = failingFetch;
  }
});

test("double save sends only one create while the first write is pending", async () => {
  const request = deferred();
  fetchImpl = () => request.promise;
  sent.length = 0;
  closePanel();
  newTask();
  element("f-desc").value = "one task";
  try {
    const first = element("save").onclick();
    const second = element("save").onclick();
    assert.equal(sent.filter((call) => call.method === "POST").length, 1);
    assert.equal(element("save").disabled, true);

    request.resolve(response({ tasks: [], backlog: [], backlogTotal: 0,
                                backlogTruncated: false, now: NOW }));
    await Promise.all([first, second]);
    assert.equal(panel.open, false);
    assert.equal(element("save").disabled, false);
  } finally {
    fetchImpl = failingFetch;
    if (panel.open) closePanel();
  }
});

test("a committed create with failed readback closes the editor and reports success", async () => {
  closePanel();
  newTask();
  element("f-desc").value = "one task";
  sent.length = 0;
  fetchImpl = async () => response({ saved: true, refreshError: "export failed" });
  try {
    await element("save").onclick();
    assert.equal(sent.filter((call) => call.method === "POST").length, 1);
    assert.equal(panel.open, false, "a committed create must not remain ready to retry");
    assert.match(element("state").textContent, /Saved.*refresh.*export failed/);
    assert.equal(element("save").disabled, false);
    assert.equal(element("state").classList.contains("error"), true);
  } finally {
    fetchImpl = failingFetch;
    closePanel();
  }
});

test("a failed write keeps the editor open for correction", async () => {
  closePanel();
  newTask();
  element("f-desc").value = "one task";
  fetchImpl = async (path, init) => init.method === "POST"
    ? { ok: false, statusText: "Bad Gateway", json: async () => ({ error: "write failed" }) }
    : response({ tasks: [], backlog: [], series: [], now: NOW });
  try {
    await element("save").onclick();
    assert.equal(panel.open, true);
    assert.equal(element("f-error").textContent, "write failed");
    assert.equal(element("save").disabled, false);
  } finally {
    fetchImpl = failingFetch;
    closePanel();
  }
});

function drag(block, { dy, dx = 0, end = "pointerup" }) {
  const cols = columns();
  cols.forEach((col, index) => {
    col.getBoundingClientRect = () => ({ top: 0, left: index * 100, right: (index + 1) * 100 });
  });
  const x = cols.indexOf(block.parentElement) * 100 + 50;
  const event = { button: 0, pointerId: 1, clientX: x, clientY: 100,
                  target: block, stopPropagation() {}, preventDefault() {} };
  beginMove(event, block, JSON.parse(block.dataset.task), cols);
  block.listeners.pointermove[0]({ clientX: x + dx, clientY: 100 + dy });
  block.listeners[end][0]({ clientX: x + dx, clientY: 100 + dy });
}

function showDraggable(fields, { index = 0, ...view } = {}) {
  const one = task(fields);
  show([one], view);
  const block = blocksIn(index)[0];
  block.dataset.task = JSON.stringify(one);
  return block;
}

test("a drag that lands writes the time it was dropped at", async () => {
  const block = showDraggable({ scheduled: "2026-09-07T09:00:00+09:00",
                                due: "2026-09-07T10:00:00+09:00" });
  drag(block, { dy: HOUR_PX });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "POST");
  assert.match(sent[0].path,
               /^\/api\/task\/11111111-1111-4111-8111-111111111111\?from=/);
  assert.deepEqual(sent[0].body, { scheduled: "2026-09-07T10:00:00",
                                   due: "2026-09-07T11:00:00" });
  await turn();
});

test("a drag carries the read window, so the reply matches the screen", async () => {
  const block = showDraggable({ scheduled: "2026-09-07T09:00:00+09:00" });
  drag(block, { dy: HOUR_PX });
  assert.ok(sent[0].path.endsWith("?from=2026-09-06&to=2026-09-14"));
  await turn();
});

test("dragging a due just after midnight preserves its unclipped time", async () => {
  const block = showDraggable({ due: "2026-09-07T00:15:00+09:00" });
  drag(block, { dy: HOUR_PX });
  assert.deepEqual(sent[0].body, { due: "2026-09-07T01:15:00" });
  await turn();
});

test("moving a clipped due-only block to another day keeps its time", async () => {
  const block = showDraggable({ due: "2026-09-07T00:15:00+09:00" });
  drag(block, { dy: 0, dx: 100 });
  assert.deepEqual(sent[0].body, { due: "2026-09-08T00:15:00" });
  await turn();
});

test("dragging a span clipped at day end preserves its full duration", async () => {
  const block = showDraggable({ scheduled: "2026-09-07T23:00:00+09:00",
                                due: "2026-09-08T01:00:00+09:00" });
  drag(block, { dy: -HOUR_PX, dx: 100 });
  assert.deepEqual(sent[0].body, { scheduled: "2026-09-08T22:00:00",
                                   due: "2026-09-09T00:00:00" });
  await turn();
});

test("transition days draw and drag using local clock hours", async () => {
  const savedZone = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    for (const [date, offset, anchor] of [
      ["2026-03-08", "-04:00", new Date(2026, 2, 2)],
      ["2026-11-01", "-05:00", new Date(2026, 9, 26)],
    ]) {
      const block = showDraggable({ scheduled: `${date}T09:00:00${offset}`,
                                    due: `${date}T10:00:00${offset}` },
                                  { anchor, index: 6, now: `${date}T09:00:00${offset}` });
      assert.equal(block.style.top, `${9 * HOUR_PX}px`);
      assert.equal(block.style.height, `${HOUR_PX}px`);
      assert.equal(columns()[6].style["--nowtop"], block.style.top);
      drag(block, { dy: HOUR_PX });
      assert.deepEqual(sent[0].body, { scheduled: `${date}T10:00:00`,
                                       due: `${date}T11:00:00` });
      await turn();
    }
  } finally {
    process.env.TZ = savedZone;
  }
});

test("transition-day clipping, resizing and creation follow local clock rows", async () => {
  const savedZone = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    const anchor = new Date(2026, 2, 2);
    let block = showDraggable({ due: "2026-03-08T00:15:00-05:00" }, { anchor, index: 6 });
    assert.equal(block.style.top, "0px");
    assert.equal(block.style.height, "18px");
    drag(block, { dy: HOUR_PX });
    assert.deepEqual(sent[0].body, { due: "2026-03-08T01:15:00" });
    await turn();

    block = showDraggable({ scheduled: "2026-03-08T23:00:00-04:00",
                            due: "2026-03-09T01:00:00-04:00" }, { anchor, index: 6 });
    assert.equal(block.style.top, `${23 * HOUR_PX}px`);
    assert.equal(block.style.height, `${HOUR_PX}px`);

    const one = task({ scheduled: "2026-03-08T09:00:00-04:00",
                       due: "2026-03-08T10:00:00-04:00" });
    show([one], { anchor });
    const col = columns()[6];
    block = blocksIn(6)[0];
    const event = { button: 0, pointerId: 1, clientX: 650, clientY: 10 * HOUR_PX,
                    target: block.querySelector(".grip"),
                    stopPropagation() {}, preventDefault() {} };
    context.beginResize(event, block, one);
    block.listeners.pointermove[0]({ clientY: 11 * HOUR_PX });
    block.listeners.pointerup[0]({ clientY: 11 * HOUR_PX });
    assert.deepEqual(sent[0].body, { due: "2026-03-08T11:00:00" });
    await turn();

    closePanel();
    context.beginCreate({ ...event, clientY: 9 * HOUR_PX, target: col }, col,
                        new Date(2026, 2, 8));
    col.listeners.pointermove[0]({ clientY: 10 * HOUR_PX });
    col.listeners.pointerup[0]({ clientY: 10 * HOUR_PX });
    assert.equal(element("f-scheduled").value, "2026-03-08T09:00");
    assert.equal(element("f-due").value, "2026-03-08T10:00");
    closePanel();
  } finally {
    process.env.TZ = savedZone;
    closePanel();
  }
});

test("the poll cannot rebuild the grid under a drag in flight", async () => {
  const block = showDraggable({ scheduled: "2026-09-07T09:00:00+09:00" });
  const event = { button: 0, pointerId: 1, clientX: 10, clientY: 100,
                  target: block, stopPropagation() {}, preventDefault() {} };
  beginMove(event, block, task({ scheduled: "2026-09-07T09:00:00+09:00" }),
            columns());
  block.listeners.pointermove[0]({ clientX: 10, clientY: 100 + HOUR_PX });

  const before = grid.children[0];
  absorb({ tasks: [], backlog: [], now: NOW });
  assert.equal(grid.children[0], before,
               "a re-render would detach the very block being dragged");

  block.listeners.pointerup[0]({ clientX: 10, clientY: 100 + HOUR_PX });
  absorb({ tasks: [], backlog: [], now: NOW });
  assert.notEqual(grid.children[0], before,
                  "and the grid has to come back to life once the drag ends");
  await turn();
});

test("a cancelled drag writes nothing and puts the block back", () => {
  const block = showDraggable({ scheduled: "2026-09-07T09:00:00+09:00" });
  const top = block.style.top;
  drag(block, { dy: HOUR_PX, end: "pointercancel" });
  assert.equal(sent.length, 0, "a cancelled gesture is not an edit");
  assert.equal(block.style.top, top);
  assert.ok(!block.classList.contains("dragging"));

  const before = grid.children[0];
  absorb({ tasks: [], backlog: [], now: NOW });
  assert.notEqual(grid.children[0], before);
});

test("a click that does not move opens the block instead of moving it", () => {
  const block = showDraggable({ description: "seminar",
                                scheduled: "2026-09-07T09:00:00+09:00" });
  closePanel();
  drag(block, { dy: 1 });
  assert.equal(sent.length, 0);
  assert.ok(panel.open);
});

const SERIES = "33333333-3333-4333-8333-333333333333";
const OCCURRENCE = "44444444-4444-4444-8444-444444444444";

const template = (fields = {}) => task({
  uuid: SERIES, description: "team sync", status: "recurring", recur: "weekly",
  series: SERIES, due: "2026-09-02T10:00:00+09:00", ...fields,
});
const occurrence = (fields = {}) => task({
  uuid: OCCURRENCE, description: "team sync", recur: "weekly", series: SERIES,
  due: "2026-09-09T10:00:00+09:00", ...fields,
});
const projection = (fields = {}) => task({
  uuid: SERIES, description: "team sync", recur: "weekly", series: SERIES,
  virtual: true, due: "2026-09-09T10:00:00+09:00", ...fields,
});

function showSeries(tasks, series = [template()]) {
  showWeek(MONDAY);
  absorb({ tasks, backlog: [], now: NOW, series });
  sent.length = 0;
}

function answering() {
  fetchImpl = async () => response({ tasks: [], backlog: [], series: [],
                                     backlogTotal: 0, backlogTruncated: false,
                                     now: NOW });
}
const posted = () => sent.filter((call) => call.method === "POST");
const typeRepeat = (value) => {
  context.setRepeat(value);
  element("f-recur").listeners.input[0]();
};

test("a projected occurrence is marked, and has nothing to drag", () => {
  showSeries([projection()]);
  const block = blocksIn(2)[0];
  assert.ok(block.classList.contains("virtual"));
  assert.equal(block.querySelector(".when").textContent, "↻ 09:30–10:00");
  assert.equal(block.querySelectorAll(".grip").length, 0);
  assert.equal((block.listeners.pointerdown || []).length, 0,
               "Taskwarrior has not created it, so there is no task to move");
});

test("a projected occurrence opens the series it comes from", () => {
  showSeries([projection()]);
  closePanel();
  blocksIn(2)[0].onclick();
  assert.ok(panel.open);
  assert.equal(element("panel-title").textContent, "series ↻ weekly");
  assert.equal(element("f-due-label").textContent, "first due");
  assert.equal(element("f-due").value, "2026-09-02T10:00",
               "the series' own start, not the projection's");
  assert.equal(element("f-scheduled").disabled, true);
  assert.equal(element("f-recur").disabled, false);
  assert.equal(element("f-until").disabled, false);
  assert.equal(element("done").disabled, true, "a series cannot be completed");
  assert.equal(element("drop").disabled, true);
  assert.equal(element("series-row").hidden, false);
  assert.equal(element("edit-series").hidden, true);
  closePanel();
});

test("a series save sends only what was changed, to the series", async () => {
  showSeries([projection()]);
  closePanel();
  blocksIn(2)[0].onclick();
  element("f-project").value = "home";
  typeRepeat("2w");
  answering();
  try {
    await element("save").onclick();
    assert.equal(posted().length, 1);
    assert.equal(posted()[0].path.split("?")[0], `/api/task/${SERIES}/series`);
    assert.deepEqual(posted()[0].body, { project: "home", recur: "2w" });
    assert.equal(panel.open, false);
  } finally {
    fetchImpl = failingFetch;
    if (panel.open) closePanel();
  }
});

test("a series saved unchanged makes no request", async () => {
  showSeries([projection()]);
  closePanel();
  blocksIn(2)[0].onclick();
  await element("save").onclick();
  assert.equal(posted().length, 0);
  assert.equal(panel.open, false);
});

test("an occurrence edits itself alone and keeps its series' period", async () => {
  showSeries([occurrence()]);
  closePanel();
  const block = blocksIn(2)[0];
  assert.equal(block.querySelector(".when").textContent, "↻ 09:30–10:00");
  assert.ok(!block.classList.contains("virtual"));
  block.listeners.keydown[0]({ key: "Enter", preventDefault() {} });
  assert.equal(element("panel-title").textContent, "occurrence ↻ weekly");
  assert.equal(element("f-recur").value, "weekly");
  assert.equal(element("f-recur").disabled, true);
  assert.equal(element("f-until").disabled, true);
  assert.equal(element("f-scheduled").disabled, true);
  assert.equal(element("done").disabled, false);
  assert.equal(element("edit-series").hidden, false);

  element("f-desc").value = "team sync, room 2";
  answering();
  try {
    await element("save").onclick();
    assert.equal(posted()[0].path.split("?")[0], `/api/task/${OCCURRENCE}`);
    assert.deepEqual(Object.keys(posted()[0].body).sort(),
                     ["description", "due", "priority", "project", "remind", "tags"]);
  } finally {
    fetchImpl = failingFetch;
    if (panel.open) closePanel();
  }
});

test("dragging an occurrence moves its due alone", async () => {
  const block = showDraggable({ uuid: OCCURRENCE, recur: "weekly", series: SERIES,
                                due: "2026-09-07T10:00:00+09:00" });
  drag(block, { dy: HOUR_PX });
  assert.deepEqual(sent[0].body, { due: "2026-09-07T11:00:00" });
  await turn();
});

test("edit series turns an occurrence's editor to its series", () => {
  showSeries([occurrence()]);
  openPanel(occurrence());
  element("edit-series").onclick();
  assert.equal(element("panel-title").textContent, "series ↻ weekly");
  assert.equal(element("f-due").value, "2026-09-02T10:00");
  assert.equal(element("f-recur").disabled, false);
  closePanel();
});

test("delete series names the template, whichever occurrence asked", async () => {
  showSeries([occurrence()]);
  openPanel(occurrence());
  answering();
  try {
    await element("drop-series").onclick();
    assert.equal(posted().length, 1);
    assert.equal(posted()[0].path.split("?")[0], `/api/task/${SERIES}/delete-series`);
    assert.equal(posted()[0].body, null);
    assert.equal(panel.open, false);
  } finally {
    fetchImpl = failingFetch;
    if (panel.open) closePanel();
  }
});

test("an occurrence whose series is gone offers no series controls", () => {
  showSeries([occurrence()], []);
  openPanel(occurrence());
  assert.equal(element("series-row").hidden, true);
  closePanel();
});

test("repeat takes scheduled away while it is set, and gives it back", () => {
  closePanel();
  openPanel(task({ uuid: null, scheduled: "2026-09-07T09:00:00+09:00",
                   due: "2026-09-07T10:00:00+09:00" }));
  assert.equal(element("f-until").disabled, true, "until means nothing alone");
  typeRepeat("weekly");
  assert.equal(element("f-scheduled").value, "");
  assert.equal(element("f-scheduled").disabled, true);
  assert.equal(element("f-until").disabled, false);
  assert.match(element("f-note").textContent, /30-minute block/);
  typeRepeat("");
  assert.equal(element("f-scheduled").value, "2026-09-07T09:00");
  assert.equal(element("f-scheduled").disabled, false);
  closePanel();
});

test("a new series is created with its period and end, and no scheduled", async () => {
  closePanel();
  newTask();
  element("f-desc").value = "team sync";
  element("f-due").value = "2026-09-07T10:00";
  typeRepeat("weekly");
  element("f-until").value = "2026-12-31T00:00";
  answering();
  try {
    await element("save").onclick();
    assert.equal(posted()[0].path.split("?")[0], "/api/tasks");
    assert.deepEqual(posted()[0].body, {
      description: "team sync", project: "", tags: [], priority: "",
      due: "2026-09-07T10:00:00", remind: "", scheduled: "",
      recur: "weekly", until: "2026-12-31T00:00:00",
    });
  } finally {
    fetchImpl = failingFetch;
    if (panel.open) closePanel();
  }
});

test("a series without a due is caught before any request", async () => {
  closePanel();
  sent.length = 0;
  newTask();
  element("f-desc").value = "team sync";
  typeRepeat("weekly");
  await element("save").onclick();
  assert.equal(posted().length, 0);
  assert.ok(panel.open);
  assert.match(element("state").textContent, /needs a due date/);
  closePanel();
});

test("a plain task opened after a series gets its scheduled field back", () => {
  showSeries([projection()]);
  closePanel();
  blocksIn(2)[0].onclick();
  closePanel();
  openPanel(task({ scheduled: "2026-09-07T09:00:00+09:00" }));
  assert.equal(element("f-scheduled").disabled, false);
  assert.equal(element("f-scheduled").value, "2026-09-07T09:00");
  assert.equal(element("series-row").hidden, true);
  closePanel();
});

test("custom intervals show readable controls and save Taskwarrior periods", async () => {
  newTask();
  element("f-desc").value = "Water plants";
  element("f-due").value = "2026-09-08T10:00";
  element("f-recur").value = "custom";
  element("f-repeat-count").value = "3";
  element("f-repeat-unit").value = "d";
  element("f-repeat-count").listeners.input[0]();
  assert.equal(element("repeat-custom").hidden, false);
  assert.equal(element("scheduled-row").hidden, true);
  assert.equal(element("f-due-label").textContent, "first due");
  assert.match(element("repeat-summary").textContent, /Every 3 days.*No end date/);
  answering();
  try {
    await element("save").onclick();
    assert.equal(posted().at(-1).body.recur, "3d");
  } finally {
    fetchImpl = failingFetch;
    closePanel();
  }
});

test("opening existing custom and alias periods preserves unchanged series", async () => {
  for (const period of ["2w", "1y", "annual", "fortnight", "semiannual", "P1W"]) {
    sent.length = 0;
    openPanel(template({ recur: period }));
    assert.equal(context.repeatValue(), period);
    assert.equal(element("repeat-none").disabled, true);
    if (period === "2w") {
      assert.equal(element("f-repeat-count").value, "2");
      assert.equal(element("f-repeat-unit").value, "w");
    }
    await element("save").onclick();
    assert.equal(posted().length, 0, period);
    assert.equal(panel.open, false);
  }
});

test("invalid custom intervals stay in the editor without posting", async () => {
  newTask();
  element("f-desc").value = "Water plants";
  element("f-due").value = "2026-09-08T10:00";
  element("f-recur").value = "custom";
  for (const value of ["", "0", "-1", "1.5", "1000"]) {
    sent.length = 0;
    element("f-repeat-count").value = value;
    await element("save").onclick();
    assert.equal(posted().length, 0);
    assert.equal(panel.open, true);
    assert.equal(element("f-error").hidden, false);
    assert.equal(focused, element("f-repeat-count"));
  }
  closePanel();
});

test("last due cannot precede first due, and turning repeat off restores scheduled", async () => {
  newTask();
  sent.length = 0;
  element("f-desc").value = "team sync";
  element("f-scheduled").value = "2026-09-07T09:00";
  element("f-due").value = "2026-09-07T10:00";
  typeRepeat("weekly");
  element("f-until").value = "2026-09-06T10:00";
  await element("save").onclick();
  assert.equal(posted().length, 0);
  assert.match(element("f-error").textContent, /on or after/);
  typeRepeat("");
  assert.equal(element("scheduled-row").hidden, false);
  assert.equal(element("f-scheduled").value, "2026-09-07T09:00");
  assert.equal(element("repeat-end").hidden, true);
  assert.equal(element("repeat-summary").textContent, "");
  closePanel();
});

test("page closure aborts its session; restoring a page creates just one connection", async () => {
  assert.equal(sessionSent.length, 1);
  assert.equal(sessionSent[0].headers["X-Task-Calendar-Token"], "test-token");
  windowListeners.pagehide[0]();
  assert.equal(sessionSent[0].signal.aborted, true);
  assert.equal(timeouts.size, 0);
  windowListeners.pageshow[0]();
  windowListeners.pageshow[0]();
  assert.equal(sessionSent.length, 2);
  assert.equal(sessionSent[1].signal.aborted, false);
  windowListeners.pagehide[0]();
});

test("a dropped session retries, but navigation cancels the retry", async () => {
  sessionFetchImpl = async () => ({ ok: true, body: { getReader: () => ({
    read: async () => ({ done: true }), releaseLock() {},
  }) } });
  windowListeners.pageshow[0]();
  await turn();
  assert.equal(timeouts.size, 1);
  const retry = [...timeouts.values()][0];
  timeouts.clear();
  const before = sessionSent.length;
  retry();
  await turn();
  assert.equal(sessionSent.length, before + 1);
  assert.equal(timeouts.size, 1);
  windowListeners.pagehide[0]();
  assert.equal(timeouts.size, 0);
  sessionFetchImpl = () => new Promise(() => {});
});

function showMonth(year, month, tasks = [], extra = {}) {
  showWeek(startOfWeek(new Date(year, month, 15)));
  context.setView("month");
  absorb({ tasks, backlog: [], now: NOW, ...extra });
  sent.length = 0;
}

function changeFilter(id, value) {
  const control = element(id);
  control.value = value;
  const handler = control.onchange || control.listeners.change[0];
  handler({ target: control });
}

function clearFilters() {
  element("clear-filters").onclick();
}

const monthDays = () => grid.querySelectorAll(".month-day");
const monthDay = (date) => monthDays().find((node) => node.dataset.date === date);

test("month windows cover complete Monday–Sunday weeks, including leap days", () => {
  for (const [year, month, count, first, last, from, to] of [
    [2027, 1, 28, "2027-02-01", "2027-02-28", "2027-01-31", "2027-03-01"],
    [2026, 8, 35, "2026-08-31", "2026-10-04", "2026-08-30", "2026-10-05"],
    [2026, 2, 42, "2026-02-23", "2026-04-05", "2026-02-22", "2026-04-06"],
    [2028, 1, 35, "2028-01-31", "2028-03-05", "2028-01-30", "2028-03-06"],
  ]) {
    showMonth(year, month);
    assert.equal(monthDays().length, count);
    assert.equal(monthDays()[0].dataset.date, first);
    assert.equal(monthDays().at(-1).dataset.date, last);
    assert.equal(context.calendarWindow(), `from=${from}&to=${to}`);
    assert.equal(grid.getAttribute("aria-label"), "Month calendar");
  }
  assert.ok(monthDay("2028-02-29"), "leap day is an ordinary usable day cell");
  showWeek(MONDAY);
});

test("month arrows cross year boundaries and expose the active view", () => {
  showMonth(2026, 11);
  assert.equal(element("view-month").getAttribute("aria-pressed"), "true");
  assert.equal(element("view-week").getAttribute("aria-pressed"), "false");
  assert.equal(element("next").getAttribute("aria-label"), "Next month");
  element("next").onclick();
  assert.match(element("range").textContent, /January.*2027|Jan.*2027/);
  element("prev").onclick();
  assert.match(element("range").textContent, /December.*2026|Dec.*2026/);
  element("view-week").onclick();
  assert.equal(element("view-week").getAttribute("aria-pressed"), "true");
  assert.equal(element("next").getAttribute("aria-label"), "Next week");
  showWeek(MONDAY);
});

test("a month contains timed, all-day and adjacent-month tasks on their own dates", () => {
  showMonth(2026, 8, [
    task({ description: "September meeting", scheduled: "2026-09-09T09:00:00+09:00",
           due: "2026-09-09T10:00:00+09:00", project: "lab", tags: ["next"] }),
    task({ description: "September deadline", due: "2026-09-09T00:00:00+09:00",
           allDay: true }),
    task({ description: "October edge", due: "2026-10-04T12:00:00+09:00" }),
    task({ description: "outside", due: "2026-10-05T12:00:00+09:00" }),
  ]);
  const september = monthDay("2026-09-09").querySelectorAll(".month-task");
  assert.equal(september.length, 2);
  const meeting = september.find((node) => node.querySelector(".what").textContent ===
                                           "September meeting");
  assert.match(meeting.querySelector(".when").textContent, /09:00/);
  assert.equal(meeting.querySelector(".meta").textContent, "lab +next");
  assert.equal(monthDay("2026-10-04").querySelectorAll(".month-task").length, 1);
  assert.equal(grid.querySelectorAll(".month-task").length, 3);
  assert.equal(grid.querySelectorAll(".grip").length, 0,
               "month overview tasks use the editor for time changes");
  meeting.listeners.keydown[0]({ key: "Enter", preventDefault() {} });
  assert.equal(element("f-desc").value, "September meeting");
  closePanel();
  showWeek(MONDAY);
});

test("month date controls open a week or a new task on that date", () => {
  showMonth(2026, 8);
  monthDay("2026-09-09").querySelector(".month-add").onclick();
  assert.equal(panel.open, true);
  assert.equal(element("f-due").value, "2026-09-09T00:00");
  assert.equal(element("f-scheduled").value, "");
  assert.equal(element("f-desc").value, "");
  closePanel();
  monthDay("2026-09-09").querySelector(".month-date").onclick();
  assert.equal(grid.getAttribute("aria-label"), "Week calendar");
  assert.equal(columns()[0].dataset.date, "2026-09-07");
});

test("switching back to month remembers an adjacent date rather than its week's Monday", () => {
  showMonth(2026, 8);
  monthDay("2026-10-04").querySelector(".month-date").onclick();
  assert.equal(columns()[0].dataset.date, "2026-09-28");
  element("view-month").onclick();
  assert.match(element("range").textContent, /October.*2026|Oct.*2026/);
  showWeek(MONDAY);
});

test("calendar shortcuts leave project and tag selector typing alone", () => {
  showWeek(MONDAY);
  sent.length = 0;
  for (const tag of ["select", "input", "textarea"]) {
    const control = makeNode(tag);
    for (const key of ["h", "l", "t", "m", "n", "r"]) {
      documentListeners.keydown[0]({ key, target: control, preventDefault() {} });
    }
  }
  assert.equal(sent.length, 0, "selecting names must not trigger calendar requests");
  assert.equal(panel.open, false);
  assert.equal(grid.getAttribute("aria-label"), "Week calendar");
});

test("calendar shortcuts keep working after a navigation button takes focus", () => {
  showWeek(MONDAY);
  const button = makeNode("button");
  button.focus();
  const press = (key) => documentListeners.keydown[0]({ key, target: button,
                                                      preventDefault() {} });
  press("m");
  assert.equal(grid.getAttribute("aria-label"), "Month calendar");
  press("l");
  assert.match(element("range").textContent, /October.*2026|Oct.*2026/);
  press("h");
  assert.match(element("range").textContent, /September.*2026|Sep.*2026/);
  press("w");
  assert.equal(grid.getAttribute("aria-label"), "Week calendar");
  showWeek(MONDAY);
});

test("task accessible names retain dates and times alongside project and tags", () => {
  const timed = task({ description: "lab meeting", project: "lab", tags: ["next"],
                       scheduled: "2026-09-07T09:00:00+09:00",
                       due: "2026-09-07T10:30:00+09:00" });
  const allDay = task({ description: "paper deadline", project: "lab", tags: ["read"],
                        due: "2026-09-08T00:00:00+09:00", allDay: true });
  show([timed, allDay]);
  for (const node of allBlocks()) {
    const name = node.getAttribute("aria-label");
    assert.match(name, /lab/);
    if (name.includes("lab meeting")) {
      assert.match(name, /2026-09-07/);
      assert.match(name, /09:00/);
      assert.match(name, /10:30/);
      assert.match(name, /\+next/);
    } else {
      assert.match(name, /paper deadline/);
      assert.match(name, /2026-09-08/);
      assert.match(name, /all-day/);
      assert.match(name, /\+read/);
    }
  }
  showMonth(2026, 8, [timed, allDay]);
  const name = monthDay("2026-09-07").querySelector(".month-task").getAttribute("aria-label");
  assert.match(name, /lab meeting/);
  assert.match(name, /2026-09-07/);
  assert.match(name, /09:00/);
  assert.match(name, /10:30/);
  showWeek(MONDAY);
});

test("project and tag filters combine across the calendar and backlog", () => {
  show([
    task({ description: "lab next", project: "lab", tags: ["next"],
           scheduled: "2026-09-07T09:00:00+09:00" }),
    task({ description: "home next", project: "home", tags: ["next"],
           due: "2026-09-07T00:00:00+09:00", allDay: true }),
    task({ description: "lab read", project: "lab", tags: ["read"],
           scheduled: "2026-09-07T11:00:00+09:00" }),
  ], { backlog: [task({ description: "lab backlog", project: "lab", tags: ["next"] }),
                 task({ description: "home backlog", project: "home", tags: ["next"] })] });
  absorb({ tasks: vm.runInContext("state.tasks", context),
           backlog: vm.runInContext("state.backlog", context), now: NOW,
           projects: [{ name: "home", count: 2 }, { name: "lab", count: 3 },
                      { name: "off-screen", count: 9 }],
           tags: [{ name: "next", count: 4 }, { name: "read", count: 1 }] });
  try {
    changeFilter("filter-project", "lab");
    changeFilter("filter-tag", "next");
    assert.equal(allBlocks().length, 1);
    assert.equal(allBlocks()[0].querySelector(".what").textContent, "lab next");
    assert.equal(element("backlog").children.length, 1);
    assert.equal(element("backlog").children[0].children[0].textContent, "lab backlog");
    assert.ok(element("filter-project").children.some((option) =>
      option.value === "off-screen" && option.textContent.includes("9")),
      "choices and counts include projects outside the visible window");
    assert.match(element("filter-summary").textContent, /lab/);
    assert.match(element("filter-summary").textContent, /next/);
    context.setView("month");
    assert.equal(grid.querySelectorAll(".month-task").length, 1);
    clearFilters();
    assert.equal(grid.querySelectorAll(".month-task").length, 3);
    assert.equal(element("backlog").children.length, 2);
  } finally {
    clearFilters();
    showWeek(MONDAY);
  }
});

test("a selected filter survives a refresh that removes its last active task", () => {
  show([]);
  absorb({ tasks: [], backlog: [], now: NOW,
           projects: [{ name: "finished", count: 1 }], tags: [] });
  changeFilter("filter-project", "finished");
  try {
    absorb({ tasks: [task({ project: "home", scheduled: "2026-09-07T09:00:00+09:00" })],
             backlog: [], now: NOW, projects: [{ name: "home", count: 1 }], tags: [] });
    assert.equal(element("filter-project").value, "finished");
    assert.ok(element("filter-project").children.some((option) => option.value === "finished"));
    assert.equal(allBlocks().length, 0,
                 "refresh must not silently broaden a selected filter");
    clearFilters();
    assert.equal(allBlocks().length, 1);
  } finally {
    clearFilters();
  }
});

test("visible history and series names stay filterable without inflating active counts", () => {
  showWeek(MONDAY);
  absorb({
    tasks: [projection({ project: "projected", tags: ["future"] }),
            task({ description: "history", status: "completed", project: "archive",
                   tags: ["history"], due: "2026-09-07T10:00:00+09:00" }),
            task({ project: "lab", tags: ["next"], scheduled: "2026-09-07T11:00:00+09:00" })],
    backlog: [], now: NOW, series: [template({ project: "dormant", tags: ["future"] })],
    projects: [{ name: "lab", count: 7 }], tags: [{ name: "next", count: 7 }],
  });
  const projectOptions = element("filter-project").children;
  const tagOptions = element("filter-tag").children;
  for (const name of ["archive", "dormant", "projected"]) {
    const option = projectOptions.find((node) => node.value === name);
    assert.ok(option, `${name} is available even without an active concrete task`);
    assert.match(option.textContent, /\(0\)/);
    assert.ok(element("project-options").children.some((node) => node.value === name));
  }
  assert.match(projectOptions.find((node) => node.value === "lab").textContent, /\(7\)/);
  assert.match(tagOptions.find((node) => node.value === "next").textContent, /\(7\)/);
  for (const name of ["future", "history"]) {
    assert.match(tagOptions.find((node) => node.value === name).textContent, /\(0\)/);
  }
  try {
    changeFilter("filter-project", "projected");
    changeFilter("filter-tag", "future");
    assert.equal(allBlocks().length, 1);
    assert.equal(allBlocks()[0].classList.contains("virtual"), true);
    clearFilters();
    changeFilter("filter-project", "archive");
    changeFilter("filter-tag", "history");
    assert.equal(allBlocks().length, 1);
    assert.equal(allBlocks()[0].classList.contains("done"), true);
  } finally {
    clearFilters();
  }
});

test("project and tag metadata is rendered as literal text in cards and suggestions", () => {
  const project = "<img src=x onerror=alert(1)>";
  const tag = "<script>";
  show([task({ project, tags: [tag], scheduled: "2026-09-07T09:00:00+09:00" })]);
  absorb({ tasks: vm.runInContext("state.tasks", context), backlog: [], now: NOW,
           projects: [{ name: project, count: 1 }], tags: [{ name: tag, count: 1 }] });
  assert.equal(allBlocks()[0].querySelector(".meta").textContent, `${project} +${tag}`);
  assert.equal(allBlocks()[0].querySelectorAll("img").length, 0);
  assert.ok(element("project-options").children.some((option) => option.value === project));
  newTask();
  try {
    const suggestion = element("editor-tags").querySelector("button");
    assert.ok(suggestion.textContent.includes(tag));
    suggestion.onclick();
    suggestion.onclick();
    assert.equal(element("f-tags").value, `${tag} `, "clicking twice must not duplicate a tag");
    assert.equal(element("editor-tags").querySelectorAll("script").length, 0);
  } finally {
    closePanel();
  }
});

test("a projected month occurrence opens its original series without a drag", () => {
  showMonth(2026, 8, [projection()], { series: [template()] });
  const block = monthDay("2026-09-09").querySelector(".month-task");
  assert.ok(block.classList.contains("virtual"));
  assert.equal((block.listeners.pointerdown || []).length, 0);
  block.onclick();
  assert.equal(element("panel-title").textContent, "series ↻ weekly");
  assert.equal(element("f-due").value, "2026-09-02T10:00");
  closePanel();
  showWeek(MONDAY);
});

test("month writes request the whole displayed month in their refresh", async () => {
  showMonth(2026, 8);
  newTask();
  element("f-desc").value = "month task";
  element("f-due").value = "2026-09-23T10:00";
  sent.length = 0;
  answering();
  try {
    await element("save").onclick();
    assert.equal(posted().length, 1);
    assert.equal(posted()[0].path, "/api/tasks?from=2026-08-30&to=2026-10-05");
    assert.equal(element("view-month").getAttribute("aria-pressed"), "true");
  } finally {
    fetchImpl = failingFetch;
    closePanel();
    showWeek(MONDAY);
  }
});

test("a late week response cannot replace a month after the view switch", async () => {
  showWeek(MONDAY);
  const pending = [];
  fetchImpl = () => {
    const request = deferred();
    pending.push(request);
    return request.promise;
  };
  try {
    showWeek(MONDAY);
    context.setView("month");
    assert.equal(pending.length, 2);
    assert.equal(sent.at(-1).path, "/api/tasks?from=2026-08-30&to=2026-10-05");
    pending[1].resolve(response({ tasks: [task({ description: "current month",
      due: "2026-09-23T10:00:00+09:00" })], backlog: [], now: NOW }));
    await turn();
    pending[0].resolve(response({ tasks: [task({ description: "stale week",
      due: "2026-09-07T10:00:00+09:00" })], backlog: [], now: NOW }));
    await turn();
    const blocks = grid.querySelectorAll(".month-task");
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].querySelector(".what").textContent, "current month");
  } finally {
    fetchImpl = failingFetch;
    showWeek(MONDAY);
  }
});

test("a filter reaches the server, which filters the backlog before its cap", async () => {
  show([]);
  const pending = [];
  fetchImpl = () => {
    const request = deferred();
    pending.push(request);
    return request.promise;
  };
  try {
    changeFilter("filter-project", "lab");
    changeFilter("filter-tag", "next");
    assert.equal(sent.at(-1).path,
                 "/api/tasks?from=2026-09-06&to=2026-09-14&project=lab&tag=next");
    assert.match(element("backlog-title").textContent, /updating/);
    assert.equal(element("backlog").querySelectorAll(".note").length, 0,
                 "no empty-state verdict before the filtered reply arrives");
    pending.at(-1).resolve(response({
      tasks: [], now: NOW, backlogTotal: 130, backlogTruncated: true,
      backlogFilter: { project: "lab", tag: "next" },
      backlog: [task({ description: "lab backlog", project: "lab", tags: ["next"] })],
    }));
    await turn();
    assert.equal(element("backlog-title").textContent, "backlog — undated (1 of 130 matching)");
    assert.equal(element("backlog").children.length, 1);
    assert.equal(element("backlog").querySelectorAll(".note").length, 0);

    absorb({ tasks: [], now: NOW, backlog: [], backlogTotal: 0,
             backlogFilter: { project: "lab", tag: "next" } });
    assert.equal(element("backlog").querySelector(".note").textContent,
                 "No matching undated tasks.");
  } finally {
    fetchImpl = failingFetch;
    clearFilters();
    showWeek(MONDAY);
  }
});

test("an unfiltered truncated backlog states its limit once, in the heading", () => {
  show([], { backlog: [task({ description: "first" })] });
  absorb({ tasks: [], now: NOW, backlog: [task({ description: "first" })],
           backlogTotal: 250, backlogTruncated: true });
  assert.equal(element("backlog-title").textContent, "backlog — undated (1 of 250)");
  assert.equal(element("backlog").querySelectorAll(".note").length, 0);
});

test("writes carry the filter so their readback keeps the filtered backlog", async () => {
  show([]);
  changeFilter("filter-project", "lab");
  answering();
  try {
    newTask();
    element("f-desc").value = "filtered write";
    sent.length = 0;
    await element("save").onclick();
    assert.equal(posted()[0].path,
                 "/api/tasks?from=2026-09-06&to=2026-09-14&project=lab");
  } finally {
    fetchImpl = failingFetch;
    closePanel();
    clearFilters();
  }
});

test("a refresh moves focus from a replaced block onto its successor", () => {
  const meeting = task({ description: "meeting", scheduled: "2026-09-07T09:00:00+09:00" });
  show([meeting]);
  const before = blocksIn(0)[0];
  before.focus();
  absorb({ tasks: [meeting], backlog: [], now: NOW });
  const after = blocksIn(0)[0];
  assert.notEqual(after, before, "the render built a new node");
  assert.equal(before.isConnected, false);
  assert.equal(focused, after);

  showMonth(2026, 8, [meeting]);
  const add = monthDay("2026-09-09").querySelector(".month-add");
  add.focus();
  absorb({ tasks: [meeting], backlog: [], now: NOW });
  assert.equal(focused, monthDay("2026-09-09").querySelector(".month-add"));
  assert.notEqual(focused, add);
  showWeek(MONDAY);
});

test("projected occurrences of one series keep distinct focus keys", () => {
  showSeries([projection({ due: "2026-09-09T10:00:00+09:00" }),
              projection({ due: "2026-09-10T10:00:00+09:00" })]);
  const [first, second] = allBlocks();
  assert.notEqual(first.dataset.focusKey, second.dataset.focusKey);
  second.focus();
  absorb({ tasks: vm.runInContext("state.tasks", context), backlog: [], now: NOW,
           series: [template()] });
  assert.equal(focused.dataset.focusKey, second.dataset.focusKey);
  assert.equal(focused.isConnected, true);
});

test("saving from a month date's + returns focus to that date's new + button", async () => {
  showMonth(2026, 8);
  const add = monthDay("2026-09-09").querySelector(".month-add");
  add.onclick();
  element("f-desc").value = "from the month";
  answering();
  try {
    await element("save").onclick();
    assert.equal(panel.open, false);
    assert.equal(add.isConnected, false, "the save re-rendered the month");
    const successor = monthDay("2026-09-09").querySelector(".month-add");
    assert.equal(focused, successor);
  } finally {
    fetchImpl = failingFetch;
    showWeek(MONDAY);
  }
});

test("saving an edited block returns focus to the block that replaced it", async () => {
  const meeting = task({ description: "meeting", scheduled: "2026-09-07T09:00:00+09:00" });
  show([meeting]);
  const block = blocksIn(0)[0];
  block.listeners.keydown[0]({ key: "Enter", preventDefault() {} });
  fetchImpl = async () => response({ tasks: [{ ...meeting, description: "renamed" }],
                                     backlog: [], now: NOW });
  try {
    element("f-desc").value = "renamed";
    await element("save").onclick();
    assert.equal(block.isConnected, false);
    assert.equal(focused, blocksIn(0)[0]);
    assert.equal(focused.querySelector(".what").textContent, "renamed");
  } finally {
    fetchImpl = failingFetch;
  }
});

test("the hint comes from one place and keeps the repeat advice in week view", () => {
  showWeek(MONDAY);
  assert.match(element("hint").textContent, /set repeat for a series/);
  context.setView("month");
  assert.match(element("hint").textContent, /\+ to add on a date/);
  showWeek(MONDAY);
});

test("the address records view, date and filters, and leaves out the defaults", () => {
  showPeriodToday();
  assert.equal(location.hash, "", "the current week is the default");
  showMonth(2026, 8);
  const params = new URLSearchParams(location.hash.slice(1));
  assert.equal(params.get("view"), "month");
  assert.equal(params.get("date"), "2026-09-14");
  changeFilter("filter-project", "home lab");
  changeFilter("filter-tag", "next");
  const filtered = new URLSearchParams(location.hash.slice(1));
  assert.equal(filtered.get("project"), "home lab");
  assert.equal(filtered.get("tag"), "next");
  clearFilters();
  assert.equal(new URLSearchParams(location.hash.slice(1)).get("project"), null);
  showWeek(MONDAY);
});

test("a typed address restores the view, date and filters", () => {
  location.hash = "#view=month&date=2026-10-20&project=lab&tag=next";
  windowListeners.hashchange[0]();
  try {
    assert.equal(grid.getAttribute("aria-label"), "Month calendar");
    assert.match(element("range").textContent, /October.*2026|Oct.*2026/);
    assert.equal(element("filter-project").value, "lab");
    assert.equal(element("filter-tag").value, "next");
    assert.match(sent.at(-1).path, /project=lab&tag=next$/);

    location.hash = "#view=bogus&date=2026-02-30";
    windowListeners.hashchange[0]();
    assert.equal(grid.getAttribute("aria-label"), "Week calendar");
    assert.equal(vm.runInContext("state.projectFilter", context), "");
    assert.ok(sameDay(vm.runInContext("state.anchor", context), startOfWeek(new Date())),
              "an impossible date falls back to today");
    assert.equal(location.hash, "", "the address is normalised to what is shown");
  } finally {
    clearFilters();
    showWeek(MONDAY);
  }
});

function showPeriodToday() {
  element("today").onclick();
  sent.length = 0;
}

test("tag suggestions favour used tags, follow the typed word, and stay few", () => {
  show([]);
  const tags = Array.from({ length: 20 }, (_, index) => ({ name: `t${String(index).padStart(2, "0")}`,
                                                          count: index }));
  absorb({ tasks: [], backlog: [], now: NOW,
           tags: [...tags, { name: "next", count: 50 }, { name: "nextweek", count: 1 },
                  { name: "renew", count: 5 }] });
  newTask();
  try {
    const offered = () => element("editor-tags").children.map((b) => b.textContent);
    assert.equal(offered().length, 12);
    assert.equal(offered()[0], "+next", "the most used tag comes first");

    element("f-tags").value = "ne";
    element("f-tags").listeners.input[0]();
    assert.deepEqual(offered(), ["+next", "+nextweek", "+renew"],
                     "prefix matches lead, then other matches");
    element("editor-tags").children[1].onclick();
    assert.equal(element("f-tags").value, "nextweek ",
                 "a suggestion completes the word it matched");

    element("f-tags").value = "+next";
    element("f-tags").listeners.input[0]();
    assert.ok(!offered().includes("+next"), "the +tag spelling counts as entered");
    assert.deepEqual(own(context.fromPanel().tags), ["next"]);
  } finally {
    closePanel();
  }
});

test("a busy month day lists a few tasks and links the rest to its week", () => {
  const busy = Array.from({ length: 6 }, (_, index) => task({
    uuid: `00000000-0000-4000-8000-00000000000${index}`, description: `task ${index}`,
    scheduled: `2026-09-09T${String(9 + index).padStart(2, "0")}:00:00+09:00`,
  }));
  showMonth(2026, 8, busy);
  const cellNode = monthDay("2026-09-09");
  assert.equal(cellNode.querySelectorAll(".month-task").length, 3);
  const more = cellNode.querySelector(".month-more");
  assert.equal(more.textContent, "+3 more");
  more.onclick();
  assert.equal(grid.getAttribute("aria-label"), "Week calendar");
  assert.equal(columns()[0].dataset.date, "2026-09-07");

  showMonth(2026, 8, busy.slice(0, 4));
  assert.equal(monthDay("2026-09-09").querySelectorAll(".month-task").length, 4);
  assert.equal(monthDay("2026-09-09").querySelector(".month-more"), null);
  showWeek(MONDAY);
});

test("completed tasks stay out of month cards, counts and overflow but remain in week view", () => {
  const tasks = Array.from({ length: 6 }, (_, index) => task({
    uuid: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    description: `task ${index}`, status: index < 4 ? "pending" : "completed",
    due: `2026-09-09T${String(index === 4 ? 0 : 9 + index).padStart(2, "0")}:00:00+09:00`,
    allDay: index === 4,
  }));
  showMonth(2026, 8, tasks);
  try {
    const date = () => monthDay("2026-09-09");
    assert.equal(date().querySelectorAll(".month-task").length, 4);
    assert.equal(grid.querySelectorAll(".done").length, 0);
    assert.equal(date().querySelector(".month-more"), null);
    assert.equal(element("filter-summary").textContent, "4 calendar tasks");

    date().querySelector(".month-date").onclick();
    assert.equal(allBlocks().length, 6);
    assert.equal(grid.querySelectorAll(".done").length, 2);
    assert.equal(element("filter-summary").textContent, "6 calendar tasks");

    context.setView("month");
    absorb({ tasks: tasks.map((item, index) => index === 0
      ? { ...item, status: "completed" } : item), backlog: [], now: NOW });
    assert.equal(date().querySelectorAll(".month-task").length, 3);
    assert.equal(grid.querySelectorAll(".done").length, 0);
    assert.equal(element("filter-summary").textContent, "3 calendar tasks");
    date().querySelector(".month-date").onclick();
    assert.equal(allBlocks().length, 6);
    assert.equal(grid.querySelectorAll(".done").length, 3);
  } finally {
    showWeek(MONDAY);
  }
});

test("a month task with only a due says so instead of showing a bare time", () => {
  showMonth(2026, 8, [task({ description: "report", due: "2026-09-09T17:00:00+09:00" })]);
  assert.equal(monthDay("2026-09-09").querySelector(".when").textContent, "due 17:00");
  showWeek(MONDAY);
});

test("a refresh with the same names leaves the filter lists and summary alone", () => {
  show([]);
  const data = { tasks: [], backlog: [], now: NOW,
                 projects: [{ name: "lab", count: 2 }], tags: [{ name: "next", count: 1 }] };
  absorb(data);
  const option = element("filter-project").children[1];
  const datalist = element("project-options").children[0];
  const summary = element("filter-summary");
  let writes = 0;
  let text = summary.textContent;
  Object.defineProperty(summary, "textContent", {
    configurable: true,
    get() { return text; },
    set(value) { writes += 1; text = value; },
  });
  try {
    absorb(data);
    assert.equal(element("filter-project").children[1], option);
    assert.equal(element("project-options").children[0], datalist);
    assert.equal(writes, 0, "an unchanged live region is not rewritten");
    absorb({ ...data, projects: [{ name: "lab", count: 3 }] });
    assert.notEqual(element("filter-project").children[1], option);
    assert.match(element("filter-project").children[1].textContent, /\(3\)/);
  } finally {
    delete summary.textContent;
    summary.textContent = text;
  }
});
