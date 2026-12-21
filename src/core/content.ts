import { PATH_KEYS } from "./tool-args";

export const clip = (text: string, max = 200): string => {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf(" ", max);
  let end = cut > max * 0.6 ? cut : max;
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return text.slice(0, end);
};

export const clipSentence = (text: string, max = 200): string => {
  if (text.length <= max) return text;
  const window = text.slice(0, max);
  const matches = [...window.matchAll(/[.!?](?:\s|$)/g)];
  if (matches.length > 0) {
    const last = matches[matches.length - 1];
    const end = (last.index ?? 0) + 1;
    if (end >= max * 0.5) return text.slice(0, end);
  }
  return clip(text, max);
};

export const nonEmptyLines = (text: string): string[] =>
  text.split("\n").map((line) => line.trim()).filter(Boolean);

export const firstLine = (text: string, max = 200): string =>
  clip(text.split("\n")[0] ?? "", max);

export const textParts = (content: unknown): string[] => {
  if (!content) return [];
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content
    .filter((part): part is { type: "text"; text: string } =>
      Boolean(part && typeof part === "object" && (part as Record<string, unknown>).type === "text" && typeof (part as Record<string, unknown>).text === "string"))
    .map((part) => part.text);
};

export const textOf = (content: unknown): string => textParts(content).join("\n");

/**
 * Check if tool call arguments contain content-bearing file data.
 * Shape-based: requires a known path key plus `content`, `edits`, `oldText`/`newText`,
 * `old_text`/`new_text`, or `ops` (for omp `ast_edit`).
 */
export const isContentBearing = (args: Record<string, unknown>): boolean => {
  if (!args || typeof args !== "object") return false;
  const hasPath =
    PATH_KEYS.some((k) => typeof args[k] === "string" && (args[k] as string).length > 0) ||
    (Array.isArray(args.paths) && args.paths.some((p) => typeof p === "string" && p.length > 0));
  if (!hasPath) return false;
  if (typeof args.content === "string" && args.content.length > 0) return true;
  if (
    Array.isArray(args.edits) &&
    args.edits.length > 0 &&
    args.edits.every((e) => typeof e === "object" && e !== null)
  ) {
    return true;
  }
  if (
    Array.isArray(args.ops) &&
    args.ops.length > 0 &&
    args.ops.every((o) => typeof o === "object" && o !== null)
  ) {
    return true;
  }
  if (typeof args.oldText === "string" && args.oldText.length > 0 && args.edits === undefined) return true;
  if (typeof args.newText === "string" && args.newText.length > 0 && args.edits === undefined) return true;
  if (typeof args.old_text === "string" && args.old_text.length > 0 && args.edits === undefined) return true;
  if (typeof args.new_text === "string" && args.new_text.length > 0 && args.edits === undefined) return true;
  return false;
};

export const extractToolCallText = (args: Record<string, unknown>): string => {
  let text = "";
  if (typeof args.content === "string") text += args.content + "\n";
  if (Array.isArray(args.edits)) {
    for (const edit of args.edits) {
      if (edit && typeof edit === "object") {
        const e = edit as Record<string, unknown>;
        if (typeof e.oldText === "string") text += e.oldText + "\n";
        if (typeof e.newText === "string") text += e.newText + "\n";
        if (typeof e.old_text === "string") text += e.old_text + "\n";
        if (typeof e.new_text === "string") text += e.new_text + "\n";
        if (typeof e.content === "string") text += e.content + "\n";
      }
    }
  }
  if (Array.isArray(args.ops)) {
    for (const op of args.ops) {
      if (op && typeof op === "object") {
        const o = op as Record<string, unknown>;
        if (typeof o.pat === "string") text += o.pat + "\n";
        if (typeof o.out === "string") text += o.out + "\n";
      }
    }
  }
  if (typeof args.oldText === "string" && !Array.isArray(args.edits)) text += args.oldText + "\n";
  if (typeof args.newText === "string" && !Array.isArray(args.edits)) text += args.newText + "\n";
  if (typeof args.old_text === "string" && !Array.isArray(args.edits)) text += args.old_text + "\n";
  if (typeof args.new_text === "string" && !Array.isArray(args.edits)) text += args.new_text + "\n";
  return text;
};

export const extractToolCallArgsText = (args: Record<string, unknown>): string => {
  if (!args || typeof args !== "object") return "";
  const parts: string[] = [];
  for (const value of Object.values(args)) {
    if (typeof value === "string") {
      parts.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string") {
          parts.push(item);
        } else if (item && typeof item === "object") {
          for (const v of Object.values(item as Record<string, unknown>)) {
            if (typeof v === "string") parts.push(v);
          }
        }
      }
    }
  }
  return parts.join("\n");
};

export const snippet = (text: string, term: string, radius = 60): string | null => {
  const idx = text.toLowerCase().indexOf(term.toLowerCase());
  if (idx === -1) return null;
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + term.length + radius);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < text.length ? "..." : "";
  return `${prefix}${text.slice(start, end)}${suffix}`;
};
