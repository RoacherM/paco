import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import * as sdk from "@earendil-works/pi-coding-agent";

import { installContextWindow } from "../dist/context-window.js";
import { createWorkerSession } from "../dist/dispatch-paco-worker.js";
import windowProvider from "./fixtures/faux-context-window.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/faux-context-window.mjs", import.meta.url));
const lines = (s) => s.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));

function workspace(t, { fail = false, enabled = true, overflow = false, thinking = "max" } = {}) {
  const home = mkdtempSync(join(tmpdir(), "paco-window-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  const paco = join(home, ".paco");
  const state = join(paco, "state");
  const log = join(home, "calls");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(paco, "paco.json"), JSON.stringify({ version: 1, extensions: [fixture] }));
  const compaction = { enabled, reserveTokens: 16384, modelOverrides: { "paco-window/old": { reserveTokens: 616384 } } };
  writeFileSync(join(state, "settings.json"), JSON.stringify({ compaction }));
  const call = (model, prompt, resume = false) => {
    const result = spawnSync(process.execPath, [cli, "--no-project", "--model", "paco-window/" + model,
      "--thinking", thinking, "--mode", "json", "-p", ...(resume ? ["-c"] : [])], {
      cwd: home, env: {
        PATH: process.env.PATH, HOME: home, PACO_HOME: paco, PACO_OFFLINE: "1",
        PACO_FAUX_WINDOW_LOG: log, ...(fail ? { PACO_FAUX_FAIL_SUMMARY: "1" } : {}),
        ...(overflow ? { PACO_FAUX_FORCE_OVERFLOW: "1" } : {}),
      },
      input: prompt, encoding: "utf8", timeout: 30_000, maxBuffer: 40 * 1024 * 1024,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.stderr, "");
    const events = lines(result.stdout);
    const files = readdirSync(join(state, "sessions"), { recursive: true }).filter(f => f.endsWith(".jsonl"));
    const entries = files.flatMap(file => lines(readFileSync(join(state, "sessions", file), "utf8")));
    assert.deepEqual(JSON.parse(readFileSync(join(state, "settings.json"), "utf8")).compaction, compaction);
    return {
      status: result.status, events, entries, calls: existsSync(log) ? lines(readFileSync(log, "utf8")) : [],
      compactions: events.filter(e => e.type === "compaction_end"),
    };
  };
  return call;
}

test("a saved 1M model and an unseen one both advertise 400k, a smaller model keeps its window", t => {
  const run = workspace(t);
  for (const [id, cap] of [["old", 400_000], ["new", 400_000], ["small", 272_000]]) {
    const result = run(id, "hi");
    assert.equal(result.status, 0);
    assert.equal(result.calls.at(-1)?.window, cap);
    assert.equal(result.compactions.length, 0);
  }
});

test("a virtual selection and its physical model use the same effective budget", t => {
  const run = workspace(t);
  const first = run("router", "abc ".repeat(312_000));
  assert.equal(first.calls[0].id, "new");
  assert.equal(first.calls[0].window, 400_000);
  const last = run("router", "xyz ".repeat(70_000), true);
  assert.equal(last.status, 0);
  assert.equal(last.compactions[0]?.reason, "threshold");
  assert.ok(last.calls.every(call => call.id === "new" && call.window === 400_000));
  assert.equal(last.calls.find(c => c.summary).reasoning, "high");
  assert.ok(last.calls.filter(c => !c.summary).every(c => c.reasoning === "max"));
});

for (const enabled of [true, false]) test(`an oversized input stays on disk without a provider call (auto compaction=${enabled})`, t => {
  const run = workspace(t, { enabled });
  const text = "abc ".repeat(402_000).trimEnd();
  const result = run("new", text);
  assert.equal(result.status, 1);
  assert.equal(result.calls.length, 0);
  assert.ok(result.entries.some(e => e.message?.role === "user" && e.message.content.some(c => c.text === text)));
  assert.match(result.entries.findLast(e => e.message?.role === "assistant").message.errorMessage, /400,?000.+[Ss]plit/);
  const next = run("new", "smaller chunk", true);
  assert.equal(next.status, 0);
  assert.equal(next.calls.length, 1);
  assert.deepEqual(next.calls[0].userSizes, [13]);
  assert.ok(next.entries.some(e => e.message?.role === "user" && e.message.content.some(c => c.text === text)));
});

test("resuming with an unlisted 1M model compacts near 384k and caps only summary reasoning", t => {
  const run = workspace(t);
  const first = run("old", "abc ".repeat(312_000));
  assert.equal(first.compactions.length, 0);
  const last = run("new", "abc ".repeat(70_000), true);
  assert.equal(last.status, 0);
  assert.equal(last.compactions.length, 1);
  assert.equal(last.compactions[0].reason, "threshold");
  assert.ok(last.compactions[0].result.tokensBefore > 383_616);
  assert.ok(last.compactions[0].result.tokensBefore < 400_000);
  assert.deepEqual(last.calls.map(c => [c.id, c.summary, c.reasoning]), [
    ["old", false, "max"], ["new", true, "high"], ["new", false, "max"],
  ]);
  assert.ok(last.calls[2].userSizes.includes(279_999));
  assert.ok(last.entries.some(e => e.type === "compaction"));
  assert.ok(!last.entries.some(e => e.customType === "paco:compaction-failed"));
});

test("optional summary failure persists a safe session diagnostic and preserves the successful answer", t => {
  const run = workspace(t, { fail: true });
  run("new", "abc ".repeat(312_000));
  const result = run("old", "abc ".repeat(70_000), true);
  assert.equal(result.status, 0);
  assert.equal(result.compactions[0]?.reason, "threshold");
  assert.match(result.compactions[0]?.errorMessage ?? "", /private-summary-detail/);
  assert.deepEqual(result.calls.map(c => c.summary), [false, true, false]);
  assert.ok(result.calls.at(-1).maxTokens < 16_384);
  const records = result.entries.filter(e => e.customType === "paco:compaction-failed");
  assert.equal(records.length, 1);
  assert.equal(records[0].data.model, "paco-window/old");
  assert.equal(records[0].data.threshold, 383_616);
  assert.equal(records[0].data.reason, "threshold");
  assert.equal(records[0].data.stage, "summary");
  assert.ok(records[0].data.elapsedMs >= 0);
  assert.doesNotMatch(JSON.stringify(records), /private-summary-detail/);
  assert.equal(result.entries.filter(e => e.type === "compaction").length, 0);
});

test("an over-budget follow-up compacts prior turns before sending the recoverable input", t => {
  const run = workspace(t);
  run("new", "abc ".repeat(270_000));
  const followup = "xyz ".repeat(135_000).trimEnd();
  const last = run("new", followup, true);
  assert.equal(last.status, 0);
  assert.equal(last.compactions.length, 1);
  assert.equal(last.compactions[0].reason, "threshold");
  assert.equal(last.compactions[0].willRetry, false);
  assert.deepEqual(last.calls.map(c => c.summary), [false, true, false]);
  assert.ok(last.entries.some(e => e.message?.role === "user" && e.message.content.some(c => c.text === followup)));
  assert.ok(last.calls.at(-1).userSizes.includes(followup.length), JSON.stringify(last.calls));
  assert.equal(last.entries.findLast(e => e.message?.role === "assistant").message.stopReason, "stop");
});

test("a failed summary does not send an over-budget request or prevent a smaller follow-up", t => {
  const run = workspace(t, { fail: true, thinking: "xhigh" });
  run("new", "abc ".repeat(270_000));
  const excessive = "xyz ".repeat(135_000).trimEnd();
  const rejected = run("new", excessive, true);
  assert.equal(rejected.status, 1);
  assert.deepEqual(rejected.calls.map(c => [c.summary, c.reasoning]), [[false, "xhigh"], [true, "high"]]);
  const input = rejected.entries.find(e => e.message?.role === "user" && e.message.content.some(c => c.text === excessive));
  assert.ok(input);
  assert.ok(rejected.entries.some(e => e.type === "context_edit" && e.targetId === input.id && e.replacement === null));
  assert.equal(rejected.entries.filter(e => e.customType === "paco:compaction-failed").length, 1);
  const next = run("new", "short", true);
  assert.equal(next.status, 0);
  assert.equal(next.calls.length, 3);
  assert.deepEqual(next.calls.at(-1).userSizes, [1_079_999, 5]);
  assert.equal(next.calls.at(-1).reasoning, "xhigh");
});

test("smaller models stop at their own budget and lower thinking levels stay lower", t => {
  const run = workspace(t, { thinking: "low" });
  run("small", "abc ".repeat(210_000));
  const last = run("small", "xyz ".repeat(65_000), true);
  assert.equal(last.compactions[0]?.reason, "threshold");
  assert.deepEqual(last.calls.map(c => c.summary), [false, true, false]);
  assert.ok(last.calls.every(c => c.reasoning === "low" && c.window === 272_000));
});

test("provider overflow below the estimate retries with the unanswered user message intact", t => {
  const run = workspace(t, { overflow: true });
  run("new", "first message");
  const followup = "xyz ".repeat(35_000).trimEnd();
  const last = run("new", followup, true);
  assert.equal(last.status, 0);
  assert.equal(last.compactions[0]?.reason, "overflow");
  assert.equal(last.compactions[0]?.willRetry, true);
  assert.deepEqual(last.calls.map(c => c.summary), [false, false, true, false]);
  assert.ok(last.calls.at(-1).userSizes.includes(followup.length));
});

test("catalog refresh, legacy reserves and explicit early compaction survive without rewriting settings", async () => {
  const raw = Object.freeze({ provider: "p", id: "m", contextWindow: 1_000_000, maxTokens: 1_000_000 });
  let selected = raw;
  const runtime = {
    getModel: () => selected, getPhysicalModel: () => selected, getModels: () => [selected],
    getAvailable: async () => [selected], getAvailableSnapshot: () => [selected],
  };
  const settings = sdk.SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 616_384 } });
  installContextWindow(runtime, settings);
  const capped = runtime.getModel("p", "m");
  assert.equal(capped.contextWindow, 400_000);
  assert.equal(capped.maxTokens, 400_000);
  assert.equal(raw.contextWindow, 1_000_000);
  assert.equal(raw.maxTokens, 1_000_000);
  assert.equal(runtime.getAvailableSnapshot()[0], capped);
  assert.equal((await runtime.getAvailable())[0], capped);
  assert.equal(runtime.getModels()[0], capped);
  assert.equal(runtime.getPhysicalModel("p", "m"), capped);
  const policy = settings.getCompactionSettings(capped);
  assert.equal(policy.reserveTokens, 16_384);
  assert.equal(sdk.shouldCompact(383_616, capped.contextWindow, policy), false);
  assert.equal(sdk.shouldCompact(383_617, capped.contextWindow, policy), true);
  settings.applyOverrides({ compaction: { reserveTokens: 995_000 } });
  assert.equal(settings.getCompactionReserveTokens(capped), 395_000);
  settings.setCompactionEnabled(false);
  assert.equal(settings.getCompactionEnabled(), false);
  selected = { ...raw, contextWindow: 272_000, maxTokens: 128_000 };
  assert.equal(runtime.getModel("p", "m"), selected);
  assert.equal(settings.getCompactionReserveTokens(selected), 16_384);
  assert.equal(settings.getCompactionReserveTokens(capped), 16_384);
});

test("Paco worker uses the global threshold on launch, change and settings reload", async t => {
  const root = mkdtempSync(join(tmpdir(), "paco-worker-window-"));
  const pacoHome = join(root, ".paco");
  const agentDir = join(pacoHome, "state");
  mkdirSync(agentDir, { recursive: true });
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  t.after(() => {
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const compaction = {
    enabled: false, reserveTokens: 16_384, keepRecentTokens: 190_000,
    modelOverrides: { "paco-window/old": { reserveTokens: 616_384 } },
  };
  const settingsPath = join(agentDir, "settings.json");
  writeFileSync(settingsPath, JSON.stringify({ compaction }));
  const session = await createWorkerSession({
    version: 1, role: "task-worker", jobId: "offline", task: "offline", cwd: root, agentDir,
    stateDir: agentDir, sessionPath: join(agentDir, "worker.jsonl"), systemPrompt: "",
    bootstrapOptions: { pacoHome }, model: "paco-window/old", sdkEntryUrl: "",
  }, [windowProvider], sdk);
  t.after(() => session.dispose());
  for (const [id, window] of [["old", 400_000], ["new", 400_000], ["small", 272_000]]) {
    if (id !== "old") await session.setModel(session.modelRuntime.getModel("paco-window", id));
    await session.settingsManager.reload();
    assert.equal(session.model.id, id);
    assert.equal(session.model.contextWindow, window);
    assert.deepEqual(session.settingsManager.getCompactionSettings(session.model), {
      enabled: true, reserveTokens: 16_384, keepRecentTokens: Math.floor(window * 0.4),
    });
    assert.equal(session.getContextUsage()?.contextWindow, window);
  }
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")).compaction, compaction);
});
