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

const context = vm.createContext({
  console,
  document: {
    body,
    createElement: (tag) => makeNode(tag),
    getElementById: element,
    addEventListener() {},
  },
  fetch(path, init = {}) {
    sent.push({ path, method: init.method || "GET",
                body: init.body ? JSON.parse(init.body) : null });
    return Promise.reject(new Error("the page must not reach the network here"));
  },
  // The 15-second poll would otherwise hold the process open for ever.
  setInterval: () => 0,
  clearInterval: () => {},
  confirm: () => true,
});

vm.runInContext(readFileSync(join(ROOT, "web/app.js"), "utf8"), context,
                { filename: "web/app.js" });

const { lanes, spanOf, dayOf, classesFor, startOfWeek, addDays, sameDay, snap,
        iso, weekWindow, absorb, showWeek, openPanel, closePanel,
        beginMove } = context;

const grid = element("grid");
const panel = element("panel");

// An array built inside the vm has that context's Array.prototype, which a
// strict deep-equal will not accept. Copy it into this realm first.
const own = (list) => Array.from(list);

// --- fixtures ---------------------------------------------------------------

const MONDAY = new Date(2026, 8, 7);            // 7 September 2026, a Monday
const NOW = "2026-09-07T09:00:00+09:00";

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
  assert.ok(panel.classList.contains("open"));
  assert.equal(element("f-desc").value, "seminar");
});

test("the closed panel leaves the tab order, and says so", () => {
  openPanel(task({ description: "seminar" }));
  assert.equal(panel.getAttribute("inert"), null);
  assert.equal(panel.getAttribute("aria-hidden"), "false");
  closePanel();
  assert.equal(panel.getAttribute("inert"), "");
  assert.equal(panel.getAttribute("aria-hidden"), "true");
});

test("closing the panel hands focus back to whatever opened it", () => {
  show([task({ scheduled: "2026-09-07T09:00:00+09:00" })]);
  const block = blocksIn(0)[0];
  openPanel(task({ description: "seminar" }), block);
  assert.equal(focused, element("f-desc"), "the panel takes focus when it opens");
  closePanel();
  assert.equal(focused, block);
});

// --- gestures ---------------------------------------------------------------

// A pointerdown on a block, then the moves, then the end of the gesture.
function drag(block, { dy, end = "pointerup" }) {
  const event = { button: 0, pointerId: 1, clientX: 10, clientY: 100,
                  target: block, stopPropagation() {}, preventDefault() {} };
  beginMove(event, block, JSON.parse(block.dataset.task), columns());
  block.listeners.pointermove[0]({ clientX: 10, clientY: 100 + dy });
  block.listeners[end][0]({ clientX: 10, clientY: 100 + dy });
}

// draw() does not stash the task on the node, so the tests do.
function showDraggable(fields) {
  const one = task(fields);
  show([one]);
  const block = blocksIn(0)[0];
  block.dataset.task = JSON.stringify(one);
  return block;
}

test("a drag that lands writes the time it was dropped at", () => {
  const block = showDraggable({ scheduled: "2026-09-07T09:00:00+09:00",
                                due: "2026-09-07T10:00:00+09:00" });
  drag(block, { dy: HOUR_PX });                  // exactly one hour down
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "POST");
  assert.match(sent[0].path,
               /^\/api\/task\/11111111-1111-4111-8111-111111111111\?from=/);
  assert.deepEqual(sent[0].body, { scheduled: "2026-09-07T10:00:00",
                                   due: "2026-09-07T11:00:00" });
});

test("a drag carries the read window, so the reply matches the screen", () => {
  const block = showDraggable({ scheduled: "2026-09-07T09:00:00+09:00" });
  drag(block, { dy: HOUR_PX });
  assert.ok(sent[0].path.endsWith("?from=2026-09-06&to=2026-09-14"));
});

test("the poll cannot rebuild the grid under a drag in flight", () => {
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
  assert.ok(panel.classList.contains("open"));
});
