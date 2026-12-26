import { isDeepStrictEqual } from "node:util";
import type { HostPlatform } from "@lando/sdk/schema";
import type { LandoRoots, RootOverrides } from "@lando/sdk/services";
import {
  type ConfigLayer,
  type ConfigSourceInputs,
  type MergedConfigSources,
  coldSettings,
  mergeGlobalConfigSources,
  readGlobalConfigSources,
} from "./config-sources.ts";
import { normalizeHostPlatform, resolveHostHome } from "./paths-platform.ts";

const reuse = Symbol("reuse matching config");

interface ConfigView {
  readonly platform: HostPlatform;
  readonly layers: readonly ConfigLayer[];
  readonly merged: MergedConfigSources;
  readonly setting: ReturnType<typeof coldSettings>;
}

export interface ColdConfigSnapshot {
  /** Epoch milliseconds just before the sources were read, so no later change can be in them. */
  readonly readAt: number;
  readonly [reuse]: (request: ConfigSourceInputs) => ConfigView | undefined;
}

export type PathInputs = RootOverrides &
  Pick<Partial<ConfigSourceInputs>, "host" | "sources"> & {
    readonly coldConfig?: ColdConfigSnapshot | undefined;
    readonly rootOverrides?: never;
  };

export type ConfigRequest = Partial<ConfigSourceInputs> &
  Pick<PathInputs, "coldConfig"> &
  Partial<Record<keyof LandoRoots | "home", never>>;

export const pathConfigRequest = (paths: PathInputs): ConfigRequest => ({
  rootOverrides: paths,
  host: paths.host,
  ...(paths.sources && { sources: paths.sources }),
  coldConfig: paths.coldConfig,
});

/** The handle can cross a call boundary; the view belongs only to this request. */
export const acquireColdConfig = (
  request: ConfigRequest,
): ConfigView & { readonly coldConfig: ColdConfigSnapshot } => {
  const { rootOverrides: roots = {} } = request;
  const env = request.env ?? roots.env ?? process.env;
  const platform =
    request.platform ??
    normalizeHostPlatform({
      platform: roots.platform,
      env: roots.platform === undefined ? env : roots.env,
    });
  const inputs: ConfigSourceInputs = {
    platform,
    // Home and platform are already resolved. Only the config overlay and platform defaults read env.
    env: Object.fromEntries(
      Object.entries(env).filter(
        ([name, value]) =>
          value !== undefined &&
          (name.startsWith("LANDO_") ||
            name.startsWith("XDG_") ||
            name === "APPDATA" ||
            name === "LOCALAPPDATA" ||
            name === "PROGRAMDATA"),
      ),
    ),
    sources: { user: request.sources?.user ?? true, env: request.sources?.env ?? true },
    host: request.host ?? {},
    rootOverrides: {
      home: resolveHostHome({ ...roots, env }),
      userConfRoot: roots.userConfRoot ?? "",
      userDataRoot: roots.userDataRoot ?? "",
      userCacheRoot: roots.userCacheRoot ?? "",
      systemPluginRoot: roots.systemPluginRoot ?? "",
    },
  };
  const previous = request.coldConfig;
  const match = previous?.[reuse](inputs);
  if (previous && match) return { ...match, coldConfig: previous };
  const key = { ...inputs, host: structuredClone(inputs.host) };
  const readAt = Date.now();
  const layers = readGlobalConfigSources({ ...key, host: structuredClone(key.host) });
  const merged = mergeGlobalConfigSources(layers);
  const view = { platform, layers, merged, setting: coldSettings(layers, merged) };
  return {
    ...view,
    coldConfig: { readAt, [reuse]: (other) => (isDeepStrictEqual(key, other) ? view : undefined) },
  };
};
