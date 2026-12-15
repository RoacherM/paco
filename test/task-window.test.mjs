import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { removeTempDir } from "./helpers/temp-dir.mjs";
import { createPacoUiAdapter, monitorRow, monitorViewTarget } from "../dist/extensions/dispatch-paco-ui.js";
import { DispatchRegistry } from "../dist/extensions/dispatch/registry.js";
import { liveItem, itemDetailView } from "../dist/extensions/dispatch/task-content.js";
import { movement } from "../dist/extensions/dispatch/task-log.js";
import { outcome, recordsFrom, statusLabel } from "../dist/extensions/dispatch/task-state.js";
import { createPacoTheme } from "../dist/tui/theme.js";
import { piTui } from "../dist/tui/pi-tui.js";
import { toolBlock } from "../dist/tui/tools/block.js";

const theme = createPacoTheme("dark");
const plain = piTui.stripTerminalSequences;
const adapter = createPacoUiAdapter(() => undefined, undefined);
const job = { id: "job_aaaabbbb", name: "config", task: "核对配置", status: "completed", result: "Saved high" };
const bad = { id: "bg_11112222", label: "check CLI", status: "exited", exitCode: 1 };

function call(tool, args, details, width = 48) {
  const renderers = toolBlock(tool, adapter.toolRenderers[tool], target => assert.fail(`unexpected viewer ${target.title}`));
  const context = { state: {}, args, isPartial: false, expanded: false, executionStarted: true, durationMs: 320 };
  const header = renderers.renderCall(args, theme, context);
  const result = renderers.renderResult({ content: [{ type: "text", text: "received" }], details }, context, theme, context);
  const rows = header.render(width).map(plain);
  for (const row of rows) assert.ok(piTui.visibleWidth(row) <= width, row);
  return { header, rows, result, context };
}

test("batch, wait and status calls summarize their own task records without a click target", () => {
  for (const [name, args, details] of [
    ["task", { tasks: [{ task: job.task }, { task: "check CLI" }] }, { jobs: [{ job }, bad] }],
    ["task_wait", { ids: [job.name, bad.id] }, { items: [{ job }, bad], waitEnd: "settled" }],
    ["task_status", {}, { items: [job, bad] }],
  ]) {
    const { rows, context } = call(name, args, details);
    assert.match(rows.join("\n"), /task|status|wait/);
    assert.match(rows.join("\n"), /1 completed, 1 failed/, `${name}: the status counts are on the call row`);
    assert.match(plain(context.state.callSummary), /1 completed.*1 failed/);
    assert.doesNotMatch(rows.join("\n"), /job_aaaabbbb|bg_11112222|Log ›|Details ›/);
  }
  const wait = call("task_wait", { ids: ["a", "b"] }, { items: [job, bad], waitEnd: "budget" }, 100);
  assert.match(wait.rows.join("\n"), /wait budget/);
  const single = call("task", { name: job.name, task: job.task }, { job }, 120);
  assert.match(single.rows[0], /task @config.*核对配置/);
  assert.match(single.rows[0], /✓ completed · Saved high/);
  assert.match(plain(single.context.state.callSummary), /completed.*Saved high/);
  const statusList = call("task_status", {}, { items: [] });
  assert.match(plain(statusList.context.state.callSummary), /none/);
});

test("a long task result keeps its status and summary on a second row instead of dropping them", () => {
  const long = { ...job, result: "All good. " + "x".repeat(80) };
  const narrow = call("task", { name: job.name, task: job.task }, { job: long }, 48);
  assert.equal(narrow.rows.length, 2, "body and time on the first row, summary below");
  assert.match(narrow.rows[0], /task @config/);
  assert.match(narrow.rows[0], /320ms/);
  assert.match(narrow.rows[1], /✓ completed · All good\./);
  assert.match(narrow.rows[1].trimEnd(), /…$/);
  const wide = call("task", { name: job.name, task: job.task }, { job: long }, 200);
  assert.equal(wide.rows.length, 1);
  assert.match(wide.rows[0], /✓ completed · All good\./);
});

test("expanded results keep ten rows and open the complete, sanitized output only from the overflow row", () => {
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

test("tool result records keep only display fields of the right type", () => {
  const input = { ...job, sessionPath: "/private", logPath: "/private", startedAt: { valueOf: 1 }, parked: "true", error: { toString: 3 } };
  assert.deepEqual(recordsFrom({ jobs: [{ job: input }] }), [job]);
  assert.deepEqual(recordsFrom({ ...job, startedAt: Infinity, finishedAt: NaN, exitCode: -Infinity }), [job]);
  assert.equal(recordsFrom({ id: "\x1b[0m", status: "failed" }), undefined);
  assert.equal(recordsFrom({ id: job.id, status: "  " }), undefined);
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
    { type: "message", message: { role: "assistant", content: [
      { type: "thinking", thinking: "read config" },
      { type: "toolCall", name: "read", arguments: { path: "options.json" } },
      { type: "toolCall", name: "bash", arguments: { command: "npm test" } },
    ] } },
    { type: "message", message: { role: "toolResult", content: "A".repeat(600), isError: true } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "final result" }] } },
  ];
  writeFileSync(sessionPath, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n{\"unfinished\"");
  assert.match(detail(), /turn 2 · 3 steps.*workspace \(branch\).*one file.*prior steps.*check the settings.*read config.*read options.json.*npm test.*A{500}….*final result/s);
  assert.doesNotMatch(detail(), /unfinished/);
  const history = itemDetailView(theme, runtime, job.id).lines.join("\n");
  assert.ok(history.includes(theme.fg("accent", "◆")), "a recorded tool request alone has no success verdict");
  assert.ok(history.includes(`${theme.fg("toolTitle", "read")} ${theme.fg("toolOutput", "options.json")}`), "the tool name and its argument have separate tones");
  assert.ok(history.includes(`${theme.fg("toolTitle", "bash")} ${theme.fg("customMessageLabel", "npm")} ${theme.fg("toolOutput", "test")}`), "the shell command is highlighted by role");
  assert.ok(history.includes(theme.fg("accent", "∴")));
});

test("notifications render as plain compact text without click targets", () => {
  const content = "[SYSTEM NOTIFICATION - NOT USER INPUT] Auto\njob_123 completed: ok\nbg_1 exited with code 1 after 1s: check\nline a\nline b\nline c\nline d";
  const notice = adapter.notifyRenderer({ content }, { expanded: false }, theme);
  const rows = notice.render(80).map(plain);
  assert.equal(typeof notice.handleMouse, "undefined", "notifications are not clickable");
  assert.doesNotMatch(rows.join("\n"), /SYSTEM NOTIFICATION/);
  assert.match(rows[0], /^   ✓ job_123 completed: ok/, "notifications align with the transcript's 3-column inset");
  assert.match(rows[1], /^   ✗ bg_1 exited with code 1/);
  assert.equal(rows.length, 5, "collapsed: four lines plus the overflow note");
  assert.match(rows[4], /^   … 2 more/);
  const expanded = adapter.notifyRenderer({ content }, { expanded: true }, theme).render(80).map(plain);
  assert.equal(expanded.length, 6);
  assert.match(expanded[5], /^   · line d$/);
});

test("liveItem resolves this session's newest same-name task and unique prefixes", () => {
  const items = [
    { id: "job_aaaa1111", kind: "job", name: "review", status: "completed", sessionId: "B" },
    { id: "job_bbbb2222", kind: "job", name: "review", status: "running", sessionId: "B" },
    { id: "job_cccc3333", kind: "job", name: "review", status: "completed", sessionId: "A" },
    { id: "job_dddd4444", kind: "job", name: "other", status: "completed", sessionId: "B" },
  ];
  const registry = new DispatchRegistry();
  registry.register({ kind: "job", list: () => items, resolve: ref => items.findLast(item => item.name === ref || item.id === ref)?.id });
  const runtime = { registry, gate: { sessionId: () => "B" }, host: {} };
  assert.equal(liveItem(runtime, "review")?.id, "job_bbbb2222");
  assert.equal(liveItem(runtime, "job_aaaa1111")?.id, "job_aaaa1111");
  assert.equal(liveItem(runtime, "job_bbbb")?.id, "job_bbbb2222");
  assert.equal(liveItem(runtime, "job_dddd")?.id, "job_dddd4444");
  assert.equal(liveItem(runtime, "job_cccc"), undefined, "another session's task is not resolved");
  assert.equal(liveItem(runtime, "job_0000"), undefined);
});

test("motion keys use the current page size and direction", () => {
  for (const [key, delta] of [["\x1b[A", -1], ["\x1b[B", 1], ["k", -1], ["j", 1], ["\x1b[5~", -8], ["\x1b[6~", 8], ["g", -Infinity], ["G", Infinity], ["\x1b[H", -Infinity], ["\x1b[F", Infinity], ["x", undefined]]) {
    assert.equal(movement(key, 8), delta, key);
  }
});
