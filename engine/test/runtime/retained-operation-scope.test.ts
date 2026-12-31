import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Context, Effect, Option, Schema, Stream } from "effect";
import { retainExecutionOwner } from "../../src/runtime/execution-owner.ts";
import { provideRuntimeStream, runtimeServiceContext } from "../../src/runtime/observability.ts";
import {
  CurrentOperationScope,
  withFreshOperationScope,
  withoutOperationScope,
} from "../../src/runtime/operation-scope.ts";

test("retained invocations share the caller's operation scope and never reuse the construction cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-retained-operation-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const options = Schema.decodeUnknownSync(ExecutionSessionOptions)({
    workspaceRoot: root,
    policy: { operations: [], sourceRoots: [root], observationRecords: 2 },
  });

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* withFreshOperationScope(
          retainExecutionOwner(options, () =>
            Effect.gen(function* () {
              expect(Option.isNone(yield* Effect.serviceOption(RuntimeProviderRegistry))).toBe(true);
              return yield* CurrentOperationScope;
            }),
          ),
        );
        const read = owner.invoke({ name: "fixture" }, undefined);
        expect(yield* read).toBeUndefined();
        yield* withFreshOperationScope(
          Effect.gen(function* () {
            const caller = yield* CurrentOperationScope;
            expect(caller).toBeDefined();
            expect(yield* read).toBe(caller);
            expect(yield* withoutOperationScope(read)).toBeUndefined();
            expect(yield* read).toBe(caller);
          }),
        );
      }),
    ),
  );
});

test("retained stream pulls use the consumption scope rather than the construction scope", async () => {
  const { construction, runtime } = await Effect.runPromise(
    withFreshOperationScope(
      Effect.gen(function* () {
        return { construction: yield* CurrentOperationScope, runtime: yield* Effect.context<never>() };
      }),
    ),
  );
  expect(Context.get(runtimeServiceContext(runtime), CurrentOperationScope)).toBeUndefined();
  const scope = provideRuntimeStream(Stream.fromEffect(CurrentOperationScope), runtime);
  const result = await Effect.runPromise(
    withFreshOperationScope(
      Effect.gen(function* () {
        const caller = yield* CurrentOperationScope;
        const [seen] = yield* Stream.runCollect(scope);
        return { caller, seen };
      }),
    ),
  );

  expect(result.caller).not.toBe(construction);
  expect(result.seen).toBe(result.caller);
  expect(await Effect.runPromise(Stream.runCollect(scope))).toEqual([undefined]);
});
