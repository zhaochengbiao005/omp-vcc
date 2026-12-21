import { parseDrillDown, parseEntryRef, type ParsedDrillDown, type ParsedEntryRef } from "./drill-down";
import {
  normalizeRecallMode,
  normalizeRecallScope,
  parseRecallMode,
  parseRecallScope,
  type RecallScope,
} from "./recall-scope";

export type DrillTarget = ParsedDrillDown;

export type RecallAction =
  | { kind: "drill"; target: DrillTarget }
  | { kind: "entryRef"; ref: ParsedEntryRef }
  | { kind: "touched"; page?: number }
  | { kind: "expand"; indices: number[] }
  | { kind: "range"; range: unknown[]; page: number }
  | { kind: "search"; query: string; page: number }
  | { kind: "recent"; query?: string };

export interface RecallRequest {
  scope: RecallScope;
  action: RecallAction;
  ignored?: string[];
  dropped?: string[];
}

export interface RecallToolParams {
  query?: string;
  expand?: number[];
  range?: unknown[];
  page?: number;
  scope?: string;
  mode?: string;
}

export const DROPPED_KEY = "_vccDropped";

const KNOWN_PARAMS = new Set(["query", "range", "expand", "page", "scope", "mode"]);
const VALID_SCOPES = new Set(["branch", "lineage", "active", "all"]);

const toIndex = (v: unknown): number | undefined => {
  if (typeof v === "number") return Number.isInteger(v) ? v : undefined;
  if (typeof v === "string") {
    const m = v.trim().match(/^#?(\d+)$/);
    return m ? Number(m[1]) : undefined;
  }
  return undefined;
};

const indexList = (s: string): number[] | undefined => {
  const t = s.trim().replace(/^\[|\]$/g, "");
  if (!/^\s*#?\d+(\s*[,\s]\s*#?\d+)*\s*$/.test(t)) return undefined;
  return (t.match(/\d+/g) ?? []).map(Number);
};

export const normalizeToolParams = (raw: unknown): Record<string, unknown> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const p: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  const dropped: string[] = [];
  const drop = (key: string, why: string) => {
    dropped.push(`${key} ${JSON.stringify(p[key])} (${why})`);
    delete p[key];
  };

  for (const key of Object.keys(p)) {
    if (!KNOWN_PARAMS.has(key) && key !== DROPPED_KEY) drop(key, "not a vcc_recall param");
  }

  if (p.page !== undefined) {
    const n = toIndex(p.page);
    if (n !== undefined && n >= 1) p.page = n;
    else drop("page", "not a page number");
  }

  if (p.expand !== undefined) {
    const list = Array.isArray(p.expand)
      ? p.expand.map(toIndex)
      : typeof p.expand === "string"
        ? indexList(p.expand)
        : [toIndex(p.expand)];
    if (list && list.every((n) => n !== undefined)) p.expand = list;
    else drop("expand", "not #N indices");
  }

  if (p.range !== undefined) {
    let pair: (number | undefined)[] | undefined;
    if (Array.isArray(p.range)) pair = p.range.map(toIndex);
    else if (typeof p.range === "string") {
      const m = p.range.trim().match(/^\[?\s*#?(\d+)\s*(?:(?:-|\.\.|,|to)\s*#?(\d+)\s*)?\]?$/i);
      pair = m ? [Number(m[1]), Number(m[2] ?? m[1])] : undefined;
    } else pair = [toIndex(p.range)];
    if (pair?.length === 1) pair = [pair[0], pair[0]];
    if (pair && pair.length === 2 && pair.every((n) => n !== undefined)) {
      const [a, b] = pair as number[];
      p.range = a <= b ? [a, b] : [b, a];
    } else drop("range", "not [from, to]");
  }

  for (const key of ["scope", "mode"] as const) {
    if (typeof p[key] === "string") p[key] = (p[key] as string).trim().toLowerCase();
  }
  if (typeof p.mode === "string" && VALID_SCOPES.has(p.mode) && p.scope === undefined) {
    p.scope = p.mode;
    delete p.mode;
  }
  if (p.scope !== undefined) {
    if (typeof p.scope === "string" && VALID_SCOPES.has(p.scope)) {
      p.scope = normalizeRecallScope(p.scope);
    } else {
      drop("scope", "use 'branch' or 'all'");
    }
  }
  if (p.mode !== undefined && p.mode !== "hybrid" && p.mode !== "touched") {
    drop("mode", "use 'hybrid' or 'touched'");
  }
  if (p.query !== undefined && typeof p.query !== "string") drop("query", "not text");

  if (dropped.length > 0) p[DROPPED_KEY] = dropped;
  return p;
};

export const parseToolRequest = (params: RecallToolParams): RecallRequest => {
  const scope = normalizeRecallScope(params.scope);
  const q = params.query?.trim();
  const indices = [...new Set(params.expand ?? [])];
  const hasRange = Array.isArray(params.range) && params.range.length > 0;
  const set = {
    query: Boolean(q),
    expand: indices.length > 0,
    range: hasRange,
    page: (params.page ?? 1) > 1,
    touched: normalizeRecallMode(params.mode) === "touched",
  };
  const droppedRaw = (params as Record<string, unknown>)[DROPPED_KEY];
  const dropped = Array.isArray(droppedRaw) && droppedRaw.length > 0 ? droppedRaw.map(String) : undefined;
  const req = (action: RecallAction, uses: (keyof typeof set)[]): RecallRequest => {
    const ignored = (Object.keys(set) as (keyof typeof set)[])
      .filter((k) => set[k] && !uses.includes(k))
      .map((k) => (k === "touched" ? "mode" : k));
    const base: RecallRequest = dropped ? { scope, action, dropped } : { scope, action };
    return ignored.length > 0 ? { ...base, ignored } : base;
  };

  if (q) {
    const entryRef = parseEntryRef(q);
    if (entryRef) return req({ kind: "entryRef", ref: entryRef }, ["query"]);
    const target = parseDrillDown(q);
    if (target) return req({ kind: "drill", target }, ["query"]);
  }
  if (set.touched) return req({ kind: "touched", page: params.page }, ["touched", "page"]);
  if (set.expand) return req({ kind: "expand", indices }, ["expand"]);
  if (hasRange) return req({ kind: "range", range: params.range!, page: Math.max(1, params.page ?? 1) }, ["range", "page"]);
  if (q) return req({ kind: "search", query: params.query!, page: Math.max(1, params.page ?? 1) }, ["query", "page"]);
  return req({ kind: "recent", query: params.query }, []);
};

export const parseCommandRequest = (args: string): RecallRequest => {
  const scoped = parseRecallScope(args.trim());
  const moded = parseRecallMode(scoped.text);
  const pageMatch = moded.text.match(/\bpage:(\d+)\b/i);
  const page = pageMatch ? Math.max(1, parseInt(pageMatch[1], 10)) : 1;
  const query = moded.text.replace(/\bpage:\d+\b/gi, "").replace(/\s+/g, " ").trim();

  if (moded.mode === "touched") {
    return { scope: scoped.scope, action: { kind: "touched", page } };
  }
  if (!query) return { scope: scoped.scope, action: { kind: "recent" } };

  const entryRef = parseEntryRef(query);
  if (entryRef) return { scope: scoped.scope, action: { kind: "entryRef", ref: entryRef } };
  const target = parseDrillDown(query);
  if (target) return { scope: scoped.scope, action: { kind: "drill", target } };

  return { scope: scoped.scope, action: { kind: "search", query, page } };
};
