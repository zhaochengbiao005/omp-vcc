/**
 * Session-global message indices — the single definition of the `#N` index space.
 *
 * Counts every `type === "message"` entry in session order (matching JSONL order),
 * across compaction windows and abandoned branches. Extension messages
 * (`type === "custom_message"`) are NOT counted so `#N` indices stay stable;
 * they attach via their `parentId` chain to the nearest preceding shown counted
 * entry (or to the first shown entry after them if none precedes).
 */
import { forEachJsonlLine } from "./jsonl";

/** Entries counted by the global `#N` index: persisted message entries. */
export const isCountedMessageEntry = (entry: unknown): entry is {
  type: "message";
  id?: string;
  parentId?: string | null;
  message: { role?: string; [key: string]: unknown };
} => {
  if (!entry || typeof entry !== "object") return false;
  const e = entry as Record<string, unknown>;
  return e.type === "message" && e.message != null && typeof e.message === "object";
};

/**
 * A counted message recall never shows: `role: "system"` entries and
 * context-excluded executions/messages (`!!` bash, `$$` python, or excluded
 * custom notes) that Pi/omp never send to the model. They keep their `#N`
 * index slot, but nothing is reached through them.
 */
export const isHiddenFromRecall = (message: unknown): boolean => {
  if (!message || typeof message !== "object") return false;
  const value = message as Record<string, unknown>;
  if (value.role === "system") return true;
  if (
    (value.role === "bashExecution" ||
      value.role === "pythonExecution" ||
      value.role === "custom" ||
      value.role === "hookMessage") &&
    Boolean(value.excludeFromContext)
  ) {
    return true;
  }
  return false;
};

/** `customType` of the messages posted by `/vcc-recall`, `/vcc-stats`, `/vcc-config`. */
export const RECALL_COMMAND_TYPE = "vcc-recall";
export const STATS_COMMAND_TYPE = "vcc-stats";
export const CONFIG_COMMAND_TYPE = "vcc-config";

const INTERNAL_VCC_CUSTOM_TYPES = new Set([RECALL_COMMAND_TYPE, STATS_COMMAND_TYPE, CONFIG_COMMAND_TYPE]);

export const isExtensionMessageEntry = (
  entry: unknown,
  skipCustomTypes: readonly string[] = [],
): entry is {
  type: "custom_message";
  id?: string;
  parentId?: string | null;
  customType?: string;
  content?: unknown;
  excludeFromContext?: boolean;
} => {
  if (!entry || typeof entry !== "object") return false;
  const e = entry as Record<string, unknown>;
  if (e.type !== "custom_message") return false;
  if (e.excludeFromContext === true) return false;
  const customType = typeof e.customType === "string" ? e.customType : "";
  if (INTERNAL_VCC_CUSTOM_TYPES.has(customType)) return false;
  if (skipCustomTypes.includes(customType)) return false;
  return true;
};

export interface EntryPlace {
  /** Own `#N` when this is a counted message entry. */
  index?: number;
  /** For an uncounted entry: `#N` of the nearest shown counted entry on its parentId chain. */
  after?: number;
  /** On a shown counted entry: ids of earlier unanchored extension messages attaching here. */
  before?: string[];
}

export const createGlobalIndexBuilder = (skipCustomTypes: readonly string[] = []) => {
  const byId = new Map<string, number>();
  const ambiguous = new Set<string>();
  const shownAt = new Map<string, number>();
  const seen = new Set<string>();
  const waiting = new Map<string, string[]>();
  const placed = new Set<string>();
  let messageIndex = 0;

  const usableId = (entry: unknown): string | undefined => {
    if (!entry || typeof entry !== "object") return undefined;
    const id = (entry as Record<string, unknown>).id;
    return typeof id === "string" && id.length > 0 ? id : undefined;
  };

  const setRef = (id: string, index: number) => {
    if (byId.has(id) || ambiguous.has(id)) {
      byId.delete(id);
      ambiguous.add(id);
    } else {
      byId.set(id, index);
    }
  };

  const setShownAt = (id: string | undefined, index: number | undefined) => {
    if (!id) return;
    if (seen.has(id)) {
      shownAt.delete(id);
      return;
    }
    seen.add(id);
    if (index !== undefined) shownAt.set(id, index);
  };

  const wait = (id: string | undefined, repeated: boolean, ids: string[]) => {
    if (!id) return;
    if (repeated) waiting.delete(id);
    else if (ids.length > 0) waiting.set(id, ids);
  };

  return {
    add(entry: unknown): EntryPlace {
      const id = usableId(entry);
      const rawParent = entry && typeof entry === "object" ? (entry as Record<string, unknown>).parentId : undefined;
      const parentId = typeof rawParent === "string" ? rawParent : undefined;
      const parentAt = parentId === undefined ? undefined : shownAt.get(parentId);
      const carried = (parentId === undefined ? undefined : waiting.get(parentId)) ?? [];
      const repeated = id !== undefined && seen.has(id);

      if (!isCountedMessageEntry(entry)) {
        setShownAt(id, parentAt);
        const own = id && isExtensionMessageEntry(entry, skipCustomTypes) ? id : undefined;
        if (parentAt !== undefined) {
          if (own) setRef(own, parentAt);
          return { after: parentAt };
        }
        if (own && repeated) {
          byId.delete(own);
          ambiguous.add(own);
        }
        wait(id, repeated, own ? [...carried, own] : carried);
        return {};
      }

      const index = messageIndex++;
      if (id) setRef(id, index);

      // System entries occupy a #N slot for stability, but recall never shows them.
      if (isHiddenFromRecall(entry.message)) {
        setShownAt(id, parentAt);
        if (parentAt === undefined) wait(id, repeated, carried);
        return { index };
      }

      setShownAt(id, index);
      const before = carried.filter((x) => !placed.has(x) && !ambiguous.has(x));
      for (const x of before) {
        placed.add(x);
        setRef(x, index);
      }
      return before.length > 0 ? { index, before } : { index };
    },
    map: () => byId,
  };
};

export const buildGlobalIndexById = (
  entries: readonly unknown[],
  skipCustomTypes: readonly string[] = [],
): Map<string, number> => {
  const b = createGlobalIndexBuilder(skipCustomTypes);
  for (const entry of entries) b.add(entry);
  return b.map();
};

export const loadGlobalIndexById = (
  sessionFile: string,
  skipCustomTypes: readonly string[] = [],
): Map<string, number> | undefined => {
  const b = createGlobalIndexBuilder(skipCustomTypes);
  let ok: boolean;
  try {
    ok = forEachJsonlLine(sessionFile, (line) => {
      if (line.length === 0) return;
      try {
        b.add(JSON.parse(line.toString("utf8")));
      } catch {
        // Malformed lines are skipped.
      }
    });
  } catch {
    return undefined;
  }
  return ok ? b.map() : undefined;
};

export interface IndexSessionManagerLike {
  getEntries?: () => readonly unknown[];
  getBranch?: () => readonly unknown[];
  getSessionFile?: () => string | undefined;
}

/** Prefer in-memory session entries (works without disk JSONL); fall back to file only if needed. */
export const getSessionGlobalIndexById = (
  sessionManager: IndexSessionManagerLike | undefined,
  skipCustomTypes: readonly string[] = [],
): Map<string, number> | undefined => {
  try {
    const entries = sessionManager?.getEntries?.();
    if (Array.isArray(entries) && entries.length > 0) {
      return buildGlobalIndexById(entries, skipCustomTypes);
    }
  } catch {}
  try {
    const branch = sessionManager?.getBranch?.();
    if (Array.isArray(branch) && branch.length > 0) {
      return buildGlobalIndexById(branch, skipCustomTypes);
    }
  } catch {}
  try {
    const file = sessionManager?.getSessionFile?.();
    if (typeof file === "string" && file) return loadGlobalIndexById(file, skipCustomTypes);
  } catch {}
  return undefined;
};
