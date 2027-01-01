import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FailureRoleAnnotation } from "@lando/sdk/command-result";
import { EventError } from "@lando/sdk/errors";
import { ExecutionEvent } from "@lando/sdk/events";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import { EventService, HostEnvironment } from "@lando/sdk/services";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Option, Queue, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import { retainExecutionOwner } from "../../src/runtime/execution-owner.ts";
import * as Events from "../../src/services/event-service.ts";

const fixture = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "private-event-root-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return Schema.decodeUnknownSync(ExecutionSessionOptions)({
    workspaceRoot: root,
    label: "sentinel-label",
    policy: {
      operations: ["host-argv"],
      sourceRoots: [root],
      mountRoots: [root],
      secretReferences: ["sentinel-ref"],
    },
  });
};
const tags = [
  "execution-session-opened",
  "execution-operation-started",
  "execution-operation-finished",
  "execution-session-closing",
  "execution-session-closed",
] as const;
const [opened, starting, finished, closing, closed] = tags;

test("the retained event service sees only metadata and receives finished after observation commit", async () => {
  const options = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const live = yield* events.subscribeQueue;
        let check: Effect.Effect<void, unknown> = Effect.void;
        let committed: string[] = [];
        const observed = EventService.of({
          ...events,
          publish: (event) =>
            Effect.gen(function* () {
              if (event._tag === "execution-operation-finished") yield* check.pipe(Effect.orDie);
              yield* events.publish(event);
            }),
        });
        const record = yield* Effect.scoped(
          Effect.gen(function* () {
            const owner = yield* retainExecutionOwner(options, (input: string) =>
              Effect.succeed({ input, output: "sentinel-output" }),
            ).pipe(
              Effect.provideService(EventService, observed),
              Effect.provideService(HostEnvironment, { SYNTHETIC: "sentinel-environment" }),
            );
            check = Effect.map(owner.observations, (snapshot) => {
              committed = snapshot.records.map((entry) => entry.operationId);
            });
            const result = yield* owner
              .invoke({ name: "sentinel-name", source: options.workspaceRoot }, "sentinel-input")
              .pipe(
                Effect.provideService(EventService, { ...events, publish: () => Effect.die("wrong bus") }),
              );
            expect(result.output).toBe("sentinel-output");
            const [entry] = (yield* owner.observations).records;
            if (!entry) return yield* Effect.die("missing observation");
            expect(entry.sessionId).toBe(owner.id);
            return entry;
          }),
        );
        expect(committed).toEqual([record.operationId]);
        const delivered = yield* Effect.forEach(tags, () => Effect.map(Queue.poll(live), Option.getOrThrow));
        expect(Option.isNone(yield* Queue.poll(live))).toBe(true);
        const { history } = yield* events.subscribeWithHistory();
        for (const stream of [delivered, history]) {
          expect(stream.map((e) => e._tag)).toEqual([...tags]);
          expect(stream.every((e) => Schema.is(ExecutionEvent)(e))).toBe(true);
          expect(stream.every((e) => e.sessionId === record.sessionId)).toBe(true);
          expect(stream[0]).toMatchObject({ policy: { operations: ["host-argv"] } });
          expect(stream[1]).toMatchObject({ operationId: record.operationId, timestamp: record.startedAt });
          expect(stream[2]).toMatchObject({
            operationId: record.operationId,
            timestamp: record.finishedAt,
            outcome: "succeeded",
          });
          expect(stream[4]).toMatchObject({ cleanup: "complete" });
          expect(JSON.stringify(stream)).not.toContain("sentinel-");
          expect(JSON.stringify(stream)).not.toContain("private-event-root-");
        }
      }).pipe(Effect.provide(Events.layerWith())),
    ),
  );
});

test("close publishes before cancellation, waits for descendants and reports successful drain", async () => {
  const options = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
        const started = yield* Deferred.make<void>();
        const draining = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const owner = yield* Scope.provide(
          retainExecutionOwner(options, () =>
            Effect.gen(function* () {
              yield* Effect.forkScoped(
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.ensuring(
                    Deferred.succeed(draining, undefined).pipe(Effect.andThen(Deferred.await(release))),
                  ),
                ),
              );
              return yield* Effect.never;
            }),
          ),
          scope,
        );
        const worker = yield* Effect.forkScoped(owner.invoke({ name: "blocked" }, undefined));
        yield* Deferred.await(started);
        const close = yield* Effect.forkScoped(Scope.close(scope, Exit.void));
        yield* Effect.gen(function* () {
          yield* Deferred.await(draining);
          expect((yield* events.query("*")).map((e) => e._tag)).toEqual([opened, starting, closing]);
          expect(close.pollUnsafe()).toBeUndefined();
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        yield* Fiber.join(close);
        expect(Exit.hasInterrupts(yield* Fiber.await(worker))).toBe(true);
        const history = yield* events.query("*");
        expect(history.map((e) => e._tag)).toEqual([opened, starting, closing, finished, closed]);
        expect(history[3]).toMatchObject({ outcome: "cancelled" });
        expect(history[4]).toMatchObject({ cleanup: "complete" });
      }).pipe(Effect.provide(Events.layerWith())),
    ),
  );
});

test("a failed invocation finalizer preserves the primary failure and marks cleanup incomplete", async () => {
  const options = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const exit = yield* Effect.scoped(
          Effect.gen(function* () {
            const owner = yield* retainExecutionOwner(options, () =>
              Effect.gen(function* () {
                yield* Effect.addFinalizer(() => Effect.die("sentinel-cleanup"));
                return yield* Effect.fail("sentinel-primary");
              }),
            );
            return yield* Effect.exit(owner.invoke({ name: "failed" }, undefined));
          }),
        );
        if (!Exit.isFailure(exit)) return yield* Effect.die("expected failure");
        expect(Cause.findErrorOption(exit.cause)).toEqual(Option.some("sentinel-primary"));
        expect(Cause.hasDies(exit.cause)).toBe(true);
        expect(
          exit.cause.reasons.map((reason) =>
            Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation),
          ),
        ).toEqual([undefined, "cleanup"]);
        const history = yield* events.query("*");
        expect(history[2]).toMatchObject({ outcome: "failed" });
        expect(history[4]).toMatchObject({ cleanup: "incomplete" });
        expect(JSON.stringify(history)).not.toContain("sentinel-");
      }).pipe(Effect.provide(Events.layerWith())),
    ),
  );
});

test("a failing publisher cannot replace a handler failure or prevent release", async () => {
  const options = await fixture();
  const trace: string[] = [];
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const failing = EventService.of({
          ...events,
          publish: (event) => {
            trace.push(event._tag);
            if (event._tag === "execution-session-closing") throw Error("failed close publication");
            return Effect.fail(new EventError({ message: "failed publication", remediation: "fixture" }));
          },
        });
        const owner = yield* retainExecutionOwner(options, () =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => Effect.sync(() => void trace.push("release")));
            return yield* Effect.fail("primary");
          }),
        ).pipe(Effect.provideService(EventService, failing));
        expect(yield* Effect.flip(owner.invoke({ name: "failure" }, undefined))).toBe("primary");
      }).pipe(Effect.provide(Events.layerWith())),
    ),
  );
  expect(trace).toEqual([opened, starting, "release", ...tags.slice(2)]);
});

test("interruption during opened publication still closes the owner after the publication budget", async () => {
  const options = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const started = yield* Deferred.make<void>();
        const blocked = EventService.of({
          ...events,
          publish: (event) =>
            event._tag === "execution-session-opened"
              ? events
                  .publish(event)
                  .pipe(Effect.andThen(Deferred.succeed(started, undefined)), Effect.andThen(Effect.never))
              : events.publish(event),
        });
        const opening = yield* Effect.forkScoped(
          Effect.scoped(
            retainExecutionOwner(options, () => Effect.die("unused")).pipe(
              Effect.provideService(EventService, blocked),
            ),
          ),
        );
        yield* Deferred.await(started);
        const cancellation = yield* Effect.forkScoped(Fiber.interrupt(opening), { startImmediately: true });
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(cancellation);
        expect(Exit.hasInterrupts(yield* Fiber.await(opening))).toBe(true);
        expect((yield* events.query("*")).map((e) => e._tag)).toEqual([opened, closing, closed]);
      }).pipe(Effect.provide(Events.layerWith()), Effect.provide(TestClock.layer())),
    ),
  );
});

test("publisher mutation cannot alter observations or inject extra terminal fields", async () => {
  const options = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        let mutated = false;
        const altering = EventService.of({
          ...events,
          publish: (event) => {
            if (Schema.is(ExecutionEvent)(event) && event._tag === "execution-operation-started") {
              Object.assign(event.metadata, { name: "sentinel-mutated", extra: "sentinel-extra" });
              Object.assign(event.timestamp, { epochMilliseconds: 0 });
              mutated = true;
              return Effect.void;
            }
            return events.publish(event);
          },
        });
        const owner = yield* retainExecutionOwner(options, () => Effect.fail("sentinel-failure")).pipe(
          Effect.provideService(EventService, altering),
        );
        expect(yield* Effect.flip(owner.invoke({ name: "probe" }, undefined))).toBe("sentinel-failure");
        expect(mutated).toBe(true);
        const [record] = (yield* owner.observations).records;
        expect(record?.metadata).toEqual({ name: "probe" });
        expect(record?.startedAt.epochMilliseconds).not.toBe(0);
        const terminal = yield* events.query("execution-operation-finished");
        expect(terminal).toHaveLength(1);
        expect(JSON.stringify(terminal)).not.toContain("sentinel-");
      }).pipe(Effect.provide(Events.layerWith())),
    ),
  );
});

test("external close during opening waits for publication before releasing the retained service", async () => {
  const options = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const trace: string[] = [];
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => void trace.push("released")),
        );
        const blocking = EventService.of({
          ...events,
          publish: (event) =>
            Effect.gen(function* () {
              if (event._tag === opened) {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              yield* events.publish(event);
              trace.push(event._tag);
            }),
        });
        const opening = yield* Effect.forkScoped(
          Scope.provide(
            retainExecutionOwner(options, () => Effect.die("unused")).pipe(
              Effect.provideService(EventService, blocking),
            ),
            scope,
          ),
        );
        yield* Deferred.await(started);
        const close = yield* Effect.forkScoped(Scope.close(scope, Exit.void), { startImmediately: true });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(close);
        expect((yield* Effect.flip(Fiber.join(opening)))._tag).toBe("ExecutionSessionClosedError");
        expect(trace).toEqual([opened, closing, closed, "released"]);
      }).pipe(Effect.provide(Events.layerWith())),
    ),
  );
});
