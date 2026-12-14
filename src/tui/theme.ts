// grok-build palettes mapped onto Pi theme tokens.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { getMarkdownTheme, initTheme, Theme } from "@earendil-works/pi-coding-agent";

import { piTui } from "./pi-tui.js";

const NIGHT_FG = {
  "accent": "#c4abff",
  "border": "#626472",
  "borderAccent": "#9875db",
  "borderMuted": "#393a40",
  "success": "#79ddb0",
  "error": "#ff9198",
  "warning": "#f4ca8a",
  "muted": "#aaacbb",
  "dim": "#999cab",
  "text": "#eeeef4",
  "thinkingText": "#aaacbb",
  "userMessageText": "#eeeef4",
  "customMessageText": "#d3d4de",
  "customMessageLabel": "#82c7ff",
  "toolTitle": "#eeeef4",
  "toolOutput": "#d3d4de",
  "mdHeading": "#1abc9c",
  "mdLink": "#73daca",
  "mdLinkUrl": "#6c6c6c",
  "mdCode": "#8fb3c0",
  "mdCodeBlock": "#b8c0cc",
  "mdCodeBlockBorder": "#585858",
  "mdQuote": "#6c6c6c",
  "mdQuoteBorder": "#4e5579",
  "mdHr": "#585858",
  "mdListBullet": "#6c6c6c",
  "toolDiffAdded": "#9ece6a",
  "toolDiffRemoved": "#f7768e",
  "toolDiffContext": "#6c6c6c",
  "syntaxComment": "#51597d",
  "syntaxKeyword": "#bb9af7",
  "syntaxFunction": "#7aa2f7",
  "syntaxVariable": "#c8c8c8",
  "syntaxString": "#9ece6a",
  "syntaxNumber": "#ff9e64",
  "syntaxType": "#0db9d7",
  "syntaxOperator": "#89ddff",
  "syntaxPunctuation": "#9abdf5",
  "thinkingOff": "#505058",
  "thinkingMinimal": "#6c6c6c",
  "thinkingLow": "#7aa2f7",
  "thinkingMedium": "#bb9af7",
  "thinkingHigh": "#7dcfff",
  "thinkingXhigh": "#FFDB8D",
  "bashMode": "#e0af68",
  "thinkingMax": "#f7768e",
  "scrollbarTrack": "#323237",
  "scrollbarThumb": "#6c6c6c"
} as const;
const NIGHT_BG = {
  "selectedBg": "#302a41",
  "userMessageBg": "#202128",
  "customMessageBg": "#191a20",
  "toolPendingBg": "#1c1c1c",
  "toolSuccessBg": "#1a211a",
  "toolErrorBg": "#261a1c"
} as const;
const DAY_FG = {
  "accent": "#6935b5",
  "border": "#9697a4",
  "borderAccent": "#7757ab",
  "borderMuted": "#d6d6dc",
  "success": "#076640",
  "error": "#b0263d",
  "warning": "#875005",
  "muted": "#505362",
  "dim": "#595c69",
  "text": "#1f2028",
  "thinkingText": "#505362",
  "userMessageText": "#1f2028",
  "customMessageText": "#333640",
  "customMessageLabel": "#075eac",
  "toolTitle": "#1f2028",
  "toolOutput": "#333640",
  "mdHeading": "#0A8E70",
  "mdLink": "#0C947C",
  "mdLinkUrl": "#767676",
  "mdCode": "#4f6f7a",
  "mdCodeBlock": "#5c6b77",
  "mdCodeBlockBorder": "#a5a5a5",
  "mdQuote": "#767676",
  "mdQuoteBorder": "#b0b0b0",
  "mdHr": "#a5a5a5",
  "mdListBullet": "#767676",
  "toolDiffAdded": "#378E23",
  "toolDiffRemoved": "#CD3048",
  "toolDiffContext": "#767676",
  "syntaxComment": "#909090",
  "syntaxKeyword": "#7D4BC6",
  "syntaxFunction": "#2F64D2",
  "syntaxVariable": "#444444",
  "syntaxString": "#378E23",
  "syntaxNumber": "#C3691E",
  "syntaxType": "#0F87A2",
  "syntaxOperator": "#5580A8",
  "syntaxPunctuation": "#4A72B0",
  "thinkingOff": "#A5A5AF",
  "thinkingMinimal": "#767676",
  "thinkingLow": "#2F64D2",
  "thinkingMedium": "#7D4BC6",
  "thinkingHigh": "#0082AA",
  "thinkingXhigh": "#A8780A",
  "bashMode": "#A27612",
  "thinkingMax": "#CD3048",
  "scrollbarTrack": "#C8C8CD",
  "scrollbarThumb": "#767676"
} as const;
const DAY_BG = {
  "selectedBg": "#eee7fa",
  "userMessageBg": "#f0eff4",
  "customMessageBg": "#f5f4f8",
  "toolPendingBg": "#e4e4e4",
  "toolSuccessBg": "#e2ece2",
  "toolErrorBg": "#f2e2e4"
} as const;

export type ThemeAppearance = "dark" | "light";

const THEMES = {
  dark: { name: "paco-grok-night", fg: NIGHT_FG, bg: NIGHT_BG },
  light: { name: "paco-grok-day", fg: DAY_FG, bg: DAY_BG },
} as const;

/** v1: COLORFGBG when the terminal sets it, otherwise dark. Querying the terminal is spike S7. */
export function detectAppearance(environment: NodeJS.ProcessEnv): ThemeAppearance {
  const background = environment.COLORFGBG?.split(";").at(-1)?.trim();
  if (background === undefined || !/^\d{1,2}$/.test(background)) {
    return "dark";
  }
  const index = Number(background);
  return index <= 6 || index === 8 ? "dark" : "light";
}

export function createPacoTheme(appearance: ThemeAppearance): Theme {
  const { name, fg, bg } = THEMES[appearance];
  const mode = piTui.getCapabilities().trueColor ? "truecolor" : "256color";
  return new Theme(fg, bg, mode, { name });
}

/**
 * Pi's exported components read a process-wide theme that only `initTheme(name)` can set. It loads
 * `<getAgentDir()>/themes/<name>.json`, where getAgentDir reads PI_CODING_AGENT_DIR (without it Pi
 * would look in ~/.pi/agent), and it silently falls back to Pi's own theme when anything is off.
 * So this sets the directory itself and then checks that the global theme really is Paco's.
 */
export function installPacoTheme(agentDir: string, appearance: ThemeAppearance): Theme {
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const theme = createPacoTheme(appearance);
  const themesDir = join(agentDir, "themes");
  mkdirSync(themesDir, { recursive: true });
  for (const [themeAppearance, { name, fg, bg }] of Object.entries(THEMES)) {
    writeFileSync(
      join(themesDir, `${name}.json`),
      `${JSON.stringify({ name, appearance: themeAppearance, colors: { ...fg, ...bg } }, null, 2)}\n`,
    );
  }
  initTheme(THEMES[appearance].name);
  if (getMarkdownTheme().heading("x") !== theme.fg("mdHeading", "x")) {
    throw new Error(`The Paco theme ${THEMES[appearance].name} did not load from ${themesDir}`);
  }
  return theme;
}
