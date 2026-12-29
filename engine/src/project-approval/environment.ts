import { AuthorizeProjectEnvironment } from "@lando/landofile/ports";
import { Effect, Layer } from "effect";
import { type DecideProjectApproval, confirmProjectHostApproval, makeProjectApprovals } from "./authorize.ts";
import { environmentExposure } from "./environment-exposure.ts";
import { exposureGrant } from "./exposure-facts.ts";
import { projectRequest } from "./host-code.ts";

/** Review the same named grants during Landofile acquisition and container activation. */
export const projectEnvironmentApprovalLayer = (
  explicitRoot?: string,
  decide: DecideProjectApproval = confirmProjectHostApproval,
) =>
  Layer.effect(
    AuthorizeProjectEnvironment,
    Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const approve = yield* makeProjectApprovals(explicitRoot, (request) =>
        decide(request).pipe(Effect.provide(context)),
      );
      return Effect.fnUntraced(function* ({ appRoot, reads }) {
        const grants = yield* Effect.forEach(reads, (read) => exposureGrant(environmentExposure(read)));
        const request = yield* projectRequest(appRoot, grants);
        yield* approve(request, "ask");
      });
    }),
  );
