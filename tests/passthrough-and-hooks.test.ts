import { describe, expect, test } from "bun:test";
import ompVccExtension from "../index";
import { OMP_VCC_COMPACTOR_ID } from "../src/details";
import {
  createMockContext,
  createMockPi,
  makeAssistantTextEntry,
  makeAssistantToolCallEntry,
  makePreparation,
  makeToolResultEntry,
  makeUserEntry,
  withTempConfigAsync,
} from "./helpers";

describe("Scenario 1 & 2: Pass-through contract, mid-turn tool pairing, idle mode, and tree hook", () => {
  test("Scenario 1a: returns strictly undefined (never { cancel: true }) when overrideDefaultCompaction is false", async () => {
    await withTempConfigAsync({ overrideDefaultCompaction: false }, async () => {
      const h = createMockPi();
      ompVccExtension(h.pi);

      const branch = [
        makeUserEntry("u1", null, "Build the authentication middleware"),
        makeAssistantTextEntry("a1", "u1", "Implemented JWT verification in src/auth.ts."),
        makeUserEntry("u2", "a1", "Now add rate limiting tests"),
        makeAssistantTextEntry("a2", "u2", "Added unit tests for rate limiting."),
      ];
      const { ctx } = createMockContext({ branch, provider: "anthropic" });

      const result = await h.emit(
        "session_before_compact",
        {
          type: "session_before_compact",
          preparation: makePreparation({ tokensBefore: 50_000 }),
          branchEntries: branch,
          signal: new AbortController().signal,
        },
        ctx,
      );

      expect(result).toBeUndefined();
    });
  });

  test("Scenario 1b: returns strictly undefined when ctx.model.provider matches skipForProviders (case-insensitive)", async () => {
    await withTempConfigAsync(
      { overrideDefaultCompaction: true, skipForProviders: ["OpenAI", "Anthropic-Vertex"] },
      async () => {
        const h = createMockPi();
        ompVccExtension(h.pi);

        const branch = [
          makeUserEntry("u1", null, "Investigate database deadlock in worker pool"),
          makeAssistantTextEntry("a1", "u1", "Found unindexed lock contention on jobs table."),
          makeUserEntry("u2", "a1", "Apply migration"),
          makeAssistantTextEntry("a2", "u2", "Migration applied cleanly."),
        ];
        const { ctx } = createMockContext({ branch, provider: "openai" });

        const result = await h.emit(
          "session_before_compact",
          {
            type: "session_before_compact",
            preparation: makePreparation({ tokensBefore: 80_000 }),
            branchEntries: branch,
            signal: new AbortController().signal,
          },
          ctx,
        );

        expect(result).toBeUndefined();
      },
    );
  });

  test("Scenario 1c: explicit /omp-vcc runs VCC even when overrideDefaultCompaction is false or provider is skipped", async () => {
    await withTempConfigAsync(
      { overrideDefaultCompaction: false, skipForProviders: ["openai"] },
      async () => {
        const h = createMockPi();
        ompVccExtension(h.pi);

        const branch = [
          makeUserEntry("u1", null, "Create parser module in src/parser.ts"),
          makeAssistantToolCallEntry("a1", "u1", [
            { id: "tc1", name: "write", arguments: { path: "src/parser.ts", content: "export const parse = () => 1;" } },
          ]),
          makeToolResultEntry("tr1", "a1", "tc1", "write", "Wrote src/parser.ts"),
          makeUserEntry("u2", "tr1", "Add error reporting"),
          makeAssistantTextEntry("a2", "u2", "Added structured syntax errors."),
        ];

        let hookResult: any;
        const { ctx, compactCalls } = createMockContext({
          branch,
          provider: "openai",
          compactImpl: async (instructionsOrOptions) => {
            hookResult = await h.emit(
              "session_before_compact",
              {
                type: "session_before_compact",
                preparation: makePreparation({ tokensBefore: 35_000 }),
                branchEntries: branch,
                customInstructions: typeof instructionsOrOptions === "string" ? instructionsOrOptions : undefined,
                signal: new AbortController().signal,
              },
              ctx,
            );
          },
        });

        await h.runCommand("omp-vcc", "keep:1", ctx);

        expect(compactCalls.length).toBe(1);
        expect(typeof compactCalls[0]).toBe("string");
        expect(hookResult?.compaction).toBeDefined();
        expect(hookResult.compaction.summary).toContain("src/parser.ts");
        expect(hookResult.compaction.shortSummary).toContain("omp-vcc:");
        expect(hookResult.compaction.firstKeptEntryId).toBe("u2");
        expect(hookResult.compaction.details.compactor).toBe(OMP_VCC_COMPACTOR_ID);
      },
    );
  });

  test("Scenario 1d: automatic compaction with too few messages returns undefined instead of cancel", async () => {
    await withTempConfigAsync({ overrideDefaultCompaction: true }, async () => {
      const h = createMockPi();
      ompVccExtension(h.pi);

      const tinyBranch = [
        makeUserEntry("u1", null, "Hello"),
        makeAssistantTextEntry("a1", "u1", "Hi"),
      ];
      const { ctx } = createMockContext({ branch: tinyBranch });

      const result = await h.emit(
        "session_before_compact",
        {
          type: "session_before_compact",
          preparation: makePreparation({ tokensBefore: 1000 }),
          branchEntries: tinyBranch,
          signal: new AbortController().signal,
        },
        ctx,
      );

      expect(result).toBeUndefined();
    });
  });

  test("Scenario 2a: midTurnEnabled compaction never splits toolCall/toolResult pairs or drops in-flight toolCall", async () => {
    await withTempConfigAsync({ overrideDefaultCompaction: true, smartKeepTail: false }, async () => {
      const h = createMockPi();
      ompVccExtension(h.pi);

      const bigOutput = "x".repeat(40_000);
      // Single user turn with completed tool pair (tc1) followed by an IN-FLIGHT multi-tool call
      // where tc2 has returned but tc3 is still executing (no toolResult for tc3 yet).
      const branch = [
        makeUserEntry("u1", null, "Audit the entire repository and refactor modules"),
        makeAssistantToolCallEntry("a1", "u1", [
          { id: "tc1", name: "read", arguments: { path: "src/large.ts" } },
        ]),
        makeToolResultEntry("tr1", "a1", "tc1", "read", bigOutput),
        makeAssistantTextEntry("a2", "tr1", "Analyzed src/large.ts, now running two parallel tools."),
        makeAssistantToolCallEntry("a3", "a2", [
          { id: "tc2", name: "grep", arguments: { pattern: "TODO", path: "src/app.ts" } },
          { id: "tc3", name: "read", arguments: { path: "src/config.ts" } },
        ]),
        makeToolResultEntry("tr2", "a3", "tc2", "grep", "src/app.ts:12: // TODO fix"),
        // tc3 toolResult is still in-flight!
      ];

      const { ctx } = createMockContext({ branch, hasUI: false, mode: "print", agentKind: "sub", agentId: "0-Explore" });

      await h.emit("auto_compaction_start", { type: "auto_compaction_start", reason: "threshold", action: "context-full" }, ctx);
      const result = await h.emit(
        "session_before_compact",
        {
          type: "session_before_compact",
          preparation: makePreparation({ tokensBefore: 90_000 }),
          branchEntries: branch,
          signal: new AbortController().signal,
        },
        ctx,
      );
      await h.emit("auto_compaction_end", { type: "auto_compaction_end", action: "context-full", result: result?.compaction, aborted: false, willRetry: false }, ctx);

      expect(result?.compaction).toBeDefined();
      const firstKeptId: string = result.compaction.firstKeptEntryId;
      expect(firstKeptId).not.toBe("");

      const cutIdx = branch.findIndex((e) => e.id === firstKeptId);
      expect(cutIdx).toBeGreaterThan(0);

      // Verify kept tail starts cleanly (never on a toolResult) and preserves the in-flight a3 + tr2 together
      expect(branch[cutIdx].message?.role).not.toBe("toolResult");
      const keptIds = new Set(branch.slice(cutIdx).map((e) => e.id));
      expect(keptIds.has("a3")).toBe(true);
      expect(keptIds.has("tr2")).toBe(true);

      // Verify every toolResult in kept tail has its matching assistant toolCall in kept tail
      const keptCallIds = new Set<string>();
      for (const e of branch.slice(cutIdx)) {
        const msg = e.message;
        if (msg?.role === "assistant" && Array.isArray(msg.content)) {
          for (const part of msg.content as any[]) {
            if (part.type === "toolCall") keptCallIds.add(part.id);
          }
        }
        if (msg?.role === "toolResult") {
          expect(keptCallIds.has(String(msg.toolCallId))).toBe(true);
        }
      }
    });
  });

  test("Scenario 2b: idleEnabled compaction in non-TUI / headless mode never throws, never touches UI, never emits follow-up", async () => {
    await withTempConfigAsync({ overrideDefaultCompaction: true }, async () => {
      const h = createMockPi();
      ompVccExtension(h.pi);

      const branch = [
        makeUserEntry("u1", null, "Design schema migration for orders table"),
        makeAssistantTextEntry("a1", "u1", "Drafted SQL migration with zero-downtime backfill."),
        makeUserEntry("u2", "a1", "Review rollback plan"),
        makeAssistantTextEntry("a2", "u2", "Verified rollback script restores indexes."),
      ];

      // Simulate headless/RPC mode where calling ui.notify would throw if not guarded
      const { ctx } = createMockContext({ branch, hasUI: false, mode: "rpc" });
      ctx.ui.notify = () => {
        throw new Error("UI must not be called when hasUI=false or mode!==tui");
      };

      await h.emit("auto_compaction_start", { type: "auto_compaction_start", reason: "idle", action: "context-full" }, ctx);
      const res = await h.emit(
        "session_before_compact",
        {
          type: "session_before_compact",
          preparation: makePreparation({ tokensBefore: 60_000 }),
          branchEntries: branch,
          signal: new AbortController().signal,
        },
        ctx,
      );
      expect(res?.compaction).toBeDefined();

      // Emit session_compact as omp does after committing
      await h.emit(
        "session_compact",
        {
          type: "session_compact",
          fromExtension: true,
          compactionEntry: {
            type: "compaction",
            id: "c1",
            parentId: "a2",
            timestamp: new Date().toISOString(),
            ...res.compaction,
            tokensAfter: 8_000,
          },
        },
        ctx,
      );
      await h.emit("auto_compaction_end", { type: "auto_compaction_end", action: "context-full", result: res.compaction, aborted: false, willRetry: false }, ctx);

      // No spurious follow-up user message sent on idle compaction
      expect(h.sentUserMessages.length).toBe(0);
    });
  });

  test("Tool approval & command registration invariants (approval: 'read', no built-in /compact override)", () => {
    const h = createMockPi();
    ompVccExtension(h.pi);

    const recallTool = h.tools.get("vcc_recall");
    const statsTool = h.tools.get("vcc_stats");
    expect(recallTool).toBeDefined();
    expect(statsTool).toBeDefined();
    expect(recallTool?.approval).toBe("read");
    expect(statsTool?.approval).toBe("read");

    expect(h.commands.has("compact")).toBe(false);
    expect(h.commands.has("omp-vcc")).toBe(true);
    expect(h.commands.has("pi-vcc")).toBe(true);
    expect(h.commands.has("vcc-recall")).toBe(true);
    expect(h.commands.has("pi-vcc-recall")).toBe(true);
    expect(h.commands.has("vcc-stats")).toBe(true);
    expect(h.commands.has("vcc-config")).toBe(true);

    // Real @oh-my-pi/omptype/zod schemas validate arguments cleanly
    const recallParams = recallTool?.parameters as { safeParse: (v: unknown) => { success: boolean } };
    const statsParams = statsTool?.parameters as { safeParse: (v: unknown) => { success: boolean } };
    expect(recallParams.safeParse({ query: "auth", scope: "branch", page: 1, mode: "hybrid" }).success).toBe(true);
    expect(recallParams.safeParse({ mode: "touched", scope: "all" }).success).toBe(true);
    expect(recallParams.safeParse({ scope: "invalid-scope" }).success).toBe(false);
    expect(statsParams.safeParse({ history: true }).success).toBe(true);
    expect(statsParams.safeParse({}).success).toBe(true);
  });

  test("Scenario 2c: ensureToolPairSafeCutIndex snaps out of completed multi-toolCall/toolResult spans", async () => {
    const { collectLiveMessages, ensureToolPairSafeCutIndex } = await import("../src/hooks/before-compact");
    const branch = [
      makeUserEntry("u1", null, "First task"),
      makeAssistantToolCallEntry("a1", "u1", [
        { id: "c1", name: "read", arguments: { path: "a.ts" } },
        { id: "c2", name: "read", arguments: { path: "b.ts" } },
      ]),
      makeToolResultEntry("tr1", "a1", "c1", "read", "content a"),
      makeToolResultEntry("tr2", "tr1", "c2", "read", "content b"),
      makeAssistantTextEntry("a2", "tr2", "Done reading both files."),
    ];
    const live = collectLiveMessages(branch);
    // Proposing to cut at tr1 (idx 2) or tr2 (idx 3) must snap back to a1 (idx 1)
    expect(ensureToolPairSafeCutIndex(live, 2)).toBe(1);
    expect(ensureToolPairSafeCutIndex(live, 3)).toBe(1);
    // Cutting after the completed group at a2 (idx 4) is already safe
    expect(ensureToolPairSafeCutIndex(live, 4)).toBe(4);
  });

  test("session_before_tree summarizes abandoned branch when userWantsSummary & summarizeBranches are true", async () => {
    await withTempConfigAsync({ summarizeBranches: true }, async () => {
      const h = createMockPi();
      ompVccExtension(h.pi);

      const entries = [
        makeUserEntry("u1", null, "Explore caching strategies with Redis"),
        makeAssistantToolCallEntry("a1", "u1", [
          { id: "tc1", name: "edit", arguments: { path: "src/cache.ts", oldText: "a", newText: "b" } },
        ]),
        makeToolResultEntry("tr1", "a1", "tc1", "edit", "Edited src/cache.ts"),
        makeAssistantTextEntry("a2", "tr1", "Benchmarked Redis LRU vs in-memory cache."),
      ];
      const { ctx } = createMockContext({ branch: entries, entries });

      const skipped = await h.emit(
        "session_before_tree",
        {
          type: "session_before_tree",
          preparation: {
            targetId: "u1",
            oldLeafId: "a2",
            commonAncestorId: "u1",
            entriesToSummarize: entries,
            userWantsSummary: false,
          },
          signal: new AbortController().signal,
        },
        ctx,
      );
      expect(skipped).toBeUndefined();

      const res = await h.emit(
        "session_before_tree",
        {
          type: "session_before_tree",
          preparation: {
            targetId: "u1",
            oldLeafId: "a2",
            commonAncestorId: "u1",
            entriesToSummarize: entries,
            userWantsSummary: true,
          },
          signal: new AbortController().signal,
        },
        ctx,
      );
      expect(res?.summary?.summary).toContain("src/cache.ts");
      expect(res?.summary?.summary).toContain("Redis");
    });
  });
});
