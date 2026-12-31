import type { FileOps } from "../types";
import { nestedCallsOf } from "./nested-calls";
import { extractPaths } from "./tool-args";
import { outcomesByCall } from "./tool-results";

const KINDS = new Map([
  ["read", "read"], ["read_file", "read"], ["view", "read"],
  ["write", "modified"], ["write_file", "modified"],
  ["edit", "modified"], ["edit_file", "modified"],
  ["ast_edit", "modified"], ["apply_patch", "modified"],
  ["multiedit", "modified"], ["quick_edit", "modified"], ["target_edit", "modified"],
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Remove paths that only appeared in failed or unfinished file calls. */
export const succeededFileOps = (rawFileOps: unknown, messages: readonly unknown[]): FileOps => {
  const fileOps = isRecord(rawFileOps) ? rawFileOps : {};
  const toStrings = (value: unknown): string[] => {
    if (value instanceof Set) return [...value].filter((item): item is string => typeof item === "string");
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
    return [];
  };

  const failed = new Set<string>();
  const succeeded = new Set<string>();
  const note = (target: Set<string>, name: unknown, args: unknown) => {
    if (typeof name !== "string") return;
    const kind = KINDS.get(name.toLowerCase());
    if (!kind || !isRecord(args)) return;
    for (const path of extractPaths(args)) target.add(`${kind}:${path}`);
  };

  const outcomes = outcomesByCall(messages);
  for (const raw of messages) {
    if (!isRecord(raw)) continue;
    if (raw.role === "assistant" && Array.isArray(raw.content)) {
      for (const part of raw.content) {
        if (!isRecord(part) || part.type !== "toolCall") continue;
        const outcome = outcomes.get(part);
        if (outcome) note(outcome.isError ? failed : succeeded, part.name, part.arguments);
      }
    }
    for (const nested of nestedCallsOf(raw)) {
      note(nested.status ? failed : succeeded, nested.name, nested.args);
    }
  }

  const read = toStrings(fileOps.read);
  const modified = [...toStrings(fileOps.written), ...toStrings(fileOps.edited)];
  const onlyFailed = (kind: string, path: string) => failed.has(`${kind}:${path}`) && !succeeded.has(`${kind}:${path}`);
  return {
    readFiles: [
      ...read.filter((path) => !onlyFailed("read", path)),
      ...modified.filter((path) => onlyFailed("modified", path) && succeeded.has(`read:${path}`)),
    ],
    modifiedFiles: [
      ...modified.filter((path) => !onlyFailed("modified", path)),
      ...read.filter((path) => onlyFailed("read", path) && succeeded.has(`modified:${path}`)),
    ],
  };
};
