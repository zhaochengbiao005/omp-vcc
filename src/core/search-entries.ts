import type { RenderedEntry } from "./render-entries";
import { textOf, isContentBearing, extractToolCallText, extractToolCallArgsText, clip } from "./content";
import { extractPaths } from "./tool-args";
import { extractResultFiles, toolCallsOf } from "./nested-calls";

export interface SearchHit extends RenderedEntry {
  snippet?: string;
  matchCount?: number;
}

export interface SearchResult {
  hits: SearchHit[];
  totalBeforeCap: number;
  truncated: boolean;
}

export interface FileTouch {
  index: number;
  toolName: string;
  drillable?: false;
}

export interface TouchedFile {
  path: string;
  entries: FileTouch[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const quantifierAt = (p: string, i: number): { len: number; unbounded: boolean } => {
  const c = p[i];
  if (c === "+" || c === "*") return { len: 1, unbounded: true };
  if (c === "{") {
    const end = p.indexOf("}", i);
    const body = end === -1 ? "" : p.slice(i + 1, end);
    if (/^\d+(,\d*)?$/.test(body)) return { len: end - i + 1, unbounded: body.endsWith(",") };
  }
  return { len: 0, unbounded: false };
};

const hasNestedQuantifier = (pattern: string): boolean => {
  const groups: boolean[] = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") {
      inClass = true;
      continue;
    }
    if (c === "(") {
      groups.push(false);
      continue;
    }
    if (c === ")") {
      const inner = groups.pop() ?? false;
      const q = quantifierAt(pattern, i + 1);
      if (inner && q.unbounded) return true;
      if (groups.length) groups[groups.length - 1] ||= inner || q.unbounded;
      i += q.len;
      continue;
    }
    const q = quantifierAt(pattern, i);
    if (q.unbounded && groups.length) {
      groups[groups.length - 1] = true;
      i += q.len - 1;
    }
  }
  return false;
};

const safeRegex = (pattern: string): RegExp => {
  if (hasNestedQuantifier(pattern)) return new RegExp(escapeRegex(pattern), "i");
  try {
    return new RegExp(pattern, "i");
  } catch {
    return new RegExp(escapeRegex(pattern), "i");
  }
};

const SEARCH_BUDGET_MS = 3000;

const startBudget = (): (() => void) => {
  const deadline = Date.now() + SEARCH_BUDGET_MS;
  return () => {
    if (Date.now() > deadline) {
      throw new Error(
        `Search aborted: query exceeded ${SEARCH_BUDGET_MS}ms. Use fewer or more specific words; ` +
          "for a regex, avoid nested quantifiers such as (a+)+.",
      );
    }
  };
};

const looksLikeRegex = (query: string): boolean => /[|*+?{}()[\]\\^$.]/.test(query);

const snippetRegex = (terms: string[]): RegExp => {
  const alts = terms.map((t) => safeRegex(t).source);
  return new RegExp(alts.join("|"), "i");
};

const STOPWORDS = new Set([
  "the", "a", "an", "is", "are", "was", "were", "be", "been", "being",
  "have", "has", "had", "do", "does", "did", "will", "would", "could",
  "should", "may", "might", "can", "shall", "of", "in", "to", "for",
  "with", "on", "at", "from", "by", "as", "into", "through", "during",
  "before", "after", "above", "below", "between", "out", "off", "over",
  "under", "again", "further", "then", "once", "here", "there", "when",
  "where", "why", "how", "all", "both", "each", "few", "more", "most",
  "other", "some", "such", "no", "nor", "not", "only", "own", "same",
  "so", "than", "too", "very", "just", "about", "it", "its", "that",
  "this", "what", "which", "who", "whom", "these", "those",
]);

const PAIRED_CHARS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u30FC\\p{Script=Hangul}";
const WORD_CHARS = "\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}";
const NO_SPACE_RUN = new RegExp(`[${PAIRED_CHARS}]+|[${WORD_CHARS}]+`, "gu");
const HAS_NO_SPACE = new RegExp(`[${PAIRED_CHARS}${WORD_CHARS}]`, "u");
const WORD_RUN_START = new RegExp(`^[${WORD_CHARS}]`, "u");

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

const charPairs = (run: string): string[] => {
  const chars = Array.from(run);
  if (chars.length <= 2) return [run];
  return chars.slice(0, -1).map((c, i) => c + chars[i + 1]);
};

const tokenPieces = (token: string): string[] => {
  const pieces: string[] = [];
  let last = 0;
  for (const m of token.matchAll(NO_SPACE_RUN)) {
    if (m.index > last) pieces.push(token.slice(last, m.index));
    const run = m[0];
    if (WORD_RUN_START.test(run)) {
      for (const seg of wordSegmenter.segment(run)) {
        if (/[\p{L}\p{N}]/u.test(seg.segment)) pieces.push(seg.segment);
      }
    } else {
      pieces.push(...charPairs(run));
    }
    last = m.index + run.length;
  }
  if (last < token.length) pieces.push(token.slice(last));
  return pieces;
};

const queryTerms = (query: string): string[] => {
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const token of query.split(/\s+/)) {
    terms.push(token);
    seen.add(token);
    if (!HAS_NO_SPACE.test(token)) continue;
    for (const piece of tokenPieces(token)) {
      if (seen.has(piece)) continue;
      seen.add(piece);
      terms.push(piece);
    }
  }
  return terms;
};

const filterStopwords = (terms: string[]): string[] => {
  const meaningful = terms.filter((t) => !STOPWORDS.has(t.toLowerCase()) && t.length > 1);
  return meaningful.length > 0 ? meaningful : terms;
};

const BM25_K = 1.2;
const BM25_B = 0.75;

interface Term {
  term: string;
  re: RegExp;
  global: RegExp;
}

const compileTerms = (terms: string[]): Term[] =>
  terms.map((term) => {
    const re = safeRegex(term);
    return { term, re, global: new RegExp(re.source, "gi") };
  });

const termFreq = (text: string, t: Term): number => {
  const matches = text.match(t.global);
  return matches ? matches.length : 0;
};

const wordCount = (doc: string): number => doc.split(/\s+/).length;

const BASE64_RUN = /[A-Za-z0-9+/=]{1000,}/g;

const looksEncoded = (run: string): boolean => {
  let digits = 0;
  let upper = 0;
  let lower = 0;
  for (let i = 0; i < run.length; i++) {
    const c = run.charCodeAt(i);
    if (c >= 48 && c <= 57) digits++;
    else if (c >= 65 && c <= 90) upper++;
    else if (c >= 97 && c <= 122) lower++;
  }
  return digits >= run.length * 0.05 && upper >= run.length * 0.15 && lower >= run.length * 0.15;
};

const searchableText = (msg: unknown, e: RenderedEntry): string =>
  (msg ? fullText(msg) : e.summary).replace(BASE64_RUN, (run) => (looksEncoded(run) ? "…" : run));

interface BM25Context {
  n: number;
  avgDl: number;
  df: Map<string, number>;
  matched: Term[][];
}

const buildBM25Context = (
  docs: string[],
  docLens: number[],
  inStats: boolean[],
  terms: Term[],
  checkBudget: () => void,
): BM25Context => {
  const df = new Map<string, number>();
  const matched: Term[][] = [];
  let n = 0;
  let totalLen = 0;

  for (let i = 0; i < docs.length; i++) {
    checkBudget();
    if (inStats[i]) {
      n++;
      totalLen += docLens[i];
    }
    const here: Term[] = [];
    for (const t of terms) {
      if (t.re.test(docs[i])) {
        if (inStats[i]) df.set(t.term, (df.get(t.term) ?? 0) + 1);
        here.push(t);
      }
    }
    matched.push(here);
  }

  return { n, avgDl: totalLen / Math.max(n, 1), df, matched };
};

const bm25Score = (doc: string, dl: number, terms: Term[], ctx: BM25Context): number => {
  let score = 0;
  for (const t of terms) {
    const tf = termFreq(doc, t);
    if (tf === 0) continue;
    const docFreq = ctx.df.get(t.term) ?? 0;
    const idf = Math.log((ctx.n - docFreq + 0.5) / (docFreq + 0.5) + 1);
    const tfNorm = (tf * (BM25_K + 1)) / (tf + BM25_K * (1 - BM25_B + (BM25_B * dl) / ctx.avgDl));
    score += idf * tfNorm;
  }
  return score;
};

const SNIPPET_LINE_CHARS = 300;

const clipLine = (line: string, at: number): string => {
  if (line.length <= SNIPPET_LINE_CHARS) return line;
  const start = Math.max(0, Math.min(at - SNIPPET_LINE_CHARS / 2, line.length - SNIPPET_LINE_CHARS));
  const end = start + SNIPPET_LINE_CHARS;
  return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
};

const lineSnippet = (text: string, regex: RegExp, contextLines = 2): string | undefined => {
  const lines = text.split("\n");
  let matchIdx = -1;
  let matchAt = 0;
  for (let i = 0; i < lines.length; i++) {
    const at = lines[i].search(regex);
    if (at >= 0) {
      matchIdx = i;
      matchAt = at;
      break;
    }
  }
  if (matchIdx === -1) return undefined;

  const start = Math.max(0, matchIdx - contextLines);
  const end = Math.min(lines.length, matchIdx + contextLines + 1);
  const slice = lines.slice(start, end).map((line, i) => clipLine(line, start + i === matchIdx ? matchAt : 0));

  const parts: string[] = [];
  if (start > 0) parts.push(`...(${start} lines above)`);
  parts.push(...slice);
  if (end < lines.length) parts.push(`...(${lines.length - end} lines below)`);
  return parts.join("\n");
};

const TOOL_ARGS_BUDGET = 2000;
const SELF_TOOL_NAMES = new Set(["vcc_recall", "vcc_stats"]);

const toolCallArgsText = (content: unknown): string => {
  if (!Array.isArray(content)) return "";
  const raw = content
    .filter((part): part is Record<string, unknown> => isRecord(part) && part.type === "toolCall")
    .filter((part) => !SELF_TOOL_NAMES.has(typeof part.name === "string" ? part.name.toLowerCase() : ""))
    .map((part) => {
      const args = isRecord(part.arguments) ? part.arguments : isRecord(part.input) ? part.input : {};
      return extractToolCallArgsText(args);
    })
    .filter(Boolean)
    .join("\n");
  return clip(raw, TOOL_ARGS_BUDGET);
};

const fullText = (msg: unknown): string => {
  if (!isRecord(msg)) return "";
  const role = msg.role;
  if (role === "bashExecution") {
    return `${typeof msg.command === "string" ? msg.command : ""} ${typeof msg.output === "string" ? msg.output : ""}`;
  }
  if (role === "pythonExecution") {
    return `${typeof msg.code === "string" ? msg.code : ""} ${typeof msg.output === "string" ? msg.output : ""}`;
  }
  if (role === "branchSummary" || role === "compactionSummary") {
    return typeof msg.summary === "string" ? msg.summary : "";
  }
  if (role === "fileMention" && Array.isArray(msg.files)) {
    return msg.files
      .map((f) => (isRecord(f) ? `${f.path ?? ""} ${f.content ?? ""}` : ""))
      .join("\n");
  }
  if (role === "toolResult") {
    const toolName = typeof msg.toolName === "string" ? msg.toolName.toLowerCase() : "";
    if (SELF_TOOL_NAMES.has(toolName)) return "";
  }
  const text = textOf(msg.content);
  const argsText = toolCallArgsText(msg.content);
  return argsText ? `${text}\n${argsText}` : text;
};

const FILE_TOUCH_TOOLS = new Set([
  "read",
  "read_file",
  "view",
  "edit",
  "write",
  "edit_file",
  "write_file",
  "multiedit",
  "quick_edit",
  "target_edit",
  "apply_patch",
  "ast_edit",
  "lsp",
  "grep",
  "find",
  "glob",
  "ast_grep",
  "python",
  "eval",
]);

export function getFileIndicators(
  msg: unknown,
): { toolName: string; path: string; lineCount: number; drillable: boolean }[] {
  const indicators: { toolName: string; path: string; lineCount: number; drillable: boolean }[] = [];
  for (const part of toolCallsOf(msg)) {
    const args = part.arguments;
    const lower = part.name.toLowerCase();
    const drillable = isContentBearing(args);
    const hasMultiPaths = typeof args.code === "string" && Array.isArray(args.paths);
    const isTrackedFileTool = FILE_TOUCH_TOOLS.has(lower);
    if (!drillable && !hasMultiPaths && !isTrackedFileTool) continue;
    const paths = extractPaths(args).filter((p) => p !== "." && p !== "./" && p !== "/");
    if (paths.length === 0) continue;
    const totalText = extractToolCallText(args);
    const nonEmpty = totalText.split("\n").filter((l) => l.trim().length > 0);
    for (const path of paths) {
      indicators.push({
        toolName: part.name || "",
        path,
        lineCount: nonEmpty.length,
        drillable,
      });
    }
  }
  // Also surface files recorded in omp `ast_edit` toolResult details
  if (isRecord(msg) && msg.role === "toolResult") {
    const toolName = typeof msg.toolName === "string" ? msg.toolName : "";
    for (const p of extractResultFiles(msg)) {
      if (!indicators.some((ind) => ind.path === p)) {
        indicators.push({ toolName, path: p, lineCount: 0, drillable: false });
      }
    }
  }
  return indicators;
}

export function getTouchedFiles(
  messages: readonly unknown[],
  rendered: RenderedEntry[],
): TouchedFile[] {
  const map = new Map<string, TouchedFile>();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const indicators = getFileIndicators(msg);
    for (const fm of indicators) {
      const index = rendered[i]?.index ?? i;
      if (!map.has(fm.path)) {
        map.set(fm.path, { path: fm.path, entries: [] });
      }
      map.get(fm.path)!.entries.push({
        index,
        toolName: fm.toolName,
        ...(!fm.drillable && { drillable: false as const }),
      });
    }
  }
  return Array.from(map.values());
}

const BM25_RELATIVE_FLOOR = 0.2;
const SEARCH_RESULT_CAP = 50;

export interface SearchTuning {
  relativeFloor?: number;
  cap?: number;
}

const applyRelativeFloor = (
  scored: Array<{ hit: SearchHit; score: number }>,
  floor: number,
): Array<{ hit: SearchHit; score: number }> => {
  if (scored.length === 0) return scored;
  const topScore = scored[0].score;
  if (topScore <= 0) return scored;
  return scored.filter((s) => s.score >= topScore * floor);
};

const capHits = (hits: SearchHit[], cap: number): SearchResult => {
  const totalBeforeCap = hits.length;
  const capped = totalBeforeCap > cap ? hits.slice(0, cap) : hits;
  return { hits: capped, totalBeforeCap, truncated: capped.length < totalBeforeCap };
};

export const searchEntriesDetailed = (
  entries: RenderedEntry[],
  messages: readonly unknown[],
  query?: string,
  tuning?: SearchTuning,
): SearchResult => {
  if (!query?.trim()) return { hits: entries, totalBeforeCap: entries.length, truncated: false };

  const relativeFloor = tuning?.relativeFloor ?? BM25_RELATIVE_FLOOR;
  const cap = tuning?.cap ?? SEARCH_RESULT_CAP;
  const rawQuery = query.trim();
  const checkBudget = startBudget();

  if (looksLikeRegex(rawQuery)) {
    const regex = safeRegex(rawQuery);
    const hits: SearchHit[] = [];
    for (let i = 0; i < entries.length; i++) {
      checkBudget();
      const e = entries[i];
      const msg = messages[i];
      const text = searchableText(msg, e);
      const filePart = e.files?.join(" ") ?? "";
      const hay = `${e.role} ${text} ${filePart}`;
      if (regex.test(hay)) {
        const snip = lineSnippet(text, regex);
        hits.push({ ...e, snippet: snip, matchCount: 1 });
      }
    }
    if (hits.length > 0) return capHits(hits, cap);
  }

  const rawTerms = queryTerms(rawQuery);
  const terms = filterStopwords(rawTerms);
  const snipRe = snippetRegex(terms);

  const docs: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const msg = messages[i];
    const text = searchableText(msg, e);
    const filePart = e.files?.join(" ") ?? "";
    docs.push(`${e.role} ${text} ${filePart}`);
  }

  const compiled = compileTerms(terms);
  const docLens = docs.map(wordCount);
  const ctx = buildBM25Context(
    docs,
    docLens,
    entries.map((e) => !e.attached),
    compiled,
    checkBudget,
  );

  const scored: Array<{ hit: SearchHit; score: number }> = [];
  for (let i = 0; i < entries.length; i++) {
    checkBudget();
    const e = entries[i];
    const hay = docs[i];
    const here = ctx.matched[i];
    const mc = here.length;
    if (mc === 0) continue;
    const score = bm25Score(hay, docLens[i], here, ctx);
    const text = searchableText(messages[i], e);
    const snip = lineSnippet(text, snipRe);
    scored.push({
      hit: { ...e, snippet: snip, matchCount: mc },
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  const effectiveTermCount = new Set(terms.map((t) => t.toLowerCase())).size;
  const floored = effectiveTermCount >= 2 ? applyRelativeFloor(scored, relativeFloor) : scored;
  return capHits(
    floored.map((s) => s.hit),
    cap,
  );
};

export const searchEntries = (
  entries: RenderedEntry[],
  messages: readonly unknown[],
  query?: string,
): SearchHit[] => searchEntriesDetailed(entries, messages, query).hits;
