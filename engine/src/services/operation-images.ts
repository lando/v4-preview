import type { AppPlanBase, ServicePlan, StartedServiceArtifact } from "@lando/sdk/schema";
import type { PulledArtifact } from "@lando/sdk/services";
import { Context, Effect } from "effect";
import type { RealizedArtifact } from "./build-artifact-runner.ts";

export interface OperationBuild {
  readonly buildKey: string;
  /** The image the build started from. */
  readonly source: PulledArtifact | undefined;
  readonly artifact: RealizedArtifact;
  readonly outcome: StartedServiceArtifact;
}

interface OperationSource {
  readonly image: PulledArtifact;
  /** `eventSteps.ran` when the runtime last had this image under its name. */
  readonly seenAt: number;
}

/**
 * The images one app operation has acquired and built. Everything in the operation that needs an
 * image shares them, so none is acquired or refreshed twice, and the image Lando judged is the one
 * it uses.
 */
export interface OperationImages {
  readonly refresh: boolean;
  readonly sources: Map<string, OperationSource>;
  /** Grows whenever steps ran that can have put another image under a name. */
  readonly eventSteps: { ran: number };
  /** Services whose source changed to an image without a digest, which the plan cannot tell apart. */
  readonly replaced: Set<string>;
  /** Per app and service, because the global app can be built in the middle of another app's start. */
  readonly built: Map<string, OperationBuild>;
}

export const OperationImagesRef = Context.Reference<OperationImages | undefined>(
  "@lando/engine/OperationImages",
  { defaultValue: (): OperationImages | undefined => undefined },
);

export const operationBuildKey = (plan: AppPlanBase, service: ServicePlan): string =>
  JSON.stringify([plan.id, service.name]);

/** Gives one app operation its own images. */
export const withOperationImages = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() =>
    Effect.provideService(effect, OperationImagesRef, {
      refresh: false,
      sources: new Map(),
      eventSteps: { ran: 0 },
      replaced: new Set(),
      built: new Map(),
    }),
  );

/** Refreshes every image `effect` builds, once, starting from the images the operation already acquired. */
export const withRefreshedImages = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(OperationImagesRef, (operation) =>
    Effect.provideService(effect, OperationImagesRef, {
      refresh: true,
      sources: operation?.sources ?? new Map(),
      eventSteps: operation?.eventSteps ?? { ran: 0 },
      replaced: operation?.replaced ?? new Set(),
      built: new Map(),
    }),
  );

/** Makes the operation look again at the images it acquired by name, because event steps ran. */
export const noteEventSteps: Effect.Effect<void> = Effect.map(OperationImagesRef, (operation) => {
  if (operation !== undefined) operation.eventSteps.ran += 1;
});
