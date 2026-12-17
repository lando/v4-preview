import { withConfigRootResolution } from "@lando/engine/config/roots";
import { resolvePluginManifests } from "@lando/engine/plugins/manifest-resolution";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { makeLandoPaths } from "@lando/paths";
import { PluginManifest } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { BUNDLED_PLUGIN_MANIFESTS } from "./generated/bundled-command-descriptors";

export const acquirePluginSourceMetadata = Effect.fnUntraced(function* () {
  const invocation = yield* CliInvocation;
  const paths = yield* withConfigRootResolution(() =>
    makeLandoPaths(invocation, ["userConfRoot", "userDataRoot", "systemPluginRoot"]),
  );
  const cwd = yield* discoveryCwd();
  return yield* resolvePluginManifests({
    bundled: BUNDLED_PLUGIN_MANIFESTS.map((manifest) => ({
      manifest: Schema.decodeUnknownSync(PluginManifest)(manifest),
      source: "bundled" as const,
    })),
    directories: [
      { source: "system", path: paths.systemPluginsDir },
      { source: "user", path: paths.pluginsDir },
    ],
    cwd,
  });
});
