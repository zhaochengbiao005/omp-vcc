import { describe, expect, test } from "bun:test";
import ompVccExtension from "../index";
import { buildGlobalIndexById } from "../src/core/global-indices";
import {
  createMockContext,
  createMockPi,
  makeAssistantTextEntry,
  makeAssistantToolCallEntry,
  makeCustomMessageEntry,
  makeToolResultEntry,
  makeUserEntry,
  withTempConfigAsync,
} from "./helpers";

describe("Scenario 4: In-memory vcc_recall without disk JSONL, #N lookup, paging, scope, and touched mode", () => {
  test("vcc_recall searches, paginates, resolves #N and #N:path, and lists touched files purely from memory", async () => {
    await withTempConfigAsync({ skipCustomTypes: ["noisy-telemetry"] }, async () => {
      const h = createMockPi();
      ompVccExtension(h.pi);

      // Build a multi-branch in-memory session (sessionFile = undefined!)
      const u0 = makeUserEntry("e0", null, "Design Redis caching architecture with token bucket limiter");
      const a1 = makeAssistantToolCallEntry("e1", "e0", [
        {
          id: "tc-write",
          name: "write",
          arguments: {
            path: "src/cache/redis-store.ts",
            content: [
              "export class RedisStore {",
              "  async get(key: string) { return key; }",
              "  async set(key: string, val: string) { return val; }",
              "}",
            ].join("\n"),
          },
        },
      ]);
      const tr2 = makeToolResultEntry("e2", "e1", "tc-write", "write", "Wrote src/cache/redis-store.ts");
      const extNoise = makeCustomMessageEntry("e-noise", "e2", "noisy-telemetry", "heartbeat ping");
      const extJob = makeCustomMessageEntry("e-job", "e-noise", "async-job", "Background benchmark finished: 42k req/s");

      // Abandoned sibling branch (not in active branch, only in getEntries())
      const altUser = makeUserEntry("e-alt-u", "e2", "Try Memcached fallback cluster instead of Redis");
      const altAsst = makeAssistantTextEntry("e-alt-a", "e-alt-u", "Evaluated Memcached slab allocation.");

      // Active branch continues from e-job with enough entries to test 5/page pagination
      const extra: ReturnType<typeof makeUserEntry>[] = [];
      let prevId = "e-job";
      for (let i = 1; i <= 7; i++) {
        const uid = `u-page-${i}`;
        const aid = `a-page-${i}`;
        extra.push(makeUserEntry(uid, prevId, `Redis shard replication check number ${i}`));
        extra.push(makeAssistantTextEntry(aid, uid, `Confirmed shard ${i} latency under 2ms.`));
        prevId = aid;
      }

      const activeBranch = [u0, a1, tr2, extNoise, extJob, ...extra];
      const allEntries = [u0, a1, tr2, extNoise, extJob, altUser, altAsst, ...extra];

      // Explicitly sessionFile: undefined — NO JSONL on disk!
      const { ctx } = createMockContext({
        sessionId: "mem-only-session",
        sessionFile: undefined,
        branch: activeBranch,
        entries: allEntries,
      });

      // Verify global #N stability: skipCustomTypes filters e-noise while e-job attaches to tr2 (#2)
      const indexMap = buildGlobalIndexById(allEntries, ["noisy-telemetry"]);
      expect(indexMap.get("e0")).toBe(0);
      expect(indexMap.get("e1")).toBe(1);
      expect(indexMap.get("e2")).toBe(2);
      expect(indexMap.get("e-noise")).toBeUndefined();
      expect(indexMap.get("e-job")).toBe(2);
      expect(indexMap.get("e-alt-u")).toBe(3);

      // 1. Keyword/BM25 search with pagination (default 5 per page)
      const page1 = await h.executeTool("vcc_recall", { query: "Redis shard replication", scope: "branch", page: 1 }, ctx);
      const p1Text: string = page1.content[0].text;
      expect(p1Text).toContain("Page 1/");
      expect(p1Text).toContain("Use page:2");

      const page2 = await h.executeTool("vcc_recall", { query: "Redis shard replication", scope: "branch", page: 2 }, ctx);
      expect(page2.content[0].text).toContain("Page 2/");

      // 2. Regex query
      const regexRes = await h.executeTool("vcc_recall", { query: "42k\\s+req/s", scope: "branch" }, ctx);
      expect(regexRes.content[0].text).toContain("42k req/s");
      expect(regexRes.content[0].text).toContain("ext:async-job");

      // 3. Exact #N lookup via query '#0' and expand: [1]
      const ref0 = await h.executeTool("vcc_recall", { query: "#0" }, ctx);
      expect(ref0.content[0].text).toContain("Expanded #0");
      expect(ref0.content[0].text).toContain("token bucket limiter");

      const exp1 = await h.executeTool("vcc_recall", { expand: [1] }, ctx);
      expect(exp1.content[0].text).toContain("write(path=src/cache/redis-store.ts)");
      expect(exp1.content[0].text).toContain("Wrote src/cache/redis-store.ts"); // paired toolResult included

      // 4. File drill-down '#1:redis-store.ts' purely from memory
      const drill = await h.executeTool("vcc_recall", { query: "#1:redis-store.ts:full" }, ctx);
      expect(drill.content[0].text).toContain("File: src/cache/redis-store.ts");
      expect(drill.content[0].text).toContain("export class RedisStore");

      // 5. mode: 'touched'
      const touched = await h.executeTool("vcc_recall", { mode: "touched" }, ctx);
      expect(touched.content[0].text).toContain("redis-store.ts");
      expect(touched.content[0].text).toContain("#1 (write)");

      // 6. scope: 'all' reaches abandoned branch entry while scope: 'branch' falls back explicitly with off-path note
      const allBranchRes = await h.executeTool("vcc_recall", { query: "Memcached slab", scope: "all" }, ctx);
      expect(allBranchRes.content[0].text).toContain("Memcached slab allocation");
      expect(allBranchRes.content[0].text).toContain("scope: all");

      const branchFallback = await h.executeTool("vcc_recall", { query: "Memcached slab", scope: "branch" }, ctx);
      expect(branchFallback.content[0].text).toContain("Nothing on the current conversation branch");
      expect(branchFallback.content[0].text).toContain("Memcached slab allocation");

      // 7. /vcc-recall slash command works without disk file
      await h.runCommand("vcc-recall", "token bucket", ctx);
      expect(h.sentMessages.length).toBe(1);
      expect((h.sentMessages[0].message as any).content).toContain("token bucket limiter");
    });
  });

  test("falls back to streaming JSONL file on disk when in-memory entries are empty", async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "omp-vcc-jsonl-"));
    try {
      const jsonlPath = join(dir, "session.jsonl");
      const lines = [
        JSON.stringify({ type: "session", version: 3, id: "disk-sess", timestamp: new Date().toISOString(), cwd: dir }),
        JSON.stringify(makeUserEntry("d0", null, "Disk fallback query needle: QUARTZ_MARKER_99")),
        JSON.stringify(makeAssistantTextEntry("d1", "d0", "Verified QUARTZ_MARKER_99 persisted on disk.")),
      ];
      writeFileSync(jsonlPath, lines.join("\n") + "\n", "utf8");

      const h = createMockPi();
      ompVccExtension(h.pi);
      const { ctx } = createMockContext({
        sessionId: "disk-sess",
        sessionFile: jsonlPath,
        branch: [],
        entries: [],
      });

      const res = await h.executeTool("vcc_recall", { query: "QUARTZ_MARKER_99", scope: "all" }, ctx);
      expect(res.content[0].text).toContain("QUARTZ_MARKER_99");
      expect(res.content[0].text).toContain("#0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
