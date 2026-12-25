import type { LandoEvent } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  CommandWarnings,
  admitWarning,
  commandWarningFromEvent,
} from "../../src/services/command-warnings.ts";

/**
 * The production admission step for an event-service double: the publishing fiber's collector
 * admits a `message.warn`, so a repeated warning is refused exactly as the real commit refuses it.
 */
export const admitPublishedEvent = (event: LandoEvent): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (event._tag !== "message.warn") return true;
    const warning = commandWarningFromEvent(event);
    return warning === undefined || admitWarning(yield* CommandWarnings, warning, event) !== undefined;
  });
