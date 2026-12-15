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

test("the footer Tasks count opens the list; arrows switch tasks, Enter opens detail, Esc goes back and keeps the draft", t => {
  const wait = text => ["waitFor", text, { screen: true, timeoutMs: 20_000 }];
  const { screens } = runApp(t, "faux-task-window.mjs", [
    ["waitReady"], ["type", "go"], ["key", "enter"], wait("exited with code 1"), wait("Tasks 3"),
    ["type", "KEEP"], ["clickText", "Tasks 3"], wait("↑↓ select", { screen: true }), ["screen", "list"],
    ["type", "j"], ["screen", "switched"],
    ["key", "enter"], wait("Esc back", { screen: true }), ["screen", "job"],
    ["key", "esc"], wait("↑↓ select", { screen: true }), ["screen", "back"],
    ["key", "esc"], ["waitGone", "[×]"], ["screen", "after"],
    ["detach"],
  ], { columns: 66, rows: 40 });
  assert.match(screen(screens, "list"), /╭─ Tasks/);
  assert.match(screen(screens, "list"), /✗ failed · exit 1.*expected high/);
  assert.match(screen(screens, "list"), /✓ completed.*@config/);
  assert.match(screen(screens, "list"), /1\/3/);
  assert.match(screen(screens, "switched"), /2\/3/);
  assert.match(screen(screens, "job"), /@(?:config|history) · ✓ completed/);
  assert.match(screen(screens, "job"), /Esc back/);
  assert.match(screen(screens, "back"), /↑↓ select/);
  assert.match(screen(screens, "back"), /2\/3/);
  assert.match(screen(screens, "after"), /❯ KEEP/);
});

test("a running task job opens from the footer and updates live in its detail page", (t) => {
  const { screens } = runApp(t, "faux-task-child.mjs", [
    ["waitReady"], ["type", "go"], ["key", "enter"], ["waitFor", { regex: "PARENT-\\d" }],
    ["waitFor", "Tasks 1", { screen: true }],
    ["clickText", "Tasks 1"], ["waitFor", "↑↓ select", { screen: true }], ["screen", "list"],
    ["key", "enter"], ["waitFor", "CHILD-STEP", { screen: true }], ["screen", "detail"],
    ["waitFor", "CHILD-FINAL-ANSWER", { screen: true, timeoutMs: 20_000 }],
    ["waitFor", { regex: "job_[0-9a-f]{8} · ✓ completed" }, { screen: true, timeoutMs: 20_000 }], ["screen", "live"],
    ["key", "esc"], ["waitFor", "↑↓ select", { screen: true }], ["screen", "back"], ["detach"],
  ], { rows: 50 });
  assert.match(screen(screens, "list"), /◐ running.*child job please/);
  assert.match(screen(screens, "detail"), /Esc back/);
  assert.match(screen(screens, "detail"), /◆ bash echo CHILD-STEP/);
  assert.match(screen(screens, "live"), /job_[0-9a-f]{8} · ✓ completed/);
  assert.match(screen(screens, "back"), /✓ completed.*child job please/);
});
