// End to end through the real app (tui-harness.mjs): a long paste folds and can be viewed and
// edited from its popup; a running subagent job opens from its call row and from the footer's task
// count, and its page updates live. Component details are in tui-fold-view.test.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const harness = fileURLToPath(new URL("./fixtures/tui-harness.mjs", import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

function runApp(t, extension, steps, { rows = 40, columns = 120 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "paco-tui-fold-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const home = join(root, "home");
  mkdirSync(join(home, ".paco"), { recursive: true });
  writeFileSync(join(home, ".paco", "paco.json"), JSON.stringify({ version: 1, extensions: [fixture(extension)] }));
  function run(actions, args) {
    const result = spawnSync(process.execPath, [harness], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: home, PACO_HOME: join(home, ".paco"), PACO_OFFLINE: "1", PACO_TUI_HARNESS: JSON.stringify({ steps: actions, rows, columns, args }) },
      encoding: "utf8",
      timeout: 90_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { ...run(steps), resume: actions => run(actions, ["--no-project", "-c"]) };
}

const screen = (screens, name) => screens[name].join("\n");

// Three long paragraphs, under 10 KB and under 4 lines: these used to go into the prompt raw.
const PARAGRAPH = "第四轮修复已完成，但还不能推送。复审又找到 3 个 Major，第五轮正在修。".repeat(20);
const LONG_PASTE = [PARAGRAPH, `SECOND ${PARAGRAPH}`, "THIRD-END"].join("\n");

test("a long paste folds to a chip; its popup opens the full text, and `e` edits it in place", (t) => {
  const { screens } = runApp(t, "faux-echo.mjs", [
    ["waitReady"], ["paste", LONG_PASTE], ["waitFor", "click to view"], ["screen", "chip"],
    ["clickText", "click to view"], ["waitFor", "e edit"], ["screen", "inspector"],
    ["type", "e"], ["waitFor", "Edit [Pasted"],
    ["key", "ctrl+x"], ["wait", 100], ["type", " EDITED"], ["key", "enter"], ["waitGone", "Edit [Pasted"],
    ["screen", "edited"], ["key", "enter"], ["waitFor", "THIRD-END EDITED"], ["screen", "sent"], ["detach"],
  ]);
  assert.match(screen(screens, "chip"), /❯ \[Pasted: \d+\.\d KB\]/);
  assert.match(screen(screens, "inspector"), /\[Pasted: \d+\.\d KB\] \(3 lines/);
  assert.match(screen(screens, "inspector"), /1 │ 第四轮修复已完成/, "wrapped, numbered full text");
  // Still one chip after the edit: the edited text is long, so it folds again.
  assert.match(screen(screens, "edited"), /❯ \[Pasted: \d+\.\d KB\]/);
  assert.match(screen(screens, "sent"), /ECHO:第四轮修复已完成/);
});

test("a split terminal routes real clicks to task groups and failure logs and restores the draft after ×", t => {
  const wait = text => ["waitFor", text, { screen: true, timeoutMs: 20_000 }];
  const { screens, resume } = runApp(t, "faux-task-window.mjs", [
    ["waitReady"], ["type", "go"], ["key", "enter"], wait("failed · exit 1"), wait("Tasks 3"),
    ["type", "KEEP"], ["clickText", "task · 2 tasks"], wait("Parallel tasks"), ["screen", "batch"],
    ["clickText", "[×]"], ["waitGone", "[×]"], ["clickText", "wait 2 tasks"], wait("Wait results"), ["screen", "wait"],
    ["key", "esc"], ["waitGone", "[×]"], ["clickText", "status all"], wait("Tasks (3)"),
    ["type", "/"], ["paste", "failed"], ["key", "enter"], wait("exited with code 1"), ["screen", "log"],
    ["type", "/"], ["paste", "expected"], wait("/expected"), ["clickText", "[×]"], ["waitGone", "[×]"],
    ["type", "-FOCUS"], ["screen", "after"], ["clickText", "✗ failed · exit 1"], wait("exited with code 1"), ["screen", "direct"],
    ["key", "esc"], ["waitGone", "[×]"], ["detach"],
  ], { columns: 66, rows: 40 });
  for (const key of ["batch", "wait"]) {
    assert.match(screen(screens, key), /Tasks \(2\)/);
    assert.match(screen(screens, key), /▸ ✓ completed.*@config/);
  }
  assert.match(screen(screens, "log"), /Esc back \[×\]/);
  assert.match(screen(screens, "direct"), /Esc close \[×\]/);
  assert.match(screen(screens, "after"), /❯ KEEP-FOCUS/);
  const { screens: history } = resume([
    ["waitReady"], wait("Tasks 3"), ["screen", "start"], ["clickText", "$ printf"], wait("exited with code 1"), ["screen", "command"],
    ["key", "esc"], ["clickText", "Tasks 3"], wait("Tasks (3)"), ["screen", "list"],
    ["type", "/config"], ["key", "enter"], wait("Live record unavailable"), ["screen", "saved"], ["detach"],
  ]);
  assert.match(screen(history, "start"), /\$ printf.*Log ›/);
  assert.match(screen(history, "command"), /failed · exit 1.*Esc close/);
  assert.match(screen(history, "list"), /✓ completed.*@history/);
  assert.match(screen(history, "saved"), /CONFIG-OK/);
});

test("a running task job opens from its call row and from the footer, and its page updates live", (t) => {
  const { screens } = runApp(t, "faux-task-child.mjs", [
    ["waitReady"], ["type", "go"], ["key", "enter"], ["waitFor", { regex: "PARENT-\\d" }],
    ["waitFor", "Tasks 1", { screen: true }],
    ["clickText", "child job please"], ["waitFor", "CHILD-STEP", { screen: true }], ["screen", "fromRow"],
    ["key", "esc"], ["waitGone", "Esc close [×]"],
    ["clickText", "Tasks 1"], ["waitFor", "Tasks (1)", { screen: true }], ["screen", "list"],
    ["key", "enter"], ["waitFor", "CHILD-FINAL-ANSWER", { screen: true, timeoutMs: 20_000 }],
    ["waitFor", { regex: "job_[0-9a-f]{8} · ✓ completed" }, { screen: true, timeoutMs: 20_000 }], ["screen", "live"],
    ["key", "esc"], ["waitFor", "Tasks (1)", { screen: true }], ["screen", "back"], ["detach"],
  ], { rows: 50 });
  assert.match(screen(screens, "fromRow"), /job_[0-9a-f]{8} · ◐ running.*Esc close \[×\]/);
  assert.match(screen(screens, "fromRow"), /◆ bash echo CHILD-STEP/);
  assert.match(screen(screens, "list"), /◐ running.*child job please/);
  // The same page, left open, picked up the child's answer and its new status.
  assert.match(screen(screens, "live"), /job_[0-9a-f]{8} · ✓ completed.*Esc back \[×\]/);
  assert.match(screen(screens, "back"), /✓ completed.*child job please/);
});
