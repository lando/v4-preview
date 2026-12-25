import { mapFailures } from "@lando/sdk/command-result";
import { GlobalAppError, ProxySetupError } from "@lando/sdk/errors";
import { GlobalAppService, PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Effect } from "effect";
import { type GlobalMutationServices, withGlobalMutation } from "../../global-app/placement.ts";

// Coordinate global mutations before the plugin takes its own route lock.
export const coordinateRouterStartup = Effect.map(
  Effect.context<GlobalMutationServices>(),
  (captured) =>
    <A, E, R>(proxyId: string, work: Effect.Effect<A, E, R>) =>
      withGlobalMutation(work).pipe(
        Effect.provide(
          Context.pick(GlobalAppService, PathsService, StateStore, PrivateFileAccessService)(captured),
        ),
        mapFailures((cause) =>
          cause instanceof GlobalAppError
            ? new ProxySetupError({
                proxyId,
                message: "Unable to coordinate router setup with global service changes.",
                remediation: cause.remediation,
                cause,
              })
            : cause,
        ),
      ),
);
