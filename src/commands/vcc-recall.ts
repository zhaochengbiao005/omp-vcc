import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { parseCommandRequest } from "../core/recall-request";
import { openRecallView, runRecall, type RecallPagingHints } from "../core/recall-run";
import { RECALL_COMMAND_TYPE } from "../core/global-indices";
import { loadSettings } from "../core/settings";
import { notifyTui } from "../core/state";

const scopeArg = (scope: string): string => (scope === "all" ? " scope:all" : "");

const buildCommandHints = (commandName: string): RecallPagingHints => ({
  outOfRange: (query, scope, totalPages, truncated) =>
    `Use /${commandName} ${query}${scopeArg(scope)} page:N with N between 1 and ${totalPages}` +
    (truncated ? "." : ", or refine your query."),
  nextPage: (query, scope, page) => `\n--- /${commandName} ${query}${scopeArg(scope)} page:${page} ---`,
});

const handleRecallCommand = (
  pi: ExtensionAPI,
  commandName: string,
  args: string,
  ctx: ExtensionCommandContext,
): void => {
  const request = parseCommandRequest(args);
  const settings = loadSettings(ctx);
  const view = openRecallView({
    sessionManager: ctx?.sessionManager,
    scope: request.scope,
    skipCustomTypes: settings.skipCustomTypes,
    cwd: ctx?.cwd,
  });
  const content = runRecall(request, view, buildCommandHints(commandName));
  pi.sendMessage({ customType: RECALL_COMMAND_TYPE, content, display: true }, { triggerTurn: false });
  notifyTui(ctx, `omp-vcc recall (${request.scope})`, "info");
};

export const registerVccRecallCommands = (pi: ExtensionAPI): void => {
  pi.registerCommand("vcc-recall", {
    description:
      "Recall earlier parts of this session ([query] [scope:all] [page:N] [mode:touched] or #N / #N:path)",
    handler: async (args, ctx) => {
      handleRecallCommand(pi, "vcc-recall", args, ctx);
    },
  });

  pi.registerCommand("pi-vcc-recall", {
    description: "Alias for /vcc-recall (pi-vcc compatibility)",
    handler: async (args, ctx) => {
      handleRecallCommand(pi, "pi-vcc-recall", args, ctx);
    },
  });
};
