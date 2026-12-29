import { expect, test } from "bun:test";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { EventError } from "@lando/sdk/errors";
import { EventService } from "@lando/sdk/services";
import { Effect, Exit } from "effect";
import { createAppCheckpoint, restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { EventDispatchScope } from "../../src/services/event-service.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, peer, storeA } from "./checkpoint-plan-fixture.ts";

test.each(["capture", "restore"] as const)(
  "%s brackets only the running selected holder, once even with a recovery capture",
  (operation) =>
    withApp(async ({ applied, capture, provide, stop, runtimes }) => {
      await stop(peer);
      const before = await runtimes();
      const observed: string[] = [];
      const watch = Effect.provideService(EventDispatchScope, {
        hasSubscribers: (name) => name === "pre-service-stop" || name === "post-service-stop",
        dispatch: Effect.fnUntraced(function* (event) {
          if (event._tag !== "pre-service-stop" && event._tag !== "post-service-stop") return;
          const current = yield* Effect.promise(runtimes);
          const holder = current.find(({ service }) => service === event.serviceName);
          observed.push(`${event._tag}:${event.serviceName}:${holder?.status}`);
          expect(event.appRef).toEqual({ kind: "user", id: applied.id, root: applied.root });
          expect(event.providerId).toBe(applied.provider);
        }),
      });

      if (operation === "capture") {
        await Effect.runPromise(provide(createAppCheckpoint({ stores: [storeA] }).pipe(watch)));
      } else {
        const { id } = await capture();
        const restore = restoreAppCheckpoint({ reference: id, services: [alpha] });
        await Effect.runPromise(provide(restore.pipe(watch)));
      }

      expect(observed).toEqual(["pre-service-stop:alpha:running", "post-service-stop:alpha:exited"]);
      expect(await runtimes()).toEqual(before);
    }),
);

test.each(["pre-service-stop", "post-service-stop"] as const)(
  "a blocking %s failure aborts capture and resumes only holders already stopped",
  (phase) =>
    withApp(async ({ faults, provide, runtimes, exports, list }) => {
      const before = await runtimes();
      faults.resume = peer;
      const veto = new EventError({ event: phase, message: "Stop refused.", remediation: "Check the hook." });
      const capture = createAppCheckpoint().pipe(
        Effect.provideService(EventDispatchScope, {
          hasSubscribers: (name) => name === phase,
          dispatch: (event) =>
            event._tag === phase && event.serviceName === peer ? Effect.fail(veto) : Effect.void,
        }),
      );

      const result = await Effect.runPromiseExit(provide(capture));

      if (!Exit.isFailure(result)) throw new Error("The checkpoint ignored a blocking failure.");
      const failure = failureOutcomeFromCause(result.cause);
      expect(failure.error).toEqual(veto);
      const stopped = phase === "post-service-stop";
      expect(failure.additionalErrors).toMatchObject(
        stopped ? [{ role: "cleanup", error: { cause: { operation: "resume" } } }] : [],
      );
      expect(await runtimes()).toEqual(
        before.map((row) => (stopped && row.service === peer ? { ...row, status: "exited" } : row)),
      );
      expect(exports).toEqual([]);
      expect((await list()).checkpoints).toEqual([]);
    }),
);

test("a rejected suspension has no post-service-stop event", () =>
  withApp(async ({ faults, provide }) => {
    faults.denySuspend = true;
    const result = await Effect.runPromise(
      provide(
        Effect.gen(function* () {
          const events = yield* EventService;
          const failure = yield* Effect.flip(createAppCheckpoint());
          return {
            failure,
            pre: yield* events.query("pre-service-stop"),
            post: yield* events.query("post-service-stop"),
          };
        }),
      ),
    );

    expect(result.failure).toMatchObject({ reason: "holder-not-quiet", cause: { operation: "suspend" } });
    expect(result.pre.map(({ serviceName }) => serviceName)).toEqual([alpha]);
    expect(result.post).toEqual([]);
  }));
