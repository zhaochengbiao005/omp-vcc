import { clip, textOf } from "./content";
import { extractResultFiles, nestedCallsOf, nestedRecordIncomplete } from "./nested-calls";
import { extractPaths, summarizeToolArgs, TOOL_ARG_CHARS } from "./tool-args";

export interface RenderedEntry {
  index: number;
  role: string;
  summary: string;
  files?: string[];
  /** True for extension messages (`custom_message`) attached to a neighboring `#N`. */
  attached?: true;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const extensionMessage = (entry: Record<string, unknown>): Record<string, unknown> => ({
  role: "custom",
  customType: entry.customType,
  content: entry.content,
});

export const renderExtensionMessage = (
  entry: Record<string, unknown>,
  index: number,
  full = false,
): RenderedEntry | null => {
  const text = textOf(entry.content);
  if (!text.trim()) return null;
  const customType = typeof entry.customType === "string" && entry.customType ? entry.customType : "unknown";
  return {
    index,
    role: `ext:${customType}`,
    summary: full ? text : clip(text, 300),
    attached: true,
  };
};

interface ToolCallLike {
  name: string;
  arguments: Record<string, unknown>;
}

const toolCallParts = (content: unknown): ToolCallLike[] => {
  if (!Array.isArray(content)) return [];
  const out: ToolCallLike[] = [];
  for (const part of content) {
    if (!isRecord(part) || part.type !== "toolCall") continue;
    const name = typeof part.name === "string" ? part.name : "";
    const args = isRecord(part.arguments) ? part.arguments : isRecord(part.input) ? part.input : {};
    out.push({ name, arguments: args });
  }
  return out;
};

const formatToolCalls = (content: unknown, full: boolean): string =>
  toolCallParts(content)
    .map((c) => `${c.name}(${summarizeToolArgs(c.arguments, full)})`)
    .join(", ");

const NESTED_ERROR_CHARS = 100;

const nestedCallsLine = (msg: unknown, full: boolean): string => {
  const calls = nestedCallsOf(msg);
  if (calls.length === 0) return "";
  const items = calls.map((c) => {
    const error =
      c.error && !full && c.error.length > NESTED_ERROR_CHARS
        ? `${c.error.slice(0, NESTED_ERROR_CHARS)}\u2026`
        : c.error;
    const status =
      c.status === "error"
        ? ` [error${error ? `: ${error}` : ""}]`
        : c.status
          ? ` [${c.status}]`
          : "";
    return `${c.name}(${summarizeToolArgs(c.args, full)})${status}`;
  });
  const text = items.join(", ");
  const line = full || text.length <= TOOL_ARG_CHARS ? text : `${text.slice(0, TOOL_ARG_CHARS)}\u2026`;
  return `calls: ${line}${nestedRecordIncomplete(msg) ? " [record incomplete]" : ""}`;
};

const extractFilesFromContent = (content: unknown): string[] =>
  toolCallParts(content).flatMap((c) => extractPaths(c.arguments));

export const renderMessage = (msg: unknown, index: number, full = false): RenderedEntry => {
  if (!isRecord(msg)) return { index, role: "unknown", summary: "" };
  const role = typeof msg.role === "string" ? msg.role : "unknown";

  if (role === "user") {
    const text = textOf(msg.content);
    return { index, role: "user", summary: full ? text : clip(text, 300) };
  }

  if (role === "toolResult") {
    const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
    const text = full ? textOf(msg.content) : clip(textOf(msg.content), 200);
    const calls = nestedCallsLine(msg, full);
    const files = extractResultFiles(msg);
    return {
      index,
      role: "tool_result",
      summary: `[${toolName}] ${calls ? `${calls}\n` : ""}${text}`,
      ...(files.length > 0 ? { files } : {}),
    };
  }

  if (role === "bashExecution") {
    const cmd = typeof msg.command === "string" ? msg.command : "";
    const out = typeof msg.output === "string" ? msg.output : "";
    const raw = `$ ${cmd}${out ? `\n${out}` : ""}`;
    return { index, role: "bash", summary: full ? raw : clip(raw, 300) };
  }

  if (role === "pythonExecution") {
    const code = typeof msg.code === "string" ? msg.code : "";
    const out = typeof msg.output === "string" ? msg.output : "";
    const raw = `$py ${code}${out ? `\n${out}` : ""}`;
    return { index, role: "python", summary: full ? raw : clip(raw, 300) };
  }

  if (role === "hookMessage" || role === "custom") {
    const customType = typeof msg.customType === "string" && msg.customType ? msg.customType : role;
    const text = textOf(msg.content);
    return { index, role: `ext:${customType}`, summary: full ? text : clip(text, 300) };
  }

  if (role === "branchSummary" || role === "compactionSummary") {
    const summaryText = typeof msg.summary === "string" ? msg.summary : "";
    return {
      index,
      role: role === "branchSummary" ? "branch_summary" : "compaction_summary",
      summary: full ? summaryText : clip(summaryText, 300),
    };
  }

  if (role === "fileMention") {
    const files = Array.isArray(msg.files)
      ? msg.files
          .map((f) => (isRecord(f) && typeof f.path === "string" ? f.path : ""))
          .filter(Boolean)
      : [];
    const summary = files.length > 0 ? `@files: ${files.join(", ")}` : "@files";
    return { index, role: "file_mention", summary, ...(files.length > 0 ? { files } : {}) };
  }

  // assistant (default)
  const text = full ? textOf(msg.content) : clip(textOf(msg.content), 300);
  const tools = formatToolCalls(msg.content, full);
  const files = extractFilesFromContent(msg.content);
  const summary = tools ? (text ? `${tools}\n${text}` : tools) : text;
  return { index, role: "assistant", summary, ...(files.length > 0 ? { files } : {}) };
};
