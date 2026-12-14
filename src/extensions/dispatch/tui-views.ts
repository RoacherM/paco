// Standalone Pi extension and Paco share the same task window, input lifecycle and receipts.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";

import { floatingWindowOptions } from "./floating-window.js";
import type { DispatchRuntime } from "./runtime.js";
import { liveItem } from "./task-content.js";
import { TaskInventory } from "./task-inventory.js";
import { receipt, taskNotice } from "./task-notices.js";
import { outcome, statusStyle, taskText } from "./task-state.js";
import { TaskWindow, type TaskPage } from "./task-window.js";
import { DISPATCH_NOTIFY_TYPE } from "./types.js";

export { defaultToolRenderers } from "./portable-renderers.js";
export { boardLines, conversationLines, itemDetailView, stripSystemFraming } from "./task-content.js";
export { sanitizeDispatchLine } from "./task-state.js";

const STATUS_KEY = "tasks";

/** Compact status for Pi hosts. Paco supplies a full breakdown through its adapter. */
export function formatDispatchStatusText(activeCount: number, boardSeq: number, unread: { done: number; failed: number }): string | undefined {
  if (activeCount > 0) {
    return boardSeq > 0 ? `◐ ${activeCount} · #${boardSeq}` : `◐ ${activeCount} task${activeCount === 1 ? "" : "s"}`;
  }
  const parts = [
    unread.done > 0 ? `✓ ${unread.done}` : "",
    unread.failed > 0 ? `✗ ${unread.failed}` : "",
  ].filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function unreadCounts(runtime: DispatchRuntime): { done: number; failed: number } {
  const sessionId = runtime.gate.sessionId();
  let done = 0;
  let failed = 0;
  for (const entry of runtime.ledger.entries.values()) {
    if (entry.originSessionId !== sessionId || entry.key.includes(":")) continue;
    const report = receipt(entry.data.text.split("\n")[0]!);
    if (!report) continue;
    const { tone } = statusStyle(outcome(report.item));
    if (tone === "error") failed += 1;
    if (tone === "success") done += 1;
  }
  return { done, failed };
}

function statusText(inventory: TaskInventory): string | undefined {
  const { runtime } = inventory;
  const seq = runtime.board?.maxSeq() ?? 0;
  const adapter = runtime.host.ui;
  if (runtime.gate.ctx?.mode === "tui" && adapter?.status) return adapter.status(inventory.list(), seq);
  const items = runtime.registry.listForSession(runtime.gate.sessionId());
  const extras = adapter?.extraItems?.() ?? [];
  const active = items.filter(i => i.active).length + extras.filter(e => e.active).length;
  return formatDispatchStatusText(active, seq, unreadCounts(runtime));
}

function createStatusSyncer(inventory: TaskInventory) {
  const { runtime } = inventory;
  let lastStatusText: string | undefined;
  const sync = (): void => {
    const ui = runtime.gate.ctx?.ui;
    if (ui === undefined) return;
    const next = statusText(inventory);
    if (next === lastStatusText) return;
    lastStatusText = next;
    try { ui.setStatus(STATUS_KEY, next); } catch { /* stale ctx mid switch */ }
  };
  const unsubUi = runtime.onUiChange(sync);
  const unsubExtra = runtime.host.ui?.onExtraChange?.(sync);
  return {
    sync,
    dispose: () => { unsubUi(); unsubExtra?.(); },
  };
}

function createOverlayOpener(inventory: TaskInventory) {
  const { runtime } = inventory;
  let closeOverlay: (() => void) | undefined;
  const open = async (ctx: ExtensionContext, initial: TaskPage): Promise<void> => {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("Overlay requires interactive TUI mode.", "error");
      return;
    }
    closeOverlay?.();
    let cleanup: (() => void) | undefined;
    try {
      await ctx.ui.custom<void>((tui, theme, _kb, done) => {
        const close = () => done(undefined);
        closeOverlay = close;
        const requestRender = () => tui.requestRender();
        const window = new TaskWindow(theme, inventory, initial, { terminalRows: () => tui.terminal.rows, close, requestRender });
        const unsub = runtime.onUiChange(requestRender);
        const unsubExtra = runtime.host.ui?.onExtraChange?.(requestRender);
        // Logs and the peer board can be written by another process without an in-process event.
        const poll = setInterval(() => window.refresh(), 250);
        poll.unref();
        cleanup = () => {
          clearInterval(poll);
          unsub();
          unsubExtra?.();
          if (closeOverlay === close) closeOverlay = undefined;
        };
        return window;
      }, { overlay: true, overlayOptions: floatingWindowOptions });
    } finally {
      cleanup?.();
    }
  };
  return { open, close: () => closeOverlay?.() };
}

function registerDispatchCommands(
  pi: ExtensionAPI,
  inventory: TaskInventory,
  announceDetach: (ctx: ExtensionContext, count: number) => void,
  openOverlay: (ctx: ExtensionContext, initial: TaskPage) => Promise<void>,
): void {
  const { runtime } = inventory;
  pi.registerCommand?.("bg", {
    description: "Detach running foreground bash or task waits to the background (also Alt+B)",
    handler: async (_args, ctx) => {
      const count = runtime.detachForeground();
      if (count === 0) ctx.ui.notify("Nothing running in the foreground to detach.", "info");
      else announceDetach(ctx, count);
    },
  });
  pi.registerCommand?.("tasks", {
    description: "Open background tasks, bash jobs, timers, and peer board (or /tasks <id>)",
    handler: async (args, ctx) => {
      const ref = (args ?? "").trim().replace(/^@/, "");
      if (!ref) return openOverlay(ctx, { kind: "items" });
      const live = liveItem(runtime, ref);
      if (live) return openOverlay(ctx, { kind: "detail", id: live.id });
      const saved = inventory.find(ref);
      if (saved) return openOverlay(ctx, { kind: "detail", id: saved.id, saved });
      ctx.ui.notify(`Unknown dispatch item ${taskText(ref)}.`, "error");
    },
  });
  pi.registerCommand?.("board", {
    description: "Open the shared peer message board",
    handler: async (_args, ctx) => openOverlay(ctx, { kind: "board" }),
  });
}

export function bindDispatchViews(pi: ExtensionAPI, runtime: DispatchRuntime): DispatchRuntime["openView"] {
  if (runtime.role !== "root") return undefined;
  const inventory = new TaskInventory(runtime);
  const status = createStatusSyncer(inventory);
  const overlay = createOverlayOpener(inventory);
  let unsubInput: (() => void) | undefined;

  const announceDetach = (ctx: ExtensionContext, count: number): void => {
    ctx.ui.notify(`Moved ${count} foreground item${count === 1 ? "" : "s"} to the background.`, "info");
    status.sync();
  };

  const refreshBranch = (ctx: ExtensionContext) => {
    inventory.restore(ctx);
    status.sync();
  };
  pi.on("session_tree", (_event, ctx) => refreshBranch(ctx));
  pi.on("session_start", (_event, ctx) => {
    refreshBranch(ctx);
    unsubInput?.();
    unsubInput = undefined;
    if (ctx.mode === "tui" && typeof ctx.ui?.onTerminalInput === "function") {
      unsubInput = ctx.ui.onTerminalInput((data) => {
        if (isKeyRelease(data) || !matchesKey(data, "alt+b") || !runtime.hasDetachableForeground()) return undefined;
        const count = runtime.detachForeground();
        if (count > 0) announceDetach(ctx, count);
        return { consume: true };
      });
    }
  });
  pi.on("session_shutdown", () => {
    overlay.close();
    unsubInput?.();
    unsubInput = undefined;
    status.dispose();
  });
  pi.registerMessageRenderer?.(DISPATCH_NOTIFY_TYPE, runtime.host.ui?.notifyRenderer ??
    ((message, options, theme) => taskNotice(theme, message, options.expanded, runtime)));
  registerDispatchCommands(pi, inventory, announceDetach, overlay.open);
  return page => {
    const ctx = runtime.gate.ctx;
    if (ctx) void overlay.open(ctx, page).catch((error: unknown) => ctx.ui.notify(taskText(String(error)), "error"));
  };
}
