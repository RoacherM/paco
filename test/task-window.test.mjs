import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { removeTempDir } from "./helpers/temp-dir.mjs";
import { createPacoUiAdapter, monitorRow, monitorViewTarget } from "../dist/extensions/dispatch-paco-ui.js";
import { itemDetailView } from "../dist/extensions/dispatch/task-content.js";
import { TaskWindow } from "../dist/extensions/dispatch/task-window.js";
import { TaskLog, movement } from "../dist/extensions/dispatch/task-log.js";
import { outcome, recordsFrom, statusLabel } from "../dist/extensions/dispatch/task-state.js";
import { createPacoTheme } from "../dist/tui/theme.js";
import { piTui } from "../dist/tui/pi-tui.js";
import { toolBlock } from "../dist/tui/tools/block.js";

const theme = createPacoTheme("dark");
const plain = piTui.stripTerminalSequences;
const click = (y, x = 10, width = 66) => ({ type: "click", button: "left", x, y, width });
const job = { id: "job_aaaabbbb", name: "config", task: "核对配置", status: "completed", result: "Saved high" };
const bad = { id: "bg_11112222", label: "check CLI", status: "exited", exitCode: 1 };

function transcript() {
  const opened = [];
  const runtime = { openView: page => opened.push(page) };
  const adapter = createPacoUiAdapter(() => runtime);
  function call(tool, args, details, width = 42) {
    const renderers = toolBlock(tool, adapter.toolRenderers[tool], target => assert.fail(`wrong viewer ${target.title}`));
    const context = { state: {}, args, isPartial: false, expanded: false, executionStarted: true, durationMs: 320 };
    const header = renderers.renderCall(args, theme, context);
    const result = renderers.renderResult({ content: [{ type: "text", text: "received" }], details }, context, theme, context);
    const rows = header.render(width).map(plain);
    for (const row of rows) assert.ok(piTui.visibleWidth(row) <= width, row);
    return { header, rows, result };
  }
  return { opened, adapter, call };
}

test("batch, wait and status calls open exactly their own task records including nested snapshots", () => {
  const { call, opened } = transcript();
  for (const [name, args, details, title] of [
    ["task", { tasks: [{ task: job.task }, { task: "check CLI" }] }, { jobs: [{ job }, bad] }, "Parallel tasks"],
    ["task_wait", { ids: [job.name, bad.id] }, { items: [{ job }, bad], waitEnd: "settled" }, "Wait results"],
    ["task_status", {}, { items: [job, bad] }, "Tasks"],
  ]) {
    const { header, rows } = call(name, args, details);
    assert.match(rows.join("\n"), /1 failed/);
    assert.match(rows[0], /task|status|wait/);
    assert.doesNotMatch(rows.join("\n"), /job_aaaabbbb|bg_11112222/);
    assert.equal(header.handleMouse(click(0))?.handled, true);
    assert.equal(opened.at(-1).title, title);
    assert.deepEqual(opened.at(-1).items.map(item => item.id), [job.id, bad.id]);
    assert.doesNotMatch(rows.join("\n"), /wait settled/);
  }
});

test("a batch header keeps its scope at zero, one or many results and the drawn children open independently", () => {
  const { call, opened } = transcript();
  for (const count of [0, 1, 6]) {
    const jobs = Array.from({ length: count }, (_, i) => ({ ...job, id: `job_${i}`, name: `child-${i}` }));
    const { header, rows } = call("task", { tasks: jobs }, { jobs }, 92);
    assert.equal(rows.length, 1 + Math.min(4, count));
    assert.equal(header.handleMouse(click(-1)), undefined);
    assert.equal(header.handleMouse(click(rows.length)), undefined);
    header.handleMouse(click(0));
    assert.deepEqual(opened.at(-1).items, jobs);
    for (let y = 1; y < rows.length; y++) {
      assert.ok(rows[y].includes(`@child-${y - 1}`));
      header.handleMouse(click(y));
      assert.equal(opened.at(-1).id, jobs[y - 1].id);
    }
  }
  call("task_status", {}, { items: [job] }).header.handleMouse(click(0));
  assert.deepEqual(opened.at(-1).items, [job]);
  const wait = call("task_wait", { ids: ["a", "b"] }, { items: [job, bad], waitEnd: "budget" }, 90);
  assert.match(wait.rows[0], /wait budget/);
  const ordinary = call("bash", { command: "true" });
  assert.equal(ordinary.header.handleMouse(click(0)), undefined);
  assert.doesNotMatch(ordinary.rows.join("\n"), /Log ›/);
});

test("expanded results keep ten rows and open the complete, sanitized output only from the overflow row", () => {
  const { adapter } = transcript();
  const tool = adapter.toolRenderers.task;
  const lines = Array.from({ length: 13 }, (_, i) => `line-${i}`);
  const context = { state: {}, expanded: true, isPartial: false };
  const result = count => tool.renderResult({ content: [], details: { job: { ...job, result: `\x1b[31m${lines.slice(0, count).join("\n")}\x1b[0m` } } }, context, theme, context);
  const exact = result(9);
  assert.equal(exact.render(80).length, 10);
  assert.equal(exact.inspectTargetAt(9), undefined);
  const longer = result(13);
  const rows = longer.render(80).map(plain);
  assert.equal(rows.length, 11);
  assert.equal(rows[9], "line-8");
  assert.equal(rows[10], "… 4 more lines");
  assert.equal(longer.inspectTargetAt(9), undefined);
  assert.equal(longer.inspectTargetAt(11), undefined);
  const target = longer.inspectTargetAt(10);
  assert.equal(target.wrap, true);
  assert.equal(target.title, "Task results");
  assert.deepEqual(target.text.split("\n"), [rows[0], ...lines]);
});

test("a result without structured details uses the first line, or an explicit error without a stale summary", () => {
  const { adapter } = transcript();
  const tool = adapter.toolRenderers.task;
  const context = { state: {}, expanded: true, isPartial: false };
  const content = [{ type: "text", text: "first\nlast" }];
  const render = result => tool.renderResult({ content, ...result }, context, theme, context).render(80).map(plain);
  assert.deepEqual(render({}), ["first", "last"]);
  assert.equal(plain(context.state.callSummary), "first");
  assert.deepEqual(render({ details: { error: "failed to start" } }), ["✗ failed to start"]);
  assert.equal(context.state.callSummary, undefined);
  assert.deepEqual(render({ isError: true }), ["✗ first last"]);
});

test("single and background calls, wait receipts and unchanged status point to one item", () => {
  const { call, opened } = transcript();
  for (const [name, args, details, expected] of [
    ["task", { task: job.task, name: job.name }, { job }, job.id],
    ["task_status", { id: job.id }, { unchanged: true }, job.id],
    ["task_wait", { ids: [bad.id] }, { items: [bad] }, bad.id],
    ["bash", { command: "check CLI", mode: "background" }, { dispatch: bad }, bad.id],
  ]) {
    const { header } = call(name, args, details);
    assert.equal(header.handleMouse(click(0))?.handled, true);
    assert.equal(opened.at(-1).id, expected);
  }
});

test("the failure notice and its plain output open the same log and never mistake output for another receipt", () => {
  const { adapter, opened } = transcript();
  const content = `[SYSTEM NOTIFICATION - NOT USER INPUT] Auto\n${bad.id} exited with code 1 after 0s: check CLI\nexpected high, received low\njob_fake completed: not a receipt\nFull log: /tmp/a`;
  const notice = adapter.notifyRenderer({ content, details: { keys: [bad.id] } }, { expanded: false }, theme);
  const rows = notice.render(66).map(plain);
  assert.match(rows[0], /✗ failed · exit 1.*Log/);
  assert.match(rows[1], /expected high, received low/);
  assert.doesNotMatch(rows.join("\n"), /✓|◐|Full log/);
  for (const y of [0, 1]) assert.equal(notice.handleMouse(click(y)).handled, true);
  assert.deepEqual(opened.map(page => page.id), [bad.id, bad.id]);
});

test("a narrow task call keeps the action and subject, with the real result on its own clickable row", () => {
  const { call, opened } = transcript();
  const { header, rows } = call("task", { name: job.name, task: job.task }, { job: { ...job, result: "Saved high " + "长".repeat(120) } }, 39);
  assert.match(rows[0], /task @config.*核对配置/);
  assert.match(rows[1], /completed.*Saved high/);
  assert.equal(header.handleMouse(click(1)).handled, true);
  assert.equal(opened[0].id, job.id);
});

test("the terminal state, exit code and cancellation reason have distinct meanings", () => {
  for (const [record, expected] of [
    [{ status: "exited", exitCode: 0 }, "completed"], [bad, "failed"],
    [{ ...bad, stoppedBy: "timeout" }, "timed out"], [{ ...bad, stoppedBy: "aborted" }, "cancelled"],
    [{ ...bad, status: "cancelled" }, "cancelled"], [{ status: "running", parked: true }, "waiting"],
    [{ status: "exited" }, "exited"], [{ status: "exited", exitCode: null }, "exited"],
  ]) assert.equal(outcome(record), expected);
  assert.equal(plain(statusLabel(theme, { status: "exited" })), "· exited");
  assert.equal(plain(statusLabel(theme, { status: "partial" })), "– partial");
  assert.match(plain(monitorRow(theme, { ...bad, description: "watch", eventCount: 2 })), /✗ failed · exit 1.*watch/);
  for (const invalid of [undefined, null, 3, {}, { id: "", status: "running" }, { jobs: [bad, null] }]) assert.equal(recordsFrom(invalid), undefined);
  const receipt = recordsFrom({ job: { ...job, status: "\x1b[31mfailed\x1b[0m" } });
  assert.equal(receipt[0].status, "failed");
});

test("history records keep only display fields of the right type", () => {
  const input = { ...job, sessionPath: "/private", logPath: "/private", startedAt: { valueOf: 1 }, parked: "true", error: { toString: 3 } };
  assert.deepEqual(recordsFrom({ jobs: [{ job: input }] }), [job]);
  assert.deepEqual(recordsFrom({ ...job, startedAt: Infinity, finishedAt: NaN, exitCode: -Infinity }), [job]);
  assert.equal(recordsFrom({ id: "\x1b[0m", status: "failed" }), undefined);
  assert.equal(recordsFrom({ id: job.id, status: "  " }), undefined);
});

test("heartbeat and terminal receipts have separate targets, including unknown process exit codes", () => {
  const { adapter, opened } = transcript();
  const content = `[heartbeat] ${job.id} (config) still running (30s elapsed, last progress 2s ago).\n\n${bad.id} (daemon) exited after 8s: check CLI`;
  const notice = adapter.notifyRenderer({ content, details: { keys: [`${job.id}:hb`, bad.id] } }, { expanded: false }, theme);
  const rows = notice.render(90).map(plain);
  assert.match(rows[0], /◐ running.*Details/);
  assert.match(rows[1], /· exited.*Log/);
  for (const y of [0, 1]) notice.handleMouse(click(y));
  assert.deepEqual(opened.map(page => page.id), [job.id, bad.id]);
  assert.doesNotMatch(opened[0].saved.result, /check CLI/);
});

test("a following log pauses on scroll, searches both ways, copies full text, then follows again", async () => {
  const copies = [];
  const log = new TaskLog(() => {}, async text => { copies.push(text); });
  const lines = Array.from({ length: 22 }, (_, i) => `line-${i} ${i === 2 || i === 15 ? '定位' : ''}`);
  const frame = () => log.show(theme, lines, 62, 6, "live");
  const body = () => frame().rows.map(plain);
  assert.match(body().at(-1), /line-21/);
  log.scroll(-3);
  const paused = body();
  lines.push("newest");
  assert.deepEqual(body(), paused);
  assert.match(paused[0], /^Follow/);
  log.click(0);
  assert.equal(body().at(-1), "newest");
  log.key("/");
  log.key("定位");
  assert.match(body()[0], /1\/2/);
  assert.match(body()[1], /^line-2 /);
  log.key("\r");
  assert.match(body()[1], /^line-15 /);
  log.key("\x1b[13;2u");
  assert.match(body()[1], /^line-2 /);
  log.key("z");
  assert.match(body()[0], /No matches/);
  log.cancelSearch();
  log.key("G");
  assert.equal(body().at(-1), "newest");
  log.key("y");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(copies[0], lines.join("\n"));
  assert.match(plain(frame().position), /Copied/);
  const failed = new TaskLog(() => {}, async () => { throw new Error("clipboard denied"); });
  const finished = () => failed.show(theme, lines, 45, 5, "finished");
  assert.doesNotMatch(plain(finished().rows[0]), /follow/i);
  failed.key("y");
  await new Promise(resolve => setImmediate(resolve));
  assert.match(plain(finished().position), /clipboard denied/);
});

test("only visible controls respond when a log shrinks to a single row", () => {
  const log = new TaskLog(() => {});
  const show = height => log.show(theme, ["first", "last"], 40, height, "finished");
  assert.match(plain(show(3).rows[0]), /Search/);
  assert.deepEqual(show(1).rows, ["first"]);
  log.click(1);
  assert.equal(log.searching, false);
  show(3);
  log.click(1);
  assert.equal(log.searching, true);
});

test("monitor detail shows both tails and suppresses terminal sequences", t => {
  const dir = mkdtempSync(join(tmpdir(), "monitor-log-"));
  t.after(() => removeTempDir(dir));
  const mon = { id: "mon_a", status: "exited", exitCode: 1, kind: "command", eventCount: 81, suppressedCount: 1,
    description: "watch", target: "tail", outputPath: join(dir, "out"), stderrPath: join(dir, "errors") };
  assert.match(monitorViewTarget(theme, mon).text, /no stdout lines yet/);
  writeFileSync(mon.outputPath, "discarded\n" + "progress\n".repeat(80));
  writeFileSync(mon.stderrPath, "\x1b[31mexpected high\x1b[0m\n");
  const target = monitorViewTarget(theme, mon);
  assert.equal(target.subtitle, "failed");
  assert.match(target.text, /1 suppressed.*exit 1/);
  assert.doesNotMatch(target.text, /discarded/);
  assert.equal(target.text.includes("\x1b"), false);
  assert.match(target.text, /progress\n\nstderr:\nexpected high/);
});

test("trusted job detail includes its own conversation, step and workspace context", t => {
  const dir = mkdtempSync(join(tmpdir(), "task-detail-"));
  t.after(() => removeTempDir(dir));
  const sessionPath = join(dir, "worker.jsonl");
  const snapshot = { ...job, sessionPath, turns: 2, steps: 3, workspace: { mode: "branch", path: dir, diffStat: "one file" } };
  const runtime = { host: {}, gate: { sessionId: () => "owner" }, registry: {
    resolve: () => ({ id: job.id }), listForSession: () => [{ id: job.id, kind: "job" }],
  }, pool: { status: () => snapshot } };
  const detail = () => itemDetailView(theme, runtime, job.id).lines.map(plain).join("\n");
  assert.match(detail(), /no conversation yet/);
  const entries = [
    { type: "compaction", summary: "prior steps" },
    { type: "message", message: { role: "user", content: "check the settings" } },
    { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "read config" }, { type: "toolCall", name: "read", arguments: { path: "options.json" } }] } },
    { type: "message", message: { role: "toolResult", content: "A".repeat(600), isError: true } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "final result" }] } },
  ];
  writeFileSync(sessionPath, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n{\"unfinished\"");
  assert.match(detail(), /turn 2 · 3 steps.*workspace \(branch\).*one file.*prior steps.*check the settings.*read config.*read options.json.*A{500}….*final result/s);
  assert.doesNotMatch(detail(), /unfinished/);
  const history = itemDetailView(theme, runtime, job.id).lines.join("\n");
  assert.ok(history.includes(theme.fg("accent", "◆")), "a recorded tool request alone has no success verdict");
  assert.ok(history.includes(theme.fg("accent", "∴")));
});

test("motion keys use the current page size and direction", () => {
  for (const [key, delta] of [["\x1b[A", -1], ["\x1b[B", 1], ["k", -1], ["j", 1], ["\x1b[5~", -8], ["\x1b[6~", 8], ["g", -Infinity], ["G", Infinity], ["\x1b[H", -Infinity], ["\x1b[F", Infinity], ["x", undefined]]) {
    assert.equal(movement(key, 8), delta, key);
  }
});

test("a short list preserves the clicked task and viewport across a drill-down, insertion, resize and tab switch", () => {
  const rows = Array.from({ length: 32 }, (_, i) => ({ ...job, id: `job_${i}`, name: `child-${i}`, task: '长'.repeat(70), result: `result ${i}` }));
  const runtime = { host: {}, gate: { sessionId: () => "test" }, registry: { listForSession: () => [] } };
  let closes = 0;
  let renders = 0;
  const view = new TaskWindow(theme, { runtime, list: () => rows, find: id => rows.find(row => row.id === id) }, { kind: "items" },
    { requestRender() { renders++; }, close() { closes++; }, terminalRows: () => 14 });
  const render = (width = 55) => {
    const frame = view.render(width).map(plain);
    for (const row of frame) assert.equal(piTui.visibleWidth(row), width, row);
    return frame;
  };
  const key = input => { view.handleInput(input); return render(); };
  for (const width of [9, 16, 24, 40, 55, 92, 155]) assert.match(render(width)[0], /\[×\]/);
  render();
  const end = key("G");
  assert.match(end.join("\n"), /▸ .*@child-31/);
  const y = end.findIndex(line => line.includes("result 31"));
  assert.ok(y > 2);
  view.handleMouse(click(y, 7, 55));
  assert.match(render()[0], /Esc back/);
  const before = renders;
  view.refresh();
  assert.equal(renders, before, "a timer does not reread a saved result");
  rows.unshift({ ...bad });
  const back = key("\x1b");
  assert.match(back.join("\n"), /▸ .*@child-31/);
  assert.match(key("\t").join("\n"), /No board/);
  assert.match(key("\t").join("\n"), /▸ .*@child-31/);
  view.handleMouse({ ...click(3, 6, 55), type: "wheel", wheelDelta: -1 });
  assert.match(render().join("\n"), /▸ .*@child-30/);
  key("/");
  assert.match(key("job_30").join("\n"), /1\/33/);
  assert.match(key("\r")[0], /Esc back/);
  key("/");
  for (let x = 0; x < 50; x++) view.handleMouse(click(1, x, 55));
  assert.match(render()[0], /Esc cancel/);
  view.handleMouse(click(0, 49, 55));
  assert.equal(closes, 0);
  view.handleMouse(click(0, 50, 55));
  assert.equal(closes, 1);
});
