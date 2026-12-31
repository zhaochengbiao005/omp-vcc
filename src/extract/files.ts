import type { FileOps, NormalizedBlock } from "../types";
import { extractPaths } from "../core/tool-args";
import { withNestedCalls } from "../core/nested-calls";

export interface FileActivity {
  read: Set<string>;
  modified: Set<string>;
  created: Set<string>;
}

// Lowercase tool sets (matched case-insensitively)
const FILE_READ_TOOLS = new Set([
  "read",
  "read_file",
  "view",
  "grep",
  "find",
  "glob",
  "jfind",
  "ast_grep",
]);

const FILE_WRITE_TOOLS = new Set([
  "edit",
  "write",
  "edit_file",
  "write_file",
  "multiedit",
  "quick_edit",
  "target_edit",
  "apply_patch",
  "ast_edit",
]);

const FILE_CREATE_TOOLS = new Set(["write", "write_file"]);

const LSP_WRITE_ACTIONS = new Set(["rename", "rename_file", "code_actions"]);

const PYTHON_TOOL_NAMES = new Set(["python", "eval", "py"]);

const TRIVIAL_PATHS = new Set([".", "./", ".\\", "/", "\\"]);

const isMeaningfulPath = (p: string): boolean => {
  const trimmed = p.trim();
  return trimmed.length > 0 && !TRIVIAL_PATHS.has(trimmed);
};

const matches = (tools: Set<string>, name: string): boolean => tools.has(name.toLowerCase());

/** Normalize separators to forward slashes for prefix computation, preserving drive letters. */
const toPosix = (p: string): string => p.replace(/\\/g, "/");

const isAbsoluteCrossPlatform = (p: string): boolean =>
  p.startsWith("/") || /^[A-Za-z]:\//.test(p);

/**
 * Find the longest common directory prefix among absolute POSIX or Windows paths.
 * Returns "" if fewer than 2 absolute paths or no meaningful common prefix.
 */
const longestCommonDirPrefix = (paths: string[]): string => {
  const abs = paths.map(toPosix).filter(isAbsoluteCrossPlatform);
  if (abs.length < 2) return "";
  const split = abs.map((p) => p.split("/"));
  const min = Math.min(...split.map((s) => s.length));
  const isWinDrive = /^[A-Za-z]:$/.test(split[0][0]);
  let i = 0;
  while (i < min - 1) {
    const seg = split[0][i];
    const same = split.every((s) =>
      isWinDrive && i === 0 ? s[i].toLowerCase() === seg.toLowerCase() : s[i] === seg,
    );
    if (!same) break;
    i++;
  }
  // Require at least /a/b (i >= 2 for POSIX where split[0] === "") or C:/dir (i >= 2 for Windows)
  if (i < 2) return "";
  return split[0].slice(0, i).join("/") + "/";
};

const trimPaths = (set: Set<string>, prefix: string): Set<string> => {
  if (!prefix) return set;
  const prefixLower = /^[A-Za-z]:\//.test(prefix) ? prefix.toLowerCase() : null;
  const out = new Set<string>();
  for (const raw of set) {
    const norm = toPosix(raw);
    if (prefixLower ? norm.toLowerCase().startsWith(prefixLower) : norm.startsWith(prefix)) {
      out.add(norm.slice(prefix.length));
    } else {
      out.add(raw);
    }
  }
  return out;
};

// Conservative extraction of explicit file paths from Python scripts (open() / Path())
const PY_OPEN_RE = /\bopen\(\s*["']([^"'\n]+)["'](?:\s*,\s*["']([^"'\n]*)["'])?/g;
const PY_PATH_WRITE_RE = /\bPath\(\s*["']([^"'\n]+)["']\s*\)\.(?:write_text|write_bytes)\b/g;
const PY_PATH_READ_RE = /\bPath\(\s*["']([^"'\n]+)["']\s*\)\.(?:read_text|read_bytes|open)\b/g;

const extractPythonCodeFiles = (code: string, act: FileActivity): void => {
  for (const m of code.matchAll(PY_OPEN_RE)) {
    const p = m[1]?.trim();
    const mode = m[2] ?? "r";
    if (!p || !isMeaningfulPath(p)) continue;
    if (/[wa+x]/.test(mode)) {
      act.modified.add(p);
    } else {
      act.read.add(p);
    }
  }
  for (const m of code.matchAll(PY_PATH_WRITE_RE)) {
    const p = m[1]?.trim();
    if (p && isMeaningfulPath(p)) act.modified.add(p);
  }
  for (const m of code.matchAll(PY_PATH_READ_RE)) {
    const p = m[1]?.trim();
    if (p && isMeaningfulPath(p)) act.read.add(p);
  }
};

export const extractFiles = (
  blocks: NormalizedBlock[],
  fileOps?: FileOps,
): FileActivity => {
  const act: FileActivity = {
    read: new Set((fileOps?.readFiles ?? []).filter(isMeaningfulPath)),
    modified: new Set((fileOps?.modifiedFiles ?? []).filter(isMeaningfulPath)),
    created: new Set((fileOps?.createdFiles ?? []).filter(isMeaningfulPath)),
  };

  for (const b of withNestedCalls(blocks)) {
    if (b.kind === "python") {
      extractPythonCodeFiles(b.code, act);
      continue;
    }
    if (b.kind !== "tool_call" || b.result?.isError) continue;
    const lower = b.name.toLowerCase();

    // omp native `lsp` tool: classify read vs write based on action + apply flag
    if (lower === "lsp") {
      const action = typeof b.args.action === "string" ? b.args.action.toLowerCase() : "";
      const isWrite =
        LSP_WRITE_ACTIONS.has(action) && b.args.apply !== false;
      for (const p of extractPaths(b.args)) {
        if (!isMeaningfulPath(p)) continue;
        if (isWrite) act.modified.add(p);
        else act.read.add(p);
      }
      if (typeof b.args.new_name === "string" && action === "rename_file" && isMeaningfulPath(b.args.new_name)) {
        act.modified.add(b.args.new_name);
      }
      continue;
    }

    // omp native `python` / `eval` tool (including 19.9.1 eval `details.mediaPaths`)
    if (PYTHON_TOOL_NAMES.has(lower)) {
      for (const p of extractPaths(b.args)) {
        if (isMeaningfulPath(p)) act.read.add(p);
      }
      if (typeof b.args.code === "string") {
        extractPythonCodeFiles(b.args.code, act);
      }
      if (Array.isArray(b.args.cells)) {
        for (const cell of b.args.cells) {
          if (cell && typeof cell === "object" && typeof (cell as Record<string, unknown>).code === "string") {
            extractPythonCodeFiles((cell as Record<string, unknown>).code as string, act);
          }
        }
      }
      for (const p of b.resultFiles ?? []) {
        if (isMeaningfulPath(p)) act.modified.add(p);
      }
      continue;
    }

    // Standard file tools + omp `ast_edit`, `grep`, `find`, `glob`, `ast_grep`
    const paths = [
      ...extractPaths(b.args),
      ...(b.resultFiles ?? []),
    ].filter(isMeaningfulPath);

    for (const p of paths) {
      if (matches(FILE_READ_TOOLS, lower)) act.read.add(p);
      if (matches(FILE_WRITE_TOOLS, lower)) act.modified.add(p);
      if (matches(FILE_CREATE_TOOLS, lower)) act.created.add(p);
    }
  }

  const all = [...act.read, ...act.modified, ...act.created];
  const prefix = longestCommonDirPrefix(all);
  if (prefix) {
    act.read = trimPaths(act.read, prefix);
    act.modified = trimPaths(act.modified, prefix);
    act.created = trimPaths(act.created, prefix);
  }

  return act;
};
