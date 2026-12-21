import { isContentBearing } from "./content";
import { extractPaths } from "./tool-args";
import { toolCallsOf } from "./nested-calls";
import { loadAllMessages, type LoadedMessages } from "./load-messages";

interface ContentBearingCall {
  name: string;
  path: string;
  content?: string;
  oldText?: string;
  newText?: string;
  edits?: Array<{ oldText?: string; newText?: string; old_text?: string; new_text?: string; content?: string }>;
  ops?: Array<{ pat?: string; out?: string }>;
}

function findContentBearingCalls(msg: unknown): ContentBearingCall[] {
  const results: ContentBearingCall[] = [];
  for (const part of toolCallsOf(msg)) {
    const args = part.arguments;
    if (!isContentBearing(args)) continue;
    const paths = extractPaths(args);
    for (const p of paths) {
      const entry: ContentBearingCall = { name: part.name, path: p };
      if (typeof args.content === "string") entry.content = args.content;
      if (Array.isArray(args.edits)) {
        entry.edits = args.edits.filter(
          (e): e is NonNullable<ContentBearingCall["edits"]>[number] =>
            e !== null && typeof e === "object",
        );
      }
      if (Array.isArray(args.ops)) {
        entry.ops = args.ops.filter(
          (o): o is { pat?: string; out?: string } => o !== null && typeof o === "object",
        );
      }
      if (typeof args.oldText === "string" && !Array.isArray(args.edits)) entry.oldText = args.oldText;
      else if (typeof args.old_text === "string" && !Array.isArray(args.edits)) entry.oldText = args.old_text;
      if (typeof args.newText === "string" && !Array.isArray(args.edits)) entry.newText = args.newText;
      else if (typeof args.new_text === "string" && !Array.isArray(args.edits)) entry.newText = args.new_text;
      results.push(entry);
    }
  }
  return results;
}

function formatToolCallContent(
  tc: ContentBearingCall,
  entryIndex: number,
  options?: { full?: boolean; offset?: number; limit?: number },
): string {
  let body: string;
  if (tc.content) {
    body = tc.content;
  } else if (tc.edits) {
    body = tc.edits
      .map((e, i) => {
        const oldT = e.oldText ?? e.old_text ?? "";
        const newT = e.newText ?? e.new_text ?? e.content ?? "";
        return `--- edit ${i + 1} ---\n${oldT}\n--- becomes ---\n${newT}`;
      })
      .join("\n\n");
  } else if (tc.ops) {
    body = tc.ops
      .map((o, i) => `--- ast_edit op ${i + 1} ---\n${o.pat ?? ""}\n--- becomes ---\n${o.out ?? ""}`)
      .join("\n\n");
  } else if (tc.oldText || tc.newText) {
    body = `--- old ---\n${tc.oldText ?? ""}\n--- new ---\n${tc.newText ?? ""}`;
  } else {
    body = "(no file content found in tool call arguments)";
  }

  const full = options?.full ?? false;
  const offset = options?.offset;
  const limit = options?.limit;
  const allLines = body.split("\n");
  const totalLines = allLines.length;
  const previewLimit = 30;

  if (full) {
    return `File: ${tc.path}\nTool: ${tc.name}\n\n${body}`;
  }

  if (offset !== undefined) {
    const startLine = Math.max(0, offset);
    const maxLines = limit ?? 30;
    const endLine = Math.min(startLine + maxLines, totalLines);
    const visible = allLines.slice(startLine, endLine);
    const displayStart = startLine + 1;

    if (visible.length === 0) {
      return `Offset ${startLine} is beyond file length ${totalLines}. Use #${entryIndex}:${tc.path} for the first ${previewLimit} lines.`;
    }

    let result = `File: ${tc.path}\nTool: ${tc.name}\nLines ${displayStart}-${endLine} (of ${totalLines}):\n\n${visible.join("\n")}`;
    if (endLine < totalLines) {
      result += `\n\n--- Use #${entryIndex}:${tc.path}:${endLine} or #${entryIndex}:${tc.path}:${endLine}:${maxLines} for next ${maxLines} lines, #${entryIndex}:${tc.path}:full for complete ---`;
    } else if (offset > 0) {
      result += "\n\n(End of file)";
    }
    return result;
  }

  if (totalLines > previewLimit) {
    const preview = allLines.slice(0, previewLimit).join("\n");
    return `File: ${tc.path}\nTool: ${tc.name}\n\n${preview}\n\n...(${totalLines - previewLimit} more lines — use #${entryIndex}:${tc.path}:full for complete content, or #${entryIndex}:${tc.path}:${previewLimit} for next ${previewLimit} lines)`;
  }

  return `File: ${tc.path}\nTool: ${tc.name}\n\n${body}`;
}

const ENTRY_REF_PATTERN = /^#(\d+)(?::(full|\d+(?::\d+)?))?$/;
const DRILLDOWN_PATTERN = /^#(\d+):(.+?)(?::(full|\d+(?::\d+)?))?$/;

export interface ParsedEntryRef {
  index: number;
  full: boolean;
  offset?: number;
  limit?: number;
}

/** Parse standalone `#N`, `#N:full`, `#N:offset`, or `#N:offset:limit`. */
export function parseEntryRef(query: string): ParsedEntryRef | null {
  const match = query.trim().match(ENTRY_REF_PATTERN);
  if (!match) return null;
  const index = parseInt(match[1], 10);
  const suffix = match[2];
  if (suffix === "full") return { index, full: true };
  if (suffix !== undefined) {
    const parts = suffix.split(":");
    const offset = parseInt(parts[0], 10);
    const limit = parts[1] !== undefined ? parseInt(parts[1], 10) : undefined;
    if (!Number.isNaN(offset)) return { index, full: false, offset, limit };
  }
  return { index, full: false };
}

export interface ParsedDrillDown {
  index: number;
  pathPattern: string;
  full: boolean;
  offset?: number;
  limit?: number;
}

/** Parse `#N:path`, `#N:path:full`, `#N:path:offset`, or `#N:path:offset:limit`. */
export function parseDrillDown(query: string): ParsedDrillDown | null {
  const trimmed = query.trim();
  // Pure `#N` / `#N:full` / `#N:10:20` is an entry ref, not a file path drill-down.
  if (ENTRY_REF_PATTERN.test(trimmed)) return null;
  const match = trimmed.match(DRILLDOWN_PATTERN);
  if (!match) return null;
  const index = parseInt(match[1], 10);
  const pathPattern = match[2];
  const suffix = match[3];

  if (suffix === "full") {
    return { index, pathPattern, full: true };
  }

  if (suffix !== undefined) {
    const parts = suffix.split(":");
    const offset = parseInt(parts[0], 10);
    const limit = parts[1] !== undefined ? parseInt(parts[1], 10) : undefined;
    if (!Number.isNaN(offset)) {
      return { index, pathPattern, full: false, offset, limit };
    }
  }

  return { index, pathPattern, full: false };
}

/** In-memory drill-down over already loaded messages (works without a disk JSONL file). */
export function expandEntryFileFromLoaded(
  loaded: LoadedMessages,
  entryIndex: number,
  pathPattern: string,
  full = false,
  offset?: number,
  limit?: number,
): string {
  const { rendered, rawMessages } = loaded;
  const pos = rendered.findIndex((r) => r.index === entryIndex && !r.attached);

  if (pos < 0) {
    return `Entry #${entryIndex} not found in session history.`;
  }

  const calls = findContentBearingCalls(rawMessages[pos]);

  if (pathPattern === "file") {
    if (calls.length === 0) return `No file content found in entry #${entryIndex}.`;
    if (calls.length === 1) return formatToolCallContent(calls[0], entryIndex, { full, offset, limit });
    const items = calls.map((tc) => `  [#${entryIndex}:${tc.path}] ${tc.name}(${tc.path})`);
    return `Entry #${entryIndex} has ${calls.length} file operations:\n${items.join("\n")}\n\nUse #${entryIndex}:path to drill into a specific file.`;
  }

  const normPat = pathPattern.replace(/\\/g, "/").toLowerCase();
  const matched = calls.filter((tc) => tc.path.replace(/\\/g, "/").toLowerCase().includes(normPat));

  if (matched.length === 0) {
    return `No file content found in entry #${entryIndex} for "${pathPattern}".`;
  }

  if (matched.length > 1) {
    const items = matched.map((tc) => `  [#${entryIndex}:${tc.path}] ${tc.name}(${tc.path})`);
    return `Entry #${entryIndex} has ${matched.length} file operations matching "${pathPattern}":\n${items.join("\n")}\n\nUse #${entryIndex}:<more-specific-path> to drill into a specific file.`;
  }

  return formatToolCallContent(matched[0], entryIndex, { full, offset, limit });
}

/** Convenience disk-backed wrapper for tests or standalone callers. */
export function expandEntryFile(
  sessionFile: string,
  entryIndex: number,
  pathPattern: string,
  full = false,
  offset?: number,
  limit?: number,
): string {
  const loaded = loadAllMessages(sessionFile, true);
  return expandEntryFileFromLoaded(loaded, entryIndex, pathPattern, full, offset, limit);
}
