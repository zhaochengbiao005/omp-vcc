import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { normalizeToolParams, parseToolRequest, type RecallToolParams } from "../core/recall-request";
import { invalidExpandIndices, openRecallView, runRecall, type RecallPagingHints } from "../core/recall-run";
import { loadSettings } from "../core/settings";

export { invalidExpandIndices };

const TOOL_PAGING_HINTS: RecallPagingHints = {
  outOfRange: (_query, _scope, totalPages, truncated) =>
    truncated
      ? `Use a page between 1 and ${totalPages}.`
      : `Use a page between 1 and ${totalPages}, or refine your query.`,
  nextPage: (_query, scope, page) =>
    `\n--- Use page:${page}${scope === "all" ? " with scope:'all'" : ""} for more results ---`,
  skipCurrentTurn: true,
  aroundHit: (n, scope) =>
    `\n--- Read around a hit: range:[${Math.max(0, n - 3)}, ${n + 3}]; full text: expand:[${n}]${scope === "all" ? " (with scope:'all')" : ""} ---`,
};

export const registerRecallTool = (pi: ExtensionAPI): void => {
  const z = pi.zod;
  const parameters = z.object({
    query: z
      .string()
      .optional()
      .describe(
        "Search query (regex or natural-language keywords ranked by BM25/TF-IDF), '#N' for exact entry lookup, or '#N:path' ('#N:path:full' / '#N:path:offset:limit') for file content drill-down.",
      ),
    scope: z
      .enum(["branch", "lineage", "all"])
      .optional()
      .describe("Default 'branch' (alias 'lineage') searches the active branch; 'all' searches every branch in the session."),
    page: z
      .number()
      .optional()
      .describe("1-based page number for search (5/page), range (20/page), or touched (5/page) results."),
    mode: z
      .enum(["hybrid", "touched"])
      .optional()
      .describe("Default 'hybrid' runs search/lookup; 'touched' lists files worked on with their #N entry indices."),
    range: z
      .array(z.number())
      .optional()
      .describe("[from, to]: return entries #from..#to (inclusive) in chronological order, 20 per page."),
    expand: z
      .array(z.number())
      .optional()
      .describe("Exact #N indices to return full untruncated content for (with paired tool results)."),
  });

  pi.registerTool({
    name: "vcc_recall",
    label: "VCC Recall",
    approval: "read",
    loadMode: "essential",
    description: [
      "Recall earlier parts of this session, including anything dropped by compaction.",
      "Reads directly from live in-memory session history (works even without a disk JSONL file).",
      "",
      "Pick one per call:",
      "- query: keyword search (regex falls back to BM25/TF-IDF ranking), 5 results per page.",
      "- query '#N': exact full-entry lookup (supports '#N:offset:limit').",
      "- query '#N:path': file content from entry N ('#N:path:full' for all lines).",
      "- range: [from, to]: entries #from..#to in order, 20 per page.",
      "- expand: [N, ...]: full text of those entries with paired tool results.",
      "- mode: 'touched': files worked on, with #N indices.",
      "",
      "Options: page (1-based), scope ('branch' default, or 'all' for edited/retried branches).",
      "One result is capped at 50 KB.",
    ].join("\n"),
    parameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const normalized = normalizeToolParams(params) as RecallToolParams;
      const request = parseToolRequest(normalized);
      const settings = loadSettings(ctx);
      const view = openRecallView({
        sessionManager: ctx?.sessionManager,
        scope: request.scope,
        skipCustomTypes: settings.skipCustomTypes,
        cwd: ctx?.cwd,
      });
      const text = runRecall(request, view, TOOL_PAGING_HINTS);
      return { content: [{ type: "text", text }], details: undefined };
    },
  });
};
