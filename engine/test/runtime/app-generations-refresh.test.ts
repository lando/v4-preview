import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";

import { PluginLoadError } from "@lando/sdk/errors";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";

import {
  type ValueRecord,
  after,
  before,
  drainState,
  importValue,
  observeDrain,
  openGeneration,
  withPlugin,
} from "./plugin-reload-fixture.ts";

const makePause = Effect.all({ entered: Deferred.make<void>(), resume: Deferred.make<void>() });

/**
 * A refresh that re-imports the plugin, as a retried command module load does. Each queued pause
 * holds one refresh until the test resumes it.
 */
const pausingRefresh = (plugin: string, pauses: Array<Effect.Success<typeof makePause>>) =>
  Effect.fnUntraced(function* (record: ValueRecord) {
    const pause = pauses.shift();
    if (pause !== undefined) {
      yield* Deferred.succeed(pause.entered, undefined);
      yield* Deferred.await(pause.resume);
    }
    return { ...record, value: yield* importValue(plugin) };
  });

test(
  "a refresh that imports an edited plugin moves its call to the rebuilt generation after other borrowers drain",
  () =>
    withPlugin((fixture) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const drain = yield* observeDrain;
            const pauses: Array<Effect.Success<typeof makePause>> = [];
            const rebuilding = yield* Deferred.make<void>();
            let builds = 0;
            const events: string[] = [];
            const resources = Layer.effectDiscard(
              Effect.acquireRelease(
                Effect.sync(() => ++builds).pipe(
                  Effect.tap((id) => (id === 2 ? Deferred.succeed(rebuilding, undefined) : Effect.void)),
                ),
                (id) =>
                  Effect.sync(() => {
                    events.push(`closed ${id}`);
                  }),
              ),
            );
            const acquire = yield* openGeneration(fixture, resources, pausingRefresh(fixture.plugin, pauses));
            const other = yield* Scope.fork(yield* Effect.scope);
            expect((yield* acquire.pipe(Scope.provide(other))).value).toBe(before);

            const pause = yield* makePause;
            pauses.push(pause);
            const call = yield* Effect.forkChild(
              Effect.scoped(acquire).pipe(
                Effect.tap((record) =>
                  Effect.sync(() => {
                    events.push(`call ${String(record.value)}`);
                  }),
                ),
              ),
            );
            yield* Deferred.await(pause.entered);
            yield* Effect.promise(() => writeFile(fixture.entry, `export const value = "${after}";`));
            yield* Deferred.succeed(pause.resume, undefined);
            const barrier = yield* Deferred.await(drain);
            // The call gave up its lease and retried: the drain now waits only for the other borrower.
            yield* Deferred.await(rebuilding).pipe(
              Effect.timeoutOrElse({
                duration: "5 seconds",
                orElse: () => Effect.die(new Error("the refreshing call kept its lease through the drain")),
              }),
            );
            expect(yield* drainState(barrier)).toBe("pending");
            yield* Scope.close(other, Exit.void);
            yield* Fiber.join(call);
            expect(events).toEqual(["closed 1", `call ${after}`]);
          }),
        ),
      ),
    ),
  { timeout: 15_000 },
);

test(
  "a refresh drained again on its rebuilt generation fails with a plugin load error",
  () =>
    withPlugin((fixture) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const pauses: Array<Effect.Success<typeof makePause>> = [];
            const acquire = yield* openGeneration(
              fixture,
              Layer.empty,
              pausingRefresh(fixture.plugin, pauses),
            );
            expect((yield* Effect.scoped(acquire)).value).toBe(before);

            const edits = ["first edit", "second, longer edit"];
            const editPauses = yield* Effect.forEach(edits, () => makePause);
            pauses.push(...editPauses);
            const call = yield* Effect.forkChild(Effect.scoped(acquire));
            for (const [index, pause] of editPauses.entries()) {
              yield* Deferred.await(pause.entered);
              yield* Effect.promise(() =>
                writeFile(fixture.entry, `export const value = "${edits[index]}";`),
              );
              yield* Deferred.succeed(pause.resume, undefined);
            }
            const exit = yield* Fiber.await(call);
            expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit.value).toBeInstanceOf(
              PluginLoadError,
            );
            expect((yield* Effect.scoped(acquire)).value).toBe(edits[1]);
          }),
        ),
      ),
    ),
  { timeout: 15_000 },
);
