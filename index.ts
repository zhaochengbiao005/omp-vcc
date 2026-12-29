import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { scaffoldSettings } from "./src/core/settings";
import { createSessionStateStore } from "./src/core/state";
import { registerBeforeCompactHook } from "./src/hooks/before-compact";
import { registerBeforeTreeHook } from "./src/hooks/before-tree";
import { registerRecallTool } from "./src/tools/recall";
import { registerStatsTool } from "./src/tools/stats";
import { registerOmpVccCommands } from "./src/commands/omp-vcc";
import { registerVccRecallCommands } from "./src/commands/vcc-recall";
import { registerVccStatsCommand } from "./src/commands/vcc-stats";
import { registerVccConfigCommand } from "./src/commands/vcc-config";

/**
 * omp-vcc extension entry point for `@oh-my-pi/pi-coding-agent` v19.8.15.
 *
 * All mutable runtime state is strictly scoped inside this factory closure and
 * partitioned by `sessionId`, preventing any cross-talk when omp rebinds this
 * factory for `/task`, `/explore`, `/reviewer`, or concurrent sessions.
 */
export default function ompVccExtension(pi: ExtensionAPI): void {
  scaffoldSettings();

  const state = createSessionStateStore();

  registerBeforeCompactHook(pi, state);
  registerBeforeTreeHook(pi);
  registerRecallTool(pi);
  registerStatsTool(pi, state);
  registerOmpVccCommands(pi, state);
  registerVccRecallCommands(pi);
  registerVccStatsCommand(pi, state);
  registerVccConfigCommand(pi);

  pi.on("session_shutdown", () => {
    state.dispose();
  });
}

export { loadSettings, loadSettingsWithSources, getSettingsPath, getDebugSnapshotPath, DEFAULT_SETTINGS } from "./src/core/settings";
export { compile, compileRanked } from "./src/core/summarize";
export { buildOwnCut, collectLiveMessages, applyTailBudget, resolveSmartKeepUserTurns, ensureToolPairSafeCutIndex } from "./src/hooks/before-compact";
export { openRecallView, runRecall } from "./src/core/recall-run";
export { createSessionStateStore } from "./src/core/state";
