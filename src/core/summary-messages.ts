import type { SessionEntryLike } from "../types";
import { textOf } from "./content";

export interface LiveMessage {
  role: string;
  content?: unknown;
  [key: string]: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** True when a message or entry is explicitly excluded from LLM context (e.g. `!!` bash, `$$` python). */
export const isExcludedFromContext = (entryOrMsg: unknown): boolean =>
  isRecord(entryOrMsg) && entryOrMsg.excludeFromContext === true;

/** A custom_message / hookMessage the user listed in skipCustomTypes; dropped before summarizing. */
export const isSkippedCustom = (m: unknown, skipCustomTypes: readonly string[]): boolean => {
  if (!isRecord(m) || skipCustomTypes.length === 0) return false;
  if (m.role !== "custom" && m.role !== "hookMessage") return false;
  return typeof m.customType === "string" && skipCustomTypes.includes(m.customType);
};

/**
 * Convert a session entry into its live AgentMessage form, covering all
 * omp 19.8.15 entry types (`message`, `custom_message`, `branch_summary`).
 * Entries marked `excludeFromContext: true` return null.
 */
export const toLiveMessage = (entry: SessionEntryLike | unknown): LiveMessage | null => {
  if (!isRecord(entry)) return null;
  if (entry.type === "message" && isRecord(entry.message)) {
    const msg = entry.message as LiveMessage;
    if (isExcludedFromContext(msg)) return null;
    return msg;
  }
  if (entry.type === "custom_message") {
    if (isExcludedFromContext(entry)) return null;
    return {
      role: "custom",
      customType: typeof entry.customType === "string" ? entry.customType : "custom-message",
      content: entry.content ?? "",
      display: Boolean(entry.display),
      details: entry.details,
      attribution: entry.attribution,
      timestamp: typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : undefined,
    };
  }
  if (entry.type === "branch_summary") {
    if (typeof entry.summary !== "string" || !entry.summary.trim()) return null;
    return {
      role: "branchSummary",
      summary: entry.summary,
      fromId: typeof entry.fromId === "string" ? entry.fromId : "",
      timestamp: typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : undefined,
    };
  }
  return null;
};

const formatFileMentionSummary = (files: unknown): string => {
  if (!Array.isArray(files) || files.length === 0) return "";
  const parts: string[] = [];
  for (const f of files) {
    if (!isRecord(f) || typeof f.path !== "string") continue;
    const content = typeof f.content === "string" ? f.content : "";
    if (content) {
      parts.push(`@${f.path}\n${content}`);
    } else if (typeof f.skippedReason === "string") {
      parts.push(`@${f.path} (${f.skippedReason})`);
    } else {
      parts.push(`@${f.path}`);
    }
  }
  return parts.join("\n\n");
};

/**
 * Convert a single omp 19.8.15 AgentMessage into the summarizer's message shape
 * while keeping its persisted entry index 1:1 aligned.
 *
 * Returns `undefined` for non-renderable roles (`system`, `developer`) or
 * context-excluded entries.
 */
export const toSummaryMessage = (message: unknown): LiveMessage | undefined => {
  if (!isRecord(message)) return undefined;
  if (isExcludedFromContext(message)) return undefined;
  const role = message.role;
  if (typeof role !== "string") return undefined;

  switch (role) {
    case "user":
      return message as LiveMessage;
    case "assistant":
      return message as LiveMessage;
    case "toolResult":
      return message as LiveMessage;
    case "bashExecution":
      return message as LiveMessage;
    case "pythonExecution":
      return message as LiveMessage;
    case "custom":
    case "hookMessage": {
      const content = message.content;
      const text = textOf(content);
      if (!text.trim() && !Array.isArray(content)) return undefined;
      return {
        role: "user",
        content: content ?? "",
        injected: true,
        customType: message.customType,
      };
    }
    case "branchSummary":
    case "compactionSummary": {
      const summary = typeof message.summary === "string" ? message.summary : "";
      if (!summary.trim()) return undefined;
      return {
        role: "user",
        content: summary,
        injected: true,
      };
    }
    case "fileMention": {
      const rendered = formatFileMentionSummary(message.files);
      if (!rendered) return undefined;
      return {
        role: "user",
        content: rendered,
        injected: true,
      };
    }
    case "system":
    case "developer":
    default:
      return undefined;
  }
};
