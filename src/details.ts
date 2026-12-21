import type { BudgetCutKind, CompactionReason } from "./types";

export const OMP_VCC_COMPACTOR_ID = "omp-vcc" as const;

export interface OmpVccCompactionDetails {
  compactor: typeof OMP_VCC_COMPACTOR_ID;
  /** Version 2 = session-global `#N` refs matching recall index space. */
  version: 2;
  sections: string[];
  sourceMessageCount: number;
  previousSummaryUsed: boolean;
  reason?: CompactionReason;
  willRetry?: boolean;
  tokensAfterEst?: number;
  summaryTokensEst?: number;
  keptTokensEst?: number;
  keptUserTurns?: number;
  totalUserTurns?: number;
}

export interface CompactionStats {
  sessionId?: string;
  timestamp: number;
  tokensBefore: number;
  tokensAfterEst: number;
  tokensAfter?: number;
  tokensSavedEst: number;
  tokensSaved?: number;
  savedPercentEst: number;
  savedPercent?: number;
  summaryTokensEst: number;
  summaryChars: number;
  summarized: number;
  kept: number;
  keptUserTurns: number;
  totalUserTurns: number;
  requestedKeepUserTurns: number;
  keepUserTurnsExplicit: boolean;
  keepFallbackToCompactAll: boolean;
  budgetCut?: BudgetCutKind;
  keptTokensEst: number;
  smartKeepAdjusted?: boolean;
  smartFromKeep?: number;
  reason?: CompactionReason;
  willRetry?: boolean;
}
