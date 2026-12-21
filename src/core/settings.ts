import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export interface OmpVccSettings {
  /**
   * When true (default), omp-vcc handles all compactions (threshold/overflow/idle/manual).
   * When false, only explicit `/omp-vcc` (or `/pi-vcc`) uses VCC; everything else returns
   * `undefined` so omp continues through its `compaction.methodOrder`.
   */
  overrideDefaultCompaction: boolean;
  /** Use VCC for `/tree` branch summaries when `preparation.userWantsSummary` is true. */
  summarizeBranches: boolean;
  /** Boost default keep:1 tail when < 5k tokens up to 25k tokens. Explicit `keep:N` wins. */
  smartKeepTail: boolean;
  /** Write diagnostics snapshot to `path.join(os.tmpdir(), "omp-vcc-debug.json")`. */
  debug: boolean;
  /** Case-insensitive provider IDs for which omp-vcc returns `undefined` (passthrough). */
  skipForProviders: string[];
  /** Exact `customType` names excluded from summarizer and recall indexing. */
  skipCustomTypes: string[];
  /** Command prefixes recorded in `[Tracked Commands]` (empty disables section). */
  trackCommands: string[];
}

export const DEFAULT_SETTINGS: OmpVccSettings = {
  overrideDefaultCompaction: true,
  summarizeBranches: true,
  smartKeepTail: true,
  debug: false,
  skipForProviders: [],
  skipCustomTypes: [],
  trackCommands: [],
};

export type VccSettingSource = "env" | "ctx.settings" | "host overlay" | "file" | "default";

export interface VccConfigView {
  path: string;
  readPath: string | null;
  filePresent: boolean;
  fileValid: boolean;
  values: OmpVccSettings;
  sources: Record<keyof OmpVccSettings, VccSettingSource>;
}

type JsonReadStatus =
  | { kind: "missing" }
  | { kind: "valid"; value: Record<string, unknown> }
  | { kind: "invalid" };

const SETTING_KEYS: readonly (keyof OmpVccSettings)[] = [
  "overrideDefaultCompaction",
  "summarizeBranches",
  "smartKeepTail",
  "debug",
  "skipForProviders",
  "skipCustomTypes",
  "trackCommands",
];

const BOOLEAN_KEYS: ReadonlySet<keyof OmpVccSettings> = new Set([
  "overrideDefaultCompaction",
  "summarizeBranches",
  "smartKeepTail",
  "debug",
]);

const ARRAY_KEYS: ReadonlySet<keyof OmpVccSettings> = new Set([
  "skipForProviders",
  "skipCustomTypes",
  "trackCommands",
]);

const HOST_PLUGIN_NAMES = ["omp-vcc", "pi-vcc"] as const;
const PROJECT_OVERRIDE_DIRS = [".omp", ".claude", ".codex", ".gemini"] as const;
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const nonEmptyEnv = (v: string | undefined): string | undefined =>
  v !== undefined && v.trim().length > 0 ? v.trim() : undefined;

const expandRoot = (value: string | undefined, home: string): string | undefined => {
  const raw = nonEmptyEnv(value);
  if (!raw) return undefined;
  const expanded =
    raw === "~"
      ? home
      : raw.startsWith("~/") || raw.startsWith("~\\")
        ? join(home, raw.slice(2))
        : raw;
  return isAbsolute(expanded) ? expanded : join(home, expanded);
};

export const getDebugSnapshotPath = (): string => join(tmpdir(), "omp-vcc-debug.json");

export const resolveDefaultConfigPath = (
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string => {
  const ompDir = expandRoot(env.OMP_DIR, home);
  const piConfigDir = expandRoot(env.PI_CONFIG_DIR, home);
  const base = ompDir ?? piConfigDir ?? join(home, ".omp");
  return join(base, "omp-vcc", "config.json");
};

export const resolveExplicitEnvConfigPath = (
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string | undefined => {
  const explicit = nonEmptyEnv(env.OMP_VCC_CONFIG_PATH) ?? nonEmptyEnv(env.PI_VCC_CONFIG_PATH);
  if (!explicit) return undefined;
  return expandRoot(explicit, home);
};

/** Live-resolved primary settings path reflecting current environment variables. */
export const getSettingsPath = (
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string => resolveExplicitEnvConfigPath(env, home) ?? resolveDefaultConfigPath(env, home);

const readJsonStatus = (filePath: string): JsonReadStatus => {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "missing" };
    return { kind: "invalid" };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { kind: "invalid" };
    return { kind: "valid", value: parsed };
  } catch {
    return { kind: "invalid" };
  }
};

const coerceSettingValue = (key: keyof OmpVccSettings, value: unknown): { ok: true; value: unknown } | { ok: false } => {
  if (BOOLEAN_KEYS.has(key)) {
    return typeof value === "boolean" ? { ok: true, value } : { ok: false };
  }
  if (ARRAY_KEYS.has(key)) {
    if (!Array.isArray(value)) return { ok: false };
    const strings = value.filter((x): x is string => typeof x === "string");
    if (key === "trackCommands") {
      return { ok: true, value: [...new Set(strings.map((s) => s.trim()).filter(Boolean))] };
    }
    return { ok: true, value: [...new Set(strings.map((s) => s.trim()).filter(Boolean))] };
  }
  return { ok: false };
};

const applyOverlay = (
  target: OmpVccSettings,
  sources: Record<keyof OmpVccSettings, VccSettingSource>,
  overlay: Record<string, unknown> | undefined,
  sourceLabel: VccSettingSource,
): void => {
  if (!overlay) return;
  for (const key of SETTING_KEYS) {
    if (!(key in overlay)) continue;
    const coerced = coerceSettingValue(key, overlay[key]);
    if (!coerced.ok) continue;
    (target as unknown as Record<string, unknown>)[key] = coerced.value;
    sources[key] = sourceLabel;
  }
};

/**
 * Extract overrides from runtime `ctx.settings` (supports plain objects, nested
 * `settings["omp-vcc"]`, or omp `Settings`-like `.get("omp-vcc.<key>")`).
 */
const readCtxSettingsOverlay = (ctx: unknown): Record<string, unknown> | undefined => {
  if (!isRecord(ctx)) return undefined;
  const rawSettings = ctx.settings;
  if (!rawSettings || (typeof rawSettings !== "object" && typeof rawSettings !== "function")) {
    return undefined;
  }

  const out: Record<string, unknown> = {};
  const rec = rawSettings as Record<string, unknown>;

  if (typeof rec.get === "function") {
    const getter = rec.get as (key: string) => unknown;
    try {
      const group = getter.call(rawSettings, "omp-vcc");
      if (isRecord(group)) Object.assign(out, group);
    } catch {}
    for (const key of SETTING_KEYS) {
      for (const lookupKey of [`omp-vcc.${key}`, `ompVcc.${key}`, key]) {
        try {
          const val = getter.call(rawSettings, lookupKey);
          if (val !== undefined) {
            out[key] = val;
            break;
          }
        } catch {}
      }
    }
  }

  if (isRecord(rec["omp-vcc"])) Object.assign(out, rec["omp-vcc"]);
  if (isRecord(rec.ompVcc)) Object.assign(out, rec.ompVcc);
  for (const key of SETTING_KEYS) {
    if (key in rec) out[key] = rec[key];
  }

  return Object.keys(out).length > 0 ? out : undefined;
};

const pluginsDirCandidates = (env: NodeJS.ProcessEnv, home: string): string[] => {
  const ompDir = expandRoot(env.OMP_DIR, home);
  const configBase = expandRoot(env.PI_CONFIG_DIR, home) ?? join(home, ".omp");
  const profile =
    env.OMP_PROFILE !== undefined ? nonEmptyEnv(env.OMP_PROFILE) : nonEmptyEnv(env.PI_PROFILE);
  const validProfile = profile && PROFILE_NAME_RE.test(profile) ? profile : undefined;
  const dataHome = nonEmptyEnv(env.XDG_DATA_HOME);

  const dirs: string[] = [join(home, ".omp", "plugins")];
  if (ompDir) dirs.push(join(ompDir, "plugins"));
  dirs.push(join(configBase, "plugins"));
  if (dataHome) dirs.push(join(dataHome, "omp", "plugins"));
  if (validProfile) {
    dirs.push(join(configBase, "profiles", validProfile, "plugins"));
    if (dataHome) dirs.push(join(dataHome, "omp", "profiles", validProfile, "plugins"));
  }
  return [...new Set(dirs)];
};

const mergePluginStoreDoc = (target: Record<string, unknown>, doc: Record<string, unknown> | null): void => {
  if (!doc || !isRecord(doc.settings)) return;
  for (const pluginName of HOST_PLUGIN_NAMES) {
    const entry = doc.settings[pluginName];
    if (isRecord(entry)) Object.assign(target, entry);
  }
};

const readHostPluginStoreOverlay = (
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
  home: string,
): Record<string, unknown> | undefined => {
  const overlay: Record<string, unknown> = {};
  for (const dir of pluginsDirCandidates(env, home)) {
    const status = readJsonStatus(join(dir, "omp-plugins.lock.json"));
    if (status.kind === "valid") mergePluginStoreDoc(overlay, status.value);
  }
  if (cwd) {
    for (const dirName of PROJECT_OVERRIDE_DIRS) {
      const status = readJsonStatus(join(cwd, dirName, "plugin-overrides.json"));
      if (status.kind !== "valid") continue;
      mergePluginStoreDoc(overlay, status.value);
      break;
    }
  }
  return Object.keys(overlay).length > 0 ? overlay : undefined;
};

/**
 * Resolve effective settings with per-key provenance.
 *
 * Priority (highest → lowest):
 * 1. Explicit `OMP_VCC_CONFIG_PATH` (or `PI_VCC_CONFIG_PATH`) file
 * 2. Runtime `ctx.settings` overlay
 * 3. Host plugin settings store (`omp-plugins.lock.json` / `.omp/plugin-overrides.json`)
 * 4. Default config file (`$OMP_DIR/omp-vcc/config.json` → `$PI_CONFIG_DIR/omp-vcc/config.json` → `~/.omp/omp-vcc/config.json`)
 * 5. Built-in `DEFAULT_SETTINGS`
 */
export function loadSettingsWithSources(
  ctx?: unknown,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): VccConfigView {
  const values: OmpVccSettings = {
    ...DEFAULT_SETTINGS,
    skipForProviders: [...DEFAULT_SETTINGS.skipForProviders],
    skipCustomTypes: [...DEFAULT_SETTINGS.skipCustomTypes],
    trackCommands: [...DEFAULT_SETTINGS.trackCommands],
  };
  const sources: Record<keyof OmpVccSettings, VccSettingSource> = {
    overrideDefaultCompaction: "default",
    summarizeBranches: "default",
    smartKeepTail: "default",
    debug: "default",
    skipForProviders: "default",
    skipCustomTypes: "default",
    trackCommands: "default",
  };

  const explicitEnvPath = resolveExplicitEnvConfigPath(env, home);
  const defaultConfigPath = resolveDefaultConfigPath(env, home);
  const primaryPath = explicitEnvPath ?? defaultConfigPath;
  const cwd = isRecord(ctx) && typeof ctx.cwd === "string" && ctx.cwd ? ctx.cwd : undefined;

  let readPath: string | null = null;
  let filePresent = false;
  let fileValid = false;

  // Layer 1 (above defaults): default config file (skipped when explicit OMP_VCC_CONFIG_PATH isolates config)
  if (!explicitEnvPath) {
    const defaultStatus = readJsonStatus(defaultConfigPath);
    filePresent = defaultStatus.kind !== "missing";
    if (defaultStatus.kind === "valid") {
      readPath = defaultConfigPath;
      fileValid = true;
      const sourceLabel: VccSettingSource = nonEmptyEnv(env.OMP_DIR) ? "env" : "file";
      applyOverlay(values, sources, defaultStatus.value, sourceLabel);
    } else if (defaultStatus.kind === "invalid") {
      readPath = defaultConfigPath;
    }
  }

  // Layer 2: omp host plugin settings store (skipped if explicit env path isolates config without cwd)
  if (!explicitEnvPath) {
    applyOverlay(values, sources, readHostPluginStoreOverlay(cwd, env, home), "host overlay");
  }

  // Layer 3: runtime ctx.settings override
  applyOverlay(values, sources, readCtxSettingsOverlay(ctx), "ctx.settings");

  // Layer 4 (highest): explicit OMP_VCC_CONFIG_PATH file
  if (explicitEnvPath) {
    const envStatus = readJsonStatus(explicitEnvPath);
    filePresent = envStatus.kind !== "missing";
    if (envStatus.kind === "valid") {
      readPath = explicitEnvPath;
      fileValid = true;
      applyOverlay(values, sources, envStatus.value, "env");
    } else if (envStatus.kind === "invalid") {
      readPath = explicitEnvPath;
    }
  }

  return {
    path: primaryPath,
    readPath,
    filePresent,
    fileValid,
    values,
    sources,
  };
}

export function loadSettings(
  ctx?: unknown,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): OmpVccSettings {
  return loadSettingsWithSources(ctx, env, home).values;
}

/**
 * Ensure config file exists with default keys without clobbering user edits or invalid JSON.
 * Best-effort: never throws during extension load.
 */
export function scaffoldSettings(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): void {
  try {
    const filePath = getSettingsPath(env, home);
    const dir = dirname(filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    if (!existsSync(filePath)) {
      writeFileSync(filePath, `${JSON.stringify(DEFAULT_SETTINGS, null, 2)}\n`, "utf8");
      return;
    }

    const status = readJsonStatus(filePath);
    if (status.kind !== "valid") return;

    let changed = false;
    const next: Record<string, unknown> = { ...status.value };
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      if (!(key in next)) {
        next[key] = value;
        changed = true;
      }
    }
    if (changed) writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  } catch {
    // Best-effort: never crash extension initialization.
  }
}
