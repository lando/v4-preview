import type { DestroyAppError, DestroyAppResult } from "@lando/sdk/app";
import { PostDestroyEvent, PreDestroyEvent } from "@lando/sdk/events";
import type { AppPlan, AppRef } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { DateTime, Effect, Exit } from "effect";
import { runAllAndMergeFailures } from "../lifecycle/failure-compensation.ts";
import type { TeardownPlan } from "./destroy-plan.ts";
import { runPostAppEvent } from "./events.ts";

/** Whether the `post-destroy` steps of `authored` run for this app. */
export const completesDestroy = (authored: AppPlan, app: AppRef): boolean =>
  app.id === authored.id && app.root === authored.root;

export const preDestroyEvent = (app: AppRef, evidence: PreDestroyEvent["evidence"]) =>
  PreDestroyEvent.make({ app, evidence, timestamp: DateTime.nowUnsafe() });

export const publishDestroyCompletion = Effect.fnUntraced(function* (
  plan: Pick<TeardownPlan, "refs" | "authored"> & { readonly evidence: PreDestroyEvent["evidence"] },
  result: { readonly outcome: NonNullable<DestroyAppResult["outcome"]> },
) {
  const events = yield* EventService;
  const authored = plan.authored?.plan;
  const evidence = plan.evidence;
  let steps: Exit.Exit<
    Effect.Success<ReturnType<typeof runPostAppEvent>>,
    Effect.Error<ReturnType<typeof runPostAppEvent>>
  > = Exit.succeed(undefined);
  const published = yield* Effect.exit(
    Effect.gen(function* () {
      for (const app of plan.refs) {
        const post = PostDestroyEvent.make({
          app,
          evidence,
          outcome: result.outcome,
          timestamp: DateTime.nowUnsafe(),
        });
        if (authored !== undefined && completesDestroy(authored, app)) {
          steps = yield* Effect.exit(runPostAppEvent(authored, "post-destroy", post));
          if (Exit.hasInterrupts(steps)) return;
        }
        yield* events.publish(post);
      }
    }),
  );
  // Every app is gone, so plugins hear about each one before a failed step is raised.
  yield* runAllAndMergeFailures<DestroyAppError, never>([Exit.asVoid(steps), published]);
  return (yield* steps) ?? plan.authored?.outcome;
});
