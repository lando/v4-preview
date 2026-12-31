import { expect, onTestFinished, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import { ProcessRunner, RuntimeCwd, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Scope, Stream } from "effect";
import { retainExecutionOwner } from "../../src/runtime/execution-owner.ts";
import { provideRuntime } from "../../src/runtime/observability.ts";

test("private owner borrows existing minimal services, rejects ungranted paths, and drains its own invocations", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-retained-owner-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const external = join(root, "external");
  await symlink(dirname(root), external, process.platform === "win32" ? "junction" : "dir");
  const lifecycle: string[] = [];
  const runner = ProcessRunner.of({
    run: () => Effect.die("Unexpected process invocation"),
    stream: () => Stream.die("Unexpected stream"),
    streamWithExit: () => Stream.die("Unexpected stream"),
  });
  const retained = Layer.effect(
    ProcessRunner,
    Effect.acquireRelease(
      Effect.sync(() => {
        lifecycle.push("runtime-acquired");
        return runner;
      }),
      () => Effect.sync(() => lifecycle.push("runtime-released")),
    ),
  );
  const decode = (workspaceRoot: string, sourceRoots = [root], capacity = 2, override?: number) =>
    Schema.decodeUnknownSync(ExecutionSessionOptions)({
      workspaceRoot,
      policy: { operations: [], sourceRoots, observationRecords: capacity },
      ...(override === undefined ? {} : { observationRecords: override }),
    });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Scope.make("sequential");
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtime = yield* Layer.buildWithScope(
          Layer.merge(retained, Layer.succeed(RuntimeCwd, root)),
          scope,
        );
        const owner = yield* provideRuntime(
          Effect.gen(function* () {
            const ready = yield* Deferred.make<void>();
            const siblingReady = yield* Deferred.make<void>();
            const finishSibling = yield* Deferred.make<void>();
            const cancelled = yield* Deferred.make<void>();
            const cancelReady = yield* Deferred.make<void>();
            const cancelFinalizing = yield* Deferred.make<void>();
            const cancelRelease = yield* Deferred.make<void>();
            const finalizing = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const sentinel = "handler-failed" as const;
            const handler = (kind: "check" | "failure" | "sibling" | "park" | "cancel") =>
              Effect.gen(function* () {
                expect(yield* ProcessRunner).toBe(runner);
                expect(yield* RuntimeCwd).toBe(workspace);
                expect(yield* Effect.scope).not.toBe(scope);
                expect(Option.isNone(yield* Effect.serviceOption(RuntimeProviderRegistry))).toBe(true);
                if (kind === "failure") return yield* Effect.fail(sentinel);
                if (kind === "check") return (yield* Effect.currentSpan).name;
                if (kind === "cancel") {
                  yield* Effect.addFinalizer(() =>
                    Effect.gen(function* () {
                      yield* Deferred.succeed(cancelFinalizing, undefined);
                      yield* Deferred.await(cancelRelease);
                      yield* Deferred.succeed(cancelled, undefined);
                    }),
                  );
                  yield* Deferred.succeed(cancelReady, undefined);
                  return yield* Effect.never;
                }
                if (kind === "sibling") {
                  yield* Deferred.succeed(siblingReady, undefined);
                  yield* Deferred.await(finishSibling);
                  return "sibling";
                }
                yield* Effect.addFinalizer(() =>
                  Effect.gen(function* () {
                    yield* Deferred.succeed(finalizing, undefined);
                    yield* Deferred.await(release);
                    lifecycle.push("invocation-finalized");
                  }),
                );
                yield* Deferred.succeed(ready, undefined);
                return yield* Effect.never;
              });
            // Only inert callback inputs reach the owner; no effect injection or managed method is exposed.
            for (const options of [decode(workspace, []), decode(external), decode(join(root, "missing"))]) {
              const refused = yield* Effect.flip(retainExecutionOwner(options, handler));
              expect(refused._tag).toBe("ExecutionPolicyError");
            }
            const parallel = yield* Scope.make("parallel");
            const wrongLifetime = yield* retainExecutionOwner(decode(workspace), handler).pipe(
              Effect.provideService(Scope.Scope, parallel),
              Effect.flip,
              Effect.ensuring(Scope.close(parallel, Exit.void)),
            );
            expect(wrongLifetime).toMatchObject({
              _tag: "ExecutionPolicyError",
              message: expect.stringContaining("sequential"),
            });
            const options = decode(workspace);
            const handle = yield* retainExecutionOwner(options, handler);
            // Only the original owner keeps the workspace grant and two-record limit.
            Object.assign(options, { workspaceRoot: root });
            Object.assign(options.policy, { observationRecords: 4 });
            Object.assign(options.policy.sourceRoots, { 0: external });
            expect(yield* Effect.flip(retainExecutionOwner(options, handler))).toMatchObject({
              _tag: "ExecutionPolicyError",
            });
            const zero = yield* retainExecutionOwner(decode(workspace, [root], 2, 0), handler);
            const over = yield* Effect.flip(retainExecutionOwner(decode(workspace, [root], 2, 3), handler));
            expect(over._tag).toBe("ExecutionPolicyError");
            expect(yield* Effect.flip(zero.invoke({ name: "fixture" }, "failure"))).toBe(sentinel);
            expect(yield* zero.observations).toEqual({ records: [], droppedRecords: 1 });
            expect(zero.id).not.toBe(handle.id);

            return {
              handle,
              ready,
              siblingReady,
              finishSibling,
              finalizing,
              release,
              sentinel,
              cancelReady,
              cancelFinalizing,
              cancelRelease,
              cancelled,
            };
          }).pipe(Effect.withSpan("construction"), Effect.provideService(Scope.Scope, scope)),
          runtime,
        );

        expect(lifecycle).toEqual(["runtime-acquired"]);
        const metadata = { name: "check", source: "fixture", payload: root };
        const callSpan = yield* owner.handle
          .invoke(metadata, "check")
          .pipe(
            Effect.provideService(ProcessRunner, { ...runner }),
            Effect.provideService(RuntimeCwd, external),
            Effect.withSpan("call"),
          );
        expect(callSpan).toBe("call");
        expect(yield* Effect.flip(owner.handle.invoke({ name: "failure" }, "failure"))).toBe(owner.sentinel);
        const initial = yield* owner.handle.observations;
        expect(initial.records.map(({ outcome }) => outcome)).toEqual(["succeeded", "failed"]);
        expect(initial.records[0]?.metadata).toEqual({ name: "check", source: "fixture" });
        expect(JSON.stringify(initial)).not.toContain(root);
        expect(JSON.stringify(initial)).not.toContain(owner.sentinel);
        metadata.name = "mutated";
        expect((yield* owner.handle.observations).records[0]?.metadata.name).toBe("check");
        const sibling = yield* Effect.forkScoped(owner.handle.invoke({ name: "sibling" }, "sibling"));
        const child = yield* Effect.forkScoped(owner.handle.invoke({ name: "cancel" }, "cancel"));
        yield* Deferred.await(owner.siblingReady);
        yield* Deferred.await(owner.cancelReady);
        const interrupt = yield* Effect.forkScoped(Fiber.interrupt(child));
        yield* Effect.gen(function* () {
          yield* Deferred.await(owner.cancelFinalizing);
          expect(yield* owner.handle.observations).toEqual(initial);
          expect(yield* Deferred.isDone(owner.cancelled)).toBe(false);
          expect(sibling.pollUnsafe()).toBeUndefined();
        }).pipe(Effect.ensuring(Deferred.succeed(owner.cancelRelease, undefined)));
        yield* Fiber.join(interrupt);
        expect(yield* Deferred.isDone(owner.cancelled)).toBe(true);
        const afterCancellation = yield* owner.handle.observations;
        expect(afterCancellation.records.map(({ outcome }) => outcome)).toEqual(["failed", "cancelled"]);
        expect(afterCancellation.droppedRecords).toBe(1);
        yield* Deferred.succeed(owner.finishSibling, undefined);
        expect(yield* Fiber.join(sibling)).toBe("sibling");

        const snapshot = yield* owner.handle.observations;
        expect(snapshot.droppedRecords).toBe(2);
        expect(snapshot.records.map(({ metadata, outcome }) => [metadata.name, outcome])).toEqual([
          ["cancel", "cancelled"],
          ["sibling", "succeeded"],
        ]);
        expect(new Set(snapshot.records.map(({ operationId }) => operationId)).size).toBe(2);
        expect(snapshot.records.every(({ sessionId }) => sessionId === owner.handle.id)).toBe(true);
        expect(
          yield* Effect.flip(owner.handle.invoke({ name: "invalid\nmetadata" }, "failure")),
        ).toMatchObject({ _tag: "ExecutionPolicyError" });
        const copy = yield* owner.handle.observations;
        const detached = copy.records[0];
        if (detached === undefined) throw new Error("Expected a retained observation");
        Object.assign(detached, { operationId: "mutated" });
        Object.assign(detached.metadata, { name: "mutated" });
        Object.assign(detached.startedAt, { epochMilliseconds: 0 });
        expect(yield* owner.handle.observations).toEqual(snapshot);

        yield* Effect.promise(() => rename(workspace, join(root, "moved")));
        expect(yield* Effect.flip(owner.handle.invoke({ name: "failure" }, "failure"))).toMatchObject({
          _tag: "ExecutionPolicyError",
        });
        expect(yield* owner.handle.observations).toEqual(snapshot);
        yield* Effect.promise(() => rename(join(root, "moved"), workspace));
        yield* Effect.forkScoped(owner.handle.invoke({ name: "park" }, "park"));
        yield* Deferred.await(owner.ready);
        const close = yield* Effect.forkScoped(Scope.close(scope, Exit.void));
        const expectClosed = Effect.gen(function* () {
          expect(yield* Effect.flip(owner.handle.invoke({ name: "late" }, "failure"))).toMatchObject({
            _tag: "ExecutionSessionClosedError",
          });
          expect(yield* Effect.flip(owner.handle.observations)).toMatchObject({
            _tag: "ExecutionSessionClosedError",
          });
        });
        yield* Effect.gen(function* () {
          yield* Deferred.await(owner.finalizing);
          expect(lifecycle).toEqual(["runtime-acquired"]);
          yield* expectClosed;
        }).pipe(Effect.ensuring(Deferred.succeed(owner.release, undefined)));
        yield* Fiber.join(close);
        expect(lifecycle).toEqual(["runtime-acquired", "invocation-finalized", "runtime-released"]);
        yield* expectClosed;
      }),
    ),
  );
});

test("owner close waits for a scoped descendant to terminate before releasing its retained service", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-owner-descendant-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const options = Schema.decodeUnknownSync(ExecutionSessionOptions)({
    workspaceRoot: root,
    policy: { operations: [], sourceRoots: [root], observationRecords: 1 },
  });
  class Cleanup extends Context.Service<Cleanup, Effect.Effect<void>>()("test/owner-cleanup") {}

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Scope.make("sequential");
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const closing = yield* Deferred.make<void>();
        const drain = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const registered = yield* Deferred.make<void>();
        const finalizing = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const events: string[] = [];
        let calls = 0;
        let child: Fiber.Fiber<never> | undefined;
        const cleanup = yield* Effect.acquireRelease(
          Effect.succeed(
            Effect.sync(() => {
              events.push("cleanup");
            }),
          ),
          () =>
            Effect.sync(() => {
              events.push(child?.pollUnsafe() ? "released after exit" : "released early");
            }),
        ).pipe(Effect.provideService(Scope.Scope, scope));
        const finishChild = Effect.gen(function* () {
          yield* Deferred.succeed(finalizing, undefined);
          yield* Deferred.await(release);
          const runCleanup = yield* Cleanup;
          yield* runCleanup;
        });
        const handler = () =>
          Effect.gen(function* () {
            if (++calls > 1) return yield* Effect.die("Unexpected invocation during shutdown");
            child = yield* Effect.forkScoped(
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(finishChild),
              ),
            );
            yield* Deferred.await(started);
            yield* Deferred.succeed(registered, undefined);
            return yield* Effect.never;
          });
        const owner = yield* retainExecutionOwner(options, handler).pipe(
          Effect.provideService(Cleanup, cleanup),
          Effect.provideService(Scope.Scope, scope),
        );
        const invoke = owner.invoke({ name: "fixture" }, undefined);
        const expectClosed = Effect.gen(function* () {
          expect((yield* Effect.flip(invoke))._tag).toBe("ExecutionSessionClosedError");
          expect((yield* Effect.flip(owner.observations))._tag).toBe("ExecutionSessionClosedError");
        });
        const worker = yield* Effect.forkScoped(invoke);
        const close = yield* Effect.gen(function* () {
          yield* Deferred.await(registered);
          // Sequential finalizers run in reverse order. Pause before the worker scope closes.
          yield* Scope.addFinalizer(
            scope,
            Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(drain))),
          );
          const closingFiber = yield* Effect.forkScoped(Scope.close(scope, Exit.void));
          yield* Deferred.await(closing);
          expect(yield* Deferred.isDone(finalizing)).toBe(false);
          yield* expectClosed;
          yield* Deferred.succeed(drain, undefined);
          yield* Deferred.await(finalizing);
          expect(closingFiber.pollUnsafe()).toBeUndefined();
          expect(worker.pollUnsafe()).toBeUndefined();
          expect(child?.pollUnsafe()).toBeUndefined();
          expect(events).toEqual([]);
          yield* expectClosed;
          return closingFiber;
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(drain, undefined).pipe(Effect.andThen(Deferred.succeed(release, undefined))),
          ),
        );
        yield* Fiber.join(close);
        expect(Exit.hasInterrupts(yield* Fiber.await(worker))).toBe(true);
        expect(events).toEqual(["cleanup", "released after exit"]);
        yield* expectClosed;
        expect(calls).toBe(1);
      }),
    ),
  );
});

test("a replaced source grant cannot fall back to a broader grant for the same workspace", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-owner-grant-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const grant = join(root, "grant");
  const moved = join(root, "original");
  const workspace = join(grant, "workspace");
  await mkdir(workspace, { recursive: true });
  const options = Schema.decodeUnknownSync(ExecutionSessionOptions)({
    workspaceRoot: workspace,
    policy: { operations: [], sourceRoots: [grant, root] },
  });
  let calls = 0;
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* retainExecutionOwner(options, () => Effect.sync(() => calls++));
        yield* Effect.promise(async () => {
          await rename(grant, moved);
          await mkdir(grant);
          await rename(join(moved, "workspace"), workspace);
        });
        const denied = yield* Effect.flip(owner.invoke({ name: "fixture" }, undefined));
        expect(denied._tag).toBe("ExecutionPolicyError");
        expect((yield* owner.observations).records).toEqual([]);
      }),
    ),
  );
  expect(calls).toBe(0);
});

test("a pending owner cannot gain a source grant through mutated options", async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "lando-owner-policy-")));
  onTestFinished(() => rm(workspace, { recursive: true, force: true }));
  const options = Schema.decodeUnknownSync(ExecutionSessionOptions)({
    workspaceRoot: workspace,
    policy: { operations: [], sourceRoots: [] },
  });
  const pending = retainExecutionOwner(options, () => Effect.die("unexpected dispatch"));
  Object.assign(options.policy, { sourceRoots: [workspace] });
  const result = await Effect.runPromise(Effect.scoped(Effect.result(pending)));
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ExecutionPolicyError" } });
});
