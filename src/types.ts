export type CompactionReason = "manual" | "threshold" | "overflow" | "idle" | "incomplete";

export type BudgetCutKind = "no_anchor" | "oversized_tail";

export interface FileOps {
  readFiles?: string[];
  modifiedFiles?: string[];
  createdFiles?: string[];
}

/**
 * A tool call another tool made while it ran:
 * - Pi-style `nestedCalls.calls` on a toolResult
 * - omp 19.8.15 `details.toolCommands` (embedded bash tool commands)
 * - omp 19.8.15 `details.changes` (embedded bash/eval file edits/writes)
 */
export interface NestedCall {
  name: string;
  args: Record<string, unknown>;
  status?: "error" | "unfinished";
  error?: string;
}

export type NormalizedBlock =
  | { kind: "user"; text: string; sourceIndex?: number; injected?: boolean }
  | { kind: "assistant"; text: string; sourceIndex?: number }
  | {
      kind: "tool_call";
      name: string;
      args: Record<string, unknown>;
      sourceIndex?: number;
      nested?: NestedCall[];
      result?: { text: string; isError: boolean; shared?: boolean };
      /** Concise paired result summary (used e.g. for `task` subagent outputs). */
      resultSummary?: string;
      /** Extra file paths reported by tool result details (e.g. `ast_edit` `details.files`). */
      resultFiles?: string[];
    }
  | { kind: "tool_result"; name: string; text: string; sourceIndex?: number; isError?: boolean }
  | { kind: "bash"; command: string; output: string; exitCode: number | undefined; sourceIndex?: number }
  | { kind: "python"; code: string; output: string; exitCode: number | undefined; sourceIndex?: number };

export interface SessionEntryLike {
  type: string;
  id: string;
  parentId: string | null;
  timestamp?: string;
  message?: unknown;
  customType?: string;
  content?: unknown;
  display?: boolean;
  details?: unknown;
  attribution?: string;
  excludeFromContext?: boolean;
  summary?: string;
  shortSummary?: string;
  firstKeptEntryId?: string;
  tokensBefore?: number;
  tokensAfter?: number;
  fromId?: string;
  fromExtension?: boolean;
}
