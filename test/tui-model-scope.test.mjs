// Alignment items (differences-from-Pi list): "Without --models, fall back
// to settingsManager.getEnabledModels() for scoped models like main.js ~641; initial model with
// scoped models: prefer the saved default if in scope (Pi's buildSessionOptions)." Before the fix,
// src/tui/services.ts only scoped models when --models was explicitly passed, and always picked
// the first scoped model rather than checking whether the saved default (settings.json's
// defaultProvider/defaultModel) was itself in scope.
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { startMagpieServer } from "./fixtures/magpie-server.mjs";

const runnerPath = fileURLToPath(new URL("./fixtures/sdk-path-runner.mjs", import.meta.url));
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const harness = fileURLToPath(new URL("./fixtures/tui-harness.mjs", import.meta.url));
const fauxTwoModels = fileURLToPath(new URL("./fixtures/faux-two-models.mjs", import.meta.url));

const reasoning = fileURLToPath(new URL("./fixtures/faux-reasoning-echo.mjs", import.meta.url));

function fixture(t, settings, extension = fauxTwoModels, ...extraExtensions) {
  const root = mkdtempSync(join(tmpdir(), "paco-model-scope-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, ".paco"), { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(home, ".paco", "paco.json"), JSON.stringify({ version: 1, extensions: [extension, ...extraExtensions] }));
  if (settings !== undefined) {
    mkdirSync(join(home, ".paco", "state"), { recursive: true });
    writeFileSync(join(home, ".paco", "state", "settings.json"), JSON.stringify(settings));
  }
  const env = { PATH: process.env.PATH, HOME: home, PACO_HOME: join(home, ".paco"), PACO_OFFLINE: "1" };
  return { root, home, project, env };
}

function run(f, options) {
  return spawnSync(process.execPath, [runnerPath], {
    cwd: f.project,
    env: { ...f.env, PACO_SDK_RUNNER: JSON.stringify(options) },
    encoding: "utf8",
    timeout: 60_000,
  });
}

function print(f, ...args) {
  return spawnSync(process.execPath, [cli, "--no-project", "--no-session", ...args, "-p", "xxx"], {
    cwd: f.project, env: f.env, encoding: "utf8", timeout: 30_000,
  });
}

function screen(f, steps, args = ["--no-session"]) {
  const result = spawnSync(process.execPath, [harness], {
    cwd: f.project,
    env: {
      ...f.env, PACO_TEST_MAGPIE_URL: "http://127.0.0.1:1",
      PACO_TUI_HARNESS: JSON.stringify({
        args: ["--no-project", ...args], columns: 180,
        steps: [["waitReady"], ...steps, ["detach"]],
      }),
    },
    encoding: "utf8", timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).screens;
}

const retired = Array.from({ length: 16 }, (_, i) => `magpie/factory/retired-${i}`);
const openScope = [["type", "/scoped-models"], ["key", "enter"], ["waitFor", "Model Configuration", { screen: true }]];

function readSettings(f) {
  return JSON.parse(readFileSync(join(f.home, ".paco", "state", "settings.json"), "utf8"));
}

test("/scoped-models in offline mode never requests a network refresh", async (t) => {
  const server = await startMagpieServer();
  t.after(() => server.close());
  // Only the CLI registers Magpie. Wait until it accepts commands, including on slow hosts.
  const tuiReady = fileURLToPath(new URL("./fixtures/tui-ready.mjs", import.meta.url));
  const f = fixture(t, undefined, fauxTwoModels, tuiReady);
  const tty = fileURLToPath(new URL("./fixtures/fake-tty.mjs", import.meta.url));
  const child = spawn(process.execPath, ["--import", tty, cli, "--no-project", "--no-session"], {
    cwd: f.project, env: { ...f.env, PACO_TEST_MAGPIE_URL: server.baseUrl }, timeout: 15_000,
  });
  t.after(() => child.kill());
  let output = "";
  let opened = false;
  for await (const data of child.stdout) {
    output += data;
    if (!opened && output.includes("ready-startup")) {
      child.stdin.write("/scoped-models\r");
      opened = true;
    }
    if (output.includes("Model Configuration")) break;
  }
  assert.match(output, /ready-startup[\s\S]*Model Configuration/);
  assert.deepEqual(server.state.requests.map(r => r.url), []);
});

test("Magpie subscription can disappear and return without losing the preferred model or changing settings", async (t) => {
  const server = await startMagpieServer();
  t.after(() => server.close());
  const id = "factory/preferred";
  const settings = { defaultProvider: "magpie", defaultModel: id, enabledModels: ["paco-faux/model-b", `magpie/${id}`, ...retired] };
  const f = fixture(t, settings);
  const ask = () => {
    const result = promisify(execFile)(process.execPath, [cli, "--no-project", "--no-session", "-p", "xxx"], {
      cwd: f.project, timeout: 20_000,
      env: { ...f.env, PACO_OFFLINE: undefined, PACO_DISABLE_UPDATE_CHECK: "1", PACO_TEST_MAGPIE_URL: server.baseUrl },
    });
    result.child.stdin.end();
    return result;
  };
  const preferred = { id, native_endpoints: ["/v1/chat/completions"] };
  server.state.catalog.unshift(preferred);
  assert.match((await ask()).stdout, /MAGPIE_OK/);
  server.state.catalog.shift();
  await assert.rejects(ask(), (error) => {
    assert.equal(error.stdout, "");
    assert.match(error.stderr, /Default model "magpie\/factory\/preferred" unavailable/);
    assert.doesNotMatch(error.stderr, /Using paco-faux|No API key/);
    return true;
  });
  server.state.catalog.unshift(preferred);
  const restored = await ask();
  assert.match(restored.stdout, /MAGPIE_OK/);
  assert.equal(restored.stderr, "");
  assert.deepEqual(server.state.requests.filter(r => r.body).map(r => r.body.model), [id, id]);
  assert.deepEqual(readSettings(f), settings);
});

test("retired saved IDs stay dormant without a startup warning per model", (t) => {
  const settings = { enabledModels: [...retired, "paco-faux/model-b", "paco-faux/model-a"], defaultProvider: "paco-faux", defaultModel: "model-a" };
  const f = fixture(t, settings);
  const result = print(f);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PICKED=model-a/);
  assert.equal(result.stderr, "");
  assert.deepEqual(readSettings(f), settings);
  const verbose = print(f, "--verbose");
  assert.match(verbose.stderr, /magpie\/factory\/retired-15/);
  const explicit = print(f, "--models", "magpie/factory/retired-0,paco-faux/model-b");
  assert.match(explicit.stderr, /No models match pattern "magpie\/factory\/retired-0"/);
  assert.match(explicit.stdout, /PICKED=model-b/);
});

test("a removed default blocks implicit dispatch but permits an explicit choice", (t) => {
  const settings = { enabledModels: [...retired, "paco-faux/model-b"], defaultProvider: "magpie", defaultModel: "factory/retired-2" };
  const f = fixture(t, settings);
  for (const args of [[], ["--mode", "json"]]) {
    const result = print(f, ...args);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Default model "magpie\/factory\/retired-2" unavailable/);
    assert.doesNotMatch(result.stderr, /Using |No API key|No models match pattern/);
  }
  assert.deepEqual(readSettings(f), settings);
  assert.equal(print(f, "--model", "paco-faux/model-a").stderr, "");
});

test("an unavailable saved list without a default requests a choice and never dispatches", (t) => {
  for (const enabledModels of [[retired[0]], retired]) {
    const f = fixture(t, { enabledModels });
    const result = print(f);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /No default model set/);
    assert.doesNotMatch(result.stderr, /Using |No API key|No models match pattern/);
    assert.deepEqual(readSettings(f).enabledModels, enabledModels);
  }
});

test("an empty catalog never advertises the unknown placeholder as a fallback", (t) => {
  const settings = { defaultProvider: "magpie", defaultModel: "factory/retired-0", enabledModels: retired };
  const f = fixture(t, settings);
  writeFileSync(join(f.env.PACO_HOME, "paco.json"), JSON.stringify({ version: 1 }));
  const result = run(f, { args: ["--no-project", "--no-session"], dumpDiagnostics: true, dumpModel: true });
  assert.equal(result.status, 0, result.stderr);
  const [diagnostics, selected] = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(selected.model.provider, "unknown");
  assert.equal(selected.thinkingLevel, "off");
  assert.doesNotMatch(JSON.stringify(diagnostics), /Using unknown|No models match pattern/);
  assert.deepEqual(readSettings(f), settings);
});

test("saved provider/id never chooses a different, similarly named subscription model", (t) => {
  const f = fixture(t, { enabledModels: ["paco-faux/model", "paco-faux/model-a"] });
  assert.equal(startedModelId(f, []), "model-a");
});

test("/scoped-models retains a missing entry on save and allows removing it explicitly", (t) => {
  const settings = { enabledModels: ["paco-faux/model-b", retired[0], "paco-faux/model-a"] };
  const f = fixture(t, settings);
  const { opened } = screen(f, [...openScope, ["screen", "opened"], ["raw", "\x13"], ["key", "esc"], ["waitFor", "Model selection saved", { screen: true }]]);
  assert.match(opened.join("\n"), /retired-0.*\[unavailable\]/);
  assert.deepEqual(readSettings(f).enabledModels, settings.enabledModels);
  const { cleared } = screen(f, [...openScope, ["type", "factory"], ["key", "ctrl+x"], ["screen", "cleared"], ["raw", "\x13"], ["key", "esc"], ["waitFor", "Model selection saved", { screen: true }]]);
  assert.doesNotMatch(cleared.join("\n"), /retired-0/);
  assert.equal(readSettings(f).enabledModels, undefined);
});

test("an untouched /scoped-models save preserves wildcard and thinking preferences", (t) => {
  const settings = { enabledModels: ["paco-faux/model-a:low", "paco-faux/*", retired[0]] };
  const f = fixture(t, settings);
  screen(f, [...openScope, ["raw", "\x13"], ["key", "esc"], ["waitFor", "Model selection saved", { screen: true }]]);
  assert.deepEqual(readSettings(f).enabledModels, settings.enabledModels);
});

test("removing a retired subscription keeps active wildcards and per-model thinking on restart", (t) => {
  const patterns = ["paco-faux/thinker-a:low", "paco-faux/*"];
  const f = fixture(t, { enabledModels: [...patterns, `${retired[0]}:high`] }, reasoning);
  screen(f, [...openScope, ["type", "factory"], ["key", "ctrl+x"], ["raw", "\x13"], ["key", "esc"], ["waitFor", "Model selection saved", { screen: true }]]);
  assert.deepEqual(readSettings(f).enabledModels, patterns);
  const restarted = run(f, { args: ["--no-project"], dumpModel: true });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.equal(JSON.parse(restarted.stdout).thinkingLevel, "low");
});

test("/scoped-models respects --models in this session, including after enabling all and reopening", (t) => {
  const f = fixture(t, { enabledModels: ["paco-faux/model-a", retired[0]] });
  const { before, after } = screen(f, [...openScope, ["screen", "before"], ["raw", "\x01"], ["key", "esc"],
    ["waitGone", "Model Configuration"], ...openScope, ["screen", "after"]], ["--no-session", "--models", "paco-faux/model-b"]);
  assert.match(before.join("\n"), /✓ model-b/);
  assert.doesNotMatch(before.join("\n"), /\[unavailable\]/);
  assert.match(after.join("\n"), /all enabled/);
  assert.deepEqual(readSettings(f).enabledModels, ["paco-faux/model-a", retired[0]]);
});

const fresh = [["type", "/new"], ["key", "enter"], ["waitFor", "Compose your own coding agent"]];
const pickB = [
  ["type", "/model thinker-b"], ["key", "enter"], ["waitFor", "Model: paco-faux/thinker-b"],
  ["type", "/thinking low"], ["key", "enter"], ["waitFor", "thinker-b (low)"],
];
const defaultA = { defaultProvider: "paco-faux", defaultModel: "thinker-a" };

test("/new starts an empty transcript with the active model and level without changing global defaults", (t) => {
  const f = fixture(t, defaultA, reasoning);
  const { next } = screen(f, [
    ...pickB, ["type", "FIRST-CHAT"], ["key", "enter"], ["waitFor", "OK"],
    ...fresh, ["screen", "next"], ["type", "SECOND-CHAT"], ["key", "enter"], ["waitFor", "OK"],
  ], []);
  assert.match(next.join("\n"), /thinker-b \(low\)/);
  assert.doesNotMatch(next.join("\n"), /FIRST-CHAT/);
  const dir = join(f.env.PACO_HOME, "state", "sessions");
  const files = readdirSync(dir, { recursive: true }).filter(file => file.endsWith(".jsonl"));
  assert.equal(files.length, 2);
  const sessions = files.map(file => readFileSync(join(dir, file), "utf8"));
  const second = sessions.find(text => text.includes("SECOND-CHAT"));
  assert.doesNotMatch(second, /FIRST-CHAT/);
  const entries = second.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(entries.find(entry => entry.type === "model_change").modelId, "thinker-b");
  assert.equal(entries.find(entry => entry.type === "thinking_level_change").thinkingLevel, "low");
  assert.deepEqual(readSettings(f), defaultA);
  assert.equal(startedModelId(f, []), "thinker-a");
});

test("/new keeps a later selection over startup flags even before a first message", (t) => {
  const f = fixture(t, defaultA, reasoning);
  const { next } = screen(f, [...pickB, ...fresh, ["screen", "next"]], ["--no-session", "--model", "paco-faux/thinker-a", "--thinking", "off"]);
  assert.match(next.join("\n"), /thinker-b \(low\)/);
  assert.deepEqual(readSettings(f), defaultA);
});

test("a suppressed --resume picker never swallows the first /new", (t) => {
  const f = fixture(t, defaultA, reasoning);
  const { next } = screen(f, [...pickB, ...fresh, ...fresh, ["screen", "next"]], ["--no-session", "--resume"]);
  assert.match(next.join("\n"), /thinker-b \(low\)/);
});

test("/resume restores the target session's selection despite the original launch flags, and /new follows it", (t) => {
  const f = fixture(t, defaultA, reasoning);
  const seed = run(f, { args: ["--no-project", "--model", "paco-faux/thinker-b:low"], prompt: "SAVED-CHAT" });
  assert.equal(seed.status, 0, seed.stderr);
  const { resumed, next } = screen(f, [
    ["type", "/resume"], ["key", "enter"], ["waitFor", "SAVED-CHAT", { screen: true }],
    ["key", "enter"], ["waitFor", "Resumed session."], ["screen", "resumed"],
    ...fresh, ["screen", "next"],
  ], ["--model", "paco-faux/thinker-a", "--thinking", "off"]);
  assert.match(resumed.join("\n"), /SAVED-CHAT/);
  assert.match(resumed.join("\n"), /thinker-b \(low\)/);
  assert.match(next.join("\n"), /thinker-b \(low\)/);
  assert.deepEqual(readSettings(f), defaultA);
});

test("/clone and /fork use the selection at the branch point instead of the launch arguments", (t) => {
  const f = fixture(t, defaultA, reasoning);
  const { clone, fork } = screen(f, [
    ...pickB, ["type", "ON-B"], ["key", "enter"], ["waitFor", "OK"],
    ["type", "/clone"], ["key", "enter"], ["waitFor", "Cloned to new session."], ["screen", "clone"],
    ["type", "NEXT-ON-B"], ["key", "enter"], ["waitFor", "OK"],
    ["type", "/model thinker-a"], ["key", "enter"], ["waitFor", "Model: paco-faux/thinker-a"],
    ["type", "/fork"], ["key", "enter"], ["waitFor", "Fork from Message"], ["key", "enter"],
    ["waitFor", "Forked to new session."], ["screen", "fork"],
  ], ["--model", "paco-faux/thinker-a", "--thinking", "off"]);
  assert.match(clone.join("\n"), /thinker-b \(low\)/);
  assert.match(fork.join("\n"), /thinker-b \(low\)/);
  assert.deepEqual(readSettings(f), defaultA);
});

test("/new retains an unsaved cycling list in memory only", (t) => {
  const f = fixture(t, defaultA, reasoning);
  writeFileSync(join(f.env.PACO_HOME, "state", "keybindings.json"), JSON.stringify({ "app.model.cycleForward": "ctrl+p" }));
  const { scope } = screen(f, [
    ...openScope, ["type", "thinker-b"], ["key", "enter"], ["waitFor", "1/2 enabled"], ["key", "esc"],
    ["waitGone", "Model Configuration"], ...fresh, ["raw", "\x10"], ["waitFor", "Only one model in scope"],
    ...openScope, ["screen", "scope"],
  ]);
  assert.match(scope.join("\n"), /1\/2 enabled/);
  assert.deepEqual(readSettings(f), defaultA);
});

test("/resume restores that session's unsaved scope after the new session enables all models", (t) => {
  const f = fixture(t, defaultA, reasoning);
  const { restored } = screen(f, [
    ...pickB, ...openScope, ["type", "thinker-a"], ["key", "enter"], ["waitFor", "1/2 enabled"], ["key", "esc"],
    ["waitGone", "Model Configuration"], ["type", "ORIGINAL-SCOPE"], ["key", "enter"], ["waitFor", "OK"],
    ...fresh, ...openScope, ["raw", "\x01"], ["waitFor", "all enabled"], ["key", "esc"], ["waitGone", "Model Configuration"],
    ["type", "/resume"], ["key", "enter"], ["waitFor", "ORIGINAL-SCOPE", { screen: true }], ["key", "enter"],
    ["waitFor", "Resumed session."], ...openScope, ["screen", "restored"],
  ], []);
  assert.match(restored.join("\n"), /✓ thinker-b/);
  assert.doesNotMatch(restored.join("\n"), /✓ thinker-a/);
  assert.deepEqual(readSettings(f), defaultA);
});

test("the initial --resume picker retains the target's model with a cycling list alone", (t) => {
  const f = fixture(t, defaultA, reasoning);
  const seed = run(f, { args: ["--no-project", "--model", "paco-faux/thinker-b:low"], prompt: "PICK-OUTSIDE-SCOPE" });
  assert.equal(seed.status, 0, seed.stderr);
  const { resumed } = screen(f, [
    ["waitFor", "PICK-OUTSIDE-SCOPE", { screen: true }], ["key", "enter"], ["waitFor", "Resumed session."], ["screen", "resumed"],
  ], ["--resume", "--models", "paco-faux/thinker-a"]);
  assert.match(resumed.join("\n"), /thinker-b \(low\)/);
});

test("the initial --resume picker still honors explicit --model and --thinking", (t) => {
  const f = fixture(t, defaultA, reasoning);
  const seed = run(f, { args: ["--no-project", "--model", "paco-faux/thinker-b:low"], prompt: "PICK-ME" });
  assert.equal(seed.status, 0, seed.stderr);
  const { resumed, next } = screen(f, [
    ["waitFor", "PICK-ME", { screen: true }], ["key", "enter"], ["waitFor", "Resumed session."], ["screen", "resumed"],
    ...pickB, ...fresh, ["screen", "next"],
  ], ["--resume", "--model", "paco-faux/thinker-a", "--thinking", "off"]);
  assert.match(resumed.join("\n"), /thinker-a \(off\)/);
  assert.match(next.join("\n"), /thinker-b \(low\)/);
});

test("/new retains a deliberately custom ID and the current level", (t) => {
  const f = fixture(t, defaultA, reasoning);
  const { next } = screen(f, [
    ["waitFor", "private-model (low)", { screen: true }],
    ["type", "/thinking off"], ["key", "enter"], ["waitFor", "private-model (off)"], ...fresh, ["screen", "next"],
  ], ["--no-session", "--model", "paco-faux/private-model", "--thinking", "low"]);
  assert.match(next.join("\n"), /private-model \(off\)/);
  assert.deepEqual(readSettings(f), defaultA);
});

function removableModel(t, settings) {
  const f = fixture(t, settings);
  const flag = join(f.root, "EXPIRED");
  const provider = join(f.root, "catalog.mjs");
  const register = new URL("./fixtures/faux-register.mjs", import.meta.url).href;
  writeFileSync(provider, `import { existsSync } from "node:fs";
import { fauxAssistantMessage } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
import { registerFaux } from ${JSON.stringify(register)};
export default function (pi) {
  const models = existsSync(${JSON.stringify(flag)}) ? ["thinker-a"] : ["thinker-a", "thinker-b"];
  registerFaux(pi, { models, reasoning: true, responses: [() => fauxAssistantMessage("OK")] });
}`);
  writeFileSync(join(f.env.PACO_HOME, "paco.json"), JSON.stringify({ version: 1, extensions: [provider] }));
  return { f, expire: ["writeFile", { path: flag, content: "" }] };
}

test("/reload uses the default after a catalog change and leaves the session unselected if none exists", (t) => {
  for (const settings of [defaultA, {}, { ...defaultA, defaultModel: "thinker-b" }]) {
    const { f, expire } = removableModel(t, settings);
    const { reloaded } = screen(f, [
      ["waitFor", "thinker-b (low)", { screen: true }], expire,
      ["type", "/reload"], ["key", "enter"], ["waitFor", "Reloaded keybindings"], ["screen", "reloaded"],
    ], ["--model", "paco-faux/thinker-b", "--thinking", "low"]);
    const text = reloaded.join("\n");
    if (settings === defaultA) assert.match(text, /thinker-a \(high\)/);
    else {
      assert.match(text, settings.defaultModel ? /Default model "paco-faux\/thinker-b" unavailable/ : /No default model set/);
      assert.match(text, /no model · \/model/);
      assert.doesNotMatch(text, /thinker-a \(|unknown/);
    }
    assert.doesNotMatch(text, /thinker-b \(low\)/);
    assert.deepEqual(readSettings(f), settings);
  }
});

test("/new returns to the saved default when the selected model disappears, ignoring the launch model", (t) => {
  const { f, expire } = removableModel(t, defaultA);
  const { next } = screen(f, [
    ["waitFor", "thinker-b (low)", { screen: true }], expire, ...fresh, ["screen", "next"],
  ], ["--model", "paco-faux/thinker-b", "--thinking", "low"]);
  assert.match(next.join("\n"), /thinker-a \(high\)/);
  assert.doesNotMatch(next.join("\n"), /Previous model|Using paco-faux/);
  assert.doesNotMatch(next.join("\n"), /Using custom model id/);
  assert.deepEqual(readSettings(f), defaultA);
});

const reloadProvider = fileURLToPath(new URL("./fixtures/fail-provider-on-reload.mjs", import.meta.url));

function expiringProvider(t, settings) {
  const f = fixture(t, settings, reasoning);
  writeFileSync(join(f.env.PACO_HOME, "paco.json"), JSON.stringify({ version: 1, extensions: [reasoning, reloadProvider] }));
  return f;
}

test("the startup --resume picker cannot turn a retired catalog entry into a custom model", (t) => {
  const { f, expire } = removableModel(t, {});
  const seed = run(f, { args: ["--no-project", "--model", "paco-faux/thinker-a"], prompt: "PICK-OLDER" });
  assert.equal(seed.status, 0, seed.stderr);
  const { resumed } = screen(f, [
    ["waitFor", "PICK-OLDER", { screen: true }], expire, ["key", "enter"], ["waitFor", "Resumed session."], ["screen", "resumed"],
  ], ["--resume", "--model", "paco-faux/thinker-b"]);
  assert.match(resumed.join("\n"), /No default model set/);
  assert.doesNotMatch(resumed.join("\n"), /Using custom model id|thinker-[ab] \(/);
});

test("the startup --resume picker cannot replace a lost --model with the target's own provider", (t) => {
  const f = expiringProvider(t, {});
  const seed = run(f, { args: ["--no-project", "--model", "paco-faux/thinker-b"], prompt: "PICK-THIS-HISTORY" });
  assert.equal(seed.status, 0, seed.stderr);
  const { resumed } = screen(f, [
    ["waitFor", "PICK-THIS-HISTORY", { screen: true }], ["key", "enter"], ["waitFor", "Resumed session."],
    ["type", "STAY-LOCAL"], ["key", "enter"], ["waitFor", { regex: "No default model set|Worked for" }], ["screen", "resumed"],
  ], ["--resume", "--model", "selected/chosen"]);
  const text = resumed.join("\n");
  assert.match(text, /No default model set/);
  assert.match(text, /❯ STAY-LOCAL/);
  assert.doesNotMatch(text, /thinker-[ab] \(/);
  assert.deepEqual(readSettings(f), {});
});

test("an unauthenticated --model still requires login after --resume and /new", (t) => {
  const f = fixture(t, defaultA, reasoning);
  const seed = run(f, { args: ["--no-project", "--model", "paco-faux/thinker-b:low"], prompt: "AUTH-HISTORY" });
  assert.equal(seed.status, 0, seed.stderr);
  const submit = [["type", "AUTH-DRAFT"], ["key", "enter"], ["waitFor", { regex: "No API key|Worked for" }]];
  const { resumed, freshSession } = screen(f, [
    ["waitFor", "AUTH-HISTORY", { screen: true }], ["key", "enter"], ["waitFor", "Resumed session."],
    ...submit, ["screen", "resumed"], ["key", "ctrl+c"], ...fresh, ...submit, ["screen", "freshSession"],
  ], ["--resume", "--model", "anthropic/claude-opus-5-5"]);
  for (const lines of [resumed, freshSession]) {
    assert.match(lines.join("\n"), /No API key found for anthropic/);
    assert.doesNotMatch(lines.join("\n"), /Worked for|thinker-a \(/);
  }
});

test("an explicit unauthenticated --model keeps the draft and never hands it to a default", (t) => {
  for (const settings of [defaultA, {}]) {
    const f = fixture(t, settings, reasoning);
    const { blocked } = screen(f, [
      ["type", "AUTH-DRAFT"], ["key", "enter"], ["waitFor", { regex: "No API key|Worked for|No default model set" }],
      ["screen", "blocked"],
    ], ["--model", "anthropic/claude-opus-5-5"]);
    const text = blocked.join("\n");
    assert.match(text, /No API key found for anthropic/);
    assert.match(text, /❯ AUTH-DRAFT/);
    assert.doesNotMatch(text, /Worked for|thinker-a \(|No default model set/);
    assert.deepEqual(readSettings(f), settings);
  }
});

test("/new uses the default outside the cycling list when the current subscription disappears", (t) => {
  const settings = { ...defaultA, enabledModels: ["paco-faux/thinker-b"] };
  const f = expiringProvider(t, settings);
  const { next } = screen(f, [...fresh, ["screen", "next"]], ["--model", "selected/chosen"]);
  assert.match(next.join("\n"), /thinker-a \(high\)/);
  assert.doesNotMatch(next.join("\n"), /thinker-b \(|Using paco-faux|Default model .* unavailable|No default model set/);
  assert.deepEqual(readSettings(f), settings);
});

test("/new leaves the session unselected with no default, including on another /new, until /model", (t) => {
  const settings = { enabledModels: ["paco-faux/thinker-a"] };
  const f = expiringProvider(t, settings);
  const { next, again, picked } = screen(f, [
    ...fresh, ["screen", "next"], ...fresh, ["screen", "again"],
    ["type", "/model thinker-b"], ["key", "enter"], ["waitFor", "Model: paco-faux/thinker-b"],
    ["type", "AFTER-PICK"], ["key", "enter"], ["waitFor", "OK"], ["screen", "picked"],
  ], ["--model", "selected/chosen"]);
  for (const lines of [next, again]) {
    assert.match(lines.join("\n"), /No default model set.*\/model/);
    assert.doesNotMatch(lines.join("\n"), /thinker-[ab] \(|chosen \(|unknown|Using paco-faux/i);
  }
  assert.match(picked.join("\n"), /thinker-b \(high\)/);
  const root = join(f.env.PACO_HOME, "state", "sessions");
  const files = readdirSync(root, { recursive: true }).filter(name => name.endsWith(".jsonl"));
  assert.equal(files.length, 1);
  const entries = readFileSync(join(root, files[0]), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(entries.filter(entry => entry.type === "model_change").map(entry => entry.modelId), ["thinker-b"]);
  assert.deepEqual(readSettings(f), settings);
});

test("a prompt entered with an unavailable default stays in the editor without reaching another model", (t) => {
  const f = fixture(t, { defaultProvider: "retired", defaultModel: "gone" });
  const { startup, after } = screen(f, [
    ["type", "UNSENT-DRAFT"], ["waitFor", "UNSENT-DRAFT", { screen: true }], ["screen", "startup"],
    ["key", "enter"], ["waitFor", "Default model"], ["screen", "after"],
  ]);
  for (const lines of [startup, after]) {
    assert.match(lines.join("\n"), /Default model "retired\/gone" unavailable/);
    assert.match(lines.join("\n"), /UNSENT-DRAFT/);
    assert.doesNotMatch(lines.join("\n"), /PICKED=|No API key|model-[ab] \(|unknown/);
  }
});

test("an expired historical model waits for a choice on /resume and --continue unless the default is available", (t) => {
  const f = fixture(t, {}, reasoning);
  const seed = run(f, { args: ["--no-project", "--model", "paco-faux/thinker-b:low"], prompt: "HISTORY-WITH-EXPIRED-MODEL" });
  assert.equal(seed.status, 0, seed.stderr);
  writeFileSync(join(f.env.PACO_HOME, "paco.json"), JSON.stringify({ version: 1, extensions: [fauxTwoModels] }));
  const { resumed } = screen(f, [
    ["type", "/resume"], ["key", "enter"], ["waitFor", "HISTORY-WITH-EXPIRED-MODEL", { screen: true }],
    ["key", "enter"], ["waitFor", "Resumed session."], ["screen", "resumed"],
  ], []);
  assert.match(resumed.join("\n"), /No default model set.*\/model/);
  assert.doesNotMatch(resumed.join("\n"), /model-[ab] \(|unknown/);
  const implicit = spawnSync(process.execPath, [cli, "--no-project", "--continue", "-p", "MUST-NOT-DISPATCH"], {
    cwd: f.project, env: f.env, input: "", encoding: "utf8", timeout: 30_000,
  });
  assert.equal(implicit.status, 1, implicit.stderr);
  assert.equal(implicit.stdout, "");
  assert.match(implicit.stderr, /No default model set/);
  const blocked = run(f, { args: ["--no-project", "--continue"], dumpModel: true, dumpDiagnostics: true });
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.match(blocked.stdout, /No default model set/);
  assert.equal(JSON.parse(blocked.stdout.trim().split("\n").at(-1)).model.provider, "unknown");
  writeFileSync(join(f.env.PACO_HOME, "state", "settings.json"), JSON.stringify({ defaultProvider: "paco-faux", defaultModel: "model-b", enabledModels: ["paco-faux/model-a"] }));
  const restored = run(f, { args: ["--no-project", "--continue"], dumpModel: true, dumpDiagnostics: true });
  assert.equal(restored.status, 0, restored.stderr);
  const [diagnostics, selected] = restored.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(diagnostics, []);
  assert.equal(selected.model.id, "model-b");
});

test("--continue checks a retired selection even with only one unanswered user message", (t) => {
  const f = fixture(t, {});
  const dir = join(f.root, "history");
  const project = realpathSync(f.project);
  const pending = SessionManager.create(project, dir);
  pending.appendModelChange("paco-faux", "retired");
  pending.appendMessage({ role: "user", content: "unanswered", timestamp: Date.now() });
  assert.equal(SessionManager.continueRecent(project, dir).buildSessionContext().messages.length, 1);
  const blocked = run(f, { args: ["--no-project", "--session-dir", dir, "--continue"], dumpModel: true, dumpDiagnostics: true });
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.match(blocked.stdout, /No default model set/);
  assert.equal(JSON.parse(blocked.stdout.trim().split("\n").at(-1)).model.provider, "unknown");
});

test("/new returns to the default when a custom model's entire provider disappears", (t) => {
  const f = expiringProvider(t, defaultA);
  const { next } = screen(f, [
    ["waitFor", "private-model (low)", { screen: true }], ...fresh, ["screen", "next"],
  ], ["--no-session", "--model", "selected/private-model", "--thinking", "low"]);
  assert.doesNotMatch(next.join("\n"), /Previous model|Using paco-faux/);
  assert.match(next.join("\n"), /thinker-a \(high\)/);
});

test("an inline key never disambiguates a bare model name by stored credentials", (t) => {
  const f = fixture(t, {}, reloadProvider);
  writeFileSync(join(f.env.PACO_HOME, "state", "models.json"), JSON.stringify({
    providers: { other: { api: "openai-completions", baseUrl: "http://localhost:0", apiKey: "local-other", models: [{ id: "chosen" }] } },
  }));
  const result = print(f, "--model", "chosen", "--api-key", "inline-test-key");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--api-key does not choose a provider/);
  assert.doesNotMatch(result.stderr, /inline-test-key/);
});

test("an inline key with no selected provider cannot be applied to a default chosen by the SDK", (t) => {
  const f = fixture(t, defaultA, reasoning);
  const result = print(f, "--api-key", "inline-test-key");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--api-key requires a model/);
  assert.doesNotMatch(result.stderr, /inline-test-key/);
});

test("/new never reassigns an inline key if the same bare model name moves to another provider", (t) => {
  const f = fixture(t, {});
  const flag = join(f.root, "changed");
  const provider = join(f.root, "provider.mjs");
  const report = join(f.root, "bindings.jsonl");
  writeFileSync(provider, `import { appendFileSync, existsSync } from "node:fs";
export default function (pi) {
  const name = existsSync(${JSON.stringify(flag)}) ? "replacement" : "original";
  pi.registerProvider(name, {
    api: "openai-completions", apiKey: "local-default", baseUrl: "http://localhost:0",
    models: [{ id: "session-test-model", name: "session-test-model", reasoning: true, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
  });
  pi.on("session_start", async (_event, ctx) => {
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.modelRegistry.find(name, "session-test-model"));
    appendFileSync(${JSON.stringify(report)}, JSON.stringify([name, auth.apiKey === "inline-test-key"]) + "\\n");
  });
}`);
  writeFileSync(join(f.env.PACO_HOME, "paco.json"), JSON.stringify({ version: 1, extensions: [provider] }));
  const { switched } = screen(f, [
    ...fresh, ["writeFile", { path: flag, content: "" }], ...fresh,
    ["waitFor", "No default model set", { screen: true }], ["screen", "switched"],
  ], ["--no-session", "--model", "session-test-model", "--api-key", "inline-test-key"]);
  assert.match(switched.join("\n"), /unavailable provider "original"/);
  assert.doesNotMatch(switched.join("\n"), /inline-test-key/);
  const bindings = readFileSync(report, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(bindings, [["original", true], ["original", true], ["replacement", false]]);
});

test("/model never selects a made-up ID or fuzzy hit and still switches an exact model", (t) => {
  const f = fixture(t, { defaultProvider: "paco-faux", defaultModel: "model-a" });
  const { invalid, partial, exact } = screen(f, [
    ["type", "/model paco-faux/deleted"], ["key", "enter"], ["screen", "invalid"], ["key", "esc"],
    ["type", "/model model"], ["key", "enter"], ["screen", "partial"], ["key", "esc"],
    ["type", "/model paco-faux/model-b"], ["key", "enter"], ["waitFor", "Model: paco-faux/model-b"], ["screen", "exact"],
    ["type", "/model model-a"], ["key", "enter"], ["waitFor", "Model: paco-faux/model-a"],
  ]);
  assert.match(invalid.join("\n"), /No matching models/);
  assert.match(partial.join("\n"), /model-a.*default/);
  assert.match(exact.join("\n"), /Model: paco-faux\/model-b/);
  assert.equal(readSettings(f).defaultModel, "model-a");
});

test("without --models, the enabledModels setting scopes to a pattern that matches nothing (a real warning, not silently ignored)", (t) => {
  const f = fixture(t, { enabledModels: ["nonexistent*"] });
  const result = run(f, { args: ["--no-project"], dumpDiagnostics: true });
  assert.equal(result.status, 0, result.stderr);
  const diagnostics = JSON.parse(result.stdout);
  assert.ok(diagnostics.some(d => d.message.includes("No default model set")), result.stdout);
  assert.ok(
    diagnostics.some((d) => d.type === "warning" && /No models match pattern "nonexistent\*"/.test(d.message)),
    JSON.stringify(diagnostics),
  );
});

test("the initial model prefers the saved default when it's in scope, not just the first scoped model", (t) => {
  const f = fixture(t, { enabledModels: ["model-a", "model-b"], defaultProvider: "paco-faux", defaultModel: "model-b" });
  const result = run(f, { args: ["--no-project"], dumpModel: true });
  assert.equal(result.status, 0, result.stderr);
  const { model } = JSON.parse(result.stdout);
  assert.equal(model.id, "model-b");
});

test("a missing default cannot be replaced by the first saved candidate", (t) => {
  const f = fixture(t, { enabledModels: ["model-a", "model-b"], defaultProvider: "paco-faux", defaultModel: "model-nonexistent" });
  const result = run(f, { args: ["--no-project"], dumpModel: true });
  assert.equal(result.status, 0, result.stderr);
  const { model } = JSON.parse(result.stdout);
  assert.equal(model.provider, "unknown");
});

// Pi's buildSessionOptions (main.js) picks a scoped model only for a session without messages; a
// continued or opened session keeps its own model. Seeds a session on model-b, then reopens it
// with a scope whose first (and only) model is model-a.
function seedSessionOnModelB(f) {
  const seeded = run(f, { args: ["--no-project", "--model", "paco-faux/model-b"], prompt: "hi" });
  assert.equal(seeded.status, 0, seeded.stderr);
  assert.match(seeded.stdout, /PICKED=model-b/);
  const sessionsDir = join(f.home, ".paco", "state", "sessions");
  const files = readdirSync(sessionsDir, { recursive: true }).filter((name) => name.endsWith(".jsonl"));
  assert.equal(files.length, 1, files.join(","));
  return join(sessionsDir, files[0]);
}

function startedModelId(f, args) {
  const result = run(f, { args: ["--no-project", ...args], dumpModel: true });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).model.id;
}

test("--continue and --session with --models keep the session's model instead of picking a scoped one", (t) => {
  const f = fixture(t);
  const sessionFile = seedSessionOnModelB(f);
  assert.equal(startedModelId(f, ["--continue", "--models", "model-a"]), "model-b");
  assert.equal(startedModelId(f, ["--session", sessionFile, "--models", "model-a"]), "model-b");
  // A new session with the same scope does pick model-a, so the scope itself is in effect.
  assert.equal(startedModelId(f, ["--models", "model-a"]), "model-a");
});

test("--continue and --session with the enabledModels setting keep the session's model", (t) => {
  const f = fixture(t);
  const sessionFile = seedSessionOnModelB(f);
  writeFileSync(join(f.home, ".paco", "state", "settings.json"), JSON.stringify({ enabledModels: ["model-a"] }));
  assert.equal(startedModelId(f, ["--continue"]), "model-b");
  assert.equal(startedModelId(f, ["--session", sessionFile]), "model-b");
  assert.equal(startedModelId(f, []), "model-a");
});
