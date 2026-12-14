import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { parseArgs } from "@earendil-works/pi-coding-agent";
import { parsePacoArgs, renderHelp } from "../dist/args.js";
import { isInteractivePiRun } from "../dist/interactive.js";
import { mainText, piResolveAppMode } from "./fixtures/pi-app-mode.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fakeTty = fileURLToPath(new URL("./fixtures/fake-tty.mjs", import.meta.url));

test("interactive requires both stdin and stdout to be a TTY", () => {
  assert.equal(isInteractivePiRun([], true, true), true);
  for (const [input, output] of [[false, true], [true, false], [false, false]]) {
    assert.throws(() => isInteractivePiRun([], input, output), /-p/);
    assert.equal(isInteractivePiRun(["-p"], input, output), false);
  }
});

for (const flag of ["--print", "-p"]) {
  test(`${flag} is not interactive`, () => {
    assert.equal(isInteractivePiRun([flag, "hi"], true, true), false);
  });
}

test("a missing model option value cannot swallow -p and unexpectedly open the TUI", () => {
  for (const option of ["--provider", "--model", "--models", "--thinking", "--mode"]) {
    for (const flag of ["-p", "--print"]) {
      assert.throws(() => parsePacoArgs([option, flag, "xxx"]), new RegExp(`${option} requires a value`));
    }
  }
  assert.equal(isInteractivePiRun(parsePacoArgs(["xxx", "-p"]).passthrough, true, true), false);
});

test("the CLI requires an explicit prompt mode regardless of the terminal or option order", () => {
  const invalid = [["xxx"], [""], ["help"], ["updtae"], ["-c", "xxx"], ["-r", "xxx"], ["--session", "id", "xxx"],
    ["--", "-p"], ["--", "@note.txt"], ["@note.txt"], ["xxx", "yyy"], ["--mode", "text", "xxx"], ["--model", "x", "xxx"]];
  for (const argv of invalid) {
    for (const tty of [true, false]) {
      assert.throws(() => isInteractivePiRun(argv, tty, tty), /Unexpected argument .*paco -p/s, JSON.stringify(argv));
    }
  }
  for (const argv of [["-c"], ["-r"], ["--session", "id"], ["--name", "-p"], ["--plugin-flag", "value"], ["--"], ["--model", "relay/id"]]) {
    assert.equal(isInteractivePiRun(argv, true, true), true, JSON.stringify(argv));
  }
  for (const argv of [["-p", "--", "--help"], ["-p", "update"], ["-p", "-c", "xxx"], ["--print", "@note.txt"],
    ["--mode", "json", "xxx"], ["--mode", "rpc"], ["--list-models", "xxx"], ["--export", "s.jsonl", "s.html"]]) {
    for (const tty of [true, false]) assert.equal(isInteractivePiRun(argv, tty, tty), false, JSON.stringify(argv));
  }
});

test("the input gate preserves Pi errors and safely identifies the first offending argument", () => {
  assert.throws(() => isInteractivePiRun(["--mode", "typo", "hi"], true, true), /Invalid mode "typo"/);
  assert.throws(() => isInteractivePiRun(["--mode"], true, true), /--mode requires text/);
  assert.throws(() => isInteractivePiRun(["\u001b[2Jhello\nworld", "later"], true, true), /^PacoArgumentError: Unexpected argument "hello world"\./);
  assert.throws(() => isInteractivePiRun(["@a.txt", "@b.txt"], true, true), /Unexpected argument "@a.txt"/);
  assert.throws(() => isInteractivePiRun([], true, false), /Redirected output requires -p/);
  assert.throws(() => isInteractivePiRun([], false, true), /Piped input requires -p/);
});

test("CLI help shows explicit prompt input and the exact session command", () => {
  const help = renderHelp();
  assert.match(help, /paco -p "prompt"/);
  assert.match(help, /paco --session <id>/);
  assert.match(help, /\| paco -p/);
  assert.doesNotMatch(help, /paco "prompt"|paco \[options\] \[--\] \[@files/);
});

test("a bare CLI argument fails before project trust, file reads or loading providers", (t) => {
  const root = mkdtempSync(join(tmpdir(), "paco-cli-reject-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = join(root, "home");
  for (const dir of [home, root]) {
    mkdirSync(join(dir, ".paco"), { recursive: true });
    writeFileSync(join(dir, ".paco", "paco.json"), JSON.stringify({ version: 1 }));
  }
  for (const args of [["updtae"], ["-c", "hello"], ["@missing.txt"], ["--", "-p"]]) {
    const run = spawnSync(process.execPath, ["--import", fakeTty, cli, ...args], {
      cwd: root, encoding: "utf8", input: "\x04", timeout: 5000,
      env: { PATH: process.env.PATH, HOME: home, PACO_HOME: join(home, ".paco"), PACO_OFFLINE: "1" },
    });
    assert.equal(run.status, 2, run.stderr);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /Unexpected argument .*paco -p/s);
    assert.doesNotMatch(run.stderr, /File not found|trust this project/i);
    assert.equal(existsSync(join(home, ".paco", "state")), false);
  }
});

for (const mode of ["json", "rpc"]) {
  test(`--mode ${mode} is not interactive`, () => {
    assert.equal(isInteractivePiRun(["--mode", mode], true, true), false);
  });
}

test("--help is not interactive", () => {
  assert.equal(isInteractivePiRun(["--help"], true, true), false);
});

test("--list-models is not interactive", () => {
  assert.equal(isInteractivePiRun(["--list-models"], true, true), false);
});

test("--export is not interactive", () => {
  assert.equal(isInteractivePiRun(["--export", "html"], true, true), false);
});

// Paco's own `auth`/`config`/`install`/`remove`/`uninstall`/`update`/`list` subcommands
//  are routed by host.ts's `runPaco` before argv ever reaches
// `isInteractivePiRun` -- see cli-e2e.test.mjs for the subcommands themselves, end to end.

test("a plain interactive run with no special args is interactive", () => {
  assert.equal(isInteractivePiRun([], true, true), true);
  assert.equal(isInteractivePiRun(["--model", "openai/gpt-4o-mini"], true, true), true);
});

// src/host.ts's `runPaco` dispatches on exactly this: `isInteractivePiRun(...)` true takes Paco's
// own TUI (src/tui/start.ts), false goes to piMain unchanged. There is no
// environment variable gate any more (the `PACO_TUI=v2` switch is gone),
// so a plain interactive `paco` run reaches the TUI with no env var set at all, per this same check.
test("a plain interactive run takes Paco's TUI path with no environment variable involved", () => {
  assert.equal(isInteractivePiRun([], true, true), true);
  assert.equal(isInteractivePiRun(["-p", "hi"], true, true), false);
});

test("no source file reads PACO_TUI any more: the interactive/piMain split is the only switch", () => {
  // The whole name only: PACO_TUI_ESC_TIMEOUT (src/pi-env.ts) is a different variable.
  const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts") && /\bEPI_TUI\b/.test(readFileSync(path, "utf8"))) offenders.push(path);
    }
  };
  walk(srcRoot);
  assert.deepEqual(offenders, []);
});

// Dogfood D53: `paco --mode text` on a terminal went through piMain into Pi's own InteractiveMode,
// because this check treated any --mode as non-interactive while Pi's resolveAppMode only takes
// rpc/json (or -p, or a non-TTY) out of interactive mode.
test("--mode text selects the format and still requires -p for prompts", () => {
  assert.equal(isInteractivePiRun(["--mode", "text"], true, true), true);
  assert.throws(() => isInteractivePiRun(["--mode", "text", "hi"], true, true), /-p/);
  assert.equal(isInteractivePiRun(["--mode", "text", "-p", "hi"], true, true), false);
  assert.throws(() => isInteractivePiRun(["--mode", "text"], false, true), /-p/);
  assert.throws(() => isInteractivePiRun(["--mode", "text"], true, false), /-p/);
});

// Compare valid invocations to Pi, and pin the cases where Paco refuses implicit input.
// --help, --list-models and --export never reach a mode: Paco handles the first two itself and Pi's
// main.js exits on --export before resolving one.
test("isInteractivePiRun agrees with Pi's resolveAppMode for all supported invocations", () => {
  const argvs = [
    [], ["hi"], ["-p"], ["-p", "hi"], ["--print", "hi"], ["--mode", "bogus"], ["--mode"],
    ["--mode", "text"], ["--mode", "json"], ["--mode", "rpc"],
    ["--mode", "text", "-p", "hi"], ["--mode", "json", "-p", "hi"], ["--mode", "rpc", "-p"],
    ["--model", "a/b", "--mode", "text", "hi"],
    ["--help"], ["--list-models"], ["--export", "s.jsonl"], ["--mode", "text", "--help"],
  ];
  for (const argv of argvs) {
    for (const [stdinIsTTY, stdoutIsTTY] of [[true, true], [true, false], [false, true], [false, false]]) {
      const parsed = parseArgs([...argv]);
      if (parsed.diagnostics.some(diagnostic => diagnostic.type === "error")) {
        assert.throws(() => isInteractivePiRun(argv, stdinIsTTY, stdoutIsTTY), /mode/);
        continue;
      }
      const implicitText = !parsed.print && (!parsed.mode || parsed.mode === "text") && !parsed.help && !parsed.export && !parsed.listModels;
      if (implicitText && (parsed.messages.length || !stdinIsTTY || !stdoutIsTTY)) {
        assert.throws(() => isInteractivePiRun(argv, stdinIsTTY, stdoutIsTTY), /-p/);
        continue;
      }
      const piInteractive = piResolveAppMode(parsed, stdinIsTTY, stdoutIsTTY) === "interactive" &&
        !parsed.help && parsed.listModels === undefined && parsed.export === undefined;
      assert.equal(isInteractivePiRun(argv, stdinIsTTY, stdoutIsTTY), piInteractive, `${JSON.stringify(argv)} stdin=${stdinIsTTY} stdout=${stdoutIsTTY}`);
    }
  }
});

test("Pi's main.js only builds its InteractiveMode when resolveAppMode said interactive", () => {
  assert.match(mainText, /let appMode = resolveAppMode\(parsed, process\.stdin\.isTTY, process\.stdout\.isTTY\);/);
  assert.equal(mainText.match(/new InteractiveMode\(/g)?.length, 1, "Pi builds its InteractiveMode in another place too");
  assert.match(mainText, /else if \(appMode === "interactive"\) \{\n\s*(?:announcePackageInstalls = false;\n\s*)?const interactiveMode = new InteractiveMode\(/);
  // The only later change to appMode is interactive -> print for piped stdin, which needs a
  // non-TTY stdin that resolveAppMode already treats as print.
  assert.deepEqual(mainText.match(/appMode = [^;]*;/g), ["appMode = resolveAppMode(parsed, process.stdin.isTTY, process.stdout.isTTY);", 'appMode = "print";']);
});

// End to end through the real CLI with a fake terminal: Paco's TUI switches to the alternate screen;
// Pi's InteractiveMode stays on the normal screen and prints its `[Extensions]` listing.
async function startOnFakeTerminal(t, args) {
  const root = mkdtempSync(join(tmpdir(), "paco-mode-text-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = join(root, "home");
  mkdirSync(join(home, ".paco", "state"), { recursive: true });
  const child = spawn(process.execPath, ["--import", fakeTty, cli, "--no-project", ...args], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: home, PACO_HOME: join(home, ".paco"), PACO_OFFLINE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data) => { stdout += data; });
  child.stderr.on("data", (data) => { stderr += data; });
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  try {
    const deadline = Date.now() + 15_000;
    while (!stdout.includes("Compose your own coding agent")) {
      if (Date.now() > deadline) throw new Error(`never drew the startup page; stderr: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    child.stdin.write("\x04");
    let timer;
    const status = await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(() => resolve("did not exit"), 8000); })]);
    clearTimeout(timer);
    return { status, stdout, stderr };
  } finally {
    child.kill("SIGKILL");
  }
}

for (const args of [[], ["--mode", "text"]]) {
  test(`paco ${args.join(" ") || "(no args)"} on a terminal opens Paco's TUI, never Pi's`, async (t) => {
    const result = await startOnFakeTerminal(t, args);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes("\x1b[?1049h"), "Paco's TUI never switched to the alternate screen");
    assert.ok(!result.stdout.includes("[Extensions]"), "Pi's InteractiveMode listing is on screen");
  });
}
