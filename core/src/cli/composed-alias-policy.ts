import type { CommandAliasPolicy } from "@lando/engine/commands/ownership";
import { loadUserLandofile } from "@lando/engine/landofile/app-resolution";
import { HostExecutionDefaults } from "@lando/engine/services/host-execution-context";
import { withReadOnlyLandofile } from "@lando/engine/services/landofile-live";
import { withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import { HostEnvironment, LandofileService } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { makeLandoRuntime } from "../runtime/layer";

/** Why the composed policy could not be read, as plain data a refusal can carry. */
export interface ComposedPolicyLoadFailure {
  readonly _tag: string;
  readonly message: string;
  readonly remediation?: string;
}

const loadFailure = (error: {
  readonly _tag: string;
  readonly message: string;
  readonly remediation?: string | undefined;
}): ComposedPolicyLoadFailure => ({
  _tag: error._tag,
  message: error.message,
  ...(error.remediation === undefined ? {} : { remediation: error.remediation }),
});

/**
 * The app's fully composed `commandAliases`, read without acquiring includes, publishing pins, or
 * planning: only what is already on disk and in the source cache. Loaded lazily, off the fresh-index path.
 */
export const readComposedAliasPolicy = Effect.fnUntraced(function* (
  appRoot: string,
): Effect.fn.Return<Result.Result<CommandAliasPolicy | undefined, ComposedPolicyLoadFailure>> {
  const invocation = yield* CliInvocation;
  yield* Effect.promise(() => import("../runtime/bundled-plugins"));
  const load = Effect.flatMap(LandofileService, (service) =>
    loadUserLandofile(service, { env: invocation.env }),
  );
  return yield* withDiscoveryCwd(appRoot, withReadOnlyLandofile(load)).pipe(
    Effect.map((landofile) => landofile.document.commandAliases),
    Effect.provide(
      makeLandoRuntime({
        bootstrap: "commands",
        cwd: appRoot,
        plugins: { policy: "discovery" },
        renderer: "json",
        logLevel: "none",
        telemetry: false,
        interaction: "non-interactive",
      }),
    ),
    Effect.provideService(CliInvocation, invocation),
    Effect.provideService(HostEnvironment, invocation.env),
    Effect.provideService(HostExecutionDefaults, {
      cwd: invocation.cwd,
      env: invocation.env,
      platform: process.platform,
    }),
    Effect.result,
    Effect.map(Result.mapError(loadFailure)),
  );
});
