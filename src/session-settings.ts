import { SettingsManager } from "@earendil-works/pi-coding-agent";

export const DEFAULT_THINKING_LEVEL = "high";

/** Keep the fallback local to Paco. Pi reads this getter on startup and model changes.
 * applyOverrides would be discarded on any save or reload, and setDefaultThinkingLevel
 * would write an implicit preference to the user's settings file. */
export function createPacoSettings(cwd: string, agentDir: string, Manager = SettingsManager): SettingsManager {
  const settings = Manager.create(cwd, agentDir, { projectTrusted: false });
  const configuredLevel = settings.getDefaultThinkingLevel.bind(settings);
  settings.getDefaultThinkingLevel = () => configuredLevel() ?? DEFAULT_THINKING_LEVEL;
  return settings;
}
