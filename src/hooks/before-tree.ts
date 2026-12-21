import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { getSessionGlobalIndexById } from "../core/global-indices";
import { loadSettings } from "../core/settings";
import { isSkippedCustom, toLiveMessage, toSummaryMessage, type LiveMessage } from "../core/summary-messages";
import { compileRanked } from "../core/summarize";
import { DEFAULT_CHARS_PER_TOKEN } from "../core/token-estimate";
import { OMP_VCC_COMPACTOR_ID } from "../details";
import type { SessionEntryLike } from "../types";
import {
  collectLiveMessages,
  findActiveCompactionIndex,
  findLastResetBoundaryIndex,
} from "./before-compact";

const isVccCompactor = (details: unknown): boolean => {
  if (!details || typeof details !== "object") return false;
  const compactor = (details as { compactor?: unknown }).compactor;
  return compactor === OMP_VCC_COMPACTOR_ID || compactor === "pi-vcc";
};

export const registerBeforeTreeHook = (pi: ExtensionAPI): void => {
  pi.on("session_before_tree", ({ preparation, signal }, ctx) => {
    const { entriesToSummarize, userWantsSummary } = preparation;
    if (!userWantsSummary || entriesToSummarize.length === 0) return undefined;

    const settings = loadSettings(ctx);
    if (settings.summarizeBranches !== true) return undefined;
    if (signal?.aborted) return { cancel: true };

    const rawEntries = entriesToSummarize as unknown as SessionEntryLike[];
    const lastResetIdx = findLastResetBoundaryIndex(rawEntries);
    const activeCompactionIdx = findActiveCompactionIndex(rawEntries, lastResetIdx);

    let previousSummary: string | undefined;
    if (activeCompactionIdx >= 0) {
      const compEntry = rawEntries[activeCompactionIdx];
      if (isVccCompactor(compEntry.details) && typeof compEntry.summary === "string") {
        previousSummary = compEntry.summary;
      }
    }

    let pairs: Array<{ sourceEntry: SessionEntryLike; message: LiveMessage }>;
    if (previousSummary !== undefined) {
      pairs = collectLiveMessages(rawEntries).map(({ entry, message }) => ({
        sourceEntry: entry,
        message,
      }));
    } else {
      pairs = [];
      for (let i = lastResetIdx + 1; i < rawEntries.length; i++) {
        const entry = rawEntries[i];
        if (!entry || entry.type === "reset_boundary") continue;
        const message: LiveMessage | null =
          entry.type === "compaction" && typeof entry.summary === "string"
            ? {
                role: "compactionSummary",
                summary: entry.summary,
                tokensBefore: entry.tokensBefore,
                timestamp: typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : undefined,
              }
            : toLiveMessage(entry);
        if (message) pairs.push({ sourceEntry: entry, message });
      }
    }

    const indexById = getSessionGlobalIndexById(ctx?.sessionManager, settings.skipCustomTypes);
    const messages: LiveMessage[] = [];
    const sourceIndices: Array<number | undefined> = [];
    for (const { sourceEntry, message } of pairs) {
      if (isSkippedCustom(message, settings.skipCustomTypes)) continue;
      const converted = toSummaryMessage(message);
      if (!converted) continue;
      messages.push(converted);
      sourceIndices.push(indexById?.get(sourceEntry.id));
    }

    const summary = compileRanked({
      messages,
      sourceIndices,
      previousSummary,
      trackCommands: settings.trackCommands,
      ranking: { maxBriefChars: 1100 * DEFAULT_CHARS_PER_TOKEN },
    });

    return {
      summary: {
        summary: summary || "No content to summarize.",
        details: { compactor: OMP_VCC_COMPACTOR_ID, version: 2 },
      },
    };
  });
};
