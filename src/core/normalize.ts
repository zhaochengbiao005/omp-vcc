import type { NestedCall, NormalizedBlock } from "../types";
import { clip, firstLine, textOf } from "./content";
import { extractResultFiles, nestedCallsOf } from "./nested-calls";
import { sanitize } from "./sanitize";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

interface PairedResultInfo {
  nested?: NestedCall[];
  resultSummary?: string;
  resultFiles?: string[];
}

const summarizeTaskResult = (res: Record<string, unknown>): string | undefined => {
  // omp 19.8.6 TaskToolDetails: { results: SingleResult[] }
  if (isRecord(res.details) && Array.isArray(res.details.results) && res.details.results.length > 0) {
    const items: string[] = [];
    for (const r of res.details.results.slice(0, 4)) {
      if (!isRecord(r)) continue;
      const id = typeof r.id === "string" ? r.id : typeof r.agent === "string" ? r.agent : "subagent";
      const aborted = r.aborted === true;
      const exitCode = typeof r.exitCode === "number" ? r.exitCode : 0;
      const failed = aborted || exitCode !== 0 || (typeof r.error === "string" && r.error.length > 0);
      const output = typeof r.output === "string" ? r.output : typeof r.error === "string" ? r.error : "";
      const head = output ? firstLine(sanitize(output).trim(), 90) : "";
      const statusTag = failed ? " [failed]" : "";
      items.push(head ? `${id}${statusTag}: ${head}` : `${id}${statusTag}`);
    }
    if (res.details.results.length > 4) {
      items.push(`+${res.details.results.length - 4} more`);
    }
    if (items.length > 0) return clip(items.join("; "), 200);
  }

  // Fallback to toolResult text content
  const text = sanitize(textOf(res.content)).trim();
  if (!text) return undefined;
  const meaningfulLine = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("---"));
  return meaningfulLine ? clip(meaningfulLine, 140) : undefined;
};

/**
 * Pair assistant toolCall parts with their immediately following toolResult messages
 * (before the next assistant message) to attach nested calls, omp details.files,
 * and subagent task result summaries.
 */
const pairToolResults = (messages: readonly unknown[]): Map<unknown, PairedResultInfo> => {
  const byPart = new Map<unknown, PairedResultInfo>();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!isRecord(msg) || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const open = new Map<string, { part: unknown; name: string }>();
    for (const part of msg.content) {
      if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string") {
        open.set(part.id, { part, name: typeof part.name === "string" ? part.name : "" });
      }
    }
    for (let j = i + 1; j < messages.length && open.size > 0; j++) {
      const res = messages[j];
      if (!isRecord(res)) continue;
      if (res.role === "assistant") break;
      if (res.role !== "toolResult" || typeof res.toolCallId !== "string" || !open.has(res.toolCallId)) continue;

      const { part, name } = open.get(res.toolCallId)!;
      const nested = nestedCallsOf(res);
      const resultFiles = extractResultFiles(res);
      const resultSummary = name.toLowerCase() === "task" ? summarizeTaskResult(res) : undefined;

      if (nested.length > 0 || resultFiles.length > 0 || resultSummary) {
        byPart.set(part, {
          ...(nested.length > 0 ? { nested } : {}),
          ...(resultFiles.length > 0 ? { resultFiles } : {}),
          ...(resultSummary ? { resultSummary } : {}),
        });
      }
      open.delete(res.toolCallId);
    }
  }
  return byPart;
};

const normalizeOne = (
  msg: unknown,
  msgIndex: number | undefined,
  pairedByPart: Map<unknown, PairedResultInfo>,
): NormalizedBlock[] => {
  if (!isRecord(msg) || typeof msg.role !== "string") return [];

  if (msg.role === "user") {
    const blocks: NormalizedBlock[] = [];
    const text = sanitize(textOf(msg.content));
    const injected = msg.injected === true;
    if (text) blocks.push({ kind: "user", text, sourceIndex: msgIndex, ...(injected ? { injected } : {}) });
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (isRecord(part) && part.type === "image") {
          const mime = typeof part.mimeType === "string" ? part.mimeType : "unknown";
          blocks.push({ kind: "user", text: `[image: ${mime}]`, sourceIndex: msgIndex, ...(injected ? { injected } : {}) });
        }
      }
    }
    return blocks.length > 0 ? blocks : [{ kind: "user", text: "", sourceIndex: msgIndex, ...(injected ? { injected } : {}) }];
  }

  if (msg.role === "bashExecution") {
    const command = typeof msg.command === "string" ? msg.command : "";
    const output = typeof msg.output === "string" ? sanitize(msg.output) : "";
    const exitCode = typeof msg.exitCode === "number" ? msg.exitCode : undefined;
    return [{ kind: "bash", command, output, exitCode, sourceIndex: msgIndex }];
  }

  if (msg.role === "pythonExecution") {
    const code = typeof msg.code === "string" ? msg.code : "";
    const output = typeof msg.output === "string" ? sanitize(msg.output) : "";
    const exitCode = typeof msg.exitCode === "number" ? msg.exitCode : undefined;
    return [{ kind: "python", code, output, exitCode, sourceIndex: msgIndex }];
  }

  if (msg.role === "toolResult") {
    return [
      {
        kind: "tool_result",
        name: typeof msg.toolName === "string" ? msg.toolName : "",
        text: sanitize(textOf(msg.content)),
        sourceIndex: msgIndex,
        ...(msg.isError === true ? { isError: true } : {}),
      },
    ];
  }

  if (msg.role === "assistant") {
    if (!msg.content) return [];
    if (typeof msg.content === "string") {
      return [{ kind: "assistant", text: sanitize(msg.content), sourceIndex: msgIndex }];
    }
    if (!Array.isArray(msg.content)) return [];

    const blocks: NormalizedBlock[] = [];
    for (const part of msg.content) {
      if (!isRecord(part)) continue;
      if (part.type === "text" && typeof part.text === "string") {
        blocks.push({ kind: "assistant", text: sanitize(part.text), sourceIndex: msgIndex });
      } else if (part.type === "toolCall") {
        const paired = pairedByPart.get(part);
        const args = isRecord(part.arguments)
          ? part.arguments
          : isRecord(part.input)
            ? part.input
            : {};
        blocks.push({
          kind: "tool_call",
          name: typeof part.name === "string" ? part.name : "",
          args,
          sourceIndex: msgIndex,
          ...(paired?.nested ? { nested: paired.nested } : {}),
          ...(paired?.resultSummary ? { resultSummary: paired.resultSummary } : {}),
          ...(paired?.resultFiles ? { resultFiles: paired.resultFiles } : {}),
        });
      }
    }
    return blocks;
  }

  // Fallback for unconverted custom/hook/summary roles if normalize() is invoked directly
  if (msg.role === "custom" || msg.role === "hookMessage") {
    const text = sanitize(textOf(msg.content));
    return text ? [{ kind: "user", text, sourceIndex: msgIndex, injected: true }] : [];
  }
  if (msg.role === "branchSummary" || msg.role === "compactionSummary") {
    const text = typeof msg.summary === "string" ? sanitize(msg.summary) : "";
    return text ? [{ kind: "user", text, sourceIndex: msgIndex, injected: true }] : [];
  }

  return [];
};

/**
 * Normalize messages to blocks. `sourceIndices`, when provided, supplies the
 * session-global `#N` index per input position (see src/core/global-indices.ts).
 */
export const normalize = (
  messages: readonly unknown[],
  sourceIndices?: Array<number | undefined>,
): NormalizedBlock[] => {
  const pairedByPart = pairToolResults(messages);
  return messages.flatMap((msg, i) => normalizeOne(msg, sourceIndices ? sourceIndices[i] : i, pairedByPart));
};
