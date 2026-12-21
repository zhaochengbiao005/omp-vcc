export const PATH_KEYS = ["path", "file_path", "filePath", "file"] as const;

export const extractPath = (args: Record<string, unknown>): string | null => {
  for (const key of PATH_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim() !== "") return val;
  }
  return null;
};

/**
 * Every file/path a tool call names: single path arg (`path`, `file_path`,
 * `filePath`, `file`) or string-array `paths` / `files` arg (multi-file tools
 * such as omp's `ast_edit`).
 */
export const extractPaths = (args: Record<string, unknown>): string[] => {
  const out: string[] = [];
  const one = extractPath(args);
  if (one) out.push(one);
  for (const arrayKey of ["paths", "files"] as const) {
    const arr = args[arrayKey];
    if (Array.isArray(arr)) {
      for (const p of arr) {
        if (typeof p === "string" && p.trim() !== "" && !out.includes(p)) {
          out.push(p);
        }
      }
    }
  }
  return out;
};

/** Chars of a command, query, pattern, or script shown per call in recall lists. */
export const TOOL_ARG_CHARS = 300;

const TEXT_ARG_KEYS = ["command", "query", "pattern", "code", "task", "description"] as const;

export const summarizeToolArgs = (args: Record<string, unknown>, full = false): string => {
  const [firstPath, ...more] = extractPaths(args);
  if (firstPath) {
    const action = typeof args.action === "string" ? `${args.action} ` : "";
    return `${action}path=${firstPath}${more.length ? ` +${more.length}` : ""}`;
  }
  if (Array.isArray(args.tasks) && args.tasks.length > 0) {
    const agents = args.tasks
      .map((t) => (t && typeof t === "object" ? (t as Record<string, unknown>).agent : undefined))
      .filter((a): a is string => typeof a === "string" && a.length > 0);
    const label = agents.length > 0 ? agents.join(",") : `${args.tasks.length} items`;
    return `tasks=[${label}]`;
  }
  for (const key of TEXT_ARG_KEYS) {
    const value = args[key];
    if (typeof value !== "string" || !value.trim()) continue;
    return `${key}=${full || value.length <= TOOL_ARG_CHARS ? value : `${value.slice(0, TOOL_ARG_CHARS)}\u2026`}`;
  }
  return Object.keys(args).join(", ");
};
