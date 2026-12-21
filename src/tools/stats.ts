import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { SessionStateStore } from "../core/state";
import { formatLastStatsDetail, formatStatsTable } from "../core/stats-format";

export const registerStatsTool = (pi: ExtensionAPI, state: SessionStateStore): void => {
  const z = pi.zod;
  const parameters = z.object({
    history: z
      .boolean()
      .optional()
      .describe("When true, show the full compaction history table for this session (up to 50 entries)."),
  });

  pi.registerTool({
    name: "vcc_stats",
    label: "VCC Stats",
    approval: "read",
    description:
      "Show omp-vcc compaction savings for the current session: last compaction before->after tokens, savings percentage, kept turns, and optional session history (up to 50 records, isolated per session).",
    parameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const sessionKey = state.resolveKey(ctx);
      const history = state.getStatsHistory(sessionKey);
      const last = state.getLastStats(sessionKey);
      if (!last && history.length === 0) {
        return { content: [{ type: "text", text: "No compactions yet in this session." }], details: undefined };
      }
      if (params?.history === true) {
        const table = formatStatsTable(history);
        const detail = last ? `\n\n${formatLastStatsDetail(last)}` : "";
        return { content: [{ type: "text", text: `${table}${detail}` }], details: undefined };
      }
      const detail = formatLastStatsDetail(last);
      const table = history.length > 1 ? `\n\nHistory (${history.length}):\n${formatStatsTable(history)}` : "";
      return { content: [{ type: "text", text: `${detail}${table}` }], details: undefined };
    },
  });
};
