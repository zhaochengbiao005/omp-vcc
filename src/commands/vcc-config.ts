import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { CONFIG_COMMAND_TYPE } from "../core/global-indices";
import { loadSettingsWithSources } from "../core/settings";
import { notifyTui } from "../core/state";
import { formatVccConfigCard } from "../core/stats-format";

export const registerVccConfigCommand = (pi: ExtensionAPI): void => {
  pi.registerCommand("vcc-config", {
    description: "Show effective omp-vcc configuration and per-key provenance",
    handler: async (_args, ctx) => {
      const view = loadSettingsWithSources(ctx);
      const content = formatVccConfigCard(view);
      pi.sendMessage({ customType: CONFIG_COMMAND_TYPE, content, display: true }, { triggerTurn: false });
      notifyTui(
        ctx,
        `omp-vcc config: ${Object.keys(view.values).length} keys (${view.readPath ?? "defaults"})`,
        "info",
      );
    },
  });
};
