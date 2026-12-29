export interface CallOutcome {
  isError: boolean;
  message?: Record<string, unknown>;
  known: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Pair assistant tool calls with their own following tool results. */
export const outcomesByCall = (messages: readonly unknown[]): Map<unknown, CallOutcome> => {
  const outcomes = new Map<unknown, CallOutcome>();
  let open = new Map<string, Record<string, unknown>[]>();
  const markUnfinished = () => {
    for (const waiting of open.values()) {
      for (const part of waiting) outcomes.set(part, { isError: true, known: true });
    }
    open = new Map();
  };
  for (const raw of messages) {
    if (!isRecord(raw)) continue;
    if (raw.role === "assistant") {
      markUnfinished();
      const content = raw.content;
      const neverRan = raw.stopReason === "aborted" || raw.stopReason === "error";
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (!isRecord(part) || part.type !== "toolCall" || typeof part.id !== "string") continue;
        if (neverRan) { outcomes.set(part, { isError: true, known: true }); continue; }
        const waiting = open.get(part.id) ?? [];
        waiting.push(part);
        open.set(part.id, waiting);
      }
      continue;
    }
    if (raw.role !== "toolResult" || typeof raw.toolCallId !== "string") continue;
    const waiting = open.get(raw.toolCallId) ?? [];
    const at = waiting.findIndex((part) => part.name === raw.toolName);
    if (at < 0) continue;
    const [part] = waiting.splice(at, 1);
    outcomes.set(part, { isError: raw.isError === true, message: raw, known: true });
  }
  markUnfinished();
  return outcomes;
};
