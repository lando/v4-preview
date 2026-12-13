import type { ColdConfigSnapshot } from "@lando/paths";
import type { ConfigSourceInputs } from "@lando/paths/config-sources";
import type { LandoRuntimeOptions } from "./runtime-options.ts";

export const runtimeConfigInputs = (
  options: Pick<LandoRuntimeOptions, "config" | "configSources">,
  env: ConfigSourceInputs["env"],
  coldConfig?: ColdConfigSnapshot,
) => ({
  env,
  host: options.config,
  sources: { user: options.configSources?.user ?? true, env: options.configSources?.env ?? true },
  // A host that supplies its own configuration starts an independent runtime acquisition.
  ...(options.config === undefined && options.configSources === undefined && coldConfig
    ? { coldConfig }
    : {}),
});
