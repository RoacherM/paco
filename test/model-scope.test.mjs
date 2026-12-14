import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createPacoSettings } from "../dist/session-settings.js";
import { modelKey, savedDefault } from "../dist/model-availability.js";
import { editableScope, resolveSavedScope, useCliScope } from "../dist/tui/model-scope.js";
import { opensResumePicker, SessionModels } from "../dist/tui/session-models.js";
import { removeTempDir } from "./helpers/temp-dir.mjs";

const first = { provider: "relay", id: "sub/one" };
const second = { provider: "relay", id: "sub/two:free" };
const gone = "relay/old/deleted";
const available = new Map([first, second].map(model => [modelKey(model), model]));

// Use Pi's actual settings and pattern parser. Only the catalog and session boundary are in memory.
function sessionWith(settings) {
  return {
    modelRuntime: {
      getAvailableSnapshot: () => [...available.values()],
      getAvailable: async () => [...available.values()],
    },
    settingsManager: SettingsManager.inMemory(settings),
    scopedModels: [],
    setScopedModels(models) { this.scopedModels = models; },
  };
}

test("only an effective --resume picker applies launch flags to the first switch", () => {
  assert.equal(opensResumePicker({}), false);
  assert.equal(opensResumePicker({ resume: true }), true);
  for (const other of [{ session: "id" }, { noSession: true }, { continue: true }]) {
    assert.equal(opensResumePicker({ resume: true, ...other }), false);
  }
  const models = new SessionModels({ resume: true });
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "user", content: "saved", timestamp: Date.now() });
  const resume = { reason: "resume" };
  const startup = models.next(manager, { reason: "startup" });
  assert.deepEqual(startup, { source: "launch" });
  models.bind(sessionWith(), startup);
  const initial = models.next(manager, resume);
  assert.equal(initial.source, "launch");
  models.bind(sessionWith(), initial);
  assert.deepEqual(models.next(manager, resume), { source: "history" });
});

test("/new can recover from a missing catalog and keeps an explicit all-models edit", async () => {
  for (const placeholder of [undefined, { provider: "unknown", id: "unknown" }]) {
    const models = new SessionModels({});
    const session = sessionWith({ enabledModels: [modelKey(first)] });
    session.model = placeholder;
    models.bind(session, models.next({}));
    const editor = await editableScope(session, available);
    editor.apply(null);
    const next = models.next({}, { reason: "new" });
    assert.deepEqual(next, { source: "launch", edit: null });
    const recovered = sessionWith({ enabledModels: [modelKey(first)] });
    models.bind(recovered, next);
    assert.equal((await editableScope(recovered, available)).ids, null);
  }
});

test("an unflushed session's temporary edits never attach to another file at the same path", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "paco-empty-scope-"));
  t.after(() => removeTempDir(dir));
  const file = join(dir, "empty.jsonl");
  const models = new SessionModels({});
  const session = sessionWith();
  session.sessionFile = file;
  session.model = second;
  session.thinkingLevel = "off";
  models.bind(session, models.next({}));
  (await editableScope(session, available)).apply([modelKey(first), gone]);
  const next = models.next({}, { reason: "new" });
  assert.deepEqual(next, { source: "current", id: modelKey(second), thinkingLevel: "off", edit: [modelKey(first), gone] });
  models.bind(sessionWith(), next);
  writeFileSync(file, "");
  const target = SessionManager.open(file);
  target.appendMessage({ role: "user", content: "other", timestamp: Date.now() });
  assert.deepEqual(models.next(target, { reason: "resume" }), { source: "history" });
});

test("an imported session with only a header uses the active selection instead of treating it as expired", () => {
  const manager = SessionManager.inMemory();
  const models = new SessionModels({});
  const session = sessionWith();
  session.model = second;
  session.thinkingLevel = "off";
  models.bind(session, models.next(manager));
  assert.deepEqual(models.next(manager, { reason: "resume" }), { source: "current", id: modelKey(second), thinkingLevel: "off" });
});

test("a fork before the first message inherits recorded changes, or the active selection on an empty branch", () => {
  const manager = SessionManager.inMemory();
  const models = new SessionModels({});
  const session = sessionWith();
  session.model = first;
  session.thinkingLevel = "low";
  models.bind(session, models.next(manager));
  assert.deepEqual(models.next(manager, { reason: "fork" }), { source: "current", id: modelKey(first), thinkingLevel: "low" });
  manager.appendModelChange(second.provider, second.id);
  manager.appendThinkingLevelChange("high");
  assert.deepEqual(models.next(manager, { reason: "fork" }), { source: "current", id: modelKey(second), thinkingLevel: "high" });
});

test("Paco's high default survives reloads, ignores project .pi settings and stays off disk", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "paco-level-"));
  t.after(() => removeTempDir(cwd));
  const state = join(cwd, "state");
  const file = join(state, "settings.json");
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultThinkingLevel: "low" }));
  const settings = createPacoSettings(cwd, state);
  assert.equal(settings.getDefaultThinkingLevel(), "high");
  assert.equal(existsSync(file), false);
  settings.setEnabledModels([modelKey(first)]);
  await settings.reload();
  assert.equal(settings.getDefaultThinkingLevel(), "high");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { enabledModels: [modelKey(first)] });
  settings.setDefaultThinkingLevel("off");
  await settings.reload();
  assert.equal(settings.getDefaultThinkingLevel(), "off");
});

test("a default requires both provider and ID", () => {
  assert.equal(savedDefault(SettingsManager.inMemory({ defaultProvider: "relay" })), undefined);
  assert.equal(savedDefault(SettingsManager.inMemory({ defaultModel: "sub/one" })), undefined);
  assert.deepEqual(savedDefault(SettingsManager.inMemory({ defaultProvider: "relay", defaultModel: "sub/one" })), first);
});

test("saved literal IDs use the settled snapshot without another auth pass or fuzzy lookup", async () => {
  const patterns = ["relay/sub/two:free", gone, "relay/sub/two", "RELAY/sub/one", "relay/sub/one", gone];
  const scope = await resolveSavedScope(patterns, { getAvailableSnapshot: () => [first, second] });
  assert.deepEqual(scope.scopedModels.map(s => s.model), [second, first]);
  assert.deepEqual(scope.unavailable, [gone, "relay/sub/two"]);
  assert.deepEqual(scope.diagnostics, []);
  const session = sessionWith({ enabledModels: patterns });
  assert.deepEqual((await editableScope(session, available)).ids, [modelKey(second), gone, "relay/sub/two", modelKey(first)]);
});

test("a mixed list retains wildcard and bare-name diagnostics, order and explicit thinking levels", async () => {
  const patterns = [gone, "relay/sub/one:high", "relay/sub/*", "missing", "unknown/*"];
  const session = sessionWith({ enabledModels: patterns });
  const scope = await resolveSavedScope(patterns, session.modelRuntime);
  assert.deepEqual(scope.scopedModels.map(({ model }) => model), [first, second]);
  assert.equal(scope.scopedModels[0].thinkingLevel, "high");
  assert.deepEqual(scope.diagnostics.map(d => d.pattern), ["missing", "unknown/*"]);
  const editor = await editableScope(session, available);
  assert.deepEqual(editor.ids, [modelKey(first), modelKey(second), gone, "missing", "unknown/*"]);
  editor.save();
  assert.deepEqual(session.settingsManager.getEnabledModels(), patterns);
  editor.apply([gone]);
  editor.apply([gone, modelKey(first)]);
  assert.deepEqual(session.scopedModels, [{ model: first, thinkingLevel: "high" }]);
  const reopened = await editableScope(session, available);
  assert.deepEqual(reopened.ids, [gone, modelKey(first)]);
  reopened.save();
  assert.deepEqual(session.settingsManager.getEnabledModels(), [gone, `${modelKey(first)}:high`]);
});

test("cleaning stale IDs preserves live patterns, reordering their matches saves the new order", async () => {
  const session = sessionWith({ enabledModels: [gone, "relay/sub/*:low", "missing*"] });
  const editor = await editableScope(session, available);
  editor.apply([modelKey(first), modelKey(second), "missing*"]);
  editor.save();
  assert.deepEqual(session.settingsManager.getEnabledModels(), ["relay/sub/*:low", "missing*"]);
  editor.apply([modelKey(second), modelKey(first)]);
  editor.save();
  assert.deepEqual(session.settingsManager.getEnabledModels(), ["relay/sub/two:free:low", "relay/sub/one:low"]);
});

test("a missing exact model with a thinking suffix never turns into a fuzzy match", async () => {
  const expired = "relay/sub/two:low";
  const scope = await resolveSavedScope([expired, "relay/sub/one:low"], sessionWith().modelRuntime);
  assert.deepEqual(scope.unavailable, [expired]);
  assert.deepEqual(scope.scopedModels, [{ model: first, thinkingLevel: "low" }]);
  assert.deepEqual(scope.diagnostics, []);
});

test("the first reference decides the level when different suffixes name one model", async () => {
  const session = sessionWith({ enabledModels: ["relay/sub/one:off", gone, "relay/sub/one:high"] });
  const editor = await editableScope(session, available);
  assert.deepEqual(editor.ids, [modelKey(first), gone]);
  assert.deepEqual(session.scopedModels, [{ model: first, thinkingLevel: "off" }]);
  editor.apply([modelKey(first)]);
  editor.save();
  assert.deepEqual(session.settingsManager.getEnabledModels(), ["relay/sub/one:off"]);
});

test("/model checks the live catalog again before persisting a choice", async () => {
  const { runModel } = await import("../dist/tui/commands.js");
  const notices = [];
  const selections = [];
  const session = sessionWith();
  const snapshots = [[first, second], [second]];
  session.modelRuntime.getAvailableSnapshot = () => snapshots.shift();
  session.setModel = (model, options) => selections.push([model, options]);
  await runModel({ session: () => session, notice: (...args) => notices.push(args) }, first.id, { persist: true });
  assert.deepEqual(selections, []);
  assert.deepEqual(notices, [["Could not switch to relay/sub/one: Model no longer available", "error"]]);
});

test("/scoped-models reports refresh errors and opens with cached models", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "paco-scope-cache-"));
  t.after(() => removeTempDir(dir));
  const { installKeybindings } = await import("../dist/tui/keybindings.js");
  const { installPacoTheme } = await import("../dist/tui/theme.js");
  const { runScopedModels } = await import("../dist/tui/info-commands.js");
  installKeybindings(dir);
  installPacoTheme(dir, "dark");
  for (const [refresh, expected] of [
    [async () => ({ aborted: true }), "Model refresh timed out."],
    [async () => ({ errors: new Map([["relay", new Error("unreachable")]]) }), "Could not refresh relay."],
    [async () => { throw new Error("disconnected"); }, "Could not refresh model catalogs: disconnected."],
  ]) {
    const session = sessionWith({ enabledModels: [modelKey(first)] });
    session.modelRuntime.refresh = refresh;
    const notices = [];
    await runScopedModels({
      session: () => session, notice: (...args) => notices.push(args),
      takeEditorSlot(component) {
        assert.match(component.render(120).join("\n"), /sub\/one/);
        component.handleInput("\x1b");
        return () => {};
      },
    });
    assert.deepEqual(notices, [[`${expected} Showing cached models.`, "warning"]]);
    assert.deepEqual(session.scopedModels, [{ model: first }]);
  }
});

test("editor toggles follow availability synchronously and keep 'all' distinct from saved IDs", async () => {
  const session = sessionWith();
  const editor = await editableScope(session, available);
  assert.equal(editor.ids, null);
  editor.apply([modelKey(second)]);
  assert.deepEqual(session.scopedModels, [{ model: second }]);
  editor.save();
  assert.deepEqual(session.settingsManager.getEnabledModels(), [modelKey(second)]);
  editor.apply([modelKey(first), modelKey(second)]);
  editor.save();
  assert.equal(session.settingsManager.getEnabledModels(), undefined);
  session.settingsManager.setEnabledModels([modelKey(second)]);
  session.setScopedModels([]);
  useCliScope(session);
  const cli = await editableScope(session, available);
  assert.equal(cli.ids, null);
  cli.save();
  assert.equal(session.settingsManager.getEnabledModels(), undefined);
  assert.deepEqual(session.scopedModels, []);
});
