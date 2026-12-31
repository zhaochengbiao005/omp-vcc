# omp-vcc

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/zhaochengbiao005/mitnc/blob/main/LICENSE)

Algorithmic, zero-LLM conversation compaction and lossless recall engine ported from `sting8k/pi-vcc` (VCC, arXiv:2603.29678) for **`@oh-my-pi/pi-coding-agent` v19.9.1+**.

## Highlights

- **Zero-LLM Compaction**: Deterministic `normalize → filter-noise → build-sections → rank → format` pipeline with incremental multi-compaction merging (`[Files And Changes]`, `[Commits]`, `[Tracked Commands]`, `[User Messages]`, ranked brief transcript, and `shortSummary`).
- **Safe Pass-Through Contract**: When `overrideDefaultCompaction: false` or `ctx.model.provider` matches `skipForProviders` (case-insensitive), `session_before_compact` returns `undefined` (never `{ cancel: true }`), allowing omp's `compaction.methodOrder` fallback chain to run without silent context overflow.
- **omp Native Compaction Paths**:
  - `compaction.midTurnEnabled`: Protects atomic `toolCall ↔ toolResult` pairs and in-flight tool calls from split cuts.
  - `compaction.idleEnabled`: Guards all UI calls with `ctx.hasUI && ctx.mode === "tui"` and never emits spurious continuation prompts.
  - `reset_boundary` (`/clear`): Drops pre-reset entries and stale summaries cleanly.
  - `session_before_tree`: Summarizes abandoned branches when `summarizeBranches: true` and `preparation.userWantsSummary` is true.
- **Zero Module-Level Mutable State**: All runtime state (per-session stats up to 50 records, staged `/omp-vcc` options, active auto-compaction trigger reason) lives inside the extension factory closure partitioned by `sessionId`, isolating concurrent sessions and `/task`/`/explore`/`/reviewer` subagents.
- **Memory-First Lossless Recall**: `vcc_recall` and `vcc_stats` use host-injected `pi.zod` with `approval: "read"` (zero third-party runtime dependencies). `vcc_recall` reads directly from `ctx.sessionManager.getBranch()` / `getEntries()` (working seamlessly on in-memory sessions with no JSONL file on disk), with streaming JSONL fallback.
- **omp Native Tool Extractors**: Recognizes `read`, `write`, `edit`, `ast_edit`, `lsp`, `grep`, `find`/`glob`, `python`/`eval` (including `details.mediaPaths`), `bash`/`bashExecution`, `task` subagents, and embedded `details.toolCommands` / `details.changes` / `nestedCalls`.
- **Cross-Platform**: Uses `node:path` and `node:os` (`os.tmpdir()`) everywhere, with Windows drive-letter and POSIX path normalization.

## Local Installation (`omp plugin link`)

Link this directory directly into omp 19.9.1+:

```sh
omp plugin link /path/to/omp-vcc
```

On Windows (PowerShell):

```powershell
omp plugin link "f:\project\创造\omp-vcc"
```

Verify the plugin status:

```sh
omp plugin list
omp plugin doctor
```

## Tools & Slash Commands

| Surface | Name | Purpose |
|---|---|---|
| LLM Tool (`approval: "read"`) | `vcc_recall` | Search (`query`, regex → BM25/TF-IDF fallback), exact `#N` lookup, `#N:path` drill-down, `range`, `expand`, `mode: "touched"`, `scope: "branch" \| "all"`, `page` |
| LLM Tool (`approval: "read"`) | `vcc_stats` | Session-scoped compaction savings and history (max 50 entries) |
| Slash Command | `/omp-vcc [keep:N] [focus]` (`/pi-vcc`) | Trigger VCC compaction via host `ctx.compact(...)` |
| Slash Command | `/vcc-recall [query] [scope:all] [page:N]` (`/pi-vcc-recall`) | Search/inspect session history from the TUI |
| Slash Command | `/vcc-stats [history\|all]` | Display compaction savings summary/table |
| Slash Command | `/vcc-config` | Show effective configuration and per-key source |

## Configuration

Priority (highest → lowest):
1. `OMP_VCC_CONFIG_PATH` (explicit JSON config file)
2. Runtime `ctx.settings` / host plugin settings (`omp-plugins.lock.json` & `.omp/plugin-overrides.json`)
3. Default config file (`$OMP_DIR/omp-vcc/config.json` → `~/.omp/omp-vcc/config.json`)
4. Built-in defaults

```json
{
  "overrideDefaultCompaction": true,
  "summarizeBranches": true,
  "smartKeepTail": true,
  "debug": false,
  "skipForProviders": [],
  "skipCustomTypes": [],
  "trackCommands": []
}
```

## Development & Verification

```sh
bun install --ignore-scripts
bun run typecheck
bun test
```

## License

Licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE) (`LicenseRef-MITNC-1.0`).

