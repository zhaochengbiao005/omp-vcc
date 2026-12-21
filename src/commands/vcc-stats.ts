import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { STATS_COMMAND_TYPE } from "../core/global-indices";
import { notifyTui, type SessionStateStore } from "../core/state";
import { formatLastStatsDetail, formatStatsTable } from "../core/stats-format";

export const registerVccStatsCommand = (pi: ExtensionAPI, state: SessionStateStore): void => {
  pi.registerCommand("vcc-stats", {
    description: "Show omp-vcc compaction savings for this session ([history|all])",
    handler: async (args, ctx) => {
      const sessionKey = state.resolveKey(ctx);
      const raw = (args ?? "").trim().toLowerCase();
      const wantHistory = raw.includes("history") || raw.includes("--history") || raw.includes("all");
      const history = state.getStatsHistory(sessionKey);
      const last = state.getLastStats(sessionKey);

      if (!last && history.length === 0) {
        const emptyMsg = "No compactions yet in this session.";
        pi.sendMessage({ customType: STATS_COMMAND_TYPE, content: emptyMsg, display: true }, { triggerTurn: false });
        notifyTui(ctx, emptyMsg, "info");
        return;
      }

      const output = wantHistory
        ? `${formatStatsTable(history)}${last ? `\n\n${formatLastStatsDetail(last)}` : ""}`
        : `${formatLastStatsDetail(last)}${history.length > 1 ? `\n\nHistory (${history.length} compactions):\n${formatStatsTable(history)}` : ""}`;

      pi.sendMessage({ customType: STATS_COMMAND_TYPE, content: output, display: true }, { triggerTurn: false });
      notifyTui(ctx, `omp-vcc stats: ${history.length} compaction(s)`, "info");
    },
  });
};
