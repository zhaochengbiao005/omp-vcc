import type { NormalizedBlock } from "../types";
import { inHeredocData } from "../core/brief";
import { withNestedCalls } from "../core/nested-calls";

export interface CommitInfo {
  hash?: string;
  message: string;
}

const COMMIT_MSG_RE =
  /git\s+commit[^\n]*?\s-[A-Za-z]*m\s+(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\$?'((?:[^'\\]|\\.)*)')/g;
const STDIN_HEREDOC_COMMIT_RE =
  /git\s+commit[^\n]*?(?:\s-[A-Za-z]*F|\s--file)(?:\s+|=)-(?=\s)[^\n]*?<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))[^\n]*(?:\r?\n|\\n)/;
const cleanMessage = (msg: string): string =>
  msg.replace(/\\"/g, '"').replace(/\\'/g, "'").trim();

const linesOf = (text: string): string[] => text.split(/\\n|\n/);

const firstLineOf = (text: string): string => (linesOf(text)[0] ?? "").trim();

const HEREDOC_COMMIT_CMD_RE =
  /^git\s+commit[^\n"'&;|]*?\s-[A-Za-z]*m\s+"\$\(cat\s+<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))(?:\r?\n|\\n)/;

const firstHeredocBodyLine = (rest: string, delim: string): string => {
  for (const line of linesOf(rest)) {
    const trimmed = line.replace(/^\t+/, "").trim();
    if (trimmed === delim) break;
    if (trimmed) return trimmed;
  }
  return "";
};

const subjectFromHeredocCmd = (cmd: string): string | null => {
  const m = cmd.match(HEREDOC_COMMIT_CMD_RE);
  if (!m) return null;
  const delim = m[1] ?? m[2] ?? m[3] ?? "";
  return cleanMessage(firstHeredocBodyLine(cmd.slice(m.index! + m[0].length), delim));
};

const subjectFromStdinHeredoc = (cmd: string): string | null => {
  const m = cmd.match(STDIN_HEREDOC_COMMIT_RE);
  if (!m) return null;
  const delim = m[1] ?? m[2] ?? m[3] ?? "";
  return cleanMessage(firstHeredocBodyLine(cmd.slice(m.index! + m[0].length), delim));
};

const COMMIT_START_RE = /\bgit\s+commit\b/g;
const commitSegments = (cmd: string): string[] => {
  const starts: number[] = [];
  const isData = inHeredocData(cmd);
  for (const m of cmd.matchAll(COMMIT_START_RE)) {
    if (isData(m.index!)) continue;
    if (starts.length === 0 || /(?:^|[;&|(\n])\s*$/.test(cmd.slice(0, m.index))) starts.push(m.index!);
  }
  return starts.map((at, k) => cmd.slice(at, starts[k + 1]));
};

const subjectOf = (seg: string): string => {
  const isData = inHeredocData(seg);
  const m = [...seg.matchAll(COMMIT_MSG_RE)].find((x) => !isData(x.index!));
  if (!m) return subjectFromStdinHeredoc(seg) ?? "";
  const heredoc =
    m[1] !== undefined && /^\$\(cat\s+<</.test(m[1])
      ? subjectFromHeredocCmd(seg.slice(m.index!))
      : null;
  const message = heredoc ?? firstLineOf(cleanMessage(m[1] ?? m[2] ?? m[3] ?? ""));
  return heredoc === null && /^\$\(cat\s+<</.test(message) ? "" : message;
};

const HASH_SUBJECT_LINE_RE =
  /(?:\[\S+\s+([0-9a-f]{7,12})\]|^\s*(?:ok\s+(?:✓\s+)?)?([0-9a-f]{7,12})(?:\s+\([^)]*\))?)\s+(.*)/;

const hashForSubject = (results: string[], message: string, cutShort = false): string | undefined => {
  for (const text of results) {
    for (const line of text.split("\n")) {
      const m = line.match(HASH_SUBJECT_LINE_RE);
      if (!m) continue;
      const shown = m[3].trim();
      if (shown === message) return m[1] ?? m[2];
      const start = shown.replace(/(?:\.\.\.|…)$/, "").trimEnd();
      if (cutShort && start && message.startsWith(start)) return m[1] ?? m[2];
    }
  }
  return undefined;
};

const BRACKET_HASH_RE = /\[(?:detached HEAD|\S+)(?: \(root-commit\))? ([0-9a-f]{7,12})\]/;
const PUSHED_RE = /\b[0-9a-f]{7,12}\.{2,3}([0-9a-f]{7,12})\s+\S+\s+->\s+(?!\S*\/\S+(?:\s|$))/;
const BARE_HASH_LINE_RE = /^\s*(?:ok\s+)?([0-9a-f]{7,12})\s*$/m;
const MIN_CUT_SUBJECT = 40;

const hashFromResults = (results: string[], message: string): string | undefined => {
  for (const text of results) {
    const hash =
      hashForSubject([text], message, true) ??
      text.match(BRACKET_HASH_RE)?.[1] ??
      text.match(PUSHED_RE)?.[1] ??
      text.match(BARE_HASH_LINE_RE)?.[1];
    if (hash) return hash;
  }
  return undefined;
};

const hashFromCutSubject = (results: string[], message: string): string | undefined =>
  hashForSubject(results, message, true);

/**
 * Extract git commits from bash tool calls, omp `bashExecution` blocks,
 * and nested bash calls, pairing with the commit hash from the output.
 */
export const extractCommits = (input: NormalizedBlock[]): CommitInfo[] => {
  const commits: CommitInfo[] = [];
  const blocks = withNestedCalls(input);

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    let cmd = "";
    let output = "";
    let failed = false;

    if (b.kind === "tool_call" && /^bash$/i.test(b.name)) {
      cmd = typeof b.args.command === "string" ? b.args.command : "";
      // The normalized call carries only its own paired result. This avoids
      // assigning a hash from a neighboring tool call. An unpaired call is
      // retained without a hash because its outcome is unknown.
      output = b.result?.text ?? "";
      failed = b.result?.isError === true;
    } else if (b.kind === "bash") {
      cmd = b.command;
      output = b.output;
      failed = b.exitCode !== undefined && b.exitCode !== 0;
    } else {
      continue;
    }

    const segments = commitSegments(cmd);
    if (segments.length === 0) continue;

    for (const seg of segments) {
      const message = subjectOf(seg);
      if (!message) continue;
      const results = output ? [output] : [];
      if (failed) {
        const exact = hashForSubject(results, message, false);
        const cut = hashFromCutSubject(results, message);
        const subjectStart = message.slice(0, MIN_CUT_SUBJECT);
        const hasLongCutEvidence = subjectStart.length >= MIN_CUT_SUBJECT &&
          results.some((text) => text.split("\n").some((line) => line.includes(subjectStart) && /(?:\.\.\.|…)\s*$/.test(line)));
        if (!exact && (!cut || !hasLongCutEvidence)) continue;
      }
      const hash = failed
        ? hashForSubject(results, message, false) ?? hashFromCutSubject(results, message)
        : segments.length === 1 && (b.kind !== "tool_call" || b.result?.shared !== true)
          ? hashFromResults(results, message)
          : hashForSubject(results, message);

      const dup = commits.find((c) => c.message === message && (!c.hash || !hash || c.hash === hash));
      if (!dup) commits.push({ hash, message });
      else if (hash && !dup.hash) dup.hash = hash;
    }
  }

  return commits;
};

export const formatCommits = (commits: CommitInfo[], limit = 8): string[] => {
  const lines: string[] = [];
  const items = commits.slice(-limit);
  for (const c of items) {
    const prefix = c.hash ? `${c.hash}: ` : "";
    lines.push(`${prefix}${c.message}`);
  }
  return lines;
};
