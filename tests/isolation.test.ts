import { describe, expect, test } from "bun:test";
import ompVccExtension from "../index";
import { MAX_STATS_HISTORY } from "../src/core/state";
import {
  createMockContext,
  createMockPi,
  makeAssistantTextEntry,
  makePreparation,
  makeUserEntry,
  withTempConfigAsync,
} from "./helpers";

describe("Scenario 3: Strict multi-agent & concurrent session state isolation", () => {
  test("Two factory instances (main session vs /task subagent) have zero cross-talk", async () => {
    await withTempConfigAsync({ overrideDefaultCompaction: true, smartKeepTail: false }, async () => {
      const mainHarness = createMockPi();
      const subHarness = createMockPi();
      ompVccExtension(mainHarness.pi);
      ompVccExtension(subHarness.pi);

      const mainBranch = [
        makeUserEntry("mu1", null, "Main session task alpha"),
        makeAssistantTextEntry("ma1", "mu1", "Main work done"),
        makeUserEntry("mu2", "ma1", "Main follow-up"),
        makeAssistantTextEntry("ma2", "mu2", "Main follow-up done"),
      ];
      const subBranch = [
        makeUserEntry("su1", null, "Subagent explore task beta"),
        makeAssistantTextEntry("sa1", "su1", "Subagent work done"),
        makeUserEntry("su2", "sa1", "Subagent step two"),
        makeAssistantTextEntry("sa2", "su2", "Subagent step two done"),
      ];

      const { ctx: mainCtx } = createMockContext({
        sessionId: "sess-main",
        branch: mainBranch,
        agentKind: "main",
        agentId: "Main",
        compactImpl: async (inst) => {
          await mainHarness.emit(
            "session_before_compact",
            {
              type: "session_before_compact",
              preparation: makePreparation({ tokensBefore: 120_000 }),
              branchEntries: mainBranch,
              customInstructions: typeof inst === "string" ? inst : undefined,
              signal: new AbortController().signal,
            },
            mainCtx,
          );
        },
      });

      const { ctx: subCtx } = createMockContext({
        sessionId: "sess-sub-explore",
        branch: subBranch,
        hasUI: false,
        mode: "print",
        agentKind: "sub",
        agentId: "0-Explore",
      });

      // Trigger explicit /omp-vcc keep:0 on main
      await mainHarness.runCommand("omp-vcc", "keep:0", mainCtx);

      // Subagent has NOT compacted yet — must report no compactions (no leaked stats from main)
      const subStatsBefore = await subHarness.executeTool("vcc_stats", {}, subCtx);
      expect(subStatsBefore.content[0].text).toContain("No compactions yet");

      // Now subagent compacts with default keep:1 (must NOT see main's staged keep:0!)
      const subCompactRes = await subHarness.emit(
        "session_before_compact",
        {
          type: "session_before_compact",
          preparation: makePreparation({ tokensBefore: 42_000 }),
          branchEntries: subBranch,
          signal: new AbortController().signal,
        },
        subCtx,
      );
      expect(subCompactRes?.compaction?.firstKeptEntryId).toBe("su2");

      const mainStats = await mainHarness.executeTool("vcc_stats", {}, mainCtx);
      const subStatsAfter = await subHarness.executeTool("vcc_stats", {}, subCtx);

      expect(mainStats.content[0].text).toContain("120.0k");
      expect(mainStats.content[0].text).not.toContain("42.0k");
      expect(subStatsAfter.content[0].text).toContain("42.0k");
      expect(subStatsAfter.content[0].text).not.toContain("120.0k");
    });
  });

  test("Concurrent sessions sharing one factory instance remain isolated by sessionId and cap history at 50", async () => {
    await withTempConfigAsync({ overrideDefaultCompaction: true, smartKeepTail: false }, async () => {
      const h = createMockPi();
      ompVccExtension(h.pi);

      const branchA = [
        makeUserEntry("au1", null, "Session A turn 1"),
        makeAssistantTextEntry("aa1", "au1", "Session A reply 1"),
        makeUserEntry("au2", "aa1", "Session A turn 2"),
        makeAssistantTextEntry("aa2", "au2", "Session A reply 2"),
      ];
      const branchB = [
        makeUserEntry("bu1", null, "Session B turn 1"),
        makeAssistantTextEntry("ba1", "bu1", "Session B reply 1"),
        makeUserEntry("bu2", "ba1", "Session B turn 2"),
        makeAssistantTextEntry("ba2", "bu2", "Session B reply 2"),
      ];

      const { ctx: ctxA } = createMockContext({ sessionId: "session-A", branch: branchA });
      const { ctx: ctxB } = createMockContext({ sessionId: "session-B", branch: branchB });

      // Run 55 compactions on session A, 2 on session B
      for (let i = 0; i < 55; i++) {
        await h.emit(
          "session_before_compact",
          {
            type: "session_before_compact",
            preparation: makePreparation({ tokensBefore: 10_000 + i * 100 }),
            branchEntries: branchA,
            signal: new AbortController().signal,
          },
          ctxA,
        );
      }
      for (let i = 0; i < 2; i++) {
        await h.emit(
          "session_before_compact",
          {
            type: "session_before_compact",
            preparation: makePreparation({ tokensBefore: 99_000 + i * 100 }),
            branchEntries: branchB,
            signal: new AbortController().signal,
          },
          ctxB,
        );
      }

      const statsA = await h.executeTool("vcc_stats", { history: true }, ctxA);
      const statsB = await h.executeTool("vcc_stats", { history: true }, ctxB);

      const rowsA = statsA.content[0].text.split("\n").filter((l: string) => /^\| \d+ \|/.test(l));
      const rowsB = statsB.content[0].text.split("\n").filter((l: string) => /^\| \d+ \|/.test(l));

      expect(rowsA.length).toBe(MAX_STATS_HISTORY);
      expect(rowsB.length).toBe(2);
      expect(statsB.content[0].text).toContain("99.1k");
      expect(statsA.content[0].text).not.toContain("99.1k");

      // Shutdown clears closure state cleanly
      await h.emit("session_shutdown", { type: "session_shutdown" }, ctxA);
      const afterShutdown = await h.executeTool("vcc_stats", {}, ctxA);
      expect(afterShutdown.content[0].text).toContain("No compactions yet");
    });
  });
});
