import type { FileOps } from "../types";
import { normalize } from "./normalize";
import { filterNoise } from "./filter-noise";
import { buildSections } from "./build-sections";
import { keepNewestUserMessages } from "../extract/user-messages";
import {
  formatSummary,
  capBrief,
  capItems,
  stripCapMarker,
  BRIEF_MAX_LINES,
  FILES_PER_CATEGORY,
  RECALL_NOTE,
  wrapLongLines,
} from "./format";
import { COMMAND_SEPARATOR, COMMANDS_PER_NAME } from "../extract/tracked-commands";
import { selectRankedBriefBlocks, type BriefRankingOptions } from "./rank";

export interface CompileInput {
  messages: readonly unknown[];
  previousSummary?: string;
  fileOps?: FileOps;
  sourceIndices?: Array<number | undefined>;
  trackCommands?: readonly string[];
}

export interface RankedCompileInput extends CompileInput {
  ranking?: BriefRankingOptions;
}

const HEADER_NAMES = ["Files And Changes", "Commits", "Tracked Commands", "User Messages"];

const SEPARATOR = "\n\n---\n\n";
const HEADER_LINE_RE = /^\[[A-Z][^\]\n]*\]$/;

const splitSummary = (text: string): { head: string; brief: string } => {
  if (!HEADER_LINE_RE.test(text.split("\n", 1)[0])) return { head: "", brief: text.trim() };
  const idx = text.indexOf(SEPARATOR);
  if (idx < 0) return { head: text, brief: "" };
  return { head: text.slice(0, idx), brief: text.slice(idx + SEPARATOR.length).trim() };
};

export const sectionOf = (text: string, header: string): string => {
  const lines = splitSummary(text).head.split("\n");
  const start = lines.indexOf(`[${header}]`);
  if (start < 0) return "";
  let end = start + 1;
  while (end < lines.length && lines[end].trim() !== "") end++;
  return lines.slice(start, end).join("\n").trim();
};

export const briefOf = (text: string): string => splitSummary(text).brief;

const isClean = (l: string) => l.startsWith("- ") && !l.includes("<skill") && !l.includes("</skill");
const unwrapSection = (text: string, header: string) => sectionOf(text, header).replace(/\n[ \t]+(?=\S)/g, " ");

const COMMITS_CAP = 8;
const COMMIT_HASH_RE = /^- [0-9a-f]{7,12}: /;
const bareCommit = (line: string): string => line.replace(COMMIT_HASH_RE, "- ");

const dedupCommitLines = (lines: string[]): string[] => {
  const out: string[] = [];
  for (const line of lines) {
    if (out.includes(line)) continue;
    const bare = bareCommit(line);
    if (COMMIT_HASH_RE.test(line)) {
      const hashless = out.findIndex((o) => o === bare);
      if (hashless >= 0) out[hashless] = line;
      else out.push(line);
    } else if (!out.some((o) => bareCommit(o) === bare)) {
      out.push(line);
    }
  }
  return out;
};

const mergeCategorizedLines = (
  categories: readonly string[],
  prev: string,
  fresh: string,
  splitOn: string,
  touchOnDup = false,
): Record<string, Set<string>> => {
  const merged: Record<string, Set<string>> = {};
  for (const cat of categories) merged[cat] = new Set();

  for (const text of [prev, fresh]) {
    for (const line of text.split("\n")) {
      for (const cat of categories) {
        const prefix = `- ${cat}: `;
        if (!line.startsWith(prefix)) continue;
        const rest = stripCapMarker(line.slice(prefix.length));
        for (const p of rest.split(splitOn)) {
          const trimmed = p.trim();
          if (!trimmed) continue;
          if (touchOnDup && merged[cat].has(trimmed)) merged[cat].delete(trimmed);
          merged[cat].add(trimmed);
        }
      }
    }
  }
  return merged;
};

const formatCategorizedLines = (
  header: string,
  merged: Record<string, Set<string>>,
  categories: readonly string[],
  joinWith: string,
  itemLimit: number,
): string => {
  const lines: string[] = [];
  for (const cat of categories) {
    if (merged[cat].size > 0) lines.push(`- ${cat}: ${capItems([...merged[cat]], itemLimit, joinWith)}`);
  }
  if (lines.length === 0) return "";
  return `[${header}]\n${lines.join("\n")}`;
};

const FILE_CATEGORIES = ["Modified", "Created", "Read"] as const;

const mergeFileLines = (prev: string, fresh: string): string => {
  const merged = mergeCategorizedLines(FILE_CATEGORIES, prev, fresh, ",", true);
  for (const p of merged.Modified) merged.Created.delete(p);
  return formatCategorizedLines("Files And Changes", merged, FILE_CATEGORIES, ", ", FILES_PER_CATEGORY);
};

const discoverCategoryNames = (text: string): string[] => {
  const names = new Set<string>();
  for (const line of text.split("\n")) {
    const m = line.match(/^- ([^:]+): /);
    if (m) names.add(m[1]);
  }
  return [...names];
};

const mergeTrackedCommandLines = (prev: string, fresh: string): string => {
  const categories = [...new Set([...discoverCategoryNames(prev), ...discoverCategoryNames(fresh)])];
  const merged = mergeCategorizedLines(categories, prev, fresh, COMMAND_SEPARATOR, true);
  return formatCategorizedLines("Tracked Commands", merged, categories, COMMAND_SEPARATOR, COMMANDS_PER_NAME);
};

const mergeHeaderSection = (header: string, prev: string, fresh: string): string => {
  if (!prev) return fresh;
  if (!fresh) return prev;
  if (header === "Files And Changes") return mergeFileLines(prev, fresh);
  if (header === "Tracked Commands") return mergeTrackedCommandLines(prev, fresh);

  const prevLines = prev.split("\n").filter(isClean);
  const freshLines = fresh.split("\n").filter(isClean);

  if (header === "User Messages") {
    return `[${header}]\n${keepNewestUserMessages([...prevLines, ...freshLines]).join("\n")}`;
  }

  const capped = dedupCommitLines([...prevLines, ...freshLines]).slice(-COMMITS_CAP);
  if (capped.length === 0) return "";
  return `[${header}]\n${capped.join("\n")}`;
};

const mergeBriefTranscript = (prev: string, fresh: string): string => {
  if (!prev) return fresh;
  if (!fresh) return prev;
  return prev + "\n\n" + fresh;
};

const briefLineCount = (text: string): number => (text ? text.split("\n").length : 0);

const capBriefToLineBudget = (text: string, maxLines: number): string => {
  if (!text || maxLines <= 0) return "";
  const lines = text.split("\n");
  if (lines.length <= maxLines) return text;
  const kept = lines.slice(-maxLines);
  const firstHeader = kept.findIndex((l) => /^\[.+\]/.test(l));
  const clean = firstHeader > 0 ? kept.slice(firstHeader) : kept;
  const omitted = lines.length - clean.length;
  return `...(${omitted} earlier lines omitted)\n\n${clean.join("\n")}`;
};

const mergeBriefTranscriptWithFreshBudget = (prev: string, fresh: string): string => {
  if (!prev) return fresh;
  if (!fresh) return capBrief(prev);
  const freshLines = briefLineCount(fresh);
  const remainingPrevLines = Math.max(0, BRIEF_MAX_LINES - freshLines);
  const prevTail = capBriefToLineBudget(prev, remainingPrevLines);
  return prevTail ? `${prevTail}\n\n${fresh}` : fresh;
};

const mergePrevious = (prev: string, fresh: string, options: { preserveFreshBrief?: boolean } = {}): string => {
  const headers = HEADER_NAMES.map((header) =>
    mergeHeaderSection(header, unwrapSection(prev, header), unwrapSection(fresh, header)),
  ).filter(Boolean);

  const prevBrief = briefOf(prev);
  const freshBrief = briefOf(fresh);
  const mergedBrief = options.preserveFreshBrief
    ? mergeBriefTranscriptWithFreshBudget(prevBrief, freshBrief)
    : mergeBriefTranscript(prevBrief, freshBrief);

  const parts: string[] = [];
  if (headers.length > 0) parts.push(headers.join("\n\n"));
  if (mergedBrief) parts.push(options.preserveFreshBrief ? mergedBrief : capBrief(mergedBrief));

  return parts.join(SEPARATOR);
};

interface CompileWithBriefBlocksOptions {
  briefBlocksFor?: (blocks: ReturnType<typeof normalize>) => ReturnType<typeof normalize>;
  capFreshBrief?: boolean;
  preserveFreshBriefOnMerge?: boolean;
}

const RECALL_NOTE_RE = new RegExp(
  "\\n*(?:---\\n+)?" +
    RECALL_NOTE.split(/\s+/)
      .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s+") +
    "\\n*",
  "g",
);

const stripRecallNote = (text: string): string => text.replace(RECALL_NOTE_RE, "\n\n").trimEnd();

const compileWithBriefBlocks = (input: CompileInput, options: CompileWithBriefBlocksOptions = {}): string => {
  const blocks = filterNoise(normalize(input.messages, input.sourceIndices));
  const briefBlocks = options.briefBlocksFor?.(blocks);
  const prev = input.previousSummary ? stripRecallNote(input.previousSummary) : undefined;
  const data = buildSections({
    blocks,
    briefBlocks,
    fileOps: input.fileOps,
    trackCommands: input.trackCommands,
  });
  const fresh = formatSummary(data, { capBriefTranscript: options.capFreshBrief ?? true });
  const merged = prev ? mergePrevious(prev, fresh, { preserveFreshBrief: options.preserveFreshBriefOnMerge }) : fresh;
  if (!merged) return "";
  return wrapLongLines(merged + SEPARATOR + RECALL_NOTE);
};

export const compile = (input: CompileInput): string => compileWithBriefBlocks(input);

export const compileRanked = (input: RankedCompileInput): string =>
  compileWithBriefBlocks(input, {
    briefBlocksFor: (blocks) =>
      selectRankedBriefBlocks(blocks, {
        ...input.ranking,
        fileOps: input.ranking?.fileOps ?? input.fileOps,
      }),
    capFreshBrief: false,
    preserveFreshBriefOnMerge: true,
  });
