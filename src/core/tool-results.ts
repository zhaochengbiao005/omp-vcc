export interface CallOutcome {
  isError: boolean;
  /** Absent for a call that was aborted/errored before running. */
  message?: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * How each tool call part ended. A result comes before the next assistant
 * message; past it, the same id belongs to a later call. Calls that share an
 * id within a message take its results in order, as Pi/omp records them.
 * Calls of an aborted or errored assistant message never ran (`isError: true`).
 * Any other call without a result has no entry: how it ended is unknown.
 */
export const outcomesByCall = (messages: readonly unknown[]): Map<unknown, CallOutcome> => {
  const outcomes = new Map<unknown, CallOutcome>();
  let open = new Map<string, Record<string, unknown>[]>();
  for (const raw of messages) {
    if (!isRecord(raw)) continue;
    if (raw.role === "assistant") {
      open = new Map();
      const content = raw.content;
      if (!Array.isArray(content)) continue;
      const neverRan = raw.stopReason === "aborted" || raw.stopReason === "error";
      for (const part of content) {
        if (!isRecord(part) || part.type !== "toolCall") continue;
        if (neverRan) {
          outcomes.set(part, { isError: true });
          continue;
        }
        if (typeof part.id !== "string") continue;
        const waiting = open.get(part.id);
        if (waiting) waiting.push(part);
        else open.set(part.id, [part]);
      }
      continue;
    }
    if (raw.role !== "toolResult" || typeof raw.toolCallId !== "string") continue;
    const waiting = open.get(raw.toolCallId) ?? [];
    const at = waiting.findIndex((part) => part.name === raw.toolName);
    if (at < 0) continue;
    const [part] = waiting.splice(at, 1);
    outcomes.set(part, { isError: raw.isError === true, message: raw });
  }
  return outcomes;
};
