import { describe, expect, test } from "bun:test";
import { compile, compileRanked } from "../src/core/summarize";
import { loadMessagesFromEntries } from "../src/core/load-messages";
import { buildGlobalIndexById } from "../src/core/global-indices";
import { succeededFileOps } from "../src/core/file-ops";
import { extractFiles } from "../src/extract/files";
import { normalize } from "../src/core/normalize";
import { openRecallView, runRecall } from "../src/core/recall-run";
import { parseToolRequest } from "../src/core/recall-request";
import { registerBeforeCompactHook } from "../src/hooks/before-compact";
import { createSessionStateStore } from "../src/core/state";
import { createMockContext, createMockPi, makePreparation, withTempConfigAsync, type MockSessionEntry } from "./helpers";

const call = (id: string, name: string, args: Record<string, unknown>) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});
const bash = (id: string, command: string) => call(id, "bash", { command });
const calls = (...content: unknown[]) => ({
  role: "assistant",
  content,
  stopReason: "toolUse",
  timestamp: 0,
});
const result = (toolCallId: string, toolName: string, text = "done", isError = false, extra: Record<string, unknown> = {}) => ({
  role: "toolResult",
  toolCallId,
  toolName,
  content: [{ type: "text", text }],
  isError,
  timestamp: 0,
  ...extra,
});
const script = (
  id: string,
  nested: [name: string, args: Record<string, unknown>, status: string, error?: string][],
  text = "done",
  isError = false,
) => [
  calls(call(id, "codemode", { code: "run()" })),
  result(id, "codemode", text, isError, {
    nestedCalls: {
      calls: nested.map(([name, args, status, error], i) => ({
        id: `${id}/${i}`,
        name,
        arguments: args,
        status,
        error,
      })),
      complete: true,
    },
  }),
];

const section = (summary: string, title: string): string[] =>
  summary
    .split(`[${title}]\n`)[1]
    ?.split("\n\n")[0]
    .split("\n")
    .filter((l) => l.startsWith("- ")) ?? [];

const commitsOf = (...messages: unknown[]) =>
  section(compile({ messages: [{ role: "user", content: "commit it" }, ...messages] }), "Commits");

const filesOf = (...messages: unknown[]) =>
  section(compile({ messages: [{ role: "user", content: "change it" }, ...messages] }), "Files And Changes");

const COMMIT = 'git commit -m "add orders"';
const FAILED = "\n\nCommand exited with code 1";

describe("pi-vcc v0.13.2 sync regressions (PR #79 & PR #82)", () => {
  test("pairs each bash call with its own result, keeps unpaired calls unknown, and excludes failed file calls", () => {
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

    // Reused call id across assistant messages: earlier unpaired call stays hashless (not dropped as error)
    expect(
      commitsOf(
        calls(bash("a", COMMIT)),
        calls(bash("a", "git rev-parse --short HEAD")),
        result("a", "bash", "abc0123"),
      ),
    ).toEqual(["- add orders"]);

    // Shared call id within one assistant message takes results in order
    expect(
      commitsOf(
        calls(bash("a", "git rev-parse --short HEAD"), bash("a", COMMIT)),
        result("a", "bash", "abc0123"),
        result("a", "bash", "[main def4567] add orders"),
      ),
    ).toEqual(["- def4567: add orders"]);

    // Aborted assistant calls count as failed
    expect(filesOf({ ...calls(call("a", "edit", { path: "/app/x.ts" })), stopReason: "aborted" })).toEqual([]);
  });

  test("handles failed calls, cut subjects (>=40 chars), wrapped subjects, push ranges, and 40-char hashes", () => {
    const failed = (command: string, output: string) =>
      commitsOf(calls(bash("a", command)), result("a", "bash", output + FAILED, true));
    const okBash = (command: string, output: string) =>
      commitsOf(calls(bash("a", command)), result("a", "bash", output, false));

    // Failed commit not made is dropped even if earlier log line exists
    expect(failed(`git log --oneline -1; ${COMMIT}`, "abc0123 set up the project\nnothing to commit")).toEqual([]);
    // Commit made before push failed is kept (incl. branch name with bracket)
    expect(failed(`${COMMIT} && git push`, "[bug]fix def4567] add orders\nerror: failed to push")).toEqual([
      "- def4567: add orders",
    ]);
    // Cut subject >= 40 chars kept; short cut dropped
    const longCmd = "git commit -qm 'add orders and invoices to the monthly CSV export' && git log --oneline -1 && git push";
    expect(failed(longCmd, "def4567 add orders and invoices to the monthly CSV...")).toEqual([
      "- def4567: add orders and invoices to the monthly CSV export",
    ]);
    expect(failed(longCmd, "abc1234 add orders...")).toEqual([]);

    // Wrapped subject over multiple lines + shell escapes + paren subjects
    expect(failed("git commit -m 'add orders\nand invoices' && git push", "[main def4567] add orders and invoices")).toEqual([
      "- def4567: add orders",
    ]);
    expect(failed('git commit -m "fix \\$PATH" && git push', "[main def4567] fix $PATH")).toEqual([
      "- def4567: fix \\$PATH",
    ]);
    expect(failed("git commit -qm '(cli) add' && git log --oneline -1 && git push", "def4567 (cli) add")).toEqual([
      "- def4567: (cli) add",
    ]);

    // git push range (incl. slash branch `feat/x -> feat/x`) accepted; fetch/merge/diff rejected
    const quietPush = (output: string) => okBash("git commit -qm 'add orders' && git push", output);
    expect(quietPush("   9ad3ffb..16054d1  main       -> origin/main\n   9ad3ffb..ee70492  feat/x -> feat/x")).toEqual([
      "- ee70492: add orders",
    ]);
    expect(quietPush("   9ad3ffb..16054d1  main       -> origin/main")).toEqual(["- add orders"]);
    expect(quietPush("Updating 9ad3ffb..16054d1\nFast-forward")).toEqual(["- add orders"]);

    // Own commit line with 40-char hash takes matching short hash if present, never unrelated hash
    expect(
      okBash(
        "git rev-parse --short HEAD; git commit -qm 'add orders'; git log -1 --format='%H %s'",
        "abc1234\nee70492496099293e7a4dd0324cac613907cd028 add orders",
      ),
    ).toEqual(["- add orders"]);
    expect(
      okBash(
        "git commit -qm 'add orders' && git log -1 --format='%H %s' && git log -1 --oneline",
        "ee70492496099293e7a4dd0324cac613907cd028 add orders\nee70492 add orders",
      ),
    ).toEqual(["- ee70492: add orders"]);
  });

  test("isolates failed nested calls from script output and consumes shared script lines once per commit", () => {
    // Failed nested call must NOT match another call's output in parent script result
    expect(
      commitsOf(
        ...script(
          "s",
          [
            ["bash", { command: COMMIT }, "error", "nothing to commit"],
            ["bash", { command: "git log" }, "ok"],
          ],
          "abc0123 add orders",
        ),
      ),
    ).toEqual([]);

    // Unfinished nested call counts as failed
    expect(commitsOf(...script("s", [["bash", { command: COMMIT }, "unfinished"]], "cancelled", true))).toEqual([]);

    // Duplicate subjects in one script consume separate output lines
    expect(
      commitsOf(
        ...script(
          "s",
          [
            ["bash", { command: "git commit -m 'add'" }, "ok"],
            ["bash", { command: "git commit -m 'add'" }, "ok"],
          ],
          "[main abc1234] add\n[main def5678] add",
        ),
      ),
    ).toEqual(["- abc1234: add", "- def5678: add"]);

    // JSON-printed script output assigns each commit its own hash
    const printed = JSON.stringify(["abc1234 add orders", "def4567 add invoices"]);
    expect(
      commitsOf(
        ...script(
          "s",
          [
            ["bash", { command: "git commit -qm 'add orders' && git log -1 --oneline" }, "ok"],
            ["bash", { command: "git commit -qm 'add invoices' && git log -1 --oneline" }, "ok"],
          ],
          printed,
        ),
      ),
    ).toEqual(["- abc1234: add orders", "- def4567: add invoices"]);
  });

  test("succeededFileOps drops failed/unfinished calls and moves failed-edit read files to readFiles", () => {
    const messages = [
      { role: "user", content: "change it" },
      calls(call("r", "read", { path: "/app/x.ts" })),
      result("r", "read", "ok", false),
      ...script("s", [["edit", { path: "/app/x.ts" }, "unfinished"]], "cancelled", true),
      calls(call("ae", "ast_edit", { paths: ["/app/y.ts"] })),
      result("ae", "ast_edit", "no match", true),
    ];
    const fileOps = {
      read: new Set<string>(),
      written: new Set<string>(),
      edited: new Set(["/app/x.ts", "/app/y.ts"]),
    };
    expect(succeededFileOps(fileOps, messages)).toEqual({
      readFiles: ["/app/x.ts"],
      modifiedFiles: [],
    });
  });

  test("keeps hidden !! / $$ / excluded custom_message out of recall and does not anchor ext messages to hidden entries", () => {
    const entries = [
      { type: "custom_message", id: "c1", parentId: null, customType: "handoff", content: "handoff note 9931" },
      {
        type: "message",
        id: "b1",
        parentId: "c1",
        message: { role: "bashExecution", command: "echo secret-bash", output: "secret-bash", exitCode: 0, excludeFromContext: true },
      },
      { type: "message", id: "m1", parentId: "b1", message: { role: "user", content: "Hello." } },
      {
        type: "message",
        id: "p1",
        parentId: "m1",
        message: { role: "pythonExecution", code: "print('secret-py')", output: "secret-py", exitCode: 0, excludeFromContext: true },
      },
      { type: "custom_message", id: "c2", parentId: "p1", customType: "job-done", content: "warmup 4477 finished" },
      {
        type: "custom_message",
        id: "c3",
        parentId: "c2",
        customType: "ui-only",
        content: "ui-only-secret",
        excludeFromContext: true,
      },
      { type: "message", id: "m2", parentId: "c3", message: { role: "assistant", content: [{ type: "text", text: "Hi." }] } },
    ];

    const loaded = loadMessagesFromEntries(entries, false, undefined, { skipTypes: [] });
    // b1=#0 (hidden), m1=#1 (shown), p1=#2 (hidden), m2=#3 (shown); c1 & c2 anchor onto #1, c3 is excluded
    expect(loaded.rendered.map((e) => [e.index, e.role])).toEqual([
      [1, "ext:handoff"],
      [1, "user"],
      [1, "ext:job-done"],
      [3, "assistant"],
    ]);
    expect(loaded.rendered.some((e) => e.summary.includes("secret-bash") || e.summary.includes("secret-py") || e.summary.includes("ui-only-secret"))).toBe(false);

    const refs = buildGlobalIndexById(entries);
    expect(["c1", "m1", "c2", "m2"].map((id) => refs.get(id))).toEqual([1, 1, 1, 3]);
    expect(refs.has("c3")).toBe(false);

    // Full recall view checks query, range, and expand never surface hidden entries
    const tsEntries = entries.map((e) => ({ timestamp: "2026-12-31T00:00:00.000Z", ...e })) as MockSessionEntry[];
    const { ctx } = createMockContext({ branch: tsEntries, entries: tsEntries });
    const view = openRecallView({ sessionManager: ctx.sessionManager, scope: "branch", skipCustomTypes: [] });
    const hints = { outOfRange: () => "", nextPage: () => "" };
    const expanded = runRecall(parseToolRequest({ expand: [1] }), view, hints);
    expect(expanded).toContain("handoff note 9931");
    expect(expanded).toContain("Hello.");
    expect(expanded).toContain("warmup 4477 finished");
    expect(expanded).not.toContain("secret-bash");
    expect(expanded).not.toContain("secret-py");
    expect(expanded).not.toContain("ui-only-secret");
    const searchHidden = runRecall(parseToolRequest({ query: "secret-bash" }), view, hints);
    expect(searchHidden).toContain("No matches");
    expect(searchHidden).not.toContain("echo secret-bash");
    const rangeAll = runRecall(parseToolRequest({ range: [0, 10] }), view, hints);
    expect(rangeAll).not.toMatch(/^#0\b/m);
    expect(rangeAll).not.toMatch(/^#2\b/m);
    expect(rangeAll).not.toContain("secret-bash");
    expect(rangeAll).not.toContain("secret-py");
    expect(rangeAll).not.toContain("ui-only-secret");
    expect(runRecall(parseToolRequest({ expand: [0] }), view, hints)).toContain("Cannot expand indices");
  });

  test("recognizes omp 19.9.1 eval details.mediaPaths, resolved/moved edit paths, and post-clear fileOps isolation", async () => {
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
      { role: "assistant", content: [{ type: "toolCall", id: "ev", name: "eval", arguments: { code: "media.image.gen(...)" } }] },
      {
        role: "toolResult",
        toolCallId: "ev",
        toolName: "eval",
        isError: false,
        content: [{ type: "text", text: "saved image" }],
        details: {
          mediaPaths: ["artifacts/hero.png", "artifacts/voice.mp3"],
          changes: [{ tool: "write", mode: "execute", exitCode: 0, inner: { resolvedPath: "generated.ts" } }],
        },
      },
    ]);
    const files = extractFiles(blocks);
    expect(files.modified.has("old.ts")).toBe(true);
    expect(files.modified.has("new.ts")).toBe(true);
    expect(files.modified.has("artifacts/hero.png")).toBe(true);
    expect(files.modified.has("artifacts/voice.mp3")).toBe(true);
    expect(files.modified.has("generated.ts")).toBe(true);
    expect(files.created.has("generated.ts")).toBe(true);

    // Pre-reset succeeded edit does not mask a post-reset failed edit in preparation.fileOps
    await withTempConfigAsync({ overrideDefaultCompaction: true, smartKeepTail: false }, async () => {
      const harness = createMockPi();
      registerBeforeCompactHook(harness.pi, createSessionStateStore());
      const ts = "2026-12-31T00:00:00.000Z";
      const entries: MockSessionEntry[] = [
        { type: "message", id: "pre1", parentId: null, timestamp: ts, message: { role: "user", content: "before clear" } },
        { type: "message", id: "pre2", parentId: "pre1", timestamp: ts, message: calls(call("e1", "edit", { path: "src/app.ts" })) },
        { type: "message", id: "pre3", parentId: "pre2", timestamp: ts, message: result("e1", "edit", "ok", false) },
        { type: "reset_boundary", id: "rb1", parentId: "pre3", timestamp: ts },
        { type: "message", id: "m1", parentId: "rb1", timestamp: ts, message: { role: "user", content: "after clear" } },
        { type: "message", id: "m2", parentId: "m1", timestamp: ts, message: calls(call("e2", "edit", { path: "src/app.ts" })) },
        { type: "message", id: "m3", parentId: "m2", timestamp: ts, message: result("e2", "edit", "failed", true) },
        { type: "message", id: "m4", parentId: "m3", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "could not edit" }] } },
        { type: "message", id: "m5", parentId: "m4", timestamp: ts, message: { role: "user", content: "next turn" } },
        { type: "message", id: "m6", parentId: "m5", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
      ];
      const { ctx } = createMockContext({ branch: entries, entries });
      const res = await harness.emit(
        "session_before_compact",
        {
          preparation: makePreparation({
            tokensBefore: 1000,
            fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set(["src/app.ts"]) },
          }),
          branchEntries: entries,
          signal: new AbortController().signal,
        },
        ctx,
      );
      const comp = (res as { compaction?: { summary: string } })?.compaction;
      expect(comp).toBeDefined();
      expect(section(comp!.summary, "Files And Changes")).toEqual([]);
    });
  });
});
