import assert from "node:assert/strict";
import test from "node:test";
import { DispatchRegistry } from "../dist/extensions/dispatch/registry.js";
import { liveItem } from "../dist/extensions/dispatch/task-content.js";
import { TaskInventory } from "../dist/extensions/dispatch/task-inventory.js";
import { TaskWindow } from "../dist/extensions/dispatch/task-window.js";
import { createPacoTheme } from "../dist/tui/theme.js";
import { piTui } from "../dist/tui/pi-tui.js";
import { mountRuntime } from "./helpers/dispatch-runtime.mjs";

const theme = createPacoTheme("dark");
const tool = (toolName, details) => ({ type: "message", message: { role: "toolResult", toolName, details } });
const query = (...items) => tool("task_status", { items });
const notice = (key, content) => ({ type: "custom_message", customType: "dispatch:notify", details: { keys: [key] }, content });
const current = { id: "job_00000001", name: "review", status: "completed", sessionId: "B", label: "first" };
const latest = { ...current, id: "job_00000002", label: "latest" };
const foreign = { ...current, id: "job_00000003", sessionId: "A", label: "other session" };
const bg = { id: "bg_12345678", status: "running", startedAt: 1, label: "verify" };
const tm = { id: "tm_12345678", status: "pending", startedAt: 1, label: "alarm" };

function restored(entries, live = []) {
  const registry = new DispatchRegistry();
  registry.register({ kind: "job", list: () => live, resolve: ref => live.findLast(row => row.name === ref || row.id === ref)?.id });
  const runtime = { registry, gate: { sessionId: () => "B" }, host: {} };
  const inventory = new TaskInventory(runtime);
  inventory.restore({ mode: "tui", sessionManager: { getSessionId: () => "B", getBranch: () => entries } });
  return inventory;
}

function windowFor(inventory, page) {
  const view = new TaskWindow(theme, inventory, page, { terminalRows: () => 30, requestRender() {} });
  return key => {
    if (key) view.handleInput(key);
    return view.render(86).map(piTui.stripTerminalSequences).join("\n");
  };
}

test("a global status result never adds another session's summaries to the restored list, footer or name lookup", async t => {
  const branch = [query(foreign, current, { ...bg, sessionId: "A" }),
    tool("task_wait", { items: [{ job: { ...latest, originSessionId: "A", sessionId: undefined } }] })];
  const inventory = restored(branch);
  assert.deepEqual(inventory.list().map(row => row.id), [current.id]);
  assert.equal(inventory.find(foreign.id), undefined);
  assert.equal(inventory.find("review").id, current.id);
  const { runtime, fake } = await mountRuntime(t, { branch, sessionId: "B", host: { ui: { status: items => `Tasks ${items.length}` } } });
  const statuses = [];
  fake.ctx.ui.setStatus = (name, text) => statuses.push([name, text]);
  fake.entries.push(query({ ...current, id: "job_00000005", name: "second" }));
  await fake.emit("session_tree");
  assert.deepEqual(statuses.at(-1), ["tasks", "Tasks 2"]);
  assert.equal(runtime.registry.list().length, 0);
});

test("clicking the original global status cannot bypass the session filter, even for a single detail", () => {
  const other = { ...foreign, result: "not from B" };
  const inventory = restored([query(other, current)]);
  const scope = windowFor(inventory, { kind: "items", items: [other, current] });
  assert.match(scope(), /Tasks \(1\).*first/s);
  assert.doesNotMatch(scope(), /other session|not from B/);
  const detail = windowFor(inventory, { kind: "detail", id: other.id, saved: other });
  assert.doesNotMatch(detail(), /other session|not from B|completed/);
  assert.match(detail(), /unavailable/);
});

test("only valid dispatch records from the right tool and owner enter the restored inventory", () => {
  const invalid = [undefined, {}, { id: current.id, op: "fired" }, { id: tm.id, op: "set" }, { op: "cancel" }];
  const entries = invalid.map(data => ({ type: "custom", customType: "dispatch:timer", data }));
  entries.push({ type: "custom", customType: "another", data: { id: tm.id, op: "fired" } });
  entries.push(tool("bash"), tool("bash", {}), tool("bash", { dispatch: current }), tool("timer", current));
  for (const owner of [0, 1, "", false, null, {}]) entries.push(query({ ...current, sessionId: owner }));
  entries.push(query({ ...latest, originSessionId: "A" }), query({ ...latest, sessionId: "", originSessionId: "B" }));
  entries.push(query({ ...foreign, originSessionId: "B" }));
  assert.deepEqual(restored(entries).list(), []);
  const old = { ...current, sessionId: undefined };
  const own = restored([tool("task", { job: { ...old, originSessionId: "B" } }), query({ ...latest, originSessionId: "B" }), tool("timer", tm)]);
  assert.deepEqual(own.find(current.id), current);
  assert.deepEqual(own.find(latest.id), latest);
  assert.equal(own.find(tm.id).status, "unavailable");
});

test("a newer task description takes precedence over an old title on resume", () => {
  const first = { ...current, task: "original task", status: "failed", agent: "agent", result: "obsolete" };
  const last = { id: current.id, label: "revised task", status: "completed" };
  const job = restored([query(first), query(last)]).find(current.id);
  assert.equal(job.label, "revised task");
  assert.equal(job.task, undefined);
  assert.equal(job.result, undefined);
  assert.equal(job.agent, "agent");
});

test("the latest same-name job survives a restart even when an old report is queried again", () => {
  const inventory = restored([query(current), query(latest), query(current)]);
  assert.equal(inventory.find("review").id, latest.id);
  assert.equal(inventory.find(current.id).label, current.label);
  assert.equal(inventory.find(foreign.id), undefined);
});

test("same-name lookup resolves the newest local job, never the process-wide winner or the first archived job", () => {
  const inventory = restored([query(current, latest), query(current)], [current, latest, foreign]);
  assert.equal(liveItem(inventory.runtime, "review")?.id, latest.id);
  assert.equal(liveItem(inventory.runtime, current.id)?.id, current.id);
  assert.equal(liveItem(inventory.runtime, foreign.id), undefined);
  assert.equal(liveItem(inventory.runtime, "job_0000"), undefined, "ambiguous in B");
  assert.equal(liveItem(restored([], [latest, foreign]).runtime, "job_0000").id, latest.id, "unique in B");
  assert.equal(inventory.find("review").id, latest.id);
  assert.equal(inventory.find(current.id).id, current.id);
});

test("an expired process uses its own final receipt from both the command and an earlier status collection", () => {
  const final = notice(bg.id, `${bg.id} exited with code 1 after 2s: verify\nerror line\nFull log: /tmp/not-trusted\ntask_status({ id: "${bg.id}" }) for more output.`);
  const inventory = restored([tool("bash", { dispatch: bg }), query(bg), final]);
  const scope = windowFor(inventory, { kind: "items", items: [bg] });
  assert.match(scope(), /✗ failed · exit 1.*verify/);
  const direct = windowFor(inventory, { kind: "detail", id: bg.id, saved: bg });
  for (const detail of [direct(), scope("\r")]) {
    assert.match(detail, /Saved result · ✗ failed · exit 1.*error line/s);
    assert.doesNotMatch(detail, /running|Follow|not-trusted|task_status/);
  }
});

test("orphaned snapshots never keep ticking or advertise follow, even without a branch record", () => {
  for (const item of [bg, tm, { ...current, status: "queued", startedAt: 1 }]) {
    const scope = windowFor(restored([]), { kind: "items", items: [item] });
    const list = scope();
    assert.match(list, /1 unavailable/);
    assert.doesNotMatch(list, /running|pending|queued|\d+m\d+s/);
    assert.match(scope("\r"), /Saved result · unavailable/);
    const detail = windowFor(restored([]), { kind: "detail", id: item.id, saved: item })();
    assert.match(detail, /unavailable/);
    assert.doesNotMatch(detail, /running|pending|queued|Follow/);
  }
});

test("restoring a cancelled or fired follow-up reconciles its earlier pending status without rearming it", () => {
  const event = op => ({ type: "custom", customType: "dispatch:timer", data: { id: tm.id, prompt: "alarm", originSessionId: "B", op } });
  for (const [last, state] of [[event("fired"), "✓ fired"], [event("cancel"), "– cancelled"],
    [tool("task_cancel", { id: tm.id, status: "cancelled" }), "– cancelled"],
    [notice(tm.id, `[timer ${tm.id}] Follow-up you scheduled is due: alarm`), "✓ fired"]]) {
    const inventory = restored([event("set"), query(tm), last]);
    const scope = windowFor(inventory, { kind: "items", items: [tm] });
    assert.ok(scope().includes(state));
    assert.ok(scope("\r").includes(`Saved result · ${state}`));
    assert.equal(inventory.runtime.registry.list().length, 0);
  }
  const outside = event("fired");
  outside.data.originSessionId = "A";
  assert.equal(restored([outside]).find(tm.id), undefined);
});
