import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { HostPlatform, ValidationIssue } from "@lando/sdk/schema";
import type { RootOverrides } from "@lando/sdk/services";
import type { ConfigOrigin } from "./config-view.ts";
import { configReferenceLocation } from "./config-yaml-reference.ts";
import { type RejectedEnvSetting, envOverlayWithVariables, rejectedEnvSettingAffects } from "./overlay.ts";
import { normalizeHostPlatform, platformDefaults } from "./paths-platform.ts";
import { MinimalYamlError, parseMinimalYaml } from "./yaml-min.ts";

export type { ColdSetting, ConfigOrigin, MergedConfigSources } from "./config-view.ts";
export { coldSettings, configRecord, mergeGlobalConfigSources } from "./config-view.ts";
export { configReferenceLocation } from "./config-yaml-reference.ts";

export const rejectedEnvSettingIssue = ({
  variable,
  path,
  message,
  suggestion,
  reason,
  related,
}: RejectedEnvSetting): ValidationIssue => ({
  path,
  message,
  suggestion,
  source: { layer: "env", variable, path },
  ...(reason === undefined ? {} : { reason }),
  ...(related === undefined
    ? {}
    : {
        related: related.map(({ variable, path }) => ({ path, source: { layer: "env", variable, path } })),
      }),
});

/** Effect-free diagnostic for consumers that have to select state before runtime bootstrap. */
export class InvalidConfigFile extends Error {
  readonly _tag = "ConfigError";
  readonly remediation: string;
  readonly line: number | undefined;
  readonly column: number | undefined;
  constructor(
    readonly path: string,
    override readonly cause: Error,
  ) {
    super(
      `${cause instanceof MinimalYamlError ? "Invalid YAML in config file" : "Failed to read global config"} ${path}: ${cause.message}`,
    );
    this.remediation =
      cause instanceof MinimalYamlError
        ? `Edit ${path}. ${cause.remediation}`
        : `Fix permissions on ${path} or restore it, then retry the config command.`;
    this.line = cause instanceof MinimalYamlError ? cause.line : undefined;
    this.column = cause instanceof MinimalYamlError ? cause.column : undefined;
  }

  override toString(): string {
    return `${this.message} ${this.remediation}`;
  }
}

/** A root cannot be selected without trusting an ambiguous environment setting. */
export class RejectedEnvRoot extends Error {
  readonly _tag = "ConfigError";
  readonly remediation = "Resolve the reported configuration issues and retry.";
  readonly issues: readonly ValidationIssue[];
  constructor(rejected: readonly RejectedEnvSetting[]) {
    super("Invalid global configuration: conflicting root environment settings.");
    this.issues = rejected.map(rejectedEnvSettingIssue);
  }
}

/** A configured root is present but cannot identify a filesystem path. */
export class InvalidConfigRoot extends Error {
  readonly _tag = "ConfigError";
  readonly remediation = "Resolve the reported configuration issues and retry.";
  readonly issues: readonly ValidationIssue[];
  constructor(origin: ConfigOrigin) {
    super(`Invalid root setting ${origin.path.join(".")}. Expected a non-empty path string.`);
    const { layer, path } = origin;
    const key = path.join(".");
    const message = "Expected a non-empty path string.";
    switch (layer.layer) {
      case "env": {
        const variable = layer.variables.get(JSON.stringify(path)) ?? "LANDO_CONFIG__";
        this.issues = [
          {
            path,
            message,
            source: { layer: "env", variable, path },
            suggestion: `Unset ${variable} or set it to a valid value.`,
          },
        ];
        break;
      }
      case "config-file":
      case "config-drop-in": {
        const definition = configReferenceLocation(layer.tree, path);
        this.issues = [
          {
            path,
            message,
            source: { layer: layer.layer, file: layer.file, path },
            suggestion: definition
              ? `Edit the YAML anchor or merge definition at line ${definition.line} of ${layer.file} directly.`
              : layer.layer === "config-file"
                ? `Run \`lando config unset ${key}\` or \`lando config set ${key} <value>\`.`
                : `Edit ${layer.file}.`,
          },
        ];
        break;
      }
      case "host":
      case "default":
        this.issues = [
          {
            path,
            message,
            source: { layer: layer.layer, path },
            suggestion: `Fix the \`${key}\` ${layer.layer} config option.`,
          },
        ];
        break;
    }
  }
}

export const usableRoot = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && !value.includes("\0");

export interface ConfigSourcePolicy {
  readonly user: boolean;
  readonly env: boolean;
}

export interface ConfigSourceInputs {
  readonly env: Record<string, string | undefined>;
  readonly host?: Readonly<Record<string, unknown>> | undefined;
  readonly sources: ConfigSourcePolicy;
  readonly rootOverrides?: RootOverrides;
  readonly platform?: HostPlatform;
}

export type ConfigLayer =
  | {
      readonly layer: "default" | "host";
      readonly tree: Record<string, unknown>;
      readonly discoveryError?: RejectedEnvRoot | InvalidConfigRoot;
    }
  | {
      readonly layer: "env";
      readonly tree: Record<string, unknown>;
      readonly variables: ReadonlyMap<string, string>;
      /** Variables the overlay refused; config decoding reports each one. */
      readonly rejected: ReadonlyArray<RejectedEnvSetting>;
    }
  | {
      readonly layer: "config-file" | "config-drop-in";
      readonly file: string;
      readonly tree: Record<string, unknown>;
      readonly error?: InvalidConfigFile;
    };

const readLayer = (file: string, layer: "config-file" | "config-drop-in"): ConfigLayer => {
  try {
    return { layer, file, tree: parseMinimalYaml(readFileSync(file, "utf8")) };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if ("code" in error && error.code === "ENOENT") {
      return { layer, file, tree: {} };
    }
    return { layer, file, tree: {}, error: new InvalidConfigFile(file, error) };
  }
};

/** LANDO root variables and generic root overlays are disabled with sources.env.
 * Platform identity (HOME/XDG/APPDATA) still defines platform defaults. Files can
 * never relocate discovery: userConfRoot is option/host, then env, then default.
 * Empty root strings are unset at every tier of layered root resolution.
 */
export const readGlobalConfigSources = (inputs: ConfigSourceInputs): readonly ConfigLayer[] => {
  const overrides = inputs.rootOverrides ?? {};
  const defaults = platformDefaults(
    inputs.platform ??
      normalizeHostPlatform({
        platform: overrides.platform,
        env: overrides.platform === undefined ? inputs.env : overrides.env,
      }),
    {
      ...overrides,
      env: inputs.env,
    },
  );
  const environment = envOverlayWithVariables(inputs.sources.env ? inputs.env : {});
  const host: Record<string, unknown> = { ...inputs.host };
  for (const key of ["userConfRoot", "userDataRoot", "userCacheRoot", "systemPluginRoot"] as const) {
    const value = overrides[key];
    if (value !== undefined && value !== "") host[key] = value;
  }
  const hostLayer: ConfigLayer = { layer: "host", tree: host };
  const envLayer: ConfigLayer = { layer: "env", ...environment };
  const hostConf = host.userConfRoot === "" ? undefined : host.userConfRoot;
  const envConf = environment.tree.userConfRoot;
  const discoveryRejected = environment.rejected.filter((setting) =>
    rejectedEnvSettingAffects(setting, ["userConfRoot"]),
  );
  const discoveryError =
    hostConf !== undefined
      ? usableRoot(hostConf)
        ? undefined
        : new InvalidConfigRoot({ layer: hostLayer, path: ["userConfRoot"] })
      : discoveryRejected.length > 0
        ? new RejectedEnvRoot(discoveryRejected)
        : envConf !== undefined && !usableRoot(envConf)
          ? new InvalidConfigRoot({ layer: envLayer, path: ["userConfRoot"] })
          : undefined;
  const userConfRoot = usableRoot(hostConf)
    ? hostConf
    : usableRoot(envConf)
      ? envConf
      : defaults.userConfRoot;
  const layers: ConfigLayer[] = [
    {
      layer: "default",
      tree: { ...defaults, userConfRoot },
      ...(inputs.sources.user && discoveryError !== undefined ? { discoveryError } : {}),
    },
  ];
  if (inputs.sources.user && discoveryError === undefined) {
    const fileLayer = readLayer(join(userConfRoot, "config.yml"), "config-file");
    layers.push(fileLayer);
    let names: string[] = [];
    try {
      names = readdirSync(join(userConfRoot, "config.d"))
        .filter((name) => name.endsWith(".yml"))
        .sort();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (!("code" in error && error.code === "ENOENT")) {
        layers.push({
          layer: "config-drop-in",
          file: join(userConfRoot, "config.d"),
          tree: {},
          error: new InvalidConfigFile(join(userConfRoot, "config.d"), error),
        });
      }
    }
    for (const name of names) layers.push(readLayer(join(userConfRoot, "config.d", name), "config-drop-in"));
  }
  if (inputs.sources.env) layers.push(envLayer);
  layers.push(hostLayer);
  return layers;
};
