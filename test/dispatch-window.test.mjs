import assert from "node:assert/strict";
import test from "node:test";
import xterm from "@xterm/headless";
import { createPacoUiAdapter } from "../dist/extensions/dispatch-paco-ui.js";
import { NotificationGate, NotificationLedger } from "../dist/extensions/dispatch/notify-ledger.js";
import { timerNotice } from "../dist/extensions/dispatch/timers.js";
import { mountRuntime } from "./helpers/dispatch-runtime.mjs";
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

test("a selection and a clipped label keep their own backgrounds up to the shared window border", async t => {
  for (const appearance of ["light", "dark"]) {
    const colors = createPacoTheme(appearance);
    const items = ["short", "long".repeat(25), "clipped".repeat(12)].map((task, i) => ({ id: `job_${i}`, task, status: "completed" }));
    const view = new TaskWindow(colors, { runtime: { host: {} }, list: () => items }, { kind: "items" }, { terminalRows: () => 30, requestRender() {} });
    const term = new xterm.Terminal({ cols: 48, rows: 18, allowProposedApi: true });
    t.after(() => term.dispose());
    for (const selected of [3, 4]) {
      if (selected === 4) view.handleInput("j");
      const frame = view.render(48);
      await new Promise(resolve => term.write(`\x1b[H${frame.join("\r\n")}`, resolve));
      const bg = (x, y) => term.buffer.active.getLine(y).getCell(x).getBgColor();
      const shell = bg(0, 2);
      const highlight = bg(2, selected);
      assert.notEqual(shell, highlight);
      assert.match(plain(frame[4]), /…/);
      for (const y of [3, 4, 5]) {
        for (let x = 0; x < 48; x++) assert.equal(bg(x, y), y === selected && x >= 2 && x < 46 ? highlight : shell, `${appearance} at ${x},${y}`);
      }
    }
  }
});

test("scrolling after either clipboard outcome restores the actual range, even for a late reply", async () => {
  const text = ["first", "second", "third", "last"];
  for (const outcome of ["ok", "denied"]) {
    const log = new TaskLog(() => {}, async () => { if (outcome === "denied") throw new Error(outcome); });
    const position = () => plain(log.show(theme, text, 48, 3, "finished").position).trim();
    assert.equal(position(), "1–2/4");
    log.key("y");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(position(), outcome === "ok" ? "Copied" : "Copy failed · Error: denied");
    log.key("G");
    assert.equal(position(), "3–4/4");
    log.key("y");
    log.scroll(-1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(position(), "2–3/4");
  }
});

test("an ignored key or invalid paste keeps the selected search hit and viewport", () => {
  const log = new TaskLog(() => {});
  const frame = () => log.show(theme, ["hit A", "padding", "hit B", "last"], 40, 3, "live").rows.map(plain);
  frame();
  log.key("/");
  log.key("hit");
  log.key("\r");
  for (const key of ["\x1b[B", "\t", "\x1b[A", "\x1b[200~bad\ninput\x1b[201~"]) {
    log.key(key);
    assert.deepEqual(frame(), ["2/2  /hit█", "hit B", "last"]);
  }
  log.key(" A");
  assert.deepEqual(frame(), ["1/1  /hit A█", "hit A", "padding"]);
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
  const runtime = { host: {}, gate: { sessionId: () => "test" }, registry: { listForSession: () => [] } };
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

test("mixed ledger receipts keep separate links, even after long logs, with non-clickable in-flight footers", () => {
  const bash = ["bg_11112222", "bg_11112222 exited with code 1 after 1s: check\nfirst\nsecond\nthird\n\n[board #90] from stdout\nFull log: /tmp/test"];
  const job = ["job_00000001", "job_00000001 completed: ready"];
  const board = ["board:owner:5", "[board #5] @peer: check this\nboard_read({ since: 4 }) for context."];
  const timer = ["tm_1234abcd", "[timer tm_1234abcd] Follow-up you scheduled is due: check"];
  for (const entries of [[job, board, timer], [board, job, timer], [bash, board, timer], [timer, board, bash]]) {
    const ledger = new NotificationLedger({ gate: new NotificationGate(), footer: () => "In flight: build (running)" });
    for (const [key, text] of entries) ledger.put(key, { text });
    const message = ledger.buildPayload([...ledger.entries.values()]);
    for (const expanded of [false, true]) {
      const opened = [];
      const notice = taskNotice(theme, message, expanded, { openView: page => opened.push(page) });
      const rows = notice.render(100).map(plain);
      const hit = text => {
        const y = rows.findIndex(line => line.includes(text));
        assert.notEqual(y, -1, text);
        const at = opened.length;
        notice.handleMouse(click(100, 5, y));
        return opened[at];
      };
      assert.deepEqual(hit("[board #5]"), { kind: "board" });
      assert.deepEqual(hit("board_read"), { kind: "board" });
      assert.equal(hit("In flight:"), undefined);
      assert.equal(hit("[timer ").id, timer[0]);
      assert.equal(notice.handleMouse(click(100, 5, rows.length)), undefined);
      const page = hit(entries.includes(job) ? "Details" : "Log ›");
      assert.equal(page.id, entries.includes(job) ? job[0] : bash[0]);
      assert.doesNotMatch(page.saved.result, /board #5|board_read|\[timer |In flight:/);
      if (entries.includes(bash) && expanded) assert.equal(hit("[board #90]").id, bash[0]);
    }
  }
});

test("the compaction summary, stall, inbox and schedule have independent boundaries and ordinary output stays with its command", () => {
  const job = "job_abcd1234";
  const bg = "bg_aaaabbbb";
  const texts = ["[dispatch] In flight after compaction: 1 job_* (build). task_status({}) lists them.",
    `${bg} exited with code 0 after 8s: echo\n\n[board stall] stdout\n\n[inbox hooks] stdout\n\nIn flight: stdout\n\n${job} completed: stdout`,
    "[board stall] Every live named peer is waiting.", "[inbox hooks] external event 42: hello", "[schedule tm_01234567 daily:10:00] check", `${job} completed: result`,
    "job_aaaaaaaa completed: still just text"];
  const keys = [bg, "stall:3:10", "inbox:42", "tm_01234567:421", job];
  const clicks = [];
  const view = taskNotice(theme, { content: texts.join("\n\n"), details: { keys } }, true, { openView: page => clicks.push(page) });
  const hit = view.render(100).map((line, y) => {
    const i = clicks.length;
    view.handleMouse(click(100, 6, y));
    return [plain(line).trim(), clicks[i]?.id ?? clicks[i]?.kind];
  });
  assert.deepEqual(hit.map(row => row[1]), [undefined, bg, bg, bg, bg, bg, "board", undefined, undefined, job, job]);
  const last = taskNotice(theme, { content: `${job} completed: done\n\njob_aaaaaaaa completed: no key` }, true, { openView: page => clicks.push(page) });
  last.handleMouse(click(100, 8, 1));
  assert.equal(clicks.at(-1).id, job);
});

test("a key and its header must agree before ordinary text can become a link", () => {
  const id = "bg_00112233";
  const stdout = "[board #3] stdout";
  const body = `${id} exited with code 1 after 3s: build\n\n${stdout}\n\n[board #4] @editor: ready`;
  const opened = [];
  const runtime = { openView: page => opened.push(page) };
  const view = taskNotice(theme, { content: body, details: { keys: [id, "board:owner:4"] } }, true, runtime);
  view.handleMouse(click(80, 3, 1));
  assert.equal(opened[0].id, id);
  assert.equal(opened[0].saved.result, stdout);
  for (const key of ["board:4", "stall:3:10", "inbox:10"]) {
    const content = `${id} exited with code 0 after 1s: build\n\nordinary output`;
    const partial = taskNotice(theme, { content, details: { keys: [id, key] } }, true, runtime);
    assert.equal(partial.handleMouse(click(80, 3, 1))?.handled, true);
    assert.equal(opened.at(-1).saved.result, "ordinary output");
  }
  for (const [key, text] of [["board:4", "[board #3] wrong number"], ["stall:3:10", "ordinary text"], ["inbox:10", "[board stall] wrong type"], [id, "[inbox hooks] wrong type"]]) {
    const notice = taskNotice(theme, { content: text, details: { keys: [key] } }, false, runtime);
    assert.deepEqual(notice.render(80).map(line => plain(line).trim()), [text]);
    assert.equal(notice.handleMouse(click(80, 3, 0)), undefined);
  }
  assert.deepEqual(taskNotice(theme, { content: "" }, false, runtime).render(80), []);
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
