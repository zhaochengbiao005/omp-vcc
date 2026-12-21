export type RecallScope = "branch" | "all";
export type RecallMode = "hybrid" | "touched";

const SCOPE_RE = /\bscope:(branch|lineage|active|all)\b/i;
const MODE_RE = /\bmode:(hybrid|touched)\b/i;

export const normalizeRecallScope = (scope?: unknown): RecallScope =>
  typeof scope === "string" && scope.trim().toLowerCase() === "all" ? "all" : "branch";

export const normalizeRecallMode = (mode?: unknown): RecallMode =>
  typeof mode === "string" && mode.trim().toLowerCase() === "touched" ? "touched" : "hybrid";

export const parseRecallScope = (text: string): { scope: RecallScope; text: string } => {
  const match = text.match(SCOPE_RE);
  return {
    scope: normalizeRecallScope(match?.[1]),
    text: text.replace(new RegExp(SCOPE_RE.source, "gi"), "").replace(/\s+/g, " ").trim(),
  };
};

export const parseRecallMode = (text: string): { mode: RecallMode; text: string } => {
  const match = text.match(MODE_RE);
  return {
    mode: normalizeRecallMode(match?.[1]),
    text: text.replace(new RegExp(MODE_RE.source, "gi"), "").replace(/\s+/g, " ").trim(),
  };
};
