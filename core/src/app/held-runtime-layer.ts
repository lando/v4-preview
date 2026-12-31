import { bootstrapError } from "@lando/engine/runtime/runtime-options";
import { ensurePathOnlyProgramLookup } from "@lando/engine/runtime/windows-program-lookup";
import type { GlobalConfigSnapshot } from "@lando/engine/services/config";
import { acquireColdConfig, resolveLandoRootsFromSources } from "@lando/paths";
import type { LandoInUseError } from "@lando/sdk/errors";
import { HostEnvironment } from "@lando/sdk/services";
import { Effect, Layer, Result } from "effect";
import {
  CliInvocation,
  processInvocationContext,
  processInvocationDefaults,
} from "../runtime/invocation-context";
import {
  type LandoRuntimeOptions,
  makeLandoRuntime as makeInternalRuntime,
  prepareRuntime,
} from "../runtime/layer";

type InternalLayer<Options extends LandoRuntimeOptions> = ReturnType<typeof makeInternalRuntime<Options>>;

/** Builds a runtime whose layer scope keeps the installation in use. */
export function makeLandoRuntime<Options extends LandoRuntimeOptions & { readonly bootstrap: "none" }>(
  options: Options,
  snapshot?: GlobalConfigSnapshot["Service"],
): InternalLayer<Options>;
export function makeLandoRuntime<Options extends LandoRuntimeOptions>(
  options: Options,
  snapshot?: GlobalConfigSnapshot["Service"],
): Layer.Layer<
  Layer.Success<InternalLayer<NoInfer<Options>>>,
  Layer.Error<InternalLayer<NoInfer<Options>>> | LandoInUseError
>;
export function makeLandoRuntime(
  options: unknown,
): Layer.Layer<never, Layer.Error<ReturnType<typeof makeInternalRuntime>> | LandoInUseError>;
export function makeLandoRuntime(options: unknown, snapshot?: GlobalConfigSnapshot["Service"]) {
  const host = processInvocationContext();
  return Layer.unwrap(
    Effect.gen(function* () {
      const invocation = yield* CliInvocation;
      const captured = invocation === processInvocationDefaults ? host : invocation;
      const hostEnv = (yield* HostEnvironment) ?? captured.env;
      const prepared = prepareRuntime(options, snapshot, captured, hostEnv);
      if (Result.isFailure(prepared)) return yield* prepared.failure;
      ensurePathOnlyProgramLookup();

      const { bootstrap, inputs, options: decoded } = prepared.success;
      if (bootstrap !== "none") {
        const root = yield* Effect.try({
          try: () => {
            const { layers, merged } = acquireColdConfig(inputs.configInputs);
            return resolveLandoRootsFromSources(layers, ["userDataRoot"], merged).userDataRoot;
          },
          catch: (cause) => bootstrapError("Could not resolve Lando's data directory.", cause),
        });
        const { holdLandoRuntimeInUse } = yield* Effect.promise(
          () => import("@lando/state-store/in-use-lock"),
        );
        yield* holdLandoRuntimeInUse(root);
      }
      const coldConfig = inputs.configInputs.coldConfig;
      return makeInternalRuntime(decoded, snapshot).pipe(
        Layer.provide(
          Layer.succeed(CliInvocation, coldConfig === undefined ? captured : { ...captured, coldConfig }),
        ),
      );
    }),
  );
}
