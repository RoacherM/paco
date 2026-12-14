import assert from "node:assert/strict";
import test from "node:test";
import { FloatingWindow } from "../dist/extensions/dispatch/floating-window.js";
import { TaskLog } from "../dist/extensions/dispatch/task-log.js";
import { TaskInventory } from "../dist/extensions/dispatch/task-inventory.js";
import { receipt, taskNotice } from "../dist/extensions/dispatch/task-notices.js";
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

test("log navigation respects exact toolbar boundaries, first-line matches and the last page", () => {
  const log = new TaskLog(() => {});
  const lines = ["hit A", "line", "hit B", "end"];
  const frame = () => log.show(theme, lines, 8, 3, "finished");
  const range = () => plain(frame().position).trim();
  assert.equal(range(), "1–2/4");
  for (const x of [-1, 8]) log.click(x);
  assert.equal(log.searching, false);
  log.key("G");
  assert.equal(range(), "3–4/4");
  log.click(7);
  assert.equal(log.searching, true);
  log.key("hit");
  assert.equal(range(), "1–2/4");
  log.scroll(1);
  assert.match(plain(frame().rows[0]), /^1\/2/);
  assert.equal(range(), "2–3/4");
  log.key("\r");
  assert.match(plain(frame().rows[0]), /^2\/2/);
  assert.equal(range(), "3–4/4");
  log.key("\r");
  assert.equal(range(), "1–2/4");
  log.cancelSearch();
  log.scroll(1);
  lines.push("appended");
  assert.equal(range(), "2–3/5");
  log.scroll(-9);
  assert.equal(range(), "1–2/5");
});

test("rewrapping a search keeps a valid match and pausing follow survives new log lines", () => {
  const log = new TaskLog(() => {});
  const lines = ["a long enough prefix", "hit A", "separator", "hit B", "last"];
  const frame = width => log.show(theme, lines, width, 3, "live").rows.map(plain);
  assert.equal(frame(40).at(-1), "last");
  log.key("/");
  lines.push("new");
  assert.equal(frame(40).at(-1), "last");
  log.key("hit");
  assert.match(frame(40)[0], /^1\/2/);
  assert.match(frame(10)[0], /^1\/2/);
  log.key("\r");
  assert.match(frame(10)[0], /^2\/2/);
  log.scroll(1);
  lines.push("more");
  assert.equal(frame(10).at(-1), "new");
  log.cancelSearch();
  log.scroll(1);
  lines.push("newest");
  assert.equal(frame(40).at(-1), "newest");
});

test("a scoped collection keeps fallback rows, highlights only its selection and changes tabs at the drawn columns", () => {
  const a = { id: "job_a", status: "completed", name: "first", result: "passed", startedAt: 1000, finishedAt: 61000 };
  const b = { id: "job_b", status: "failed", task: "second", error: "denied", startedAt: 1000, finishedAt: 60000 };
  const inventory = { runtime: { host: {}, board: { maxSeq: () => 4, read: () => [] } }, list: () => [a, { ...b, id: "unrelated", task: "third" }] };
  const window = new TaskWindow(theme, inventory, { kind: "items", title: "Wait results", items: [a, b] }, { requestRender() {}, terminalRows: () => 26 });
  const render = () => window.render(80).map(plain);
  const start = render();
  assert.equal(start.length, 12);
  assert.match(start[0], /Wait results/);
  assert.match(start[1], /Tasks \(2\).*Board \(#4\)/);
  assert.match(start[3], /▸ ✓ completed +@first · passed +1m0s │$/);
  assert.match(start[4], /✗ failed +second · denied +59s │$/);
  assert.doesNotMatch(start.join("\n"), /third/);
  assert.match(start.at(-1), /1\/2/);
  const [selected] = theme.bg("selectedBg", "sample").split("sample");
  assert.ok(selected);
  assert.equal(window.render(80)[3].includes(selected), true);
  assert.equal(window.render(80)[4].includes(selected), false);
  const key = data => { window.handleInput(data); return render().join("\n"); };
  assert.match(key("k"), /▸ .*@first/);
  assert.match(key("/"), /2\/2/);
  assert.match(key("\x1b[B"), /▸ .*second/);
  assert.match(key("\x1b[A"), /▸ .*first/);
  assert.match(key("missing"), /No matching tasks/);
  assert.match(key("\x1b"), /1 completed, 1 failed/);
  const hit = x => { assert.deepEqual(window.handleMouse(click(80, x, 1)), { handled: true, render: true }); return render()[0]; };
  const board = start[1].indexOf("Board");
  assert.match(hit(board - 2), /Wait results/);
  assert.match(hit(board - 1), /Board/);
  assert.match(hit(start[1].indexOf("Tasks") - 1), /Wait results/);
  assert.match(hit(board + "Board (#4) ".length), /Wait results/);
});

test("a pasted query and immediate Enter open only a matching task, even between frames", () => {
  const rows = [{ id: "job_a", status: "completed", name: "first" }, { id: "job_b", status: "failed", name: "第二个", error: "denied" }];
  const runtime = { host: {}, registry: { resolve() { throw new Error("not live"); } } };
  const view = new TaskWindow(theme, { runtime, list: () => rows, find: id => rows.find(row => row.id === id) }, { kind: "items" },
    { requestRender() {}, terminalRows: () => 26 });
  const frame = () => view.render(72).map(plain).join("\n");
  const paste = text => view.handleInput(`\x1b[200~${text}\x1b[201~`);
  assert.match(frame(), /▸ .*@first/);
  view.handleInput("/");
  for (const invalid of ["\x1b", "\r", "no\nlines", "\x1b[31mred", "a\tb"]) paste(invalid);
  view.handleInput("\x1b[200~incomplete-paste");
  assert.match(frame(), /\/█  2\/2/);
  paste("第二个𠮷");
  view.handleInput("\x7f");
  assert.match(frame(), /\/第二个█  1\/2/);
  for (let i = 0; i < 4; i++) view.handleInput("\x7f");
  assert.match(frame(), /Esc close/);
  view.handleInput("g");
  assert.match(frame(), /▸ .*@first/);
  view.handleInput("/");
  paste("第二个");
  view.handleInput("\r");
  assert.match(frame(), /Saved result.*failed.*denied/s);
  view.handleInput("\x1b");
  assert.match(frame(), /\/第二个█  1\/2/);
  paste("missing");
  view.handleInput("\r");
  assert.match(frame(), /No matching tasks/);
});

test("restoring a branch ignores lookalike messages, headers and unrelated tools, even without live workers", () => {
  const job = { id: "job_abcd1234", status: "completed", result: "real" };
  const impostor = { ...job, id: "job_eeee1234", result: "unrelated" };
  const inventory = new TaskInventory({ gate: { sessionId: () => "owner" }, registry: { listForSession: () => [] } });
  const entries = [
    { type: "model_change" },
    { type: "custom_message", customType: "other", content: `${impostor.id} completed: unrelated` },
    { type: "message", message: { role: "assistant", toolName: "task", details: impostor } },
    { type: "message", message: { role: "toolResult", toolName: "read", details: impostor } },
    { type: "message", message: { role: "toolResult", toolName: "task_status", details: { items: [job] } } },
  ];
  inventory.restore({ mode: "tui", sessionManager: { getBranch: () => entries } });
  assert.deepEqual(inventory.list(), [job]);
  inventory.restore({ mode: "tui", sessionManager: {} });
  assert.deepEqual(inventory.list(), []);
});

test("history preserves identity but a new run cannot inherit an old error, timeout or output", () => {
  const id = "job_abcd1234";
  const inventory = new TaskInventory({});
  const restore = (...reports) => {
    const entries = reports.map(job => ({ type: "message", message: { role: "toolResult", toolName: "task", details: { job: { id, ...job } } } }));
    inventory.restore({ mode: "tui", sessionManager: { getBranch: () => entries } });
    return inventory.find("check");
  };
  const old = { status: "partial", name: "check", task: "validate", stoppedBy: "timeout", result: "partial", startedAt: 1, finishedAt: 2 };
  const done = { status: "completed", result: "passed", startedAt: 3, finishedAt: 4 };
  for (const first of [old, { ...old, status: "failed", error: "denied" }]) {
    const latest = restore(first, done, { status: "completed", startedAt: 3, label: "validate" });
    assert.equal(plain(statusLabel(theme, latest)), "✓ completed");
    assert.equal(taskSummary(latest), "passed");
    assert.equal(taskName(latest), "@check  validate");
  }
  assert.equal(restore(old, { status: "partial", startedAt: 3 }).stoppedBy, undefined);
  const pending = restore(old, done, { status: "running", currentActivity: "checking" });
  assert.equal(pending.status, "unavailable");
  assert.equal(pending.result, undefined);
  assert.equal(pending.finishedAt, undefined);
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

test("only a left click opens a matching notification, including Board and terminal stop reasons", () => {
  for (const [text, state] of [["cancelled", "cancelled"], ["aborted (code 143)", "cancelled"], ["lost", "lost"], ["stopped after its 30s lifetime; pass a larger timeout", "timed out"]]) {
    const { item, body } = receipt(`bg_01234567 ${text} after 10s: npm test`);
    assert.equal(item.id, "bg_01234567");
    assert.equal(item.status, state);
    assert.equal(body, "npm test");
  }
  const pages = [];
  const runtime = { openView: page => pages.push(page) };
  const open = click(80, 3, 0);
  const board = taskNotice(theme, { content: "[board #3] @editor: done", details: { keys: ["board:3"] } }, false, runtime);
  assert.equal(board.handleMouse({ ...open, button: "right" }), undefined);
  assert.equal(board.handleMouse({ ...open, type: "move" }), undefined);
  board.handleMouse(open);
  assert.deepEqual(pages, [{ kind: "board" }]);
  const notice = taskNotice(theme, { content: "job_123 completed: unrelated", details: { keys: ["job_456"] } }, false, runtime);
  assert.equal(notice.handleMouse(open), undefined);
  assert.equal(notice.handleMouse({ ...open, y: 18 }), undefined);
  assert.equal(pages.length, 1);
});
