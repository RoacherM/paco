import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createDispatchExtension } from "../dist/extensions/dispatch/index.js";
import { DispatchRuntime } from "../dist/extensions/dispatch/runtime.js";
import { formatDispatchStatusText } from "../dist/extensions/dispatch/tui-views.js";

const plainTheme = {
  fg: (_tone, text) => text,
  bg: (_tone, text) => text,
  bold: (text) => text,
  inverse: (text) => `<${text}>`,
};

function makeHarness(t, host = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-tui-"));
  const agentDir = join(dir, "agent");
  const agentsGlobal = join(dir, "agents");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(agentsGlobal, { recursive: true });
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  const savedDepth = process.env.PI_DISPATCH_DEPTH;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_DISPATCH_DEPTH;
  const runtime = new DispatchRuntime({
    stateDir: join(dir, "state"),
    agentDir,
    agentsDirs: { global: agentsGlobal },
    ...host,
  }, "root");
  t.after(async () => {
    await runtime.shutdown();
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    if (savedDepth === undefined) delete process.env.PI_DISPATCH_DEPTH;
    else process.env.PI_DISPATCH_DEPTH = savedDepth;
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  let notifyRenderer;
  let statusCalls = [];
  let notices = [];
  let inputListeners = new Set();
  let lastOverlay = undefined;

  const ui = {
    theme: plainTheme,
    setStatus: (key, text) => { statusCalls.push({ key, text }); },
    notify: (msg, tone) => { notices.push({ msg, tone }); },
    onTerminalInput: (fn) => {
      inputListeners.add(fn);
      return () => inputListeners.delete(fn);
    },
    custom: async (factory, options) => {
      let resolved = false;
      let finish;
      const donePromise = new Promise((resolve) => { finish = resolve; });
      const tui = { requestRender() {}, terminal: { rows: 28 } };
      const component = factory(tui, plainTheme, {}, (res) => {
        if (!resolved) { resolved = true; finish(res); }
      });
      lastOverlay = { component, options, donePromise };
      return donePromise;
    },
  };

  const ctx = {
    cwd: dir,
    mode: "tui",
    hasUI: true,
    ui,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => "sess-tui-1",
      getSessionFile: () => undefined,
      getEntries: () => [],
      getBranch: () => [],
    },
  };

  const pi = {
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, spec) { commands.set(name, spec); },
    registerMessageRenderer(_type, fn) { notifyRenderer = fn; },
    appendEntry() {},
    sendMessage() {},
  };

  runtime.mount(pi);
  for (const fn of handlers.get("session_start") ?? []) fn({ reason: "startup" }, ctx);

  return {
    dir,
    runtime,
    tools,
    commands,
    handlers,
    ctx,
    get statusCalls() { return statusCalls; },
    get notices() { return notices; },
    sendKey(data) {
      for (const fn of [...inputListeners]) {
        const res = fn(data);
        if (res?.consume) return true;
      }
      return false;
    },
    get overlay() { return lastOverlay; },
    get notifyRenderer() { return notifyRenderer; },
  };
}

test("formatDispatchStatusText stays <= 14 columns across active, board, and unread states", () => {
  assert.equal(formatDispatchStatusText(0, 0, { done: 0, failed: 0 }), undefined);
  const s1 = formatDispatchStatusText(1, 0, { done: 0, failed: 0 });
  assert.equal(s1, "◐ 1 task");
  assert.ok(s1.length <= 14);

  const s2 = formatDispatchStatusText(3, 12, { done: 2, failed: 1 });
  assert.equal(s2, "◐ 3 · #12");
  assert.ok(s2.length <= 14);

  const s3 = formatDispatchStatusText(0, 5, { done: 2, failed: 1 });
  assert.equal(s3, "✓ 2 · ✗ 1");
  assert.ok(s3.length <= 14);
});

test("Alt+B passes through when idle (preserving editor word-left) and detaches foreground bash + task_wait when active", async (t) => {
  const h = makeHarness(t);

  // Idle: Alt+B (\x1bb) is NOT consumed so pi-tui cursorWordLeft keeps working.
  assert.equal(h.sendKey("\x1bb"), false);
  assert.equal(h.notices.length, 0);

  // /bg when nothing is running informs the user cleanly.
  await h.commands.get("bg").handler("", h.ctx);
  assert.match(h.notices.at(-1).msg, /Nothing running in the foreground/);

  // Start a slow foreground bash command (within default sync window), then press Alt+B to detach it!
  const bashExec = h.tools.get("bash").execute("tc-1", { command: "sleep 30" }, undefined, undefined, h.ctx);
  await delay(80);
  assert.equal(h.runtime.hasDetachableForeground(), true);

  const consumed = h.sendKey("\x1bb");
  assert.equal(consumed, true, "Alt+B must be consumed when detaching foreground work");
  const detachedRes = await bashExec;
  const bgId = detachedRes.details.dispatch.id;
  assert.match(bgId, /^bg_/);
  assert.match(detachedRes.content[0].text, /Running in the background/);
  assert.match(h.notices.at(-1).msg, /Moved 1 foreground item to the background/);
  assert.equal(h.statusCalls.at(-1).text, "◐ 1 task");

  // Start a foreground task_wait on that bg_* item, then run /bg to detach the wait without killing bg_*!
  const waitExec = h.tools.get("task_wait").execute("tc-2", { ids: [bgId] }, undefined, undefined, h.ctx);
  await delay(40);
  assert.equal(h.runtime.hasDetachableForeground(), true);
  await h.commands.get("bg").handler("", h.ctx);
  const waitRes = await waitExec;
  assert.match(waitRes.content[0].text, /Stopped waiting \(\/bg\)/);
  assert.equal(h.runtime.bg.summary(bgId).status, "running", "/bg detaches task_wait without killing the command");

  await h.tools.get("task_cancel").execute("tc-3", { id: bgId }, undefined, undefined, h.ctx);
});

test("/tasks and /board open the dual-tab 88% overlay, support Tab/Enter/Esc and mouse drill-down, and include host extraItems", async (t) => {
  let extraListeners = new Set();
  const extraMon = {
    id: "mon_demo1",
    active: true,
    row: () => "◐ mon_demo1 running monitor · 2 events · tail server",
    detail: () => ({ title: "monitor mon_demo1", subtitle: "running", lines: ["stdout: listening on :4319", "GET /health 200"] }),
  };
  const h = makeHarness(t, {
    ui: {
      extraItems: () => [extraMon],
      onExtraChange: (fn) => { extraListeners.add(fn); return () => extraListeners.delete(fn); },
    },
  });

  // Post a message to the board and start a daemon bash job so both tabs have live content.
  await h.tools.get("board_post").execute("b1", { text: "@parser check edge cases" }, undefined, undefined, h.ctx);
  const daemonRes = await h.tools.get("bash").execute("d1", { command: "echo boot-ok && sleep 30", mode: "daemon" }, undefined, undefined, h.ctx);
  const daemonId = daemonRes.details.dispatch.id;
  await delay(60);

  // Status counts active bg + active extra monitor, plus board seq #1!
  assert.equal(h.statusCalls.at(-1).text, "◐ 2 · #1");

  // Open /tasks -> Items tab
  const tasksClosed = h.commands.get("tasks").handler("", h.ctx);
  assert.ok(h.overlay);
  assert.equal(h.overlay.options.overlay, true);
  assert.equal(h.overlay.options.overlayOptions.width, "88%");

  let rendered = h.overlay.component.render(90).join("\n");
  assert.match(rendered, /Tasks \(2\)/);
  assert.match(rendered, /Board \(#1\)/);
  assert.match(rendered, /◐ running.*echo boot-ok/);
  assert.doesNotMatch(rendered, new RegExp(daemonId));
  assert.match(rendered, /mon_demo1/);

  // Press Enter on first item (daemon bg job) -> drills into detail view
  h.overlay.component.handleInput("\r");
  rendered = h.overlay.component.render(90).join("\n");
  assert.match(rendered, /← Esc/);
  assert.match(rendered, /boot-ok|Full log:/);

  // Press Esc -> returns to Items list (does NOT close overlay yet)
  h.overlay.component.handleInput("\x1b");
  rendered = h.overlay.component.render(90).join("\n");
  assert.match(rendered, /Tasks \(2\)/);

  // Press Tab -> switches to Board tab
  h.overlay.component.handleInput("\t");
  rendered = h.overlay.component.render(90).join("\n");
  assert.match(rendered, /#1 @coordinator/);
  assert.match(rendered, /@parser check edge cases/);

  // Mouse click on Items tab (row y=1, x=4) -> switches back to Items tab, then click row y=4 (second item: mon_demo1)
  h.overlay.component.handleMouse({ type: "click", button: "left", x: 4, y: 1, screenX: 4, screenY: 1, width: 90, height: 24, shift: false, alt: false, ctrl: false });
  assert.match(h.overlay.component.render(90)[4], /mon_demo1/);
  h.overlay.component.handleMouse({ type: "click", button: "left", x: 10, y: 4, screenX: 10, screenY: 4, width: 90, height: 24, shift: false, alt: false, ctrl: false });
  rendered = h.overlay.component.render(90).join("\n");
  assert.match(rendered, /listening on :4319/);

  // Esc back to Items, Esc again to close overlay
  h.overlay.component.handleInput("\x1b");
  h.overlay.component.handleInput("\x1b");
  await tasksClosed;

  // Direct /tasks <id> opens detail and closes on first Esc
  const directClosed = h.commands.get("tasks").handler(daemonId, h.ctx);
  assert.match(h.overlay.component.render(90).join("\n"), new RegExp(daemonId));
  h.overlay.component.handleInput("\x1b");
  await directClosed;

  await h.tools.get("task_cancel").execute("c1", { id: daemonId }, undefined, undefined, h.ctx);
});

test("tasks uses the exit code, limits clicks to visible controls and closes the entire stack with ×", async (t) => {
  const h = makeHarness(t);
  const result = await h.tools.get("bash").execute("bad", { command: "echo expected-high; exit 1", mode: "background" }, undefined, undefined, h.ctx);
  const id = result.details.dispatch.id;
  await h.tools.get("task_wait").execute("wait", { ids: [id] }, undefined, undefined, h.ctx);
  const open = (ref) => h.commands.get("tasks").handler(ref, h.ctx);
  const frame = () => h.overlay.component.render(66);
  const click = (x, y) => h.overlay.component.handleMouse({ type: "click", button: "left", x, y, width: 66 });
  const key = (data) => h.overlay.component.handleInput(data);
  const direct = open(id);
  assert.match(frame()[0], /failed.*Esc close.*\[×\]/);
  click(13, 1);
  key("\t");
  assert.match(frame().join("\n"), /exited with code 1/);
  key("\x1b");
  await direct;
  const done = open("");
  const list = frame().join("\n");
  assert.match(list, /✗.*failed.*expected-high/);
  assert.doesNotMatch(list, /✓/);
  key("/");
  for (const ch of "expected-high") { key(ch); frame(); }
  assert.match(frame()[0], /Esc cancel/);
  key("\r");
  assert.match(frame()[0], /Esc back/);
  const narrowTitle = () => h.overlay.component.render(47)[0];
  assert.match(narrowTitle(), /✗ failed · exit 1.*Esc back \[×\]/);
  key("/");
  assert.match(narrowTitle(), /✗ failed · exit 1.*Esc cancel search \[×\]/);
  key("\x1b");
  click(frame()[0].indexOf("Esc"), 0);
  assert.match(frame().join("\n"), /expected-high/);
  key("\x1b");
  key("\r");
  click(frame()[0].indexOf("×"), 0);
  await done;
});

test("resumed Tasks use the current branch, merge duplicate reports and never open a path supplied by history", async (t) => {
  const h = makeHarness(t);
  const job = { id: "job_01adf303", name: "saved", status: "completed", task: "check settings", result: "OLD ANSWER", sessionPath: import.meta.filename };
  const entry = details => ({ type: "message", message: { role: "toolResult", toolName: "task", details } });
  const restored = [{ type: "message", message: { role: "user", content: "not a task" } }, entry({ jobs: [{ job }] }), entry({ job: { ...job, result: "SAVED ANSWER" } })];
  h.ctx.sessionManager.getBranch = () => restored;
  for (const fn of h.handlers.get("session_tree")) await fn({}, h.ctx);
  const done = h.commands.get("tasks").handler("", h.ctx);
  const view = h.overlay.component;
  const screen = () => view.render(80).join("\n");
  assert.match(screen(), /Tasks \(1\)/);
  assert.match(screen(), /check settings/);
  view.handleInput("\r");
  assert.match(screen(), /Live record unavailable/);
  assert.match(screen(), /SAVED ANSWER/);
  assert.doesNotMatch(screen(), /OLD ANSWER|dispatch-tui\.test\.mjs|session started|Pause follow/);
  view.handleInput("\x1b");
  view.handleInput("\x1b");
  await done;
  const direct = h.commands.get("tasks").handler("@saved", h.ctx);
  assert.match(h.overlay.component.render(66).join("\n"), /SAVED ANSWER/);
  h.overlay.component.handleInput("\x1b");
  await direct;
  h.ctx.sessionManager.getBranch = () => [];
  for (const fn of h.handlers.get("session_tree")) await fn({}, h.ctx);
  const empty = h.commands.get("tasks").handler("", h.ctx);
  assert.match(h.overlay.component.render(66).join("\n"), /No tasks yet/);
  h.overlay.component.handleInput("\x1b");
  await empty;
});

test("saved background tasks use their own final notification, and old activity never looks live", async t => {
  const h = makeHarness(t);
  const first = { id: "job_abcd1234", status: "running", name: "check", task: "Report", startedAt: 1 };
  const second = { ...first, id: "job_00001234", name: "other" };
  const stale = { ...first, id: "job_99991234", name: "stale", parked: true };
  h.ctx.sessionManager.getBranch = () => [
    { type: "message", message: { role: "toolResult", toolName: "task", details: { jobs: [first, second, stale] } } },
    { type: "custom_message", customType: "dispatch:notify", details: { keys: [first.id, second.id] },
      content: `${first.id} (check) completed: READY\ntask_status({ id: "check" }) for the full result.\n\n${second.id} failed: OTHER JOB` },
  ];
  for (const fn of h.handlers.get("session_tree")) await fn({}, h.ctx);
  const open = ref => h.commands.get("tasks").handler(ref, h.ctx);
  const screen = () => h.overlay.component.render(90).join("\n");
  for (const [ref, expected] of [["", /1 completed.*1 failed.*1 unavailable/], ["@check", /READY/], ["@stale", /unavailable/]]) {
    const closed = open(ref);
    assert.match(screen(), expected);
    assert.doesNotMatch(screen(), /running|Waiting on the board|Pause follow|\d{6,}m/);
    if (ref === "@check") assert.doesNotMatch(screen(), /OTHER JOB/);
    h.overlay.component.handleInput("\x1b");
    await closed;
  }
});

test("another session's processes are absent from the task list, footer and direct log lookup", async t => {
  const h = makeHarness(t, { ui: { status: items => items.length ? `Tasks ${items.length}` : undefined } });
  const result = await h.tools.get("bash").execute("owner", { command: "echo FIRST-SESSION; exit 1", mode: "background" }, undefined, undefined, h.ctx);
  const id = result.details.dispatch.id;
  await h.tools.get("task_wait").execute("wait", { ids: [id] }, undefined, undefined, h.ctx);
  assert.equal(h.statusCalls.at(-1).text, "Tasks 1");
  h.ctx.sessionManager.getSessionId = () => "second";
  for (const fn of h.handlers.get("session_tree")) await fn({}, h.ctx);
  assert.equal(h.statusCalls.at(-1).text, undefined);
  const done = h.commands.get("tasks").handler("", h.ctx);
  const view = h.overlay.component;
  assert.match(view.render(70).join("\n"), /No tasks yet/);
  view.handleInput("\x1b");
  await done;
  await h.commands.get("tasks").handler(id, h.ctx);
  assert.match(h.notices.at(-1).msg, /Unknown dispatch item/);
  assert.equal(h.runtime.registry.resolve(id).id, id, "changing the view does not kill the original task");
});

test("createDispatchExtension validates agentsDirs eagerly and default renderers render cleanly", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-eager-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const agentsDir = join(dir, "agents");
  mkdirSync(agentsDir);
  writeFileSync(join(agentsDir, "bad.md"), "---\nname: bad\ndescription: x\nunknownField: 123\n---\nprompt\n");

  assert.throws(
    () => createDispatchExtension({ agentsDirs: { global: agentsDir } }),
    /unknown field "unknownField"/,
  );

  const h = makeHarness(t);
  const taskTool = h.tools.get("task");
  assert.ok(taskTool.renderCall);
  assert.ok(taskTool.renderResult);
  const callView = taskTool.renderCall({ name: "reviewer", task: "audit changes" }, plainTheme, {}).render(80).join("\n");
  assert.match(callView, /task.*@reviewer audit changes/);
  const render = (text, expanded) => taskTool.renderResult({ content: [{ type: "text", text }] }, { expanded }, plainTheme).render(80).map(line => line.trimEnd()).join("\n");
  assert.match(render("one\ntwo\nthree\nfour", false), /three\n.*… \+1 lines/);
  assert.match(render("one\ntwo\nthree\nfour", true), /three\n.*four/);
  assert.equal(render("", false).trim(), "");
  const timer = h.tools.get("timer");
  const timerCall = args => timer.renderCall(args, plainTheme, {}).render(80).join("\n");
  assert.match(timerCall({ delaySeconds: 30, prompt: "read log" }), /follow_up 30s read log/);
  assert.match(timerCall({ kind: "schedule", cadence: "every:3m" }), /schedule every:3m/);
  const notifyView = h.notifyRenderer({ content: "[SYSTEM NOTIFICATION - NOT USER INPUT] Auto\njob_123 completed: ok" }, { expanded: false }, plainTheme).render(80).join("\n");
  assert.doesNotMatch(notifyView, /SYSTEM NOTIFICATION/);
  assert.match(notifyView, /✓ completed.*Details ›.*ok/);
  assert.doesNotMatch(notifyView, /job_123/);
});

test("OSC 52, CSI, CR, C1, and bidi terminal escape sequences are stripped across /tasks detail, /board, and notifications", async (t) => {
  const h = makeHarness(t);
  const res = await h.tools.get("bash").execute(
    "esc-1",
    { command: "printf 'safe-start \\033]52;c;SGVsbG8=\\007 \\033[2J \\rSPOOF \\23331m safe-end\\n'" },
    undefined,
    undefined,
    h.ctx,
  );
  // Start a background command via a script file so "52;c;" does not appear in the command string:
  const escScript = join(h.dir, "emit-esc.sh");
  writeFileSync(escScript, "printf 'log-head \\033]52;c;c2VjcmV0\\007 \\033[2J \\rOVER \\23331m log-tail\\n'\n", { mode: 0o700 });
  const bgRes = await h.tools.get("bash").execute(
    "esc-2",
    { command: `/bin/sh ${JSON.stringify(escScript)}`, mode: "daemon" },
    undefined,
    undefined,
    h.ctx,
  );
  assert.ok(res);
  const bgId = bgRes.details.dispatch.id;
  await h.tools.get("task_wait").execute("esc-wait", { ids: [bgId] }, undefined, undefined, h.ctx);

  await h.tools.get("board_post").execute(
    "b-esc",
    { text: "@peer board-safe \x1b]52;c;c2VjcmV0\x07 \x1b[2J \rCARRIAGE \x9b31m \u202e board-end" },
    undefined,
    undefined,
    h.ctx,
  );

  const detailClosed = h.commands.get("tasks").handler(bgId, h.ctx);
  const detailText = h.overlay.component.render(90).join("\n");
  assert.match(detailText, /log-head/);
  assert.match(detailText, /log-tail/);
  assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(detailText), false, "no raw escape/control chars in /tasks detail");
  assert.doesNotMatch(detailText.split("\n").filter((l) => l.includes("log-tail")).join("\n"), /52;c;/);
  h.overlay.component.handleInput("\x1b");
  await detailClosed;

  const boardClosed = h.commands.get("board").handler("", h.ctx);
  const boardText = h.overlay.component.render(90).join("\n");
  assert.match(boardText, /board-safe/);
  assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(boardText), false, "no raw escape/control chars in /board");
  assert.doesNotMatch(boardText, /52;c;/);
  h.overlay.component.handleInput("\x1b");
  await boardClosed;

  const notifyText = h.notifyRenderer(
    { content: "[SYSTEM NOTIFICATION - NOT USER INPUT] Auto\njob_1 done: \x1b]52;c;YWJj\x07\x1b[31mok\x1b[0m\rspoof" },
    { expanded: true },
    plainTheme,
  ).render(80).join("\n");
  assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(notifyText), false, "no raw escape/control chars in notifyRenderer");
  assert.doesNotMatch(notifyText, /52;c;/);
});
