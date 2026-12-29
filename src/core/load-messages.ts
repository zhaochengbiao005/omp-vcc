import { extensionMessage, renderExtensionMessage, renderMessage, type RenderedEntry } from "./render-entries";
import { forEachJsonlLine } from "./jsonl";
import {
  createGlobalIndexBuilder,
  isExtensionMessageEntry,
  isHiddenFromRecall,
  type IndexSessionManagerLike,
} from "./global-indices";

export interface LoadedMessages {
  rendered: RenderedEntry[];
  rawMessages: Record<string, unknown>[];
}

export interface ExtensionMessageOptions {
  skipTypes: readonly string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Shared accumulator so in-memory SessionManager loading and streaming JSONL
 * fallback agree 100% on `#N` numbering and extension-message placement.
 */
const createMessageLoader = (
  full: boolean,
  allowedEntryIds?: Set<string>,
  extensionMessages?: ExtensionMessageOptions,
) => {
  const rendered: RenderedEntry[] = [];
  const rawMessages: Record<string, unknown>[] = [];
  const skipTypes = extensionMessages?.skipTypes ?? [];
  const places = createGlobalIndexBuilder(skipTypes);
  const waiting = new Map<string, Record<string, unknown>>();

  const pushExtensionMessage = (entry: Record<string, unknown>, index: number) => {
    const shown = renderExtensionMessage(entry, index, full);
    if (!shown) return;
    rendered.push(shown);
    rawMessages.push(extensionMessage(entry));
  };

  const addEntry = (entry: unknown) => {
    if (!isRecord(entry)) return;
    const place = places.add(entry);
    const id = typeof entry.id === "string" ? entry.id : undefined;
    const onPath = !allowedEntryIds || (id !== undefined && allowedEntryIds.has(id));

    if (place.index === undefined) {
      if (!extensionMessages || !onPath) return;
      if (!isExtensionMessageEntry(entry, skipTypes)) return;
      if (place.after !== undefined) pushExtensionMessage(entry, place.after);
      else if (id) waiting.set(id, entry);
      return;
    }

    for (const heldId of place.before ?? []) {
      const held = waiting.get(heldId);
      if (!held) continue;
      waiting.delete(heldId);
      pushExtensionMessage(held, place.index);
    }

    const msg = isRecord(entry.message) ? entry.message : undefined;
    if (onPath && msg && !isHiddenFromRecall(msg)) {
      rendered.push(renderMessage(msg, place.index, full));
      rawMessages.push(msg);
    }
  };

  return { addEntry, result: (): LoadedMessages => ({ rendered, rawMessages }) };
};

/**
 * Load recall messages directly from an in-memory array of SessionEntry objects
 * (zero disk access; works for ephemeral / subagent / non-persisted sessions).
 */
export const loadMessagesFromEntries = (
  entries: readonly unknown[],
  full: boolean,
  allowedEntryIds?: Set<string>,
  extensionMessages?: ExtensionMessageOptions,
): LoadedMessages => {
  const loader = createMessageLoader(full, allowedEntryIds, extensionMessages);
  for (const entry of entries) loader.addEntry(entry);
  return loader.result();
};

/**
 * Stream recall messages from a JSONL file on disk (fallback when in-memory
 * entries are unavailable).
 */
export const loadAllMessages = (
  sessionFile: string,
  full: boolean,
  allowedEntryIds?: Set<string>,
  extensionMessages?: ExtensionMessageOptions,
): LoadedMessages => {
  const loader = createMessageLoader(full, allowedEntryIds, extensionMessages);
  forEachJsonlLine(sessionFile, (line) => {
    if (line.length === 0) return;
    try {
      loader.addEntry(JSON.parse(line.toString("utf8")));
    } catch {
      // Skip malformed JSONL lines.
    }
  });
  return loader.result();
};

/**
 * Memory-first session loader for omp 19.8.15:
 * 1. Reads from `sessionManager.getEntries()` (full tree, preserves global `#N` across branches)
 * 2. Falls back to `sessionManager.getBranch()` if `getEntries()` is absent/empty
 * 3. Falls back to `sessionManager.getSessionFile()` JSONL only when in-memory entries are empty
 */
export const loadMessagesFromSession = (
  sessionManager: IndexSessionManagerLike | undefined,
  full: boolean,
  allowedEntryIds?: Set<string>,
  extensionMessages?: ExtensionMessageOptions,
): LoadedMessages => {
  try {
    const entries = sessionManager?.getEntries?.();
    if (Array.isArray(entries) && entries.length > 0) {
      return loadMessagesFromEntries(entries, full, allowedEntryIds, extensionMessages);
    }
  } catch {}

  try {
    const branch = sessionManager?.getBranch?.();
    if (Array.isArray(branch) && branch.length > 0) {
      return loadMessagesFromEntries(branch, full, allowedEntryIds, extensionMessages);
    }
  } catch {}

  try {
    const file = sessionManager?.getSessionFile?.();
    if (typeof file === "string" && file) {
      return loadAllMessages(file, full, allowedEntryIds, extensionMessages);
    }
  } catch {}

  return { rendered: [], rawMessages: [] };
};
