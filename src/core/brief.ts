import type { NestedCall, NormalizedBlock } from "../types";
import { clip } from "./content";
import { extractPaths } from "./tool-args";
import { collapseSkillText } from "./skill-collapse";

const TRUNCATE_USER = 256;
const SEGMENT_CLOSING_ASSISTANT_HEAD_WORDS = 120;
const SEGMENT_CLOSING_ASSISTANT_TAIL_WORDS = 120;
const ASSISTANT_HEAD_WORDS = 80;
const ASSISTANT_TAIL_WORDS = 120;

const SELF_TALK_PREFIX_RE = /^\s*(?:hmm|wait|actually|oh|okay|ok|well|so)[,.!\s-]+/i;

const isNoiseUser = (text: string): boolean => !text.trim();

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

const isWord = (seg: { segment: string; isWordLike?: boolean }): boolean =>
  Boolean(seg.isWordLike) || /[\p{L}\p{N}]/u.test(seg.segment);

const STOP_WORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "have", "has", "had", "do", "does", "did", "will", "would", "could",
  "should", "may", "might", "shall", "can", "need", "must",
  "to", "of", "in", "for", "on", "with", "at", "by", "from", "as",
  "into", "through", "during", "before", "after", "above", "below",
  "between", "under", "over",
  "and", "but", "or", "nor", "not", "so", "yet", "both", "either",
  "neither", "each", "every", "all", "any", "few", "more", "most",
  "other", "some", "such", "no",
  "that", "this", "these", "those", "it", "its",
  "i", "me", "my", "we", "our", "you", "your", "he", "him", "his",
  "she", "her", "they", "them", "their", "who", "which", "what",
  "if", "then", "than", "when", "where", "how", "just", "also",
]);

const normalizeForTokenBudget = (text: string): string =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const truncateTokens = (text: string, limit: number): string => {
  const flat = normalizeForTokenBudget(text);
  let count = 0;
  let lastEnd = 0;
  for (const seg of segmenter.segment(flat)) {
    if (isWord(seg)) {
      if (!STOP_WORDS.has(seg.segment.toLowerCase())) {
        count++;
        if (count > limit) {
          return flat.slice(0, lastEnd).trimEnd() + "...(truncated)";
        }
      }
    }
    lastEnd = seg.index + seg.segment.length;
  }
  return flat;
};

const significantWordSpans = (flat: string): { start: number; end: number }[] => {
  const words: { start: number; end: number }[] = [];
  for (const seg of segmenter.segment(flat)) {
    if (!isWord(seg)) continue;
    if (STOP_WORDS.has(seg.segment.toLowerCase())) continue;
    words.push({ start: seg.index, end: seg.index + seg.segment.length });
  }
  return words;
};

const truncateTokensHeadTail = (text: string, headLimit: number, tailLimit: number): string => {
  const flat = normalizeForTokenBudget(text);
  if (headLimit <= 0 || tailLimit <= 0) return flat;
  const words = significantWordSpans(flat);
  if (words.length <= headLimit + tailLimit) return flat;
  const head = flat.slice(0, words[headLimit - 1].end).trimEnd();
  const tail = flat.slice(words[words.length - tailLimit].start).trimStart();
  return `${head}\n...(middle truncated)...\n${tail}`;
};

const nextRenderableBlock = (blocks: NormalizedBlock[], index: number): NormalizedBlock | undefined => {
  for (let i = index + 1; i < blocks.length; i++) {
    if (blocks[i].kind !== "tool_result") return blocks[i];
  }
  return undefined;
};

const isSegmentClosingAssistant = (blocks: NormalizedBlock[], index: number): boolean => {
  if (blocks[index]?.kind !== "assistant") return false;
  const next = nextRenderableBlock(blocks, index);
  return !next || next.kind === "user";
};

// ── bash command compression ──

const BASH_CAP = 240;
const PIPE_TAIL_RE = /\s*\|\s*(?:head|tail|sort|wc|column|tr|cut|awk|uniq|python3|node|bun)(?:\s[^|]*)?$/;
const TRIVIAL_LINE_RE = /^(?:set\s+[-+]|cd\s+\S+$|export\s+\w+=|(?:source|\.)\s+\S+|pwd$|true$|:$|#)/;
export const HEREDOC_OPEN_RE = /(?<![\w)])<<-?\s*["']?([A-Za-z_]\w*)["']?/;
const FILEWRITER_HEREDOC_RE = /(?:^|[|&;]\s*)(?:cat|tee|dd)\b/;
const HEREDOC_BODY_CAP = 80;
const clipPreview = (text: string, cap: number): string =>
  text.length > cap ? text.slice(0, cap - 1) + "\u2026" : text;
const BODY_NOISE_RE =
  /^(?:import\s|from\s+\S+\s+import|require\(|const\s+\w+\s*=\s*require|#|\/\/|"""|'''|"use strict"|use\s+strict|<\?php)/;

export const heredocCloseIndex = (lines: string[], i: number): number => {
  const hd = lines[i].match(HEREDOC_OPEN_RE);
  if (!hd) return -1;
  const term = hd[1];
  for (let j = i + 1; j < lines.length; j++) {
    if (lines[j].trim() === term) return j;
  }
  return -1;
};

const SHELL_ON_LINE_RE = /(?:^|[\s;&|(/])(?:bash|sh|zsh|dash|ksh|ssh)(?:\s|$)/;

export const inHeredocData = (cmd: string): ((pos: number) => boolean) => {
  const lines = cmd.split("\n");
  const offsets: number[] = [];
  let at = 0;
  for (const line of lines) {
    offsets.push(at);
    at += line.length + 1;
  }
  const ranges: [number, number][] = [];
  for (let i = 0; i < lines.length; i++) {
    const close = heredocCloseIndex(lines, i);
    if (close < 0 || SHELL_ON_LINE_RE.test(lines[i])) continue;
    ranges.push([offsets[i + 1], offsets[close]]);
    i = close;
  }
  return (pos) => ranges.some(([from, to]) => pos >= from && pos < to);
};

const stripCdPrefix = (line: string): string => line.replace(/^cd\s+\S+\s*&&\s*/, "").trim();
const stripPipeTail = (line: string): string => {
  let c = line;
  for (let i = 0; i < 3; i++) {
    const stripped = c.replace(PIPE_TAIL_RE, "");
    if (stripped === c) break;
    c = stripped;
  }
  return c.trim();
};

export const compressBash = (raw: string): string => {
  const rawLines = raw.split("\n");
  const withoutHeredocBodies: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    withoutHeredocBodies.push(line);
    const close = heredocCloseIndex(rawLines, i);
    if (close === -1) continue;
    const wantPreview = !FILEWRITER_HEREDOC_RE.test(line);
    let preview = "";
    for (let j = i + 1; wantPreview && !preview && j < close; j++) {
      const t = rawLines[j].trim();
      if (t && !BODY_NOISE_RE.test(t)) preview = t;
    }
    if (preview) {
      withoutHeredocBodies[withoutHeredocBodies.length - 1] = `${line.trim()} ${clipPreview(preview, HEREDOC_BODY_CAP)}`;
    }
    i = close;
  }

  const lines = withoutHeredocBodies.map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return raw.trim();

  const meaningful = lines
    .filter((l) => !TRIVIAL_LINE_RE.test(l))
    .map((l) => stripPipeTail(stripCdPrefix(l)))
    .filter(Boolean);
  const chosen = meaningful.length ? meaningful : [stripPipeTail(stripCdPrefix(lines[0]))].filter(Boolean);

  const cmd = chosen.join("; ");
  if (cmd.length > BASH_CAP) {
    return cmd.slice(0, BASH_CAP - 3) + "...";
  }
  return cmd;
};

// ── tool summary ──

const TOOL_SUMMARY_FIELDS: Record<string, string> = {
  Read: "file_path",
  Edit: "file_path",
  Write: "file_path",
  read: "file_path",
  edit: "file_path",
  write: "file_path",
  Glob: "pattern",
  Grep: "pattern",
};

const scriptPreview = (code: string): string => {
  for (const raw of code.split("\n")) {
    const line = raw.trim();
    if (line && !BODY_NOISE_RE.test(line)) return clipPreview(line, HEREDOC_BODY_CAP);
  }
  return "";
};

const GOAL_CAP = 120;
const GOAL_RE = /^\/\/\s*@goal:\s*(\S.*)$/;

const scriptGoal = (code: string): string => {
  for (const raw of code.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (!line.startsWith("//")) break;
    const goal = line.match(GOAL_RE)?.[1].trim();
    if (goal) return clipPreview(goal, GOAL_CAP);
  }
  return "";
};

const toolLabel = (
  name: string,
  args: Record<string, unknown>,
  scriptHead = true,
  resultFiles?: string[],
): string => {
  const lower = name.toLowerCase();

  // omp native `lsp`
  if (lower === "lsp") {
    const action = typeof args.action === "string" ? args.action : "query";
    const target =
      (typeof args.file === "string" && args.file) ||
      (typeof args.symbol === "string" && args.symbol) ||
      (typeof args.query === "string" && args.query) ||
      "";
    return target ? `lsp(${action}) "${clip(target, 80)}"` : `lsp(${action})`;
  }

  // omp native `task` subagent
  if (lower === "task") {
    if (Array.isArray(args.tasks) && args.tasks.length > 0) {
      const agents = args.tasks
        .map((t) => (t && typeof t === "object" ? (t as Record<string, unknown>).agent : undefined))
        .filter((a): a is string => typeof a === "string" && a.length > 0);
      const uniqueAgents = [...new Set(agents)].slice(0, 4);
      const label = uniqueAgents.length > 0 ? uniqueAgents.join(", ") : `${args.tasks.length} items`;
      return `task x${args.tasks.length} (${label})`;
    }
    const agent = typeof args.agent === "string" ? args.agent : "task";
    const desc =
      typeof args.task === "string"
        ? clip(args.task.replace(/\s+/g, " ").trim(), 80)
        : typeof args.description === "string"
          ? clip(args.description, 80)
          : "";
    return desc ? `task(${agent}) "${desc}"` : `task(${agent})`;
  }

  // omp native `grep` / `find` / `glob` / `ast_grep`
  if (lower === "grep" || lower === "find" || lower === "glob" || lower === "ast_grep") {
    const pat = typeof args.pattern === "string" ? args.pattern : typeof args.query === "string" ? args.query : "";
    const [p] = extractPaths(args);
    if (pat && p) return `${name} "${clip(pat, 50)}" in "${p}"`;
    if (pat) return `${name} "${clip(pat, 60)}"`;
    if (p) return `${name} "${p}"`;
    return name;
  }

  // omp native `eval` / `python`
  if (lower === "eval" || lower === "python") {
    const lang = typeof args.language === "string" ? `(${args.language})` : "";
    const title = typeof args.title === "string" ? args.title.trim() : "";
    if (title) return `${name}${lang} "${clip(title, 80)}"`;
    if (scriptHead && typeof args.code === "string") {
      const head = scriptPreview(args.code);
      if (head) return `${name}${lang} "${head}"`;
    }
    if (Array.isArray(args.cells) && args.cells.length > 0) {
      const firstCell = args.cells[0] as Record<string, unknown> | undefined;
      const cellTitle = typeof firstCell?.title === "string" ? firstCell.title : "";
      const cellCode = typeof firstCell?.code === "string" ? scriptPreview(firstCell.code) : "";
      const label = cellTitle || cellCode;
      const extra = args.cells.length > 1 ? ` +${args.cells.length - 1}` : "";
      if (label) return `${name}${lang} "${clip(label, 70)}"${extra}`;
    }
    return `${name}${lang}`;
  }

  const field = TOOL_SUMMARY_FIELDS[name];
  if (field && typeof args[field] === "string") {
    return `${name} "${args[field] as string}"`;
  }
  const paths = [...extractPaths(args), ...(resultFiles ?? [])];
  const uniquePaths = [...new Set(paths)];
  const [path, ...more] = uniquePaths;
  if (path) return `${name} "${path}"${more.length ? ` +${more.length}` : ""}`;

  if (lower === "bash") {
    const raw = (args.command ?? args.description ?? "") as string;
    const cmd = compressBash(raw);
    return `${name} "${cmd}"`;
  }
  if (typeof args.query === "string") {
    return `${name} "${clip(args.query as string, 60)}"`;
  }
  if (scriptHead && typeof args.code === "string") {
    const head = scriptPreview(args.code);
    if (head) return `${name} "${head}"`;
  }
  return name;
};

const NESTED_CAP = 2 * BASH_CAP;

const nestedLabels = (nested: NestedCall[]): string => {
  const groups: { label: string; count: number }[] = [];
  for (const n of nested) {
    const label = toolLabel(n.name, n.args);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.count++;
    else groups.push({ label, count: 1 });
  }
  const shown: string[] = [];
  let used = 0;
  let hidden = 0;
  for (const [i, g] of groups.entries()) {
    const text = g.count > 1 ? `${g.label} x${g.count}` : g.label;
    if (hidden === 0 && (i === 0 || used + text.length <= NESTED_CAP)) {
      shown.push(text);
      used += text.length + 2;
    } else {
      hidden += g.count;
    }
  }
  if (hidden > 0) shown.push(`+${hidden} more`);
  return shown.join(", ");
};

const toolOneLiner = (b: Extract<NormalizedBlock, { kind: "tool_call" }>): string => {
  const calls = b.nested?.length ? nestedLabels(b.nested) : "";
  const goal = typeof b.args.code === "string" ? scriptGoal(b.args.code) : "";
  let line = `* ${toolLabel(b.name, b.args, !calls && !goal, b.resultFiles)}`;
  if (calls) line += `: ${calls}`;
  if (b.resultSummary) line += ` -> ${b.resultSummary}`;
  if (goal) line += ` | goal: ${goal}`;
  return line;
};

export interface BriefLine {
  header: string;
  lines: string[];
}

export const buildBriefSections = (blocks: NormalizedBlock[]): BriefLine[] => {
  const sections: BriefLine[] = [];
  let lastHeader = "";

  const push = (header: string, line: string) => {
    if (header === lastHeader && sections.length > 0) {
      sections[sections.length - 1].lines.push(line);
      return;
    }
    sections.push({ header, lines: [line] });
    lastHeader = header;
  };

  const pushText = (header: string, text: string, ref = "") => {
    const lines = text.split("\n");
    if (ref && lines.length > 0) {
      lines[lines.length - 1] = `${lines[lines.length - 1]}${ref}`;
    }
    for (const line of lines) push(header, line);
  };

  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    const b = blocks[blockIndex];
    switch (b.kind) {
      case "user": {
        if (isNoiseUser(b.text)) break;
        const text = truncateTokens(collapseSkillText(b.text), TRUNCATE_USER);
        if (text) {
          const ref = b.sourceIndex != null ? ` (#${b.sourceIndex})` : "";
          pushText("[user]", text, ref);
        }
        lastHeader = "[user]";
        break;
      }
      case "bash": {
        const cmd = compressBash(b.command);
        const ref = b.sourceIndex != null ? ` (#${b.sourceIndex})` : "";
        if (cmd) {
          push("[user]", `$ ${cmd}${ref}`);
        }
        lastHeader = "[user]";
        break;
      }
      case "python": {
        const preview = scriptPreview(b.code) || clipPreview(b.code.trim(), HEREDOC_BODY_CAP);
        const ref = b.sourceIndex != null ? ` (#${b.sourceIndex})` : "";
        if (preview) {
          push("[user]", `$py ${preview}${ref}`);
        }
        lastHeader = "[user]";
        break;
      }
      case "assistant": {
        let raw = b.text;
        for (let i = 0; i < 2; i++) {
          const stripped = raw.replace(SELF_TALK_PREFIX_RE, "");
          if (stripped === raw) break;
          raw = stripped;
        }
        const text = isSegmentClosingAssistant(blocks, blockIndex)
          ? truncateTokensHeadTail(raw, SEGMENT_CLOSING_ASSISTANT_HEAD_WORDS, SEGMENT_CLOSING_ASSISTANT_TAIL_WORDS)
          : truncateTokensHeadTail(raw, ASSISTANT_HEAD_WORDS, ASSISTANT_TAIL_WORDS);
        if (text) {
          const ref = b.sourceIndex != null ? ` (#${b.sourceIndex})` : "";
          pushText("[assistant]", text, ref);
        }
        break;
      }
      case "tool_call": {
        if (!b.name || b.name.trim() === "") break;
        const ref = b.sourceIndex != null ? ` (#${b.sourceIndex})` : "";
        const summary = toolOneLiner(b) + ref;
        push("[assistant]", summary);
        break;
      }
      case "tool_result":
        break;
    }
  }

  // Collapse consecutive identical tool lines (same text, different #ref)
  for (const sec of sections) {
    if (sec.header !== "[assistant]") continue;
    const out: string[] = [];
    for (const line of sec.lines) {
      if (!line.startsWith("* ")) {
        out.push(line);
        continue;
      }
      const ref = line.match(/\(#(\d+)\)$/)?.[1] ?? "";
      if (!ref) {
        out.push(line);
        continue;
      }
      const base = line.slice(0, -(ref.length + 3)).trimEnd();
      const last = out.length > 0 ? out[out.length - 1] : "";
      const m = last.match(/^(.*) \((#[\d, #]+)\) x(\d+)$/);
      if (m && m[1] === base) {
        out[out.length - 1] = `${base} (${m[2]}, #${ref}) x${parseInt(m[3], 10) + 1}`;
      } else if (last.match(/\(#\d+\)$/) && last.replace(/\s*\(#\d+\)$/, "") === base) {
        const prevRef = last.match(/\(#(\d+)\)$/)?.[1];
        out[out.length - 1] = `${base} (#${prevRef}, #${ref}) x2`;
      } else {
        out.push(line);
      }
    }
    sec.lines = out;
  }

  // Cap tool calls per [assistant] turn — keep tail
  const TOOL_CALLS_PER_TURN = 8;
  for (const sec of sections) {
    if (sec.header !== "[assistant]") continue;
    const toolIdxs = sec.lines
      .map((l, i) => (l.startsWith("* ") ? i : -1))
      .filter((i) => i >= 0);
    if (toolIdxs.length <= TOOL_CALLS_PER_TURN) continue;
    const dropCount = toolIdxs.length - TOOL_CALLS_PER_TURN;
    const dropSet = new Set(toolIdxs.slice(0, dropCount));
    const firstKeptToolIdx = toolIdxs[dropCount];
    const next: string[] = [];
    let inserted = false;
    for (let i = 0; i < sec.lines.length; i++) {
      if (dropSet.has(i)) continue;
      if (!inserted && i === firstKeptToolIdx) {
        next.push(`* (${dropCount} earlier tool-call entries omitted)`);
        inserted = true;
      }
      next.push(sec.lines[i]);
    }
    sec.lines = next;
  }

  return sections;
};

export const stringifyBrief = (sections: BriefLine[]): string => {
  const out: string[] = [];
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    if (i > 0) {
      const prev = sections[i - 1];
      const prevIsTools = prev.header === "[assistant]" && prev.lines.every((l) => l.startsWith("* "));
      const curIsTools = sec.header === "[assistant]" && sec.lines.every((l) => l.startsWith("* "));
      if (!(prevIsTools && curIsTools)) {
        out.push("");
      }
    }
    out.push(sec.header);
    for (const line of sec.lines) {
      out.push(line);
    }
  }
  return out.join("\n");
};

export const compileBrief = (blocks: NormalizedBlock[]): string =>
  stringifyBrief(buildBriefSections(blocks));
