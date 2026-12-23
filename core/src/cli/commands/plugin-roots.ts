import { makeLandoPaths, resolveLandoRoots } from "@lando/paths";
import { ConfigError } from "@lando/sdk/errors";
import { ConfigService } from "@lando/sdk/services";
import { Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";

export const resolvePluginToolingCacheRoot = Effect.fnUntraced(function* (cacheRoot: string | undefined) {
  const { env, coldConfig } = yield* CliInvocation;
  return cacheRoot ?? resolveLandoRoots({ env, coldConfig }).userCacheRoot;
});

export const resolvePluginsRoot = Effect.fnUntraced(function* (options: {
  readonly userDataRoot?: string;
  readonly pluginsRoot?: string;
}) {
  if (options.pluginsRoot !== undefined) return options.pluginsRoot;
  const userDataRoot = options.userDataRoot ?? (yield* (yield* ConfigService).get("userDataRoot"));
  if (userDataRoot === undefined) {
    return yield* Effect.fail(
      new ConfigError({
        message: "userDataRoot is not configured.",
        remediation: "Configure userDataRoot in <userConfRoot>/config.yml.",
      }),
    );
  }
  return makeLandoPaths({ userDataRoot, sources: { user: false, env: false } }).pluginsDir;
});
