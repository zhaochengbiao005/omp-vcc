import { describe, expect, test } from "bun:test";
import { compileRanked } from "../src/core/summarize";
import { loadMessagesFromEntries } from "../src/core/load-messages";
import { extractFiles } from "../src/extract/files";
import { normalize } from "../src/core/normalize";

describe("pi-vcc v0.13.2 sync regressions", () => {
  test("pairs each bash call with its own result and excludes failed file calls", () => {
    const summary = compileRanked({
      messages: [
        { role: "user", content: "work" },
        {
          role: "assistant",
          content: [
            { type: "toolCall", id: "write-failed", name: "write", arguments: { path: "failed.ts", content: "x" } },
            { type: "toolCall", id: "commit", name: "bash", arguments: { command: "git commit -m 'add feature'" } },
            { type: "toolCall", id: "hash", name: "bash", arguments: { command: "git rev-parse HEAD" } },
          ],
        },
        { role: "toolResult", toolCallId: "write-failed", toolName: "write", isError: true, content: [{ type: "text", text: "permission denied" }] },
        { role: "toolResult", toolCallId: "commit", toolName: "bash", content: [{ type: "text", text: "[main abc1234] add feature" }] },
        { role: "toolResult", toolCallId: "hash", toolName: "bash", content: [{ type: "text", text: "deadbee" }] },
      ],
    });

    expect(summary).not.toContain("Modified: failed.ts");
    expect(summary).toContain("abc1234: add feature");
    expect(summary).not.toContain("deadbee: add feature");
  });

  test("keeps hidden !! shell entries out of recall while preserving their index slot", () => {
    const loaded = loadMessagesFromEntries(
      [
        { type: "message", id: "u", parentId: null, message: { role: "user", content: "hello" } },
        { type: "message", id: "hidden", parentId: "u", message: { role: "bashExecution", command: "echo secret", output: "secret", exitCode: 0, excludeFromContext: true } },
        { type: "message", id: "a", parentId: "hidden", message: { role: "assistant", content: [{ type: "text", text: "after" }] } },
      ],
      false,
    );

    expect(loaded.rendered.map((entry) => [entry.index, entry.role])).toEqual([[0, "user"], [2, "assistant"]]);
    expect(loaded.rendered.some((entry) => entry.summary.includes("secret"))).toBe(false);
  });

  test("recognizes omp 19.8.15 resolved and moved edit paths", () => {
    const blocks = normalize([
      { role: "assistant", content: [{ type: "toolCall", id: "edit", name: "edit", arguments: { path: "old.ts" } }] },
      {
        role: "toolResult",
        toolCallId: "edit",
        toolName: "edit",
        isError: false,
        content: [{ type: "text", text: "updated" }],
        details: {
          path: "new.ts",
          sourcePath: "old.ts",
          editedPaths: ["new.ts"],
          perFileResults: [{ path: "new.ts", sourcePath: "old.ts", move: "new.ts" }],
        },
      },
    ]);
    const files = extractFiles(blocks);
    expect(files.modified.has("old.ts")).toBe(true);
    expect(files.modified.has("new.ts")).toBe(true);
  });

  test("uses 19.8.15 nested dispatch inner details for file extraction", () => {
    const blocks = normalize([
      { role: "assistant", content: [{ type: "toolCall", id: "bash", name: "bash", arguments: { command: "write" } }] },
      {
        role: "toolResult",
        toolCallId: "bash",
        toolName: "bash",
        isError: false,
        content: [{ type: "text", text: "ok" }],
        details: {
          changes: [{ tool: "write", mode: "execute", exitCode: 0, inner: { resolvedPath: "generated.ts" } }],
        },
      },
    ]);
    const files = extractFiles(blocks);
    expect(files.modified.has("generated.ts")).toBe(true);
    expect(files.created.has("generated.ts")).toBe(true);
  });
});
