import { describe, expect, test } from "bun:test";
import ompVccExtension from "../index";
import { compileRanked } from "../src/core/summarize";
import { collectLiveMessages } from "../src/hooks/before-compact";
import {
  createMockContext,
  createMockPi,
  makeAssistantTextEntry,
  makeAssistantToolCallEntry,
  makeBashExecutionEntry,
  makePreparation,
  makeResetBoundaryEntry,
  makeToolResultEntry,
  makeUserEntry,
  withTempConfigAsync,
} from "./helpers";

describe("Scenario 5: omp 19.8.15 native tools (ast_edit, lsp, grep, find, python/eval, task, bashExecution) and reset_boundary", () => {
  test("extracts files, commands, commits, and subagent summaries from omp native tools", () => {
    const messages = [
      { role: "user", content: "Refactor auth handlers with ast_edit, lsp, python, task, and bash" },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc-ast",
            name: "ast_edit",
            arguments: {
              ops: [{ pat: "oldAuth($X)", out: "newAuth($X)" }],
              paths: ["src/auth/login.ts", "src/auth/refresh.ts"],
            },
          },
          {
            type: "toolCall",
            id: "tc-lsp-read",
            name: "lsp",
            arguments: { action: "diagnostics", file: "src/auth/types.ts" },
          },
          {
            type: "toolCall",
            id: "tc-lsp-write",
            name: "lsp",
            arguments: { action: "rename", file: "src/auth/session.ts", symbol: "uid", new_name: "userId", apply: true },
          },
          {
            type: "toolCall",
            id: "tc-grep",
            name: "grep",
            arguments: { pattern: "verifyToken", path: "src/middleware/guard.ts" },
          },
          {
            type: "toolCall",
            id: "tc-find",
            name: "find",
            arguments: { path: "src/routes" },
          },
          {
            type: "toolCall",
            id: "tc-py",
            name: "python",
            arguments: {
              language: "py",
              title: "Generate test fixtures",
              code: 'with open("tests/fixtures.json", "w") as f:\n    f.write("{}")',
            },
          },
          {
            type: "toolCall",
            id: "tc-task",
            name: "task",
            arguments: { agent: "reviewer", task: "Audit auth token expiry edge cases" },
          },
          {
            type: "toolCall",
            id: "tc-bash",
            name: "bash",
            arguments: { command: "kubectl apply -f k8s/auth.yaml" },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "tc-ast",
        toolName: "ast_edit",
        content: [{ type: "text", text: "Replaced 4 occurrences" }],
        details: { files: ["src/auth/login.ts", "src/auth/refresh.ts", "src/auth/extra.ts"] },
        isError: false,
      },
      {
        role: "toolResult",
        toolCallId: "tc-lsp-read",
        toolName: "lsp",
        content: [{ type: "text", text: "0 errors" }],
        isError: false,
      },
      {
        role: "toolResult",
        toolCallId: "tc-lsp-write",
        toolName: "lsp",
        content: [{ type: "text", text: "Renamed symbol across 1 file" }],
        isError: false,
      },
      {
        role: "toolResult",
        toolCallId: "tc-grep",
        toolName: "grep",
        content: [{ type: "text", text: "1 match" }],
        isError: false,
      },
      {
        role: "toolResult",
        toolCallId: "tc-find",
        toolName: "find",
        content: [{ type: "text", text: "src/routes/auth.ts" }],
        isError: false,
      },
      {
        role: "toolResult",
        toolCallId: "tc-py",
        toolName: "python",
        content: [{ type: "text", text: "ok" }],
        details: {
          changes: [
            { tool: "write", mode: "execute", exitCode: 0, args: { path: "tests/generated.json" } },
          ],
        },
        isError: false,
      },
      {
        role: "toolResult",
        toolCallId: "tc-task",
        toolName: "task",
        content: [{ type: "text", text: "Review completed" }],
        details: {
          results: [
            { id: "0-Reviewer", agent: "reviewer", exitCode: 0, output: "No critical expiry bugs found." },
          ],
        },
        isError: false,
      },
      {
        role: "toolResult",
        toolCallId: "tc-bash",
        toolName: "bash",
        content: [{ type: "text", text: "deployment.apps/auth configured" }],
        details: {
          toolCommands: [
            { tool: "edit", mode: "execute", exitCode: 0, args: { path: "k8s/auth.yaml" } },
          ],
        },
        isError: false,
      },
      {
        role: "bashExecution",
        command: 'git commit -m "feat(auth): migrate to newAuth"',
        output: "[main 1a2b3c4] feat(auth): migrate to newAuth",
        exitCode: 0,
      },
      {
        role: "pythonExecution",
        code: 'print("smoke check passed")',
        output: "smoke check passed",
        exitCode: 0,
      },
    ];

    const summary = compileRanked({
      messages,
      trackCommands: ["kubectl", "task"],
    });

    // Files And Changes: ast_edit + lsp write + python + details.changes + lsp read + grep + find
    expect(summary).toContain("src/auth/login.ts");
    expect(summary).toContain("src/auth/refresh.ts");
    expect(summary).toContain("src/auth/extra.ts");
    expect(summary).toContain("src/auth/session.ts");
    expect(summary).toContain("tests/fixtures.json");
    expect(summary).toContain("tests/generated.json");
    expect(summary).toContain("k8s/auth.yaml");
    expect(summary).toContain("src/auth/types.ts");
    expect(summary).toContain("src/middleware/guard.ts");
    expect(summary).toContain("src/routes");

    // Commits from bashExecution
    expect(summary).toContain("[Commits]");
    expect(summary).toContain("1a2b3c4: feat(auth): migrate to newAuth");

    // Tracked Commands: kubectl + task
    expect(summary).toContain("[Tracked Commands]");
    expect(summary).toContain("kubectl apply -f k8s/auth.yaml");
    expect(summary).toContain("0-Reviewer");

    // Brief contains task subagent outcome summary & pythonExecution
    expect(summary).toContain("No critical expiry bugs found.");
    expect(summary).toContain('$py print("smoke check passed")');
  });

  test("reset_boundary (/clear) strictly drops pre-reset entries and stale previousSummary", async () => {
    await withTempConfigAsync({ overrideDefaultCompaction: true, smartKeepTail: false }, async () => {
      const h = createMockPi();
      ompVccExtension(h.pi);

      const branch = [
        makeUserEntry("old-u1", null, "Legacy secret project SECRET_PRE_CLEAR_TOKEN"),
        makeAssistantToolCallEntry("old-a1", "old-u1", [
          { id: "tc-old", name: "edit", arguments: { path: "src/legacy-before-clear.ts", oldText: "a", newText: "b" } },
        ]),
        makeToolResultEntry("old-tr1", "old-a1", "tc-old", "edit", "Edited"),
        makeBashExecutionEntry("old-b1", "old-tr1", 'git commit -m "old commit before clear"', "[main aaaaaaa] old commit before clear"),
        // /clear boundary!
        makeResetBoundaryEntry("reset-1", "old-b1"),
        // Post-reset conversation
        makeUserEntry("new-u1", "reset-1", "Start fresh feature: payment webhooks"),
        makeAssistantToolCallEntry("new-a1", "new-u1", [
          { id: "tc-new", name: "write", arguments: { path: "src/webhooks/stripe.ts", content: "export const handle = () => {};" } },
        ]),
        makeToolResultEntry("new-tr1", "new-a1", "tc-new", "write", "Wrote src/webhooks/stripe.ts"),
        // Excluded !! bash execution must also be omitted from live compaction
        makeBashExecutionEntry("new-excl", "new-tr1", "echo EXCLUDED_BANG_BANG", "EXCLUDED_BANG_BANG", 0, true),
        makeUserEntry("new-u2", "new-excl", "Add signature validation"),
        makeAssistantTextEntry("new-a2", "new-u2", "Added HMAC signature verification."),
      ];

      // collectLiveMessages must only include entries strictly after reset-1 (and skip excludeFromContext)
      const live = collectLiveMessages(branch);
      expect(live.map((x) => x.entry.id)).toEqual(["new-u1", "new-a1", "new-tr1", "new-u2", "new-a2"]);

      const { ctx } = createMockContext({ branch, entries: branch });
      const res = await h.emit(
        "session_before_compact",
        {
          type: "session_before_compact",
          preparation: makePreparation({
            tokensBefore: 30_000,
            previousSummary: "[Files And Changes]\n- Modified: src/stale-from-before-clear.ts\n\n---\n\n[user]\nOld pre-clear summary",
          }),
          branchEntries: branch,
          signal: new AbortController().signal,
        },
        ctx,
      );

      expect(res?.compaction).toBeDefined();
      const summary: string = res.compaction.summary;
      expect(summary).toContain("src/webhooks/stripe.ts");
      expect(summary).toContain("payment webhooks");
      expect(summary).not.toContain("SECRET_PRE_CLEAR_TOKEN");
      expect(summary).not.toContain("legacy-before-clear.ts");
      expect(summary).not.toContain("old commit before clear");
      expect(summary).not.toContain("stale-from-before-clear.ts");
      expect(summary).not.toContain("EXCLUDED_BANG_BANG");
      expect(res.compaction.details.previousSummaryUsed).toBe(false);
    });
  });
});
