import type { CompactionStats } from "../details";
import type { CompactionReason } from "../types";

export const MAX_STATS_HISTORY = 50;
const DEFAULT_SESSION_KEY = "__default__";

export interface PendingCompactOptions {
  explicitVcc: boolean;
  keepUserTurns: number | null;
  keepUserTurnsExplicit: boolean;
  followUpPrompt: string | null;
}

export interface SessionBucket {
  pendingCompact: PendingCompactOptions | null;
  pendingFollowUpPrompt: string | null;
  lastCompactWasExplicitCommand: boolean;
  activeAutoReason: CompactionReason | undefined;
  statsHistory: CompactionStats[];
}

export interface SessionIdContextLike {
  sessionManager?: {
    getSessionId?: () => string | undefined;
    getSessionFile?: () => string | undefined;
  };
  hasUI?: boolean;
  mode?: string;
  ui?: {
    notify?: (message: string, type?: "info" | "warning" | "error") => void;
  };
}

/** True ONLY when running in interactive TUI mode with UI available. */
export const canUseTuiUi = (ctx: SessionIdContextLike | undefined): boolean =>
  Boolean(ctx && ctx.hasUI === true && ctx.mode === "tui" && typeof ctx.ui?.notify === "function");

/** Safe TUI notification: no-op in subagents, idle/print/RPC/ACP headless modes. */
export const notifyTui = (
  ctx: SessionIdContextLike | undefined,
  message: string,
  level: "info" | "warning" | "error" = "info",
): void => {
  if (!canUseTuiUi(ctx)) return;
  try {
    ctx?.ui?.notify?.(message, level);
  } catch {
    // Never let UI failures interrupt compaction or commands.
  }
};

export const resolveSessionKey = (ctx: SessionIdContextLike | undefined): string => {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (typeof id === "string" && id.length > 0) return id;
  } catch {}
  try {
    const file = ctx?.sessionManager?.getSessionFile?.();
    if (typeof file === "string" && file.length > 0) return file;
  } catch {}
  return DEFAULT_SESSION_KEY;
};

export interface SessionStateStore {
  resolveKey(ctx: SessionIdContextLike | undefined): string;
  getBucket(sessionKey: string): SessionBucket;
  setPendingCompact(sessionKey: string, opts: PendingCompactOptions | null): void;
  consumePendingCompact(sessionKey: string): PendingCompactOptions | null;
  setPendingFollowUp(sessionKey: string, prompt: string | null): void;
  consumePendingFollowUp(sessionKey: string): string | null;
  setLastCompactWasExplicitCommand(sessionKey: string, value: boolean): void;
  getLastCompactWasExplicitCommand(sessionKey: string): boolean;
  setActiveAutoReason(sessionKey: string, reason: CompactionReason | undefined): void;
  getActiveAutoReason(sessionKey: string): CompactionReason | undefined;
  recordStats(sessionKey: string, stats: CompactionStats): void;
  updateLastStatsTokensAfter(sessionKey: string, tokensAfter: number): void;
  getLastStats(sessionKey: string): CompactionStats | null;
  getStatsHistory(sessionKey: string): CompactionStats[];
  scheduleTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  dispose(): void;
}

/**
 * Factory-scoped state container: instantiated once inside the extension's
 * default export factory and partitioned per `sessionId`, ensuring zero
 * module-level mutable state and complete isolation across concurrent
 * sessions and `/task`/`/explore`/`/reviewer` subagents.
 */
export const createSessionStateStore = (): SessionStateStore => {
  const buckets = new Map<string, SessionBucket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const getBucket = (sessionKey: string): SessionBucket => {
    let bucket = buckets.get(sessionKey);
    if (!bucket) {
      bucket = {
        pendingCompact: null,
        pendingFollowUpPrompt: null,
        lastCompactWasExplicitCommand: false,
        activeAutoReason: undefined,
        statsHistory: [],
      };
      buckets.set(sessionKey, bucket);
    }
    return bucket;
  };

  return {
    resolveKey: resolveSessionKey,
    getBucket,

    setPendingCompact(sessionKey, opts) {
      getBucket(sessionKey).pendingCompact = opts;
    },

    consumePendingCompact(sessionKey) {
      const bucket = getBucket(sessionKey);
      const pending = bucket.pendingCompact;
      bucket.pendingCompact = null;
      return pending;
    },

    setPendingFollowUp(sessionKey, prompt) {
      getBucket(sessionKey).pendingFollowUpPrompt = prompt;
    },

    consumePendingFollowUp(sessionKey) {
      const bucket = getBucket(sessionKey);
      const prompt = bucket.pendingFollowUpPrompt;
      bucket.pendingFollowUpPrompt = null;
      return prompt;
    },

    setLastCompactWasExplicitCommand(sessionKey, value) {
      getBucket(sessionKey).lastCompactWasExplicitCommand = value;
    },

    getLastCompactWasExplicitCommand(sessionKey) {
      return getBucket(sessionKey).lastCompactWasExplicitCommand;
    },

    setActiveAutoReason(sessionKey, reason) {
      getBucket(sessionKey).activeAutoReason = reason;
    },

    getActiveAutoReason(sessionKey) {
      return getBucket(sessionKey).activeAutoReason;
    },

    recordStats(sessionKey, stats) {
      const bucket = getBucket(sessionKey);
      bucket.statsHistory.push(stats);
      if (bucket.statsHistory.length > MAX_STATS_HISTORY) {
        bucket.statsHistory.splice(0, bucket.statsHistory.length - MAX_STATS_HISTORY);
      }
    },

    updateLastStatsTokensAfter(sessionKey, tokensAfter) {
      const bucket = getBucket(sessionKey);
      const last = bucket.statsHistory[bucket.statsHistory.length - 1];
      if (!last || !Number.isFinite(tokensAfter) || tokensAfter < 0) return;
      last.tokensAfter = tokensAfter;
      if (last.tokensBefore > 0) {
        last.tokensSaved = Math.max(0, last.tokensBefore - tokensAfter);
        last.savedPercent = Math.round((last.tokensSaved / last.tokensBefore) * 100);
      }
    },

    getLastStats(sessionKey) {
      const history = getBucket(sessionKey).statsHistory;
      return history.length > 0 ? history[history.length - 1] : null;
    },

    getStatsHistory(sessionKey) {
      return [...getBucket(sessionKey).statsHistory];
    },

    scheduleTimer(fn, ms) {
      const handle = setTimeout(() => {
        timers.delete(handle);
        try {
          fn();
        } catch {}
      }, ms);
      if (typeof handle === "object" && handle !== null && "unref" in handle && typeof handle.unref === "function") {
        handle.unref();
      }
      timers.add(handle);
      return handle;
    },

    dispose() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      buckets.clear();
    },
  };
};
