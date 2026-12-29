import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import {
  buildOmpVccCustomInstructions,
  buildPiVccCustomInstructions,
  parseKeepAndPrompt,
} from "../core/compact-args";
import { notifyTui, type SessionStateStore } from "../core/state";
import { formatCompactionStats } from "../core/stats-format";

const runManualVccCompact = async (
  pi: ExtensionAPI,
  state: SessionStateStore,
  args: string,
  ctx: ExtensionCommandContext,
  buildSentinel: (keep: number | null) => string,
  label: string,
): Promise<void> => {
  const { followUpPrompt, keepUserTurns, keepUserTurnsExplicit } = parseKeepAndPrompt(args);
  const sessionKey = state.resolveKey(ctx);

  state.setPendingCompact(sessionKey, {
    explicitVcc: true,
    keepUserTurns,
    keepUserTurnsExplicit,
    followUpPrompt: followUpPrompt || null,
  });

  const sentinel = buildSentinel(keepUserTurns);
  let succeeded = false;
  try {
    // omp 19.8.15 ctx.compact(string | CompactOptions): passing the sentinel string
    // forwards customInstructions into session_before_compact while running the
    // host's standard compaction persistence pipeline.
    await ctx.compact(sentinel);
    succeeded = true;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === "Compaction cancelled" || msg === "Already compacted") {
      notifyTui(ctx, "Nothing to compact", "warning");
    } else if (msg.startsWith("Nothing to compact")) {
      notifyTui(
        ctx,
        "Nothing to compact yet: the session still fits within omp's kept recent window.",
        "warning",
      );
    } else {
      notifyTui(ctx, `Compaction failed: ${msg}`, "error");
    }
  } finally {
    // Always clear any unconsumed staged options so an aborted/no-op compact never leaks.
    state.consumePendingCompact(sessionKey);
  }

  if (!succeeded) return;

  const stats = state.getLastStats(sessionKey);
  if (stats) {
    notifyTui(ctx, formatCompactionStats(stats), "info");
  } else {
    notifyTui(ctx, `Compacted with ${label}`, "info");
  }

  if (followUpPrompt) {
    try {
      await pi.sendUserMessage(followUpPrompt);
    } catch {
      // Follow-up delivery is best-effort.
    }
  }
};

export const registerOmpVccCommands = (pi: ExtensionAPI, state: SessionStateStore): void => {
  pi.registerCommand("omp-vcc", {
    description: "Compact conversation with omp-vcc structured summary ([keep:N] [focus])",
    handler: async (args, ctx) => {
      await runManualVccCompact(pi, state, args, ctx, buildOmpVccCustomInstructions, "omp-vcc");
    },
  });

  pi.registerCommand("pi-vcc", {
    description: "Alias for /omp-vcc (pi-vcc compatibility)",
    handler: async (args, ctx) => {
      await runManualVccCompact(pi, state, args, ctx, buildPiVccCustomInstructions, "omp-vcc");
    },
  });
};
