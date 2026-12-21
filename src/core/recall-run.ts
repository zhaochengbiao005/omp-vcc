import { loadMessagesFromSession, type LoadedMessages } from "./load-messages";
import { searchEntriesDetailed, getTouchedFiles, type SearchHit } from "./search-entries";
import { formatRecallOutput, formatTouchedOutput, TOUCHED_PAGE_SIZE } from "./format-recall";
import { getActiveLineageEntryIds, type LineageSessionManagerLike } from "./lineage";
import { expandEntryFileFromLoaded, type ParsedEntryRef } from "./drill-down";
import type { RecallScope } from "./recall-scope";
import type { RecallRequest } from "./recall-request";

export const SEARCH_PAGE_SIZE = 5;
export const RANGE_PAGE_SIZE = 20;
export const RECENT_COUNT = 25;

export interface RecallView {
  scope: RecallScope;
  cwd?: string;
  load(full: boolean): LoadedMessages;
  widen(): RecallView;
  currentTurn(): Set<number>;
}

export interface OpenRecallViewOptions {
  sessionManager: LineageSessionManagerLike | undefined;
  scope: RecallScope;
  skipCustomTypes?: readonly string[];
  cwd?: string;
}

/**
 * Memory-first RecallView: reads directly from `sessionManager.getEntries()` /
 * `getBranch()` so in-memory & subagent sessions without a disk JSONL file
 * work natively, falling back to `getSessionFile()` only when in-memory
 * entries are unavailable.
 */
export const openRecallView = (opts: OpenRecallViewOptions): RecallView => {
  const { sessionManager, scope, skipCustomTypes = [], cwd } = opts;
  const lineageEntryIds = scope === "branch" ? getActiveLineageEntryIds(sessionManager) : undefined;
  const cache = new Map<boolean, LoadedMessages>();
  let wide: RecallView | undefined;
  let turn: Set<number> | undefined;

  const view: RecallView = {
    scope,
    cwd,
    load(full) {
      let loaded = cache.get(full);
      if (!loaded) {
        loaded = loadMessagesFromSession(sessionManager, full, lineageEntryIds, { skipTypes: skipCustomTypes });
        cache.set(full, loaded);
      }
      return loaded;
    },
    widen() {
      if (scope === "all") return view;
      return (wide ??= openRecallView({ sessionManager, scope: "all", skipCustomTypes, cwd }));
    },
    currentTurn() {
      return (turn ??= findCurrentTurn(sessionManager));
    },
  };
  return view;
};

const findCurrentTurn = (sessionManager: LineageSessionManagerLike | undefined): Set<number> => {
  const none = new Set<number>();
  if (!sessionManager) return none;
  let branch: readonly unknown[] = [];
  try {
    branch = sessionManager.getBranch?.() ?? [];
  } catch {
    return none;
  }
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i] as Record<string, unknown> | undefined;
    if (e?.type === "compaction" || e?.type === "reset_boundary") return none;
    const msg = e?.message as Record<string, unknown> | undefined;
    if (e?.type === "message" && msg?.role === "user") break;
  }
  const { rendered } = loadMessagesFromSession(sessionManager, false, getActiveLineageEntryIds(sessionManager));
  for (let i = rendered.length - 1; i >= 0; i--) {
    if (rendered[i].role !== "user") continue;
    return i < rendered.length - 1 ? new Set(rendered.slice(i).map((m) => m.index)) : none;
  }
  return none;
};

const OFF_PATH_NOTE =
  "Nothing on the current conversation branch; showing edited or retried branches (scope:'all').\n\n";

export const invalidExpandIndices = (requested: number[], available: Set<number>): number[] =>
  requested.filter((i) => !Number.isInteger(i) || !available.has(i));

export interface RecallPagingHints {
  outOfRange(query: string, scope: RecallScope, totalPages: number, truncated: boolean): string;
  nextPage(query: string, scope: RecallScope, page: number): string;
  aroundHit?(index: number, scope: RecallScope): string;
  skipCurrentTurn?: boolean;
}

const IGNORED_REASON: Record<RecallRequest["action"]["kind"], string> = {
  drill: "a #N:path query runs alone",
  entryRef: "a #N lookup runs alone",
  touched: "mode:'touched' runs alone",
  expand: "expand runs alone; send the rest in a separate call",
  range: "range runs alone; send the rest in a separate call",
  search: "",
  recent: "page applies to query or range results",
};

export const ignoredNote = (request: RecallRequest): string =>
  (request.dropped?.length ? `Ignored: ${request.dropped.join(", ")}.\n\n` : "") +
  (request.ignored?.length
    ? `Ignored: ${request.ignored.join(", ")} (${IGNORED_REASON[request.action.kind]}).\n\n`
    : "");

export const RECALL_OUTPUT_BYTES = 50 * 1024;

const capOutput = (text: string): string => {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= RECALL_OUTPUT_BYTES) return text;
  const { read, written } = new TextEncoder().encodeInto(text, new Uint8Array(RECALL_OUTPUT_BYTES));
  return (
    `Warning: output clipped at ${written} of ${bytes} bytes (one recall result is capped at 50 KB). ` +
    `Ask for less at once: fewer expand indices, a narrower query, or a line range for file content ('#N:path:offset:limit').\n\n` +
    `${text.slice(0, read)}\n...[clipped at 50 KB]`
  );
};

export const runRecall = (request: RecallRequest, view: RecallView, hints: RecallPagingHints): string =>
  capOutput(ignoredNote(request) + runAction(request, view, hints));

const runAction = (request: RecallRequest, view: RecallView, hints: RecallPagingHints): string => {
  const { action } = request;
  const scopeAll = view.scope === "all";

  switch (action.kind) {
    case "entryRef":
      return runEntryRef(action.ref, view);

    case "drill": {
      const t = action.target;
      const offPath = !scopeAll && !view.load(false).rendered.some((m) => m.index === t.index);
      const wideLoaded = view.widen().load(true);
      return (
        (offPath ? OFF_PATH_NOTE : "") +
        expandEntryFileFromLoaded(wideLoaded, t.index, t.pathPattern, t.full, t.offset, t.limit)
      );
    }

    case "touched":
      return runTouched(action.page, view);

    case "expand":
      return runExpand(action.indices, view);

    case "range":
      return runRange(action.range, action.page, view);

    case "search":
      return runSearch(
        action.query,
        action.page,
        view,
        hints,
        hints.skipCurrentTurn ? view.currentTurn() : undefined,
      );

    case "recent": {
      const { rendered } = view.load(false);
      return (scopeAll ? "Scope: all\n\n" : "") + formatRecallOutput(rendered.slice(-RECENT_COUNT), action.query);
    }
  }
};

export const PAIRED_RESULT_CHARS = 4000;

const toolCallIds = (msg: Record<string, unknown> | undefined): string[] => {
  if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return [];
  const ids: string[] = [];
  for (const b of msg.content) {
    if (b && typeof b === "object" && (b as Record<string, unknown>).type === "toolCall") {
      const id = (b as Record<string, unknown>).id;
      if (typeof id === "string") ids.push(id);
    }
  }
  return ids;
};

const sliceLinesWindow = (text: string, ref: ParsedEntryRef): string => {
  if (ref.full || ref.offset === undefined) return text;
  const all = text.split("\n");
  const start = Math.max(0, ref.offset);
  const limit = ref.limit ?? 30;
  const end = Math.min(start + limit, all.length);
  if (start >= all.length) return `Offset ${start} is beyond entry length (${all.length} lines).`;
  const body = all.slice(start, end).join("\n");
  return `Lines ${start + 1}-${end} (of ${all.length}):\n${body}`;
};

const runEntryRef = (ref: ParsedEntryRef, view: RecallView): string => {
  const expanded = runExpand([ref.index], view);
  if (ref.offset === undefined || ref.full) return expanded;
  return sliceLinesWindow(expanded, ref);
};

const runExpand = (indices: number[], view: RecallView): string => {
  const pools = view.scope === "all" ? [view] : [view, view.widen()];
  const lookup = (i: number) => {
    for (const v of pools) {
      const { rendered, rawMessages } = v.load(true);
      const pos = rendered.findIndex((m) => m.index === i && !m.attached);
      if (pos >= 0) return { entry: rendered[pos], raw: rawMessages[pos], v, pos };
    }
    return undefined;
  };

  const found = indices.map((i) => ({ i, hit: Number.isInteger(i) ? lookup(i) : undefined }));
  const invalid = found.filter((f) => !f.hit).map((f) => f.i);
  if (invalid.length > 0) return `Cannot expand indices outside session history: ${invalid.join(", ")}`;

  const offPath = found.filter((f) => f.hit!.v !== view).map((f) => `#${f.i}`);
  const requested = new Set(indices);
  const out: SearchHit[] = [];
  for (const { hit } of found) {
    const { entry, raw, v, pos } = hit!;
    const { rendered, rawMessages } = v.load(true);
    const under = rendered.flatMap((m, j) => (m.attached && m.index === entry.index ? [j] : []));
    out.push(...under.filter((j) => j < pos).map((j) => rendered[j]));
    out.push(entry);
    const ids = new Set(toolCallIds(raw));
    for (let j = pos + 1; j < rendered.length && ids.size > 0; j++) {
      const r = rawMessages[j];
      if (r?.role === "assistant") break;
      const callId = typeof r?.toolCallId === "string" ? r.toolCallId : undefined;
      if (r?.role !== "toolResult" || !callId || !ids.has(callId)) continue;
      ids.delete(callId);
      const res = rendered[j];
      if (requested.has(res.index)) continue;
      const summary =
        res.summary.length > PAIRED_RESULT_CHARS
          ? `${res.summary.slice(0, PAIRED_RESULT_CHARS)}\n...[result of #${entry.index} clipped at ${PAIRED_RESULT_CHARS} of ${res.summary.length} chars; expand:[${res.index}] for all of it]`
          : res.summary;
      out.push({ ...res, summary });
    }
    out.push(...under.filter((j) => j > pos).map((j) => rendered[j]));
  }

  const header = `Expanded ${indices.map((i) => `#${i}`).join(", ")}`;
  const note =
    offPath.length > 0
      ? `${offPath.join(", ")} ${offPath.length === 1 ? "is" : "are"} not on the current conversation branch (edited or retried branch).\n\n`
      : "";
  return (view.scope === "all" ? "Scope: all\n\n" : "") + note + formatRecallOutput(out, undefined, header);
};

const runRange = (range: unknown[], page: number, view: RecallView): string => {
  const [from, to] = range;
  if (
    range.length !== 2 ||
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    (from as number) < 0 ||
    (from as number) > (to as number)
  ) {
    return `Invalid range ${JSON.stringify(range)}: use range:[from, to] with two #N indices, from <= to.`;
  }
  const lo = from as number;
  let hi = to as number;
  const scopeAll = view.scope === "all";
  const { rendered } = view.load(false);
  const entries = rendered.filter((m) => m.index >= lo && m.index <= hi);

  if (entries.length === 0) {
    if (!scopeAll) {
      const wide = view.widen();
      if (wide.load(false).rendered.some((m) => m.index >= lo && m.index <= hi)) {
        return OFF_PATH_NOTE + runRange(range, page, wide);
      }
    }
    const last = rendered[rendered.length - 1];
    return `No messages #${lo}..#${hi} in session history${last ? ` (last entry is #${last.index})` : ""}.`;
  }

  const lastIndex = rendered[rendered.length - 1].index;
  const clamped = hi > lastIndex;
  if (clamped) hi = lastIndex;

  const totalPages = Math.ceil(entries.length / RANGE_PAGE_SIZE);
  const counts = `${entries.length} messages${scopeAll ? ", scope: all" : ""}${clamped ? `, #${hi} is the last entry` : ""}`;
  if (page > totalPages) {
    return `Page ${page} is outside the available range 1-${totalPages} (#${lo}..#${hi}: ${counts}). Use a page between 1 and ${totalPages}.`;
  }
  const start = (page - 1) * RANGE_PAGE_SIZE;
  const header =
    totalPages > 1
      ? `Range #${lo}..#${hi}, page ${page}/${totalPages} (${counts})`
      : `Range #${lo}..#${hi} (${counts})`;
  const footer =
    page < totalPages
      ? `\n--- Use range:[${lo}, ${hi}] page:${page + 1}${scopeAll ? " scope:'all'" : ""} for the next ${RANGE_PAGE_SIZE} ---`
      : "";
  return formatRecallOutput(entries.slice(start, start + RANGE_PAGE_SIZE), undefined, header) + footer;
};

const searchBefore = (view: RecallView, query: string, skip: Set<number> | undefined) => {
  const { rendered, rawMessages } = view.load(false);
  if (!skip?.size) return searchEntriesDetailed(rendered, rawMessages, query);
  const keep = rendered.map((m) => !skip.has(m.index));
  return searchEntriesDetailed(
    rendered.filter((_, i) => keep[i]),
    rawMessages.filter((_, i) => keep[i]),
    query,
  );
};

const runSearch = (
  query: string,
  page: number,
  view: RecallView,
  hints: RecallPagingHints,
  skip?: Set<number>,
): string => {
  const { hits, totalBeforeCap, truncated } = searchBefore(view, query, skip);
  if (hits.length === 0 && view.scope === "branch") {
    const wide = view.widen();
    if (searchBefore(wide, query, skip).hits.length > 0) {
      return OFF_PATH_NOTE + runSearch(query, page, wide, hints, skip);
    }
  }
  if (hits.length === 0 && skip?.size) {
    const inTurn = searchEntriesDetailed(view.load(false).rendered, view.load(false).rawMessages, query).hits.filter(
      (h) => skip.has(h.index),
    ).length;
    if (inTurn > 0) {
      return `No earlier matches for "${query}"; its ${inTurn} match${inTurn === 1 ? " is" : "es are"} in the current turn, which is already in your context.`;
    }
  }

  const totalPages = Math.ceil(hits.length / SEARCH_PAGE_SIZE);
  const scopeSuffix = view.scope === "all" ? " (scope: all)" : "";
  const truncationNote = truncated
    ? ` — showing ${hits.length} of ${totalBeforeCap} matches, refine your query for more precise results`
    : "";

  if (hits.length > 0 && page > totalPages) {
    return (
      `Page ${page} is outside the available range 1-${totalPages} ` +
      `(${hits.length} matches${scopeSuffix}${truncationNote}). ` +
      hints.outOfRange(query, view.scope, totalPages, truncated)
    );
  }

  const start = (page - 1) * SEARCH_PAGE_SIZE;
  const pageHits = hits.slice(start, start + SEARCH_PAGE_SIZE);
  const header =
    totalPages > 1
      ? `Page ${page}/${totalPages} (${hits.length} total matches${scopeSuffix}${truncationNote})`
      : `${hits.length} matches${scopeSuffix}${truncationNote}`;
  const around = pageHits.length > 0 && hints.aroundHit ? hints.aroundHit(pageHits[0].index, view.scope) : "";
  const footer = page < totalPages ? hints.nextPage(query, view.scope, page + 1) : "";
  return formatRecallOutput(pageHits, query, header) + around + footer;
};

const WRITES_FILE = /write|edit|patch/i;

const runTouched = (page: number | undefined, view: RecallView): string => {
  const { rendered, rawMessages } = view.load(false);
  const touched = getTouchedFiles(rawMessages, rendered);
  const text = formatTouchedOutput(touched, page, undefined, view.cwd);
  const start = (Math.max(1, page ?? 1) - 1) * TOUCHED_PAGE_SIZE;
  for (const tf of touched.slice(start, start + TOUCHED_PAGE_SIZE)) {
    const write = [...tf.entries].reverse().find((e) => e.drillable !== false && WRITES_FILE.test(e.toolName));
    if (!write) continue;
    const name = tf.path.replace(/\\/g, "/").split("/").pop();
    return `${text}\n--- File content at an entry: query:'#${write.index}:${name}' ---`;
  }
  return text;
};
