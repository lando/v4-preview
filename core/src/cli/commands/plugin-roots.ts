import { makeLandoPaths, resolveLandoRoots } from "@lando/paths";
import { NotImplementedError } from "@lando/sdk/errors";
import { ConfigService } from "@lando/sdk/services";
import { Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";

export const resolvePluginToolingCacheRoot = Effect.fnUntraced(function* (cacheRoot: string | undefined) {
  const { env, coldConfig } = yield* CliInvocation;
  return cacheRoot ?? (coldConfig?.roots() ?? resolveLandoRoots({ env })).userCacheRoot;
});

export const resolvePluginsRoot = Effect.fnUntraced(function* (
  options: { readonly userDataRoot?: string; readonly pluginsRoot?: string },
  commandId: string,
) {
  const userDataRoot = options.userDataRoot ?? (yield* (yield* ConfigService).get("userDataRoot"));
  if (userDataRoot === undefined) {
    return yield* Effect.fail(
      new NotImplementedError({
        message: "userDataRoot is not configured.",
        commandId,
        remediation: "Configure userDataRoot in <userConfRoot>/config.yml.",
      }),
    );
  }
  return (
    options.pluginsRoot ?? makeLandoPaths({ userDataRoot, sources: { user: false, env: false } }).pluginsDir
  );
});
