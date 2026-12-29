import type { ExtensionAPI, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { writeFileSync } from "node:fs";
import { compileRanked } from "../core/summarize";
import { succeededFileOps } from "../core/file-ops";
import { normalize } from "../core/normalize";
import { buildShortSummary } from "../core/format";
import { getSessionGlobalIndexById } from "../core/global-indices";
import { isSkippedCustom, toLiveMessage, toSummaryMessage, type LiveMessage } from "../core/summary-messages";
import {
  OMP_VCC_COMPACT_INSTRUCTION,
  PI_VCC_COMPACT_INSTRUCTION,
  parseKeepAndPrompt,
} from "../core/compact-args";
import { getDebugSnapshotPath, loadSettings, type OmpVccSettings } from "../core/settings";
import {
  calibrateCharsPerToken,
  estimateAgentMessageChars,
  estimateAgentMessageTokens,
  estimateTokensFromChars,
} from "../core/token-estimate";
import { canUseTuiUi, notifyTui, type SessionStateStore } from "../core/state";
import { formatCompactionStats } from "../core/stats-format";
import { OMP_VCC_COMPACTOR_ID, type CompactionStats, type OmpVccCompactionDetails } from "../details";
import type { BudgetCutKind, CompactionReason, SessionEntryLike } from "../types";

export const OVERSIZED_TAIL_FACTOR = 2.5;
export const MIN_SMART_TAIL_TOKENS = 5_000;
export const MAX_SMART_TAIL_TOKENS = 25_000;

// Legacy auto-continue custom message type from older pi-vcc sessions — strip from LLM context.
export const LEGACY_AUTO_CONTINUE_CUSTOM_TYPE = "pi-vcc-auto-continue";

export interface EntryWithMessage {
  entry: SessionEntryLike;
  message: LiveMessage;
}

export type OwnCutCancelReason = "no_live_messages" | "too_few_live_messages";

export type OwnCutResult =
  | {
      ok: true;
      messages: LiveMessage[];
      selectedIds: string[];
      firstKeptEntryId: string;
      compactAll: boolean;
      keptUserTurns: number;
      totalUserTurns: number;
      requestedKeepUserTurns: number;
      keepFallbackToCompactAll: boolean;
      budgetCut?: BudgetCutKind;
    }
  | { ok: false; reason: OwnCutCancelReason };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const parseCompactionInstructions = (customInstructions?: string): {
  isExplicitVcc: boolean;
  keepUserTurns: number;
  keepUserTurnsExplicit: boolean;
  followUpPrompt: string | null;
} => {
  const trimmed = customInstructions?.trim();
  for (const sentinel of [OMP_VCC_COMPACT_INSTRUCTION, PI_VCC_COMPACT_INSTRUCTION]) {
    if (trimmed === sentinel) {
      return { isExplicitVcc: true, keepUserTurns: 1, keepUserTurnsExplicit: false, followUpPrompt: null };
    }
    const prefix = `${sentinel} `;
    if (trimmed?.startsWith(prefix)) {
      const parsed = parseKeepAndPrompt(trimmed.slice(prefix.length));
      return {
        isExplicitVcc: true,
        keepUserTurns: parsed.keepUserTurns ?? 1,
        keepUserTurnsExplicit: parsed.keepUserTurnsExplicit,
        followUpPrompt: null,
      };
    }
  }

  const parsed = parseKeepAndPrompt(customInstructions);
  return {
    isExplicitVcc: false,
    keepUserTurns: parsed.keepUserTurns ?? 1,
    keepUserTurnsExplicit: parsed.keepUserTurnsExplicit,
    followUpPrompt: parsed.followUpPrompt || null,
  };
};

const normalizeKeepUserTurns = (keepUserTurns: number): number => {
  if (!Number.isFinite(keepUserTurns)) return 0;
  return Math.max(0, Math.floor(keepUserTurns));
};

const writeDebugSnapshot = (settings: OmpVccSettings, data: Record<string, unknown>): void => {
  if (!settings.debug) return;
  try {
    writeFileSync(getDebugSnapshotPath(), JSON.stringify(data, null, 2), "utf8");
  } catch {
    // Diagnostics must never break compaction.
  }
};

const previewContent = (content: unknown): string => {
  if (typeof content === "string") return content.slice(0, 300);
  if (Array.isArray(content)) {
    return content
      .map((c: unknown) => {
        if (!isRecord(c)) return "";
        if (c.type === "text") return typeof c.text === "string" ? c.text : "";
        if (c.type === "toolCall") return `[toolCall:${String(c.name ?? "")}]`;
        if (c.type === "thinking") return "[thinking]";
        if (c.type === "image") return `[image:${String(c.mimeType ?? "")}]`;
        return `[${String(c.type ?? "unknown")}]`;
      })
      .join("\n")
      .slice(0, 300);
  }
  return "";
};

const prefixHasRenderableContent = (
  prefix: readonly EntryWithMessage[],
  skipCustomTypes: readonly string[],
): boolean =>
  normalize(
    prefix
      .filter((m) => !isSkippedCustom(m.message, skipCustomTypes))
      .map((m) => toSummaryMessage(m.message))
      .filter((m): m is LiveMessage => Boolean(m)),
  ).length > 0;

/**
 * Find the latest `/clear` (`reset_boundary`) index on the branch.
 * Nothing at or before this boundary is live in model context.
 */
export const findLastResetBoundaryIndex = (branchEntries: readonly SessionEntryLike[]): number => {
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    if (branchEntries[i]?.type === "reset_boundary") return i;
  }
  return -1;
};

/**
 * Find the latest compaction index strictly AFTER any `reset_boundary`.
 * A newer `/clear` wipes any earlier compaction summary.
 */
export const findActiveCompactionIndex = (
  branchEntries: readonly SessionEntryLike[],
  lastResetIdx = findLastResetBoundaryIndex(branchEntries),
): number => {
  for (let i = branchEntries.length - 1; i > lastResetIdx; i--) {
    if (branchEntries[i]?.type === "compaction") return i;
  }
  return -1;
};

/**
 * Collect live messages on the branch, strictly respecting omp 19.8.15's
 * `reset_boundary` (`/clear`) and prior `compaction.firstKeptEntryId`.
 */
export const collectLiveMessages = (branchEntries: readonly SessionEntryLike[]): EntryWithMessage[] => {
  const lastResetIdx = findLastResetBoundaryIndex(branchEntries);
  const floorIdx = lastResetIdx + 1;
  const lastCompactionIdx = findActiveCompactionIndex(branchEntries, lastResetIdx);
  const lastKeptId =
    lastCompactionIdx >= 0 && typeof branchEntries[lastCompactionIdx]?.firstKeptEntryId === "string"
      ? branchEntries[lastCompactionIdx].firstKeptEntryId
      : undefined;

  const hasPriorCompaction = lastCompactionIdx >= 0;
  let keptIdx = -1;
  if (lastKeptId) {
    for (let i = floorIdx; i < branchEntries.length; i++) {
      if (branchEntries[i]?.id === lastKeptId) {
        keptIdx = i;
        break;
      }
    }
  }
  const hasValidKeptId = keptIdx >= floorIdx;
  const startIdx = hasPriorCompaction
    ? hasValidKeptId
      ? keptIdx
      : lastCompactionIdx + 1
    : floorIdx;

  const liveMessages: EntryWithMessage[] = [];
  for (let i = startIdx; i < branchEntries.length; i++) {
    const e = branchEntries[i];
    if (!e || e.type === "compaction" || e.type === "reset_boundary") continue;
    const m = toLiveMessage(e);
    if (m) liveMessages.push({ entry: e, message: m });
  }
  return liveMessages;
};

// ── toolCall ↔ toolResult pairing integrity (critical for midTurnEnabled) ──

interface ToolGroup {
  assistantIdx: number;
  lastResultIdx: number;
  inFlight: boolean;
}

const extractToolCallIds = (msg: LiveMessage): string[] => {
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return [];
  const ids: string[] = [];
  for (const part of msg.content) {
    if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string" && part.id) {
      ids.push(part.id);
    }
  }
  return ids;
};

/**
 * Identify atomic `assistant(toolCall) + matching toolResult*` spans.
 * A group whose assistant emitted toolCall IDs that do NOT yet all have
 * matching toolResults is marked `inFlight: true` (mid-turn compaction).
 */
export const analyzeToolGroups = (live: readonly EntryWithMessage[]): ToolGroup[] => {
  const groups: ToolGroup[] = [];
  for (let i = 0; i < live.length; i++) {
    const callIds = extractToolCallIds(live[i].message);
    if (callIds.length === 0) continue;
    const open = new Set(callIds);
    let lastResultIdx = i;
    for (let j = i + 1; j < live.length && open.size > 0; j++) {
      const m = live[j].message;
      if (m.role === "assistant") break;
      const callId = typeof m.toolCallId === "string" ? m.toolCallId : undefined;
      if (m.role === "toolResult" && callId && open.has(callId)) {
        open.delete(callId);
        lastResultIdx = j;
      }
    }
    groups.push({ assistantIdx: i, lastResultIdx, inFlight: open.size > 0 });
  }
  return groups;
};

/**
 * Adjust a proposed cut index so it NEVER:
 * 1. Lands on a `toolResult` or splits an `assistant(toolCall)` from its `toolResult`s
 * 2. Summarizes away an `inFlight` toolCall (critical for `compaction.midTurnEnabled`)
 *
 * Returns `-1` when no valid split preserves pairing integrity.
 */
export const ensureToolPairSafeCutIndex = (
  live: readonly EntryWithMessage[],
  proposedCutIdx: number,
): number => {
  if (proposedCutIdx <= 0 || proposedCutIdx >= live.length) return -1;

  const groups = analyzeToolGroups(live);
  let cut = proposedCutIdx;

  // Never summarize an in-flight toolCall group: cap cut at the first in-flight assistant.
  const firstInFlight = groups.find((g) => g.inFlight);
  if (firstInFlight && cut > firstInFlight.assistantIdx) {
    cut = firstInFlight.assistantIdx;
  }

  // Never cut inside any assistant(toolCall)..toolResult* group or on an orphan toolResult.
  let changed = true;
  while (changed && cut > 0 && cut < live.length) {
    changed = false;
    const containing = groups.find((g) => cut > g.assistantIdx && cut <= g.lastResultIdx);
    if (containing) {
      cut = containing.assistantIdx;
      changed = true;
      continue;
    }
    if (live[cut].message.role === "toolResult") {
      // Snap backward past orphan toolResults until we reach a non-toolResult boundary.
      cut--;
      changed = true;
    }
  }

  if (cut <= 0 || cut >= live.length) return -1;
  return cut;
};

export function buildOwnCut(
  branchEntries: readonly SessionEntryLike[],
  keepUserTurns = 1,
  skipCustomTypes: readonly string[] = [],
): OwnCutResult {
  const normalizedKeepUserTurns = normalizeKeepUserTurns(keepUserTurns);
  const liveMessages = collectLiveMessages(branchEntries);

  if (liveMessages.length === 0) return { ok: false, reason: "no_live_messages" };
  if (liveMessages.length <= 2) return { ok: false, reason: "too_few_live_messages" };
  if (!prefixHasRenderableContent(liveMessages, skipCustomTypes)) {
    return { ok: false, reason: "no_live_messages" };
  }

  const groups = analyzeToolGroups(liveMessages);
  const firstInFlight = groups.find((g) => g.inFlight);

  const userIndices = liveMessages.reduce<number[]>((acc, e, i) => {
    if (e.message.role === "user") acc.push(i);
    return acc;
  }, []);

  const compactAllOrProtectInFlight = (keepFallbackToCompactAll: boolean): OwnCutResult => {
    // Mid-turn protection: even on compact-all fallback, never summarize an in-flight toolCall away.
    if (firstInFlight) {
      const safeIdx = ensureToolPairSafeCutIndex(liveMessages, firstInFlight.assistantIdx);
      if (safeIdx <= 0 || !prefixHasRenderableContent(liveMessages.slice(0, safeIdx), skipCustomTypes)) {
        return { ok: false, reason: "too_few_live_messages" };
      }
      return {
        ok: true,
        messages: liveMessages.slice(0, safeIdx).map((e) => e.message),
        selectedIds: liveMessages.slice(0, safeIdx).map((e) => e.entry.id),
        firstKeptEntryId: liveMessages[safeIdx].entry.id,
        compactAll: false,
        keptUserTurns: liveMessages.slice(safeIdx).filter((m) => m.message.role === "user").length,
        totalUserTurns: userIndices.length,
        requestedKeepUserTurns: normalizedKeepUserTurns,
        keepFallbackToCompactAll,
      };
    }

    return {
      ok: true,
      messages: liveMessages.map((e) => e.message),
      selectedIds: liveMessages.map((e) => e.entry.id),
      firstKeptEntryId: "",
      compactAll: true,
      keptUserTurns: 0,
      totalUserTurns: userIndices.length,
      requestedKeepUserTurns: normalizedKeepUserTurns,
      keepFallbackToCompactAll,
    };
  };

  if (normalizedKeepUserTurns <= 0) return compactAllOrProtectInFlight(false);

  const targetUserIdx = userIndices.length - normalizedKeepUserTurns;
  const rawCutIdx = targetUserIdx >= 0 ? userIndices[targetUserIdx] : -1;
  if (rawCutIdx <= 0) return compactAllOrProtectInFlight(true);

  const cutIdx = ensureToolPairSafeCutIndex(liveMessages, rawCutIdx);
  if (cutIdx <= 0) return compactAllOrProtectInFlight(true);

  if (!prefixHasRenderableContent(liveMessages.slice(0, cutIdx), skipCustomTypes)) {
    return compactAllOrProtectInFlight(true);
  }

  return {
    ok: true,
    messages: liveMessages.slice(0, cutIdx).map((e) => e.message),
    selectedIds: liveMessages.slice(0, cutIdx).map((e) => e.entry.id),
    firstKeptEntryId: liveMessages[cutIdx].entry.id,
    compactAll: false,
    keptUserTurns: liveMessages.slice(cutIdx).filter((m) => m.message.role === "user").length,
    totalUserTurns: userIndices.length,
    requestedKeepUserTurns: normalizedKeepUserTurns,
    keepFallbackToCompactAll: false,
  };
}

export const findBudgetCutIndex = (
  live: readonly EntryWithMessage[],
  maxTokens: number,
  charsPerToken?: number,
): number => {
  let acc = 0;
  let crossed = -1;
  for (let i = live.length - 1; i >= 0; i--) {
    acc += estimateAgentMessageTokens(live[i].message, charsPerToken);
    if (acc >= maxTokens) {
      crossed = i;
      break;
    }
  }
  if (crossed < 0) return -1;

  // Prefer snapping safely onto a tool-pair-safe boundary near `crossed`.
  const safeBack = ensureToolPairSafeCutIndex(live, Math.max(crossed, 1));
  if (safeBack > 0) return safeBack;

  for (let j = Math.max(crossed, 1); j < live.length; j++) {
    const safeForward = ensureToolPairSafeCutIndex(live, j);
    if (safeForward > 0) return safeForward;
  }
  return -1;
};

export const applyTailBudget = (
  branchEntries: readonly SessionEntryLike[],
  cut: OwnCutResult,
  opts: {
    maxTokens?: number;
    oversizedFactor?: number;
    charsPerToken?: number;
    skipCustomTypes?: readonly string[];
  } = {},
): OwnCutResult => {
  if (!cut.ok) return cut;
  const maxTokens = opts.maxTokens ?? MAX_SMART_TAIL_TOKENS;
  const factor = opts.oversizedFactor ?? OVERSIZED_TAIL_FACTOR;
  const live = collectLiveMessages(branchEntries);
  const renders = (idx: number) => prefixHasRenderableContent(live.slice(0, idx), opts.skipCustomTypes ?? []);

  const budgetResult = (idx: number, budgetCut: BudgetCutKind): OwnCutResult => ({
    ok: true,
    messages: live.slice(0, idx).map((m) => m.message),
    selectedIds: live.slice(0, idx).map((m) => m.entry.id),
    firstKeptEntryId: live[idx].entry.id,
    compactAll: false,
    keptUserTurns: live.slice(idx).filter((m) => m.message.role === "user").length,
    totalUserTurns: live.filter((m) => m.message.role === "user").length,
    requestedKeepUserTurns: cut.requestedKeepUserTurns,
    keepFallbackToCompactAll: false,
    budgetCut,
  });

  if (cut.compactAll) {
    if (!cut.keepFallbackToCompactAll) return cut;
    const idx = findBudgetCutIndex(live, maxTokens, opts.charsPerToken);
    if (idx < 0 || !renders(idx)) return cut;
    return budgetResult(idx, "no_anchor");
  }

  const tailStart = cut.messages.length;
  let tailTokens = 0;
  for (let i = tailStart; i < live.length; i++) {
    tailTokens += estimateAgentMessageTokens(live[i].message, opts.charsPerToken);
  }
  if (tailTokens <= maxTokens * factor) return cut;
  const idx = findBudgetCutIndex(live, maxTokens, opts.charsPerToken);
  if (idx <= tailStart || !renders(idx)) return cut;
  return budgetResult(idx, "oversized_tail");
};

// ── smart keep-tail ──

export interface ResolveSmartKeepOptions {
  branchEntries: readonly SessionEntryLike[];
  requestedKeepUserTurns: number | null;
  explicit: boolean;
  smartKeepTail: boolean;
  minTokens?: number;
  maxTokens?: number;
  charsPerToken?: number;
  skipCustomTypes?: readonly string[];
}

export interface ResolveSmartKeepResult {
  keepUserTurns: number;
  smartAdjusted: boolean;
  fromKeep: number;
}

const tailTokensForKeep = (
  branchEntries: readonly SessionEntryLike[],
  keepUserTurns: number,
  charsPerToken?: number,
  skipCustomTypes: readonly string[] = [],
): number | null => {
  const cut = buildOwnCut(branchEntries, keepUserTurns, skipCustomTypes);
  if (!cut.ok || cut.compactAll) return null;
  const idx = branchEntries.findIndex((e) => e.id === cut.firstKeptEntryId);
  if (idx < 0) return null;
  const kept = branchEntries.slice(idx).filter((e) => e.type === "message" && e.message);
  const chars = kept.reduce((sum, e) => sum + estimateAgentMessageChars(e.message), 0);
  return estimateTokensFromChars(chars, charsPerToken);
};

export const resolveSmartKeepUserTurns = (opts: ResolveSmartKeepOptions): ResolveSmartKeepResult => {
  const minTokens = opts.minTokens ?? MIN_SMART_TAIL_TOKENS;
  const maxTokens = opts.maxTokens ?? MAX_SMART_TAIL_TOKENS;
  const baseKeep = opts.requestedKeepUserTurns ?? 1;

  if (opts.explicit || !opts.smartKeepTail) {
    return { keepUserTurns: baseKeep, smartAdjusted: false, fromKeep: baseKeep };
  }

  const baseTokens = tailTokensForKeep(opts.branchEntries, baseKeep, opts.charsPerToken, opts.skipCustomTypes);
  if (baseTokens == null || baseTokens >= minTokens) {
    return { keepUserTurns: baseKeep, smartAdjusted: false, fromKeep: baseKeep };
  }

  const baseCut = buildOwnCut(opts.branchEntries, baseKeep, opts.skipCustomTypes);
  const totalUserTurns = baseCut.ok ? baseCut.totalUserTurns : 0;

  let selected = baseKeep;
  for (let k = baseKeep + 1; k <= totalUserTurns; k++) {
    const tokens = tailTokensForKeep(opts.branchEntries, k, opts.charsPerToken, opts.skipCustomTypes);
    if (tokens == null || tokens > maxTokens) break;
    selected = k;
  }

  return {
    keepUserTurns: selected,
    smartAdjusted: selected !== baseKeep,
    fromKeep: baseKeep,
  };
};

const readCompactionReason = (
  event: unknown,
  trackedAutoReason: CompactionReason | undefined,
): { reason?: CompactionReason; willRetry: boolean } => {
  const raw = isRecord(event) ? event : {};
  const valid = new Set(["manual", "threshold", "overflow", "idle", "incomplete"]);
  const fromEvent = typeof raw.reason === "string" && valid.has(raw.reason)
    ? (raw.reason as CompactionReason)
    : undefined;
  return {
    reason: fromEvent ?? trackedAutoReason,
    willRetry: raw.willRetry === true,
  };
};

const extractFileOpsSets = (
  fileOps: unknown,
): { readFiles: string[]; modifiedFiles: string[] } => {
  if (!isRecord(fileOps)) return { readFiles: [], modifiedFiles: [] };
  const toArr = (v: unknown): string[] => {
    if (v instanceof Set) return [...v].filter((x): x is string => typeof x === "string");
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
    return [];
  };
  return {
    readFiles: toArr(fileOps.read),
    modifiedFiles: [...toArr(fileOps.written), ...toArr(fileOps.edited)],
  };
};

export const registerBeforeCompactHook = (pi: ExtensionAPI, state: SessionStateStore): void => {
  // Strip legacy pi-vcc auto-continue markers if present in imported sessions.
  pi.on("context", (event) => {
    const messages = event.messages.filter((message) => {
      if (message.role !== "custom") return true;
      return message.customType !== LEGACY_AUTO_CONTINUE_CUSTOM_TYPE;
    });
    if (messages.length !== event.messages.length) return { messages };
  });

  // Track omp 19.8.15 automatic compaction trigger reason (threshold / overflow / idle / incomplete)
  // scoped strictly to this extension instance + sessionId.
  pi.on("auto_compaction_start", (event, ctx) => {
    const key = state.resolveKey(ctx);
    state.setActiveAutoReason(key, event.reason);
  });

  pi.on("auto_compaction_end", (_event, ctx) => {
    const key = state.resolveKey(ctx);
    state.setActiveAutoReason(key, undefined);
  });

  pi.on("session_before_compact", (event, ctx) => {
    if (event.signal?.aborted) return undefined;

    const sessionKey = state.resolveKey(ctx);
    const { preparation, branchEntries, customInstructions } = event;
    const settings = loadSettings(ctx);
    const pending = state.consumePendingCompact(sessionKey);
    const parsed = parseCompactionInstructions(customInstructions);

    const isExplicitVcc = Boolean(pending?.explicitVcc || parsed.isExplicitVcc);
    const keepUserTurns = pending?.keepUserTurnsExplicit
      ? (pending.keepUserTurns ?? 1)
      : parsed.keepUserTurns;
    const keepUserTurnsExplicit = Boolean(pending?.keepUserTurnsExplicit || parsed.keepUserTurnsExplicit);
    const followUpPrompt = pending?.followUpPrompt ?? parsed.followUpPrompt;
    const { reason, willRetry } = readCompactionReason(event, state.getActiveAutoReason(sessionKey));

    state.setPendingFollowUp(sessionKey, null);

    // ── Pass-through contract: MUST return undefined (NEVER { cancel: true }) ──
    if (!isExplicitVcc && !settings.overrideDefaultCompaction) {
      return undefined;
    }

    const provider = ctx?.model?.provider;
    if (
      !isExplicitVcc &&
      typeof provider === "string" &&
      settings.skipForProviders.some((p) => p.toLowerCase() === provider.toLowerCase())
    ) {
      return undefined;
    }

    const entries = branchEntries as unknown as SessionEntryLike[];
    const lastResetIdx = findLastResetBoundaryIndex(entries);
    const lastActiveCompactionIdx = findActiveCompactionIndex(entries, lastResetIdx);
    // If a `/clear` (`reset_boundary`) happened after any previous compaction, ignore stale previousSummary.
    const effectivePreviousSummary =
      lastResetIdx >= 0 && lastActiveCompactionIdx < 0 ? undefined : preparation.previousSummary;

    const liveForCalibration = collectLiveMessages(entries);
    const calibrationMessageChars = liveForCalibration.reduce(
      (sum, item) => sum + estimateAgentMessageChars(item.message),
      0,
    );
    const calibrationSummaryChars =
      typeof effectivePreviousSummary === "string" ? effectivePreviousSummary.length : 0;
    const tokenEstimate = calibrateCharsPerToken(
      calibrationMessageChars + calibrationSummaryChars,
      preparation.tokensBefore,
    );

    const smartKeep = resolveSmartKeepUserTurns({
      branchEntries: entries,
      requestedKeepUserTurns: keepUserTurnsExplicit ? keepUserTurns : null,
      explicit: keepUserTurnsExplicit,
      smartKeepTail: settings.smartKeepTail,
      charsPerToken: tokenEstimate.charsPerToken,
      skipCustomTypes: settings.skipCustomTypes,
    });

    let ownCut = buildOwnCut(entries, smartKeep.keepUserTurns, settings.skipCustomTypes);
    if (ownCut.ok && !keepUserTurnsExplicit) {
      ownCut = applyTailBudget(entries, ownCut, {
        charsPerToken: tokenEstimate.charsPerToken,
        skipCustomTypes: settings.skipCustomTypes,
      });
    }

    if (!ownCut.ok) {
      writeDebugSnapshot(settings, {
        passedThrough: !isExplicitVcc,
        reason: ownCut.reason,
        compactionReason: reason,
        isExplicitVcc,
        totalEntries: entries.length,
        liveCount: liveForCalibration.length,
      });

      // Never return { cancel: true } on non-explicit paths — pass through so omp can continue methodOrder.
      if (!isExplicitVcc) return undefined;

      notifyTui(
        ctx,
        ownCut.reason === "no_live_messages"
          ? "omp-vcc: Nothing to compact (no live messages)"
          : "omp-vcc: Too few messages to compact",
        "warning",
      );
      return { cancel: true };
    }

    // Never schedule extra follow-up prompts during idle/background/auto compactions.
    if (!reason || reason === "manual") {
      state.setPendingFollowUp(sessionKey, followUpPrompt);
    }

    let agentMessages = ownCut.messages;
    let agentSelectedIds = ownCut.selectedIds;
    if (settings.skipCustomTypes.length > 0) {
      const pairs = agentMessages
        .map((m, i) => ({ m, id: agentSelectedIds[i] }))
        .filter(({ m }) => !isSkippedCustom(m, settings.skipCustomTypes));
      agentMessages = pairs.map((p) => p.m);
      agentSelectedIds = pairs.map((p) => p.id);
    }
    const firstKeptEntryId = ownCut.firstKeptEntryId;

    const globalIndexById = getSessionGlobalIndexById(ctx?.sessionManager, settings.skipCustomTypes);
    const convertedWithIndices: Array<{ message: LiveMessage; sourceIndex: number | undefined }> = [];
    for (let i = 0; i < agentMessages.length; i++) {
      const message = toSummaryMessage(agentMessages[i]);
      if (message) {
        convertedWithIndices.push({
          message,
          sourceIndex: globalIndexById?.get(agentSelectedIds[i]),
        });
      }
    }
    const messages = convertedWithIndices.map((x) => x.message);
    const sourceIndices = convertedWithIndices.map((x) => x.sourceIndex);

    const RANKED_BRIEF_BUDGET_TOKENS = 1100;
    const RANKED_BRIEF_CEILING_TOKENS = 2000;
    const RANKED_BRIEF_TOKENS_PER_BLOCK = 15;

    const summary = compileRanked({
      messages,
      sourceIndices,
      previousSummary: effectivePreviousSummary,
      fileOps: succeededFileOps(
        preparation.fileOps,
        entries.flatMap((entry) => (entry.type === "message" && isRecord(entry.message) ? [entry.message] : [])),
      ),
      trackCommands: settings.trackCommands,
      ranking: {
        maxBriefChars: Math.round(RANKED_BRIEF_BUDGET_TOKENS * tokenEstimate.charsPerToken),
        maxBriefCharsCeiling: Math.round(RANKED_BRIEF_CEILING_TOKENS * tokenEstimate.charsPerToken),
        briefCharsPerBlock: Math.round(RANKED_BRIEF_TOKENS_PER_BLOCK * tokenEstimate.charsPerToken),
      },
    });

    if (!summary) {
      return isExplicitVcc ? { cancel: true } : undefined;
    }

    // Count kept messages and estimate post-compaction token savings
    const keptIdx = firstKeptEntryId ? entries.findIndex((e) => e.id === firstKeptEntryId) : -1;
    const keptEntries =
      keptIdx >= 0 ? entries.slice(keptIdx).filter((e) => e.type === "message" && e.message) : [];
    const keptChars = keptEntries.reduce((sum, e) => sum + estimateAgentMessageChars(e.message), 0);
    const keptTokensEst = estimateTokensFromChars(keptChars, tokenEstimate.charsPerToken);
    const summaryTokensEst = estimateTokensFromChars(summary.length, tokenEstimate.charsPerToken);
    const tokensBefore = preparation.tokensBefore;
    const tokensAfterEst = summaryTokensEst + keptTokensEst;
    const tokensSavedEst = tokensBefore > 0 ? Math.max(0, tokensBefore - tokensAfterEst) : 0;
    const savedPercentEst = tokensBefore > 0 ? Math.round((tokensSavedEst / tokensBefore) * 100) : 0;

    const sections = [...summary.matchAll(/^\[(.+?)\]/gm)].map((m) => m[1]);
    const shortSummary = buildShortSummary({
      summarized: agentMessages.length,
      keptUserTurns: ownCut.keptUserTurns,
      totalUserTurns: ownCut.totalUserTurns,
      sections,
    });

    const stats: CompactionStats = {
      sessionId: sessionKey,
      timestamp: Date.now(),
      tokensBefore,
      tokensAfterEst,
      tokensSavedEst,
      savedPercentEst,
      summaryTokensEst,
      summaryChars: summary.length,
      summarized: agentMessages.length,
      kept: keptEntries.length,
      keptUserTurns: ownCut.keptUserTurns,
      totalUserTurns: ownCut.totalUserTurns,
      requestedKeepUserTurns: ownCut.requestedKeepUserTurns,
      keepUserTurnsExplicit,
      keepFallbackToCompactAll: ownCut.keepFallbackToCompactAll,
      keptTokensEst,
      smartKeepAdjusted: smartKeep.smartAdjusted,
      smartFromKeep: smartKeep.fromKeep,
      budgetCut: ownCut.budgetCut,
      reason,
      willRetry,
    };
    state.recordStats(sessionKey, stats);
    state.setLastCompactWasExplicitCommand(sessionKey, isExplicitVcc);

    writeDebugSnapshot(settings, {
      sessionId: sessionKey,
      usedOwnCut: true,
      budgetCut: ownCut.budgetCut,
      compaction: { reason, willRetry },
      messagesToSummarize: agentMessages.length,
      messagesPreviewHead: agentMessages.slice(0, 3).map((m) => ({ role: m.role, preview: previewContent(m.content) })),
      messagesPreviewTail: agentMessages.slice(-3).map((m) => ({ role: m.role, preview: previewContent(m.content) })),
      convertedMessages: messages.length,
      firstKeptEntryId,
      tokensBefore,
      tokensAfterEst,
      tokenEstimate,
      summaryLength: summary.length,
      summaryPreview: summary.slice(0, 500),
      sections,
    });

    const details: OmpVccCompactionDetails = {
      compactor: OMP_VCC_COMPACTOR_ID,
      version: 2,
      sections,
      sourceMessageCount: agentMessages.length,
      previousSummaryUsed: Boolean(effectivePreviousSummary),
      reason,
      willRetry,
      tokensAfterEst,
      summaryTokensEst,
      keptTokensEst,
      keptUserTurns: ownCut.keptUserTurns,
      totalUserTurns: ownCut.totalUserTurns,
    };

    return {
      compaction: {
        summary,
        shortSummary,
        firstKeptEntryId,
        tokensBefore,
        details,
        preserveData: { compactor: OMP_VCC_COMPACTOR_ID, version: 2 },
      },
    };
  });

  // Update authoritative tokensAfter and emit interactive TUI toast for non-explicit compactions.
  pi.on("session_compact", async (event, ctx) => {
    if (!event.fromExtension) return;
    const entry = event.compactionEntry as SessionEntry & {
      details?: { compactor?: unknown };
      tokensAfter?: number;
    };
    if (entry?.details?.compactor !== OMP_VCC_COMPACTOR_ID) return;

    const sessionKey = state.resolveKey(ctx);
    if (typeof entry.tokensAfter === "number") {
      state.updateLastStatsTokensAfter(sessionKey, entry.tokensAfter);
    }

    const followUpPrompt = state.consumePendingFollowUp(sessionKey);
    const wasExplicitCommand = state.getLastCompactWasExplicitCommand(sessionKey);
    state.setLastCompactWasExplicitCommand(sessionKey, false);

    // `/omp-vcc` handles its own toast + followUp after awaiting ctx.compact().
    if (wasExplicitCommand) return;

    const stats = state.getLastStats(sessionKey);
    if (!stats) return;
    if (stats.willRetry || stats.reason === "idle") return;

    if (canUseTuiUi(ctx)) {
      state.scheduleTimer(() => {
        notifyTui(ctx, formatCompactionStats(stats), "info");
      }, 200);
    }

    // Only forward explicit manual focus follow-up prompts (never on auto/idle compactions).
    if (followUpPrompt && (!stats.reason || stats.reason === "manual")) {
      try {
        await pi.sendUserMessage(followUpPrompt);
      } catch {}
    }
  });
};
