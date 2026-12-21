export const OMP_VCC_COMPACT_INSTRUCTION = "__omp_vcc__";
export const PI_VCC_COMPACT_INSTRUCTION = "__pi_vcc__";

const KEEP_TOKEN_RE = /^keep:(\d+)$/i;

export interface ParsedCompactionArgs {
  followUpPrompt: string;
  keepUserTurns: number | null;
  keepUserTurnsExplicit: boolean;
}

const parseKeepUserTurns = (raw: string): number => {
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : Number.MAX_SAFE_INTEGER;
};

export const parseKeepAndPrompt = (args?: string): ParsedCompactionArgs => {
  const trimmed = args?.trim() ?? "";
  if (!trimmed) return { followUpPrompt: "", keepUserTurns: null, keepUserTurnsExplicit: false };

  const startMatch = trimmed.match(/^keep:(\d+)(?:\s+|$)([\s\S]*)$/i);
  if (startMatch) {
    return {
      followUpPrompt: startMatch[2].trim(),
      keepUserTurns: parseKeepUserTurns(startMatch[1]),
      keepUserTurnsExplicit: true,
    };
  }

  const parts = trimmed.split(/\s+/);
  const endMatch = parts[parts.length - 1].match(KEEP_TOKEN_RE);
  if (endMatch) {
    return {
      followUpPrompt: trimmed.slice(0, trimmed.length - parts[parts.length - 1].length).trim(),
      keepUserTurns: parseKeepUserTurns(endMatch[1]),
      keepUserTurnsExplicit: true,
    };
  }

  return { followUpPrompt: trimmed, keepUserTurns: null, keepUserTurnsExplicit: false };
};

export const buildOmpVccCustomInstructions = (keepUserTurns: number | null): string => {
  if (keepUserTurns == null) return OMP_VCC_COMPACT_INSTRUCTION;
  return `${OMP_VCC_COMPACT_INSTRUCTION} keep:${keepUserTurns}`;
};

export const buildPiVccCustomInstructions = (keepUserTurns: number | null): string => {
  if (keepUserTurns == null) return PI_VCC_COMPACT_INSTRUCTION;
  return `${PI_VCC_COMPACT_INSTRUCTION} keep:${keepUserTurns}`;
};

export const isExplicitVccInstruction = (customInstructions?: string): boolean => {
  const trimmed = customInstructions?.trim();
  if (!trimmed) return false;
  return (
    trimmed === OMP_VCC_COMPACT_INSTRUCTION ||
    trimmed.startsWith(`${OMP_VCC_COMPACT_INSTRUCTION} `) ||
    trimmed === PI_VCC_COMPACT_INSTRUCTION ||
    trimmed.startsWith(`${PI_VCC_COMPACT_INSTRUCTION} `)
  );
};
