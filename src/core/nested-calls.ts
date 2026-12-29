import type { NestedCall, NormalizedBlock } from "../types";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Extract nested calls recorded on a toolResult message:
 * 1. Upstream Pi `msg.nestedCalls.calls`
 * 2. omp 19.8.15 `msg.details.toolCommands` (embedded bash tool dispatches)
 * 3. omp 19.8.15 `msg.details.changes` (embedded bash/eval file edit/write dispatches)
 */
export const nestedCallsOf = (msg: unknown): NestedCall[] => {
  if (!isRecord(msg) || msg.role !== "toolResult") return [];
  const out: NestedCall[] = [];

  // 1. Upstream Pi nestedCalls
  const piCalls = isRecord(msg.nestedCalls) ? msg.nestedCalls.calls : undefined;
  if (Array.isArray(piCalls)) {
    for (const call of piCalls) {
      if (!isRecord(call) || typeof call.name !== "string" || !call.name) continue;
      out.push({
        name: call.name,
        args: isRecord(call.arguments) ? call.arguments : {},
        ...(call.status === "error" || call.status === "unfinished" ? { status: call.status } : {}),
        ...(typeof call.error === "string" && call.error ? { error: call.error } : {}),
      });
    }
  }

  // 2 & 3. omp 19.8.15 BashToolDetails / EvalToolDetails toolCommands & changes
  const details = isRecord(msg.details) ? msg.details : undefined;
  if (details) {
    const dispatches: unknown[] = [];
    if (Array.isArray(details.toolCommands)) dispatches.push(...details.toolCommands);
    if (Array.isArray(details.changes)) dispatches.push(...details.changes);

    for (const dispatch of dispatches) {
      if (!isRecord(dispatch) || typeof dispatch.tool !== "string" || !dispatch.tool) continue;
      if (dispatch.mode === "help") continue;
      const args = isRecord(dispatch.args) ? { ...dispatch.args } : {};
      // 19.8.15 stores the wrapped tool result in \`inner\`. Use its file
      // targets when the dispatch itself has no path arguments.
      const inner = isRecord(dispatch.inner) ? dispatch.inner : undefined;
      const innerPaths = [inner?.path, inner?.resolvedPath, inner?.sourcePath, inner?.move]
        .filter((path): path is string => typeof path === "string" && path.trim() !== "");
      if (innerPaths.length > 0 && !args.path && !args.file_path && !args.filePath && !args.file && !args.paths && !args.files) {
        args.path = innerPaths[0];
        if (innerPaths.length > 1) args.paths = innerPaths;
      }
      const exitCode = typeof dispatch.exitCode === "number" ? dispatch.exitCode : undefined;
      out.push({
        name: dispatch.tool,
        args,
        ...(exitCode !== undefined && exitCode !== 0 ? { status: "error" as const } : {}),
      });
    }
  }

  return out;
};

/** True when Pi reported that nested call recording was incomplete. */
export const nestedRecordIncomplete = (msg: unknown): boolean =>
  isRecord(msg) && isRecord(msg.nestedCalls) && msg.nestedCalls.complete === false;

/**
 * Extract extra file paths reported on toolResult `details` (e.g. omp 19.8.15
 * `ast_edit` `details.files` and `details.fileReplacements[].path`).
 */
export const extractResultFiles = (msg: unknown): string[] => {
  if (!isRecord(msg) || msg.role !== "toolResult" || !isRecord(msg.details)) return [];
  const details = msg.details;
  const files: string[] = [];
  const add = (p: unknown) => {
    if (typeof p === "string" && p.trim() !== "" && !files.includes(p)) files.push(p);
  };
  if (Array.isArray(details.files)) {
    for (const f of details.files) add(f);
  }
  if (Array.isArray(details.fileReplacements)) {
    for (const item of details.fileReplacements) {
      if (isRecord(item)) {
        add(item.path);
        add(item.sourcePath);
        add(item.resolvedPath);
        add(item.move);
      }
    }
  }
  for (const key of ["path", "resolvedPath", "sourcePath", "move"] as const) add(details[key]);
  if (Array.isArray(details.editedPaths)) {
    for (const path of details.editedPaths) add(path);
  }
  if (Array.isArray(details.perFileResults)) {
    for (const item of details.perFileResults) {
      if (!isRecord(item)) continue;
      add(item.path);
      add(item.sourcePath);
      add(item.move);
    }
  }
  return files;
};

/**
 * Every tool call an entry holds, for recall: the calls of an assistant
 * message, or the nested/embedded calls recorded on a tool result.
 */
export const toolCallsOf = (msg: unknown): { name: string; arguments: Record<string, unknown> }[] => {
  if (!isRecord(msg)) return [];
  if (msg.role === "toolResult") return nestedCallsOf(msg).map((c) => ({ name: c.name, arguments: c.args }));
  if (!Array.isArray(msg.content)) return [];
  return msg.content.flatMap((part) =>
    isRecord(part) && part.type === "toolCall"
      ? [{ name: typeof part.name === "string" ? part.name : "", arguments: isRecord(part.arguments) ? part.arguments : {} }]
      : [],
  );
};

/**
 * Expand tool calls with their nested calls as peer tool_call blocks under
 * the parent's `#N` so extractors (files, commits, tracked commands) see them.
 */
export const withNestedCalls = (blocks: NormalizedBlock[]): NormalizedBlock[] =>
  blocks.flatMap((b): NormalizedBlock[] =>
    b.kind === "tool_call" && b.nested?.length
      ? [
          b,
          ...b.nested.map(
            (n): NormalizedBlock => ({
              kind: "tool_call",
              name: n.name,
              args: n.args,
              sourceIndex: b.sourceIndex,
              result: {
                text: n.error ?? b.result?.text ?? "",
                isError: Boolean(n.status),
                ...(b.nested && b.nested.length > 1 ? { shared: true } : {}),
              },
            }),
          ),
        ]
      : [b],
  );
