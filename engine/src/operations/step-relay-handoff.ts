import type { AppRef } from "@lando/sdk/schema";
import { Context, Effect } from "effect";
import { cleanupAppWorkers } from "./destroy-provider.ts";

/**
 * Relay workers an ephemeral `pre-start` step started for a stopped app, which the launch that
 * follows adopts when it acquires its own start overlays.
 */
export interface StepRelayHandoff {
  started: boolean;
  adopted: boolean;
}

export const StepRelayHandoffRef = Context.Reference<StepRelayHandoff | undefined>(
  "@lando/engine/StepRelayHandoff",
  { defaultValue: (): StepRelayHandoff | undefined => undefined },
);

/**
 * Stops unretained relays handed off by a `pre-start` step if the launch fails before adopting them.
 */
export const withStepRelayHandoff = <A, E, R>(app: AppRef, launch: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const handoff: StepRelayHandoff = { started: false, adopted: false };
    return launch.pipe(
      Effect.onError(() =>
        handoff.started && !handoff.adopted
          ? cleanupAppWorkers(app, "stop-unretained").pipe(Effect.ignore)
          : Effect.void,
      ),
      Effect.provideService(StepRelayHandoffRef, handoff),
    );
  });

/** The launch now owns the relays, as a start that acquired them itself would. */
export const adoptStepRelays = Effect.map(StepRelayHandoffRef, (handoff) => {
  if (handoff !== undefined) handoff.adopted = true;
});
