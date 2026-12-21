import type { NormalizedBlock } from "../types";
import { withNestedCalls } from "../core/nested-calls";
import { capItems } from "../core/format";

const MAX_ENTRY_CHARS = 80;

const unquotedSeparators = (cmd: string): number[] => {
  const seps: number[] = [];
  let quote: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "\\") i++;
    else if (c === "'" || c === '"') quote = c;
    else if (c === "#" && (i === 0 || /[\s;&|(]/.test(cmd[i - 1]))) {
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++;
    } else if (c === "&" && (cmd[i - 1] === ">" || cmd[i - 1] === "<" || cmd[i + 1] === ">")) {
      continue;
    } else if (c === ";" || c === "&" || c === "|" || c === "\n") {
      seps.push(i);
    }
  }
  return seps;
};

const captureEntry = (text: string): string => {
  const seps = unquotedSeparators(text);
  const cut = seps.length ? text.slice(0, seps[0]) : text;
  return cut.trim();
};

const WRAPPERS = new Set(["sudo", "env", "nohup", "time", "command"]);
const WRAPPER_VALUE_FLAGS: Record<string, RegExp> = {
  sudo: /^-[ugpCDRT]$/,
  env: /^-[uS]$/,
};

const tokenAt = (cmd: string, pos: number): [string, number] => {
  while (pos < cmd.length && (cmd[pos] === " " || cmd[pos] === "\t")) pos++;
  const t = cmd.slice(pos).match(/^\S+/)?.[0] ?? "";
  return [t, pos];
};

const skipToCommand = (cmd: string, pos: number): number => {
  for (;;) {
    const [tok, at] = tokenAt(cmd, pos);
    if (!tok) return at;
    if (/^[A-Za-z_]\w*=/.test(tok)) {
      pos = at + tok.length;
      continue;
    }
    if (!WRAPPERS.has(tok)) return at;
    pos = at + tok.length;
    for (;;) {
      const [flag, fat] = tokenAt(cmd, pos);
      if (!flag.startsWith("-")) break;
      pos = fat + flag.length;
      if (WRAPPER_VALUE_FLAGS[tok]?.test(flag)) {
        const [value, vat] = tokenAt(cmd, pos);
        pos = vat + value.length;
      }
    }
  }
};

const findTopLevelInvocations = (cmd: string, name: string): number[] => {
  const bounds = [0, ...unquotedSeparators(cmd).map((i) => i + 1)];
  const starts: number[] = [];
  for (const bound of bounds) {
    const pos = skipToCommand(cmd, bound);
    if (!cmd.startsWith(name, pos)) continue;
    const after = cmd[pos + name.length];
    if (after === undefined || /\s/.test(after)) starts.push(bound);
  }
  return starts;
};

const SSH_BOOL_FLAG = /^-[46ACfGgKkMNTtVvXxYynaq]+$/;

const sshRemoteCommand = (afterSsh: string): string | undefined => {
  const tokens = [...afterSsh.matchAll(/\S+/g)];
  let i = 0;
  while (i < tokens.length && tokens[i][0].startsWith("-")) {
    i += SSH_BOOL_FLAG.test(tokens[i][0]) ? 1 : 2;
  }
  const target = tokens[i];
  if (!target) return undefined;
  const rest = afterSsh.slice(target.index! + target[0].length).trim();
  return rest || undefined;
};

export interface TrackedCommandActivity {
  byCommand: Map<string, Set<string>>;
}

const pushItem = (byCommand: Map<string, Set<string>>, name: string, item: string): void => {
  const set = byCommand.get(name);
  if (!set || !item) return;
  if (set.has(item)) set.delete(item);
  set.add(item);
};

const summarizeTaskTrackedEntry = (b: Extract<NormalizedBlock, { kind: "tool_call" }>): string => {
  const agent = typeof b.args.agent === "string" ? b.args.agent : "task";
  const desc =
    typeof b.args.task === "string"
      ? b.args.task
      : typeof b.args.context === "string"
        ? b.args.context
        : Array.isArray(b.args.tasks)
          ? `${b.args.tasks.length} subtasks`
          : "";
  const head = desc ? `task(${agent}) ${desc}` : `task(${agent})`;
  return b.resultSummary ? `${head} -> ${b.resultSummary}` : head;
};

/**
 * Scans bash tool calls, omp `bashExecution` blocks, nested calls, and
 * optionally `task` / `python` invocations for configured `trackCommands`.
 */
export const extractTrackedCommands = (
  blocks: NormalizedBlock[],
  trackCommands: readonly string[],
): TrackedCommandActivity => {
  const byCommand = new Map<string, Set<string>>();
  if (trackCommands.length === 0) return { byCommand };
  for (const name of trackCommands) byCommand.set(name, new Set());

  const trackSsh = trackCommands.includes("ssh");
  const trackTask = trackCommands.includes("task");
  const trackPython = trackCommands.includes("python") || trackCommands.includes("python3");

  for (const b of withNestedCalls(blocks)) {
    if (b.kind === "tool_call" && b.name.toLowerCase() === "task" && trackTask) {
      pushItem(byCommand, "task", summarizeTaskTrackedEntry(b));
      continue;
    }

    if (b.kind === "python" && trackPython) {
      const firstLine = b.code.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
      if (firstLine) {
        const key = trackCommands.includes("python") ? "python" : "python3";
        pushItem(byCommand, key, `python: ${firstLine}`);
      }
      continue;
    }

    let cmd = "";
    if (b.kind === "bash") {
      cmd = b.command;
    } else if (b.kind === "tool_call" && /^bash$/i.test(b.name)) {
      cmd = typeof b.args.command === "string" ? b.args.command : "";
    } else {
      continue;
    }
    if (!cmd) continue;

    for (const name of trackCommands) {
      for (const startAt of findTopLevelInvocations(cmd, name)) {
        const item = captureEntry(cmd.slice(startAt).trim());
        if (item) pushItem(byCommand, name, item);
      }
    }

    if (trackSsh) {
      for (const bound of findTopLevelInvocations(cmd, "ssh")) {
        const seg = cmd.slice(bound);
        const remote = sshRemoteCommand(seg.slice(skipToCommand(seg, 0) + 3));
        if (!remote) continue;
        const unquoted = remote.replace(/['"]/g, "");
        for (const name of trackCommands) {
          if (name === "ssh") continue;
          for (const startAt2 of findTopLevelInvocations(unquoted, name)) {
            const item = captureEntry(unquoted.slice(startAt2).trim());
            if (item) pushItem(byCommand, name, item);
          }
        }
      }
    }
  }

  return { byCommand };
};

export const COMMAND_SEPARATOR = " | ";
export const COMMANDS_PER_NAME = 10;

const renderEntry = (entry: string): string => {
  const line = entry.replace(/\s+/g, " ").replaceAll(COMMAND_SEPARATOR, " \\| ");
  return line.length > MAX_ENTRY_CHARS ? `${line.slice(0, MAX_ENTRY_CHARS)}…` : line;
};

export const formatTrackedCommands = (act: TrackedCommandActivity): string[] => {
  const lines: string[] = [];
  for (const [name, entries] of act.byCommand) {
    if (entries.size > 0) {
      lines.push(`${name}: ${capItems([...entries].map(renderEntry), COMMANDS_PER_NAME, COMMAND_SEPARATOR)}`);
    }
  }
  return lines;
};
