import { expect, onTestFinished, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import { ProcessRunner, RuntimeCwd, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Scope, Stream } from "effect";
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
  const decode = (workspaceRoot: string, sourceRoots = [root]) =>
    Schema.decodeUnknownSync(ExecutionSessionOptions)({
      workspaceRoot,
      policy: { operations: [], sourceRoots },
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
                  yield* Effect.addFinalizer(() => Deferred.succeed(cancelled, undefined));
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
            const handle = yield* retainExecutionOwner(decode(workspace), handler);
            return {
              handle,
              ready,
              siblingReady,
              finishSibling,
              finalizing,
              release,
              sentinel,
              cancelReady,
              cancelled,
            };
          }).pipe(Effect.withSpan("construction"), Effect.provideService(Scope.Scope, scope)),
          runtime,
        );

        expect(lifecycle).toEqual(["runtime-acquired"]);
        expect(yield* owner.handle.invoke("check").pipe(Effect.withSpan("call"))).toBe("call");
        expect(yield* Effect.flip(owner.handle.invoke("failure"))).toBe(owner.sentinel);
        const sibling = yield* Effect.forkScoped(owner.handle.invoke("sibling"));
        const child = yield* Effect.forkScoped(owner.handle.invoke("cancel"));
        yield* Deferred.await(owner.siblingReady);
        yield* Deferred.await(owner.cancelReady);
        yield* Fiber.interrupt(child);
        expect(yield* Deferred.isDone(owner.cancelled)).toBe(true);
        yield* Deferred.succeed(owner.finishSibling, undefined);
        expect(yield* Fiber.join(sibling)).toBe("sibling");

        yield* Effect.promise(() => rename(workspace, join(root, "moved")));
        expect(yield* Effect.flip(owner.handle.invoke("failure"))).toMatchObject({
          _tag: "ExecutionPolicyError",
        });
        yield* Effect.promise(() => rename(join(root, "moved"), workspace));
        yield* Effect.forkScoped(owner.handle.invoke("park"));
        yield* Deferred.await(owner.ready);
        const close = yield* Effect.forkScoped(Scope.close(scope, Exit.void));
        yield* Deferred.await(owner.finalizing);
        expect(lifecycle).toEqual(["runtime-acquired"]);
        yield* Deferred.succeed(owner.release, undefined);
        yield* Fiber.join(close);
        expect(lifecycle).toEqual(["runtime-acquired", "invocation-finalized", "runtime-released"]);
        expect(yield* Effect.flip(owner.handle.invoke("failure"))).toMatchObject({
          _tag: "ExecutionSessionClosedError",
        });
      }),
    ),
  );
});
