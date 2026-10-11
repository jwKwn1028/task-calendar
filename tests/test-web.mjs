#!/usr/bin/env node
// Tests for the page script.
//
// web/app.js is a classic script that touches the document as it loads, so it
// is run here inside a vm context against a fake document just large enough
// for it. Its top-level function declarations land on that context's global
// object, which is how the tests below reach them -- they drive the real
// shipped file rather than a copy of its logic.

// Before any Date exists: the fixtures carry real offsets, so the zone the
// page renders them in has to be fixed.
process.env.TZ = "Asia/Seoul";

import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOUR_PX = 48;      // what every .slot reports, so the geometry is exact

// --- a document, only as much of one as app.js touches ----------------------

let focused = null;

function descendants(node) {
  return node.children.flatMap((child) => [child, ...descendants(child)]);
}

// Only the selector shapes app.js actually uses.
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
    isConnected: true,
    offsetHeight: HOUR_PX,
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
  if (!byId.has(id)) byId.set(id, makeNode());
  return byId.get(id);
}

// openPanel retitles the panel through a child heading.
element("panel").append(makeNode("h2"));

const body = makeNode("body");
body.dataset.token = "test-token";

// Every request the page would make, in order.
const sent = [];
const failingFetch = () => Promise.reject(new Error("the page must not reach the network here"));
let fetchImpl = failingFetch;
const documentListeners = {};
const windowListeners = {};
const sessionSent = [];
const timeouts = new Map();
let timerId = 0;
let sessionFetchImpl = () => new Promise(() => {});

const context = vm.createContext({
  console,
  window: {
    addEventListener(name, fn) { (windowListeners[name] ||= []).push(fn); },
  },
  document: {
    body,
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
  // The 15-second poll would otherwise hold the process open for ever.
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout(fn) { const id = ++timerId; timeouts.set(id, fn); return id; },
  clearTimeout(id) { timeouts.delete(id); },
  confirm: () => true,
});

vm.runInContext(readFileSync(join(ROOT, "web/app.js"), "utf8"), context,
                { filename: "web/app.js" });

const { lanes, spanOf, dayOf, classesFor, startOfWeek, addDays, sameDay, snap,
        iso, weekWindow, absorb, showWeek, openPanel, closePanel,
        beginMove, newTask } = context;

const grid = element("grid");
const panel = element("panel");

// An array built inside the vm has that context's Array.prototype, which a
// strict deep-equal will not accept. Copy it into this realm first.
const own = (list) => Array.from(list);

// --- fixtures ---------------------------------------------------------------

const MONDAY = new Date(2026, 8, 7);            // 7 September 2026, a Monday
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

// Put the given tasks on the given week and render, as a load would.
function show(tasks, { backlog = [], now = NOW, anchor = MONDAY } = {}) {
  showWeek(anchor);
  absorb({ tasks, backlog, now });
  sent.length = 0;
}

const columns = () => grid.querySelectorAll(".day");
const blocksIn = (index) =>
  columns()[index].children.filter((n) => n.classList.contains("block"));
const allBlocks = () => grid.querySelectorAll(".block");

// --- lane allocation --------------------------------------------------------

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

// --- which day a block belongs to, and how long it is -----------------------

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

// --- the theme's precedence -------------------------------------------------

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
            .includes("overdue"));       // now is 09:00 on the 7th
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

// --- time helpers -----------------------------------------------------------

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

test("weekWindow: a day of slack on each side of the week", () => {
  showWeek(MONDAY);
  assert.equal(weekWindow(), "from=2026-09-06&to=2026-09-14");
});

// --- what actually gets drawn -----------------------------------------------

test("a task due just after midnight is drawn at the top of its own morning", () => {
  // It used to be anchored by its 30-minute lead-in, which fell in the
  // previous week, and so was dropped from the grid entirely.
  show([task({ description: "early", due: "2026-09-07T00:15:00+09:00" })]);
  assert.equal(allBlocks().length, 1, "the block has to be drawn somewhere");
  const drawn = blocksIn(0);
  assert.equal(drawn.length, 1, "and that somewhere is Monday");
  assert.equal(drawn[0].style.top, "0px");
  assert.equal(drawn[0].style.height, "18px");   // the floor, not 15 minutes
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
  const drawn = blocksIn(2)[0];                  // Wednesday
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
  // The stylesheet pins both edges; the inline width has to win.
  assert.equal(first.style.right, "auto");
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
  assert.equal(chips[0].textContent, "read the paper");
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

// --- reachable without a pointer --------------------------------------------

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

// --- asynchronous request ordering -----------------------------------------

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

// --- gestures ---------------------------------------------------------------

// A pointerdown on a block, then the moves, then the end of the gesture.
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

// draw() does not stash the task on the node, so the tests do.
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
  drag(block, { dy: HOUR_PX });                  // exactly one hour down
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

  // The flag it sets has to be cleared, or the poll never runs again.
  const before = grid.children[0];
  absorb({ tasks: [], backlog: [], now: NOW });
  assert.notEqual(grid.children[0], before);
});

test("a click that does not move opens the block instead of moving it", () => {
  const block = showDraggable({ description: "seminar",
                                scheduled: "2026-09-07T09:00:00+09:00" });
  closePanel();
  drag(block, { dy: 1 });                        // under the 3px threshold
  assert.equal(sent.length, 0);
  assert.ok(panel.open);
});

// --- recurring tasks ----------------------------------------------------------

const SERIES = "33333333-3333-4333-8333-333333333333";
const OCCURRENCE = "44444444-4444-4444-8444-444444444444";

// The shapes the server sends: the template itself, one occurrence it has
// created, and one it has not created yet, projected onto Wednesday the 9th.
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

// Every write succeeds, answered as the server would, with an empty week.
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
