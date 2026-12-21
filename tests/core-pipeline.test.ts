import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import ompVccExtension, {
  compileRanked,
  getDebugSnapshotPath,
  loadSettingsWithSources,
  resolveSmartKeepUserTurns,
} from "../index";
import { extractFiles } from "../src/extract/files";
import { shortPath } from "../src/core/format-recall";
import {
  createMockContext,
  createMockPi,
  makeAssistantTextEntry,
  makeUserEntry,
} from "./helpers";

describe("Core pipeline, incremental merge, smartKeepTail, settings precedence, and cross-platform paths", () => {
  test("incremental multi-compaction merge retains structured sections without duplicating recall note", () => {
    const first = compileRanked({
      messages: [
        { role: "user", content: "Implement login endpoint in src/login.ts" },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "c1", name: "write", arguments: { path: "src/login.ts", content: "export {}" } }],
        },
        { role: "toolResult", toolCallId: "c1", toolName: "write", content: [{ type: "text", text: "ok" }] },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: 'git commit -m "feat: add login"' } }],
        },
        { role: "toolResult", toolCallId: "c2", toolName: "bash", content: [{ type: "text", text: "[main abc1234] feat: add login" }] },
      ],
    });

    const second = compileRanked({
      previousSummary: first,
      messages: [
        { role: "user", content: "Add logout handler in src/logout.ts" },
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "c3", name: "edit", arguments: { path: "src/logout.ts", oldText: "a", newText: "b" } }],
        },
        { role: "toolResult", toolCallId: "c3", toolName: "edit", content: [{ type: "text", text: "ok" }] },
      ],
    });

    expect(second).toContain("src/login.ts");
    expect(second).toContain("src/logout.ts");
    expect(second).toContain("abc1234: feat: add login");
    expect(second).toContain("Implement login endpoint");
    expect(second).toContain("Add logout handler");
    // Recall note appears exactly once (not stacked)
    const noteMatches = second.match(/Use `vcc_recall`/g) ?? [];
    expect(noteMatches.length).toBe(1);
  });

  test("smartKeepTail expands default keep:1 when tail < 5k tokens up to 25k, while explicit keep:N wins", () => {
    const branch = [
      makeUserEntry("u1", null, "First turn " + "a".repeat(2000)),
      makeAssistantTextEntry("a1", "u1", "Reply 1 " + "b".repeat(2000)),
      makeUserEntry("u2", "a1", "Second turn " + "c".repeat(2000)),
      makeAssistantTextEntry("a2", "u2", "Reply 2 " + "d".repeat(2000)),
      makeUserEntry("u3", "a2", "Third turn short"),
      makeAssistantTextEntry("a3", "u3", "Reply 3 short"),
    ];

    const autoSmart = resolveSmartKeepUserTurns({
      branchEntries: branch,
      requestedKeepUserTurns: null,
      explicit: false,
      smartKeepTail: true,
    });
    expect(autoSmart.smartAdjusted).toBe(true);
    expect(autoSmart.keepUserTurns).toBeGreaterThan(1);

    const explicitKeep = resolveSmartKeepUserTurns({
      branchEntries: branch,
      requestedKeepUserTurns: 1,
      explicit: true,
      smartKeepTail: true,
    });
    expect(explicitKeep.smartAdjusted).toBe(false);
    expect(explicitKeep.keepUserTurns).toBe(1);
  });

  test("config precedence: OMP_VCC_CONFIG_PATH > ctx.settings > OMP_DIR default file > defaults, and /vcc-config renders provenance", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "omp-vcc-cfg-"));
    try {
      const ompDir = join(tempRoot, "custom-omp");
      mkdirSync(join(ompDir, "omp-vcc"), { recursive: true });
      writeFileSync(
        join(ompDir, "omp-vcc", "config.json"),
        JSON.stringify({ overrideDefaultCompaction: false, smartKeepTail: false, trackCommands: ["ssh"] }),
        "utf8",
      );

      // 1. OMP_DIR default file + ctx.settings override (ctx.settings overrides OMP_DIR file)
      const view1 = loadSettingsWithSources(
        { settings: { smartKeepTail: true, debug: true } },
        { OMP_DIR: ompDir },
        tempRoot,
      );
      expect(view1.values.overrideDefaultCompaction).toBe(false);
      expect(view1.sources.overrideDefaultCompaction).toBe("env");
      expect(view1.values.smartKeepTail).toBe(true);
      expect(view1.sources.smartKeepTail).toBe("ctx.settings");
      expect(view1.values.debug).toBe(true);
      expect(view1.values.trackCommands).toEqual(["ssh"]);

      // 2. Explicit OMP_VCC_CONFIG_PATH overrides ctx.settings for keys it defines
      const explicitPath = join(tempRoot, "override.json");
      writeFileSync(explicitPath, JSON.stringify({ debug: false, skipForProviders: ["xai"] }), "utf8");
      const view2 = loadSettingsWithSources(
        { settings: { debug: true, smartKeepTail: false } },
        { OMP_VCC_CONFIG_PATH: explicitPath, OMP_DIR: ompDir },
        tempRoot,
      );
      expect(view2.values.debug).toBe(false);
      expect(view2.sources.debug).toBe("env");
      expect(view2.values.smartKeepTail).toBe(false);
      expect(view2.sources.smartKeepTail).toBe("ctx.settings");
      expect(view2.values.skipForProviders).toEqual(["xai"]);

      // 3. /vcc-config command outputs effective config card
      const h = createMockPi();
      ompVccExtension(h.pi);
      const { ctx } = createMockContext({ settings: { smartKeepTail: false } });
      await h.runCommand("vcc-config", "", ctx);
      expect(h.sentMessages.length).toBe(1);
      expect((h.sentMessages[0].message as any).content).toContain("omp-vcc config");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("cross-platform paths: Windows drive-letter common prefix trimming, shortPath, and os.tmpdir() debug path", () => {
    const act = extractFiles([
      { kind: "tool_call", name: "edit", args: { path: "C:\\Users\\dev\\repo\\src\\a.ts" } },
      { kind: "tool_call", name: "read", args: { path: "c:\\Users\\dev\\repo\\src\\b.ts" } },
    ]);
    expect([...act.modified]).toEqual(["a.ts"]);
    expect([...act.read]).toEqual(["b.ts"]);

    expect(shortPath("C:\\Users\\dev\\repo\\src\\index.ts", "c:\\Users\\dev\\repo")).toBe("./src/index.ts");
    expect(shortPath("/workspace/app/src/main.ts", "/workspace/app")).toBe("./src/main.ts");

    const dbgPath = getDebugSnapshotPath();
    expect(dbgPath.startsWith(tmpdir())).toBe(true);
    expect(dbgPath.endsWith(`${sep}omp-vcc-debug.json`)).toBe(true);
  });
});
