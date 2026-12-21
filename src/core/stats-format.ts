import type { CompactionStats } from "../details";
import { DEFAULT_SETTINGS, type OmpVccSettings, type VccConfigView } from "./settings";

export const formatTokens = (n: number): string => {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
};

export const formatCompactionStats = (stats: CompactionStats): string => {
  const before = stats.tokensBefore;
  const after = stats.tokensAfter ?? stats.tokensAfterEst;
  const saved = stats.tokensSaved ?? stats.tokensSavedEst;
  const pct = stats.savedPercent ?? stats.savedPercentEst;
  const savingsPrefix =
    before > 0 && after >= 0
      ? `${formatTokens(before)}→${formatTokens(after)} (${pct}% saved, -${formatTokens(saved)}), `
      : "";

  if (stats.budgetCut) {
    const reason = stats.budgetCut === "no_anchor" ? "no user anchor" : "oversized tail";
    return `omp-vcc: ${savingsPrefix}kept ~${formatTokens(stats.keptTokensEst)} tok tail (mid-turn cut, ${reason}), summarized ${stats.summarized}.`;
  }
  const notes: string[] = [`summarized ${stats.summarized}`];
  if (stats.smartKeepAdjusted) {
    notes.push(`smart-keep ${stats.smartFromKeep ?? 1}→${stats.keptUserTurns}`);
  }
  return `omp-vcc: ${savingsPrefix}kept ${stats.keptUserTurns}/${stats.totalUserTurns} turns, ~${formatTokens(stats.keptTokensEst)} tok (${notes.join(", ")}).`;
};

export const formatStatsTable = (history: readonly CompactionStats[]): string => {
  if (!history.length) return "No compactions yet in this session.";
  const header = "| # | Before → After | Saved | Kept | Summarized | Reason | When |";
  const sep = "|---|---|---|---|---|---|---|";
  const rows = history.map((s, idx) => {
    const before = s.tokensBefore;
    const after = s.tokensAfter ?? s.tokensAfterEst;
    const saved = s.tokensSaved ?? s.tokensSavedEst;
    const pct = s.savedPercent ?? s.savedPercentEst;
    const beforeAfter = `${formatTokens(before)}→${formatTokens(after)}`;
    const savedStr = saved > 0 ? `${formatTokens(saved)} (${pct}%)` : "—";
    const keptStr = `${s.keptUserTurns}/${s.totalUserTurns} turns, ~${formatTokens(s.keptTokensEst)} tok${s.budgetCut ? ` (${s.budgetCut})` : ""}`;
    const reasonStr = s.reason ?? "auto";
    const when = s.timestamp ? new Date(s.timestamp).toISOString().slice(0, 19).replace("T", " ") : "—";
    return `| ${idx + 1} | ${beforeAfter} | ${savedStr} | ${keptStr} | ${s.summarized} | ${reasonStr} | ${when} |`;
  });
  return [header, sep, ...rows].join("\n");
};

export const formatLastStatsDetail = (stats: CompactionStats | null): string => {
  if (!stats) return "No compaction has run yet in this session.";
  const before = stats.tokensBefore;
  const after = stats.tokensAfter ?? stats.tokensAfterEst;
  const saved = stats.tokensSaved ?? stats.tokensSavedEst;
  const pct = stats.savedPercent ?? stats.savedPercentEst;
  const lines = [
    `**Last compaction** (${new Date(stats.timestamp).toISOString()})`,
    `- Before → After: **${formatTokens(before)} → ${formatTokens(after)}** (${pct}% saved, ~${formatTokens(saved)})`,
    `- Summary: ~${formatTokens(stats.summaryTokensEst)} tok (${stats.summaryChars} chars), kept tail ~${formatTokens(stats.keptTokensEst)} tok (${stats.kept} msgs, ${stats.keptUserTurns}/${stats.totalUserTurns} turns)`,
    `- Summarized: ${stats.summarized} messages${stats.smartKeepAdjusted ? ` (smart-keep ${stats.smartFromKeep ?? 1}→${stats.keptUserTurns})` : ""}${stats.budgetCut ? ` · budgetCut:${stats.budgetCut}` : ""}`,
    `- Trigger: reason=${stats.reason ?? "auto"}${stats.willRetry ? " willRetry=true" : ""}`,
  ];
  if (stats.tokensAfter != null && stats.tokensAfter !== stats.tokensAfterEst) {
    lines.push(
      `- Note: estimated after ${formatTokens(stats.tokensAfterEst)} vs host authoritative ${formatTokens(stats.tokensAfter)}`,
    );
  }
  return lines.join("\n");
};

export const formatVccConfigCard = (view: VccConfigView): string => {
  const header = `**omp-vcc config** (\`${view.path}\`)`;
  const status = !view.filePresent
    ? "No config file found — using defaults + runtime overlays."
    : !view.fileValid
      ? `Config file unparseable (${view.readPath ?? view.path}) — using defaults + runtime overlays.`
      : `Source file: ${view.readPath ?? view.path}`;

  const formatValue = (v: unknown): string => {
    if (typeof v === "boolean") return v ? "on" : "off";
    if (Array.isArray(v)) return v.length > 0 ? JSON.stringify(v) : "[]";
    return String(v);
  };

  const lines = (Object.keys(DEFAULT_SETTINGS) as (keyof OmpVccSettings)[]).map(
    (key) => `- ${key}: ${formatValue(view.values[key])} (${view.sources[key]})`,
  );
  return [header, status, ...lines].join("\n");
};
