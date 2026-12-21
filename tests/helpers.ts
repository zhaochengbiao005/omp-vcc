import * as zod from "@oh-my-pi/omptype/zod";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionEntry,
  ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface MockSessionEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  message?: Record<string, unknown>;
  customType?: string;
  content?: unknown;
  display?: boolean;
  details?: unknown;
  excludeFromContext?: boolean;
  summary?: string;
  shortSummary?: string;
  firstKeptEntryId?: string;
  tokensBefore?: number;
  tokensAfter?: number;
  fromId?: string;
  fromExtension?: boolean;
}

export interface RecordedSentMessage {
  message: unknown;
  options?: unknown;
}

export interface MockHarness {
  pi: ExtensionAPI;
  handlers: Map<string, Array<(event: any, ctx: any) => any>>;
  tools: Map<string, ToolDefinition<any, any>>;
  commands: Map<string, { description?: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>;
  sentMessages: RecordedSentMessage[];
  sentUserMessages: Array<{ content: unknown; options?: unknown }>;
  emit(eventName: string, event: any, ctx: any): Promise<any>;
  runCommand(name: string, args: string, ctx: ExtensionCommandContext): Promise<void>;
  executeTool(name: string, params: Record<string, unknown>, ctx: ExtensionContext): Promise<any>;
}

export function createMockPi(): MockHarness {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, ToolDefinition<any, any>>();
  const commands = new Map<string, { description?: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const sentMessages: RecordedSentMessage[] = [];
  const sentUserMessages: Array<{ content: unknown; options?: unknown }> = [];

  const pi = {
    zod,
    on(event: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(tool: ToolDefinition<any, any>) {
      tools.set(tool.name, tool);
    },
    registerCommand(
      name: string,
      options: { description?: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
    ) {
      commands.set(name, options);
    },
    sendMessage(message: unknown, options?: unknown) {
      sentMessages.push({ message, options });
    },
    async sendUserMessage(content: unknown, options?: unknown) {
      sentUserMessages.push({ content, options });
    },
  } as unknown as ExtensionAPI;

  const emit = async (eventName: string, event: any, ctx: any) => {
    const list = handlers.get(eventName) ?? [];
    let lastResult: any = undefined;
    for (const fn of list) {
      const res = await fn(event, ctx);
      if (res !== undefined) lastResult = res;
    }
    return lastResult;
  };

  const runCommand = async (name: string, args: string, ctx: ExtensionCommandContext) => {
    const cmd = commands.get(name);
    if (!cmd) throw new Error(`Command not registered: ${name}`);
    await cmd.handler(args, ctx);
  };

  const executeTool = async (name: string, params: Record<string, unknown>, ctx: ExtensionContext) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`Tool not registered: ${name}`);
    return await tool.execute("tc-test", params, undefined, undefined, ctx);
  };

  return { pi, handlers, tools, commands, sentMessages, sentUserMessages, emit, runCommand, executeTool };
}

export interface MockContextOptions {
  sessionId?: string;
  sessionFile?: string | undefined;
  branch?: MockSessionEntry[];
  entries?: MockSessionEntry[];
  cwd?: string;
  hasUI?: boolean;
  mode?: "tui" | "rpc" | "json" | "print";
  provider?: string;
  modelId?: string;
  agentKind?: "main" | "sub";
  agentId?: string;
  settings?: Record<string, unknown>;
  compactImpl?: (instructionsOrOptions?: string | Record<string, unknown>) => Promise<void>;
}

export interface MockContextResult {
  ctx: ExtensionCommandContext & { settings?: Record<string, unknown> };
  notifications: Array<{ message: string; level?: string }>;
  compactCalls: Array<string | Record<string, unknown> | undefined>;
}

export function createMockContext(opts: MockContextOptions = {}): MockContextResult {
  const notifications: Array<{ message: string; level?: string }> = [];
  const compactCalls: Array<string | Record<string, unknown> | undefined> = [];
  const branch = opts.branch ?? [];
  const entries = opts.entries ?? branch;

  const ctx = {
    hasUI: opts.hasUI ?? true,
    mode: opts.mode ?? "tui",
    cwd: opts.cwd ?? process.cwd(),
    model: opts.provider
      ? { provider: opts.provider, id: opts.modelId ?? "test-model" }
      : undefined,
    agent: {
      kind: opts.agentKind ?? "main",
      id: opts.agentId ?? "Main",
      name: opts.agentKind === "sub" ? "task" : "main",
      depth: opts.agentKind === "sub" ? 1 : 0,
    },
    ...(opts.settings !== undefined ? { settings: opts.settings } : {}),
    ui: {
      notify(message: string, level?: "info" | "warning" | "error") {
        notifications.push({ message, level });
      },
    },
    sessionManager: {
      getSessionId: () => opts.sessionId ?? "sess-default",
      getSessionFile: () => opts.sessionFile,
      getBranch: () => branch as unknown as SessionEntry[],
      getEntries: () => entries as unknown as SessionEntry[],
    },
    async compact(instructionsOrOptions?: string | Record<string, unknown>) {
      compactCalls.push(instructionsOrOptions);
      if (opts.compactImpl) {
        await opts.compactImpl(instructionsOrOptions);
      }
    },
  } as unknown as ExtensionCommandContext & { settings?: Record<string, unknown> };

  return { ctx, notifications, compactCalls };
}

export function makeUserEntry(id: string, parentId: string | null, text: string): MockSessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: text, timestamp: Date.now() },
  };
}

export function makeAssistantTextEntry(id: string, parentId: string | null, text: string): MockSessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() },
  };
}

export function makeAssistantToolCallEntry(
  id: string,
  parentId: string | null,
  calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
  text?: string,
): MockSessionEntry {
  const content: Record<string, unknown>[] = [];
  if (text) content.push({ type: "text", text });
  for (const c of calls) {
    content.push({ type: "toolCall", id: c.id, name: c.name, arguments: c.arguments });
  }
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: { role: "assistant", content, timestamp: Date.now() },
  };
}

export function makeToolResultEntry(
  id: string,
  parentId: string | null,
  toolCallId: string,
  toolName: string,
  text: string,
  extra?: { details?: unknown; isError?: boolean; nestedCalls?: unknown },
): MockSessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: {
      role: "toolResult",
      toolCallId,
      toolName,
      content: [{ type: "text", text }],
      isError: extra?.isError ?? false,
      ...(extra?.details !== undefined ? { details: extra.details } : {}),
      ...(extra?.nestedCalls !== undefined ? { nestedCalls: extra.nestedCalls } : {}),
      timestamp: Date.now(),
    },
  };
}

export function makeBashExecutionEntry(
  id: string,
  parentId: string | null,
  command: string,
  output: string,
  exitCode = 0,
  excludeFromContext = false,
): MockSessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: {
      role: "bashExecution",
      command,
      output,
      exitCode,
      cancelled: false,
      truncated: false,
      ...(excludeFromContext ? { excludeFromContext: true } : {}),
      timestamp: Date.now(),
    },
  };
}

export function makeResetBoundaryEntry(id: string, parentId: string | null): MockSessionEntry {
  return {
    type: "reset_boundary",
    id,
    parentId,
    timestamp: new Date().toISOString(),
  };
}

export function makeCustomMessageEntry(
  id: string,
  parentId: string | null,
  customType: string,
  content: string,
  opts?: { display?: boolean; excludeFromContext?: boolean },
): MockSessionEntry {
  return {
    type: "custom_message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    customType,
    content,
    display: opts?.display ?? true,
    ...(opts?.excludeFromContext ? { excludeFromContext: true } : {}),
  };
}

export function makePreparation(overrides: Partial<{
  firstKeptEntryId: string;
  tokensBefore: number;
  previousSummary?: string;
  fileOps?: { read: Set<string>; written: Set<string>; edited: Set<string> };
}> = {}) {
  return {
    firstKeptEntryId: overrides.firstKeptEntryId ?? "",
    messagesToSummarize: [],
    turnPrefixMessages: [],
    recentMessages: [],
    isSplitTurn: false,
    tokensBefore: overrides.tokensBefore ?? 40_000,
    previousSummary: overrides.previousSummary,
    fileOps: overrides.fileOps ?? {
      read: new Set<string>(),
      written: new Set<string>(),
      edited: new Set<string>(),
    },
    settings: { enabled: true, keepRecentTokens: 20_000 },
  };
}

export function withTempConfig<T>(config: Record<string, unknown>, fn: (configPath: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "omp-vcc-test-"));
  const filePath = join(dir, "config.json");
  writeFileSync(filePath, JSON.stringify(config, null, 2), "utf8");
  const prevOmp = process.env.OMP_VCC_CONFIG_PATH;
  const prevPi = process.env.PI_VCC_CONFIG_PATH;
  process.env.OMP_VCC_CONFIG_PATH = filePath;
  delete process.env.PI_VCC_CONFIG_PATH;
  try {
    return fn(filePath);
  } finally {
    if (prevOmp === undefined) delete process.env.OMP_VCC_CONFIG_PATH;
    else process.env.OMP_VCC_CONFIG_PATH = prevOmp;
    if (prevPi === undefined) delete process.env.PI_VCC_CONFIG_PATH;
    else process.env.PI_VCC_CONFIG_PATH = prevPi;
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function withTempConfigAsync<T>(
  config: Record<string, unknown>,
  fn: (configPath: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "omp-vcc-test-"));
  const filePath = join(dir, "config.json");
  writeFileSync(filePath, JSON.stringify(config, null, 2), "utf8");
  const prevOmp = process.env.OMP_VCC_CONFIG_PATH;
  const prevPi = process.env.PI_VCC_CONFIG_PATH;
  process.env.OMP_VCC_CONFIG_PATH = filePath;
  delete process.env.PI_VCC_CONFIG_PATH;
  try {
    return await fn(filePath);
  } finally {
    if (prevOmp === undefined) delete process.env.OMP_VCC_CONFIG_PATH;
    else process.env.OMP_VCC_CONFIG_PATH = prevOmp;
    if (prevPi === undefined) delete process.env.PI_VCC_CONFIG_PATH;
    else process.env.PI_VCC_CONFIG_PATH = prevPi;
    rmSync(dir, { recursive: true, force: true });
  }
}
