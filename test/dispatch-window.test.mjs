import assert from "node:assert/strict";
import test from "node:test";
import xterm from "@xterm/headless";
import { createPacoUiAdapter } from "../dist/extensions/dispatch-paco-ui.js";
import { timerNotice } from "../dist/extensions/dispatch/timers.js";
import { mountRuntime } from "./helpers/dispatch-runtime.mjs";
import { FloatingWindow } from "../dist/extensions/dispatch/floating-window.js";
import { TaskLog } from "../dist/extensions/dispatch/task-log.js";
import { receipt } from "../dist/extensions/dispatch/task-notices.js";
import { statusCounts, statusLabel, taskName, taskSummary } from "../dist/extensions/dispatch/task-state.js";
import { TaskWindow } from "../dist/extensions/dispatch/task-window.js";
import { createPacoTheme } from "../dist/tui/theme.js";
import { piTui } from "../dist/tui/pi-tui.js";

const theme = createPacoTheme("dark");
const plain = piTui.stripTerminalSequences;
const click = (width, x, y) => ({ type: "click", button: "left", width, x, y });

test("the shared frame translates only body cells, absorbs edge clicks and forgets stale headers", () => {
  const events = [];
  class Example extends FloatingWindow {
    escapeAction() { return "back"; }
    escape() { events.push("back"); }
    mouse({ x, y, width, height }) { events.push([x, y, width, height]); }
    content() { return { title: "检查", position: " 1/2 ", hints: "y copy", rows: ["first", "last"] }; }
  }
  const win = new Example(theme, { terminalRows: () => 40, close: () => events.push("close"), requestRender() {} });
  const [top, first, last, footer] = win.render(40).map(plain);
  assert.equal(first, `│ ${"first".padEnd(36)} │`);
  assert.equal(last, `│ ${"last".padEnd(36)} │`);
  assert.equal(footer, `╰─ 1/2 ${"─".repeat(23)} y copy ─╯`);
  const original = win.content();
  win.content = () => ({ ...original, edge: [""] });
  assert.equal(plain(win.render(40)[1]), `│ ${"first".padEnd(38)}`, "an empty custom edge still fills the frame");
  const hit = (x, y, extra) => win.handleMouse({ ...click(40, x, y), ...extra });
  for (const pt of [[1, 1], [38, 2], [2, 3], [2, -1], [2, 1, { button: "right" }], [2, 2, { type: "move" }]]) {
    assert.deepEqual(hit(...pt), { handled: true });
  }
  assert.deepEqual(hit(2, 1), { handled: true });
  hit(37, 2);
  assert.deepEqual(events, [[0, 0, 36, 2], [35, 1, 36, 2]]);
  events.length = 0;
  const esc = piTui.visibleWidth(top.split("←")[0]);
  const close = piTui.visibleWidth(top.split("[×]")[0]);
  for (const x of [esc - 1, close - 1, close + 3]) hit(x, 0);
  assert.deepEqual(events, []);
  for (const x of [esc, close - 2, close, close + 1, close + 2]) assert.deepEqual(hit(x, 0), { handled: true, render: true });
  win.invalidate();
  assert.deepEqual(hit(close, 0), { handled: true });
  assert.deepEqual(events, ["back", "back", "close", "close", "close"]);
  for (const width of [9, 10, 12, 13, 20, 21, 40]) {
    const title = plain(win.render(width)[0]);
    assert.equal(title.includes("Esc"), width >= 13);
    assert.equal(title.includes("← Esc back"), width >= 21);
    assert.ok(title.endsWith(width < 10 ? "[×]" : "[×]─╮"));
  }
});

function taskRuntime(items, extras = []) {
  return {
    host: { ui: { extraItems: () => extras } },
    gate: { sessionId: () => "s1" },
    registry: { listForSession: id => (id === "s1" ? [...items] : []), resolve: ref => ({ id: ref }) },
    board: { read: () => [], maxSeq: () => 0 },
  };
}

test("a selection and a clipped label keep their own backgrounds up to the shared window border", async t => {
  for (const appearance of ["light", "dark"]) {
    const colors = createPacoTheme(appearance);
    const items = ["short", "long".repeat(25), "clipped".repeat(12)].map((task, i) => ({ id: `job_${i}`, task, status: "completed" }));
    const view = new TaskWindow(colors, taskRuntime(items), { kind: "items" }, { terminalRows: () => 30, requestRender() {} });
    const term = new xterm.Terminal({ cols: 48, rows: 18, allowProposedApi: true });
    t.after(() => term.dispose());
    for (const selected of [0, 1, 2]) {
      if (selected > 0) view.handleInput("j");
      const frame = view.render(48);
      await new Promise(resolve => term.write(`\x1b[H${frame.join("\r\n")}`, resolve));
      const bg = (x, y) => term.buffer.active.getLine(y).getCell(x).getBgColor();
      const shell = bg(0, 1);
      const highlight = bg(2, selected + 1);
      assert.notEqual(shell, highlight);
      assert.match(plain(frame[2]), /…/);
      for (const y of [1, 2, 3]) {
        for (let x = 0; x < 48; x++) assert.equal(bg(x, y), y === selected + 1 && x >= 2 && x < 46 ? highlight : shell, `${appearance} at ${x},${y}`);
      }
    }
  }
});

test("a live log follows new output until scrolled away, and resumes following at the end", () => {
  const log = new TaskLog();
  const lines = Array.from({ length: 22 }, (_, i) => `line-${i}`);
  const show = (mode = "live") => log.show(theme, lines, 50, 5, mode === "live");
  assert.equal(plain(show().rows.at(-1)), "line-21", "a live log opens at the end");
  log.scroll(-3);
  const paused = show().rows.map(plain);
  lines.push("newest");
  assert.deepEqual(show().rows.map(plain), paused, "scrolled up: new lines do not move the view");
  assert.doesNotMatch(paused.join("\n"), /newest/);
  log.key("G");
  assert.equal(plain(show().rows.at(-1)), "newest", "back at the end: follows again");
  lines.push("later");
  assert.equal(plain(show().rows.at(-1)), "later", "new lines keep arriving at the end once resumed");

  const finished = new TaskLog();
  const frame = () => finished.show(theme, lines, 50, 5, false);
  assert.equal(plain(frame().rows[0]), "line-0", "a finished log opens at the top");
  assert.match(plain(frame().position), /1–5\/24/);
  finished.key("G");
  assert.match(plain(frame().position), /20–24\/24/);
  finished.key("g");
  assert.match(plain(frame().position), /1–5\/24/);
});

test("TaskWindow lists this session's tasks and switches selection, detail, board and back", () => {
  const items = [
    { id: "bg_11112222", kind: "bg", status: "exited", exitCode: 0, label: "npm test", startedAt: 1000, finishedAt: 4000 },
    { id: "job_aaaabbbb", kind: "job", name: "review", status: "running", task: "check code", startedAt: 2000 },
  ];
  const extras = [{ id: "mon_demo", active: true, status: "running", row: () => "◐ mon_demo running monitor", detail: () => ({ title: "monitor mon_demo", subtitle: "running", lines: ["GET /health 200"] }) }];
  const runtime = {
    ...taskRuntime(items, extras),
    bg: { report: () => ({ summary: { status: "exited", exitCode: 0, active: false }, text: "bg_11112222 exited with code 0 after 3s: npm test\nall green\nFull log: /tmp/bg.log" }) },
  };
  let closes = 0;
  const view = new TaskWindow(theme, runtime, { kind: "items" }, { terminalRows: () => 30, requestRender() {}, close() { closes += 1; } });
  const frame = (width = 80) => view.render(width).map(plain);
  let rows = frame();
  assert.match(rows[0], /^╭─ Tasks/);
  assert.match(rows.join("\n"), /◐ running.*@review.*check code/);
  assert.match(rows.join("\n"), /✓ completed.*npm test/);
  assert.match(rows.join("\n"), /mon_demo/);
  assert.equal(rows.filter(row => row.includes("▸")).length, 1, "exactly one row is selected");
  assert.match(rows.at(-1), / 1\/3 /);
  assert.equal(view.handleMouse({ type: "wheel", wheelDelta: 1, width: 80, height: 30, x: 10, y: 5 })?.handled, true);
  rows = frame();
  assert.match(rows.join("\n"), /▸ ✓ completed.*npm test/, "the wheel moves the selection");
  assert.match(rows.at(-1), / 2\/3 /);

  view.handleInput("j");
  view.handleInput("j");
  view.handleInput("\r");
  rows = frame();
  assert.match(rows[0], /monitor mon_demo/);
  assert.match(rows.join("\n"), /GET \/health 200/);
  view.handleInput("\x1b");
  rows = frame();
  assert.match(rows[0], /^╭─ Tasks/);
  assert.match(rows[3], /▸ .*mon_demo/, "the selected row survives going back");
  view.handleInput("k");
  view.handleInput("\r");
  rows = frame();
  assert.match(rows[0], /bg_11112222/);
  assert.match(rows.join("\n"), /all green/);
  assert.match(rows[0], /Esc back/);
  view.handleInput("\x1b");
  view.handleInput("\x1b");
  assert.equal(closes, 1);
});

test("a taller viewport clamps the list scroll so earlier tasks become visible again", () => {
  const items = Array.from({ length: 15 }, (_, i) => ({ id: `job_${i}`, task: `task-${i}`, status: "completed" }));
  let rows = 10;
  const view = new TaskWindow(theme, taskRuntime(items), { kind: "items" }, { terminalRows: () => rows, requestRender() {} });
  const frame = () => view.render(60).map(plain);
  view.handleInput("G");
  const short = frame();
  assert.match(short.join("\n"), /task-14/);
  assert.doesNotMatch(short.join("\n"), /task-0\b/);
  rows = 30;
  const tall = frame();
  assert.match(tall.join("\n"), /task-0\b/);
  assert.match(tall.join("\n"), /task-14/);
});

test("a board window shows the peer board and closes on Esc", () => {
  const messages = [{ seq: 1, sender: "parser", text: "@coordinator ready", timestamp: 0 }];
  const runtime = { ...taskRuntime([]), board: { read: () => messages, maxSeq: () => 1 } };
  let closes = 0;
  const view = new TaskWindow(theme, runtime, { kind: "board" }, { terminalRows: () => 30, requestRender() {}, close() { closes += 1; } });
  const rows = view.render(80).map(plain);
  assert.match(rows[0], /Board/);
  assert.match(rows.join("\n"), /@parser/);
  assert.match(rows.join("\n"), /@coordinator ready/);
  view.handleInput("\x1b");
  assert.equal(closes, 1);
});

test("display fields keep zero exits, counted states, waiting and queued summaries distinct", () => {
  const exited = { status: "exited", exitCode: 0 };
  assert.equal(plain(statusLabel(theme, exited)), "✓ completed");
  assert.equal(plain(statusCounts(theme, [exited, exited, { status: "failed" }])), "2 completed, 1 failed");
  assert.equal(taskSummary({ status: "running", parked: true }), "Waiting on the board");
  assert.equal(taskSummary({ status: "queued", lastSummary: "starting" }), "starting");
  assert.equal(taskSummary({ status: "completed", parked: true, result: "finished" }), "finished");
  assert.equal(taskName({ id: "job_a", agent: "reader" }), "reader");
  assert.equal(taskName({ id: "job_a" }), "job_a");
});

test("monitor timeout and flood are failures in the list and footer on either theme", () => {
  const monitors = ["timed_out", "flooded"].map((status, i) => ({ id: `mon_${i}`, status, description: "watch", eventCount: 0 }));
  for (const appearance of ["light", "dark"]) {
    const colors = createPacoTheme(appearance);
    const adapter = createPacoUiAdapter(() => ({ gate: { ctx: { ui: { theme: colors } } } }), { listMonitors: () => monitors });
    const [expired, flooded] = adapter.extraItems();
    assert.ok(expired.row(colors).includes(colors.fg("error", "✗ timed out")));
    assert.ok(flooded.row(colors).includes(colors.fg("error", "✗ flooded")));
    assert.ok(adapter.status([], 0).includes(colors.fg("error", "✗ 2")));
  }
});

test("independent Pi counts an unread one-shot until acknowledgment without counting schedules or other sessions", async t => {
  const { runtime, fake } = await mountRuntime(t);
  fake.setIdle(false);
  const updates = [];
  fake.ctx.ui.setStatus = (name, value) => updates.push([name, value]);
  const id = "tm_1234abcd";
  const text = timerNotice({ id, kind: "follow_up", prompt: "review" });
  runtime.ledger.put("tm_ffffffff", { text }, { originSessionId: "other" });
  runtime.ledger.put(`${id}:123`, { text: `[schedule ${id} every:1h] review` });
  runtime.ledger.put(id, { text });
  assert.deepEqual(updates, [["tasks", "✓ 1"]]);
  runtime.ledger.put("bg_00000111", { text: "bg_00000111 exited with code 2 after 3s: check" });
  assert.deepEqual(updates.at(-1), ["tasks", "✓ 1 · ✗ 1"]);
  runtime.ledger.collect(id);
  assert.deepEqual(updates.at(-1), ["tasks", "✗ 1"]);
});

test("receipts name an item and its terminal state from the first notice line", () => {
  for (const [text, state] of [["cancelled", "cancelled"], ["aborted (code 143)", "cancelled"], ["lost", "lost"], ["stopped after its 30s lifetime; pass a larger timeout", "timed out"]]) {
    const { item, body } = receipt(`bg_01234567 ${text} after 10s: npm test`);
    assert.equal(item.id, "bg_01234567");
    assert.equal(item.status, state);
    assert.equal(body, "npm test");
  }
  const { item } = receipt("bg_01234567 (daemon) exited with code 0 after 8s: serve");
  assert.equal(item.status, "exited");
  assert.equal(item.exitCode, 0);
  assert.equal(receipt("[board #3] @editor: done"), undefined);
});
