/**
 * The event consumer one command run renders its events through.
 *
 * Human routes narrate events through the selected renderer, envelope routes
 * consume only notifications, and the frame route writes each event as a
 * machine frame. A consumer runs for the command and retires before the run
 * concludes, so nothing it writes can follow the terminal document.
 */

import type { CommandWarningsShape } from "@lando/engine/services/command-warnings";
import type { RedactionService } from "@lando/redaction/service";
import type { RendererIO } from "@lando/renderer/io";
import * as RendererOutput from "@lando/renderer/output";
import type { RendererContribution } from "@lando/sdk/renderer";
import type { Redactor } from "@lando/sdk/secrets";
import type { EventService, LandoEvent } from "@lando/sdk/services";
import { Effect, type Layer } from "effect";
import { FinishCommandProgress, SuspendCommandProgress } from "./command-progress";
import { startCommandProgressConsumer } from "./command-progress-handoff";
import { interruptOnAbort } from "./interrupt-on-abort";
import type { OutputRouting } from "./output-routing";
import { startMachineEventConsumer } from "./renderer-machine-events";
import type { RendererMode } from "./renderer-selection";

/** Selects the event consumer layer for the given routing and renderer mode. */
const selectEventConsumerLayer = (
  routing: OutputRouting,
  rendererMode: RendererMode,
  io: RendererIO,
  landoRenderer: RendererContribution,
): Layer.Layer<never, never, EventService> | undefined => {
  switch (routing.events) {
    case "mode-narration":
    case "json-event-dump":
    case "verbose-dump":
      return RendererOutput.layerEventConsumerForMode(rendererMode, io, { landoRenderer });
    case "notifications-only":
    case "silent-lando-consumer":
      return RendererOutput.layerNotificationConsumerForMode(rendererMode, landoRenderer, io);
    case "frames":
    case "none":
      return undefined;
    default: {
      const exhaustive: never = routing;
      return exhaustive;
    }
  }
};

interface EventConsumerOptions {
  readonly routing: OutputRouting;
  readonly rendererMode: RendererMode;
  readonly io: RendererIO;
  readonly landoRenderer: RendererContribution;
  readonly signal: AbortSignal | undefined;
  readonly commandWarnings: CommandWarningsShape;
  /** How many admitted warnings the consumers drained; the boundary appends the rest. */
  readonly warningsCoverage: { value: number };
  readonly observeProgressWith: (observe: (event: LandoEvent) => void) => void;
  /** The invocation's redactor for frames and replayed warnings, built from its token set. */
  readonly redactor: Effect.Effect<Redactor, never, RedactionService>;
  readonly encodeEventFrame: (event: LandoEvent, redactor: Redactor) => Effect.Effect<string>;
  readonly deliverFrame: (body: Effect.Effect<void>) => Effect.Effect<void>;
}

/**
 * Runs `execute` with the route's event consumer. `execute` receives the
 * frame consumer's retirement, which it runs once the command has finished;
 * a narration consumer retires through `FinishCommandProgress` instead.
 */
export const withEventConsumer = <A, E, R>(
  execute: (finishFrames: Effect.Effect<void>) => Effect.Effect<A, E, R>,
  options: EventConsumerOptions,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      if (options.routing.events === "frames") {
        const redactor = yield* options.redactor;
        const finish = yield* interruptOnAbort(
          startMachineEventConsumer(options.encodeEventFrame, redactor, options.deliverFrame),
          options.signal,
        );
        const finishFrames = interruptOnAbort(
          Effect.gen(function* () {
            const dropped = yield* finish;
            // The frame stream has ended; this notice can only reach the envelope.
            if (dropped > 0) yield* options.commandWarnings.noteDroppedEventFrames(dropped);
          }),
          options.signal,
        );
        return yield* execute(finishFrames);
      }
      const layer = selectEventConsumerLayer(
        options.routing,
        options.rendererMode,
        options.io,
        options.landoRenderer,
      );
      if (layer === undefined) return yield* execute(Effect.void);
      // Narration replays the invocation's warnings at startup and appends unseen ones after the
      // result; both are painted with this redactor, so its registry is the one people see.
      const progress = yield* startCommandProgressConsumer(layer, {
        redactor: yield* options.redactor,
        coverage: options.warningsCoverage,
        ...(options.routing.stdout === "human" || options.routing.stdout === "report"
          ? { collector: options.commandWarnings }
          : {}),
      });
      options.observeProgressWith(progress.observe);
      return yield* execute(Effect.void).pipe(
        Effect.provideService(FinishCommandProgress, progress.finish),
        Effect.provideService(SuspendCommandProgress, progress.suspension),
      );
    }),
  );
