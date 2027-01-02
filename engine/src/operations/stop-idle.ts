import { stepNamesHost } from "@lando/landofile/host-code";
import type { EnginePlacementRecord } from "@lando/sdk/engine-placement";
import { MessageInfoEvent } from "@lando/sdk/events";
import type { AppPlan, AppRef, EventStepPlan } from "@lando/sdk/schema";
import { EventService, type RuntimeProviderShape } from "@lando/sdk/services";
import { DateTime, Effect, Option } from "effect";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import { mapFailureErrors } from "../lifecycle/failure-compensation.ts";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { acceleratedStartStopError } from "./accelerated-start-disposal.ts";
import { cleanupAppWorkers } from "./destroy-provider.ts";
import { eventStepLabel } from "./event-step-identity.ts";
import type { StopPlan } from "./stop-internal.ts";

/** Stop must act on the same status that let its placement check defer an idle marker read. */
export const observeStopRuntime = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  kind: AppRef["kind"],
  records: readonly (EnginePlacementRecord | undefined)[],
) {
  const getStatus = yield* Effect.cached(provider.getStatus);
  yield* requireOwningEngine({ ...provider, getStatus }, kind, records, "before-preparation");
  return (yield* getStatus).state;
});

export const idleStopEventPlan = Effect.fnUntraced(function* (
  plan: AppPlan,
  runInitEvents: boolean,
): Effect.fn.Return<AppPlan, never, EventService> {
  const events = yield* EventService;
  const filtered: Array<readonly [string, ReadonlyArray<EventStepPlan>]> = [];
  for (const [event, entries] of Object.entries(plan.events ?? {})) {
    if (
      event !== "pre-stop" &&
      event !== "post-stop" &&
      !(runInitEvents && (event === "pre-init" || event === "post-init"))
    ) {
      filtered.push([event, entries]);
      continue;
    }
    const runnable: EventStepPlan[] = [];
    for (const entry of entries) {
      if (entry.status !== "active" || stepNamesHost(entry.step)) {
        runnable.push(entry);
        continue;
      }
      yield* events
        .publish(
          MessageInfoEvent.make({
            body: `Skipped ${eventStepLabel(event, entry.source, entry.sourceIndex)}: runtime is idle.`,
            timestamp: DateTime.nowUnsafe(),
          }),
        )
        .pipe(Effect.ignore);
    }
    filtered.push([event, runnable]);
  }
  return { ...plan, events: Object.fromEntries(filtered) };
});

export const stopIdleApp = Effect.fnUntraced(function* (target: ResolvedAppTarget, preflight: StopPlan) {
  // Route withdrawal belongs to the public stop and teardown callers; restart and rebuild retain routes.
  yield* cleanupAppWorkers(target.app, "stop");
  if (Option.isSome(preflight.maybeFileSync) && preflight.maybeFileSync.value.appLifecycle === undefined) {
    const engine = preflight.maybeFileSync.value;
    yield* Effect.forEach(preflight.sessions, (session) => engine.terminateSession(session.ref), {
      discard: true,
    }).pipe(mapFailureErrors((cause) => acceleratedStartStopError(target.app, cause)));
  }
});
