export const DEFAULT_CHARS_PER_TOKEN = 4;
export const MIN_CHARS_PER_TOKEN = 2;
export const MAX_CHARS_PER_TOKEN = 6;

export type TokenEstimateMode = "heuristic" | "calibrated";

export interface TokenEstimateCalibration {
  mode: TokenEstimateMode;
  charsPerToken: number;
  sourceChars?: number;
  sourceTokens?: number;
  rawCharsPerToken?: number;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

export const calibrateCharsPerToken = (
  sourceChars: number,
  sourceTokens: number | undefined,
): TokenEstimateCalibration => {
  if (!sourceTokens || sourceTokens <= 0 || sourceChars <= 0) {
    return { mode: "heuristic", charsPerToken: DEFAULT_CHARS_PER_TOKEN };
  }

  const rawCharsPerToken = sourceChars / sourceTokens;
  if (!Number.isFinite(rawCharsPerToken) || rawCharsPerToken <= 0) {
    return { mode: "heuristic", charsPerToken: DEFAULT_CHARS_PER_TOKEN };
  }

  return {
    mode: "calibrated",
    charsPerToken: clamp(rawCharsPerToken, MIN_CHARS_PER_TOKEN, MAX_CHARS_PER_TOKEN),
    sourceChars,
    sourceTokens,
    rawCharsPerToken,
  };
};

export const estimateTokensFromChars = (
  chars: number,
  charsPerToken = DEFAULT_CHARS_PER_TOKEN,
): number => Math.ceil(chars / charsPerToken);

/** Mirrors pi-agent-core estimateTokens heuristic (~1200 tokens at 4 chars/token). */
export const IMAGE_CONTENT_CHARS = 4800;

const safeJsonStringify = (value: unknown): string => {
  try {
    return JSON.stringify(value ?? "") ?? "";
  } catch {
    return "";
  }
};

export const estimateMessageContentChars = (content: unknown): number => {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  return content.reduce((sum: number, part: unknown) => {
    if (!part || typeof part !== "object") return sum;
    const p = part as Record<string, unknown>;
    switch (p.type) {
      case "text":
        return sum + (typeof p.text === "string" ? p.text.length : 0);
      case "thinking":
        return sum + (typeof p.thinking === "string" ? p.thinking.length : 0);
      case "toolCall": {
        const args = p.arguments ?? p.input;
        const argLength = typeof args === "string" ? args.length : safeJsonStringify(args).length;
        return sum + (typeof p.name === "string" ? p.name.length : 0) + argLength;
      }
      case "toolResult": {
        const c = p.content;
        return sum + (typeof c === "string" ? c.length : safeJsonStringify(c).length);
      }
      case "image":
        return sum + IMAGE_CONTENT_CHARS;
      default:
        return sum + (typeof p.text === "string" ? p.text.length : 0);
    }
  }, 0);
};

/** Estimate total character length for any omp 19.8.15 AgentMessage shape. */
export const estimateAgentMessageChars = (message: unknown): number => {
  if (!message || typeof message !== "object") return 0;
  const m = message as Record<string, unknown>;
  switch (m.role) {
    case "bashExecution":
      return (typeof m.command === "string" ? m.command.length : 0) +
        (typeof m.output === "string" ? m.output.length : 0);
    case "pythonExecution":
      return (typeof m.code === "string" ? m.code.length : 0) +
        (typeof m.output === "string" ? m.output.length : 0);
    case "branchSummary":
    case "compactionSummary":
      return typeof m.summary === "string" ? m.summary.length : 0;
    case "fileMention":
      if (!Array.isArray(m.files)) return 0;
      return m.files.reduce((sum: number, f: unknown) => {
        if (!f || typeof f !== "object") return sum;
        const file = f as Record<string, unknown>;
        return sum + (typeof file.path === "string" ? file.path.length : 0) +
          (typeof file.content === "string" ? file.content.length : 0);
      }, 0);
    default:
      return estimateMessageContentChars(m.content);
  }
};

export const estimateMessageContentTokens = (
  content: unknown,
  charsPerToken = DEFAULT_CHARS_PER_TOKEN,
): number => estimateTokensFromChars(estimateMessageContentChars(content), charsPerToken);

export const estimateAgentMessageTokens = (
  message: unknown,
  charsPerToken = DEFAULT_CHARS_PER_TOKEN,
): number => estimateTokensFromChars(estimateAgentMessageChars(message), charsPerToken);
